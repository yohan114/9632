'use strict';

const { clientName } = require('../adapter');
const { runtimeDb, coreDb } = require('../runtime');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');

const isPg = () => clientName === 'postgres';

function hydraulicDb() {
  return runtimeDb().withSchema('hydraulic');
}

function sqliteConn() {
  return require('../../hydraulic/db');
}

async function healthCheck() {
  if (isPg()) {
    const row = await hydraulicDb().get('SELECT 1 AS ok');
    return Boolean(row && Number(row.ok) === 1);
  }
  const row = sqliteConn()._db.prepare('SELECT 1 AS ok').get();
  return Boolean(row && row.ok === 1);
}

async function listJobs({ status, openOnly } = {}) {
  if (isPg()) {
    const where = [];
    const params = [];
    if (status) {
      where.push('j."Status" = ?');
      params.push(String(status));
    }
    if (openOnly) {
      where.push(`j."Status" NOT IN ('invoiced', 'cancelled')`);
    }
    return hydraulicDb().all(`
      SELECT j.*,
             c."Name" AS "CustomerName",
             m."Name" AS "MachineName",
             i."InvoiceNo" AS "InvoiceNo",
             (SELECT w."Name"
                FROM "hydraulic"."JobLabour" jl
                LEFT JOIN "hydraulic"."Workers" w ON w."WorkerID" = jl."WorkerID"
               WHERE jl."JobID" = j."JobID"
               ORDER BY jl."JobLabourID" ASC
               LIMIT 1) AS "WorkerName",
             ROUND(COALESCE((SELECT SUM(x."Qty" * x."Rate") FROM "hydraulic"."JobCardItems" x WHERE x."JobID" = j."JobID"), 0)::numeric, 2)::double precision AS "Total",
             ROUND(COALESCE((SELECT SUM(l."Amount") FROM "hydraulic"."JobLabour" l WHERE l."JobID" = j."JobID"), 0)::numeric, 2)::double precision AS "LabourCost",
             (SELECT COUNT(*)::int FROM "hydraulic"."JobCardItems" x WHERE x."JobID" = j."JobID") AS "Lines"
        FROM "hydraulic"."JobCards" j
        LEFT JOIN "hydraulic"."Customers" c ON c."CustomerID" = j."CustomerID"
        LEFT JOIN "hydraulic"."Machines" m ON m."MachineID" = j."MachineID"
        LEFT JOIN "hydraulic"."Invoices" i ON i."InvoiceID" = j."InvoiceID"
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY CASE j."Priority" WHEN 'urgent' THEN 0 ELSE 1 END, j."ReceivedAt" DESC, j."JobID" DESC
    `, params);
  }

  const sql = require('../../hydraulic/lib/sql');
  const where = [];
  if (status) where.push(`j.Status = ${sql.q(status)}`);
  if (openOnly) where.push("j.Status NOT IN ('invoiced','cancelled')");
  return sqliteConn().query(`
    SELECT j.*, c.Name AS CustomerName, m.Name AS MachineName, i.InvoiceNo, w.Name AS WorkerName,
           ROUND(COALESCE((SELECT SUM(Qty * Rate) FROM JobCardItems x WHERE x.JobID = j.JobID), 0), 2) AS Total,
           ROUND(COALESCE((SELECT SUM(Amount) FROM JobLabour l WHERE l.JobID = j.JobID), 0), 2) AS LabourCost,
           (SELECT COUNT(*) FROM JobCardItems x WHERE x.JobID = j.JobID) AS Lines
    FROM JobCards j
    LEFT JOIN Customers c ON c.CustomerID = j.CustomerID
    LEFT JOIN Machines m ON m.MachineID = j.MachineID
    LEFT JOIN Invoices i ON i.InvoiceID = j.InvoiceID
    LEFT JOIN JobLabour jl ON jl.JobID = j.JobID
    LEFT JOIN Workers w ON w.WorkerID = jl.WorkerID
    ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    GROUP BY j.JobID
    ORDER BY CASE j.Priority WHEN 'urgent' THEN 0 ELSE 1 END, j.ReceivedAt DESC, j.JobID DESC`);
}

async function getJob(id) {
  const numId = Number(id);
  if (!Number.isFinite(numId) || numId <= 0) return null;

  if (isPg()) {
    const db = hydraulicDb();
    const head = await db.get(`
      SELECT j.*, c."Name" AS "CustomerName", m."Name" AS "MachineName",
             i."InvoiceNo" AS "InvoiceNo", q."QuoteNo" AS "QuoteNo"
        FROM "hydraulic"."JobCards" j
        LEFT JOIN "hydraulic"."Customers" c ON c."CustomerID" = j."CustomerID"
        LEFT JOIN "hydraulic"."Machines" m ON m."MachineID" = j."MachineID"
        LEFT JOIN "hydraulic"."Invoices" i ON i."InvoiceID" = j."InvoiceID"
        LEFT JOIN "hydraulic"."Quotations" q ON q."QuoteID" = j."QuoteID"
       WHERE j."JobID" = ?
    `, [numId]);
    if (!head) return null;
    const items = await db.all(`
      SELECT i.*, inv."ProductName" AS "ProductName",
             ROUND((i."Qty" * i."Rate")::numeric, 2)::double precision AS "Amount"
        FROM "hydraulic"."JobCardItems" i
        LEFT JOIN "hydraulic"."Inventory" inv ON inv."InventoryID" = i."InventoryID"
       WHERE i."JobID" = ?
       ORDER BY i."JobItemID"
    `, [numId]);
    const labour = await db.all(`
      SELECT l.*, w."Name" AS "WorkerName", p."PaymentDate" AS "PaymentDate"
        FROM "hydraulic"."JobLabour" l
        LEFT JOIN "hydraulic"."Workers" w ON w."WorkerID" = l."WorkerID"
        LEFT JOIN "hydraulic"."LabourPayments" p ON p."LabourPaymentID" = l."LabourPaymentID"
       WHERE l."JobID" = ?
       ORDER BY l."JobLabourID"
    `, [numId]);
    const total = items.reduce((a, i) => a + Number(i.Amount || 0), 0);
    const labourCost = labour.reduce((a, l) => a + Number(l.Amount || 0), 0);
    return {
      ...head,
      items,
      labour,
      Total: Math.round(total * 100) / 100,
      LabourCost: Math.round(labourCost * 100) / 100,
    };
  }

  const conn = sqliteConn();
  const head = await conn.query(`
    SELECT j.*, c.Name AS CustomerName, m.Name AS MachineName, i.InvoiceNo, q.QuoteNo
    FROM JobCards j
    LEFT JOIN Customers c ON c.CustomerID = j.CustomerID
    LEFT JOIN Machines m ON m.MachineID = j.MachineID
    LEFT JOIN Invoices i ON i.InvoiceID = j.InvoiceID
    LEFT JOIN Quotations q ON q.QuoteID = j.QuoteID
    WHERE j.JobID = ${numId}`);
  if (!head.length) return null;
  const items = await conn.query(`
    SELECT i.*, inv.ProductName, ROUND(i.Qty * i.Rate, 2) AS Amount
    FROM JobCardItems i LEFT JOIN Inventory inv ON inv.InventoryID = i.InventoryID
    WHERE i.JobID = ${numId} ORDER BY i.JobItemID`);
  const labour = await conn.query(`
    SELECT l.*, w.Name AS WorkerName, p.PaymentDate
    FROM JobLabour l
    LEFT JOIN Workers w ON w.WorkerID = l.WorkerID
    LEFT JOIN LabourPayments p ON p.LabourPaymentID = l.LabourPaymentID
    WHERE l.JobID = ${numId} ORDER BY l.JobLabourID`);
  const total = items.reduce((a, i) => a + (i.Amount || 0), 0);
  const labourCost = labour.reduce((a, l) => a + (l.Amount || 0), 0);
  return {
    ...head[0],
    items,
    labour,
    Total: Math.round(total * 100) / 100,
    LabourCost: Math.round(labourCost * 100) / 100,
  };
}

async function listQuotations() {
  if (isPg()) {
    return hydraulicDb().all(`
      SELECT q.*,
             c."Name" AS "CustomerName",
             m."Name" AS "MachineName",
             ROUND(COALESCE((SELECT SUM(i."Qty" * i."Rate") FROM "hydraulic"."QuotationItems" i WHERE i."QuoteID" = q."QuoteID"), 0)::numeric, 2)::double precision AS "Total",
             (SELECT COUNT(*)::int FROM "hydraulic"."QuotationItems" i WHERE i."QuoteID" = q."QuoteID") AS "Lines",
             (SELECT j."JobNo" FROM "hydraulic"."JobCards" j WHERE j."QuoteID" = q."QuoteID" LIMIT 1) AS "JobNo"
        FROM "hydraulic"."Quotations" q
        LEFT JOIN "hydraulic"."Customers" c ON c."CustomerID" = q."CustomerID"
        LEFT JOIN "hydraulic"."Machines" m ON m."MachineID" = q."MachineID"
       ORDER BY q."QuoteDate" DESC, q."QuoteID" DESC
    `);
  }
  return sqliteConn().query(`
    SELECT q.*, c.Name AS CustomerName, m.Name AS MachineName,
           ROUND(COALESCE(SUM(i.Qty * i.Rate), 0), 2) AS Total,
           COUNT(i.QuoteItemID) AS Lines,
           (SELECT JobNo FROM JobCards j WHERE j.QuoteID = q.QuoteID) AS JobNo
    FROM Quotations q
    LEFT JOIN Customers c ON c.CustomerID = q.CustomerID
    LEFT JOIN Machines m ON m.MachineID = q.MachineID
    LEFT JOIN QuotationItems i ON i.QuoteID = q.QuoteID
    GROUP BY q.QuoteID ORDER BY q.QuoteDate DESC, q.QuoteID DESC`);
}

async function listCoreUsersWithRoles() {
  if (isPg()) {
    return coreDb().all(`
      SELECT u.id, u.username, u.full_name, u.active, u.created_at,
             STRING_AGG(r.name, ',') AS role_names
        FROM core.users u
        LEFT JOIN core.user_roles ur ON ur.user_id = u.id
        LEFT JOIN core.roles r ON r.id = ur.role_id AND COALESCE(r.active, TRUE) = TRUE
       GROUP BY u.id, u.username, u.full_name, u.active, u.created_at
       ORDER BY u.username
    `);
  }
  const { all } = require('../index');
  return all(`
    SELECT u.id, u.username, u.full_name, u.active, u.created_at,
           GROUP_CONCAT(r.name, ',') AS role_names
      FROM users u
      LEFT JOIN user_roles ur ON ur.user_id = u.id
      LEFT JOIN roles r ON r.id = ur.role_id AND COALESCE(r.active, 1) = 1
     GROUP BY u.id
     ORDER BY u.username
  `);
}

async function recordAudit(entry) {
  if (!isPg()) return;
  try {
    await hydraulicDb().run(`
      INSERT INTO "hydraulic"."AuditLog"
        ("At", "Username", "Role", "Method", "Path", "Entity", "EntityID", "Action", "Status", "Before", "After", "IP")
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, [
      entry.At, entry.Username, entry.Role, entry.Method, entry.Path,
      entry.Entity, entry.EntityID, entry.Action, entry.Status,
      entry.Before, entry.After, entry.IP,
    ]);
  } catch (err) {
    rethrowIfPgSqlError(err);
  }
}

async function loadW1AssetIndexAsync() {
  const normCode = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const assets = await coreDb().all(
    'SELECT id, code, code_norm, registration, ec_code, brand, type, status FROM core.assets'
  );
  const byId = new Map();
  const byNorm = new Map();
  for (const a of assets) {
    byId.set(Number(a.id), a);
    for (const raw of [a.code_norm, normCode(a.code), normCode(a.registration), normCode(a.ec_code)]) {
      if (raw && !byNorm.has(raw)) byNorm.set(raw, a);
    }
  }
  const byAlias = new Map();
  try {
    const aliases = await coreDb().all('SELECT raw_norm, asset_id FROM core.asset_aliases WHERE asset_id IS NOT NULL');
    for (const al of aliases) {
      if (al.raw_norm && byId.has(Number(al.asset_id)) && !byAlias.has(al.raw_norm)) {
        byAlias.set(al.raw_norm, byId.get(Number(al.asset_id)));
      }
    }
  } catch (err) {
    rethrowIfPgSqlError(err);
  }
  return { assets, byId, byNorm, byAlias };
}

module.exports = {
  isPg,
  hydraulicDb,
  healthCheck,
  listJobs,
  getJob,
  listQuotations,
  listCoreUsersWithRoles,
  recordAudit,
  loadW1AssetIndexAsync,
};
