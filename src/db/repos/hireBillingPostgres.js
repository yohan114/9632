'use strict';

const { clientName } = require('../adapter');
const { coreDb: rawCoreDb, workshopDb: rawWorkshopDb } = require('../runtime');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');

function isPg() {
  return clientName === 'postgres';
}

function wrapDb(raw, inTx = false) {
  const sp = raw.schema === 'core' ? 'core, public' : `${raw.schema}, core, public`;
  const runScoped = (method, sql, params) => {
    if (inTx || clientName !== 'postgres') return raw[method](sql, params);
    return raw.withTransaction(async (txRaw) => {
      await txRaw.query(`SET LOCAL search_path TO ${sp}`);
      return txRaw[method](sql, params);
    });
  };
  return {
    get: (sql, ...params) => runScoped('get', sql, params),
    all: (sql, ...params) => runScoped('all', sql, params),
    run: (sql, ...params) => runScoped('run', sql, params),
    tx: (fn) => raw.withTransaction(async (txRaw) => {
      if (clientName === 'postgres') await txRaw.query(`SET LOCAL search_path TO ${sp}`);
      return fn(wrapDb(txRaw, true));
    }),
  };
}

const coreDb = () => wrapDb(rawCoreDb());
const workshopDb = async (user) => wrapDb(await rawWorkshopDb(user));
const safeAll = async (db, sql, ...params) => { try { return (await db.all(sql, ...params)) || []; } catch (err) { rethrowIfPgSqlError(err); return []; } };
const safeGet = async (db, sql, ...params) => { try { return (await db.get(sql, ...params)) || null; } catch (err) { rethrowIfPgSqlError(err); return null; } };

function parsePeriod(query = {}) {
  const now = new Date();
  const y = Number(query.year) || now.getFullYear();
  const m = Number(query.month) || (now.getMonth() + 1);
  const periodKey = `${y}-${String(m).padStart(2, '0')}`;
  return { year: y, month: m, periodKey };
}

async function getCostingOptions() {
  const db = coreDb();
  const rows = await safeAll(db, "SELECT key, value FROM settings WHERE key LIKE 'billing.%' OR key LIKE 'hire.%'");
  const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return {
    fuel_recharge_mode: map['billing.fuel_recharge_mode'] || 'ACTUAL',
    default_currency: 'LKR',
    settings: map,
  };
}

async function updateCostingOptions(body = {}) {
  const db = coreDb();
  for (const [k, v] of Object.entries(body || {})) {
    if (!k.startsWith('billing.') && !k.startsWith('hire.')) continue;
    await db.run(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
      k, String(v)
    );
  }
  return getCostingOptions();
}

async function listBills(user, query = {}) {
  const db = await workshopDb(user);
  const where = [];
  const params = [];
  if (query.status && query.status !== 'ALL') {
    where.push('b.status = ?');
    params.push(String(query.status));
  }
  if (query.project_id || query.projectId) {
    where.push('b.project_id = ?');
    params.push(Number(query.project_id || query.projectId));
  }
  if (query.asset_id || query.assetId) {
    where.push('b.asset_id = ?');
    params.push(Number(query.asset_id || query.assetId));
  }
  if (query.year && query.month) {
    const pk = `${Number(query.year)}-${String(Number(query.month)).padStart(2, '0')}`;
    where.push('b.period_key = ?');
    params.push(pk);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const bills = await safeAll(db, `
    SELECT b.*,
           a.code AS asset_code, a.registration AS asset_registration, a.ec_code AS asset_ec_code,
           p.name AS project_name, p.code AS project_code
      FROM fleet_bills b
      LEFT JOIN assets a ON a.id = b.asset_id
      LEFT JOIN projects p ON p.id = b.project_id
      ${w}
     ORDER BY b.created_at DESC, b.id DESC
     LIMIT 500
  `, ...params);
  const totalCents = bills.reduce((s, b) => s + Math.round(Number(b.grand_total_cents || b.rental_amount_cents || 0)), 0);
  return { bills, total: bills.length, total_amount_cents: totalCents };
}

async function getBill(user, id) {
  const db = await workshopDb(user);
  const bid = String(id);
  const bill = await safeGet(db, `
    SELECT b.*,
           a.code AS asset_code, a.registration AS asset_registration, a.ec_code AS asset_ec_code,
           p.name AS project_name, p.code AS project_code
      FROM fleet_bills b
      LEFT JOIN assets a ON a.id = b.asset_id
      LEFT JOIN projects p ON p.id = b.project_id
     WHERE b.id = ?
  `, bid);
  if (!bill) return null;
  const payments = bill.paid_amount_cents && Number(bill.paid_amount_cents) > 0
    ? [{ paid_date: bill.paid_date, amount_cents: Number(bill.paid_amount_cents), ref: bill.payment_ref, note: bill.payment_note }]
    : [];
  return { ...bill, payments };
}

async function sitesCatalog() {
  const db = coreDb();
  const projects = await safeAll(db, 'SELECT id, code, name, location, active FROM projects WHERE COALESCE(active, TRUE) = TRUE ORDER BY name ASC');
  return { sites: projects, projects };
}

async function sitePreview(user, query = {}) {
  const { year, month, periodKey } = parsePeriod(query);
  const projectId = Number(query.project_id || query.projectId || 0) || null;
  const data = await listBills(user, { year, month, project_id: projectId });
  return {
    year,
    month,
    periodKey,
    project_id: projectId,
    bills: data.bills,
    total_amount_cents: data.total_amount_cents,
  };
}

async function siteSummary(user, query = {}) {
  const { year, month, periodKey } = parsePeriod(query);
  const db = await workshopDb(user);
  const rows = await safeAll(db, `
    SELECT b.project_id,
           COALESCE(p.name, 'Unassigned') AS project_name,
           COALESCE(p.code, '') AS project_code,
           COUNT(*)::int AS bill_count,
           COALESCE(SUM(b.rental_amount_cents), 0) AS rental_amount_cents,
           COALESCE(SUM(b.fuel_cost_cents), 0) AS fuel_recharge_cents,
           COALESCE(SUM(COALESCE(b.grand_total_cents, b.rental_amount_cents, 0)), 0) AS total_amount_cents
      FROM fleet_bills b
      LEFT JOIN projects p ON p.id = b.project_id
     WHERE b.status != 'VOID'
       AND b.period_key = ?
     GROUP BY b.project_id, p.name, p.code
     ORDER BY project_name ASC
  `, periodKey);
  const grandTotalCents = rows.reduce((s, r) => s + Math.round(Number(r.total_amount_cents || 0)), 0);
  return { year, month, periodKey, sites: rows, grand_total_cents: grandTotalCents };
}

async function periodLocks() {
  const db = coreDb();
  const locks = await safeAll(db, 'SELECT * FROM core.fleet_billing_period_locks ORDER BY period_key DESC');
  return { locks };
}

async function aging(user) {
  const db = await workshopDb(user);
  const rows = await safeAll(db, `
    SELECT b.id, b.invoice_number AS bill_no,
           COALESCE(CAST(b.issued_date AS TEXT), b.period_end, b.period_start) AS bill_date,
           b.status, b.project_id, p.name AS project_name,
           COALESCE(b.grand_total_cents, b.rental_amount_cents, 0) AS total_amount_cents,
           COALESCE(b.paid_amount_cents, 0) AS paid_amount_cents
      FROM fleet_bills b
      LEFT JOIN projects p ON p.id = b.project_id
     WHERE b.status NOT IN ('VOID', 'PAID')
     ORDER BY COALESCE(CAST(b.issued_date AS TEXT), b.period_end, b.period_start) ASC
  `);
  const buckets = { current_cents: 0, d30_cents: 0, d60_cents: 0, d90_cents: 0, over90_cents: 0 };
  const now = Date.now();
  const items = [];
  for (const r of rows) {
    const bal = Math.max(0, Math.round(Number(r.total_amount_cents || 0)) - Math.round(Number(r.paid_amount_cents || 0)));
    if (bal <= 0) continue;
    const days = r.bill_date ? Math.max(0, Math.floor((now - new Date(r.bill_date).getTime()) / 86400000)) : 0;
    if (days <= 30) buckets.current_cents += bal;
    else if (days <= 60) buckets.d30_cents += bal;
    else if (days <= 90) buckets.d60_cents += bal;
    else buckets.over90_cents += bal;
    items.push({ ...r, balance_cents: bal, age_days: days });
  }
  const total_outstanding_cents = buckets.current_cents + buckets.d30_cents + buckets.d60_cents + buckets.d90_cents + buckets.over90_cents;
  return { total_outstanding_cents, buckets, items };
}

async function listRates(user) {
  const db = await workshopDb(user);
  return safeAll(db, `
    SELECT r.*, a.code AS asset_code, a.registration AS asset_registration, a.ec_code AS asset_ec_code, a.type AS asset_type
      FROM core.fleet_rental_rates r
      LEFT JOIN assets a ON a.id = r.asset_id
     ORDER BY a.code ASC, r.id DESC
  `);
}

async function ratesOverview(user) {
  const rates = await listRates(user);
  return { total: rates.length, rates };
}

async function ratesUnrated(user) {
  const db = await workshopDb(user);
  const rows = await safeAll(db, `
    SELECT a.id, a.code, a.registration, a.ec_code, a.type, a.category, a.ownership, a.status
      FROM assets a
     WHERE COALESCE(a.status, '') <> 'DISPOSED'
       AND a.id NOT IN (SELECT asset_id FROM core.fleet_rental_rates WHERE asset_id IS NOT NULL)
     ORDER BY a.code ASC
  `);
  return { count: rows.length, assets: rows };
}

async function listAllocations(user, query = {}) {
  const db = await workshopDb(user);
  const where = [];
  const params = [];
  if (query.project_id || query.projectId) {
    where.push('fa.project_id = ?');
    params.push(Number(query.project_id || query.projectId));
  }
  if (query.asset_id || query.assetId) {
    where.push('fa.asset_id = ?');
    params.push(Number(query.asset_id || query.assetId));
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return safeAll(db, `
    SELECT fa.*,
           a.code AS asset_code, a.registration AS asset_registration, a.ec_code AS asset_ec_code, a.type AS asset_type,
           p.name AS project_name, p.code AS project_code
      FROM fleet_asset_assignments fa
      LEFT JOIN assets a ON a.id = fa.asset_id
      LEFT JOIN projects p ON p.id = fa.project_id
      ${w}
     ORDER BY fa.id DESC
     LIMIT 500
  `, ...params);
}

async function listBreakdowns(user, query = {}) {
  const db = await workshopDb(user);
  const where = [];
  const params = [];
  if (query.asset_id || query.assetId) {
    where.push('b.asset_id = ?');
    params.push(Number(query.asset_id || query.assetId));
  }
  if (query.project_id || query.projectId) {
    where.push('b.project_id = ?');
    params.push(Number(query.project_id || query.projectId));
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = await safeAll(db, `
    SELECT b.*,
           a.code AS asset_code, a.registration AS asset_registration,
           p.name AS project_name
      FROM fleet_breakdowns b
      LEFT JOIN assets a ON a.id = b.asset_id
      LEFT JOIN projects p ON p.id = b.project_id
      ${w}
     ORDER BY b.id DESC
     LIMIT 300
  `, ...params);
  return { breakdowns: rows, total: rows.length };
}

async function recordBillPayment(user, billId, body = {}) {
  const db = await workshopDb(user);
  const bid = Number(billId);
  const amountCents = Math.round(Number(body.amount_cents != null ? body.amount_cents : (Number(body.amount || 0) * 100)));
  if (!Number.isFinite(amountCents) || amountCents <= 0) {
    throw Object.assign(new Error('Valid positive payment amount is required'), { status: 400 });
  }
  const bill = await safeGet(db, 'SELECT * FROM fleet_bills WHERE id = ?', bid);
  if (!bill) return null;
  await db.tx(async (txDb) => {
    await txDb.run(
      'INSERT INTO fleet_bill_payments (bill_id, payment_date, amount_cents, reference, notes, recorded_by) VALUES (?, ?, ?, ?, ?, ?)',
      bid, body.payment_date || new Date().toISOString().slice(0, 10), amountCents, body.reference || null, body.notes || null, user ? user.id : null
    );
    const newPaid = Math.round(Number(bill.paid_amount_cents || 0)) + amountCents;
    const total = Math.round(Number(bill.total_amount_cents || bill.rental_amount_cents || 0));
    const status = newPaid >= total && total > 0 ? 'PAID' : 'PARTIAL';
    await txDb.run('UPDATE fleet_bills SET paid_amount_cents = ?, status = ? WHERE id = ?', newPaid, status, bid);
  });
  return getBill(user, bid);
}

module.exports = {
  isPg,
  getCostingOptions,
  updateCostingOptions,
  listBills,
  getBill,
  sitesCatalog,
  sitePreview,
  siteSummary,
  periodLocks,
  aging,
  listRates,
  ratesOverview,
  ratesUnrated,
  listAllocations,
  listBreakdowns,
  recordBillPayment,
};
