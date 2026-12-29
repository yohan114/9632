'use strict';

/**
 * Workshop operations: quotations, job cards, and technician labour (PostgreSQL 16+).
 */

const connection = require('../db');
const money = require('../lib/money');
const ledgerSvc = require('./ledger');
const { ACC } = require('./glPosting');

const ACCRUED_LABOUR = '2200';
const COGS_LABOUR = '5200';

const JOB_STATUSES = ['open', 'in-progress', 'waiting-parts', 'completed', 'invoiced', 'cancelled'];
const QUOTE_STATUSES = ['open', 'accepted', 'declined', 'expired'];

class JobError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'JobError';
    this.httpStatus = status;
  }
}

function requireDate(value, label) {
  const d = String(value || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new JobError(`A valid ${label} is required`);
  return d;
}

async function nextDocNoAsync(tx, prefix, table, column) {
  if (tx && tx.supportsAdvisoryLock) {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext(?))', [`hyd_seq:${table}`]);
  }
  const year = new Date().getFullYear();
  const rows = await tx.query(
    `SELECT ${column} AS no FROM ${table} WHERE ${column} LIKE ? ORDER BY ${column} DESC LIMIT 1`,
    [`${prefix}/${year}/%`]
  );
  let seq = 1;
  if (rows[0]) {
    const m = /(\d+)$/.exec(String(rows[0].no || ''));
    if (m) seq = Number(m[1]) + 1;
  }
  return `${prefix}/${year}/${String(seq).padStart(4, '0')}`;
}

async function createQuotationAsync(q) {
  const items = (q.items || []).filter((i) => money.num(i.qty) > 0);
  if (!items.length) throw new JobError('A quotation needs at least one line with a quantity');
  const quoteDate = requireDate(q.quoteDate, 'quote date');

  return connection.withTransaction(async (tx) => {
    const quoteNo = await nextDocNoAsync(tx, 'QTN', 'Quotations', 'QuoteNo');
    const info = await tx.execute(
      `INSERT INTO Quotations
         (QuoteNo, CustomerID, MachineID, QuoteDate, ValidUntil, Status, Notes, CreatedAt, UpdatedAt)
       VALUES (?, ?, ?, ?, ?, 'open', ?, NOW(), NOW())`,
      [quoteNo, q.customerId || null, q.machineId || null, quoteDate, q.validUntil || null, q.notes || null]
    );
    const quoteId = Number(info.lastInsertRowid);
    for (const i of items) {
      await tx.execute(
        'INSERT INTO QuotationItems (QuoteID, InventoryID, Description, Unit, Qty, Rate) VALUES (?, ?, ?, ?, ?, ?)',
        [quoteId, i.inventoryId || null, i.description || null, i.unit || null, money.num(i.qty), money.round2(i.rate)]
      );
    }
    return { quoteId, quoteNo };
  });
}

async function createJobAsync(job, outerTx = null) {
  const receivedAt = requireDate(job.receivedAt || job.JobDate || new Date().toISOString().slice(0, 10), 'received date');
  const items = (job.items || []).filter((i) => money.num(i.qty ?? i.Qty) > 0);
  const runWork = async (tx) => {
    const jobNo = await nextDocNoAsync(tx, 'JOB', 'JobCards', 'JobNo');
    const custId = job.customerId ?? job.CustomerID ?? null;
    const machId = job.machineId ?? job.MachineID ?? null;
    const w1JobIdRaw = job.w1JobCardId ?? job.W1JobCardID;
    const w1JobId = w1JobIdRaw && Number.isFinite(parseInt(w1JobIdRaw, 10)) && parseInt(w1JobIdRaw, 10) > 0 ? parseInt(w1JobIdRaw, 10) : null;
    const info = await tx.execute(
      `INSERT INTO JobCards
         (JobNo, CustomerID, MachineID, QuoteID, Description, HoseSpec, Status, Priority,
          ReceivedAt, PromisedAt, Notes, W1JobCardID, CreatedAt, UpdatedAt)
       VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, NOW(), NOW())`,
      [
        jobNo, custId, machId, job.quoteId || null,
        job.description || job.Description || null, job.hoseSpec || job.HoseSpec || null,
        job.priority || job.Priority || 'normal', receivedAt, job.promisedAt || null,
        job.notes || job.Notes || null, w1JobId,
      ]
    );
    const jobId = Number(info.lastInsertRowid);
    for (const i of items) {
      await tx.execute(
        'INSERT INTO JobCardItems (JobID, InventoryID, Description, Unit, Qty, Rate) VALUES (?, ?, ?, ?, ?, ?)',
        [
          jobId, i.inventoryId || i.itemId || null, i.description || i.Description || null,
          i.unit || i.Unit || null, money.num(i.qty ?? i.Qty), money.round2(i.rate ?? i.Rate ?? i.unitPrice),
        ]
      );
    }
    return { jobId, jobNo };
  };
  return outerTx ? runWork(outerTx) : connection.withTransaction(runWork);
}

async function quotationToJobAsync(quoteId, opts = {}) {
  const qid = Number(quoteId);
  return connection.withTransaction(async (tx) => {
    const qRows = await tx.query('SELECT * FROM Quotations WHERE QuoteID = ? FOR UPDATE', [qid]);
    const quote = qRows[0];
    if (!quote) throw new JobError(`Quotation ${qid} not found`, 404);
    if (quote.Status === 'declined') throw new JobError('That quotation was declined');

    const existing = await tx.query('SELECT JobID, JobNo FROM JobCards WHERE QuoteID = ?', [qid]);
    if (existing[0]) return { jobId: Number(existing[0].JobID), jobNo: existing[0].JobNo, alreadyConverted: true };

    const items = await tx.query('SELECT * FROM QuotationItems WHERE QuoteID = ? ORDER BY QuoteItemID', [qid]);
    const job = await createJobAsync({
      customerId: quote.CustomerID,
      machineId: quote.MachineID,
      quoteId: qid,
      description: opts.description || quote.Notes || `From quotation ${quote.QuoteNo}`,
      receivedAt: opts.receivedAt || new Date().toISOString().slice(0, 10),
      promisedAt: opts.promisedAt || null,
      items: items.map((i) => ({
        inventoryId: i.InventoryID, description: i.Description, unit: i.Unit, qty: i.Qty, rate: i.Rate,
      })),
    }, tx);
    await tx.execute("UPDATE Quotations SET Status = 'accepted', UpdatedAt = NOW() WHERE QuoteID = ?", [qid]);
    return { ...job, alreadyConverted: false };
  });
}

async function updateJobAsync(jobId, patch = {}) {
  const jid = Number(jobId);
  return connection.withTransaction(async (tx) => {
    const rows = await tx.query('SELECT * FROM JobCards WHERE JobID = ? FOR UPDATE', [jid]);
    const job = rows[0];
    if (!job) throw new JobError(`Job ${jid} not found`, 404);
    const nextStatus = patch.status ?? patch.Status;
    if (nextStatus && !JOB_STATUSES.includes(nextStatus)) throw new JobError(`Unknown job status "${nextStatus}"`);
    if (job.Status === 'invoiced' && nextStatus && nextStatus !== 'invoiced') {
      throw new JobError('An invoiced job cannot be moved back — cancel the invoice instead');
    }
    const keep = (v, prev) => (v != null ? v : prev);
    const completedAt = nextStatus === 'completed' && !job.CompletedAt
      ? (patch.completedAt || new Date().toISOString().slice(0, 10))
      : keep(patch.completedAt, job.CompletedAt);
    const w1Raw = patch.w1JobCardId !== undefined ? patch.w1JobCardId : patch.W1JobCardID;
    const w1Id = w1Raw !== undefined
      ? (w1Raw && Number.isFinite(parseInt(w1Raw, 10)) && parseInt(w1Raw, 10) > 0 ? parseInt(w1Raw, 10) : null)
      : job.W1JobCardID;

    await tx.execute(
      `UPDATE JobCards
          SET Description = ?, HoseSpec = ?, Status = ?, Priority = ?, PromisedAt = ?, Notes = ?,
              CompletedAt = ?, W1JobCardID = ?, UpdatedAt = NOW()
        WHERE JobID = ?`,
      [
        keep(patch.description ?? patch.Description, job.Description),
        keep(patch.hoseSpec ?? patch.HoseSpec, job.HoseSpec),
        keep(nextStatus, job.Status),
        keep(patch.priority ?? patch.Priority, job.Priority),
        keep(patch.promisedAt, job.PromisedAt),
        keep(patch.notes ?? patch.Notes, job.Notes),
        completedAt,
        w1Id ?? null,
        jid,
      ]
    );
    if (Array.isArray(patch.items)) {
      if (job.Status === 'invoiced') throw new JobError('An invoiced job can no longer be edited');
      await tx.execute('DELETE FROM JobCardItems WHERE JobID = ?', [jid]);
      for (const i of patch.items.filter((x) => money.num(x.qty ?? x.Qty) > 0)) {
        await tx.execute(
          'INSERT INTO JobCardItems (JobID, InventoryID, Description, Unit, Qty, Rate) VALUES (?, ?, ?, ?, ?, ?)',
          [
            jid, i.inventoryId || i.itemId || null, i.description || i.Description || null,
            i.unit || i.Unit || null, money.num(i.qty ?? i.Qty), money.round2(i.rate ?? i.Rate ?? i.unitPrice),
          ]
        );
      }
    }
    const updated = await tx.query('SELECT * FROM JobCards WHERE JobID = ?', [jid]);
    return updated[0];
  });
}

async function addJobLabourAsync(jobId, labour) {
  const jid = Number(jobId);
  const units = money.num(labour.units);
  const rate = money.round2(labour.rate);
  const amount = money.round2(units * rate);
  if (!(amount > 0)) throw new JobError('Labour must have a quantity and a rate');

  return connection.withTransaction(async (tx) => {
    const jRows = await tx.query('SELECT * FROM JobCards WHERE JobID = ?', [jid]);
    const job = jRows[0];
    if (!job) throw new JobError(`Job ${jid} not found`, 404);
    const info = await tx.execute(
      `INSERT INTO JobLabour
         (JobID, WorkerID, WorkType, Units, UnitLabel, Rate, Amount, Notes, CreatedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
      [jid, labour.workerId || null, labour.workType || 'crimping', units, labour.unitLabel || 'end', rate, amount, labour.notes || null]
    );
    const jobLabourId = Number(info.lastInsertRowid);
    const posting = await ledgerSvc.postEntryAsync({
      date: String(job.CompletedAt || job.ReceivedAt || new Date().toISOString()).slice(0, 10),
      memo: `Technician labour on ${job.JobNo}`,
      sourceType: 'job-labour',
      sourceID: jobLabourId,
      postedBy: labour.postedBy,
      lines: [
        { accountCode: COGS_LABOUR, debit: amount, memo: `${labour.workType || 'crimping'} — ${job.JobNo}` },
        { accountCode: ACCRUED_LABOUR, credit: amount, memo: 'Owed to the technician' },
      ],
    }, tx);
    return { jobLabourId, amount, posting };
  });
}

async function payJobLabourAsync(p) {
  const ids = [...new Set((p.jobLabourIds || []).map(Number).filter((n) => Number.isFinite(n) && n > 0))].sort((a, b) => a - b);
  if (!ids.length) throw new JobError('Select at least one piece of labour to pay');
  const paymentDate = requireDate(p.paymentDate || new Date().toISOString().slice(0, 10), 'payment date');

  return connection.withTransaction(async (tx) => {
    const rows = await tx.query(
      `SELECT * FROM JobLabour WHERE JobLabourID IN (${ids.map(() => '?').join(',')}) ORDER BY JobLabourID ASC FOR UPDATE`,
      ids
    );
    if (rows.length !== ids.length) throw new JobError('Some labour records were not found', 404);
    const already = rows.filter((r) => r.LabourPaymentID);
    if (already.length) throw new JobError(`Already paid: ${already.map((r) => r.JobLabourID).join(', ')}`, 409);

    const amount = money.round2(rows.reduce((a, r) => a + money.num(r.Amount), 0));
    if (!(amount > 0)) throw new JobError('Nothing to pay');
    const workerId = p.workerId || rows[0].WorkerID || null;
    const period = paymentDate.slice(0, 7);

    const info = await tx.execute(
      `INSERT INTO LabourPayments
         (WorkerID, Amount, PayPeriod, PaymentDate, Method, Notes, CreatedAt)
       VALUES (?, ?, ?, ?, ?, ?, NOW())`,
      [workerId, amount, period, paymentDate, p.method || 'Cash', p.notes || `Technician payout for ${rows.length} job(s)`]
    );
    const labourPaymentId = Number(info.lastInsertRowid);
    for (const r of rows) {
      await tx.execute('UPDATE JobLabour SET LabourPaymentID = ? WHERE JobLabourID = ?', [labourPaymentId, Number(r.JobLabourID)]);
    }

    const cashAccount = /bank|transfer|cheque|card/i.test(p.method || '') ? ACC.BANK : ACC.CASH;
    const posting = await ledgerSvc.postEntryAsync({
      date: paymentDate,
      memo: `Technician paid for ${rows.length} job(s)`,
      sourceType: 'labour',
      sourceID: labourPaymentId,
      postedBy: p.postedBy,
      lines: [
        { accountCode: ACCRUED_LABOUR, debit: amount, memo: 'Clearing the accrual' },
        { accountCode: cashAccount, credit: amount, memo: p.method || 'Cash' },
      ],
    }, tx);

    return { labourPaymentId, amount, jobLabourIds: ids, posting };
  });
}

async function labourOwedAsync() {
  const rows = await connection.query(`
    SELECT jl.JobLabourID, jl.JobID, jl.WorkType, jl.Units, jl.UnitLabel, jl.Rate, jl.Amount,
           j.JobNo, j.CompletedAt, j.ReceivedAt,
           w.WorkerID, COALESCE(w.Name, 'Unassigned') AS WorkerName
      FROM JobLabour jl
      JOIN JobCards j ON j.JobID = jl.JobID
      LEFT JOIN Workers w ON w.WorkerID = jl.WorkerID
     WHERE jl.LabourPaymentID IS NULL
     ORDER BY WorkerName, j.JobNo
  `);
  const byWorker = new Map();
  for (const r of rows) {
    const key = r.WorkerID || 0;
    if (!byWorker.has(key)) byWorker.set(key, { workerId: r.WorkerID, workerName: r.WorkerName, amount: 0, items: [] });
    const w = byWorker.get(key);
    w.amount = money.round2(w.amount + money.num(r.Amount));
    w.items.push(r);
  }
  return {
    workers: [...byWorker.values()],
    total: money.round2(rows.reduce((a, r) => a + money.num(r.Amount), 0)),
    count: rows.length,
  };
}

async function invoicePayloadForAsync(jobId) {
  const jid = Number(jobId);
  const jobRows = await connection.query(`
    SELECT j.*, c.Name AS CustomerName, c.Address AS CustomerAddress, m.Name AS MachineName
      FROM JobCards j
      LEFT JOIN Customers c ON c.CustomerID = j.CustomerID
      LEFT JOIN Machines m ON m.MachineID = j.MachineID
     WHERE j.JobID = ?
  `, [jid]);
  const job = jobRows[0];
  if (!job) throw new JobError(`Job ${jid} not found`, 404);
  if (job.InvoiceID) throw new JobError(`${job.JobNo} has already been invoiced`);
  if (job.Status === 'cancelled') throw new JobError('A cancelled job cannot be invoiced');

  const items = await connection.query(`
    SELECT i.*, inv.Cost, inv.MarketMid
      FROM JobCardItems i
      LEFT JOIN Inventory inv ON inv.InventoryID = i.InventoryID
     WHERE i.JobID = ?
     ORDER BY i.JobItemID
  `, [jid]);
  if (!items.length) throw new JobError(`${job.JobNo} has no lines to invoice`);

  return {
    job,
    payload: {
      billedToName: job.MachineName || job.CustomerName || '',
      billedToAddress: job.CustomerAddress || '',
      customerId: job.CustomerID,
      machineId: job.MachineID,
      jobId: jid,
      w1JobCardId: job.W1JobCardID || null,
      items: items.map((i) => ({
        inventoryId: i.InventoryID,
        description: i.Description || '',
        unit: i.Unit || '',
        qty: i.Qty,
        rate: i.Rate,
        cost: i.InventoryID ? money.num(i.Cost) : 0,
        marketMid: i.InventoryID ? money.num(i.MarketMid) : 0,
      })),
    },
  };
}

async function markInvoicedAsync(jobId, invoiceId) {
  await connection.withTransaction(async (tx) => {
    await tx.execute("UPDATE JobCards SET InvoiceID = ?, Status = 'invoiced', UpdatedAt = NOW() WHERE JobID = ?", [Number(invoiceId), Number(jobId)]);
    await tx.execute('UPDATE Invoices SET JobID = ? WHERE InvoiceID = ?', [Number(jobId), Number(invoiceId)]);
  });
}

module.exports = {
  JobError, JOB_STATUSES, QUOTE_STATUSES, ACCRUED_LABOUR, COGS_LABOUR,
  createQuotationAsync, quotationToJobAsync,
  createJobAsync, updateJobAsync,
  addJobLabourAsync, payJobLabourAsync, labourOwedAsync,
  invoicePayloadForAsync, markInvoicedAsync,
};
