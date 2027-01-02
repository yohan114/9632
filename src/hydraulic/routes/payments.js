'use strict';
const express = require('express');
const connection = require('../db');
const money = require('../lib/money');
const sql = require('../lib/sql');
const billing = require('../services/billing');
const glPosting = require('../services/glPosting');
const revision = require('../services/invoiceRevision');
const { invoiceMutex } = require('../lib/mutex');
const auditLog = require('../lib/auditLog');
const { runIdempotentTxAsync } = require('../lib/idempotency');
const router = express.Router();

function runPaymentWork(fn) {
    return connection.withTransaction(fn);
}

function normalizedCustomerName(inv) {
    return String((inv && inv.BilledToName) || '').trim().toLowerCase();
}

function sameInvoiceCustomer(sourceInv, targetInv) {
    const srcCid = sourceInv && sourceInv.CustomerID != null && Number(sourceInv.CustomerID) > 0
        ? Number(sourceInv.CustomerID) : null;
    const tgtCid = targetInv && targetInv.CustomerID != null && Number(targetInv.CustomerID) > 0
        ? Number(targetInv.CustomerID) : null;
    if (srcCid != null || tgtCid != null) {
        return srcCid != null && tgtCid != null && srcCid === tgtCid;
    }
    const srcName = normalizedCustomerName(sourceInv);
    const tgtName = normalizedCustomerName(targetInv);
    return Boolean(srcName && tgtName && srcName === tgtName);
}

async function sumLivePayments(invoiceId, queryFn = (s, p) => connection.query(s, p)) {
    const rows = await queryFn(
        `SELECT COALESCE(SUM(Amount), 0) AS total_paid FROM Payments WHERE InvoiceID = ? AND VoidedAt IS NULL`,
        [sql.n(invoiceId)]
    );
    const row = rows && rows[0];
    return money.round2(money.num(row && (row.total_paid ?? row.TotalPaid ?? row.total ?? row.Total)));
}

router.get('/api/invoices/:id/payments', async (req, res) => {
    try {
        const id = sql.n(req.params.id);
        const invoice = await connection.query(`SELECT GrandTotal, AmountPaid, Status, IsInternal, COALESCE(IsWarranty, 0) AS IsWarranty FROM Invoices WHERE InvoiceID = ${id}`);
        if (invoice.length === 0) return res.status(404).json({ error: 'Invoice not found' });
        let payments = [];
        try {
            payments = await connection.query(`SELECT * FROM Payments WHERE InvoiceID = ${id} ORDER BY PaymentID ASC`);
        } catch (_) { /* Payments table not migrated yet */ }
        let allocations = [];
        try {
            allocations = await connection.query(`SELECT * FROM ReceiptAllocations WHERE InvoiceID = ${id} ORDER BY AllocationID ASC`);
        } catch (_) {}
        const isInternal = Boolean(invoice[0].IsInternal);
        const isWarranty = Boolean(invoice[0].IsWarranty);
        const pay = billing.paymentStatus(invoice[0].GrandTotal, invoice[0].AmountPaid);
        // Only a finalized external non-warranty invoice can carry an outstanding balance; drafts,
        // cancelled, superseded, warranty, and internal fleet invoices report zero so they never look like
        // receivables.
        const isFinalized = invoice[0].Status === 'Finalized';
        res.json({
            invoiceId: id,
            invoiceStatus: invoice[0].Status,
            grandTotal: money.round2(invoice[0].GrandTotal),
            amountPaid: pay.amountPaid,
            balance: isFinalized && !isInternal && !isWarranty ? pay.balance : 0,
            status: isFinalized ? (isWarranty ? 'Warranty' : (isInternal ? 'Internal' : pay.status)) : invoice[0].Status,
            payments,
            allocations,
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


router.post('/api/invoices/:id/payments', async (req, res) => {
    try {
        const id = sql.n(req.params.id);
        const body = req.body || {};

        // T21: Protected extra fields submitted must be rejected
        const FORBIDDEN_FIELDS = ['AmountPaid', 'amountPaid', 'IsInternal', 'isInternal', 'Status', 'status', 'Role', 'role'];
        for (const f of FORBIDDEN_FIELDS) {
            if (body[f] !== undefined) {
                return res.status(400).json({
                    error: `Protected field '${f}' cannot be supplied by the client. Server derives all payment totals and state.`,
                    code: 'INVALID_PROTECTED_FIELD',
                });
            }
        }

        const amount = money.round2(body.amount);
        if (!(amount > 0)) return res.status(400).json({ error: 'Payment amount must be greater than zero.' });

        const actorId = (req.user && (req.user.sub || req.user.username)) || 'cashier';
        const allocatedAt = sql.dbDate(body.date) === 'NULL' ? new Date().toISOString().slice(0, 10) : String(body.date).slice(0, 10);
        const key = req.headers['idempotency-key'] || body.idempotencyKey || null;

        const out = await invoiceMutex.runExclusive(() => runIdempotentTxAsync({
            key,
            actorId,
            operation: 'invoice_payment',
            reqBody: { invoiceId: id, ...body },
            workFn: async (tx) => {
                // Lock the invoice row FIRST so concurrent payments strictly serialize and cannot overpay
                const invoice = await tx.query(
                    'SELECT GrandTotal, AmountPaid, Status, IsInternal, COALESCE(IsWarranty, 0) AS IsWarranty, CustomerID, BilledToName FROM Invoices WHERE InvoiceID = ? FOR UPDATE',
                    [id]
                );
                if (invoice.length === 0) { const e = new Error('Invoice not found'); e.httpStatus = 404; throw e; }
                if (body.customerId !== undefined && body.customerId !== null && String(body.customerId).trim() !== '') {
                    const reqCid = Number(body.customerId);
                    const invCid = invoice[0].CustomerID != null && Number(invoice[0].CustomerID) > 0
                        ? Number(invoice[0].CustomerID) : null;
                    if (!Number.isFinite(reqCid) || invCid == null || reqCid !== invCid) {
                        const e = new Error('Payment customer does not match the target invoice customer.');
                        e.httpStatus = 409;
                        e.code = 'CROSS_CUSTOMER_PAYMENT';
                        throw e;
                    }
                }
                if (Number(invoice[0].IsWarranty) === 1) {
                    const e = new Error('Payments cannot be recorded against zero-charge Warranty Repair invoices.');
                    e.httpStatus = 409;
                    e.code = 'WARRANTY_NO_CHARGE';
                    throw e;
                }
                if (Number(invoice[0].IsInternal) === 1) {
                    const e = new Error('Payments cannot be recorded against internal company work.');
                    e.httpStatus = 409;
                    throw e;
                }
                if (invoice[0].Status !== 'Finalized') {
                    const e = new Error(`Payments can only be recorded against finalized invoices (this one is ${invoice[0].Status}).`);
                    e.httpStatus = 400;
                    throw e;
                }

                // Check balance against authoritative non-voided Payments rows so a stale
                // Invoices.AmountPaid value can never allow duplicate/over-payments.
                const livePaid = await sumLivePayments(id, (s, p) => tx.query(s, p));
                const current = billing.paymentStatus(invoice[0].GrandTotal, livePaid);
                if (amount > current.balance + 0.005) {
                    const e = new Error(`Payment ${money.formatLKR(amount)} exceeds the outstanding balance ${money.formatLKR(current.balance)}.`);
                    e.httpStatus = 400;
                    throw e;
                }

                const insRes = await tx.execute(
                    `INSERT INTO Payments (InvoiceID, Amount, PaymentDate, Method, Notes, CreatedAt)
                     VALUES (${id}, ${amount}, ${sql.dbDate(body.date) === 'NULL' ? 'Now()' : sql.dbDate(body.date)}, ${sql.q(body.method || 'Cash')}, ${sql.q(body.notes)}, Now())`
                );
                const paymentId = Number(insRes && insRes.lastInsertRowid);
                if (!Number.isFinite(paymentId) || paymentId <= 0) {
                    const e = new Error('Failed to create payment record (missing PaymentID).');
                    e.httpStatus = 500;
                    throw e;
                }

                await tx.execute(
                    `INSERT INTO ReceiptAllocations (PaymentID, InvoiceID, Amount, AllocatedAt, AllocatedBy)
                     VALUES (?, ?, ?, ?, ?)`,
                    [paymentId, id, amount, allocatedAt, actorId]
                );

                const newPaid = await sumLivePayments(id, (s, p) => tx.query(s, p));
                const pay = billing.paymentStatus(invoice[0].GrandTotal, newPaid);
                await tx.execute(
                    `UPDATE Invoices SET AmountPaid = ?, PaymentStatus = ? WHERE InvoiceID = ?`,
                    [pay.amountPaid, pay.status, id]
                );

                const posting = await glPosting.postPaymentAsync(paymentId, { postedBy: req.user && req.user.username }, tx);

                await auditLog.recordBusinessAuditAsync(tx, {
                    actorId,
                    actorRole: req.user && req.user.role,
                    action: 'payment_received',
                    entityType: 'Payments',
                    entityId: String(paymentId),
                    payloadAfter: { paymentId, invoiceId: id, amount, method: body.method || 'Cash' },
                    reason: body.notes || 'Customer invoice payment receipt',
                });

                return {
                    success: true,
                    paymentId,
                    amountPaid: pay.amountPaid,
                    balance: pay.balance,
                    status: pay.status,
                    posting,
                };
            },
        }));

        if (out.replayed) res.setHeader('Idempotent-Replayed', 'true');
        if (out.status < 400 && !out.replayed && out.body) {
            res.locals.audit = {
                entity: 'payment',
                entityId: out.body.paymentId,
                action: 'create',
                after: {
                    invoiceId: id,
                    amount,
                    method: body.method || 'Cash',
                    amountPaid: out.body.amountPaid,
                    balance: out.body.balance,
                    status: out.body.status,
                },
            };
        }
        res.status(out.status).json(out.body);
    } catch (err) {
        res.status(err.httpStatus || 500).json({ error: err.message, code: err.code });
    }
});

// Reallocate payment between invoices (T11)
router.post('/api/payments/:id/reallocate', async (req, res) => {
    try {
        const paymentId = sql.n(req.params.id);
        const body = req.body || {};
        const targetInvoiceId = sql.n(body.targetInvoiceId);
        if (!targetInvoiceId) return res.status(400).json({ error: 'targetInvoiceId is required.' });
        const actorId = (req.user && (req.user.sub || req.user.username)) || 'system';

        const result = await invoiceMutex.runExclusive(() => runPaymentWork(async (tx) => {
            const payRows = await tx.query('SELECT * FROM Payments WHERE PaymentID = ? FOR UPDATE', [paymentId]);
            const payment = payRows[0];
            if (!payment) { const e = new Error('Payment not found.'); e.httpStatus = 404; throw e; }
            if (payment.VoidedAt) { const e = new Error('Cannot reallocate a voided payment.'); e.httpStatus = 400; throw e; }

            const sourceInvoiceId = Number(payment.InvoiceID);
            if (sourceInvoiceId === targetInvoiceId) {
                const e = new Error('Target invoice must be different from source invoice.'); e.httpStatus = 400; throw e; }

            // Lock source and target invoices in deterministic ascending InvoiceID order (deadlock-free)
            const lockOrder = [sourceInvoiceId, targetInvoiceId].sort((a, b) => a - b);
            const lockedMap = new Map();
            for (const invId of lockOrder) {
                const rows = await tx.query('SELECT * FROM Invoices WHERE InvoiceID = ? FOR UPDATE', [invId]);
                if (rows[0]) lockedMap.set(invId, rows[0]);
            }
            const sourceInv = lockedMap.get(sourceInvoiceId);
            const targetInv = lockedMap.get(targetInvoiceId);
            if (!sourceInv || !targetInv) { const e = new Error('Source or target invoice not found.'); e.httpStatus = 404; throw e; }
            if (targetInv.Status !== 'Finalized') { const e = new Error('Target invoice must be Finalized.'); e.httpStatus = 400; throw e; }
            if (Number(targetInv.IsWarranty) === 1) { const e = new Error('Cannot reallocate payment to a zero-charge Warranty Repair invoice.'); e.httpStatus = 409; throw e; }
            if (Number(targetInv.IsInternal) === 1) { const e = new Error('Cannot reallocate payment to internal work.'); e.httpStatus = 409; throw e; }
            if (!sameInvoiceCustomer(sourceInv, targetInv)) {
                const e = new Error('Cannot reallocate payment across different customers. Void or refund the payment on the source customer instead.');
                e.httpStatus = 409;
                e.code = 'CROSS_CUSTOMER_REALLOCATION';
                throw e;
            }

            const moveAmount = money.round2(payment.Amount);
            const amount = body.amount != null ? money.round2(Number(body.amount)) : moveAmount;
            if (!(amount > 0) || amount > moveAmount + 0.005) {
                const e = new Error('Reallocation amount exceeds payment amount.'); e.httpStatus = 400; throw e;
            }
            if (Math.abs(amount - moveAmount) > 0.005) {
                const e = new Error('Reallocation must match the full payment amount to keep receipt allocations and GL aligned.');
                e.httpStatus = 400;
                e.code = 'PARTIAL_REALLOCATION_UNSUPPORTED';
                throw e;
            }

            const tgtLiveBefore = await sumLivePayments(targetInvoiceId, (s, p) => tx.query(s, p));
            const tgtBefore = billing.paymentStatus(targetInv.GrandTotal, tgtLiveBefore);
            if (moveAmount > tgtBefore.balance + 0.005) {
                const e = new Error(`Payment ${money.formatLKR(moveAmount)} exceeds target invoice balance ${money.formatLKR(tgtBefore.balance)}.`);
                e.httpStatus = 400;
                throw e;
            }

            await tx.execute('UPDATE Payments SET InvoiceID = ? WHERE PaymentID = ?', [targetInvoiceId, paymentId]);
            await tx.execute('DELETE FROM ReceiptAllocations WHERE PaymentID = ?', [paymentId]);
            await tx.execute(
                `INSERT INTO ReceiptAllocations (PaymentID, InvoiceID, Amount, AllocatedAt, AllocatedBy)
                 VALUES (?, ?, ?, Now(), ?)`,
                [paymentId, targetInvoiceId, amount, actorId]
            );

            const srcPaid = await sumLivePayments(sourceInvoiceId, (s, p) => tx.query(s, p));
            const srcPay = billing.paymentStatus(sourceInv.GrandTotal, srcPaid);
            await tx.execute('UPDATE Invoices SET AmountPaid = ?, PaymentStatus = ? WHERE InvoiceID = ?', [srcPay.amountPaid, srcPay.status, sourceInvoiceId]);

            const tgtPaid = await sumLivePayments(targetInvoiceId, (s, p) => tx.query(s, p));
            const tgtPay = billing.paymentStatus(targetInv.GrandTotal, tgtPaid);
            await tx.execute('UPDATE Invoices SET AmountPaid = ?, PaymentStatus = ? WHERE InvoiceID = ?', [tgtPay.amountPaid, tgtPay.status, targetInvoiceId]);

            await auditLog.recordBusinessAuditAsync(tx, {
                actorId,
                actorRole: req.user && req.user.role,
                action: 'payment_reallocated',
                entityType: 'Payments',
                entityId: String(paymentId),
                payloadBefore: { invoiceId: sourceInvoiceId, amount: payment.Amount },
                payloadAfter: { invoiceId: targetInvoiceId, amount },
                reason: body.notes || `Reallocated from Invoice #${sourceInv.InvoiceNo} to #${targetInv.InvoiceNo}`,
            });

            return {
                success: true,
                paymentId,
                sourceInvoiceId,
                targetInvoiceId,
                amount,
                sourceAmountPaid: srcPay.amountPaid,
                sourceStatus: srcPay.status,
                targetAmountPaid: tgtPay.amountPaid,
                targetStatus: tgtPay.status,
            };
        }));

        res.json(result);
    } catch (err) {
        res.status(err.httpStatus || 500).json({ error: err.message, code: err.code });
    }
});


// Void a payment recorded in error.
//
// The row is never deleted — money that moved is a fact even when it moved by
// mistake. It is stamped, its journal is reversed, and the invoice's AmountPaid
// is re-derived from what is still standing. This is also what unblocks Cancel:
// an invoice can only be cancelled once nothing is paid against it.
router.post('/api/payments/:id/void', async (req, res) => {
    try {
        const reason = String((req.body && req.body.reason) || '').trim();
        if (!reason) return res.status(400).json({ error: 'Say why the payment is being voided — the reason is kept on the record.' });

        const result = await invoiceMutex.runExclusive(() => revision.voidPaymentAsync(sql.n(req.params.id), {
            reason,
            actor: (req.user && (req.user.username || req.user.sub)) || null,
        }));
        res.locals.audit = {
            entity: 'payment',
            entityId: result.paymentId,
            action: 'void',
            before: { invoiceId: result.invoiceId, amount: result.amount },
            after: { reason, amountPaid: result.amountPaid },
        };
        res.json({ success: true, ...result });
    } catch (err) {
        res.status(err.httpStatus || 500).json({ error: err.message });
    }
});


module.exports = router;
