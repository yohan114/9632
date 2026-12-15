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
  const code = String(body.code || `VND-${Date.now().toString(36).toUpperCase()}`).trim().toUpperCase();
  const res = await core.run(
    'INSERT INTO core.outsourcing_vendors (name, code, email, phone, address, notes, active) VALUES (?, ?, ?, ?, ?, ?, TRUE)',
    [name, code, body.email || null, body.phone || null, body.address || null, body.notes || body.specialty || null],
    { returning: 'id' }
  );
  return safeGet(core, 'SELECT * FROM core.outsourcing_vendors WHERE id = ?', [Number(res.lastInsertRowid)]);
}

async function createVendorContact(vendorId, body = {}) {
  const core = coreDb();
  const name = String(body.name || '').trim();
  if (!name) { const e = new Error('Contact name is required'); e.status = 400; throw e; }
  const res = await core.run(
    'INSERT INTO core.outsourcing_vendor_contacts (vendor_id, name, designation, email, phone, is_default, active) VALUES (?, ?, ?, ?, ?, ?, TRUE)',
    [Number(vendorId), name, body.designation || body.role || null, String(body.email || '').trim(), body.phone || null, Boolean(body.is_default)],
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
  const refNo = String(body.ref_no || body.request_no || `OUT-${Date.now()}`).trim();
  const vendorId = Number(body.vendor_id) || null;
  if (!vendorId) { const e = new Error('vendor_id is required'); e.status = 400; throw e; }
  const repairJobId = Number(body.repair_job_id || body.job_id) || null;
  const serviceRecordId = repairJobId ? null : (Number(body.service_record_id) || null);
  if (!repairJobId && !serviceRecordId) {
    const e = new Error('Either repair_job_id (job_id) or service_record_id is required');
    e.status = 400;
    throw e;
  }
  const reqType = serviceRecordId ? 'service' : 'repair';
  const priority = ['normal', 'urgent', 'critical', 'low'].includes(String(body.priority || '').toLowerCase()) ? String(body.priority).toLowerCase() : 'normal';
  const res = await core.run(
    `INSERT INTO core.outsourcing_requests
       (ref_no, repair_job_id, service_record_id, vendor_id, vendor_contact_id, request_type, required_date, priority,
        contact_name, contact_number, informed_by, status, created_by, workshop_id, asset_id, project_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?)`,
    [
      refNo, repairJobId, serviceRecordId, vendorId,
      body.vendor_contact_id ? Number(body.vendor_contact_id) : null,
      reqType, body.required_date || null, priority,
      body.contact_name || null, body.contact_number || null, body.informed_by || null,
      user.id, body.workshop_id ? Number(body.workshop_id) : (user.workshop_id || 1),
      body.asset_id ? Number(body.asset_id) : null,
      body.project_id ? Number(body.project_id) : null,
    ],
    { returning: 'id' }
  );
  const newId = Number(res.lastInsertRowid);
  await core.run(
    'INSERT INTO core.outsourcing_events (request_id, event_type, user_id, details_json) VALUES (?, ?, ?, ?)',
    [newId, 'created', user.id, JSON.stringify({ description: body.description || '', estimated_cost: num(body.estimated_cost) })]
  ).catch((err) => { rethrowIfPgSqlError(err); });
  return getRequestById(newId);
}

async function getRequestById(id) {
  const core = coreDb();
  const reqRow = await safeGet(core, `
    SELECT r.*, r.ref_no AS request_no, a.code AS asset_code, a.registration, v.name AS vendor_name
      FROM core.outsourcing_requests r
      LEFT JOIN core.assets a ON a.id = r.asset_id
      LEFT JOIN core.outsourcing_vendors v ON v.id = r.vendor_id
     WHERE r.id = ?
  `, [Number(id) || 0]);
  if (!reqRow) return null;
  const [events, emails] = await Promise.all([
    safeAll(core, 'SELECT * FROM core.outsourcing_events WHERE request_id = ? ORDER BY id DESC', [Number(id)]),
    safeAll(core, 'SELECT * FROM core.outsourcing_email_outbox WHERE request_id = ? ORDER BY id DESC', [Number(id)]),
  ]);
  return { ...reqRow, events, emails };
}

async function updateRequest(id, body = {}) {
  const core = coreDb();
  const existing = await getRequestById(id);
  if (!existing) return null;
  const sets = [];
  const params = [];
  for (const field of ['vendor_id', 'vendor_contact_id', 'required_date', 'priority', 'contact_name', 'contact_number', 'informed_by', 'asset_id', 'project_id']) {
    if (body[field] !== undefined) { sets.push(`${field} = ?`); params.push(body[field]); }
  }
  if (sets.length) {
    await core.run(`UPDATE core.outsourcing_requests SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [...params, Number(id)]);
  }
  return getRequestById(id);
}

const STATUS_MAP = {
  DRAFT: 'draft',
  SUBMITTED: 'pending_approval',
  PENDING_APPROVAL: 'pending_approval',
  RETURNED: 'returned',
  APPROVED: 'approved',
  SENT: 'sent',
  ACKNOWLEDGED: 'acknowledged',
  IN_PROGRESS: 'in_progress',
  COMPLETED: 'completed',
  COST_POSTED: 'closed',
  CLOSED: 'closed',
  CANCELLED: 'cancelled',
};

async function transitionRequest(user, id, newStatus, note = null) {
  const core = coreDb();
  const existing = await getRequestById(id);
  if (!existing) return null;
  const mapped = STATUS_MAP[String(newStatus || '').toUpperCase()] || String(newStatus || '').toLowerCase();
  if (mapped === 'cancelled') {
    await core.run(
      'UPDATE core.outsourcing_requests SET status = ?, cancellation_reason = ?, cancelled_at = NOW(), updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      [mapped, note || 'Cancelled', Number(id)]
    );
  } else {
    await core.run('UPDATE core.outsourcing_requests SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [mapped, Number(id)]);
  }
  await core.run(
    'INSERT INTO core.outsourcing_events (request_id, event_type, user_id, details_json) VALUES (?, ?, ?, ?)',
    [Number(id), mapped, user.id, note ? JSON.stringify({ note }) : null]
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
  const [stockCount, pendingMrns, openMtns, negCount, genAgg, oilAgg, filterAgg, batCount, lowItems] = await Promise.all([
    safeGet(core, 'SELECT COUNT(*)::int AS n FROM core.stock_items WHERE active IS TRUE', [], { n: 0 }),
    safeGet(ws, `SELECT COUNT(*)::int AS n FROM ${s}.mrn WHERE approval_status IN ('pending','submitted','approved')`, [], { n: 0 }),
    safeGet(ws, `SELECT COUNT(*)::int AS n FROM ${s}.mtn WHERE status IN ('pending','dispatched','in_transit')`, [], { n: 0 }),
    safeGet(core, 'SELECT COUNT(*)::int AS n FROM core.stock_items WHERE active IS TRUE AND COALESCE(on_hand_qty, 0) < 0', [], { n: 0 }),
    safeGet(ws, `SELECT COUNT(*)::int AS cnt, COALESCE(SUM(COALESCE(balance,0) * COALESCE(unit_cost,0)), 0)::double precision AS val FROM ${s}.store_items`, [], { cnt: 0, val: 0 }),
    safeGet(core, `SELECT COUNT(*)::int AS cnt, COALESCE(SUM(COALESCE(stock_qty,0) * COALESCE(unit_price,0)), 0)::double precision AS val FROM core.products WHERE active IS TRUE`, [], { cnt: 0, val: 0 }),
    safeGet(ws, `SELECT COUNT(*)::int AS cnt, COALESCE(SUM(COALESCE(qty_in_stock,0) * COALESCE(unit_cost,0)), 0)::double precision AS val FROM ${s}.filter_stock`, [], { cnt: 0, val: 0 }),
    safeGet(ws, `SELECT COUNT(*)::int AS n FROM ${s}.batteries WHERE state = 'in_store'`, [], { n: 0 }),
    safeAll(ws, `SELECT id, name, category, unit, COALESCE(balance,0)::double precision AS current_stock, COALESCE(min_stock,0)::double precision AS reorder_level, COALESCE(unit_cost,0)::double precision AS unit_price FROM ${s}.store_items WHERE COALESCE(min_stock,0) > 0 AND COALESCE(balance,0) <= COALESCE(min_stock,0) ORDER BY balance ASC LIMIT 50`),
  ]);
  const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const genVal = r2(genAgg.val);
  const oilVal = r2(oilAgg.val);
  const filVal = r2(filterAgg.val);
  const totalVal = r2(genVal + oilVal + filVal);
  const criticalCount = lowItems.filter((i) => num(i.current_stock) <= 0).length;
  const totalEstCost = r2(lowItems.reduce((acc, i) => acc + Math.max(0, num(i.reorder_level) - num(i.current_stock)) * num(i.unit_price), 0));
  return {
    total_valuation: totalVal,
    valuation_breakdown: { general: genVal, oil: oilVal, filters: filVal },
    sku_counts: {
      general: num(genAgg.cnt),
      oil: num(oilAgg.cnt),
      filters: num(filterAgg.cnt),
      in_store_batteries: num(batCount.n),
      total: num(genAgg.cnt) + num(oilAgg.cnt) + num(filterAgg.cnt) + num(batCount.n),
    },
    reorder_alerts: lowItems.map((i) => ({ ...i, section: 'general', status: num(i.current_stock) <= 0 ? 'critical' : 'low' })),
    reorder_summary: {
      total_alerts: lowItems.length,
      critical_count: criticalCount,
      low_count: lowItems.length - criticalCount,
      total_estimated_cost: totalEstCost,
    },
    summary: {
      total_items: num(stockCount.n),
      pending_mrns: num(pendingMrns.n),
      open_mtns: num(openMtns.n),
      negative_stock_count: num(negCount.n),
    },
    low_stock: lowItems,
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
  return safeAll(core, `
    SELECT id, code, part_number, name, section, unit, COALESCE(on_hand_qty, 0) AS on_hand_qty,
           COALESCE(min_stock, 0) AS min_stock, COALESCE(unit_price, 0) AS unit_price
      FROM core.stock_items ${where}
     ORDER BY name ASC LIMIT ?
  `, params);
}

async function cockpitNegativeStock() {
  const core = coreDb();
  const [rows, policy, oilNeg] = await Promise.all([
    safeAll(core, `
      SELECT id, code, part_number, name, section, unit, COALESCE(on_hand_qty, 0) AS on_hand_qty
        FROM core.stock_items
       WHERE active IS TRUE AND COALESCE(on_hand_qty, 0) < 0
       ORDER BY on_hand_qty ASC LIMIT 200
    `),
    getGuardPolicy(),
    safeAll(core, `
      SELECT id, code, name, unit, COALESCE(stock_qty, 0)::double precision AS stock_qty
        FROM core.products
       WHERE active IS TRUE AND COALESCE(stock_qty, 0) < 0
       ORDER BY stock_qty ASC LIMIT 100
    `),
  ]);
  return {
    policy: { block_negative_issue: Boolean(policy.block_negative_issue), per_store: false },
    general_items: rows,
    oil_products: oilNeg,
    shelf_items: [],
    summary: {
      general_count: rows.length,
      oil_count: oilNeg.length,
      oil_drift_count: 0,
      shelf_count: 0,
      total_ledger_negatives: rows.length + oilNeg.length,
    },
    items: rows,
    rows,
    count: rows.length,
  };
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
