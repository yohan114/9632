'use strict';

const { coreDb, workshopDb } = require('../runtime');
const authRepo = require('./authRepo');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');

const num = (v) => (v == null ? 0 : Number(v) || 0);

async function safeGet(db, sql, params = [], fallback = null) {
  try { return (await db.get(sql, params)) || fallback; } catch (err) { rethrowIfPgSqlError(err); return fallback; }
}
async function safeAll(db, sql, params = []) {
  try { return (await db.all(sql, params)) || []; } catch (err) { rethrowIfPgSqlError(err); return []; }
}

// ===========================================================================
// 1. Outsourcing
// ===========================================================================
async function listVendors() {
  const core = coreDb();
  const vendors = await safeAll(core, 'SELECT * FROM core.outsourcing_vendors ORDER BY name ASC');
  const contacts = await safeAll(core, 'SELECT * FROM core.outsourcing_vendor_contacts ORDER BY id ASC');
  const byVendor = new Map();
  for (const c of contacts) {
    const vid = num(c.vendor_id);
    if (!byVendor.has(vid)) byVendor.set(vid, []);
    byVendor.get(vid).push(c);
  }
  return vendors.map((v) => ({ ...v, id: num(v.id), contacts: byVendor.get(num(v.id)) || [] }));
}

async function createVendor(user, body = {}) {
  const core = coreDb();
  const name = String(body.name || '').trim();
  if (!name) { const e = new Error('Vendor name is required'); e.status = 400; throw e; }
  const res = await core.run(
    'INSERT INTO core.outsourcing_vendors (name, code, email, phone, address, active) VALUES (?, ?, ?, ?, ?, TRUE)',
    [name, body.code || null, body.email || null, body.phone || null, body.address || null],
    { returning: 'id' }
  );
  return safeGet(core, 'SELECT * FROM core.outsourcing_vendors WHERE id = ?', [Number(res.lastInsertRowid)]);
}

async function createVendorContact(vendorId, body = {}) {
  const core = coreDb();
  const name = String(body.name || '').trim();
  if (!name) { const e = new Error('Contact name is required'); e.status = 400; throw e; }
  const res = await core.run(
    'INSERT INTO core.outsourcing_vendor_contacts (vendor_id, name, email, phone, role, is_default) VALUES (?, ?, ?, ?, ?, ?)',
    [Number(vendorId), name, body.email || null, body.phone || null, body.role || null, Boolean(body.is_default)],
    { returning: 'id' }
  );
  return safeGet(core, 'SELECT * FROM core.outsourcing_vendor_contacts WHERE id = ?', [Number(res.lastInsertRowid)]);
}

async function listApprovalInbox() {
  return safeAll(coreDb(), `
    SELECT r.*, a.code AS asset_code, a.registration, v.name AS vendor_name
      FROM core.outsourcing_requests r
      LEFT JOIN core.assets a ON a.id = r.asset_id
      LEFT JOIN core.outsourcing_vendors v ON v.id = r.vendor_id
     WHERE UPPER(COALESCE(r.status,'')) IN ('SUBMITTED','PENDING_APPROVAL','PENDING')
     ORDER BY r.id DESC LIMIT 200
  `);
}

async function listRequests(query = {}) {
  const conds = [];
  const params = [];
  if (query.status) { conds.push('UPPER(COALESCE(r.status,\'\')) = ?'); params.push(String(query.status).toUpperCase()); }
  if (query.asset_id) { conds.push('r.asset_id = ?'); params.push(Number(query.asset_id)); }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const rows = await safeAll(coreDb(), `
    SELECT r.*, a.code AS asset_code, a.registration, v.name AS vendor_name
      FROM core.outsourcing_requests r
      LEFT JOIN core.assets a ON a.id = r.asset_id
      LEFT JOIN core.outsourcing_vendors v ON v.id = r.vendor_id
      ${where}
     ORDER BY r.id DESC LIMIT 300
  `, params);
  return { requests: rows, rows, count: rows.length };
}

async function createRequest(user, body = {}) {
  const core = coreDb();
  const refNo = body.request_no || `OUT-${Date.now()}`;
  const res = await core.run(
    `INSERT INTO core.outsourcing_requests (request_no, asset_id, vendor_id, job_id, workshop_id, description, estimated_cost, status, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'DRAFT', ?)`,
    [refNo, body.asset_id ? Number(body.asset_id) : null, body.vendor_id ? Number(body.vendor_id) : null, body.job_id ? Number(body.job_id) : null, body.workshop_id ? Number(body.workshop_id) : (user.workshop_id || 1), body.description || '', num(body.estimated_cost), user.id],
    { returning: 'id' }
  );
  return getRequestById(Number(res.lastInsertRowid));
}

async function getRequestById(id) {
  const core = coreDb();
  const reqRow = await safeGet(core, `
    SELECT r.*, a.code AS asset_code, a.registration, v.name AS vendor_name
      FROM core.outsourcing_requests r
      LEFT JOIN core.assets a ON a.id = r.asset_id
      LEFT JOIN core.outsourcing_vendors v ON v.id = r.vendor_id
     WHERE r.id = ?
  `, [Number(id) || 0]);
  if (!reqRow) return null;
  const [events, emails] = await Promise.all([
    safeAll(core, 'SELECT * FROM core.outsourcing_events WHERE request_id = ? ORDER BY id DESC', [Number(id)]),
    safeAll(core, 'SELECT * FROM core.outsourcing_emails WHERE request_id = ? ORDER BY id DESC', [Number(id)]),
  ]);
  return { ...reqRow, events, emails };
}

async function updateRequest(id, body = {}) {
  const core = coreDb();
  const existing = await getRequestById(id);
  if (!existing) return null;
  const sets = [];
  const params = [];
  for (const field of ['description', 'estimated_cost', 'vendor_id', 'notes']) {
    if (body[field] !== undefined) { sets.push(`${field} = ?`); params.push(body[field]); }
  }
  if (sets.length) {
    await core.run(`UPDATE core.outsourcing_requests SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [...params, Number(id)]);
  }
  return getRequestById(id);
}

async function transitionRequest(user, id, newStatus, note = null) {
  const core = coreDb();
  const existing = await getRequestById(id);
  if (!existing) return null;
  await core.run('UPDATE core.outsourcing_requests SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [newStatus, Number(id)]);
  await core.run(
    'INSERT INTO core.outsourcing_events (request_id, event_type, user_id, details_json) VALUES (?, ?, ?, ?)',
    [Number(id), newStatus, user.id, note ? JSON.stringify({ note }) : null]
  ).catch((err) => { rethrowIfPgSqlError(err); });
  return getRequestById(id);
}

async function listRequestEmails(id) {
  return safeAll(coreDb(), 'SELECT * FROM core.outsourcing_email_outbox WHERE request_id = ? ORDER BY id DESC', [Number(id) || 0]);
}

async function listRequestEvents(id) {
  return safeAll(coreDb(), 'SELECT * FROM core.outsourcing_events WHERE request_id = ? ORDER BY id DESC', [Number(id) || 0]);
}

// ===========================================================================
// 2. Stock Cockpit
// ===========================================================================
async function cockpitOverview(user) {
  const core = coreDb();
  const ws = await workshopDb(user);
  const s = ws.schema;
  const [stockCount, pendingMrns, openMtns, negCount] = await Promise.all([
    safeGet(core, 'SELECT COUNT(*)::int AS n FROM core.stock_items WHERE active IS TRUE', [], { n: 0 }),
    safeGet(ws, `SELECT COUNT(*)::int AS n FROM ${s}.mrn WHERE approval_status IN ('pending','submitted','approved')`, [], { n: 0 }),
    safeGet(ws, `SELECT COUNT(*)::int AS n FROM ${s}.mtn WHERE status IN ('pending','dispatched','in_transit')`, [], { n: 0 }),
    safeGet(core, 'SELECT COUNT(*)::int AS n FROM core.stock_items WHERE active IS TRUE AND COALESCE(on_hand_qty, 0) < 0', [], { n: 0 }),
  ]);
  return {
    summary: {
      total_items: num(stockCount.n),
      pending_mrns: num(pendingMrns.n),
      open_mtns: num(openMtns.n),
      negative_stock_count: num(negCount.n),
    },
    low_stock: [],
    recent_moves: [],
    generated_at: new Date().toISOString(),
  };
}

async function cockpitSearch(user, query = {}) {
  const core = coreDb();
  const q = String(query.q || '').trim();
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 100, 1), 500);
  const where = q ? "WHERE active IS TRUE AND (LOWER(COALESCE(name,'')) LIKE ? OR LOWER(COALESCE(part_number,'')) LIKE ? OR LOWER(COALESCE(code,'')) LIKE ?)" : 'WHERE active IS TRUE';
  const params = q ? [`%${q.toLowerCase()}%`, `%${q.toLowerCase()}%`, `%${q.toLowerCase()}%`, limit] : [limit];
  const rows = await safeAll(core, `
    SELECT id, code, part_number, name, section, unit, COALESCE(on_hand_qty, 0) AS on_hand_qty,
           COALESCE(min_stock, 0) AS min_stock, COALESCE(unit_price, 0) AS unit_price
      FROM core.stock_items ${where}
     ORDER BY name ASC LIMIT ?
  `, params);
  return { items: rows, rows, count: rows.length };
}

async function cockpitNegativeStock() {
  const rows = await safeAll(coreDb(), `
    SELECT id, code, part_number, name, section, unit, COALESCE(on_hand_qty, 0) AS on_hand_qty
      FROM core.stock_items
     WHERE active IS TRUE AND COALESCE(on_hand_qty, 0) < 0
     ORDER BY on_hand_qty ASC LIMIT 200
  `);
  return { items: rows, rows, count: rows.length };
}

async function getGuardPolicy() {
  const r = await safeGet(coreDb(), "SELECT value FROM core.settings WHERE key = 'stock.block_negative_issue'", [], null);
  return { block_negative_issue: r ? r.value === '1' : false };
}

async function setGuardPolicy(user, body = {}) {
  const block = body.block_negative_issue === true || body.block_negative_issue === '1' || body.block_negative_issue === 1;
  await coreDb().run(
    `INSERT INTO core.settings (key, value) VALUES ('stock.block_negative_issue', ?)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [block ? '1' : '0']
  );
  await authRepo.auditAsync({ userId: user.id, entity: 'settings', entityId: null, action: 'stock_guard_policy', after: { block_negative_issue: block } }).catch(() => {});
  return { ok: true, block_negative_issue: block };
}

module.exports = {
  listVendors, createVendor, createVendorContact, listApprovalInbox, listRequests, createRequest,
  getRequestById, updateRequest, transitionRequest, listRequestEmails, listRequestEvents,
  cockpitOverview, cockpitSearch, cockpitNegativeStock, getGuardPolicy, setGuardPolicy,
};
