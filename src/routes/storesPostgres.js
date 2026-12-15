'use strict';

const router = require('express').Router();
const storesRepo = require('../db/repos/storesRepo');
const { asyncHandler, require_, toInt } = require('../lib/http');
const { requireAuth, requireCap, hasCap } = require('../lib/auth');
const { isAdmin } = require('../lib/access_rules');
const jobstate = require('../lib/jobstate');
const emitter = require('../lib/emitter');
const scope = require('../lib/scope');
const { diffDays, classifyDelayBand } = require('../lib/request_delay_report');
const {
  fail, clean, day, marks, idOf, storeScope, location, workshopStore, legacyStore, workshopId,
  category, itemById, assetId, signer, noSelf, mrnSeal, approvalLimit, identity, balance, move, checkStock,
  price, refreshCosts, cascadePrice,
} = require('../lib/storesAsync');

router.use(requireAuth);

router.get('/', asyncHandler(async (req, res) => {
  const repo = await storesRepo.forUser(req.user);
  const items = await repo.all('SELECT * FROM store_items ORDER BY name LIMIT ?', limitOf(req));
  res.json({ items, count: items.length });
}));

const read = (work) => asyncHandler(async (req, res) => {
  const repo = await storesRepo.forUser(req.user);
  res.json(await work(repo, req, await storeScope(repo, req.user)));
});

const write = (action, work) => asyncHandler(async (req, res) => {
  const repo = await storesRepo.forUser(req.user);
  const result = await repo.mutation(req, action, async (tx) => work(tx, req, await storeScope(tx, req.user)));
  if (!result.replayed && result.event) emitter.emit(result.event, result.eventData);
  return storesRepo.sendResult(res, result);
});

const ok = (body) => ({ body });
const created = (body) => ({ status: 201, body });
const limitOf = (req) => Math.max(1, Math.min(toInt(req.query.limit, 500), 1000));
const positiveQty = (value) => {
  const qty = Number(value);
  if (!Number.isFinite(qty) || qty <= 0 || qty < 0.000001) fail(400, 'Quantity must be more than zero');
  return qty;
};
async function defaultLocation(repo, req, access) {
  return access.primary || (access.global && (await workshopStore(repo, await workshopId(repo, req.user)))?.id) || null;
}
async function storeFor(repo, req, access, id, action) {
  const loc = await location(repo, id || await defaultLocation(repo, req, access));
  if (!loc && !id) fail(403, 'No store assigned — contact administrator');
  if (!loc) fail(400, 'Unknown or inactive store location');
  access.assert(loc.id, action);
  return loc;
}
function askedStore(req) {
  return idOf(req.headers['x-store-location-id'] || req.query.store_location_id || req.query.physical_store_id);
}
function storeFilter(access, requested, column) {
  if (requested) { access.assert(requested, 'view'); return { sql: `${column} = ?`, args: [requested] }; }
  if (access.global) return { sql: 'TRUE', args: [] };
  if (!access.ids.length) return { sql: 'FALSE', args: [] };
  return { sql: `${column} IN (${marks(access.ids)})`, args: access.ids };
}

async function document(repo, type, id, access) {
  const number = { mrn: 'mrn_no', grn: 'grn_no', mtn: 'mtn_no' }[type];
  const row = await repo.get(`SELECT * FROM ${type} WHERE id = ?${number ? ` OR ${number} = ?` : ''}
    ORDER BY (id = ?) DESC NULLS LAST LIMIT 1`, idOf(id), ...(number ? [String(id)] : []), idOf(id));
  if (!row) fail(404, `${type.toUpperCase()} not found`);
  const ids = type === 'mtn' ? [row.from_store_location_id, row.to_store_location_id]
    : [row.target_store_location_id || row.physical_store_id];
  if (!access.global && !ids.some((id) => id && access.can(id))) fail(403, 'Tenancy boundary violation: document belongs to another store');
  return row;
}

async function jobFor(repo, req, id, kind) {
  const job = await repo.get('SELECT * FROM job_cards WHERE id = ?', id);
  if (!job) fail(400, 'Unknown job card');
  if (job.workshop_id && job.workshop_id !== await workshopId(repo, req.user) &&
      !hasCap(req.user, 'workshops.all', 'stores.all') && !isAdmin(req.user)) fail(403, 'Job card belongs to another workshop');
  const guard = await jobstate.checkAddAsync(repo, job, kind, { user: req.user, allowClosed: !!req.body.allow_closed });
  if (!guard.ok) fail(guard.status, guard.body.error, guard.body);
  return job;
}

async function nextNo(repo, table, column, prefix) {
  const { number } = await repo.get(`SELECT COALESCE(MAX(CAST(SUBSTRING(${column}, CAST(? AS integer)) AS bigint)), 0) + 1 AS number
    FROM ${table} WHERE ${column} ~ ?`, prefix.length + 1, `^${prefix}[0-9]{1,12}$`);
  return prefix + String(number).padStart(prefix.startsWith('CHN') ? 5 : 4, '0');
}

router.get('/numbers', read(async (repo) => ({
  next_mrn: await nextNo(repo, 'mrn', 'mrn_no', 'MRN-'),
  next_mtn: await nextNo(repo, 'mtn', 'mtn_no', 'MTN-'),
  next_min: await nextNo(repo, 'min_notes', 'min_no', 'MIN-'),
  next_grn: await nextNo(repo, 'grn_vouchers', 'grn_no', 'GRN-'),
  next_chain: await nextNo(repo, 'mrn', 'chain_no', `CHN-${day().slice(0, 4)}-`),
})));

async function items(repo, req, access) {
  const requested = askedStore(req) || access.primary;
  if (!requested && !access.global) fail(403, 'No store assigned — contact administrator');
  if (requested) access.assert(requested, 'view');
  const clauses = [], args = [];
  if (req.query.q) {
    clauses.push('(s.name ILIKE ? OR s.part_number ILIKE ? OR s.item_no ILIKE ?)');
    args.push(...Array(3).fill(`%${req.query.q}%`));
  }
  if (req.query.is_general !== undefined) { clauses.push('s.is_general = ?'); args.push(req.query.is_general === '1'); }
  if (idOf(req.query.category_id)) { clauses.push('(s.category_id = ? OR sub.parent_id = ?)'); args.push(...Array(2).fill(idOf(req.query.category_id))); }
  const rows = await repo.all(`SELECT s.*, sub.name AS sub_category, p.name AS parent_category FROM store_items s
    LEFT JOIN item_categories sub ON sub.id = s.category_id LEFT JOIN item_categories p ON p.id = sub.parent_id
    WHERE ${clauses.join(' AND ') || 'TRUE'} ORDER BY s.name LIMIT ?`, ...args, limitOf(req));
  const loc = requested || await defaultLocation(repo, req, access);
  if (loc && rows.length) {
    const moveRows = await repo.all(
      `SELECT section, item_key, store_item_id,
              COALESCE(SUM(CASE WHEN counts = 1 THEN CASE WHEN kind IN ('in', 'opening', 'adjust') THEN qty ELSE -qty END ELSE 0 END), 0)::double precision AS qty
         FROM stock_moves
        WHERE physical_store_id = ?
        GROUP BY section, item_key, store_item_id`,
      loc
    );
    const byKey = new Map();
    const byItemId = new Map();
    for (let idx = 0; idx < moveRows.length; idx++) {
      const m = moveRows[idx];
      const q = Number(m.qty || 0);
      const sec = m.section || '';
      if (m.item_key) {
        const k = `${sec}|${m.item_key}`;
        if (!byKey.has(k)) byKey.set(k, []);
        byKey.get(k).push([idx, q]);
      }
      if (m.store_item_id != null) {
        const ik = `${sec}|${Number(m.store_item_id)}`;
        if (!byItemId.has(ik)) byItemId.set(ik, []);
        byItemId.get(ik).push([idx, q]);
      }
    }
    for (const row of rows) {
      const shelf = identity(row);
      const seen = new Set();
      let bal = 0;
      for (const [idx, q] of (byKey.get(`${shelf.section}|${shelf.key}`) || [])) {
        seen.add(idx);
        bal += q;
      }
      if (shelf.itemId != null) {
        for (const [idx, q] of (byItemId.get(`${shelf.section}|${Number(shelf.itemId)}`) || [])) {
          if (!seen.has(idx)) bal += q;
        }
      }
      row.balance = Math.round(bal * 100) / 100;
      row.total_value = Math.round(row.balance * Number(row.unit_cost || 0) * 100) / 100;
    }
  } else {
    for (const row of rows) {
      row.balance = 0;
      row.total_value = 0;
    }
  }
  return rows;
}

router.get('/items', read(items));
router.get('/items/search', read(items));
router.get('/items/:id/ledger', read(async (repo, req, access) => {
  const filter = storeFilter(access, askedStore(req), 'physical_store_id');
  return repo.all(`SELECT * FROM stock_moves WHERE store_item_id = ? AND ${filter.sql} ORDER BY id DESC`, idOf(req.params.id), ...filter.args);
}));

router.post('/items', requireCap('stores.items.edit'), write('item_create', async (repo, req, access) => {
  const body = req.body;
  require_(body, 'name');
  const loc = await storeFor(repo, req, access, askedStore(req), 'request');
  const cat = await category(repo, body);
  const quantity = Number(body.balance || 0);
  if (!Number.isFinite(quantity) || quantity < 0) fail(400, 'Invalid opening balance');
  const id = await repo.insert(`INSERT INTO store_items (name, part_number, category, category_id, unit, rack, min_stock, is_general, unit_cost)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, clean(body.name), clean(body.part_number), cat.category, cat.category_id,
  clean(body.unit) || 'nos', clean(body.rack), Number(body.min_stock || 0), !!body.is_general, price(body.unit_cost) || '0.00');
  const item = await itemById(repo, id);
  if (quantity) {
    access.assert(loc.id, 'receive');
    await move(repo, identity(item), loc, { kind: 'opening', qty: quantity, source: 'store_items', id, date: day(), price: item.unit_cost });
  }
  await repo.audit(req.user, 'store_item', id, 'create', { name: item.name });
  return created({ ...item, balance: quantity });
}));

router.patch('/items/:id', requireCap('stores.items.edit'), write('item_edit', async (repo, req) => {
  const id = idOf(req.params.id);
  const before = await itemById(repo, id);
  if (!before) fail(404, 'Store item not found');
  const sets = [];
  const params = [];
  for (const c of ['name', 'part_number', 'unit', 'rack']) {
    if (req.body[c] !== undefined) { sets.push(`${c} = ?`); params.push(clean(req.body[c])); }
  }
  if (req.body.min_stock !== undefined) { sets.push('min_stock = ?'); params.push(Number(req.body.min_stock || 0)); }
  if (req.body.unit_cost !== undefined) { sets.push('unit_cost = ?'); params.push(price(req.body.unit_cost) || '0.00'); }
  if (req.body.category_id !== undefined || req.body.category !== undefined) {
    const cat = await category(repo, req.body);
    sets.push('category = ?', 'category_id = ?');
    params.push(cat.category, cat.category_id);
  }
  if (sets.length) await repo.run(`UPDATE store_items SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
  const after = await itemById(repo, id);
  await repo.audit(req.user, 'store_item', id, 'update', { name: after.name, part_number: after.part_number });
  return ok(after);
}));

router.post('/categories', requireCap('stores.categories.edit'), write('category_create', async (repo, req) => {
  const name = clean(req.body?.name);
  if (!name) fail(400, 'Category name is required');
  const parentId = idOf(req.body?.parent_id) || null;
  const nameNorm = name.toLowerCase().replace(/\s+/g, ' ');
  const existing = await repo.get(
    'SELECT * FROM core.item_categories WHERE COALESCE(parent_id, 0) = COALESCE(?, 0) AND name_norm = ?',
    parentId, nameNorm
  );
  if (existing) fail(409, `Category "${name}" already exists`);
  const id = await repo.insert(
    `INSERT INTO core.item_categories (parent_id, name, name_norm, code, sort_order, active)
     VALUES (?, ?, ?, ?, ?, TRUE)`,
    parentId, name, nameNorm, clean(req.body?.code), Number(req.body?.sort_order || 0)
  );
  const row = await repo.get('SELECT * FROM core.item_categories WHERE id = ?', id);
  await repo.audit(req.user, 'item_category', id, 'create', { name: row.name, parent_id: row.parent_id });
  return created(row);
}));

router.patch('/categories/:id', requireCap('stores.categories.edit'), write('category_edit', async (repo, req) => {
  const id = idOf(req.params.id);
  const before = await repo.get('SELECT * FROM core.item_categories WHERE id = ?', id);
  if (!before) fail(404, 'Category not found');
  const sets = [];
  const params = [];
  if (req.body?.name !== undefined) {
    const name = clean(req.body.name);
    if (!name) fail(400, 'Category name cannot be empty');
    sets.push('name = ?', 'name_norm = ?');
    params.push(name, name.toLowerCase().replace(/\s+/g, ' '));
  }
  if (req.body?.code !== undefined) { sets.push('code = ?'); params.push(clean(req.body.code)); }
  if (req.body?.sort_order !== undefined) { sets.push('sort_order = ?'); params.push(Number(req.body.sort_order || 0)); }
  if (req.body?.active !== undefined) { sets.push('active = ?'); params.push(!!req.body.active); }
  if (sets.length) {
    sets.push('updated_at = NOW()');
    await repo.run(`UPDATE core.item_categories SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
  }
  const after = await repo.get('SELECT * FROM core.item_categories WHERE id = ?', id);
  await repo.audit(req.user, 'item_category', id, 'update', after);
  return ok(after);
}));

router.delete('/categories/:id', requireCap('stores.categories.edit'), write('category_delete', async (repo, req) => {
  const id = idOf(req.params.id);
  const before = await repo.get('SELECT * FROM core.item_categories WHERE id = ?', id);
  if (!before) fail(404, 'Category not found');
  const children = await repo.get('SELECT COUNT(*)::int AS c FROM core.item_categories WHERE parent_id = ?', id);
  if (children && children.c > 0) fail(409, 'Category still has sub-categories');
  await repo.run('DELETE FROM core.item_categories WHERE id = ?', id);
  await repo.audit(req.user, 'item_category', id, 'delete', { name: before.name });
  return ok({ ok: true, id });
}));

router.patch('/stock-master/:id/part-number', requireCap('stores.items.edit', 'stores.issue', 'stores.stock_issue'), write('assign_part_number', async (repo, req) => {
  const id = idOf(req.params.id);
  const pn = clean(req.body?.part_number);
  if (!pn) fail(400, 'part_number is required');
  const pnNorm = pn.toUpperCase().replace(/[^A-Z0-9]/g, '');
  let row = await repo.get('SELECT * FROM core.stock_items WHERE id = ?', id);
  if (row) {
    const dup = await repo.get('SELECT id FROM core.stock_items WHERE part_number_norm = ? AND id <> ?', pnNorm, id);
    if (dup) fail(409, `Part number "${pn}" is already assigned to another stock item`);
    await repo.run('UPDATE core.stock_items SET part_number = ?, part_number_norm = ?, updated_at = NOW() WHERE id = ?', pn, pnNorm, id);
    row = await repo.get('SELECT * FROM core.stock_items WHERE id = ?', id);
  } else {
    const si = await itemById(repo, id);
    if (!si) fail(404, 'Stock item not found');
    const dup = await repo.get('SELECT id FROM store_items WHERE LOWER(part_number) = LOWER(?) AND id <> ?', pn, id);
    if (dup) fail(409, `Part number "${pn}" is already assigned to another store item`);
    await repo.run('UPDATE store_items SET part_number = ? WHERE id = ?', pn, id);
    row = await itemById(repo, id);
  }
  await repo.audit(req.user, 'stock_item', id, 'assign_part_number', { part_number: pn });
  return { ...ok(row), event: 'stock_updated', eventData: { stock_item_id: id, action: 'assign_part_number' } };
}));

async function list(repo, req, access, type, column, order = 'id DESC') {
  const filter = storeFilter(access, askedStore(req), column);
  return repo.all(`SELECT * FROM ${type} WHERE ${filter.sql} ORDER BY ${order} LIMIT ?`, ...filter.args, limitOf(req));
}

const mrnLines = (repo, id) => repo.all('SELECT * FROM mrn_lines WHERE mrn_id = ? ORDER BY id', id);

// ---- Stores Flow & Monitor (PG parity for /api/stores/flow & /api/stores/flow/monitor) ----
const FLOW_KINDS = ['general', 'oil', 'filter', 'tyre', 'battery'];
const FLOW_KIND_SQL = `CASE
  WHEN m.tb_kind IN ('tyre','battery') THEN m.tb_kind
  WHEN LOWER(COALESCE(ml.category,'')) LIKE '%filter%' THEN 'filter'
  WHEN LOWER(COALESCE(ml.category,'')) LIKE '%batter%' THEN 'battery'
  WHEN LOWER(COALESCE(ml.category,'')) LIKE '%tyre%' OR LOWER(COALESCE(ml.category,'')) LIKE '%tire%' THEN 'tyre'
  WHEN LOWER(COALESCE(ml.category,'')) LIKE '%lubric%' OR LOWER(COALESCE(ml.category,'')) LIKE '%oil%' THEN 'oil'
  ELSE 'general' END`;
const FLOW_LINE_SQL = `
  SELECT ml.id, ml.mrn_id, m.mrn_no, m.req_date, m.required_date, m.requested_by, m.approval_status,
         m.status AS mrn_status, m.request_type, m.workshop_id,
         w.code AS workshop_code, w.name AS workshop_name,
         ml.description, ml.category, ml.unit, ml.qty,
         ROUND(CAST(COALESCE(ml.qty_received, 0) AS numeric), 2) AS received,
         COALESCE(ml.purchase_source, m.purchase_source) AS source,
         ml.purchased_at, ml.supplier AS bought_from,
         ml.buying_priority, ml.priority_note, ml.priority_updated_at, ml.priority_updated_by,
         a.id AS asset_id, a.code AS asset_code, a.registration AS asset_reg,
         j.id AS job_id, j.job_no,
         ${FLOW_KIND_SQL} AS kind,
         CASE WHEN TRIM(COALESCE(m.requested_by, '')) <> '' THEN 1 ELSE 0 END AS inflow,
         COALESCE(gp.unpriced, 0)::int AS unpriced,
         gp.unpriced_grn_id,
         gp.shelf_grn_id,
         ROUND(CAST(COALESCE(gp.grn_net_issued, 0) + COALESCE(tb.tb_issued, 0) AS numeric), 2) AS issued,
         COALESCE(gp.value, 0) AS value,
         m.approved_at,
         gp.first_received,
         gp.last_received
    FROM mrn_lines ml
    JOIN mrn m ON m.id = ml.mrn_id
    LEFT JOIN (
      SELECT g.mrn_line_id,
             SUM(CASE WHEN g.unit_price IS NULL THEN 1 ELSE 0 END)::int AS unpriced,
             MIN(CASE WHEN g.unit_price IS NULL THEN g.id END) AS unpriced_grn_id,
             MIN(CASE WHEN g.qty > COALESCE(gi.qty_issued, 0) - COALESCE(gr.qty_returned, 0) THEN g.id END) AS shelf_grn_id,
             COALESCE(SUM(COALESCE(gi.qty_issued, 0) - COALESCE(gr.qty_returned, 0)), 0) AS grn_net_issued,
             ROUND(COALESCE(SUM(CASE WHEN g.unit_price IS NOT NULL THEN g.qty * g.unit_price ELSE 0 END), 0)::numeric, 2) AS value,
             MIN(CASE WHEN COALESCE(g.qty, 0) > 0 THEN COALESCE(g.delivery_date, g.grn_date) END) AS first_received,
             MAX(CASE WHEN COALESCE(g.qty, 0) > 0 THEN COALESCE(g.delivery_date, g.grn_date) END) AS last_received
        FROM grn g
        LEFT JOIN (
          SELECT grn_id, SUM(qty) AS qty_issued FROM issues WHERE grn_id IS NOT NULL GROUP BY grn_id
        ) gi ON gi.grn_id = g.id
        LEFT JOIN (
          SELECT i.grn_id, SUM(r.qty) AS qty_returned FROM issue_returns r JOIN issues i ON i.id = r.issue_id WHERE i.grn_id IS NOT NULL GROUP BY i.grn_id
        ) gr ON gr.grn_id = g.id
       WHERE g.mrn_line_id IS NOT NULL
       GROUP BY g.mrn_line_id
    ) gp ON gp.mrn_line_id = ml.id
    LEFT JOIN (
      SELECT mrn_line_id, COALESCE(SUM(qty), 0) AS tb_issued FROM tyre_battery_issues WHERE mrn_line_id IS NOT NULL GROUP BY mrn_line_id
    ) tb ON tb.mrn_line_id = ml.id
    LEFT JOIN core.assets a ON a.id = m.asset_id
    LEFT JOIN job_cards j ON j.id = m.job_id
    LEFT JOIN core.workshops w ON w.id = m.workshop_id`;
const FLOW_LIVE = `x.inflow = 1 AND x.approval_status <> 'rejected' AND x.mrn_status <> 'cancelled'`;
const FLOW_STEP_WHERE = {
  requested: `${FLOW_LIVE} AND x.approval_status = 'requested'`,
  certified: `${FLOW_LIVE} AND x.approval_status = 'certified'`,
  to_buy: `${FLOW_LIVE} AND x.approval_status = 'approved' AND x.purchased_at IS NULL AND x.received = 0`,
  on_order: `${FLOW_LIVE} AND x.received < x.qty - 0.001 AND (x.purchased_at IS NOT NULL OR x.received > 0)`,
  unpriced: `x.inflow = 1 AND x.unpriced > 0`,
  ready: `${FLOW_LIVE} AND x.request_type <> 'general' AND x.received - x.issued > 0.001`,
  done: `${FLOW_LIVE} AND x.received >= x.qty - 0.001 AND x.unpriced = 0
         AND (x.request_type = 'general' OR x.received - x.issued <= 0.001)`,
  rejected: `x.inflow = 1 AND (x.approval_status = 'rejected' OR x.mrn_status = 'cancelled')`,
  imported: 'x.inflow = 0',
};
FLOW_STEP_WHERE.open = `${FLOW_LIVE} AND NOT (${FLOW_STEP_WHERE.done})`;
const FLOW_STEPS = Object.keys(FLOW_STEP_WHERE);

function flowStepOf(x) {
  if (!Number(x.inflow)) return 'imported';
  if (x.approval_status === 'rejected' || x.mrn_status === 'cancelled') return 'rejected';
  if (x.approval_status === 'requested') return 'requested';
  if (x.approval_status === 'certified') return 'certified';
  if (x.request_type !== 'general' && Number(x.received) - Number(x.issued) > 0.001) return 'ready';
  if (Number(x.unpriced) > 0) return 'unpriced';
  if (Number(x.received) < Number(x.qty) - 0.001) return x.purchased_at || Number(x.received) > 0 ? 'on_order' : 'to_buy';
  return 'done';
}

function flowRoadOf(x, step) {
  const receivedVal = Number(x.received || 0);
  const qtyVal = Number(x.qty || 0);
  const issuedVal = Number(x.issued || 0);
  const unpricedVal = Number(x.unpriced || 0);
  const approved = x.approval_status === 'approved' || (!Number(x.inflow) && receivedVal > 0);
  const received = receivedVal >= qtyVal - 0.001 ? 'done' : (receivedVal > 0 ? 'part' : 'todo');
  const road = [
    { key: 'requested', label: 'Requested', state: 'done' },
    { key: 'approved', label: 'Approved', state: approved ? 'done' : (x.approval_status === 'rejected' ? 'stop' : 'now') },
    { key: 'bought', label: 'Bought', state: x.purchased_at || receivedVal > 0 ? 'done' : (approved ? 'now' : 'todo') },
    { key: 'received', label: 'Received', state: received },
    { key: 'priced', label: 'Priced', state: receivedVal === 0 ? 'todo' : (unpricedVal > 0 ? 'now' : 'done') },
    {
      key: 'issued',
      label: x.request_type === 'general' ? 'To stock' : 'Issued',
      state: x.request_type === 'general'
        ? (received === 'done' ? 'done' : 'todo')
        : (receivedVal === 0 ? 'todo' : (receivedVal - issuedVal > 0.001 ? 'now' : (received === 'done' ? 'done' : 'part'))),
    },
  ];
  if (step === 'on_order' && road[3].state === 'todo') road[3].state = 'now';
  return road;
}

router.get('/flow', read(async (repo, req) => {
  const query = req.query || {};
  const inner = [];
  const p = [];
  const own = await scope.filterAsync(req.user, 'm.workshop_id');
  if (own.sql) { inner.push(own.sql); p.push(...own.params); }
  if (query.workshop_id) { inner.push('m.workshop_id = ?'); p.push(Number(query.workshop_id)); }
  if (query.mrn_id) { inner.push('m.id = ?'); p.push(Number(query.mrn_id)); }
  if (query.job_id) { inner.push('m.job_id = ?'); p.push(Number(query.job_id)); }
  if (query.source === 'head_office' || query.source === 'local_purchase') {
    inner.push('COALESCE(ml.purchase_source, m.purchase_source) = ?');
    p.push(query.source);
  }
  const q = String(query.q || '').trim();
  if (q) {
    const like = '%' + q + '%';
    inner.push(`(m.mrn_no ILIKE ? OR ml.description ILIKE ? OR COALESCE(ml.category,'') ILIKE ? OR COALESCE(a.code,'') ILIKE ? OR COALESCE(a.registration,'') ILIKE ?
                 OR COALESCE(a.ec_code,'') ILIKE ? OR COALESCE(j.job_no,'') ILIKE ? OR COALESCE(m.requested_by,'') ILIKE ? OR COALESCE(ml.supplier,'') ILIKE ?
                 OR EXISTS (SELECT 1 FROM grn g WHERE g.mrn_line_id = ml.id AND (COALESCE(g.supplier,'') ILIKE ? OR COALESCE(g.invoice_no,'') ILIKE ? OR COALESCE(g.grn_no,'') ILIKE ?)))`);
    for (let i = 0; i < 12; i++) p.push(like);
  }
  const outer = [];
  const step = FLOW_STEPS.includes(query.step) ? query.step : (query.step === 'all' ? null : 'open');
  if (step) outer.push(FLOW_STEP_WHERE[step]);
  if (FLOW_KINDS.includes(query.kind)) { outer.push('x.kind = ?'); p.push(query.kind); }
  const limit = Math.min(Math.max(Number(query.limit) || 300, 1), 5000);
  const rows = await repo.all(
    `SELECT x.* FROM (${FLOW_LINE_SQL} ${inner.length ? 'WHERE ' + inner.join(' AND ') : ''}) x
      ${outer.length ? 'WHERE ' + outer.join(' AND ') : ''}
      ORDER BY x.req_date DESC, x.mrn_id DESC, x.id
      LIMIT ?`,
    ...p,
    limit
  );
  const todayStr = new Date().toISOString().slice(0, 10);
  const unpricedIds = [...new Set(rows.map((r) => r.unpriced_grn_id).filter(Boolean).map(Number))];
  const grnById = new Map();
  if (unpricedIds.length) {
    const grns = await repo.all(
      `SELECT id, grn_no, qty, unit_price, supplier, invoice_no, invoice_date, purchase_source, description
         FROM grn WHERE id IN (${marks(unpricedIds)})`,
      ...unpricedIds
    );
    for (const g of grns) grnById.set(Number(g.id), g);
  }
  for (const r of rows) {
    r.qty = Number(r.qty || 0);
    r.received = Number(r.received || 0);
    r.issued = Number(r.issued || 0);
    r.value = Number(r.value || 0);
    r.unpriced = Number(r.unpriced || 0);
    r.step = flowStepOf(r);
    const reqD = r.req_date ? String(r.req_date).slice(0, 10) : '';
    const recD = r.last_received ? String(r.last_received).slice(0, 10) : '';
    r.delay_days = (r.received > 0 && reqD && recD) ? diffDays(reqD, recD) : null;
    r.waiting_days = (r.received < r.qty - 0.001 && reqD && r.approval_status !== 'rejected' && r.mrn_status !== 'cancelled')
      ? diffDays(reqD, todayStr)
      : null;
    const eff = r.delay_days != null ? r.delay_days : r.waiting_days;
    const band = classifyDelayBand(eff);
    r.delay_band = band.key;
    r.delay_badge = band.badge;
    r.road = flowRoadOf(r, r.step);
    r.on_shelf = r.request_type === 'general' ? 0 : Math.max(0, Math.round((r.received - r.issued) * 100) / 100);
    if (r.unpriced_grn_id) {
      r.price_grn = grnById.get(Number(r.unpriced_grn_id)) || null;
    }
  }
  return rows;
}));

router.get('/flow/monitor', read(async (repo, req) => {
  const own = await scope.filterAsync(req.user, 'm.workshop_id');
  const sums = FLOW_STEPS.filter((s) => !['imported', 'rejected'].includes(s))
    .map((s) => `COALESCE(SUM(CASE WHEN ${FLOW_STEP_WHERE[s]} THEN 1 ELSE 0 END), 0)::int AS ${s}`)
    .join(', ');
  const mOwn = own.sql ? ` AND ${own.sql}` : '';
  const INFLOW = "TRIM(COALESCE(m.requested_by, '')) <> ''";
  const [
    countsRaw, toCertRow, toAppRow, issuesTodayRow, tbIssuesTodayRow, recTodayRow,
    mtnWeekRow, countSessRow, oldUnitsRow, dispRow, discRow,
  ] = await Promise.all([
    repo.get(
      `SELECT ${sums}, COALESCE(SUM(CASE WHEN ${FLOW_STEP_WHERE.unpriced} THEN x.unpriced ELSE 0 END), 0)::int AS unpriced_receipts
         FROM (${FLOW_LINE_SQL} ${own.sql ? 'WHERE ' + own.sql : ''}) x`,
      ...own.params
    ),
    repo.get(`SELECT COUNT(*)::int AS n FROM mrn m WHERE ${INFLOW} AND m.approval_status = 'requested'${mOwn}`, ...own.params),
    repo.get(`SELECT COUNT(*)::int AS n FROM mrn m WHERE ${INFLOW} AND m.approval_status = 'certified'${mOwn}`, ...own.params),
    repo.get('SELECT COUNT(*)::int AS n FROM issues WHERE issue_date = CURRENT_DATE'),
    repo.get('SELECT COUNT(*)::int AS n FROM tyre_battery_issues WHERE issue_date = CURRENT_DATE'),
    repo.get('SELECT COUNT(*)::int AS n FROM grn WHERE delivery_date = CURRENT_DATE'),
    repo.get("SELECT COUNT(*)::int AS n FROM mtn WHERE txn_date >= CURRENT_DATE - INTERVAL '6 days'"),
    repo.get(`SELECT COALESCE(SUM(CASE WHEN status = 'counting' THEN 1 ELSE 0 END), 0)::int AS counting,
                     COALESCE(SUM(CASE WHEN status = 'submitted' THEN 1 ELSE 0 END), 0)::int AS submitted
                FROM count_sessions`),
    repo.get(`SELECT COALESCE(SUM(CASE WHEN i.kind = 'tyre' THEN 1 ELSE 0 END), 0)::int AS tyre,
                     COALESCE(SUM(CASE WHEN i.kind = 'battery' THEN 1 ELSE 0 END), 0)::int AS battery
                FROM tyre_battery_issues i
               WHERE i.source = 'request' AND i.kind IN ('tyre','battery')
                 AND NOT EXISTS (SELECT 1 FROM tb_returns r WHERE r.issue_id = i.id)`),
    repo.get(`SELECT COALESCE(SUM(CASE WHEN status IN ('draft','submitted') THEN 1 ELSE 0 END), 0)::int AS n FROM disposals`),
    repo.get("SELECT COUNT(*)::int AS n FROM delivery_discrepancies WHERE status IN ('open', 'investigating')"),
  ]);
  const counts = countsRaw || {};
  for (const k of Object.keys(counts)) counts[k] = Number(counts[k] || 0);

  return {
    steps: counts,
    to_certify: Number(toCertRow?.n || 0),
    to_approve: Number(toAppRow?.n || 0),
    issued_today: Number(issuesTodayRow?.n || 0) + Number(tbIssuesTodayRow?.n || 0),
    received_today: Number(recTodayRow?.n || 0),
    transfers_week: Number(mtnWeekRow?.n || 0),
    low_stock: 0,
    battery_warranty: 0,
    stock_takes: { counting: Number(countSessRow?.counting || 0), submitted: Number(countSessRow?.submitted || 0) },
    old_units_due: { tyre: Number(oldUnitsRow?.tyre || 0), battery: Number(oldUnitsRow?.battery || 0) },
    disposals: Number(dispRow?.n || 0),
    open_discrepancies: Number(discRow?.n || 0),
    store: null,
  };
}));

// ---- Additional Stores GET Endpoints (PostgreSQL parity with routes/stores.js) ----
router.get('/cockpit', read(async (repo, req, access) => {
  const locId = askedStore(req) || await defaultLocation(repo, req, access);
  const loc = locId ? await location(repo, locId) : null;
  const [openMrns, inbound, outbound, lowItems] = await Promise.all([
    repo.all(`SELECT id, mrn_no, req_date, status, approval_status, requested_by FROM mrn WHERE status NOT IN ('closed','cancelled','received') ORDER BY id DESC LIMIT 50`),
    locId ? repo.all(`SELECT id, mtn_no, txn_date, status, from_location, to_location FROM mtn WHERE to_store_location_id = ? AND status IN ('dispatched','in_transit') ORDER BY id DESC LIMIT 50`, locId) : Promise.resolve([]),
    locId ? repo.all(`SELECT id, mtn_no, txn_date, status, from_location, to_location FROM mtn WHERE from_store_location_id = ? AND status IN ('draft','approved','dispatched','in_transit') ORDER BY id DESC LIMIT 50`, locId) : Promise.resolve([]),
    repo.all(`SELECT id, item_no, name, category, unit, COALESCE(balance,0)::double precision AS balance, COALESCE(min_stock,0)::double precision AS min_stock FROM store_items WHERE COALESCE(min_stock,0) > 0 AND COALESCE(balance,0) <= COALESCE(min_stock,0) ORDER BY balance ASC LIMIT 50`),
  ]);
  const stockouts = lowItems.filter((i) => Number(i.balance) <= 0).length;
  return {
    ok: true,
    store: loc ? { code: loc.code, name: loc.name, physical_store_id: Number(loc.id), store_id: Number(loc.id), store_type: loc.store_type } : { code: 'MAIN', name: 'Central Main Stores', physical_store_id: 1, store_id: 1, store_type: 'MAIN_STORE' },
    kpis: {
      total_items: lowItems.length,
      healthy: 0,
      low: lowItems.length - stockouts,
      critical: stockouts,
      stockouts,
      surplus: 0,
      surplus_items_count: 0,
      total_shortfall: lowItems.reduce((s, i) => s + Math.max(0, Number(i.min_stock) - Number(i.balance)), 0),
      total_surplus_available: 0,
      open_mrns: openMrns.length,
      inbound_pending: inbound.length,
      outbound_pending: outbound.length,
    },
    open_mrns: openMrns,
    inbound_transfers: inbound,
    outbound_transfers: outbound,
    urgent_deficits: lowItems,
    surplus_available: [],
    rebalance_opportunities: [],
  };
}));

router.get('/mrn/counts', read(async (repo) => {
  const r = await repo.get(`
    SELECT COUNT(*)::int AS all,
           COALESCE(SUM(CASE WHEN approval_status = 'requested' AND TRIM(COALESCE(requested_by,'')) <> '' THEN 1 ELSE 0 END), 0)::int AS to_certify,
           COALESCE(SUM(CASE WHEN approval_status = 'certified' THEN 1 ELSE 0 END), 0)::int AS to_approve,
           COALESCE(SUM(CASE WHEN approval_status = 'approved' AND status NOT IN ('received','closed','cancelled') THEN 1 ELSE 0 END), 0)::int AS to_receive,
           COALESCE(SUM(CASE WHEN status = 'partially_received' THEN 1 ELSE 0 END), 0)::int AS partial,
           COALESCE(SUM(CASE WHEN status = 'received' THEN 1 ELSE 0 END), 0)::int AS done,
           COALESCE(SUM(CASE WHEN status = 'closed' THEN 1 ELSE 0 END), 0)::int AS closed,
           COALESCE(SUM(CASE WHEN approval_status = 'rejected' OR status = 'cancelled' THEN 1 ELSE 0 END), 0)::int AS rejected
      FROM mrn
  `) || {};
  const to_certify = Number(r.to_certify || 0);
  const to_approve = Number(r.to_approve || 0);
  const to_receive = Number(r.to_receive || 0);
  return {
    all: Number(r.all || 0),
    all_todo: to_certify + to_approve + to_receive,
    to_certify,
    to_approve,
    to_receive,
    partial: Number(r.partial || 0),
    done: Number(r.done || 0),
    closed: Number(r.closed || 0),
    rejected: Number(r.rejected || 0),
  };
}));

router.get('/grn/counts', read(async (repo) => {
  const r = await repo.get(`
    SELECT COUNT(*)::int AS all,
           COALESCE(SUM(CASE WHEN status = 'pending_approval' THEN 1 ELSE 0 END), 0)::int AS to_approve,
           COALESCE(SUM(CASE WHEN unit_price IS NULL THEN 1 ELSE 0 END), 0)::int AS to_price,
           COALESCE(SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END), 0)::int AS approved,
           COALESCE(SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END), 0)::int AS rejected
      FROM grn
  `) || {};
  const to_approve = Number(r.to_approve || 0);
  const to_price = Number(r.to_price || 0);
  return {
    all: Number(r.all || 0),
    all_todo: to_approve + to_price,
    to_approve,
    to_price,
    approved: Number(r.approved || 0),
    rejected: Number(r.rejected || 0),
  };
}));

router.get('/grn/awaiting-count', read(async (repo) => {
  const rows = await repo.all(`
    SELECT COALESCE(ml.purchase_source, m.purchase_source, 'unspecified') AS source, COUNT(*)::int AS count
      FROM mrn_lines ml JOIN mrn m ON m.id = ml.mrn_id
     WHERE m.approval_status = 'approved' AND COALESCE(ml.is_cancelled, FALSE) IS NOT TRUE
       AND COALESCE(ml.qty_received, 0) < COALESCE(ml.qty, 0) - 0.001
     GROUP BY 1 ORDER BY count DESC
  `);
  const total = rows.reduce((s, r) => s + Number(r.count || 0), 0);
  return { awaiting: total, awaiting_grn: total, total, by_source: rows.map((r) => ({ source: r.source, count: Number(r.count || 0) })) };
}));

router.get('/awaiting-grn', read(async (repo, req) => {
  return repo.all(`
    SELECT ml.id, ml.mrn_id, m.mrn_no, m.req_date, m.requested_by, ml.description, ml.qty,
           COALESCE(ml.qty_received, 0) AS qty_received, ml.unit, ml.category,
           COALESCE(ml.purchase_source, m.purchase_source) AS purchase_source,
           a.code AS asset_code, j.job_no
      FROM mrn_lines ml
      JOIN mrn m ON m.id = ml.mrn_id
      LEFT JOIN core.assets a ON a.id = m.asset_id
      LEFT JOIN job_cards j ON j.id = m.job_id
     WHERE m.approval_status = 'approved' AND COALESCE(ml.is_cancelled, FALSE) IS NOT TRUE
       AND COALESCE(ml.qty_received, 0) < COALESCE(ml.qty, 0) - 0.001
     ORDER BY m.req_date DESC, ml.id DESC
     LIMIT ?
  `, limitOf(req));
}));

router.get('/awaiting-price', read(async (repo, req) => {
  return repo.all(`
    SELECT g.id, g.grn_no, g.mrn_id, g.mrn_line_id, g.description, g.qty, g.unit, g.supplier,
           g.invoice_no, g.delivery_date, g.grn_date, g.purchase_source, m.mrn_no, a.code AS asset_code
      FROM grn g
      LEFT JOIN mrn m ON m.id = g.mrn_id
      LEFT JOIN core.assets a ON a.id = m.asset_id
     WHERE g.unit_price IS NULL
     ORDER BY g.id DESC
     LIMIT ?
  `, limitOf(req));
}));

router.get('/issues/counts', read(async (repo) => {
  const r = await repo.get(`
    SELECT COUNT(*)::int AS all,
           COALESCE(SUM(CASE WHEN COALESCE(voided, FALSE) IS NOT TRUE THEN 1 ELSE 0 END), 0)::int AS issued,
           COALESCE(SUM(CASE WHEN COALESCE(voided, FALSE) IS TRUE THEN 1 ELSE 0 END), 0)::int AS rejected
      FROM issues
  `) || {};
  return {
    all: Number(r.all || 0),
    all_todo: 0,
    to_approve: 0,
    to_issue: 0,
    issued: Number(r.issued || 0),
    rejected: Number(r.rejected || 0),
  };
}));

router.get('/mtn/counts', read(async (repo) => {
  const r = await repo.get(`
    SELECT COUNT(*)::int AS all,
           COALESCE(SUM(CASE WHEN status IN ('draft','pending_approval') THEN 1 ELSE 0 END), 0)::int AS to_approve,
           COALESCE(SUM(CASE WHEN status = 'approved' THEN 1 ELSE 0 END), 0)::int AS to_dispatch,
           COALESCE(SUM(CASE WHEN status IN ('dispatched','in_transit') THEN 1 ELSE 0 END), 0)::int AS in_transit,
           COALESCE(SUM(CASE WHEN status IN ('received','accepted','completed') THEN 1 ELSE 0 END), 0)::int AS accepted,
           COALESCE(SUM(CASE WHEN status IN ('rejected','cancelled') THEN 1 ELSE 0 END), 0)::int AS rejected
      FROM mtn
  `) || {};
  const to_approve = Number(r.to_approve || 0);
  const to_dispatch = Number(r.to_dispatch || 0);
  const in_transit = Number(r.in_transit || 0);
  return {
    all: Number(r.all || 0),
    all_flight: to_approve + to_dispatch + in_transit,
    to_approve,
    to_dispatch,
    in_transit,
    to_accept: in_transit,
    accepted: Number(r.accepted || 0),
    rejected: Number(r.rejected || 0),
  };
}));

async function buildCategoryTree(repo, activeOnly = false) {
  const [rows, itemCnts, lineCnts, issueCnts, mtnCnts] = await Promise.all([
    repo.all(
      `SELECT id, parent_id, name, code, sort_order, active
         FROM core.item_categories
         ${activeOnly ? 'WHERE COALESCE(active, TRUE) = TRUE' : ''}
        ORDER BY sort_order, name`
    ),
    repo.all('SELECT category_id, COUNT(*)::int AS n FROM store_items WHERE category_id IS NOT NULL GROUP BY category_id'),
    repo.all('SELECT category_id, COUNT(*)::int AS n FROM mrn_lines WHERE category_id IS NOT NULL GROUP BY category_id'),
    repo.all('SELECT category_id, COUNT(*)::int AS n FROM issues WHERE category_id IS NOT NULL GROUP BY category_id'),
    repo.all('SELECT category_id, COUNT(*)::int AS n FROM mtn_lines WHERE category_id IS NOT NULL GROUP BY category_id'),
  ]);
  const mapOf = (arr) => new Map(arr.map((r) => [Number(r.category_id), Number(r.n || 0)]));
  const ic = mapOf(itemCnts);
  const lc = mapOf(lineCnts);
  const isc = mapOf(issueCnts);
  const mc = mapOf(mtnCnts);

  const byId = new Map();
  for (const r of rows) {
    const id = Number(r.id);
    const node = {
      ...r,
      id,
      parent_id: r.parent_id ? Number(r.parent_id) : null,
      subs: [],
      children: [],
      counts: {
        items: ic.get(id) || 0,
        mrn_lines: lc.get(id) || 0,
        issues: isc.get(id) || 0,
        transfers: mc.get(id) || 0,
      },
    };
    byId.set(id, node);
  }
  const roots = [];
  for (const node of byId.values()) {
    if (node.parent_id && byId.has(node.parent_id)) {
      const parent = byId.get(node.parent_id);
      parent.subs.push(node);
      parent.children.push(node);
    } else {
      roots.push(node);
    }
  }
  for (const root of roots) {
    for (const sub of root.subs) {
      root.counts.items += sub.counts.items;
      root.counts.mrn_lines += sub.counts.mrn_lines;
      root.counts.issues += sub.counts.issues;
      root.counts.transfers += sub.counts.transfers;
    }
  }
  return roots;
}

router.get('/catalogue', read(async (repo, req) => {
  const clauses = ['s.item_no IS NOT NULL'];
  const args = [];
  const q = String(req.query.q || '').trim();
  if (q) {
    clauses.push("(s.item_no ILIKE ? OR s.name ILIKE ? OR COALESCE(s.part_numbers,'') ILIKE ? OR COALESCE(s.part_number,'') ILIKE ?)");
    args.push(...Array(4).fill(`%${q}%`));
  }
  if (req.query.category) {
    clauses.push("COALESCE(NULLIF(TRIM(s.category),''), '(uncategorised)') = ?");
    args.push(String(req.query.category));
  }
  if (req.query.kind) {
    clauses.push("COALESCE(NULLIF(TRIM(s.catalogue_kind),''), 'part') = ?");
    args.push(String(req.query.kind));
  }
  if (idOf(req.query.category_id)) {
    clauses.push('s.category_id IN (SELECT id FROM core.item_categories WHERE id = ? OR parent_id = ?)');
    args.push(idOf(req.query.category_id), idOf(req.query.category_id));
  }
  return repo.all(`
    SELECT s.id, s.item_no, s.name, s.category, s.category_id, s.catalogue_kind, s.req_count,
           s.part_numbers, s.part_number, s.unit, s.is_general, COALESCE(s.balance, 0)::double precision AS balance,
           sub.name AS sub_category, p.name AS parent_category
      FROM store_items s
      LEFT JOIN core.item_categories sub ON sub.id = s.category_id
      LEFT JOIN core.item_categories p ON p.id = sub.parent_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY s.item_no ASC, s.name ASC
     LIMIT ?
  `, ...args, Math.min(Math.max(Number(req.query.limit) || 2000, 1), 3000));
}));

router.get('/catalogue/facets', read(async (repo) => {
  const [cats, kinds, subCats, totalRow] = await Promise.all([
    repo.all("SELECT COALESCE(NULLIF(TRIM(category),''), '(uncategorised)') AS category, COUNT(*)::int AS count FROM store_items WHERE item_no IS NOT NULL GROUP BY 1 ORDER BY 1"),
    repo.all("SELECT COALESCE(NULLIF(TRIM(catalogue_kind),''), 'part') AS kind, COUNT(*)::int AS count FROM store_items WHERE item_no IS NOT NULL GROUP BY 1 ORDER BY count DESC"),
    repo.all(`
      SELECT p.id AS parent_id, p.name AS parent_name, sub.id AS id, sub.name AS name, COUNT(s.id)::int AS count
        FROM core.item_categories sub
        JOIN core.item_categories p ON p.id = sub.parent_id
        LEFT JOIN store_items s ON s.category_id = sub.id AND s.item_no IS NOT NULL
       WHERE COALESCE(sub.active, TRUE) = TRUE
       GROUP BY p.id, p.name, p.sort_order, sub.id, sub.name, sub.sort_order
       ORDER BY p.sort_order, p.name, sub.sort_order, sub.name
    `),
    repo.get('SELECT COUNT(*)::int AS n FROM store_items WHERE item_no IS NOT NULL'),
  ]);
  return {
    total: Number(totalRow?.n || 0),
    by_kind: kinds.map((k) => ({ kind: k.kind, count: Number(k.count || 0) })),
    categories: cats.map((c) => ({ category: c.category, name: c.category, count: Number(c.count || 0) })),
    by_sub_category: subCats.map((s) => ({ ...s, count: Number(s.count || 0) })),
  };
}));

router.get('/categories', read(async (repo) => {
  const CAT = "COALESCE(NULLIF(TRIM(category),''), '(uncategorised)')";
  const [tree, lines, issues, transfers, catalogue] = await Promise.all([
    buildCategoryTree(repo, false),
    repo.all(`SELECT ${CAT} AS category, COUNT(*)::int AS lines, COUNT(DISTINCT description)::int AS distinct_items,
                     ROUND(COALESCE(SUM(qty), 0)::numeric, 1)::double precision AS qty,
                     ROUND(COALESCE(SUM(qty_received), 0)::numeric, 1)::double precision AS received
                FROM mrn_lines GROUP BY 1 ORDER BY lines DESC`),
    repo.all(`SELECT ${CAT} AS category, COUNT(*)::int AS issues,
                     ROUND(COALESCE(SUM(qty), 0)::numeric, 1)::double precision AS qty
                FROM issues GROUP BY 1 ORDER BY issues DESC`),
    repo.all(`SELECT ${CAT} AS category, COUNT(*)::int AS transfers,
                     ROUND(COALESCE(SUM(qty), 0)::numeric, 1)::double precision AS qty
                FROM mtn_lines GROUP BY 1 ORDER BY transfers DESC`),
    repo.all(`SELECT ${CAT} AS category, COUNT(*)::int AS items FROM store_items GROUP BY 1 ORDER BY items DESC`),
  ]);
  return { tree, lines, issues, transfers, catalogue };
}));

router.get('/categories/tree', read(async (repo, req) => {
  const activeOnly = req.query.active === '1' || req.query.active === 'true';
  return { tree: await buildCategoryTree(repo, activeOnly) };
}));

router.get('/categories/options', read(async (repo) => {
  return repo.all(`
    SELECT sub.id, sub.parent_id, sub.name, p.name AS parent_name,
           COALESCE(p.name || ' › ', '') || sub.name AS label
      FROM core.item_categories sub
      LEFT JOIN core.item_categories p ON p.id = sub.parent_id
     WHERE COALESCE(sub.active, TRUE) = TRUE AND sub.parent_id IS NOT NULL
     ORDER BY p.sort_order, p.name, sub.sort_order, sub.name
  `);
}));

router.get('/counts', read(async (repo, req) => {
  const status = String(req.query.status || '').trim();
  const where = status ? 'WHERE status = ?' : '';
  const args = status ? [status] : [];
  return repo.all(`SELECT * FROM count_sessions ${where} ORDER BY id DESC LIMIT ?`, ...args, limitOf(req));
}));

router.get('/discrepancies', read(async (repo, req) => {
  const status = String(req.query.status || '').trim();
  const where = status ? 'WHERE status = ?' : '';
  const args = status ? [status] : [];
  return repo.all(`SELECT * FROM delivery_discrepancies ${where} ORDER BY id DESC LIMIT ?`, ...args, limitOf(req));
}));

router.get('/disposals', read(async (repo, req) => {
  return repo.all('SELECT * FROM disposals ORDER BY id DESC LIMIT ?', limitOf(req));
}));

router.get('/disposals/scrap', read(async (repo) => {
  const [batteries, tyres] = await Promise.all([
    repo.all("SELECT * FROM batteries WHERE state IN ('scrap','decommissioned','disposed') ORDER BY id DESC LIMIT 200"),
    repo.all("SELECT * FROM tyres WHERE state IN ('scrap','condemned','disposed') ORDER BY id DESC LIMIT 200"),
  ]);
  return { batteries, tyres };
}));

router.get('/general-job', read(async (repo) => {
  const row = await repo.get("SELECT id, job_no, description, status FROM job_cards WHERE job_no LIKE 'GEN%' OR LOWER(COALESCE(description,'')) LIKE '%general%store%' ORDER BY id ASC LIMIT 1");
  return row || { id: 0, job_no: 'GENERAL', description: 'General Store Consumption', status: 'OPEN' };
}));

router.get('/pending', read(async (repo, req) => {
  return repo.all(`
    SELECT ml.id, ml.mrn_id, m.mrn_no, m.req_date, m.requested_by, m.approval_status, m.status AS mrn_status,
           ml.description, ml.qty, COALESCE(ml.qty_received, 0) AS qty_received, ml.unit, ml.category,
           a.code AS asset_code, j.job_no
      FROM mrn_lines ml
      JOIN mrn m ON m.id = ml.mrn_id
      LEFT JOIN core.assets a ON a.id = m.asset_id
      LEFT JOIN job_cards j ON j.id = m.job_id
     WHERE COALESCE(ml.is_cancelled, FALSE) IS NOT TRUE
       AND m.approval_status <> 'rejected' AND m.status NOT IN ('closed','cancelled')
       AND COALESCE(ml.qty_received, 0) < COALESCE(ml.qty, 0) - 0.001
     ORDER BY m.req_date DESC, ml.id DESC
     LIMIT ?
  `, limitOf(req));
}));

router.get('/pending/summary', read(async (repo) => {
  return repo.all(`
    SELECT COALESCE(NULLIF(TRIM(ml.category),''), 'General') AS category,
           COUNT(*)::int AS lines,
           COALESCE(SUM(GREATEST(0, COALESCE(ml.qty,0) - COALESCE(ml.qty_received,0))), 0)::double precision AS qty_pending
      FROM mrn_lines ml
      JOIN mrn m ON m.id = ml.mrn_id
     WHERE COALESCE(ml.is_cancelled, FALSE) IS NOT TRUE
       AND m.approval_status <> 'rejected' AND m.status NOT IN ('closed','cancelled')
       AND COALESCE(ml.qty_received, 0) < COALESCE(ml.qty, 0) - 0.001
     GROUP BY 1 ORDER BY lines DESC
  `);
}));

router.get('/places', read(async (repo) => {
  const [stores, workshops, projects] = await Promise.all([
    repo.all('SELECT id, code, name FROM core.store_locations WHERE COALESCE(active, TRUE) = TRUE ORDER BY name'),
    repo.all('SELECT id, code, name FROM core.workshops WHERE COALESCE(active, TRUE) = TRUE ORDER BY name'),
    repo.all('SELECT id, code, name FROM core.projects WHERE COALESCE(active, TRUE) = TRUE ORDER BY name'),
  ]);
  return [
    ...stores.map((s) => ({ key: `sl:${s.id}`, kind: 'store', label: s.name })),
    ...workshops.map((w) => ({ key: `w:${w.id}`, kind: 'workshop', label: w.name })),
    ...projects.map((p) => ({ key: `p:${p.id}`, kind: 'project', label: p.name })),
  ];
}));

router.get('/pricing-queue/summary', read(async (repo) => {
  const [grnRow, jpRows, itemRow] = await Promise.all([
    repo.get('SELECT COUNT(*)::int AS n FROM grn WHERE unit_price IS NULL'),
    repo.all("SELECT COALESCE(source_type, 'other') AS src, COUNT(*)::int AS n FROM job_parts WHERE unit_price IS NULL OR unit_price <= 0 GROUP BY 1"),
    repo.get('SELECT COUNT(*)::int AS n FROM store_items WHERE unit_cost IS NULL OR unit_cost <= 0'),
  ]);
  const bySrc = { grn: 0, issue: 0, other: 0 };
  let totalJp = 0;
  for (const r of jpRows) {
    const n = Number(r.n || 0);
    totalJp += n;
    if (r.src === 'grn') bySrc.grn += n;
    else if (r.src === 'issue') bySrc.issue += n;
    else bySrc.other += n;
  }
  return {
    unpriced_grns: Number(grnRow?.n || 0),
    unpriced_grns_with_hint: 0,
    unpriced_job_parts: totalJp,
    unpriced_job_parts_with_hint: 0,
    unpriced_store_items: Number(itemRow?.n || 0),
    job_parts_by_source: bySrc,
  };
}));

router.get('/reorder', read(async (repo) => {
  return repo.all(`
    SELECT id, item_no, name, category, unit,
           COALESCE(balance, 0)::double precision AS balance,
           COALESCE(min_stock, 0)::double precision AS min_stock,
           COALESCE(unit_cost, 0)::double precision AS unit_cost
      FROM store_items
     WHERE COALESCE(min_stock, 0) > 0 AND COALESCE(balance, 0) <= COALESCE(min_stock, 0)
     ORDER BY balance ASC, name ASC
     LIMIT 300
  `);
}));

router.get('/stock/summary', read(async (repo) => {
  const rows = await repo.all(`
    SELECT section,
           COUNT(DISTINCT item_key)::int AS items,
           COALESCE(SUM(CASE WHEN counts = 1 THEN CASE WHEN kind IN ('in','opening','adjust') THEN qty ELSE -qty END ELSE 0 END), 0)::double precision AS total_qty,
           ROUND(COALESCE(SUM(CASE WHEN counts = 1 THEN (CASE WHEN kind IN ('in','opening','adjust') THEN qty ELSE -qty END) * COALESCE(unit_price, 0) ELSE 0 END), 0)::numeric, 2) AS value
      FROM stock_moves
     GROUP BY section
  `);
  const bySec = new Map(rows.map((r) => [r.section, r]));
  return ['general', 'oil', 'filter', 'tyre', 'battery'].map((s) => {
    const r = bySec.get(s) || {};
    return { section: s, items: Number(r.items || 0), total_qty: Number(r.total_qty || 0), value: Number(r.value || 0), mode: 'ledger', cutover: null };
  });
}));

router.get('/stock/overview', read(async (repo, req) => {
  const [stores, workshops, countRow, kindsRow] = await Promise.all([
    repo.all('SELECT id, code, name, store_type, workshop_id FROM core.store_locations WHERE COALESCE(active, TRUE) = TRUE ORDER BY id'),
    repo.all('SELECT id, code, name, is_default FROM core.workshops WHERE COALESCE(active, TRUE) = TRUE ORDER BY id'),
    repo.get(`SELECT COALESCE(SUM(CASE WHEN status = 'counting' THEN 1 ELSE 0 END), 0)::int AS counting,
                     COALESCE(SUM(CASE WHEN status = 'submitted' THEN 1 ELSE 0 END), 0)::int AS submitted FROM count_sessions`),
    repo.all('SELECT section, COUNT(*)::int AS count FROM core.stock_items WHERE active IS TRUE GROUP BY section'),
  ]);
  const home = workshops.find((w) => w.is_default) || workshops[0] || { id: 1, code: 'CW', name: 'Central Workshop' };
  const kindMap = new Map(kindsRow.map((r) => [r.section, Number(r.count || 0)]));
  return {
    can: {
      approve: isAdmin(req.user) || hasCap(req.user, 'stores.counts.approve'),
      count: isAdmin(req.user) || hasCap(req.user, 'stores.counts.edit'),
      levels: isAdmin(req.user) || hasCap(req.user, 'stores.items.edit'),
    },
    counts: { counting: Number(countRow?.counting || 0), submitted: Number(countRow?.submitted || 0) },
    home: { id: Number(home.id), code: home.code, name: home.name },
    kinds: ['general', 'oil', 'filter', 'tyre', 'battery'].map((k) => ({ kind: k, section: k, count: kindMap.get(k) || 0, items: kindMap.get(k) || 0, value: 0, low: 0, full_count: null })),
    multi: stores.length > 1,
    store: null,
    stores,
  };
}));

const STOCK_SECTIONS = ['general', 'oil', 'filter', 'tyre', 'battery'];

router.get('/stock/:section/moves', read(async (repo, req) => {
  const section = String(req.params.section || '').toLowerCase();
  if (!STOCK_SECTIONS.includes(section)) fail(400, 'Unknown section');
  const conds = ['sm.section = ?'];
  const args = [section];
  if (req.query.item_key) { conds.push('sm.item_key = ?'); args.push(String(req.query.item_key)); }
  if (req.query.kind) { conds.push('sm.kind = ?'); args.push(String(req.query.kind)); }
  if (req.query.q && String(req.query.q).trim()) {
    const like = `%${String(req.query.q).trim()}%`;
    conds.push('(sm.item_name ILIKE ? OR sm.item_key ILIKE ? OR COALESCE(sm.ref,\'\') ILIKE ? OR COALESCE(sm.note,\'\') ILIKE ?)');
    args.push(like, like, like, like);
  }
  const lim = Math.min(Math.max(Number(req.query.limit) || 500, 1), 1000);
  return repo.all(`
    SELECT sm.*, a.code AS asset_code, a.registration AS asset_reg, j.job_no
      FROM stock_moves sm
      LEFT JOIN core.assets a ON a.id = sm.asset_id
      LEFT JOIN job_cards j ON j.id = sm.job_id
     WHERE ${conds.join(' AND ')}
     ORDER BY sm.txn_date DESC, sm.id DESC
     LIMIT ?
  `, ...args, lim);
}));

router.get('/stock/:section', read(async (repo, req) => {
  const section = String(req.params.section || '').toLowerCase();
  if (!STOCK_SECTIONS.includes(section)) fail(400, 'Unknown section');
  const q = String(req.query.q || '').trim();
  const lim = Math.min(Math.max(Number(req.query.limit) || 500, 1), 2000);
  const conds = ['section = ?'];
  const args = [section];
  if (q) {
    const like = `%${q}%`;
    conds.push('(item_name ILIKE ? OR item_key ILIKE ?)');
    args.push(like, like);
  }
  const [items, stores, workshops, opening] = await Promise.all([
    repo.all(`
      SELECT item_key,
             MAX(item_name) AS name,
             MAX(item_name) AS item_name,
             ROUND(COALESCE(SUM(CASE WHEN counts = 1 THEN CASE WHEN kind IN ('in','opening','adjust') THEN qty ELSE -qty END ELSE 0 END), 0)::numeric, 2) AS balance,
             ROUND(COALESCE(SUM(CASE WHEN counts = 1 AND kind IN ('in','opening') THEN qty ELSE 0 END), 0)::numeric, 2) AS total_in,
             ROUND(COALESCE(SUM(CASE WHEN counts = 1 AND kind = 'out' THEN qty ELSE 0 END), 0)::numeric, 2) AS total_out,
             ROUND(COALESCE(AVG(NULLIF(unit_price, 0)), 0)::numeric, 2) AS unit_price,
             MAX(CAST(txn_date AS TEXT)) AS last_date,
             COUNT(*)::int AS moves
        FROM stock_moves
       WHERE ${conds.join(' AND ')}
       GROUP BY item_key
       ORDER BY MAX(item_name) ASC
       LIMIT ?
    `, ...args, lim),
    repo.all('SELECT id, code, name, store_type, workshop_id FROM core.store_locations WHERE COALESCE(active, TRUE) = TRUE ORDER BY id'),
    repo.all('SELECT id, code, name, is_default FROM core.workshops WHERE COALESCE(active, TRUE) = TRUE ORDER BY id'),
    repo.get('SELECT mode, cutover FROM stock_opening WHERE section = ?', section),
  ]);
  const mapped = items.map((r) => {
    const bal = Number(r.balance || 0);
    const up = Number(r.unit_price || 0);
    return {
      ...r,
      balance: bal,
      total_in: Number(r.total_in || 0),
      total_out: Number(r.total_out || 0),
      unit_price: up,
      value: Math.round(bal * up * 100) / 100,
      moves: Number(r.moves || 0),
      reorder_level: 0,
      low: false,
    };
  });
  const totalValue = Math.round(mapped.reduce((s, r) => s + r.value, 0) * 100) / 100;
  const home = workshops.find((w) => w.is_default) || workshops[0] || { id: 1, code: 'CW', name: 'Central Workshop' };
  return {
    summary: {
      section,
      items: mapped.length,
      total_qty: Math.round(mapped.reduce((s, r) => s + r.balance, 0) * 100) / 100,
      value: totalValue,
      mode: (opening && opening.mode) || 'ledger',
      cutover: (opening && opening.cutover) || null,
    },
    items: mapped,
    can: {
      approve: isAdmin(req.user) || hasCap(req.user, 'stores.counts.approve'),
      count: isAdmin(req.user) || hasCap(req.user, 'stores.counts.edit'),
      levels: isAdmin(req.user) || hasCap(req.user, 'stores.items.edit'),
    },
    home: { id: Number(home.id), code: home.code, name: home.name },
    multi: stores.length > 1,
    store: null,
    stores,
  };
}));

router.get('/stock-master/prefixes', read(async () => {
  const { CATEGORY_PREFIXES } = require('../lib/part_number_ledger');
  return CATEGORY_PREFIXES.map((p) => ({
    ...p,
    next_preview: `${p.prefix}-0001`,
  }));
}));

router.get('/stock-master', read(async (repo, req) => {
  const { CATEGORY_PREFIXES } = require('../lib/part_number_ledger');
  const q = String(req.query.q || '').trim();
  const where = q ? "WHERE (name ILIKE ? OR COALESCE(part_number,'') ILIKE ? OR COALESCE(code,'') ILIKE ?)" : '';
  const args = q ? Array(3).fill(`%${q}%`) : [];
  const [items, countsRow, stores] = await Promise.all([
    repo.all(`SELECT * FROM core.stock_items ${where} ORDER BY id DESC LIMIT ?`, ...args, limitOf(req)),
    repo.get(`
      SELECT COUNT(*)::int AS total,
             COALESCE(SUM(CASE WHEN part_number IS NOT NULL AND TRIM(part_number) <> '' THEN 1 ELSE 0 END), 0)::int AS assigned,
             COALESCE(SUM(CASE WHEN part_number IS NULL OR TRIM(part_number) = '' THEN 1 ELSE 0 END), 0)::int AS unassigned,
             COALESCE(SUM(CASE WHEN COALESCE(on_hand_qty, 0) > 0 THEN 1 ELSE 0 END), 0)::int AS baselined
        FROM core.stock_items WHERE active IS TRUE
    `),
    repo.all('SELECT id, code, name, store_type FROM core.store_locations WHERE COALESCE(active, TRUE) = TRUE ORDER BY id'),
  ]);
  return {
    items,
    counts: {
      total: Number(countsRow?.total || 0),
      assigned: Number(countsRow?.assigned || 0),
      unassigned: Number(countsRow?.unassigned || 0),
      baselined: Number(countsRow?.baselined || 0),
    },
    prefixes: CATEGORY_PREFIXES.map((p) => ({ ...p, next_preview: `${p.prefix}-0001` })),
    store_id: askedStore(req) || null,
    stores,
  };
}));

router.get('/unpriced-job-parts', read(async (repo, req) => {
  return repo.all(`
    SELECT jp.*, j.job_no, a.code AS asset_code
      FROM job_parts jp
      JOIN job_cards j ON j.id = jp.job_id
      LEFT JOIN core.assets a ON a.id = j.asset_id
     WHERE jp.unit_price IS NULL OR jp.unit_price <= 0
     ORDER BY jp.id DESC
     LIMIT ?
  `, limitOf(req));
}));

const MRN_SORTS = {
  date_desc: 'm.req_date DESC NULLS LAST, m.id DESC',
  date_asc: 'm.req_date ASC NULLS LAST, m.id ASC',
  mrn_desc: 'm.mrn_no DESC, m.id DESC',
  mrn_asc: 'm.mrn_no ASC, m.id ASC',
};

router.get('/mrn', read(async (repo, req, access) => {
  const filter = storeFilter(access, askedStore(req), 'm.target_store_location_id');
  const clauses = [];
  const params = [];
  if (filter.sql !== 'TRUE') { clauses.push(filter.sql); params.push(...filter.args); }
  const own = await scope.filterAsync(req.user, 'm.workshop_id');
  if (own.sql) { clauses.push(own.sql); params.push(...own.params); }
  if (req.query.asset_id) { clauses.push('m.asset_id = ?'); params.push(toInt(req.query.asset_id)); }
  if (req.query.status) { clauses.push('m.status = ?'); params.push(String(req.query.status)); }
  if (req.query.workshop_id) { clauses.push('m.workshop_id = ?'); params.push(toInt(req.query.workshop_id)); }
  if (req.query.approval) {
    if (req.query.approval === 'pending') clauses.push("m.approval_status = 'requested' AND m.requested_by IS NOT NULL AND TRIM(m.requested_by) <> ''");
    else { clauses.push('m.approval_status = ?'); params.push(String(req.query.approval)); }
  }
  const st = String(req.query.step || '');
  if (st === 'to_certify') {
    clauses.push("m.approval_status = 'requested' AND m.requested_by IS NOT NULL AND TRIM(m.requested_by) <> ''");
  } else if (st === 'to_approve') {
    clauses.push("m.approval_status = 'certified'");
  } else if (st === 'to_receive') {
    clauses.push("(m.approval_status = 'approved' OR (m.approval_status = 'requested' AND (m.requested_by IS NULL OR TRIM(m.requested_by) = ''))) AND COALESCE(ls.qty_received, 0) = 0");
  } else if (st === 'partial') {
    clauses.push("(m.approval_status = 'approved' OR (m.approval_status = 'requested' AND (m.requested_by IS NULL OR TRIM(m.requested_by) = ''))) AND COALESCE(ls.qty_received, 0) > 0 AND COALESCE(ls.qty_received, 0) < COALESCE(ls.qty_requested, 0)");
  } else if (st === 'done') {
    clauses.push("COALESCE(m.status, '') <> 'closed' AND COALESCE(ls.qty_received, 0) >= COALESCE(ls.qty_requested, 0) AND COALESCE(ls.line_count, 0) > 0 AND COALESCE(m.approval_status, '') <> 'rejected'");
  } else if (st === 'closed') {
    clauses.push("m.status = 'closed'");
  } else if (st === 'rejected') {
    clauses.push("m.approval_status = 'rejected'");
  } else if (st === 'all_todo' || st === 'open') {
    clauses.push("COALESCE(m.status, '') <> 'closed' AND COALESCE(m.approval_status, '') <> 'rejected' AND (COALESCE(ls.qty_received, 0) < COALESCE(ls.qty_requested, 0) OR m.approval_status IN ('requested', 'certified'))");
  }
  const q = String(req.query.q || '').trim();
  if (q) {
    const like = `%${q}%`;
    clauses.push('(m.mrn_no ILIKE ? OR COALESCE(a.code,\'\') ILIKE ? OR COALESCE(m.purpose,\'\') ILIKE ? OR EXISTS (SELECT 1 FROM mrn_lines ml WHERE ml.mrn_id = m.id AND ml.description ILIKE ?))');
    params.push(like, like, like, like);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const order = MRN_SORTS[req.query.sort] || 'm.id DESC';
  return repo.all(`
    SELECT m.*,
           a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
           j.job_no,
           w.code AS workshop_code,
           COALESCE(ls.line_count, 0)::int AS line_count,
           COALESCE(ls.qty_requested, 0)::double precision AS qty_requested,
           COALESCE(ls.qty_received, 0)::double precision AS qty_received,
           gd.first_received,
           gd.last_received
      FROM mrn m
      LEFT JOIN (
        SELECT mrn_id,
               COUNT(*)::int AS line_count,
               COALESCE(SUM(qty), 0)::double precision AS qty_requested,
               COALESCE(SUM(qty_received), 0)::double precision AS qty_received
          FROM mrn_lines
         GROUP BY mrn_id
      ) ls ON ls.mrn_id = m.id
      LEFT JOIN (
        SELECT mrn_id,
               MIN(COALESCE(delivery_date, grn_date)) AS first_received,
               MAX(COALESCE(delivery_date, grn_date)) AS last_received
          FROM grn
         WHERE mrn_id IS NOT NULL AND COALESCE(qty, 0) > 0
         GROUP BY mrn_id
      ) gd ON gd.mrn_id = m.id
      LEFT JOIN core.assets a ON a.id = m.asset_id
      LEFT JOIN job_cards j ON j.id = m.job_id
      LEFT JOIN core.workshops w ON w.id = m.workshop_id
      ${where}
     ORDER BY ${order}
     LIMIT ?
  `, ...params, limitOf(req));
}));

router.get('/mrn/pending-count', read(async (repo, req) => {
  const own = await scope.filterAsync(req.user, 'workshop_id');
  const and = own.sql ? ` AND ${own.sql}` : '';
  const r = await repo.get(`
    SELECT COALESCE(SUM(CASE WHEN approval_status = 'requested' AND requested_by IS NOT NULL AND TRIM(requested_by) <> '' THEN 1 ELSE 0 END), 0)::int AS pending,
           COALESCE(SUM(CASE WHEN approval_status = 'certified' THEN 1 ELSE 0 END), 0)::int AS certified
      FROM mrn WHERE TRUE${and}
  `, ...own.params) || {};
  const pending = Number(r.pending || 0);
  const certified = Number(r.certified || 0);
  return { pending, certified, total_open: pending + certified };
}));

// Unmapped MRN Queue — registered BEFORE '/mrn/:id' so the literal path isn't captured by :id.
router.get('/mrn/unmapped-queue', read(async (repo, req) => {
  const includeLegacy = req.query.include_legacy !== '0';
  const lim = Math.min(Math.max(Number(req.query.limit) || 200, 1), 500);
  const statusFilter = includeLegacy
    ? `(ml.mapping_status = 'PENDING_MAPPING'
        OR (ml.mapping_status = 'LEGACY_UNMAPPED'
            AND COALESCE(m.requested_by,'') <> ''
            AND (COALESCE(ml.qty_received,0) > COALESCE(ml.qty_issued,0) OR m.approval_status = 'approved')
            AND COALESCE(m.status,'') NOT IN ('closed','cancelled','void')))`
    : `ml.mapping_status = 'PENDING_MAPPING'`;

  const [rows, counts] = await Promise.all([
    repo.all(`
      SELECT ml.id AS mrn_line_id,
             ml.mrn_id,
             m.mrn_no,
             m.req_date,
             m.requested_by,
             m.approval_status,
             m.status AS mrn_status,
             m.job_id,
             j.job_no,
             m.asset_id,
             a.code AS asset_code,
             ml.description,
             ml.qty,
             ml.qty_approved,
             ml.qty_received,
             ml.qty_issued,
             ml.unit,
             ml.category,
             ml.category_id,
             ml.supply_route,
             ml.mapping_status,
             ml.stock_item_id,
             ml.part_number
        FROM mrn_lines ml
        JOIN mrn m ON m.id = ml.mrn_id
        LEFT JOIN job_cards j ON j.id = m.job_id
        LEFT JOIN core.assets a ON a.id = m.asset_id
       WHERE COALESCE(ml.is_cancelled, FALSE) IS NOT TRUE
         AND COALESCE(m.status, '') NOT IN ('closed','cancelled','void')
         AND ${statusFilter}
       ORDER BY
         CASE WHEN ml.mapping_status = 'PENDING_MAPPING' THEN 0 ELSE 1 END,
         CASE WHEN COALESCE(ml.qty_received,0) > COALESCE(ml.qty_issued,0) THEN 0 ELSE 1 END,
         m.req_date DESC,
         ml.id DESC
       LIMIT ?
    `, lim),
    repo.get(`
      SELECT COALESCE(SUM(CASE WHEN ml.mapping_status = 'PENDING_MAPPING' THEN 1 ELSE 0 END), 0)::int AS pending_mapping,
             COALESCE(SUM(CASE WHEN ml.mapping_status = 'LEGACY_UNMAPPED'
                           AND COALESCE(m.requested_by,'') <> ''
                           AND COALESCE(ml.qty_received,0) > COALESCE(ml.qty_issued,0) THEN 1 ELSE 0 END), 0)::int AS legacy_awaiting_issue
        FROM mrn_lines ml
        JOIN mrn m ON m.id = ml.mrn_id
       WHERE COALESCE(ml.is_cancelled, FALSE) IS NOT TRUE
         AND COALESCE(m.status, '') NOT IN ('closed','cancelled','void')
    `),
  ]);

  const lineIds = rows.map((r) => Number(r.mrn_line_id)).filter(Boolean);
  if (lineIds.length) {
    const [photoRows, grnRows] = await Promise.all([
      repo.all(
        `SELECT entity_id, COUNT(*)::int AS n FROM line_evidence_photos WHERE entity_type = 'mrn_line' AND entity_id IN (${marks(lineIds)}) GROUP BY entity_id`,
        ...lineIds
      ),
      repo.all(
        `SELECT DISTINCT ON (mrn_line_id) mrn_line_id, id AS latest_grn_id, unit_price AS latest_unit_price
           FROM grn WHERE mrn_line_id IN (${marks(lineIds)})
          ORDER BY mrn_line_id, id DESC`,
        ...lineIds
      ),
    ]);
    const photoMap = new Map(photoRows.map((p) => [Number(p.entity_id), Number(p.n || 0)]));
    const grnMap = new Map(grnRows.map((g) => [Number(g.mrn_line_id), g]));
    for (const r of rows) {
      const id = Number(r.mrn_line_id);
      const lg = grnMap.get(id);
      r.photo_count = photoMap.get(id) || 0;
      r.latest_grn_id = lg ? lg.latest_grn_id : null;
      r.latest_unit_price = lg ? lg.latest_unit_price : null;
    }
  }

  const pendingMapping = Number(counts?.pending_mapping || 0);
  const legacyAwaiting = Number(counts?.legacy_awaiting_issue || 0);
  return {
    items: rows,
    counts: {
      pending_mapping: pendingMapping,
      legacy_awaiting_issue: legacyAwaiting,
      total_actionable: pendingMapping + legacyAwaiting,
    },
  };
}));

router.get('/mrn/:id/pipeline', read(async (repo, req, access) => {
  const mrn = await document(repo, 'mrn', req.params.id, access);
  const lines = await repo.all('SELECT * FROM mrn_lines WHERE mrn_id = ? ORDER BY id', mrn.id);
  return { mrn, pipeline: lines };
}));

router.get('/mrn/:id/availability', read(async (repo, req, access) => {
  const mrn = await document(repo, 'mrn', req.params.id, access);
  const lines = await repo.all(`
    SELECT ml.id AS mrn_line_id, ml.description, ml.qty, ml.stock_item_id,
           COALESCE(sk.on_hand_qty, 0)::double precision AS on_hand,
           COALESCE(sk.reserved_qty, 0)::double precision AS reserved,
           GREATEST(0, COALESCE(sk.on_hand_qty, 0) - COALESCE(sk.reserved_qty, 0))::double precision AS available
      FROM mrn_lines ml
      LEFT JOIN core.stock_items sk ON sk.id = ml.stock_item_id
     WHERE ml.mrn_id = ? ORDER BY ml.id
  `, mrn.id);
  return { mrn_id: mrn.id, lines };
}));

router.get('/mrn/:id/closure-check', read(async (repo, req, access) => {
  const mrn = await document(repo, 'mrn', req.params.id, access);
  const lines = await repo.all('SELECT id, description, qty, qty_received, is_cancelled FROM mrn_lines WHERE mrn_id = ?', mrn.id);
  const pending = lines.filter((l) => !l.is_cancelled && Number(l.qty_received || 0) < Number(l.qty || 0) - 0.001);
  return { can_close: pending.length === 0, pending_lines: pending.length, blockers: pending };
}));

router.get('/mrn/:id', read(async (repo, req, access) => {
  const base = await document(repo, 'mrn', req.params.id, access);
  const id = base.id;
  const [mrn, lines, grns, mtns, approvals, parentMrn, childMrns] = await Promise.all([
    repo.get(`
      SELECT m.*, a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
             j.job_no, j.status AS job_status, w.name AS workshop_name,
             sl.name AS target_store_name, sl.code AS target_store_code
        FROM mrn m
        LEFT JOIN core.assets a ON a.id = m.asset_id
        LEFT JOIN job_cards j ON j.id = m.job_id
        LEFT JOIN core.workshops w ON w.id = m.workshop_id
        LEFT JOIN core.store_locations sl ON sl.id = m.target_store_location_id
       WHERE m.id = ?
    `, id),
    repo.all(`
      SELECT ml.*,
             sl.name AS target_store_name, sl.code AS target_store_code,
             src_loc.name AS source_store_name, src_loc.code AS source_store_code,
             sk.part_number AS live_part_number,
             sk.oem_part_numbers AS stock_oem_part_numbers,
             sk.name AS stock_item_name,
             sk.section AS stock_section,
             ROUND(COALESCE(sk.on_hand_qty, 0)::numeric, 2)::double precision AS stock_on_hand,
             ROUND(COALESCE(sk.reserved_qty, 0)::numeric, 2)::double precision AS stock_reserved,
             ROUND(GREATEST(0, COALESCE(sk.on_hand_qty, 0) - COALESCE(sk.reserved_qty, 0))::numeric, 2)::double precision AS stock_available,
             (SELECT MIN(COALESCE(g.delivery_date, g.grn_date)) FROM grn g WHERE g.mrn_line_id = ml.id AND COALESCE(g.qty, 0) > 0) AS first_received,
             (SELECT MAX(COALESCE(g.delivery_date, g.grn_date)) FROM grn g WHERE g.mrn_line_id = ml.id AND COALESCE(g.qty, 0) > 0) AS last_received,
             (SELECT mtn_no FROM mtn WHERE mtn.id = ml.auto_mtn_id) AS auto_mtn_no,
             (SELECT mrn_no FROM mrn WHERE mrn.id = ml.child_mrn_id) AS child_mrn_no
        FROM mrn_lines ml
        LEFT JOIN core.stock_items sk ON sk.id = ml.stock_item_id
        LEFT JOIN core.store_locations sl ON sl.id = ml.target_store_location_id
        LEFT JOIN core.store_locations src_loc ON src_loc.id = ml.source_store_location_id
       WHERE ml.mrn_id = ?
       ORDER BY ml.id
    `, id),
    repo.all('SELECT * FROM grn WHERE mrn_id = ? ORDER BY id', id),
    repo.all('SELECT id, mtn_no, from_store_location_id, to_store_location_id, from_location, to_location, status, txn_date, chain_no FROM mtn WHERE mrn_id = ? ORDER BY id', id),
    repo.all('SELECT a.*, u.username FROM mrn_approvals a LEFT JOIN core.users u ON u.id = a.approver_id WHERE a.mrn_id = ? ORDER BY a.id', id),
    base.parent_mrn_id ? repo.get('SELECT id, mrn_no, purpose, status, approval_status FROM mrn WHERE id = ?', base.parent_mrn_id) : Promise.resolve(null),
    repo.all('SELECT id, mrn_no, purpose, status, approval_status, replenishment_type FROM mrn WHERE parent_mrn_id = ? ORDER BY id', id),
  ]);

  const lineIds = lines.map((l) => Number(l.id)).filter(Boolean);
  const grnIds = grns.map((g) => Number(g.id)).filter(Boolean);
  const [linePhotos, grnPhotos] = await Promise.all([
    lineIds.length
      ? repo.all(`SELECT * FROM line_evidence_photos WHERE entity_type = 'mrn_line' AND entity_id IN (${marks(lineIds)}) ORDER BY id`, ...lineIds)
      : Promise.resolve([]),
    grnIds.length
      ? repo.all(`SELECT * FROM line_evidence_photos WHERE entity_type = 'grn' AND entity_id IN (${marks(grnIds)}) ORDER BY id`, ...grnIds)
      : Promise.resolve([]),
  ]);
  const lpMap = new Map();
  for (const p of linePhotos) { const k = Number(p.entity_id); if (!lpMap.has(k)) lpMap.set(k, []); lpMap.get(k).push(p); }
  const gpMap = new Map();
  for (const p of grnPhotos) { const k = Number(p.entity_id); if (!gpMap.has(k)) gpMap.set(k, []); gpMap.get(k).push(p); }
  for (const l of lines) l.photos = lpMap.get(Number(l.id)) || [];
  for (const g of grns) g.photos = gpMap.get(Number(g.id)) || [];

  return {
    mrn: mrn || base,
    worth: null,
    lines,
    mtns,
    grns,
    parent_mrn: parentMrn || null,
    child_mrns: childMrns || [],
    approvals,
  };
}));

const purchaseSources = ['head_office', 'local_purchase'];
const supplyRoutes = ['main_store', ...purchaseSources, 'direct_delivery'];

router.post('/mrn', requireCap('stores.mrn.create'), write('mrn_create', async (repo, req, access) => {
  const b = req.body;
  const requestType = b.request_type === 'general' ? 'general' : 'vehicle';
  const job = requestType === 'vehicle' && idOf(b.job_id) ? await jobFor(repo, req, idOf(b.job_id), 'mrn') : null;
  const asset = requestType === 'vehicle' ? await assetId(repo, b) || job?.asset_id : null;
  if (requestType === 'vehicle' && !asset) fail(400, 'Pick the vehicle / machine this request is for');
  if (job?.asset_id && job.asset_id !== asset) fail(409, 'That job card belongs to a different vehicle');
  const loc = await storeFor(repo, req, access, idOf(b.target_store_location_id) || job?.issue_store_location_id || askedStore(req), 'request');
  const ws = await workshopId(repo, req.user);
  const actor = await signer(repo, req.user);
  const source = clean(b.purchase_source);
  if (source && !purchaseSources.includes(source)) fail(400, 'Invalid purchase_source');
  const date = b.req_date || day();
  const no = clean(b.mrn_no) || await nextNo(repo, 'mrn', 'mrn_no', 'MRN-');
  const chain = clean(b.chain_no) || await nextNo(repo, 'mrn', 'chain_no', `CHN-${date.slice(0, 4)}-`);
  const id = await repo.insert(`INSERT INTO mrn (mrn_no, req_date, required_date, request_type, asset_id, job_id, project_id,
    purpose, requested_by, requested_sig, raised_by_user, workshop_id, target_store_location_id, purchase_source, chain_no, site_authority_status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, no, date, b.required_date || null, requestType, asset || null, job?.id || null,
  idOf(b.project_id), clean(b.purpose), clean(b.requested_by) || actor.name, actor.signature, req.user.id, ws, loc.id, source, chain,
  loc.store_type === 'SITE_STORE' || repo.schema !== 'cw' ? 'pending' : 'approved');
  const sources = new Set();
  for (const line of Array.isArray(b.lines) ? b.lines : []) {
    const target = await storeFor(repo, req, access, idOf(line.target_store_location_id) || loc.id, 'request');
    const item = await itemById(repo, line.store_item_id);
    const cat = await category(repo, line, item);
    const description = clean(line.description) || item?.name;
    if (!description) fail(400, 'A request line needs a description');
    const route = supplyRoutes.includes(line.supply_route) ? line.supply_route : purchaseSources.includes(line.purchase_source) ? line.purchase_source : 'main_store';
    const lineSource = purchaseSources.includes(route) ? route : source;
    if (lineSource) sources.add(lineSource);
    await repo.run(`INSERT INTO mrn_lines (mrn_id, store_item_id, description, qty, unit, category, category_id,
      purchase_source, supply_route, target_store_location_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, item?.id || null,
    description, positiveQty(line.qty), clean(line.unit) || item?.unit || 'nos', cat.category, cat.category_id, lineSource, route, target.id);
  }
  if (sources.size === 1) await repo.run('UPDATE mrn SET purchase_source = ? WHERE id = ?', [...sources][0], id);
  await repo.audit(req.user, 'mrn', id, 'create', { mrn_no: no, chain_no: chain });
  return { ...created({ mrn: await document(repo, 'mrn', id, access), lines: await mrnLines(repo, id), chain_no: chain, unresolved: null }),
    event: 'request_updated', eventData: { mrn_id: id, action: 'create', approval_status: 'requested' } };
}));

for (const stage of ['certify', 'approve', 'reject']) {
  const capability = `stores.mrn.${stage}`;
  router.post(`/mrn/:id/${stage}`, requireCap(capability), write(`mrn_${stage}`, async (repo, req, access) => {
    const mrn = await document(repo, 'mrn', req.params.id, access);
    const actor = await signer(repo, req.user, capability, req.body.stand_in_for);
    noSelf(req.user, mrn.raised_by_user, actor, stage);
    const seal = await mrnSeal(repo, mrn.id);
    if (stage === 'certify' && mrn.approval_status === 'approved') fail(409, 'Already approved — cannot re-certify');
    if (stage === 'approve') {
      if (mrn.approval_status !== 'certified') fail(409, 'MRN must be certified before approval');
      const certifier = await repo.get(`SELECT approver_id FROM mrn_approvals WHERE mrn_id = ? AND stage = 'certify'
        AND decision = 'approved' ORDER BY id DESC LIMIT 1`, mrn.id);
      if (!isAdmin(req.user) && certifier && [req.user.id, actor.actingFor?.id].includes(certifier.approver_id)) {
        fail(403, 'Approver cannot be the same person who certified the requisition');
      }
      await approvalLimit(repo, req.user, actor, mrn.id);
      if (mrn.certified_seal && seal !== mrn.certified_seal) {
        await repo.run(`UPDATE mrn SET approval_status = 'requested', certified_by = NULL, certified_at = NULL,
          certified_sig = NULL, certified_seal = NULL WHERE id = ?`, mrn.id);
        return { status: 409, body: { error: 'This request was changed after it was certified. It must be certified again.', recertification_required: true } };
      }
    }
    const signature = clean(req.body.signature) || actor.signature;
    const approvalStatus = { certify: 'certified', approve: 'approved', reject: 'rejected' }[stage];
    if (stage === 'certify') await repo.run(`UPDATE mrn SET approval_status = 'certified', certified_by = ?, certified_sig = ?,
      certified_at = ?, certified_seal = ? WHERE id = ?`, actor.name, signature, new Date().toISOString(), seal, mrn.id);
    else if (stage === 'approve') {
      await repo.run(`UPDATE mrn SET approval_status = 'approved', approved_by = ?, approved_sig = ?, approved_at = NOW() WHERE id = ?`, actor.name, signature, mrn.id);
      for (const line of Array.isArray(req.body.lines) ? req.body.lines : []) {
        if (line.qty_approved == null) continue;
        const qty = Number(line.qty_approved);
        if (!Number.isFinite(qty) || qty < 0) fail(400, 'Invalid approved quantity');
        await repo.run('UPDATE mrn_lines SET qty_approved = ?, qty_outstanding = GREATEST(0, qty - ?) WHERE id = ? AND mrn_id = ?', qty, qty, idOf(line.id || line.line_id), mrn.id);
      }
    } else await repo.run("UPDATE mrn SET approval_status = 'rejected' WHERE id = ?", mrn.id);
    await repo.run(`INSERT INTO mrn_approvals (mrn_id, stage, role, approver_id, signed_name, signature, decision, reason)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, mrn.id, stage === 'reject' ? 'approve' : stage,
    actor.actingFor ? 'stand_in' : stage === 'certify' ? 'workshop' : 'operational_manager', req.user.id, actor.name, signature,
    stage === 'reject' ? 'rejected' : 'approved', clean(req.body.reason));
    await repo.audit(req.user, 'mrn', mrn.id, stage, { approval_status: approvalStatus, stand_in_for: actor.actingFor?.id }, clean(req.body.reason));
    return { ...ok(await document(repo, 'mrn', mrn.id, access)), event: 'request_updated',
      eventData: { mrn_id: mrn.id, action: stage, approval_status: approvalStatus } };
  }));
}

router.patch('/mrn/:id', requireCap('stores.mrn.edit'), write('mrn_edit', async (repo, req, access) => {
  const mrn = await document(repo, 'mrn', req.params.id, access);
  if (mrn.approval_status === 'approved') fail(409, 'Approved MRN cannot be edited');
  const editable = ['purpose', 'requested_by', 'required_date', 'req_date', 'asset_id', 'project_id', 'job_id'];
  const sets = [];
  const params = [];
  if (req.body.purchase_source !== undefined) {
    const s = clean(req.body.purchase_source);
    if (s && !purchaseSources.includes(s)) fail(400, 'Invalid purchase_source');
    sets.push('purchase_source = ?'); params.push(s);
  }
  for (const c of editable) {
    if (req.body[c] === undefined) continue;
    const v = ['asset_id', 'project_id', 'job_id'].includes(c) ? (idOf(req.body[c]) || null) : clean(req.body[c]);
    sets.push(`${c} = ?`); params.push(v);
  }
  if (sets.length) await repo.run(`UPDATE mrn SET ${sets.join(', ')} WHERE id = ?`, ...params, mrn.id);
  const updated = await document(repo, 'mrn', mrn.id, access);
  await repo.audit(req.user, 'mrn', mrn.id, 'update', { purpose: updated.purpose });
  return ok({ ...updated, recertification_required: false });
}));

router.post('/mrn/:id/lines', requireCap('stores.mrn.edit'), write('mrn_add_line', async (repo, req, access) => {
  const mrn = await document(repo, 'mrn', req.params.id, access);
  const b = req.body || {};
  const item = await itemById(repo, b.store_item_id);
  const cat = await category(repo, b, item);
  const description = clean(b.description) || item?.name;
  if (!description) fail(400, 'A request line needs a description');
  const qty = positiveQty(b.qty);
  const route = supplyRoutes.includes(b.supply_route) ? b.supply_route : purchaseSources.includes(b.purchase_source) ? b.purchase_source : 'main_store';
  const lineSource = purchaseSources.includes(route) ? route : mrn.purchase_source || null;
  const lineId = await repo.insert(
    `INSERT INTO mrn_lines (mrn_id, store_item_id, description, qty, unit, category, category_id, purchase_source, supply_route, target_store_location_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    mrn.id, item?.id || null, description, qty, clean(b.unit) || item?.unit || 'nos', cat.category, cat.category_id,
    lineSource, route, idOf(b.target_store_location_id) || mrn.target_store_location_id || null
  );
  const line = await repo.get('SELECT * FROM mrn_lines WHERE id = ?', lineId);
  await repo.audit(req.user, 'mrn_line', lineId, 'create', { mrn_id: mrn.id, description, qty });
  return created(line);
}));

router.patch('/mrn/line/:id', requireCap('stores.mrn.edit'), write('mrn_line_edit', async (repo, req, access) => {
  const lineId = idOf(req.params.id);
  const line = await repo.get('SELECT * FROM mrn_lines WHERE id = ?', lineId);
  if (!line) fail(404, 'MRN line not found');
  await document(repo, 'mrn', line.mrn_id, access);
  const sets = [];
  const params = [];
  if (req.body.qty !== undefined) {
    const q = positiveQty(req.body.qty);
    if (q < Number(line.qty_received || 0)) fail(409, `${line.qty_received} already received — quantity cannot go below that`);
    sets.push('qty = ?'); params.push(q);
  }
  for (const c of ['description', 'unit', 'category']) {
    if (req.body[c] !== undefined) { sets.push(`${c} = ?`); params.push(clean(req.body[c])); }
  }
  if (req.body.purchase_source !== undefined) {
    const s = clean(req.body.purchase_source);
    if (s && !purchaseSources.includes(s)) fail(400, 'Invalid purchase_source');
    sets.push('purchase_source = ?'); params.push(s);
  }
  if (req.body.supply_route !== undefined) {
    const sr = clean(req.body.supply_route);
    if (sr && !supplyRoutes.includes(sr)) fail(400, 'Invalid supply_route');
    sets.push('supply_route = ?'); params.push(sr);
  }
  if (sets.length) await repo.run(`UPDATE mrn_lines SET ${sets.join(', ')} WHERE id = ?`, ...params, lineId);
  const updated = await repo.get('SELECT * FROM mrn_lines WHERE id = ?', lineId);
  await repo.audit(req.user, 'mrn_line', lineId, 'update', { qty: updated.qty, description: updated.description });
  return ok({ ...updated, recertification_required: false });
}));

router.delete('/mrn/line/:id', requireCap('stores.mrn.edit'), write('mrn_line_delete', async (repo, req, access) => {
  const lineId = idOf(req.params.id);
  const line = await repo.get('SELECT * FROM mrn_lines WHERE id = ?', lineId);
  if (!line) fail(404, 'MRN line not found');
  await document(repo, 'mrn', line.mrn_id, access);
  if (Number(line.qty_received || 0) > 0) fail(409, `${line.qty_received} already received against this item — cannot remove`);
  const cnt = await repo.get('SELECT COUNT(*)::int AS c FROM mrn_lines WHERE mrn_id = ?', line.mrn_id);
  if (cnt && cnt.c <= 1) fail(409, 'A request needs at least one item — reject the request instead');
  await repo.run('DELETE FROM mrn_lines WHERE id = ?', lineId);
  await repo.audit(req.user, 'mrn_line', lineId, 'delete', { mrn_id: line.mrn_id, description: line.description });
  return ok({ ok: true, recertification_required: false });
}));

router.post(['/mrn-lines/:id/cancel', '/mrn/line/:id/cancel'], write('mrn_line_cancel', async (repo, req, access) => {
  const lineId = idOf(req.params.id);
  const line = await repo.get('SELECT * FROM mrn_lines WHERE id = ?', lineId);
  if (!line) fail(404, 'MRN line not found');
  await document(repo, 'mrn', line.mrn_id, access);
  const reason = clean(req.body?.reason) || 'Cancelled';
  await repo.run(
    `UPDATE mrn_lines SET is_cancelled = TRUE, cancelled_at = NOW(), cancellation_reason = ?, cancelled_by = ? WHERE id = ?`,
    reason, req.user.id, lineId
  );
  const updated = await repo.get('SELECT * FROM mrn_lines WHERE id = ?', lineId);
  await repo.audit(req.user, 'mrn_line', lineId, 'cancel', { is_cancelled: true }, reason);
  return { ...ok({ ok: true, line: updated }), event: 'request_updated', eventData: { mrn_id: line.mrn_id, action: 'line_cancel' } };
}));

router.post('/mrn/:id/close', write('mrn_close', async (repo, req, access) => {
  const mrn = await document(repo, 'mrn', req.params.id, access);
  const notes = clean(req.body?.notes) || 'Closed';
  await repo.run(`UPDATE mrn SET status = 'closed', closed_at = NOW(), closed_by = ?, closure_notes = ? WHERE id = ?`,
    req.user.id, notes, mrn.id);
  const updated = await document(repo, 'mrn', mrn.id, access);
  await repo.audit(req.user, 'mrn', mrn.id, 'close', { status: 'closed' }, notes);
  return { ...ok({ ok: true, mrn: updated }), event: 'request_updated', eventData: { mrn_id: mrn.id, action: 'close' } };
}));

router.post('/mrn/:id/reopen', write('mrn_reopen', async (repo, req, access) => {
  const mrn = await document(repo, 'mrn', req.params.id, access);
  const reason = clean(req.body?.reason) || 'Reopened';
  await repo.run(`UPDATE mrn SET status = 'open', closed_at = NULL, closed_by = NULL, closure_notes = NULL WHERE id = ?`, mrn.id);
  const updated = await document(repo, 'mrn', mrn.id, access);
  await repo.audit(req.user, 'mrn', mrn.id, 'reopen', { status: 'open' }, reason);
  return { ...ok({ ok: true, mrn: updated }), event: 'request_updated', eventData: { mrn_id: mrn.id, action: 'reopen' } };
}));

async function requestLink(repo, access, mrnValue, lineValue) {
  const lineId = idOf(lineValue);
  const line = lineId && await repo.get('SELECT * FROM mrn_lines WHERE id = ?', lineId);
  if (lineId && !line) fail(400, 'Unknown MRN line');
  const mrnId = idOf(mrnValue) || line?.mrn_id;
  if (line && line.mrn_id !== mrnId) fail(400, 'MRN line does not belong to the request');
  const mrn = mrnId && await document(repo, 'mrn', mrnId, access);
  return { mrn: mrn || null, line: line || null };
}

router.get('/grn', read(async (repo, req, access) => {
  const filter = storeFilter(access, askedStore(req), 'g.physical_store_id');
  const clauses = [];
  const params = [];
  if (filter.sql !== 'TRUE') { clauses.push(filter.sql); params.push(...filter.args); }
  if (req.query.mrn_id) { clauses.push('g.mrn_id = ?'); params.push(toInt(req.query.mrn_id)); }
  if (req.query.awaiting === '1') clauses.push('g.unit_price IS NULL');
  if (req.query.source && purchaseSources.includes(req.query.source)) {
    clauses.push('g.purchase_source_norm = ?');
    params.push(String(req.query.source));
  }
  if (req.query.status) {
    clauses.push("COALESCE(g.status, gv.status, 'pending_approval') = ?");
    params.push(String(req.query.status));
  }
  const st = String(req.query.step || '');
  if (st === 'open' || st === 'all_todo') {
    clauses.push("(COALESCE(g.status, gv.status, 'pending_approval') = 'pending_approval' OR g.unit_price IS NULL) AND COALESCE(g.status, gv.status, 'pending_approval') <> 'rejected'");
  } else if (st === 'to_price' || st === 'unpriced') {
    clauses.push("g.unit_price IS NULL AND COALESCE(g.status, gv.status, 'pending_approval') <> 'rejected'");
  } else if (st === 'to_approve') {
    clauses.push("g.unit_price IS NOT NULL AND COALESCE(g.status, gv.status, 'pending_approval') = 'pending_approval'");
  } else if (st === 'approved') {
    clauses.push("COALESCE(g.status, gv.status, 'pending_approval') = 'approved'");
  } else if (st === 'rejected') {
    clauses.push("COALESCE(g.status, gv.status, 'pending_approval') = 'rejected'");
  }
  const q = String(req.query.q || '').trim();
  if (q) {
    const like = `%${q}%`;
    clauses.push("(COALESCE(g.grn_no,'') ILIKE ? OR COALESCE(g.description,'') ILIKE ? OR COALESCE(g.supplier,'') ILIKE ? OR COALESCE(m.mrn_no,'') ILIKE ? OR COALESCE(a.code,'') ILIKE ?)");
    params.push(like, like, like, like, like);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return repo.all(`
    SELECT g.*,
           m.mrn_no, m.req_date AS mrn_req_date,
           a.code AS asset_code,
           COALESCE(g.status, gv.status, 'pending_approval') AS grn_status,
           sl.name AS physical_store_name, sl.code AS physical_store_code, sl.store_type AS physical_store_type,
           0::int AS attachment_count
      FROM grn g
      LEFT JOIN grn_vouchers gv ON gv.id = g.voucher_id
      LEFT JOIN mrn m ON m.id = g.mrn_id
      LEFT JOIN core.assets a ON a.id = m.asset_id
      LEFT JOIN core.store_locations sl ON sl.id = g.physical_store_id
      ${where}
     ORDER BY g.id DESC
     LIMIT ?
  `, ...params, limitOf(req));
}));
router.get('/grn/:id', read((repo, req, access) => document(repo, 'grn', req.params.id, access)));

router.post('/grn', requireCap('stores.grn.receive'), write('grn_receive', async (repo, req, access) => {
  const b = req.body;
  const qty = positiveQty(b.qty);
  const amount = price(b.unit_price);
  const source = clean(b.purchase_source);
  if (source && !purchaseSources.includes(source)) fail(400, 'Invalid purchase_source');
  const { mrn, line } = await requestLink(repo, access, b.mrn_id, b.mrn_line_id);
  if (/tyre|batter/i.test(line?.category || '') && !isAdmin(req.user) && !['edit', 'full'].includes(req.user.permissions?.tb_grn)) {
    fail(403, 'Your role may not take tyres or batteries into stores');
  }
  const loc = await storeFor(repo, req, access, idOf(b.physical_store_id || b.store_location_id) || line?.target_store_location_id || mrn?.target_store_location_id, 'receive');
  const item = await itemById(repo, b.store_item_id || line?.store_item_id);
  const description = clean(b.description) || line?.description || item?.name;
  if (!description) fail(400, 'A receipt needs a description');
  const date = b.delivery_date || b.received_date || day();
  const id = await repo.insert(`INSERT INTO grn (status, grn_no, grn_date, mrn_id, mrn_line_id, store_item_id, description, qty,
    unit_price, supplier, invoice_no, invoice_date, delivery_date, purchase_source, purchase_source_norm, chain_no, store_id, physical_store_id, unit)
    VALUES ('pending_approval', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, clean(b.grn_no), b.grn_date || null,
  mrn?.id || null, line?.id || null, item?.id || null, description, qty, amount, clean(b.supplier), clean(b.invoice_no),
  b.invoice_date || null, date, source, source, clean(b.chain_no) || mrn?.chain_no || null, await legacyStore(repo, loc), loc.id, clean(b.unit) || line?.unit || item?.unit || 'nos');
  if (line) {
    await repo.run('UPDATE mrn_lines SET qty_received = qty_received + ? WHERE id = ?', qty, line.id);
    await repo.run(`UPDATE mrn SET status = CASE WHEN EXISTS (SELECT 1 FROM mrn_lines WHERE mrn_id = ?
      AND qty_received < qty AND NOT COALESCE(is_cancelled, FALSE)) THEN 'partially_received' ELSE 'received' END WHERE id = ? AND status <> 'closed'`, mrn.id, mrn.id);
    const expected = Number(b.qty_expected || 0);
    const short = Number(b.qty_short || Math.max(0, expected - qty));
    if (short > 0) await repo.run(`INSERT INTO delivery_discrepancies (chain_no, mrn_id, mrn_line_id, grn_id,
      item_description, qty_expected, qty_received, qty_short, reason, reported_by_user)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, mrn.chain_no, mrn.id, line.id, id, description,
    expected || qty + short, qty, short, clean(b.discrepancy_reason || b.reason) || 'Short delivery on receipt', req.user.id);
  }
  await move(repo, identity(item, description, line?.category), loc, { kind: 'in', qty, price: amount, date, source: 'grn', id,
    ref: clean(b.grn_no) || mrn?.mrn_no, asset: mrn?.asset_id, job: mrn?.job_id, line: line?.id });
  const receipt = await document(repo, 'grn', id, access);
  if (amount != null) await cascadePrice(repo, receipt, amount);
  await repo.audit(req.user, 'grn', id, 'create', { physical_store_id: loc.id });
  return created(receipt);
}));

router.patch('/grn/:id', requireCap('stores.grn.edit'), write('grn_edit', async (repo, req, access) => {
  const receipt = await document(repo, 'grn', req.params.id, access);
  access.assert(receipt.physical_store_id, 'receive');
  require_(req.body, 'unit_price');
  const amount = price(req.body.unit_price);
  await repo.run('UPDATE grn SET unit_price = ?, priced_at = ? WHERE id = ?', amount, new Date().toISOString(), receipt.id);
  await cascadePrice(repo, receipt, amount);
  await repo.audit(req.user, 'grn', receipt.id, 'update', { unit_price: amount });
  return ok(await document(repo, 'grn', receipt.id, access));
}));

router.get('/issues', read(async (repo, req, access) => {
  const filter = storeFilter(access, askedStore(req), 'i.physical_store_id');
  const clauses = [];
  const params = [];
  if (filter.sql !== 'TRUE') { clauses.push(filter.sql); params.push(...filter.args); }
  if (req.query.id) { clauses.push('i.id = ?'); params.push(toInt(req.query.id)); }
  if (req.query.asset_id) { clauses.push('i.asset_id = ?'); params.push(toInt(req.query.asset_id)); }
  if (req.query.job_id) { clauses.push('i.job_id = ?'); params.push(toInt(req.query.job_id)); }
  if (req.query.category) { clauses.push('i.category = ?'); params.push(String(req.query.category)); }
  if (req.query.date_from) { clauses.push('CAST(i.issue_date AS TEXT) >= ?'); params.push(String(req.query.date_from)); }
  if (req.query.date_to) { clauses.push('CAST(i.issue_date AS TEXT) <= ?'); params.push(String(req.query.date_to)); }
  if (req.query.status) { clauses.push("COALESCE(n.status, 'issued') = ?"); params.push(String(req.query.status)); }
  const st = String(req.query.step || '');
  if (st === 'to_approve') clauses.push("COALESCE(n.status, 'issued') IN ('pending_approval', 'requested')");
  else if (st === 'to_issue') clauses.push("COALESCE(n.status, 'issued') = 'approved'");
  else if (st === 'issued') clauses.push("COALESCE(n.status, 'issued') = 'issued'");
  else if (st === 'rejected') clauses.push("COALESCE(n.status, 'issued') = 'rejected'");
  else if (st === 'all_todo' || st === 'open') clauses.push("COALESCE(n.status, 'issued') IN ('pending_approval', 'requested', 'approved')");
  const q = String(req.query.q || '').trim();
  if (q) {
    const like = `%${q}%`;
    clauses.push("(COALESCE(a.code,'') ILIKE ? OR COALESCE(a.registration,'') ILIKE ? OR COALESCE(i.description,'') ILIKE ? OR COALESCE(i.part_number,'') ILIKE ? OR COALESCE(i.issued_by,'') ILIKE ? OR COALESCE(i.received_by,'') ILIKE ? OR COALESCE(n.min_no,'') ILIKE ?)");
    params.push(like, like, like, like, like, like, like);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return repo.all(`
    SELECT i.*,
           a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
           j.job_no,
           sub.name AS sub_category,
           COALESCE(n.status, 'issued') AS min_status,
           n.id AS min_note_id,
           COALESCE(NULLIF(TRIM(i.received_by),''), NULLIF(TRIM(n.received_by),'')) AS recipient_name,
           COALESCE(i.line_total, CASE WHEN i.unit_price IS NOT NULL THEN ROUND((i.qty * i.unit_price)::numeric, 2) ELSE NULL END) AS computed_total,
           ROUND(COALESCE(ret.returned, 0)::numeric, 2)::double precision AS returned
      FROM issues i
      LEFT JOIN (
        SELECT issue_id, COALESCE(SUM(qty), 0)::double precision AS returned
          FROM issue_returns
         GROUP BY issue_id
      ) ret ON ret.issue_id = i.id
      LEFT JOIN min_notes n ON n.id = i.min_id
      LEFT JOIN core.assets a ON a.id = i.asset_id
      LEFT JOIN job_cards j ON j.id = i.job_id
      LEFT JOIN core.item_categories sub ON sub.id = i.category_id
      ${where}
     ORDER BY i.issue_date DESC, i.id DESC
     LIMIT ?
  `, ...params, limitOf(req));
}));
router.post('/issues', requireCap('stores.issue'), write('issue_create', async (repo, req, access) => {
  const b = req.body;
  require_(b, 'description');
  const jobId = idOf(b.job_id);
  if (!jobId) fail(400, 'Select the job card this issue belongs to');
  const job = await jobFor(repo, req, jobId, 'issue');
  const fabrication = job.type === 'fabrication';
  const loc = await storeFor(repo, req, access, fabrication ? job.issue_store_location_id || 1
    : idOf(b.physical_store_id || b.store_location_id) || (idOf(b.store_id) && (await workshopStore(repo, idOf(b.store_id)))?.id), 'issue');
  const grn = idOf(b.grn_id) && await document(repo, 'grn', b.grn_id, access);
  const { mrn, line } = await requestLink(repo, access, grn?.mrn_id, b.mrn_line_id || grn?.mrn_line_id);
  if (grn && grn.physical_store_id !== loc.id) fail(403, 'The receipt belongs to another store');
  const item = await itemById(repo, b.store_item_id || grn?.store_item_id || line?.store_item_id);
  if (grn?.store_item_id && item?.id !== grn.store_item_id) fail(400, 'The selected item does not match the receipt');
  const cat = await category(repo, b, item);
  const qty = positiveQty(b.qty ?? 1);
  const amount = price(b.unit_price ?? (item?.unit_cost > 0 ? item.unit_cost : grn?.unit_price));
  const date = b.issue_date || day();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail(400, 'issue_date must be YYYY-MM-DD');
  const shelf = identity(item, b.description, cat.category || line?.category);
  const rule = await repo.get('SELECT mode, cutover FROM stock_opening WHERE section = ?', shelf.section);
  await checkStock(repo, req, shelf, loc, qty, { always: fabrication, counted: !(rule?.mode === 'cutover' && date < rule.cutover) });
  const project = idOf(b.project_id) || job.project_id || loc.project_id || null;
  const projectSource = idOf(b.project_id) ? 'explicit' : job.project_id ? 'job_card' : loc.project_id ? 'store_location' : null;
  const id = await repo.insert(`INSERT INTO issues (asset_id, project_id, project_id_source, job_id, service_id, store_item_id,
    description, qty, unit_price, issue_date, issued_by, category, category_id, grn_id, mrn_line_id, chain_no, physical_store_id, store_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, job.asset_id, project, projectSource, jobId, idOf(b.service_id), item?.id || null,
  clean(b.description), qty, amount, date, clean(b.issued_by), cat.category, cat.category_id, grn?.id || null, line?.id || null,
  clean(b.chain_no) || mrn?.chain_no || grn?.chain_no || null, loc.id, await legacyStore(repo, loc));
  if (line) await repo.run('UPDATE mrn_lines SET qty_issued = COALESCE(qty_issued, 0) + ? WHERE id = ?', qty, line.id);
  await repo.run(`INSERT INTO job_parts (job_id, source_type, source_id, description, qty, unit_price, mrn_line_id)
    VALUES (?, 'issue', ?, ?, ?, ?, ?)`, jobId, id, clean(b.description), qty, amount, line?.id || null);
  await move(repo, shelf, loc, { kind: 'out', qty, price: amount, date, source: 'issues', id,
    asset: job.asset_id, job: jobId, line: line?.id, grn: grn?.id });
  const issue = await repo.get('SELECT * FROM issues WHERE id = ?', id);
  await refreshCosts(repo, [jobId], [issue]);
  await repo.audit(req.user, 'issue', id, 'create', { job_id: jobId, total_cost: issue.total_cost }, jobstate.isFinal(job.status) ? 'Late issue' : null);
  return { ...created({ issue }), event: 'stock_updated', eventData: { issue_id: id, action: 'issue' } };
}));

router.post('/issues/:id/return', requireCap('stores.issue_return'), write('issue_return', async (repo, req, access) => {
  const issueId = idOf(req.params.id);
  const issue = await repo.get('SELECT * FROM issues WHERE id = ?', issueId);
  if (!issue) fail(404, 'Issue not found');
  if (issue.voided) fail(409, 'This issue was cancelled — there is nothing to return.');
  const qty = positiveQty(req.body?.qty);
  const retRow = await repo.get('SELECT COALESCE(SUM(qty), 0)::double precision AS v FROM issue_returns WHERE issue_id = ?', issueId);
  const back = Number(retRow?.v || 0);
  const left = Math.round((Number(issue.qty) - back) * 100) / 100;
  if (qty > left + 0.001) fail(400, `Only ${left} of this issue can come back.`);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.return_date || '')) ? req.body.return_date : day();
  const issueDateStr = String(issue.issue_date instanceof Date ? issue.issue_date.toISOString().slice(0, 10) : issue.issue_date || '').slice(0, 10);
  if (issueDateStr && date < issueDateStr) fail(400, 'A return cannot be dated before the issue.');
  const loc = await storeFor(repo, req, access, issue.physical_store_id || askedStore(req), 'receive');
  const rid = await repo.insert(
    `INSERT INTO issue_returns (issue_id, qty, return_date, note, store_id, physical_store_id, returned_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    issue.id, qty, date, clean(req.body?.note), issue.store_id || null, loc.id, req.user.id
  );
  const ownPart = await repo.get("SELECT job_id, unit_price FROM job_parts WHERE source_type = 'issue' AND source_id = ? LIMIT 1", issue.id);
  if (ownPart) {
    const jpId = await repo.insert(
      `INSERT INTO job_parts (job_id, source_type, source_id, description, qty, unit_price, is_external_repair)
       VALUES (?, 'return', ?, ?, ?, ?, FALSE)`,
      ownPart.job_id, rid, 'Returned to store: ' + (issue.description || ''), -qty, ownPart.unit_price
    );
    await repo.run('UPDATE issue_returns SET job_part_id = ? WHERE id = ?', jpId, rid);
  }
  const shelf = identity(await itemById(repo, issue.store_item_id), issue.description, issue.category);
  await move(repo, shelf, loc, { kind: 'in', qty, price: issue.unit_price, date, source: 'issue_returns', id: rid,
    ref: 'Return', asset: issue.asset_id, job: issue.job_id, line: issue.mrn_line_id, grn: issue.grn_id });
  if (issue.mrn_line_id) {
    await repo.run('UPDATE mrn_lines SET qty_issued = GREATEST(0, COALESCE(qty_issued, 0) - ?) WHERE id = ?', qty, issue.mrn_line_id);
  }
  if (ownPart?.job_id) await refreshCosts(repo, [ownPart.job_id], [issue]);
  await repo.audit(req.user, 'issue_returns', rid, 'create', { issue_id: issue.id, qty, date });
  return { ...created({ ok: true, id: rid, qty, left: Math.round((left - qty) * 100) / 100 }), event: 'stock_updated', eventData: { issue_id: issue.id, action: 'return' } };
}));

const mtnLines = (repo, id) => repo.all(`
  SELECT ml.*,
         fa.code AS from_asset_code, fa.registration AS from_asset_reg,
         ta.code AS to_asset_code, ta.registration AS to_asset_reg,
         fl.code AS from_store_location_code, fl.name AS from_store_location_name,
         tl.code AS to_store_location_code, tl.name AS to_store_location_name
    FROM mtn_lines ml
    LEFT JOIN core.assets fa ON fa.id = ml.from_asset_id
    LEFT JOIN core.assets ta ON ta.id = ml.to_asset_id
    LEFT JOIN core.store_locations fl ON fl.id = ml.from_store_location_id
    LEFT JOIN core.store_locations tl ON tl.id = ml.to_store_location_id
   WHERE ml.mtn_id = ?
   ORDER BY ml.line_no, ml.id
`, id);
router.get('/mtn', read(async (repo, req, access) => {
  const from = storeFilter(access, askedStore(req), 't.from_store_location_id');
  const to = storeFilter(access, askedStore(req), 't.to_store_location_id');
  const clauses = [`(${from.sql} OR ${to.sql})`];
  const params = [...from.args, ...to.args];
  if (req.query.from && String(req.query.from).trim()) { clauses.push('CAST(t.txn_date AS TEXT) >= ?'); params.push(String(req.query.from).trim()); }
  if (req.query.to && String(req.query.to).trim()) { clauses.push('CAST(t.txn_date AS TEXT) <= ?'); params.push(String(req.query.to).trim()); }
  if (req.query.status) {
    if (req.query.status === 'pending_approval') clauses.push("t.status IN ('draft', 'pending_approval')");
    else { clauses.push('t.status = ?'); params.push(String(req.query.status)); }
  }
  const st = String(req.query.step || '');
  if (st === 'to_approve') clauses.push("t.status IN ('draft', 'pending_approval')");
  else if (st === 'to_dispatch') clauses.push("t.status = 'approved'");
  else if (st === 'in_transit') clauses.push("t.status = 'dispatched'");
  else if (st === 'to_accept') clauses.push("t.status = 'received'");
  else if (st === 'accepted') clauses.push("t.status = 'accepted'");
  else if (st === 'rejected') clauses.push("t.status = 'rejected'");
  else if (st === 'all_flight' || st === 'open') clauses.push("t.status NOT IN ('accepted', 'rejected')");
  const q = String(req.query.q || '').trim();
  if (q) {
    const like = `%${q}%`;
    clauses.push("(COALESCE(t.mtn_no,'') ILIKE ? OR COALESCE(t.description,'') ILIKE ? OR COALESCE(t.from_location,'') ILIKE ? OR COALESCE(t.to_location,'') ILIKE ? OR COALESCE(t.transferred_by,'') ILIKE ? OR COALESCE(t.received_by,'') ILIKE ?)");
    params.push(like, like, like, like, like, like);
  }
  return repo.all(`
    SELECT t.*,
           af.code AS from_asset_code, at2.code AS to_asset_code,
           fl.code AS from_store_location_code, fl.name AS from_store_location_name,
           tl.code AS to_store_location_code, tl.name AS to_store_location_name,
           COALESCE(ma.item_count, 0)::int AS item_count,
           COALESCE(ma.moves_stock, 0)::int AS moves_stock
      FROM mtn t
      LEFT JOIN (
        SELECT mtn_id,
               COUNT(*)::int AS item_count,
               SUM(CASE WHEN from_store_id IS NOT NULL OR (from_store_location_id IS NOT NULL AND to_store_location_id IS NOT NULL AND from_store_location_id <> to_store_location_id) THEN 1 ELSE 0 END)::int AS moves_stock
          FROM mtn_lines
         GROUP BY mtn_id
      ) ma ON ma.mtn_id = t.id
      LEFT JOIN core.assets af ON af.id = t.from_asset_id
      LEFT JOIN core.assets at2 ON at2.id = t.to_asset_id
      LEFT JOIN core.store_locations fl ON fl.id = t.from_store_location_id
      LEFT JOIN core.store_locations tl ON tl.id = t.to_store_location_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY t.id DESC
     LIMIT ?
  `, ...params, limitOf(req));
}));
router.get('/mtn/:id', read(async (repo, req, access) => {
  const base = await document(repo, 'mtn', req.params.id, access);
  const [mtn, lines, approvals] = await Promise.all([
    repo.get(`
      SELECT m.*,
             fa.code AS from_asset_code, fa.registration AS from_asset_reg,
             ta.code AS to_asset_code, ta.registration AS to_asset_reg,
             fl.code AS from_store_location_code, fl.name AS from_store_location_name,
             tl.code AS to_store_location_code, tl.name AS to_store_location_name
        FROM mtn m
        LEFT JOIN core.assets fa ON fa.id = m.from_asset_id
        LEFT JOIN core.assets ta ON ta.id = m.to_asset_id
        LEFT JOIN core.store_locations fl ON fl.id = m.from_store_location_id
        LEFT JOIN core.store_locations tl ON tl.id = m.to_store_location_id
       WHERE m.id = ?
    `, base.id),
    mtnLines(repo, base.id),
    repo.all('SELECT a.*, u.username FROM mtn_approvals a LEFT JOIN core.users u ON u.id = a.approver_id WHERE a.mtn_id = ? ORDER BY a.id', base.id),
  ]);
  return { mtn: mtn || base, lines, approvals };
}));

// ---- Rebalance & Universal Trace (PG parity) ----
router.get('/rebalance/analysis', read(async (repo, req, access) => {
  const physId = idOf(req.query.physical_store_id);
  const storeId = idOf(req.query.store_id);
  const days = Math.max(7, Math.min(Number(req.query.days) || 90, 365));
  const section = req.query.section ? String(req.query.section).toLowerCase() : null;
  const loc = physId ? await location(repo, physId) : (storeId ? await location(repo, storeId) : await location(repo, await defaultLocation(repo, req, access)));
  const targetPhys = loc ? Number(loc.id) : (physId || storeId || 1);
  const secFilter = section && STOCK_SECTIONS.includes(section) ? ' AND section = ?' : '';
  const secArgs = section && STOCK_SECTIONS.includes(section) ? [section] : [];

  const [balRows, demandRows, ropRows] = await Promise.all([
    repo.all(`
      SELECT section, item_key, MAX(item_name) AS item_name,
             ROUND(COALESCE(SUM(CASE WHEN counts = 1 THEN CASE WHEN kind IN ('in','opening','adjust') THEN qty ELSE -qty END ELSE 0 END), 0)::numeric, 2)::double precision AS balance
        FROM stock_moves
       WHERE (physical_store_id = ? OR (physical_store_id IS NULL AND store_id = ?))${secFilter}
       GROUP BY section, item_key
       LIMIT 1000
    `, targetPhys, storeId || 1, ...secArgs),
    repo.all(`
      SELECT section, item_key,
             ROUND(COALESCE(SUM(qty), 0)::numeric, 2)::double precision AS total_issued,
             COUNT(*)::int AS issue_count
        FROM stock_moves
       WHERE kind = 'out'
         AND (source_table IS NULL OR source_table <> 'mtn_lines')
         AND (physical_store_id = ? OR (physical_store_id IS NULL AND store_id = ?))
         AND txn_date >= CURRENT_DATE - (? * INTERVAL '1 day')${secFilter}
       GROUP BY section, item_key
    `, targetPhys, storeId || 1, days, ...secArgs),
    repo.all(`
      SELECT section, item_key, level, safety_stock, reorder_qty, lead_time_days, auto_calc, last_calculated_at
        FROM store_reorder
       WHERE (physical_store_id = ? OR (physical_store_id IS NULL AND store_id = ?))${secFilter}
    `, targetPhys, storeId || 1, ...secArgs),
  ]);

  const demMap = new Map(demandRows.map((d) => [`${d.section}|${d.item_key}`, d]));
  const ropMap = new Map(ropRows.map((r) => [`${r.section}|${r.item_key}`, r]));
  const items = [];
  const kpis = {
    total_items: 0, healthy: 0, low: 0, critical: 0, stockouts: 0, surplus: 0,
    surplus_items_count: 0, total_shortfall: 0, total_surplus_available: 0,
  };
  for (const b of balRows) {
    const k = `${b.section}|${b.item_key}`;
    const dem = demMap.get(k);
    const ex = ropMap.get(k);
    const totalIssued = Number(dem?.total_issued || 0);
    const add = Math.round((totalIssued / days) * 1000) / 1000;
    const monthly = Math.round(add * 30 * 100) / 100;
    const leadTime = Math.max(1, Number(ex?.lead_time_days || 7));
    const safetyStock = add > 0 ? Math.max(1, Math.ceil(add * 7)) : Number(ex?.safety_stock || 0);
    const rop = add > 0 ? Math.ceil((add * leadTime) + safetyStock) : Number(ex?.level || 0);
    const roq = add > 0 ? Math.max(Math.ceil(add * 30), Math.ceil(safetyStock * 2), 1) : Math.max(rop, 1);
    const bal = Number(b.balance || 0);
    let status = 'HEALTHY';
    if (bal <= 0) { status = 'STOCKOUT'; kpis.stockouts++; }
    else if (safetyStock > 0 && bal <= safetyStock) { status = 'CRITICAL'; kpis.critical++; }
    else if (rop > 0 && bal < rop) { status = 'LOW'; kpis.low++; }
    else if (rop > 0 && bal > (rop + safetyStock)) { status = 'SURPLUS'; kpis.surplus++; }
    else { kpis.healthy++; }
    const shortfall = (bal < rop && rop > 0) ? Math.max(1, Math.ceil(rop - bal)) : 0;
    const availableSurplus = (rop > 0 && bal > (rop + safetyStock))
      ? Math.max(0, Math.floor(bal - (rop + safetyStock)))
      : (rop === 0 && bal > 5 ? Math.max(0, Math.floor(bal - 2)) : 0);
    if (availableSurplus > 0) { kpis.surplus_items_count++; kpis.total_surplus_available += availableSurplus; }
    kpis.total_shortfall += shortfall;
    kpis.total_items++;
    items.push({
      store_id: loc?.workshop_id || storeId || 1,
      physical_store_id: targetPhys,
      store_name: loc?.name || 'Central Main Stores',
      store_code: loc?.code || 'MAIN',
      store_type: loc?.store_type || 'MAIN_STORE',
      section: b.section,
      item_key: b.item_key,
      item_name: b.item_name || b.item_key,
      unit: b.section === 'oil' ? 'L' : 'nos',
      balance: bal,
      avg_daily_demand: add,
      monthly_demand: monthly,
      lead_time_days: leadTime,
      safety_days: 7,
      safety_stock: safetyStock,
      rop,
      roq,
      current_level: Number(ex?.level || 0),
      status,
      shortfall,
      available_surplus: availableSurplus,
      auto_calc: ex ? Boolean(ex.auto_calc) : true,
      last_calculated_at: ex?.last_calculated_at || null,
      demand_summary: { total_issued: totalIssued, issue_count: Number(dem?.issue_count || 0), days_analyzed: days },
    });
  }
  const surplus_available = items.filter((i) => i.available_surplus > 0);
  return {
    ok: true,
    store_id: loc?.workshop_id || storeId || 1,
    physical_store_id: targetPhys,
    store_name: loc?.name || 'Central Main Stores',
    store_code: loc?.code || 'MAIN',
    store_type: loc?.store_type || 'MAIN_STORE',
    kpis,
    items,
    opportunities: [],
    surplus_available,
  };
}));

router.get('/rebalance/item-history', read(async (repo, req) => {
  const section = String(req.query.section || 'general').toLowerCase();
  const itemKey = String(req.query.item_key || '').trim();
  if (!itemKey) fail(400, 'item_key is required.');
  const days = Math.max(7, Math.min(Number(req.query.days) || 90, 365));
  const daily = await repo.all(`
    SELECT CAST(txn_date AS TEXT) AS txn_date,
           ROUND(COALESCE(SUM(qty), 0)::numeric, 2)::double precision AS qty,
           COUNT(*)::int AS moves_count
      FROM stock_moves
     WHERE section = ? AND item_key = ? AND kind = 'out'
       AND txn_date >= CURRENT_DATE - (? * INTERVAL '1 day')
     GROUP BY CAST(txn_date AS TEXT)
     ORDER BY 1 ASC
  `, section, itemKey, days);
  const totalIssued = daily.reduce((s, r) => s + Number(r.qty || 0), 0);
  return {
    ok: true,
    history: { section, item_key: itemKey, days_analyzed: days, total_issued: totalIssued, daily_history: daily },
    rop: { section, item_key: itemKey, avg_daily_demand: Math.round((totalIssued / days) * 1000) / 1000 },
  };
}));

router.get('/trace/search', read(async (repo, req) => {
  const q = String(req.query.q || '').trim();
  if (!q) return [];
  const like = `%${q}%`;
  const [mrns, mtns, grns, jobs] = await Promise.all([
    repo.all("SELECT id, mrn_no AS label, chain_no, req_date AS date, 'mrn' AS type FROM mrn WHERE mrn_no ILIKE ? OR COALESCE(chain_no,'') ILIKE ? ORDER BY id DESC LIMIT 10", like, like),
    repo.all("SELECT id, mtn_no AS label, chain_no, txn_date AS date, 'mtn' AS type FROM mtn WHERE mtn_no ILIKE ? OR COALESCE(chain_no,'') ILIKE ? ORDER BY id DESC LIMIT 10", like, like),
    repo.all("SELECT id, grn_no AS label, chain_no, delivery_date AS date, 'grn' AS type FROM grn WHERE grn_no ILIKE ? OR COALESCE(chain_no,'') ILIKE ? ORDER BY id DESC LIMIT 10", like, like),
    repo.all("SELECT id, job_no AS label, NULL AS chain_no, requested_at AS date, 'job' AS type FROM job_cards WHERE job_no ILIKE ? ORDER BY id DESC LIMIT 10", like),
  ]);
  return [...mrns, ...mtns, ...grns, ...jobs];
}));

router.get('/pipeline/trace', read(async (repo, req) => {
  const p = req.query || {};
  const chainNo = clean(p.chain_no) || (clean(p.q)?.startsWith('CHN-') ? clean(p.q) : null);
  let mrnId = idOf(p.mrn_id);
  const mtnId = idOf(p.mtn_id);
  const grnId = idOf(p.grn_id);
  const jobId = idOf(p.job_id);
  let mrn = null;
  if (mrnId) mrn = await repo.get('SELECT * FROM mrn WHERE id = ?', mrnId);
  else if (chainNo) mrn = await repo.get('SELECT * FROM mrn WHERE chain_no = ? ORDER BY id DESC LIMIT 1', chainNo);
  else if (grnId) {
    const g = await repo.get('SELECT mrn_id FROM grn WHERE id = ?', grnId);
    if (g?.mrn_id) mrn = await repo.get('SELECT * FROM mrn WHERE id = ?', g.mrn_id);
  } else if (mtnId) {
    const t = await repo.get('SELECT mrn_id FROM mtn WHERE id = ?', mtnId);
    if (t?.mrn_id) mrn = await repo.get('SELECT * FROM mrn WHERE id = ?', t.mrn_id);
  } else if (jobId) {
    mrn = await repo.get('SELECT * FROM mrn WHERE job_id = ? ORDER BY id DESC LIMIT 1', jobId);
  }
  const mid = mrn?.id || null;
  const [lines, grns, mtns, issues] = await Promise.all([
    mid ? repo.all('SELECT * FROM mrn_lines WHERE mrn_id = ? ORDER BY id', mid) : Promise.resolve([]),
    mid ? repo.all('SELECT * FROM grn WHERE mrn_id = ? ORDER BY id', mid) : Promise.resolve([]),
    mid ? repo.all('SELECT * FROM mtn WHERE mrn_id = ? ORDER BY id', mid) : Promise.resolve([]),
    mid ? repo.all('SELECT i.* FROM issues i JOIN mrn_lines ml ON ml.id = i.mrn_line_id WHERE ml.mrn_id = ? ORDER BY i.id', mid) : Promise.resolve([]),
  ]);
  return {
    chain_no: mrn?.chain_no || chainNo || '—',
    mrn,
    mrns: mrn ? [mrn] : [],
    lines,
    grns,
    mtns,
    issues,
    discrepancies: [],
    timeline: [],
  };
}));

async function endpoint(repo, body, side) {
  const place = clean(body[`${side}_place`]);
  const id = idOf(body[`${side}_store_location_id`]) || idOf(/^(?:loc|sl):(\d+)$/.exec(place || '')?.[1]);
  const ws = idOf(/^w:(\d+)$/.exec(place || '')?.[1]);
  const loc = id ? await location(repo, id) : ws && await workshopStore(repo, ws);
  if (id && !loc) fail(400, 'Unknown or inactive transfer store location');
  return loc || null;
}

router.post('/mtn', requireCap('stores.mtn.edit'), write('mtn_create', async (repo, req, access) => {
  const b = req.body;
  const lines = b.lines || b.items || (b.description != null || b.qty != null ? [b] : []);
  if (!Array.isArray(lines) || !lines.length) fail(400, 'A transfer needs at least one item');
  const from = await endpoint(repo, b, 'from');
  const to = await endpoint(repo, b, 'to');
  if (from && from.id === to?.id) fail(400, 'Origin and destination store locations cannot be the same');
  if (!access.global && !(from && access.can(from.id, 'dispatch')) && !(to && access.can(to.id, 'receive'))) {
    fail(403, 'Tenancy boundary violation: You must be assigned to either the origin or destination store location');
  }
  const ws = await workshopId(repo, req.user);
  const { mrn } = await requestLink(repo, access, b.mrn_id);
  const no = clean(b.mtn_no) || await nextNo(repo, 'mtn', 'mtn_no', 'MTN-');
  const id = await repo.insert(`INSERT INTO mtn (mtn_no, txn_date, from_location, to_location, from_asset_id, to_asset_id,
    from_place, to_place, transferred_by, received_by, reason, workshop_id, raised_by_user, mrn_id, chain_no,
    from_store_location_id, to_store_location_id, from_store_id, to_store_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, no, b.txn_date || day(), clean(b.from_location) || from?.name || null,
  clean(b.to_location) || to?.name || null, await assetId(repo, b, 'from'), await assetId(repo, b, 'to'), clean(b.from_place), clean(b.to_place),
  clean(b.transferred_by), clean(b.received_by), clean(b.reason), ws, req.user.id, mrn?.id || null, clean(b.chain_no) || mrn?.chain_no || null,
  from?.id || null, to?.id || null, from && await legacyStore(repo, from), to && await legacyStore(repo, to));
  for (const [index, line] of lines.entries()) {
    const origin = await endpoint(repo, line, 'from') || from;
    const dest = await endpoint(repo, line, 'to') || to;
    if (origin && origin.id === dest?.id) fail(400, 'Origin and destination store locations cannot be the same');
    if (!access.global && !(origin && access.can(origin.id, 'dispatch')) && !(dest && access.can(dest.id, 'receive'))) {
      fail(403, 'Tenancy boundary violation: transfer line belongs to another store');
    }
    const item = await itemById(repo, line.store_item_id);
    const cat = await category(repo, line, item);
    const description = clean(line.description) || item?.name;
    if (!description) fail(400, 'A transfer line needs a description');
    const link = await requestLink(repo, access, mrn?.id, line.mrn_line_id);
    await repo.run(`INSERT INTO mtn_lines (mtn_id, line_no, store_item_id, description, qty, unit, category, category_id,
      from_store_location_id, to_store_location_id, from_store_id, to_store_id, from_location, to_location, reason, mrn_id, mrn_line_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, index + 1, item?.id || null, description, positiveQty(line.qty),
    clean(line.unit) || item?.unit || 'nos', cat.category, cat.category_id, origin?.id || null, dest?.id || null,
    origin && await legacyStore(repo, origin), dest && await legacyStore(repo, dest), clean(line.from_location), clean(line.to_location),
    clean(line.reason), link.mrn?.id || null, link.line?.id || null);
  }
  const saved = await mtnLines(repo, id);
  const first = saved[0];
  const categories = new Set(saved.map((line) => line.category).filter(Boolean));
  await repo.run('UPDATE mtn SET description = ?, qty = ?, store_item_id = ?, category = ?, category_id = ? WHERE id = ?',
    saved.length === 1 ? first.description : `${first.description} + ${saved.length - 1} more`, saved.reduce((total, line) => total + line.qty, 0),
    saved.length === 1 ? first.store_item_id : null, categories.size > 1 ? 'Mixed' : [...categories][0] || null,
    saved.length === 1 ? first.category_id : null, id);
  await repo.audit(req.user, 'mtn', id, 'create', { mtn_no: no, items: saved.length });
  return created({ ...await document(repo, 'mtn', id, access), lines: saved });
}));

router.post('/mtn/:id/approve', requireCap('stores.mtn.approve'), write('mtn_approve', async (repo, req, access) => {
  const mtn = await document(repo, 'mtn', req.params.id, access);
  const actor = await signer(repo, req.user, 'stores.mtn.approve', req.body.stand_in_for);
  noSelf(req.user, mtn.raised_by_user, actor, 'approve');
  if (mtn.status !== 'draft' && mtn.status !== 'pending_approval') fail(409, 'Transfer is not awaiting approval');
  const signature = clean(req.body.signature) || actor.signature;
  await repo.run(`UPDATE mtn SET status = 'approved', approved_by = ?, approved_sig = ?, approved_at = NOW(),
    approved_designation = ? WHERE id = ?`, actor.name, signature, clean(req.body.approved_designation) || 'Store In-Charge', mtn.id);
  await repo.run(`INSERT INTO mtn_approvals (mtn_id, stage, role, approver_id, signed_name, signature, decision, reason)
    VALUES (?, 'approve', ?, ?, ?, ?, 'approved', ?)`, mtn.id, actor.actingFor ? 'stand_in' : 'workshop', req.user.id, actor.name, signature, clean(req.body.reason));
  await repo.audit(req.user, 'mtn', mtn.id, 'approve', { stand_in_for: actor.actingFor?.id });
  return ok(await document(repo, 'mtn', mtn.id, access));
}));

router.post('/mtn/:id/dispatch', requireCap('stores.mtn.edit'), write('mtn_dispatch', async (repo, req, access) => {
  const mtn = await document(repo, 'mtn', req.params.id, access);
  if (!['draft', 'pending_approval', 'approved'].includes(mtn.status)) fail(409, 'Transfer has already left the origin or was rejected');
  const lines = await mtnLines(repo, mtn.id);
  if (!lines.length) fail(400, 'A transfer needs at least one item');
  if (!access.global && access.primary && mtn.from_store_location_id && access.primary !== mtn.from_store_location_id) {
    fail(403, 'Only the origin store may dispatch this transfer');
  }
  if (mtn.raised_by_user && mtn.status !== 'approved') fail(409, 'Transfer must be approved before dispatch');
  const actor = await signer(repo, req.user);
  for (const line of lines) {
    const loc = await storeFor(repo, req, access, line.from_store_location_id || mtn.from_store_location_id, 'dispatch');
    if (!access.global && access.primary !== loc.id) fail(403, 'Only the origin store may dispatch this transfer');
    const shelf = identity(await itemById(repo, line.store_item_id), line.description, line.category);
    await checkStock(repo, req, shelf, loc, line.qty, { always: true });
    await move(repo, shelf, loc, { kind: 'out', qty: line.qty, price: line.value, date: day(),
      source: 'mtn_lines', id: line.id, ref: mtn.mtn_no, line: line.mrn_line_id });
    if (line.mrn_line_id) await repo.run('UPDATE mrn_lines SET qty_sent = COALESCE(qty_sent, 0) + ? WHERE id = ?', line.qty, line.mrn_line_id);
  }
  const now = new Date().toISOString();
  const driver = clean(req.body.received_by || req.body.driver_name) || actor.name;
  const signature = clean(req.body.received_sig);
  await repo.run(`UPDATE mtn SET status = 'dispatched', stock_synced_at = ?, received_by = ?, received_sig = ?, received_at = ?,
    received_designation = ? WHERE id = ?`, now, driver, signature, now, clean(req.body.received_designation) || 'Transport Driver', mtn.id);
  await repo.run(`INSERT INTO mtn_approvals (mtn_id, stage, role, approver_id, signed_name, signature, decision, reason)
    VALUES (?, 'dispatch', 'driver', ?, ?, ?, 'approved', ?)`, mtn.id, req.user.id, driver, signature, clean(req.body.reason) || 'Handed over for transit');
  // The destination can track the note in its own workshop. Only the origin shelf
  // changes on dispatch, and local catalogue IDs must never cross schemas.
  const destinations = new Map();
  for (const line of lines) {
    const loc = await location(repo, line.to_store_location_id || mtn.to_store_location_id);
    if (!loc?.workshop_id) continue;
    const ws = await repo.get('SELECT LOWER(code) AS schema FROM workshops WHERE id = ?', loc.workshop_id);
    if (!ws || ws.schema === repo.schema || !['cw', 'mtr'].includes(ws.schema)) continue;
    if (!destinations.has(ws.schema)) destinations.set(ws.schema, []);
    destinations.get(ws.schema).push({ loc, line });
  }
  for (const [schema, entries] of destinations) {
    const dest = repo.forWorkshop(schema);
    const receiveNo = `${mtn.mtn_no}/${repo.schema.toUpperCase()}`;
    const destination = entries[0].loc;
    const transferId = await dest.insert(`INSERT INTO mtn (mtn_no, txn_date, description, qty, status, chain_no,
      from_store_location_id, to_store_location_id, from_store_id, to_store_id, from_location, to_location,
      workshop_id, transferred_by, approved_by, approved_sig, approved_at, received_by, received_sig, received_at)
      VALUES (?, ?, ?, ?, 'dispatched', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    receiveNo, mtn.txn_date, mtn.description, entries.reduce((sum, entry) => sum + entry.line.qty, 0), mtn.chain_no,
    mtn.from_store_location_id, destination.id, mtn.from_store_id, destination.workshop_id, mtn.from_location,
    destination.name, destination.workshop_id, mtn.transferred_by, mtn.approved_by, mtn.approved_sig, mtn.approved_at,
    driver, signature, now);
    for (const [index, { loc, line }] of entries.entries()) {
      const sourceItem = await itemById(repo, line.store_item_id);
      const item = sourceItem && await dest.get(`SELECT id FROM store_items WHERE
        (item_no IS NOT NULL AND item_no = ?) OR (LOWER(name) = LOWER(?) AND part_number IS NOT DISTINCT FROM ?)
        ORDER BY id LIMIT 1`, sourceItem.item_no, sourceItem.name, sourceItem.part_number);
      await dest.run(`INSERT INTO mtn_lines (mtn_id, line_no, store_item_id, description, qty, unit, category, category_id,
        from_store_location_id, to_store_location_id, from_store_id, to_store_id, value)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, transferId, index + 1, item?.id || null, line.description,
      line.qty, line.unit, line.category, line.category_id, line.from_store_location_id || mtn.from_store_location_id,
      loc.id, line.from_store_id || mtn.from_store_id, loc.workshop_id, line.value);
    }
  }
  await repo.audit(req.user, 'mtn', mtn.id, 'dispatch', { status: 'dispatched', received_by: driver, lines_count: lines.length });
  return { ...ok({ ok: true, status: 'dispatched', received_by: driver, received_at: now }), event: 'stock_updated', eventData: { mtn_id: mtn.id, action: 'dispatch' } };
}));

router.post('/mtn/:id/reject', requireCap('stores.mtn.reject'), write('mtn_reject', async (repo, req, access) => {
  const mtn = await document(repo, 'mtn', req.params.id, access);
  const reason = clean(req.body?.reason);
  if (!reason) fail(400, 'A reason is required to reject');
  const actor = await signer(repo, req.user);
  const signature = clean(req.body?.signature) || actor.signature;
  await repo.run(`UPDATE mtn SET status = 'rejected', rejection_reason = ? WHERE id = ?`, reason, mtn.id);
  await repo.run(`INSERT INTO mtn_approvals (mtn_id, stage, role, approver_id, signed_name, signature, decision, reason)
    VALUES (?, 'approve', 'workshop', ?, ?, ?, 'rejected', ?)`, mtn.id, req.user.id, actor.name, signature, reason);
  await repo.audit(req.user, 'mtn', mtn.id, 'reject', { status: 'rejected' }, reason);
  return { ...ok(await document(repo, 'mtn', mtn.id, access)), event: 'stock_updated', eventData: { mtn_id: mtn.id, action: 'reject' } };
}));

router.post('/mtn/:id/receive', requireCap('stores.mtn.edit'), write('mtn_receive', async (repo, req, access) => {
  const mtn = await document(repo, 'mtn', req.params.id, access);
  const lines = await mtnLines(repo, mtn.id);
  const actor = await signer(repo, req.user);
  const recBy = clean(req.body?.received_by) || actor.name;
  const recSig = clean(req.body?.received_sig) || actor.signature;
  const desig = clean(req.body?.received_designation) || 'Transport Driver';
  const now = new Date().toISOString();
  await repo.run(`UPDATE mtn SET status = 'received', received_by = ?, received_sig = ?, received_at = ?, received_designation = ? WHERE id = ?`,
    recBy, recSig, now, desig, mtn.id);
  await repo.run(`INSERT INTO mtn_approvals (mtn_id, stage, role, approver_id, signed_name, signature, decision, reason)
    VALUES (?, 'receive', 'driver', ?, ?, ?, 'approved', ?)`, mtn.id, req.user.id, recBy, recSig, clean(req.body?.reason) || 'Transit confirmed');
  if (!mtn.receive_stock_synced_at) {
    for (const line of lines) {
      const destLoc = await storeFor(repo, req, access, line.to_store_location_id || mtn.to_store_location_id, 'receive');
      const shelf = identity(await itemById(repo, line.store_item_id), line.description, line.category);
      await move(repo, shelf, destLoc, { kind: 'in', qty: line.qty, price: line.value, date: day(),
        source: 'mtn_lines', id: line.id, ref: mtn.mtn_no, line: line.mrn_line_id });
    }
    await repo.run('UPDATE mtn SET receive_stock_synced_at = ? WHERE id = ?', now, mtn.id);
  }
  await repo.audit(req.user, 'mtn', mtn.id, 'receive', { status: 'received', received_by: recBy });
  return { ...ok({ ok: true, status: 'received', received_by: recBy, received_at: now }), event: 'stock_updated', eventData: { mtn_id: mtn.id, action: 'receive' } };
}));

router.post('/mtn/:id/accept', requireCap('stores.mtn.edit'), write('mtn_accept', async (repo, req, access) => {
  const mtn = await document(repo, 'mtn', req.params.id, access);
  const lines = await mtnLines(repo, mtn.id);
  const actor = await signer(repo, req.user);
  const accBy = clean(req.body?.accepted_by) || actor.name;
  const accSig = clean(req.body?.accepted_sig) || actor.signature;
  const desig = clean(req.body?.accepted_designation) || 'Receiving Storekeeper';
  const now = new Date().toISOString();
  await repo.run(`UPDATE mtn SET status = 'accepted', accepted_by = ?, accepted_sig = ?, accepted_at = ?, accepted_designation = ? WHERE id = ?`,
    accBy, accSig, now, desig, mtn.id);
  await repo.run(`INSERT INTO mtn_approvals (mtn_id, stage, role, approver_id, signed_name, signature, decision, reason)
    VALUES (?, 'accept', 'storekeeper', ?, ?, ?, 'approved', ?)`, mtn.id, req.user.id, accBy, accSig, clean(req.body?.reason) || 'Goods received, inspected and accepted into destination stock');
  if (!mtn.receive_stock_synced_at) {
    for (const line of lines) {
      const destLoc = await storeFor(repo, req, access, line.to_store_location_id || mtn.to_store_location_id, 'receive');
      const shelf = identity(await itemById(repo, line.store_item_id), line.description, line.category);
      await move(repo, shelf, destLoc, { kind: 'in', qty: line.qty, price: line.value, date: day(),
        source: 'mtn_lines', id: line.id, ref: mtn.mtn_no, line: line.mrn_line_id });
    }
    await repo.run('UPDATE mtn SET receive_stock_synced_at = ? WHERE id = ?', now, mtn.id);
  }
  const discrepancies = await repo.all('SELECT * FROM delivery_discrepancies WHERE mtn_id = ? ORDER BY id DESC', mtn.id);
  await repo.audit(req.user, 'mtn', mtn.id, 'accept', { status: 'accepted', accepted_by: accBy });
  return { ...ok({ ok: true, status: 'accepted', accepted_by: accBy, accepted_at: now, discrepancies }), event: 'stock_updated', eventData: { mtn_id: mtn.id, action: 'accept' } };
}));

// ---- Evidence Photos (MRN lines & GRN receipts, PG parity) ----
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const appConfig = require('../config');

function decodeEvidenceData(body = {}) {
  const raw = body.data_url || body.dataUrl || body.photo || body.file || body.base64 || '';
  if (!raw || typeof raw !== 'string') return null;
  const m = /^data:([a-zA-Z0-9.+/-]*);base64,(.+)$/i.exec(raw.trim());
  const mime = (m && m[1]) || body.mime_type || body.mimeType || 'image/jpeg';
  const b64 = m ? m[2] : raw.trim();
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length || buf.length > 15 * 1024 * 1024) return null;
  const extMap = { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'application/pdf': 'pdf' };
  const ext = extMap[mime.toLowerCase()] || path.extname(body.filename || body.file_name || '').replace(/^\./, '') || 'jpg';
  return { buffer: buf, mime, ext, fileName: clean(body.filename || body.file_name) || `evidence.${ext}` };
}

function enrichEvidenceRow(r) {
  if (!r) return null;
  const mime = String(r.mime_type || '').toLowerCase();
  const fname = String(r.file_name || '');
  const isPdf = mime === 'application/pdf' || fname.toLowerCase().endsWith('.pdf');
  const isImage = mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp)$/i.test(fname);
  const rel = String(r.file_path || '').replace(/^\/?uploads[\\/]/, '').replace(/^\/+/, '');
  const uploadBase = path.resolve(appConfig.uploadDir);
  const abs = rel ? path.resolve(uploadBase, rel) : '';
  const existsOnDisk = Boolean(abs && (abs === uploadBase || abs.startsWith(uploadBase + path.sep)) && fs.existsSync(abs));
  return {
    ...r,
    id: r.id != null ? Number(r.id) : r.id,
    entity_id: r.entity_id != null ? Number(r.entity_id) : r.entity_id,
    file_size: r.file_size != null ? Number(r.file_size) : 0,
    is_pdf: isPdf,
    is_image: isImage,
    exists_on_disk: existsOnDisk,
    url: r.url || `/api/stores/evidence-photos/${r.id}/raw`,
  };
}

async function listEvidencePhotos(repo, entityType, entityId) {
  const eType = String(entityType || '').trim().toLowerCase();
  const eId = Number(entityId);
  if (!eId) return [];
  const rows = (await repo.all(
    `SELECT p.*, COALESCE(u.full_name, u.username) AS uploaded_by_name
       FROM line_evidence_photos p
       LEFT JOIN core.users u ON u.id = p.uploaded_by
      WHERE p.entity_type = ? AND p.entity_id = ?
      ORDER BY p.id ASC`,
    eType, eId
  )).map(enrichEvidenceRow);

  if (eType === 'grn') {
    const grn = await repo.get('SELECT id, mrn_line_id FROM grn WHERE id = ?', eId);
    if (grn && grn.mrn_line_id) {
      const mInvoices = await repo.all(
        `SELECT i.id, i.mrn_line_id, i.seq, i.image, i.note, i.uploaded_by, i.uploaded_at,
                COALESCE(u.full_name, u.username) AS uploaded_by_name
           FROM mrn_line_invoices i
           LEFT JOIN core.users u ON u.id = i.uploaded_by
          WHERE i.mrn_line_id = ?
          ORDER BY i.seq, i.id`,
        Number(grn.mrn_line_id)
      ).catch(() => []);
      for (const inv of mInvoices) {
        rows.push({
          id: `mrn_inv_${inv.id}`,
          entity_type: 'mrn_line_invoice',
          entity_id: Number(inv.mrn_line_id),
          source: 'mrn_line_invoice',
          kind: 'invoice',
          file_path: null,
          file_name: `Purchasing Invoice #${(Number(inv.seq) || 0) + 1}.jpg`,
          mime_type: 'image/jpeg',
          file_size: inv.image ? Math.round((String(inv.image).length * 3) / 4) : 0,
          caption: inv.note || 'Uploaded by Purchasing Officer',
          uploaded_by: inv.uploaded_by,
          uploaded_at: inv.uploaded_at,
          uploaded_by_name: inv.uploaded_by_name || 'Purchasing',
          is_pdf: false,
          is_image: true,
          is_purchasing_invoice: true,
          exists_on_disk: true,
          url: inv.image,
        });
      }
    }
  }
  return rows;
}

async function addEvidencePhoto(repo, req, entityType, entityId) {
  const decoded = decodeEvidenceData(req.body || {});
  if (!decoded) fail(400, 'Valid photo/document base64 payload required');
  const safeName = decoded.fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  const stored = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}_${safeName}`;
  const relPath = `evidence/${entityType}/${entityId}/${stored}`;
  const absPath = path.resolve(appConfig.uploadDir, relPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, decoded.buffer);
  const id = await repo.insert(
    `INSERT INTO line_evidence_photos (entity_type, entity_id, kind, file_path, file_name, mime_type, file_size, caption, uploaded_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    entityType, Number(entityId), clean(req.body?.kind) || 'general', relPath, safeName,
    decoded.mime, decoded.buffer.length, clean(req.body?.caption), req.user ? req.user.id : null
  );
  const row = await repo.get(
    `SELECT p.*, COALESCE(u.full_name, u.username) AS uploaded_by_name
       FROM line_evidence_photos p
       LEFT JOIN core.users u ON u.id = p.uploaded_by
      WHERE p.id = ?`,
    id
  );
  return enrichEvidenceRow(row);
}

router.get(['/mrn-lines/:id/photos', '/mrn/line/:id/photos'], read((repo, req) => listEvidencePhotos(repo, 'mrn_line', req.params.id)));
router.post(['/mrn-lines/:id/photos', '/mrn/line/:id/photos'], write('mrn_line_photo', async (repo, req) => {
  const photo = await addEvidencePhoto(repo, req, 'mrn_line', idOf(req.params.id));
  return created(photo);
}));
router.delete(['/mrn-lines/:id/photos/:photoId', '/mrn/line/:id/photos/:photoId'], write('mrn_line_photo_del', async (repo, req) => {
  const p = await repo.get('SELECT * FROM line_evidence_photos WHERE id = ? AND entity_type = \'mrn_line\' AND entity_id = ?', idOf(req.params.photoId), idOf(req.params.id));
  if (!p) fail(404, 'Photo not found');
  await repo.run('DELETE FROM line_evidence_photos WHERE id = ?', p.id);
  return ok({ ok: true, deleted_id: p.id });
}));
router.get('/grn/:id/photos', read((repo, req) => listEvidencePhotos(repo, 'grn', req.params.id)));
router.post('/grn/:id/photos', write('grn_photo', async (repo, req) => {
  const photo = await addEvidencePhoto(repo, req, 'grn', idOf(req.params.id));
  return created(photo);
}));
router.delete('/grn/:id/photos/:photoId', write('grn_photo_del', async (repo, req) => {
  const p = await repo.get('SELECT * FROM line_evidence_photos WHERE id = ? AND entity_type = \'grn\' AND entity_id = ?', idOf(req.params.photoId), idOf(req.params.id));
  if (!p) fail(404, 'Photo not found');
  await repo.run('DELETE FROM line_evidence_photos WHERE id = ?', p.id);
  return ok({ ok: true, deleted_id: p.id });
}));
router.get('/evidence-photos/:photoId/raw', asyncHandler(async (req, res) => {
  const repo = await storesRepo.forUser(req.user);
  const p = await repo.get('SELECT * FROM line_evidence_photos WHERE id = ?', idOf(req.params.photoId));
  if (!p || !p.file_path) return res.status(404).json({ error: 'Photo not found' });
  const uploadBase = path.resolve(appConfig.uploadDir);
  const rel = String(p.file_path).replace(/^\/?uploads[\\/]/, '').replace(/^\/+/, '');
  const abs = path.resolve(uploadBase, rel);
  if (!abs.startsWith(uploadBase + path.sep) || !fs.existsSync(abs)) {
    return res.status(404).json({ error: 'File missing on disk' });
  }
  const ext = path.extname(abs).toLowerCase();
  const safeName = String(p.file_name || path.basename(abs) || 'document').replace(/[^a-zA-Z0-9._-]/g, '_');
  const disp = req.query.download === '1' ? 'attachment' : 'inline';
  const mime = p.mime_type || (ext === '.pdf' ? 'application/pdf' : 'application/octet-stream');
  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Disposition', `${disp}; filename="${safeName}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'private, max-age=86400');
  if (ext !== '.pdf' && mime !== 'application/pdf') {
    res.setHeader('Content-Security-Policy', 'sandbox');
  }
  return res.sendFile(abs, (err) => {
    if (err && !res.headersSent) {
      res.status(err.statusCode || 404).json({ error: 'Unable to read file from storage' });
    }
  });
}));

// ---- Stores Excel Exports (PostgreSQL) -------------------------------------
const { sendXlsx } = require('../lib/export');

router.get('/export/catalogue.xlsx', asyncHandler(async (req, res) => {
  const repo = await storesRepo.forUser(req.user);
  const rows = await repo.all(`
    SELECT item_no, name, category, catalogue_kind, part_number, unit,
           COALESCE(balance, 0)::double precision AS balance,
           COALESCE(unit_cost, 0)::double precision AS unit_cost
      FROM store_items
     ORDER BY item_no ASC NULLS LAST, name ASC
     LIMIT 5000
  `);
  return sendXlsx(res, 'stores-catalogue.xlsx', [{
    name: 'Catalogue',
    columns: [
      { header: 'Item No', key: 'item_no', width: 16 },
      { header: 'Name', key: 'name', width: 32 },
      { header: 'Category', key: 'category', width: 20 },
      { header: 'Kind', key: 'catalogue_kind', width: 14 },
      { header: 'Part Number', key: 'part_number', width: 18 },
      { header: 'Unit', key: 'unit', width: 10 },
      { header: 'Balance', key: 'balance', width: 12 },
      { header: 'Unit Cost', key: 'unit_cost', width: 14 },
    ],
    rows,
  }]);
}));

router.get('/export/mrn.xlsx', asyncHandler(async (req, res) => {
  const repo = await storesRepo.forUser(req.user);
  const rows = await repo.all(`
    SELECT m.mrn_no, CAST(m.req_date AS TEXT) AS req_date, m.requested_by, m.approval_status, m.status,
           a.code AS asset_code, j.job_no
      FROM mrn m
      LEFT JOIN core.assets a ON a.id = m.asset_id
      LEFT JOIN job_cards j ON j.id = m.job_id
     ORDER BY m.id DESC
     LIMIT 2000
  `);
  return sendXlsx(res, 'stores-mrn.xlsx', [{
    name: 'MRN Register',
    columns: [
      { header: 'MRN No', key: 'mrn_no', width: 18 },
      { header: 'Date', key: 'req_date', width: 14 },
      { header: 'Requested By', key: 'requested_by', width: 20 },
      { header: 'Approval', key: 'approval_status', width: 14 },
      { header: 'Status', key: 'status', width: 14 },
      { header: 'Asset', key: 'asset_code', width: 16 },
      { header: 'Job No', key: 'job_no', width: 16 },
    ],
    rows,
  }]);
}));

router.get('/flow/export.xlsx', asyncHandler(async (req, res) => {
  const repo = await storesRepo.forUser(req.user);
  const rows = await repo.all(`
    SELECT m.mrn_no, CAST(m.req_date AS TEXT) AS req_date, m.approval_status, m.status,
           ml.description, ml.qty, COALESCE(ml.qty_received, 0) AS qty_received, ml.unit
      FROM mrn_lines ml
      JOIN mrn m ON m.id = ml.mrn_id
     WHERE COALESCE(ml.is_cancelled, FALSE) = FALSE
     ORDER BY m.id DESC, ml.id DESC
     LIMIT 2000
  `);
  return sendXlsx(res, 'stores-flow.xlsx', [{
    name: 'Stores Flow',
    columns: [
      { header: 'MRN No', key: 'mrn_no', width: 18 },
      { header: 'Date', key: 'req_date', width: 14 },
      { header: 'Approval', key: 'approval_status', width: 14 },
      { header: 'Status', key: 'status', width: 14 },
      { header: 'Description', key: 'description', width: 32 },
      { header: 'Qty', key: 'qty', width: 10 },
      { header: 'Received', key: 'qty_received', width: 12 },
      { header: 'Unit', key: 'unit', width: 10 },
    ],
    rows,
  }]);
}));

router.get('/pending/export.xlsx', asyncHandler(async (req, res) => {
  const repo = await storesRepo.forUser(req.user);
  const rows = await repo.all(`
    SELECT m.mrn_no, CAST(m.req_date AS TEXT) AS req_date, ml.description, ml.qty,
           COALESCE(ml.qty_received, 0) AS qty_received, ml.unit, ml.category
      FROM mrn_lines ml
      JOIN mrn m ON m.id = ml.mrn_id
     WHERE COALESCE(ml.is_cancelled, FALSE) = FALSE
       AND COALESCE(ml.qty_received, 0) < COALESCE(ml.qty, 0) - 0.001
     ORDER BY m.req_date DESC, ml.id DESC
     LIMIT 2000
  `);
  return sendXlsx(res, 'stores-pending.xlsx', [{
    name: 'Pending Parts',
    columns: [
      { header: 'MRN No', key: 'mrn_no', width: 18 },
      { header: 'Date', key: 'req_date', width: 14 },
      { header: 'Description', key: 'description', width: 32 },
      { header: 'Qty', key: 'qty', width: 10 },
      { header: 'Received', key: 'qty_received', width: 12 },
      { header: 'Unit', key: 'unit', width: 10 },
      { header: 'Category', key: 'category', width: 18 },
    ],
    rows,
  }]);
}));

router.get('/awaiting-price/export.xlsx', asyncHandler(async (req, res) => {
  const repo = await storesRepo.forUser(req.user);
  const rows = await repo.all(`
    SELECT grn_no, CAST(COALESCE(delivery_date, grn_date) AS TEXT) AS delivery_date,
           description, qty, unit, supplier
      FROM grn
     WHERE unit_price IS NULL
     ORDER BY id DESC
     LIMIT 2000
  `);
  return sendXlsx(res, 'stores-awaiting-price.xlsx', [{
    name: 'Awaiting Price',
    columns: [
      { header: 'GRN No', key: 'grn_no', width: 18 },
      { header: 'Date', key: 'delivery_date', width: 14 },
      { header: 'Description', key: 'description', width: 32 },
      { header: 'Qty', key: 'qty', width: 10 },
      { header: 'Unit', key: 'unit', width: 10 },
      { header: 'Supplier', key: 'supplier', width: 22 },
    ],
    rows,
  }]);
}));

module.exports = router;
