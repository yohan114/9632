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

function normalizeActor(actor) {
  return String(actor || '').trim().toLowerCase();
}

function slstToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Colombo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function isExpiredAt(expiresAt, nowMs = Date.now()) {
  if (!expiresAt) return true;
  const ts = Date.parse(String(expiresAt));
  if (!Number.isFinite(ts)) return true;
  return ts <= nowMs;
}

function assertCreditNotExpired(credit, nowMs = Date.now()) {
  const exp = credit && (credit.ExpiresAt ?? credit.expiresAt ?? credit.expires_at);
  if (exp != null && String(exp).trim() !== '' && isExpiredAt(exp, nowMs)) {
    throw Object.assign(new Error('Customer credit has expired and cannot be approved or redeemed.'), {
      httpStatus: 409,
      code: 'CREDIT_EXPIRED',
    });
  }
}

async function executeApprovedRefundTx(tx, {
  id,
  approvalId,
  body,
  actor,
  actorRole,
}) {
  const creditRows = await tx.query('SELECT * FROM CustomerCredits WHERE CreditID = ? FOR UPDATE', [id]);
  const credit = creditRows[0];
  if (!credit) throw Object.assign(new Error('Customer credit not found.'), { httpStatus: 404 });

  const appRows = await tx.query('SELECT * FROM Approvals WHERE ApprovalID = ? FOR UPDATE', [approvalId]);
  const approval = appRows[0];
  if (!approval) throw Object.assign(new Error('Approval record not found.'), { httpStatus: 404 });
  if (approval.TargetEntity !== 'CustomerCredits' || Number(approval.TargetID) !== id) {
    throw Object.assign(new Error('Approval voucher does not belong to this customer credit.'), {
      httpStatus: 400,
      code: 'APPROVAL_TARGET_MISMATCH',
    });
  }

  // T25: Replay attack prevention (check approval status before credit status)
  if (approval.Status === 'consumed') {
    throw Object.assign(new Error('Approval voucher has already been consumed.'), {
      httpStatus: 409,
      code: 'APPROVAL_ALREADY_CONSUMED',
    });
  }
  // Enforce approval expiry (ExpiresAt)
  if (approval.Status === 'expired' || isExpiredAt(approval.ExpiresAt)) {
    throw Object.assign(new Error('Approval voucher has expired and cannot be redeemed.'), {
      httpStatus: 409,
      code: 'APPROVAL_EXPIRED',
    });
  }
  if (approval.Status !== 'approved') {
    throw Object.assign(new Error(`Approval must be approved before execution (current status: ${approval.Status}).`), {
      httpStatus: 400,
    });
  }
  // 4-eyes dual-control guard (defense-in-depth on execution)
  if (!approval.ApprovedBy || normalizeActor(approval.RequestedBy) === normalizeActor(approval.ApprovedBy)) {
    throw Object.assign(new Error('Dual-control violation: approver must be different from requester.'), {
      httpStatus: 403,
      code: 'SELF_APPROVAL_PROHIBITED',
    });
  }

  if (credit.Status !== 'open') {
    throw Object.assign(new Error(`Credit is already ${credit.Status} and cannot be refunded.`), {
      httpStatus: 409,
      code: 'CREDIT_NOT_OPEN',
    });
  }
  assertCreditNotExpired(credit);

  const maxRefund = money.round2(credit.RemainingAmount);
  const amount = body.amount != null ? money.round2(Number(body.amount)) : maxRefund;
  if (!(amount > 0)) {
    throw Object.assign(new Error('Refund amount must be greater than zero.'), { httpStatus: 400 });
  }
  if (amount > maxRefund + 0.005) {
    throw Object.assign(new Error(`Refund amount ${money.formatLKR(amount)} exceeds remaining credit ${money.formatLKR(maxRefund)}.`), { httpStatus: 400 });
  }
  const paymentMethod = body.paymentMethod || 'Cash';
  if (!['Cash', 'Bank Transfer', 'Cheque'].includes(paymentMethod)) {
    throw Object.assign(new Error('Payment method must be Cash, Bank Transfer, or Cheque.'), { httpStatus: 400 });
  }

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

  const remaining = money.round2(maxRefund - amount);
  const newStatus = remaining <= 0.005 ? 'refunded' : 'open';
  const refundDate = String(body.refundDate || slstToday()).slice(0, 10);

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
    actorRole,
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

// 3. Direct Refund Execution — requires a valid independently approved dual-control voucher
router.post('/api/credits/:id/refund', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const body = req.body || {};
    const approvalId = Number(body.approvalId);
    if (!Number.isFinite(approvalId) || approvalId <= 0) {
      return res.status(409).json({
        error: 'Direct single-actor credit refunds are prohibited. Request approval via /refund/request and obtain independent 4-eyes approval first.',
        code: 'DUAL_CONTROL_REQUIRED',
      });
    }
    const actor = (req.user && (req.user.sub || req.user.username)) || 'cashier';
    const key = req.headers['idempotency-key'] || body.idempotencyKey || null;

    const out = await runIdempotentTxAsync({
      key,
      actorId: actor,
      operation: 'credit_refund',
      reqBody: { creditId: id, ...body },
      workFn: (tx) => executeApprovedRefundTx(tx, {
        id,
        approvalId,
        body,
        actor,
        actorRole: req.user && req.user.role,
      }),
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
    assertCreditNotExpired(credit);
    const amount = body.amount != null ? money.round2(Number(body.amount)) : money.round2(credit.RemainingAmount);
    if (!(amount > 0)) return res.status(400).json({ error: 'Amount must be greater than zero.' });
    if (amount > money.round2(credit.RemainingAmount) + 0.005) {
      return res.status(400).json({ error: 'Amount exceeds remaining credit.' });
    }
    const paymentMethod = body.paymentMethod || 'Cash';
    if (!['Cash', 'Bank Transfer', 'Cheque'].includes(paymentMethod)) {
      return res.status(400).json({ error: 'Payment method must be Cash, Bank Transfer, or Cheque.' });
    }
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
      expiresAt,
    });
  } catch (err) {
    res.status(err.httpStatus || 500).json({ error: err.message, code: err.code });
  }
});

// 4b. Approve / reject refund request
router.post('/api/credits/:id/refund/approve', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const body = req.body || {};
    const actor = (req.user && (req.user.sub || req.user.username)) || 'approver';
    const approvalId = Number(body.approvalId);
    if (!Number.isFinite(approvalId) || approvalId <= 0) {
      return res.status(400).json({ error: 'Valid approvalId is required.' });
    }

    const out = await connection.withTransaction(async (tx) => {
      const appRows = await tx.query('SELECT * FROM Approvals WHERE ApprovalID = ? FOR UPDATE', [approvalId]);
      const approval = appRows[0];
      if (!approval) throw Object.assign(new Error('Approval request not found.'), { httpStatus: 404 });
      if (approval.TargetEntity !== 'CustomerCredits' || Number(approval.TargetID) !== id) {
        throw Object.assign(new Error('Approval request does not belong to this customer credit.'), {
          httpStatus: 400,
          code: 'APPROVAL_TARGET_MISMATCH',
        });
      }

      // Enforce ExpiresAt before approving/rejecting
      if (approval.Status === 'expired' || isExpiredAt(approval.ExpiresAt)) {
        throw Object.assign(new Error('Approval request has expired and cannot be approved.'), {
          httpStatus: 409,
          code: 'APPROVAL_EXPIRED',
        });
      }

      // T23: 4-eyes non-self approval (case/whitespace normalized)
      if (normalizeActor(approval.RequestedBy) === normalizeActor(actor)) {
        throw Object.assign(new Error('Requester cannot approve their own refund request.'), {
          httpStatus: 403,
          code: 'SELF_APPROVAL_PROHIBITED',
        });
      }
      if (approval.Status !== 'pending') {
        throw Object.assign(new Error(`Approval is currently ${approval.Status} and cannot be approved.`), { httpStatus: 400 });
      }

      const creditRows = await tx.query('SELECT * FROM CustomerCredits WHERE CreditID = ? FOR UPDATE', [id]);
      const credit = creditRows[0];
      if (!credit) throw Object.assign(new Error('Customer credit not found.'), { httpStatus: 404 });
      if (credit.Status !== 'open') {
        throw Object.assign(new Error(`Credit is already ${credit.Status} and cannot be approved for refund.`), {
          httpStatus: 409,
          code: 'CREDIT_NOT_OPEN',
        });
      }
      assertCreditNotExpired(credit);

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
    if (!Number.isFinite(approvalId) || approvalId <= 0) {
      return res.status(400).json({ error: 'Valid approvalId is required.' });
    }
    const key = req.headers['idempotency-key'] || body.idempotencyKey || null;

    const out = await runIdempotentTxAsync({
      key,
      actorId: actor,
      operation: 'credit_refund_execute',
      reqBody: { creditId: id, ...body },
      workFn: (tx) => executeApprovedRefundTx(tx, {
        id,
        approvalId,
        body,
        actor,
        actorRole: req.user && req.user.role,
      }),
    });
    if (out.replayed) res.setHeader('Idempotent-Replayed', 'true');
    res.status(out.status).json(out.body);
  } catch (err) {
    res.status(err.httpStatus || 500).json({ error: err.message, code: err.code });
  }
});

module.exports = router;
