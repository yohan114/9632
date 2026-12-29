'use strict';

/**
 * Revising a posted invoice, and voiding a payment (PostgreSQL 16+).
 */

const connection = require('../db');
const money = require('../lib/money');
const sql = require('../lib/sql');
const invoiceNoLib = require('../lib/invoiceNo');
const billing = require('./billing');
const ledgerSvc = require('./ledger');

class RevisionError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'RevisionError';
    this.httpStatus = status;
  }
}

const CARRIED_COLUMNS = ['CustomerID', 'MachineID', 'IsInternal', 'JobID', 'TechChargePaid'];

function carriedValues(original) {
  return CARRIED_COLUMNS.map((c) => {
    const v = original[c];
    return v == null || v === '' ? 'NULL' : String(sql.n(v));
  });
}

async function livePaidTotal(invoiceId, tx = null) {
  const conn = tx || connection;
  const rows = await conn.query(
    `SELECT COALESCE(SUM(Amount), 0) AS total_paid FROM Payments WHERE InvoiceID = ${sql.n(invoiceId)} AND VoidedAt IS NULL`
  );
  const row = rows && rows[0];
  return money.round2(money.num(row && (row.total_paid ?? row.TotalPaid ?? row.total ?? row.Total)));
}

async function originalStock(invoiceId, tx = null) {
  const conn = tx || connection;
  return conn.query(
    `SELECT InventoryID, SUM(Qty) AS Qty FROM InvoiceItems
     WHERE InvoiceID = ${sql.n(invoiceId)} AND InventoryID IS NOT NULL
     GROUP BY InventoryID`
  );
}

async function originalCostBasis(invoiceId, tx = null) {
  const conn = tx || connection;
  const rows = await conn.query(
    `SELECT InventoryID, SUM(Qty) AS Qty, MAX(UnitCostAtBilling) AS Cost FROM InvoiceItems
     WHERE InvoiceID = ${sql.n(invoiceId)} AND InventoryID IS NOT NULL AND UnitCostAtBilling IS NOT NULL
     GROUP BY InventoryID`
  );
  const byId = new Map();
  for (const r of rows) {
    byId.set(Number(r.InventoryID), { cost: money.num(r.Cost), qty: money.num(r.Qty) });
  }
  return byId;
}

async function loadRevisable(invoiceId, tx = null, { lock = false } = {}) {
  const conn = tx || connection;
  const rows = await conn.query(
    `SELECT * FROM Invoices WHERE InvoiceID = ${sql.n(invoiceId)}${lock ? ' FOR UPDATE' : ''}`
  );
  if (rows.length === 0) throw new RevisionError('Invoice not found', 404);
  const inv = rows[0];

  if (inv.Status === 'Draft') {
    throw new RevisionError(
      `${inv.InvoiceNo} is still a draft — edit it directly instead of revising it.`, 409);
  }
  if (inv.Status === 'Cancelled') {
    throw new RevisionError(`${inv.InvoiceNo} was cancelled. A cancelled invoice is not revised — raise a new one.`, 409);
  }
  if (inv.Status === 'Revised') {
    const by = await conn.query(
      `SELECT InvoiceNo FROM Invoices WHERE InvoiceID = ${sql.n(inv.SupersededBy)}`);
    const replacement = by.length ? by[0].InvoiceNo : 'a later revision';
    throw new RevisionError(
      `${inv.InvoiceNo} has already been revised — it was replaced by ${replacement}. Revise that one instead.`, 409);
  }
  if (inv.Status !== 'Finalized') {
    throw new RevisionError(`${inv.InvoiceNo} is ${inv.Status} and cannot be revised.`, 409);
  }
  return inv;
}

async function chain(invoiceId) {
  const rows = await connection.query(`SELECT InvoiceNo FROM Invoices WHERE InvoiceID = ${sql.n(invoiceId)}`);
  if (rows.length === 0) throw new RevisionError('Invoice not found', 404);
  const base = invoiceNoLib.baseNo(rows[0].InvoiceNo);
  const all = await connection.query(
    `SELECT InvoiceID, InvoiceNo, InvoiceDate, Status, GrandTotal, AmountPaid, RevisionNo,
            RevisionOf, SupersededBy, RevisedAt, RevisedBy, RevisionReason
     FROM Invoices
     WHERE InvoiceNo = ${sql.q(base)} OR InvoiceNo LIKE ${sql.q(`${base}-R%`)}`
  );
  return all
    .filter((r) => invoiceNoLib.baseNo(r.InvoiceNo) === base)
    .sort((a, b) => invoiceNoLib.revisionIndex(a.InvoiceNo) - invoiceNoLib.revisionIndex(b.InvoiceNo));
}

async function isClosedAsync(date, tx = null) {
  const d = String(date || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  return (await ledgerSvc.periodStatusAsync(d.slice(0, 7), tx)) === 'closed';
}

async function correctionDateAsync(originalDate, fallbackDate, tx = null) {
  const original = String(originalDate || '').slice(0, 10);
  const fallback = String(fallbackDate || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(original)) return fallback;
  return (await isClosedAsync(original, tx)) ? fallback : original;
}

async function assertPostableAsync(date, tx = null) {
  if (await isClosedAsync(date, tx)) {
    throw new RevisionError(
      `Period ${String(date).slice(0, 7)} is closed, so the correction cannot reach the books. `
      + 'Give the revision a date in an open period, or reopen that period first.', 409);
  }
}

async function reversePaymentJournalAsync(paymentId, opts = {}, tx = null) {
  const conn = tx || connection;
  const journalId = await ledgerSvc.isPostedAsync('payment', paymentId, conn);
  if (!journalId) return null;
  const already = await conn.query('SELECT JournalID FROM JournalEntries WHERE ReversalOf = ?', [journalId]);
  if (already[0]) return null;
  return ledgerSvc.reverseEntryAsync(journalId, opts, conn);
}

async function reverseInvoiceJournalAsync(invoiceId, opts = {}, tx = null) {
  const conn = tx || connection;
  const journalId = await ledgerSvc.isPostedAsync('invoice', invoiceId, conn);
  if (!journalId) return null;
  const already = await conn.query('SELECT JournalID FROM JournalEntries WHERE ReversalOf = ?', [journalId]);
  if (already[0]) return null;
  return ledgerSvc.reverseEntryAsync(journalId, opts, conn);
}

async function voidPaymentAsync(paymentId, opts = {}) {
  const id = sql.n(paymentId);
  return connection.withTransaction(async (tx) => {
    const rows = await tx.query('SELECT * FROM Payments WHERE PaymentID = ? FOR UPDATE', [id]);
    if (!rows.length) throw new RevisionError('Payment not found', 404);
    const payment = rows[0];
    if (payment.VoidedAt) throw new RevisionError('That payment has already been voided.', 409);

    const invoiceId = money.num(payment.InvoiceID);
    const inv = await tx.query('SELECT GrandTotal FROM Invoices WHERE InvoiceID = ? FOR UPDATE', [invoiceId]);
    const grandTotal = inv.length ? inv[0].GrandTotal : 0;

    if (await ledgerSvc.isPostedAsync('payment', id, tx)) {
      await assertPostableAsync(payment.PaymentDate, tx);
    }

    await tx.execute(
      'UPDATE Payments SET VoidedAt = NOW(), VoidedBy = ?, VoidReason = ? WHERE PaymentID = ?',
      [opts.actor || null, opts.reason || null, id]
    );
    const paidRows = await tx.query(
      'SELECT COALESCE(SUM(Amount), 0) AS total_paid FROM Payments WHERE InvoiceID = ? AND VoidedAt IS NULL',
      [invoiceId]
    );
    const paid = money.round2(money.num(paidRows[0] && (paidRows[0].total_paid ?? paidRows[0].TotalPaid)));
    const pay = billing.paymentStatus(grandTotal, paid);
    await tx.execute(
      'UPDATE Invoices SET AmountPaid = ?, PaymentStatus = ? WHERE InvoiceID = ?',
      [pay.amountPaid, pay.status, invoiceId]
    );

    const reversal = await reversePaymentJournalAsync(id, {
      postedBy: opts.actor,
      memo: `Payment voided — ${opts.reason || 'no reason given'}`,
    }, tx);

    return {
      paymentId: id,
      invoiceId,
      amount: money.round2(payment.Amount),
      amountPaid: pay.amountPaid,
      balance: pay.balance,
      status: pay.status,
      paymentStatus: pay.status,
      reversal,
    };
  });
}

module.exports = {
  RevisionError,
  CARRIED_COLUMNS,
  carriedValues,
  livePaidTotal,
  originalStock,
  originalCostBasis,
  loadRevisable,
  chain,
  isClosedAsync,
  correctionDateAsync,
  assertPostableAsync,
  reversePaymentJournalAsync,
  reverseInvoiceJournalAsync,
  voidPaymentAsync,
};
