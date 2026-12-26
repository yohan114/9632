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
  const [stockCount, pendingMrns, openMtns, negCount, genAgg, oilAgg, filterAgg, batCount, lowItems, recentMoves] = await Promise.all([
    safeGet(core, 'SELECT COUNT(*)::int AS n FROM core.stock_items WHERE active IS TRUE', [], { n: 0 }),
    safeGet(ws, `SELECT COUNT(*)::int AS n FROM ${s}.mrn WHERE approval_status IN ('pending','submitted','approved')`, [], { n: 0 }),
    safeGet(ws, `SELECT COUNT(*)::int AS n FROM ${s}.mtn WHERE status IN ('pending','dispatched','in_transit')`, [], { n: 0 }),
    safeGet(core, 'SELECT COUNT(*)::int AS n FROM core.stock_items WHERE active IS TRUE AND COALESCE(on_hand_qty, 0) < 0', [], { n: 0 }),
    safeGet(ws, `SELECT COUNT(*)::int AS cnt, COALESCE(SUM(COALESCE(balance,0) * COALESCE(unit_cost,0)), 0)::double precision AS val FROM ${s}.store_items`, [], { cnt: 0, val: 0 }),
    safeGet(core, `SELECT COUNT(*)::int AS cnt, COALESCE(SUM(COALESCE(stock_qty,0) * COALESCE(unit_price,0)), 0)::double precision AS val FROM core.products WHERE active IS TRUE`, [], { cnt: 0, val: 0 }),
    safeGet(ws, `SELECT COUNT(*)::int AS cnt, COALESCE(SUM(COALESCE(qty_in_stock,0) * COALESCE(unit_cost,0)), 0)::double precision AS val FROM ${s}.filter_stock`, [], { cnt: 0, val: 0 }),
    safeGet(ws, `SELECT COUNT(*)::int AS n FROM ${s}.batteries WHERE state = 'in_store'`, [], { n: 0 }),
    safeAll(ws, `SELECT id, name, category, unit, COALESCE(balance,0)::double precision AS current_stock, COALESCE(min_stock,0)::double precision AS reorder_level, COALESCE(unit_cost,0)::double precision AS unit_price FROM ${s}.store_items WHERE COALESCE(min_stock,0) > 0 AND COALESCE(balance,0) <= COALESCE(min_stock,0) ORDER BY balance ASC LIMIT 50`),
    safeAll(ws, `
      SELECT sm.id, sm.section, sm.item_key, sm.item_name, sm.kind,
             COALESCE(sm.qty, 0)::double precision AS qty,
             COALESCE(sm.unit_price, 0)::double precision AS unit_price,
             CAST(sm.txn_date AS TEXT) AS txn_date,
             sm.source_table, sm.source_id, sm.store_id, sm.physical_store_id,
             COALESCE(sl.name, w.name) AS store_name
        FROM ${s}.stock_moves sm
        LEFT JOIN core.store_locations sl ON sl.id = sm.physical_store_id
        LEFT JOIN core.workshops w ON w.id = sm.store_id
       ORDER BY sm.id DESC
       LIMIT 25
    `),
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
    recent_moves: recentMoves,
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

const n2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const slToday = () => new Date(Date.now() + 330 * 60000).toISOString().slice(0, 10);
const SECTIONS = ['oil', 'filter', 'tyre', 'battery', 'general'];
function sectionOfCat(category) {
  const c = String(category || '').toLowerCase();
  if (/filter/.test(c)) return 'filter';
  if (/oil|lubric|grease|fluid/.test(c)) return 'oil';
  if (/tyre|tire/.test(c)) return 'tyre';
  if (/batter/.test(c)) return 'battery';
  return 'general';
}
function itemKeyOf(section, name, code = '') {
  const base = String(code || name || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return `${section}:${base || 'item'}`;
}

async function cockpitNegativeStock(user = null) {
  const core = coreDb();
  const ws = await workshopDb(user);
  const s = ws.schema;
  const [generalItems, oilRaw, oilDriftRow, shelfItems, policy] = await Promise.all([
    safeAll(ws, `
      SELECT id, item_no, name, category, unit,
             COALESCE(balance, 0)::double precision AS balance,
             COALESCE(unit_cost, 0)::double precision AS unit_cost, rack
        FROM ${s}.store_items
       WHERE COALESCE(balance, 0) < -0.001
       ORDER BY balance ASC, name ASC
       LIMIT 300
    `),
    safeAll(ws, `
      SELECT p.id, p.code, p.name, p.category, p.unit,
             COALESCE(p.stock_qty, 0)::double precision AS stock_qty,
             COALESCE(p.unit_price, 0)::double precision AS unit_price,
             (SELECT sl.balance_after::double precision
                FROM ${s}.stock_ledger sl
               WHERE sl.product_id = p.id AND COALESCE(sl.voided, FALSE) = FALSE
               ORDER BY sl.id DESC LIMIT 1) AS ledger_balance
        FROM core.products p
       WHERE COALESCE(p.stock_qty, 0) < -0.001
          OR COALESCE((SELECT sl.balance_after
                         FROM ${s}.stock_ledger sl
                        WHERE sl.product_id = p.id AND COALESCE(sl.voided, FALSE) = FALSE
                        ORDER BY sl.id DESC LIMIT 1), 0) < -0.001
       ORDER BY COALESCE(p.stock_qty, 0) ASC, p.name ASC
       LIMIT 200
    `),
    safeGet(ws, `
      SELECT COUNT(*)::int AS n
        FROM core.products p
       WHERE EXISTS (SELECT 1 FROM ${s}.stock_ledger sl WHERE sl.product_id = p.id AND COALESCE(sl.voided, FALSE) = FALSE)
         AND ABS(COALESCE(p.stock_qty, 0) - COALESCE((
               SELECT sl.balance_after
                 FROM ${s}.stock_ledger sl
                WHERE sl.product_id = p.id AND COALESCE(sl.voided, FALSE) = FALSE
                ORDER BY sl.id DESC LIMIT 1
             ), 0)) > 0.01
    `, [], { n: 0 }),
    safeAll(ws, `
      SELECT sm.section, sm.item_key, sm.store_id,
             w.code AS store_code, w.name AS store_name,
             MAX(sm.item_name) AS item_name,
             CASE WHEN sm.section = 'oil' THEN 'L' ELSE 'nos' END AS unit,
             ROUND(SUM(CASE WHEN sm.kind IN ('in','opening','adjust') THEN COALESCE(sm.qty, 0) ELSE -COALESCE(sm.qty, 0) END)::numeric, 2)::double precision AS balance
        FROM ${s}.stock_moves sm
        LEFT JOIN core.workshops w ON w.id = sm.store_id
       WHERE COALESCE(sm.counts, 1) = 1
       GROUP BY sm.section, sm.item_key, sm.store_id, w.code, w.name
      HAVING SUM(CASE WHEN sm.kind IN ('in','opening','adjust') THEN COALESCE(sm.qty, 0) ELSE -COALESCE(sm.qty, 0) END) < -0.001
       ORDER BY balance ASC, item_name ASC
       LIMIT 500
    `),
    getGuardPolicy(),
  ]);

  const oilProducts = oilRaw.map((p) => {
    const legBal = p.ledger_balance != null ? Number(p.ledger_balance) : Number(p.stock_qty);
    return {
      ...p,
      ledger_balance: n2(legBal),
      stock_qty: n2(p.stock_qty),
      has_drift: Math.abs(Number(p.stock_qty) - legBal) > 0.01,
    };
  });

  return {
    policy: { block_negative_issue: Boolean(policy.block_negative_issue), per_store: policy.per_store || [] },
    general_items: generalItems,
    oil_products: oilProducts,
    shelf_items: shelfItems,
    summary: {
      general_count: generalItems.length,
      oil_count: oilProducts.length,
      oil_drift_count: num(oilDriftRow.n),
      shelf_count: shelfItems.length,
      total_ledger_negatives: generalItems.length + oilProducts.length,
    },
    items: generalItems,
    rows: generalItems,
    count: generalItems.length,
  };
}

async function syncOilStockCachePg(actor) {
  const ws = await workshopDb(actor);
  const s = ws.schema;
  const drifted = await ws.all(`
    SELECT p.id, p.name, p.stock_qty,
           (SELECT sl.balance_after::double precision
              FROM ${s}.stock_ledger sl
             WHERE sl.product_id = p.id AND COALESCE(sl.voided, FALSE) = FALSE
             ORDER BY sl.id DESC LIMIT 1) AS ledger_balance
      FROM core.products p
     WHERE EXISTS (SELECT 1 FROM ${s}.stock_ledger sl WHERE sl.product_id = p.id AND COALESCE(sl.voided, FALSE) = FALSE)
       AND ABS(COALESCE(p.stock_qty, 0) - COALESCE((
             SELECT sl.balance_after
               FROM ${s}.stock_ledger sl
              WHERE sl.product_id = p.id AND COALESCE(sl.voided, FALSE) = FALSE
              ORDER BY sl.id DESC LIMIT 1
           ), 0)) > 0.01
  `);

  if (drifted.length) {
    await ws.withTransaction(async (tx) => {
      for (const r of drifted) {
        await tx.run('UPDATE core.products SET stock_qty = ? WHERE id = ?', [n2(r.ledger_balance), r.id]);
      }
    });
    if (actor) {
      await authRepo.auditAsync({
        userId: actor.id,
        entity: 'products',
        action: 'sync_oil_stock_cache',
        after: { synced: drifted.length, ids: drifted.map((r) => Number(r.id)) },
      }).catch(() => {});
    }
  }
  return { ok: true, synced: drifted.length };
}

async function reconcileNegativeItemsPg(items, actor) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) {
    const e = new Error('Select at least one negative-stock item to reconcile');
    e.status = 400;
    throw e;
  }
  for (const it of list) {
    const type = String(it && it.target_type || '').trim();
    if (!['general_item', 'oil_product', 'shelf'].includes(type)) {
      const e = new Error(`Unsupported reconciliation target_type: ${type || '(empty)'}`);
      e.status = 400;
      throw e;
    }
    const counted = Number(it.counted_qty);
    if (!Number.isFinite(counted) || counted < 0) {
      const e = new Error('Physical counted quantity must be a number >= 0');
      e.status = 400;
      throw e;
    }
    const reason = String(it.reason || '').trim();
    if (reason.length < 3) {
      const e = new Error('Reconciliation reason (at least 3 characters) is required');
      e.status = 400;
      throw e;
    }
  }

  const ws = await workshopDb(actor);
  const s = ws.schema;
  const today = slToday();
  const defWs = await coreDb().get('SELECT id FROM core.workshops WHERE is_default = TRUE ORDER BY id LIMIT 1').catch(() => null);
  const defaultStore = Number(defWs?.id || actor?.activeWorkshopId || actor?.workshop_id || 1);
  const results = [];

  await ws.withTransaction(async (tx) => {
    const shelfBalance = async (section, itemKey, storeId) => {
      const r = await tx.get(
        `SELECT COALESCE(SUM(CASE WHEN kind IN ('in','opening','adjust') THEN COALESCE(qty, 0) ELSE -COALESCE(qty, 0) END), 0)::double precision AS bal
           FROM ${s}.stock_moves
          WHERE section = ? AND item_key = ? AND store_id = ? AND COALESCE(counts, 1) = 1`,
        [section, itemKey, storeId]
      );
      return n2(r?.bal || 0);
    };

    const recordShelfAdjustment = async (section, itemKey, itemName, storeId, bookQty, countedQty, note) => {
      const delta = n2(countedQty - bookQty);
      if (Math.abs(delta) <= 0.001) return;
      const scRes = await tx.run(
        `INSERT INTO ${s}.store_counts
           (store_id, section, item_key, item_name, count_date, book_qty, counted_qty, delta, note, counted_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [storeId, section, itemKey, itemName, today, bookQty, countedQty, delta, note.slice(0, 200), actor ? actor.id : null],
        { returning: 'id' }
      );
      const scId = Number(scRes.lastInsertRowid);
      await tx.run(
        `INSERT INTO ${s}.stock_moves
           (section, item_key, item_name, kind, qty, txn_date, source_table, source_id, counts, store_id, note)
         VALUES (?, ?, ?, 'adjust', ?, ?, 'store_counts', ?, 1, ?, ?)`,
        [section, itemKey, itemName, delta, today, scId, storeId, note.slice(0, 200)]
      );
    };

    for (const it of list) {
      const type = String(it.target_type).trim();
      const counted = n2(it.counted_qty);
      const reason = String(it.reason).trim().slice(0, 180);
      const storeId = Number(it.store_id) || defaultStore;
      const note = `NEG-RECON: ${reason}`;

      if (type === 'general_item') {
        const itemId = Number(it.id);
        const si = await tx.get(`SELECT * FROM ${s}.store_items WHERE id = ?`, [itemId]);
        if (!si) { const e = new Error(`Store item #${itemId} not found`); e.status = 404; throw e; }

        const prevRow = await tx.get(`SELECT balance_after FROM ${s}.general_item_txns WHERE store_item_id = ? ORDER BY id DESC LIMIT 1`, [si.id]);
        const prev = prevRow ? Number(prevRow.balance_after) : Number(si.balance || 0);
        const delta = n2(counted - prev);
        await tx.run(
          `INSERT INTO ${s}.general_item_txns (store_item_id, txn_type, qty, balance_after, unit_price, ref, txn_date, store_id)
           VALUES (?, 'adjustment', ?, ?, ?, ?, ?, ?)`,
          [si.id, delta, counted, si.unit_cost || null, note, today, storeId]
        );
        await tx.run(`UPDATE ${s}.store_items SET balance = ? WHERE id = ?`, [counted, si.id]);

        const sec = sectionOfCat(si.category);
        const itemKey = itemKeyOf(sec, si.name);
        const shelfBal = await shelfBalance(sec, itemKey, storeId);
        await recordShelfAdjustment(sec, itemKey, si.name, storeId, shelfBal, counted, note);

        results.push({ target_type: type, id: Number(si.id), name: si.name, before: prev, after: counted });
      } else if (type === 'oil_product') {
        const prodId = Number(it.id);
        const p = await tx.get('SELECT * FROM core.products WHERE id = ?', [prodId]);
        if (!p) { const e = new Error(`Oil product #${prodId} not found`); e.status = 404; throw e; }

        const lastRow = await tx.get(
          `SELECT id, balance_after, CAST(txn_date AS TEXT) AS txn_date FROM ${s}.stock_ledger WHERE product_id = ? AND COALESCE(voided, FALSE) = FALSE ORDER BY id DESC LIMIT 1`,
          [p.id]
        );
        const prev = lastRow ? Number(lastRow.balance_after) : Number(p.stock_qty || 0);
        const delta = n2(counted - prev);
        const effDate = lastRow && lastRow.txn_date && lastRow.txn_date > today ? lastRow.txn_date.slice(0, 10) : today;

        await tx.run(
          `INSERT INTO ${s}.stock_ledger (product_id, kind, qty, balance_after, unit_price, txn_date, note, store_id)
           VALUES (?, 'adjustment', ?, ?, ?, ?, ?, ?)`,
          [p.id, delta, counted, p.unit_price || null, effDate, note, storeId]
        );
        await tx.run('UPDATE core.products SET stock_qty = ? WHERE id = ?', [counted, p.id]);

        const oilKey = itemKeyOf('oil', p.name, p.code || p.name);
        const shelfBal = await shelfBalance('oil', oilKey, storeId);
        await recordShelfAdjustment('oil', oilKey, p.name, storeId, shelfBal, counted, note);

        results.push({ target_type: type, id: Number(p.id), name: p.name, before: prev, after: counted });
      } else if (type === 'shelf') {
        const section = String(it.section || '').toLowerCase();
        const itemKey = String(it.item_key || '').trim();
        if (!SECTIONS.includes(section) || !itemKey) {
          const e = new Error('Shelf reconciliation requires valid section and item_key');
          e.status = 400;
          throw e;
        }
        const mv = await tx.get(
          `SELECT item_name FROM ${s}.stock_moves WHERE section = ? AND item_key = ? ORDER BY id DESC LIMIT 1`,
          [section, itemKey]
        );
        const itemName = String(it.item_name || mv?.item_name || itemKey);
        const book = await shelfBalance(section, itemKey, storeId);
        await recordShelfAdjustment(section, itemKey, itemName, storeId, book, counted, note);
        results.push({ target_type: type, section, item_key: itemKey, store_id: storeId, before: book, after: counted });
      }
    }
  });

  if (actor) {
    await authRepo.auditAsync({
      userId: actor.id,
      entity: 'stock_reconciliation',
      action: 'reconcile_negative',
      reason: String(list[0].reason || '').trim(),
      after: { reconciled: results.length, items: results.slice(0, 30) },
    }).catch(() => {});
  }

  return { ok: true, reconciled: results.length, results };
}

async function getGuardPolicy() {
  const core = coreDb();
  const [r, allWs] = await Promise.all([
    safeGet(core, "SELECT value FROM core.settings WHERE key = 'stock.block_negative_issue'", [], null),
    safeAll(core, 'SELECT id, code, name FROM core.workshops WHERE COALESCE(active, TRUE) = TRUE ORDER BY id'),
  ]);
  return {
    block_negative_issue: r ? r.value === '1' : false,
    per_store: allWs.map((w) => ({
      store_id: Number(w.id),
      store_code: w.code,
      store_name: w.name,
      rules: [],
    })),
  };
}

async function setGuardPolicy(user, body = {}) {
  const block = body.block_negative_issue === true || body.block_negative_issue === '1' || body.block_negative_issue === 1;
  await coreDb().run(
    `INSERT INTO core.settings (key, value) VALUES ('stock.block_negative_issue', ?)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [block ? '1' : '0']
  );
  await authRepo.auditAsync({ userId: user.id, entity: 'settings', entityId: null, action: 'stock_guard_policy', after: { block_negative_issue: block } }).catch(() => {});
  return getGuardPolicy();
}

module.exports = {
  listVendors, createVendor, createVendorContact, listApprovalInbox, listRequests, createRequest,
  getRequestById, updateRequest, transitionRequest, listRequestEmails, listRequestEvents,
  cockpitOverview, cockpitSearch, cockpitNegativeStock, reconcileNegativeItemsPg, syncOilStockCachePg,
  getGuardPolicy, setGuardPolicy,
};
