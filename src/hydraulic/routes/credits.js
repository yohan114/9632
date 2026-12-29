'use strict';

/**
 * Customer credits and refund vouchers management (PostgreSQL 16+).
 *
 * Implements:
 *   - Listing open/settled credits (from downward revisions or overpayments).
 *   - Direct cash/bank refund execution.
 *   - Dual-control refund workflow (request -> approve -> execute).
 */

const express = require('express');
const crypto = require('crypto');
const connection = require('../db');
const money = require('../lib/money');
const glPosting = require('../services/glPosting');
const auditLog = require('../lib/auditLog');
const { runIdempotentTxAsync } = require('../lib/idempotency');
const hydPg = require('../../db/repos/hydraulicExtraPostgres');
const router = express.Router();

/** Hash payload for approval tampering protection (T24) */
function hashPayload(payload) {
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

// 1. List credits
router.get('/api/credits', async (req, res) => {
  try {
    res.json(await hydPg.listCredits(req.query || {}));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 1b. List approvals (pending, approved, consumed, rejected)
router.get('/api/approvals', async (req, res) => {
  try {
    res.json(await hydPg.listApprovals(req.query || {}));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 2. Get single credit detail
router.get('/api/credits/:id', async (req, res) => {
  try {
    const credit = await hydPg.getCredit(req.params.id);
    if (!credit) return res.status(404).json({ error: 'Customer credit not found' });
    res.json(credit);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 3. Direct Refund Execution
router.post('/api/credits/:id/refund', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const body = req.body || {};
    const actor = (req.user && (req.user.sub || req.user.username)) || 'cashier';
    const key = req.headers['idempotency-key'] || body.idempotencyKey || null;

    const out = await runIdempotentTxAsync({
      key,
      actorId: actor,
      operation: 'credit_refund',
      reqBody: { creditId: id, ...body },
      workFn: async (tx) => {
        const creditRows = await tx.query('SELECT * FROM CustomerCredits WHERE CreditID = ? FOR UPDATE', [id]);
        const credit = creditRows[0];
        if (!credit) throw Object.assign(new Error('Customer credit not found'), { httpStatus: 404 });
        if (credit.Status !== 'open') {
          throw Object.assign(new Error(`Credit is already ${credit.Status} and cannot be refunded.`), { httpStatus: 400 });
        }

        const maxRefund = money.round2(credit.RemainingAmount);
        const amount = body.amount != null ? money.round2(Number(body.amount)) : maxRefund;
        if (!(amount > 0)) {
          throw Object.assign(new Error('Refund amount must be greater than zero.'), { httpStatus: 400 });
        }
        if (amount > maxRefund + 0.005) {
          throw Object.assign(new Error(`Refund amount ${money.formatLKR(amount)} exceeds remaining credit ${money.formatLKR(maxRefund)}.`), { httpStatus: 400 });
        }

        const method = body.paymentMethod || 'Cash';
        if (!['Cash', 'Bank Transfer', 'Cheque'].includes(method)) {
          throw Object.assign(new Error('Payment method must be Cash, Bank Transfer, or Cheque.'), { httpStatus: 400 });
        }

        const refundDate = String(body.refundDate || new Date().toISOString().slice(0, 10));
        const remaining = money.round2(maxRefund - amount);
        const newStatus = remaining <= 0.005 ? 'refunded' : 'open';

        await tx.execute(
          'UPDATE CustomerCredits SET RemainingAmount = ?, Status = ? WHERE CreditID = ?',
          [remaining, newStatus, id]
        );

        const ins = await tx.execute(
          `INSERT INTO Refunds (
            CreditID, CustomerID, Amount, RefundDate, PaymentMethod,
            ReferenceNo, ApprovedBy, ExecutedBy, CreatedAt
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
          [id, credit.CustomerID, amount, refundDate, method, body.referenceNo || null, actor, actor]
        );
        const refundId = Number(ins.lastInsertRowid);

        const posting = await glPosting.postRefundAsync(refundId, { postedBy: actor }, tx);

        await auditLog.recordBusinessAuditAsync(tx, {
          actorId: actor,
          actorRole: req.user && req.user.role,
          action: 'credit_refund',
          entityType: 'CustomerCredits',
          entityId: String(id),
          payloadBefore: { remainingAmount: maxRefund, status: credit.Status },
          payloadAfter: { remainingAmount: remaining, status: newStatus, refundId, amount, paymentMethod: method },
          reason: body.notes || 'Customer credit refund payout',
        });

        return {
          success: true,
          refundId,
          creditId: id,
          amount,
          remainingCredit: remaining,
          paymentMethod: method,
          journal: posting,
        };
      },
    });
    if (out.replayed) res.setHeader('Idempotent-Replayed', 'true');
    res.status(out.status).json(out.body);
  } catch (err) {
    res.status(err.httpStatus || 500).json({ error: err.message, code: err.code });
  }
});

// 4. Dual-Control Approval Workflow (T23 - T25)

// 4a. Request refund approval
router.post('/api/credits/:id/refund/request', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const body = req.body || {};
    const actor = (req.user && (req.user.sub || req.user.username)) || 'requester';

    const creditRows = await connection.query('SELECT * FROM CustomerCredits WHERE CreditID = ?', [id]);
    const credit = creditRows[0];
    if (!credit) return res.status(404).json({ error: 'Customer credit not found' });
    if (credit.Status !== 'open') {
      return res.status(400).json({ error: `Credit is already ${credit.Status} and cannot be refunded.` });
    }
    const amount = body.amount != null ? money.round2(Number(body.amount)) : money.round2(credit.RemainingAmount);
    if (!(amount > 0)) return res.status(400).json({ error: 'Amount must be greater than zero.' });
    if (amount > money.round2(credit.RemainingAmount) + 0.005) {
      return res.status(400).json({ error: 'Amount exceeds remaining credit.' });
    }
    const paymentMethod = body.paymentMethod || 'Cash';
    const payloadHash = hashPayload({ creditId: id, amount, paymentMethod });
    const expiresAt = new Date(Date.now() + 24 * 3600 * 1000).toISOString();

    const ins = await connection.execute(
      `INSERT INTO Approvals (ApprovalType, TargetEntity, TargetID, PayloadHash, RequestedBy, Status, DecisionReason, ExpiresAt)
       VALUES ('refund', 'CustomerCredits', ?, ?, ?, 'pending', ?, ?)`,
      [String(id), payloadHash, actor, body.notes || null, expiresAt]
    );
    res.json({
      success: true,
      approvalId: Number(ins.lastInsertRowid),
      status: 'pending',
      requestedAmount: amount,
      paymentMethod,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// 4b. Approve / reject refund request
router.post('/api/credits/:id/refund/approve', async (req, res) => {
  try {
    const body = req.body || {};
    const actor = (req.user && (req.user.sub || req.user.username)) || 'approver';
    const approvalId = Number(body.approvalId);

    const out = await connection.withTransaction(async (tx) => {
      const appRows = await tx.query('SELECT * FROM Approvals WHERE ApprovalID = ? FOR UPDATE', [approvalId]);
      const approval = appRows[0];
      if (!approval) throw Object.assign(new Error('Approval request not found.'), { httpStatus: 404 });

      // T23: Requester cannot approve own refund
      if (approval.RequestedBy === actor) {
        throw Object.assign(new Error('Requester cannot approve their own refund request.'), {
          httpStatus: 403,
          code: 'SELF_APPROVAL_PROHIBITED',
        });
      }
      if (approval.Status !== 'pending') {
        throw Object.assign(new Error(`Approval is currently ${approval.Status} and cannot be approved.`), { httpStatus: 400 });
      }

      const decision = body.decision === 'rejected' ? 'rejected' : 'approved';
      await tx.execute(
        `UPDATE Approvals
         SET Status = ?, ApprovedBy = ?, ApprovedAt = NOW(), DecisionReason = ?
         WHERE ApprovalID = ?`,
        [decision, actor, body.reason || null, approvalId]
      );
      return {
        success: true,
        approvalId,
        status: decision,
        approvedBy: actor,
      };
    });
    res.json(out);
  } catch (err) {
    res.status(err.httpStatus || 500).json({ error: err.message, code: err.code });
  }
});

// 4c. Execute approved refund payout
router.post('/api/credits/:id/refund/execute', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const body = req.body || {};
    const actor = (req.user && (req.user.sub || req.user.username)) || 'cashier';
    const approvalId = Number(body.approvalId);
    const key = req.headers['idempotency-key'] || body.idempotencyKey || null;

    const out = await runIdempotentTxAsync({
      key,
      actorId: actor,
      operation: 'credit_refund_execute',
      reqBody: { creditId: id, ...body },
      workFn: async (tx) => {
        const creditRows = await tx.query('SELECT * FROM CustomerCredits WHERE CreditID = ? FOR UPDATE', [id]);
        const credit = creditRows[0];
        if (!credit) throw Object.assign(new Error('Customer credit not found.'), { httpStatus: 404 });

        const appRows = await tx.query('SELECT * FROM Approvals WHERE ApprovalID = ? FOR UPDATE', [approvalId]);
        const approval = appRows[0];
        if (!approval) throw Object.assign(new Error('Approval record not found.'), { httpStatus: 404 });

        // T25: Replay attack prevention
        if (approval.Status === 'consumed') {
          throw Object.assign(new Error('Approval voucher has already been consumed.'), {
            httpStatus: 409,
            code: 'APPROVAL_ALREADY_CONSUMED',
          });
        }
        if (approval.Status !== 'approved') {
          throw Object.assign(new Error(`Approval must be approved before execution (current status: ${approval.Status}).`), {
            httpStatus: 400,
          });
        }

        const amount = body.amount != null ? money.round2(Number(body.amount)) : money.round2(credit.RemainingAmount);
        const paymentMethod = body.paymentMethod || 'Cash';

        // T24: Approved transaction content altered (hash mismatch)
        const currentHash = hashPayload({ creditId: id, amount, paymentMethod });
        if (currentHash !== approval.PayloadHash) {
          throw Object.assign(new Error('Current execution parameters do not match approved specification.'), {
            httpStatus: 409,
            code: 'HASH_MISMATCH',
          });
        }

        const consumeRes = await tx.execute(
          "UPDATE Approvals SET Status = 'consumed' WHERE ApprovalID = ? AND Status = 'approved'",
          [approvalId]
        );
        if (consumeRes && consumeRes.changes === 0) {
          throw Object.assign(new Error('Approval voucher has already been consumed.'), {
            httpStatus: 409,
            code: 'APPROVAL_ALREADY_CONSUMED',
          });
        }

        const remaining = money.round2(money.round2(credit.RemainingAmount) - amount);
        const newStatus = remaining <= 0.005 ? 'refunded' : 'open';
        const refundDate = String(body.refundDate || new Date().toISOString().slice(0, 10));

        await tx.execute(
          'UPDATE CustomerCredits SET RemainingAmount = ?, Status = ? WHERE CreditID = ?',
          [remaining, newStatus, id]
        );

        const ins = await tx.execute(
          `INSERT INTO Refunds (CreditID, CustomerID, Amount, RefundDate, PaymentMethod, ReferenceNo, ApprovedBy, ExecutedBy, CreatedAt)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
          [id, credit.CustomerID, amount, refundDate, paymentMethod, body.referenceNo || null, approval.ApprovedBy, actor]
        );
        const refundId = Number(ins.lastInsertRowid);
        const posting = await glPosting.postRefundAsync(refundId, { postedBy: actor }, tx);

        await auditLog.recordBusinessAuditAsync(tx, {
          actorId: actor,
          actorRole: req.user && req.user.role,
          action: 'credit_refund_dual_control',
          entityType: 'CustomerCredits',
          entityId: String(id),
          payloadBefore: { remainingAmount: credit.RemainingAmount, status: credit.Status },
          payloadAfter: { remainingAmount: remaining, status: newStatus, refundId, amount, approvalId },
          reason: `Approved by ${approval.ApprovedBy}: ${approval.DecisionReason || 'Dual-control refund'}`,
        });

        return {
          success: true,
          refundId,
          creditId: id,
          amount,
          remainingCredit: remaining,
          paymentMethod,
          approvalId,
          journal: posting,
        };
      },
    });
    if (out.replayed) res.setHeader('Idempotent-Replayed', 'true');
    res.status(out.status).json(out.body);
  } catch (err) {
    res.status(err.httpStatus || 500).json({ error: err.message, code: err.code });
  }
});

module.exports = router;
