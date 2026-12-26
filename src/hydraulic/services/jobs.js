'use strict';

/**
 * Workshop operations: quotations, job cards, and technician labour.
 *
 *   Quotation  →  Job Card  →  Invoice
 *                    ↓
 *                 JobLabour  →  a real Worker, accrued then paid
 *
 * The labour treatment is the part that changes how the books read. Technician
 * work is EARNED when the job is completed and PAID later, so it accrues:
 *
 *   Job completed   Dr Cost of Sales — Technical Labour   Cr Accrued Technical Labour
 *   Worker paid     Dr Accrued Technical Labour           Cr Cash / Bank
 *
 * Before this, a payout hit Wages directly and the liability never existed, so
 * the balance sheet never showed what was owed to the worker. Account 2200 was
 * seeded in migration 0005 for exactly this and had nothing posted to it.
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

/** Next document number for a prefix, e.g. JOB/2026/0007. */
function nextDocNo(prefix, table, column) {
  const year = new Date().getFullYear();
  const row = connection._db.prepare(
    `SELECT ${column} AS no FROM ${table} WHERE ${column} LIKE ? ORDER BY ${column} DESC LIMIT 1`
  ).get(`${prefix}/${year}/%`);
  let seq = 1;
  if (row) {
    const m = /(\d+)$/.exec(row.no);
    if (m) seq = Number(m[1]) + 1;
  }
  return `${prefix}/${year}/${String(seq).padStart(4, '0')}`;
}

function requireDate(value, label) {
  const d = String(value || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new JobError(`A valid ${label} is required`);
  return d;
}

// ------------------------------------------------------------- quotations

function createQuotation(q) {
  const db = connection._db;
  const items = (q.items || []).filter((i) => money.num(i.qty) > 0);
  if (!items.length) throw new JobError('A quotation needs at least one line with a quantity');
  const quoteDate = requireDate(q.quoteDate, 'quote date');

  return db.transaction(() => {
    const quoteNo = nextDocNo('QTN', 'Quotations', 'QuoteNo');
    const info = db.prepare(`INSERT INTO Quotations
      (QuoteNo, CustomerID, MachineID, QuoteDate, ValidUntil, Status, Notes, CreatedAt, UpdatedAt)
      VALUES (?, ?, ?, ?, ?, 'open', ?, datetime('now','localtime'), datetime('now','localtime'))`)
      .run(quoteNo, q.customerId || null, q.machineId || null, quoteDate, q.validUntil || null, q.notes || null);

    const ins = db.prepare(`INSERT INTO QuotationItems
      (QuoteID, InventoryID, Description, Unit, Qty, Rate) VALUES (?, ?, ?, ?, ?, ?)`);
    for (const i of items) {
      ins.run(info.lastInsertRowid, i.inventoryId || null, i.description || null,
        i.unit || null, money.num(i.qty), money.round2(i.rate));
    }
    return { quoteId: info.lastInsertRowid, quoteNo };
  })();
}

/** Turn an accepted quotation into a job card, carrying its lines across. */
function quotationToJob(quoteId, opts = {}) {
  const db = connection._db;
  const quote = db.prepare('SELECT * FROM Quotations WHERE QuoteID = ?').get(quoteId);
  if (!quote) throw new JobError(`Quotation ${quoteId} not found`, 404);
  if (quote.Status === 'declined') throw new JobError('That quotation was declined');

  const existing = db.prepare('SELECT JobID, JobNo FROM JobCards WHERE QuoteID = ?').get(quoteId);
  if (existing) return { jobId: existing.JobID, jobNo: existing.JobNo, alreadyConverted: true };

  const items = db.prepare('SELECT * FROM QuotationItems WHERE QuoteID = ? ORDER BY QuoteItemID').all(quoteId);
  const job = createJob({
    customerId: quote.CustomerID,
    machineId: quote.MachineID,
    quoteId,
    description: opts.description || quote.Notes || `From quotation ${quote.QuoteNo}`,
    receivedAt: opts.receivedAt || new Date().toISOString().slice(0, 10),
    promisedAt: opts.promisedAt || null,
    items: items.map((i) => ({
      inventoryId: i.InventoryID, description: i.Description,
      unit: i.Unit, qty: i.Qty, rate: i.Rate,
    })),
  });
  db.prepare("UPDATE Quotations SET Status = 'accepted', UpdatedAt = datetime('now','localtime') WHERE QuoteID = ?").run(quoteId);
  return { ...job, alreadyConverted: false };
}

// -------------------------------------------------------------- job cards

/**
 * @param {object} job { customerId, machineId, quoteId, description, hoseSpec,
 *   priority, receivedAt, promisedAt, notes, items: [...] }
 */
function createJob(job) {
  const db = connection._db;
  const receivedAt = requireDate(job.receivedAt || new Date().toISOString().slice(0, 10), 'received date');
  const items = (job.items || []).filter((i) => money.num(i.qty) > 0);

  return db.transaction(() => {
    const jobNo = nextDocNo('JOB', 'JobCards', 'JobNo');
    const info = db.prepare(`INSERT INTO JobCards
      (JobNo, CustomerID, MachineID, QuoteID, Description, HoseSpec, Status, Priority,
       ReceivedAt, PromisedAt, Notes, CreatedAt, UpdatedAt)
      VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, datetime('now','localtime'), datetime('now','localtime'))`)
      .run(jobNo, job.customerId || null, job.machineId || null, job.quoteId || null,
        job.description || null, job.hoseSpec || null, job.priority || 'normal',
        receivedAt, job.promisedAt || null, job.notes || null);

    const ins = db.prepare(`INSERT INTO JobCardItems
      (JobID, InventoryID, Description, Unit, Qty, Rate) VALUES (?, ?, ?, ?, ?, ?)`);
    for (const i of items) {
      ins.run(info.lastInsertRowid, i.inventoryId || null, i.description || null,
        i.unit || null, money.num(i.qty), money.round2(i.rate));
    }
    const w1JobId = job.w1JobCardId ? parseInt(job.w1JobCardId, 10) : null;
    if (Number.isFinite(w1JobId) && w1JobId > 0) {
      try {
        const cols = db.prepare('PRAGMA table_info(JobCards)').all();
        if (cols.some((c) => c.name === 'W1JobCardID')) {
          db.prepare('UPDATE JobCards SET W1JobCardID = ? WHERE JobID = ?').run(w1JobId, info.lastInsertRowid);
        }
      } catch (_) {}
    }
    return { jobId: info.lastInsertRowid, jobNo };
  })();
}

function updateJob(jobId, patch) {
  const db = connection._db;
  const job = db.prepare('SELECT * FROM JobCards WHERE JobID = ?').get(jobId);
  if (!job) throw new JobError(`Job ${jobId} not found`, 404);
  if (patch.status && !JOB_STATUSES.includes(patch.status)) throw new JobError(`Unknown job status "${patch.status}"`);
  if (job.Status === 'invoiced' && patch.status && patch.status !== 'invoiced') {
    throw new JobError('An invoiced job cannot be moved back — cancel the invoice instead');
  }
  const keep = (v, prev) => (v != null ? v : prev);

  db.prepare(`UPDATE JobCards SET
    Description = ?, HoseSpec = ?, Status = ?, Priority = ?, PromisedAt = ?, Notes = ?,
    CompletedAt = ?, UpdatedAt = datetime('now','localtime') WHERE JobID = ?`)
    .run(keep(patch.description, job.Description), keep(patch.hoseSpec, job.HoseSpec),
      keep(patch.status, job.Status), keep(patch.priority, job.Priority),
      keep(patch.promisedAt, job.PromisedAt), keep(patch.notes, job.Notes),
      patch.status === 'completed' && !job.CompletedAt
        ? (patch.completedAt || new Date().toISOString().slice(0, 10))
        : keep(patch.completedAt, job.CompletedAt),
      jobId);

  if (patch.w1JobCardId !== undefined) {
    const w1JobId = patch.w1JobCardId ? parseInt(patch.w1JobCardId, 10) : null;
    try {
      const cols = db.prepare('PRAGMA table_info(JobCards)').all();
      if (cols.some((c) => c.name === 'W1JobCardID')) {
        db.prepare('UPDATE JobCards SET W1JobCardID = ? WHERE JobID = ?').run(
          Number.isFinite(w1JobId) && w1JobId > 0 ? w1JobId : null,
          jobId
        );
      }
    } catch (_) {}
  }

  return db.prepare('SELECT * FROM JobCards WHERE JobID = ?').get(jobId);
}

/** Replace a job's parts/labour lines wholesale — it is a working document. */
function setJobItems(jobId, items) {
  const db = connection._db;
  const job = db.prepare('SELECT Status FROM JobCards WHERE JobID = ?').get(jobId);
  if (!job) throw new JobError(`Job ${jobId} not found`, 404);
  if (job.Status === 'invoiced') throw new JobError('An invoiced job can no longer be edited');

  db.transaction(() => {
    db.prepare('DELETE FROM JobCardItems WHERE JobID = ?').run(jobId);
    const ins = db.prepare(`INSERT INTO JobCardItems
      (JobID, InventoryID, Description, Unit, Qty, Rate) VALUES (?, ?, ?, ?, ?, ?)`);
    for (const i of (items || []).filter((x) => money.num(x.qty) > 0)) {
      ins.run(jobId, i.inventoryId || null, i.description || null, i.unit || null,
        money.num(i.qty), money.round2(i.rate));
    }
    db.prepare("UPDATE JobCards SET UpdatedAt = datetime('now','localtime') WHERE JobID = ?").run(jobId);
  })();
}

// ------------------------------------------------------- technician labour

/**
 * Record work a technician did on a job, and accrue what they have earned.
 *
 * The accrual is what makes the liability visible: the shop owes the worker from
 * the moment the work is done, not from the moment someone remembers to pay.
 */
function addJobLabour(jobId, labour) {
  const db = connection._db;
  const job = db.prepare('SELECT * FROM JobCards WHERE JobID = ?').get(jobId);
  if (!job) throw new JobError(`Job ${jobId} not found`, 404);

  const units = money.num(labour.units);
  const rate = money.round2(labour.rate);
  const amount = money.round2(units * rate);
  if (!(amount > 0)) throw new JobError('Labour must have a quantity and a rate');

  const id = db.prepare(`INSERT INTO JobLabour
    (JobID, WorkerID, WorkType, Units, UnitLabel, Rate, Amount, Notes, CreatedAt)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now','localtime'))`)
    .run(jobId, labour.workerId || null, labour.workType || 'crimping', units,
      labour.unitLabel || 'end', rate, amount, labour.notes || null).lastInsertRowid;

  const posting = ledgerSvc.postEntry({
    date: String(job.CompletedAt || job.ReceivedAt || new Date().toISOString()).slice(0, 10),
    memo: `Technician labour on ${job.JobNo}`,
    sourceType: 'job-labour', sourceID: id,
    postedBy: labour.postedBy,
    lines: [
      { accountCode: COGS_LABOUR, debit: amount, memo: `${labour.workType || 'crimping'} — ${job.JobNo}` },
      { accountCode: ACCRUED_LABOUR, credit: amount, memo: 'Owed to the technician' },
    ],
  });

  return { jobLabourId: id, amount, posting };
}

/**
 * Pay a technician for labour already accrued. Clears the accrual rather than
 * hitting Wages again — the cost was recognised when the work was done.
 *
 * @param {object} p { workerId, jobLabourIds:[], paymentDate, method, notes }
 */
function payJobLabour(p) {
  const db = connection._db;
  const ids = (p.jobLabourIds || []).map(Number).filter(Boolean);
  if (!ids.length) throw new JobError('Select at least one piece of labour to pay');
  const paymentDate = requireDate(p.paymentDate || new Date().toISOString().slice(0, 10), 'payment date');

  const rows = db.prepare(
    `SELECT * FROM JobLabour WHERE JobLabourID IN (${ids.map(() => '?').join(',')})`
  ).all(...ids);
  if (rows.length !== ids.length) throw new JobError('Some labour records were not found', 404);

  const already = rows.filter((r) => r.LabourPaymentID);
  if (already.length) throw new JobError(`Already paid: ${already.map((r) => r.JobLabourID).join(', ')}`);

  const amount = money.round2(rows.reduce((a, r) => a + money.num(r.Amount), 0));
  if (!(amount > 0)) throw new JobError('Nothing to pay');

  const workerId = p.workerId || rows[0].WorkerID || null;
  const period = paymentDate.slice(0, 7);

  const paymentId = db.transaction(() => {
    const info = db.prepare(`INSERT INTO LabourPayments
      (WorkerID, Amount, PayPeriod, PaymentDate, Method, Notes, CreatedAt)
      VALUES (?, ?, ?, ?, ?, ?, datetime('now','localtime'))`)
      .run(workerId, amount, period, paymentDate, p.method || 'Cash',
        p.notes || `Technician payout for ${rows.length} job(s)`);
    const lpId = info.lastInsertRowid;
    const mark = db.prepare('UPDATE JobLabour SET LabourPaymentID = ? WHERE JobLabourID = ?');
    for (const r of rows) mark.run(lpId, r.JobLabourID);
    return lpId;
  })();

  const cashAccount = /bank|transfer|cheque|card/i.test(p.method || '') ? ACC.BANK : ACC.CASH;
  const posting = ledgerSvc.postEntry({
    date: paymentDate,
    memo: `Technician paid for ${rows.length} job(s)`,
    sourceType: 'labour', sourceID: paymentId,
    postedBy: p.postedBy,
    lines: [
      { accountCode: ACCRUED_LABOUR, debit: amount, memo: 'Clearing the accrual' },
      { accountCode: cashAccount, credit: amount, memo: p.method || 'Cash' },
    ],
  });

  return { labourPaymentId: paymentId, amount, jobLabourIds: ids, posting };
}

/** What is owed to technicians, by worker. */
function labourOwed() {
  const rows = connection._db.prepare(`
    SELECT jl.JobLabourID, jl.JobID, jl.WorkType, jl.Units, jl.UnitLabel, jl.Rate, jl.Amount,
           j.JobNo, j.CompletedAt, j.ReceivedAt,
           w.WorkerID, COALESCE(w.Name, 'Unassigned') AS WorkerName
    FROM JobLabour jl
    JOIN JobCards j ON j.JobID = jl.JobID
    LEFT JOIN Workers w ON w.WorkerID = jl.WorkerID
    WHERE jl.LabourPaymentID IS NULL
    ORDER BY WorkerName, j.JobNo`).all();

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

// -------------------------------------------------------- job → invoice

/**
 * The payload the existing invoice finalize endpoint expects, built from a job.
 * The job is not invoiced here — the caller posts it through the normal billing
 * path so all the stock checks, numbering and ledger posting still apply.
 */
function invoicePayloadFor(jobId) {
  const db = connection._db;
  const job = db.prepare(`
    SELECT j.*, c.Name AS CustomerName, c.Address AS CustomerAddress, m.Name AS MachineName
    FROM JobCards j
    LEFT JOIN Customers c ON c.CustomerID = j.CustomerID
    LEFT JOIN Machines m ON m.MachineID = j.MachineID
    WHERE j.JobID = ?`).get(jobId);
  if (!job) throw new JobError(`Job ${jobId} not found`, 404);
  if (job.InvoiceID) throw new JobError(`${job.JobNo} has already been invoiced`);
  if (job.Status === 'cancelled') throw new JobError('A cancelled job cannot be invoiced');

  const items = db.prepare(`
    SELECT i.*, inv.Cost, inv.MarketMid FROM JobCardItems i
    LEFT JOIN Inventory inv ON inv.InventoryID = i.InventoryID
    WHERE i.JobID = ? ORDER BY i.JobItemID`).all(jobId);
  if (!items.length) throw new JobError(`${job.JobNo} has no lines to invoice`);

  return {
    job,
    payload: {
      // Machine jobs are billed to the machine's name, matching how the shop
      // has always written its invoices.
      billedToName: job.MachineName || job.CustomerName || '',
      billedToAddress: job.CustomerAddress || '',
      customerId: job.CustomerID,
      machineId: job.MachineID,
      jobId,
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

/** Record that a job was billed, once the invoice actually exists. */
function markInvoiced(jobId, invoiceId) {
  connection._db.prepare(
    "UPDATE JobCards SET InvoiceID = ?, Status = 'invoiced', UpdatedAt = datetime('now','localtime') WHERE JobID = ?"
  ).run(invoiceId, jobId);
  connection._db.prepare('UPDATE Invoices SET JobID = ? WHERE InvoiceID = ?').run(jobId, invoiceId);
}

// ===========================================================================
// Async PostgreSQL-native Workshop Quotations, Job Cards & Labour (PR 5)
// ===========================================================================

async function nextDocNoAsync(tx, prefix, table, column) {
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
  if (connection.client !== 'postgres' && connection._db) return createQuotation(q);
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
  if (connection.client !== 'postgres' && connection._db) return createJob(job);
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
  if (connection.client !== 'postgres' && connection._db) return quotationToJob(quoteId, opts);
  const qid = Number(quoteId);
  return connection.withTransaction(async (tx) => {
    const qRows = await tx.query('SELECT * FROM Quotations WHERE QuoteID = ?', [qid]);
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
  if (connection.client !== 'postgres' && connection._db) {
    const updated = updateJob(jobId, patch);
    if (Array.isArray(patch.items)) setJobItems(jobId, patch.items);
    return updated;
  }
  const jid = Number(jobId);
  return connection.withTransaction(async (tx) => {
    const rows = await tx.query('SELECT * FROM JobCards WHERE JobID = ?', [jid]);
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
  if (connection.client !== 'postgres' && connection._db) return addJobLabour(jobId, labour);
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
  if (connection.client !== 'postgres' && connection._db) return payJobLabour(p);
  const ids = (p.jobLabourIds || []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
  if (!ids.length) throw new JobError('Select at least one piece of labour to pay');
  const paymentDate = requireDate(p.paymentDate || new Date().toISOString().slice(0, 10), 'payment date');

  return connection.withTransaction(async (tx) => {
    const rows = await tx.query(
      `SELECT * FROM JobLabour WHERE JobLabourID IN (${ids.map(() => '?').join(',')})`,
      ids
    );
    if (rows.length !== ids.length) throw new JobError('Some labour records were not found', 404);
    const already = rows.filter((r) => r.LabourPaymentID);
    if (already.length) throw new JobError(`Already paid: ${already.map((r) => r.JobLabourID).join(', ')}`);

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
  if (connection.client !== 'postgres' && connection._db) return labourOwed();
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
  if (connection.client !== 'postgres' && connection._db) return invoicePayloadFor(jobId);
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
  if (connection.client !== 'postgres' && connection._db) return markInvoiced(jobId, invoiceId);
  await connection.withTransaction(async (tx) => {
    await tx.execute("UPDATE JobCards SET InvoiceID = ?, Status = 'invoiced', UpdatedAt = NOW() WHERE JobID = ?", [Number(invoiceId), Number(jobId)]);
    await tx.execute('UPDATE Invoices SET JobID = ? WHERE InvoiceID = ?', [Number(jobId), Number(invoiceId)]);
  });
}

module.exports = {
  JobError, JOB_STATUSES, QUOTE_STATUSES, ACCRUED_LABOUR, COGS_LABOUR,
  nextDocNo, createQuotation, quotationToJob,
  createJob, updateJob, setJobItems,
  addJobLabour, payJobLabour, labourOwed,
  invoicePayloadFor, markInvoiced,
  createQuotationAsync, quotationToJobAsync,
  createJobAsync, updateJobAsync,
  addJobLabourAsync, payJobLabourAsync, labourOwedAsync,
  invoicePayloadForAsync, markInvoicedAsync,
};
