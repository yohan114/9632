'use strict';

const router = require('express').Router();
const { formatDateOnly } = require('../db/adapter');
const storesRepo = require('../db/repos/storesRepo');
const { rethrowIfPgSqlError } = require('../db/repos/pgErrorGuard');
const { asyncHandler, require_, toInt } = require('../lib/http');
const { requireAuth, requireCap, hasCap } = require('../lib/auth');
const { isAdmin } = require('../lib/access_rules');
const jobstate = require('../lib/jobstate');
const emitter = require('../lib/emitter');
const scope = require('../lib/scope');
const { diffDays, classifyDelayBand } = require('../lib/request_delay_report');
const ItemMasterService = require('../services/inventory/ItemMasterService');
const StockLedgerService = require('../services/inventory/StockLedgerService');
const ValuationService = require('../services/inventory/ValuationService');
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
async function askedGrnStore(repo, req, access) {
  const explicitQuery = idOf(req.query.store_location_id || req.query.physical_store_id);
  if (explicitQuery) return explicitQuery;
  const hdr = idOf(req.headers['x-store-location-id']);
  if (!hdr) return null;
  if (access.global) {
    const loc = await location(repo, hdr);
    if (loc && loc.store_type === 'MAIN_STORE') return null;
  }
  return hdr;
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
  const hasStoreId = ids.some(Boolean);
  if (!access.global && (hasStoreId ? !ids.some((sid) => sid && access.can(sid)) : !access.ids.length)) {
    fail(403, 'Tenancy boundary violation: document belongs to another store');
  }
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

function assertNotSelfLabel(user, actor, label, action) {
  if (!label || isAdmin(user)) return;
  const norm = String(label).trim().toLowerCase();
  if (!norm) return;
  const selfNames = [
    user?.username,
    user?.fullName,
    user?.full_name,
    actor?.name,
    actor?.actingFor?.username,
    actor?.actingFor?.full_name,
  ]
    .filter(Boolean)
    .map((v) => String(v).trim().toLowerCase());
  if (selfNames.includes(norm)) {
    fail(403, `Someone other than the person who raised this request must ${action} it.`, { own_request: true });
  }
}

async function assertMinStoreAccess(repo, access, note) {
  if (access.global) return;
  const rows = await repo.all(
    'SELECT DISTINCT physical_store_id FROM issues WHERE (min_id = ? OR min_no = ?) AND physical_store_id IS NOT NULL',
    note.id, note.min_no || ''
  );
  if (!rows.length) return;
  const allowed = rows.every((r) => access.can(Number(r.physical_store_id), 'view'));
  if (!allowed) fail(403, 'Tenancy boundary violation: document belongs to another store');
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
  const catPrefix = clean(req.body?.category_prefix) ? clean(req.body.category_prefix).toUpperCase() : null;
  const oemPns = req.body?.oem_part_numbers !== undefined ? (clean(req.body.oem_part_numbers) || null) : undefined;
  const nowIso = new Date().toISOString();
  let row = await repo.get('SELECT * FROM core.stock_items WHERE id = ?', id);
  if (row) {
    const dup = await repo.get('SELECT id, name FROM core.stock_items WHERE part_number_norm = ? AND id <> ? LIMIT 1', pnNorm, id);
    if (dup) fail(409, `Part number "${pn}" is already assigned to "${dup.name}"`);
    await repo.run(
      `UPDATE core.stock_items
          SET part_number = ?,
              part_number_norm = ?,
              category_prefix = COALESCE(?, category_prefix),
              oem_part_numbers = CASE WHEN ? THEN ? ELSE oem_part_numbers END,
              updated_at = ?
        WHERE id = ?`,
      pn, pnNorm, catPrefix, oemPns !== undefined, oemPns !== undefined ? oemPns : null, nowIso, id
    );
    await repo.run(
      `UPDATE mrn_lines
          SET part_number = ?,
              mapping_status = CASE WHEN COALESCE(mapping_status, 'PENDING_MAPPING') = 'NON_STOCK' THEN mapping_status ELSE 'MAPPED' END
        WHERE stock_item_id = ?`,
      pn, id
    );
    await repo.run(
      `UPDATE grn
          SET part_number = ?,
              mapping_status = CASE WHEN COALESCE(mapping_status, 'PENDING_MAPPING') = 'NON_STOCK' THEN mapping_status ELSE 'MAPPED' END
        WHERE stock_item_id = ?`,
      pn, id
    );
    row = await repo.get('SELECT * FROM core.stock_items WHERE id = ?', id);
  } else {
    const si = await itemById(repo, id);
    if (!si) fail(404, 'Stock item not found');
    const dup = await repo.get('SELECT id FROM store_items WHERE LOWER(part_number) = LOWER(?) AND id <> ?', pn, id);
    if (dup) fail(409, `Part number "${pn}" is already assigned to another store item`);
    await repo.run('UPDATE store_items SET part_number = ? WHERE id = ?', pn, id);
    row = await itemById(repo, id);
  }
  await repo.audit(req.user, 'stock_item', id, 'assign_part_number', { part_number: pn, category_prefix: catPrefix });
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

router.get('/grn/counts', read(async (repo, req, access) => {
  const filter = storeFilter(access, await askedGrnStore(repo, req, access), 'g.physical_store_id');
  const where = filter.sql !== 'TRUE' ? `WHERE ${filter.sql}` : '';
  const st = "COALESCE(g.status, gv.status, 'pending_approval')";
  const r = await repo.get(`
    SELECT COUNT(*)::int AS "all",
           COALESCE(SUM(CASE WHEN (${st} = 'pending_approval' OR g.unit_price IS NULL) AND ${st} <> 'rejected' THEN 1 ELSE 0 END), 0)::int AS all_todo,
           COALESCE(SUM(CASE WHEN g.unit_price IS NULL AND ${st} <> 'rejected' THEN 1 ELSE 0 END), 0)::int AS to_price,
           COALESCE(SUM(CASE WHEN g.unit_price IS NOT NULL AND ${st} = 'pending_approval' THEN 1 ELSE 0 END), 0)::int AS to_approve,
           COALESCE(SUM(CASE WHEN ${st} = 'approved' THEN 1 ELSE 0 END), 0)::int AS approved,
           COALESCE(SUM(CASE WHEN ${st} = 'rejected' THEN 1 ELSE 0 END), 0)::int AS rejected
      FROM grn g
      LEFT JOIN grn_vouchers gv ON gv.id = g.voucher_id
      ${where}
  `, ...filter.args) || {};
  return {
    all: Number(r.all || 0),
    all_todo: Number(r.all_todo || 0),
    to_approve: Number(r.to_approve || 0),
    to_price: Number(r.to_price || 0),
    approved: Number(r.approved || 0),
    rejected: Number(r.rejected || 0),
  };
}));

router.get('/grn/awaiting-count', read(async (repo) => {
  const [bySource, totalGrn, awaitingGrn] = await Promise.all([
    repo.all(`
      SELECT COALESCE(g.purchase_source_norm, g.purchase_source, '(unset)') AS source, COUNT(*)::int AS awaiting
        FROM grn g
       WHERE g.unit_price IS NULL AND COALESCE(g.status, 'received') <> 'rejected'
       GROUP BY 1 ORDER BY awaiting DESC
    `),
    repo.get('SELECT COUNT(*)::int AS c FROM grn'),
    repo.get(`
      SELECT COUNT(*)::int AS c
        FROM mrn_lines ml JOIN mrn m ON m.id = ml.mrn_id
       WHERE COALESCE(m.approval_status, '') <> 'rejected' AND COALESCE(ml.is_cancelled, FALSE) IS NOT TRUE
         AND COALESCE(ml.qty_received, 0) < COALESCE(ml.qty, 0) - 0.001
    `),
  ]);
  const awaiting = bySource.reduce((s, r) => s + Number(r.awaiting || 0), 0);
  return {
    awaiting,
    total: Number(totalGrn?.c || 0),
    awaiting_grn: Number(awaitingGrn?.c || 0),
    by_source: bySource.map((r) => ({ source: r.source, awaiting: Number(r.awaiting || 0), count: Number(r.awaiting || 0) })),
  };
}));

router.get('/awaiting-grn', read(async (repo, req) => {
  const clauses = [
    "COALESCE(m.approval_status, '') <> 'rejected'",
    'COALESCE(ml.is_cancelled, FALSE) IS NOT TRUE',
    'COALESCE(ml.qty_received, 0) < COALESCE(ml.qty, 0) - 0.001',
  ];
  const params = [];
  if (req.query.source && purchaseSources.includes(req.query.source)) {
    clauses.push('COALESCE(ml.purchase_source, m.purchase_source) = ?');
    params.push(String(req.query.source));
  }
  const q = clean(req.query.q);
  if (q) {
    const like = `%${q}%`;
    clauses.push("(COALESCE(m.mrn_no,'') ILIKE ? OR COALESCE(ml.description,'') ILIKE ? OR COALESCE(a.code,'') ILIKE ? OR COALESCE(a.registration,'') ILIKE ? OR COALESCE(j.job_no,'') ILIKE ?)");
    params.push(like, like, like, like, like);
  }
  return repo.all(`
    SELECT ml.id, ml.mrn_id, m.mrn_no, m.req_date, m.requested_by, ml.description, ml.qty,
           COALESCE(ml.qty_received, 0) AS qty_received, ml.unit, ml.category,
           COALESCE(ml.purchase_source, m.purchase_source) AS purchase_source,
           a.code AS asset_code, a.registration AS asset_reg, j.job_no
      FROM mrn_lines ml
      JOIN mrn m ON m.id = ml.mrn_id
      LEFT JOIN core.assets a ON a.id = m.asset_id
      LEFT JOIN job_cards j ON j.id = m.job_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY m.req_date DESC, ml.id DESC
     LIMIT ?
  `, ...params, limitOf(req));
}));

router.get('/awaiting-price', read(async (repo, req, access) => {
  const filter = storeFilter(access, await askedGrnStore(repo, req, access), 'g.physical_store_id');
  const clauses = ['(g.unit_price IS NULL OR g.unit_price <= 0)', "COALESCE(g.status, 'pending_approval') <> 'rejected'"];
  const params = [];
  if (filter.sql !== 'TRUE') { clauses.push(filter.sql); params.push(...filter.args); }
  const src = req.query.source;
  if (src === 'unsourced') {
    clauses.push('COALESCE(g.purchase_source_norm, g.purchase_source, ml.purchase_source, m.purchase_source) IS NULL');
  } else if (src && purchaseSources.includes(src)) {
    clauses.push('COALESCE(g.purchase_source_norm, g.purchase_source, ml.purchase_source, m.purchase_source) = ?');
    params.push(String(src));
  }
  const q = clean(req.query.q);
  if (q) {
    const like = `%${q}%`;
    clauses.push(`(COALESCE(g.grn_no,'') ILIKE ? OR COALESCE(g.description,'') ILIKE ? OR COALESCE(g.supplier,'') ILIKE ?
      OR COALESCE(g.invoice_no,'') ILIKE ? OR COALESCE(g.part_number,'') ILIKE ? OR COALESCE(g.received_part_no,'') ILIKE ?
      OR COALESCE(m.mrn_no,'') ILIKE ? OR COALESCE(a.code,'') ILIKE ? OR COALESCE(a.registration,'') ILIKE ? OR COALESCE(j.job_no,'') ILIKE ?)`);
    for (let i = 0; i < 10; i++) params.push(like);
  }
  return repo.all(`
    SELECT g.id, g.grn_no, g.grn_date, g.mrn_id, g.mrn_line_id, g.store_item_id,
           g.description, g.received_part_no, g.qty, g.unit, g.supplier,
           g.invoice_no, g.invoice_date, g.delivery_date, g.purchase_source,
           COALESCE(g.purchase_source_norm, g.purchase_source, ml.purchase_source, m.purchase_source) AS source,
           ml.category, m.mrn_no, m.req_date, a.code AS asset_code, a.registration AS asset_reg, j.job_no,
           ((SELECT COUNT(*)::int FROM line_evidence_photos p WHERE p.entity_type = 'grn' AND p.entity_id = g.id)
            + CASE WHEN g.mrn_line_id IS NOT NULL THEN (SELECT COUNT(*)::int FROM mrn_line_invoices i WHERE i.mrn_line_id = g.mrn_line_id) ELSE 0 END) AS attachment_count
      FROM grn g
      LEFT JOIN mrn m ON m.id = g.mrn_id
      LEFT JOIN mrn_lines ml ON ml.id = g.mrn_line_id
      LEFT JOIN core.assets a ON a.id = m.asset_id
      LEFT JOIN job_cards j ON j.id = m.job_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY g.id DESC
     LIMIT ?
  `, ...params, limitOf(req));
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
  const status = String(req.query.status || '').trim().toLowerCase();
  let where = '';
  const args = [];
  if (status === 'open') {
    where = "WHERE cs.status IN ('counting', 'submitted')";
  } else if (status && status !== 'all') {
    where = 'WHERE cs.status = ?';
    args.push(status);
  }
  const sessions = await repo.all(`
    SELECT cs.*, w.name AS store_name, w.code AS store_code,
           COALESCE(u1.full_name, u1.username) AS started_by_name,
           COALESCE(u2.full_name, u2.username) AS submitted_by_name,
           COALESCE(u3.full_name, u3.username) AS decided_by_name
      FROM count_sessions cs
      LEFT JOIN core.workshops w ON w.id = cs.store_id
      LEFT JOIN core.users u1 ON u1.id = cs.started_by
      LEFT JOIN core.users u2 ON u2.id = cs.submitted_by
      LEFT JOIN core.users u3 ON u3.id = cs.decided_by
      ${where}
     ORDER BY cs.id DESC
     LIMIT ?
  `, ...args, limitOf(req));
  if (!sessions.length) return [];
  const sids = sessions.map((s) => Number(s.id)).filter(Boolean);
  const allLines = await repo.all(
    `SELECT session_id, item_name, book_start, book_at_count, counted_qty, unit_price
       FROM count_lines
      WHERE session_id IN (${marks(sids)})
      ORDER BY id ASC`,
    ...sids
  );
  const bySid = new Map();
  for (const l of allLines) {
    const k = Number(l.session_id);
    if (!bySid.has(k)) bySid.set(k, []);
    bySid.get(k).push(l);
  }
  return sessions.map((s) => {
    const ls = bySid.get(Number(s.id)) || [];
    let counted = 0, differ = 0, unpriced = 0, overVal = 0, shortVal = 0;
    for (const l of ls) {
      if (l.counted_qty == null) continue;
      counted++;
      const book = l.book_at_count != null ? Number(l.book_at_count) : Number(l.book_start || 0);
      const diff = Math.round((Number(l.counted_qty) - book) * 1000) / 1000;
      if (Math.abs(diff) > 0.0005) {
        differ++;
        if (l.unit_price == null) {
          unpriced++;
        } else {
          const val = Math.round(diff * Number(l.unit_price) * 100) / 100;
          if (val > 0) overVal += val;
          else shortVal += val;
        }
      }
    }
    overVal = Math.round(overVal * 100) / 100;
    shortVal = Math.round(shortVal * 100) / 100;
    return {
      ...s,
      item_name: ls[0]?.item_name || null,
      totals: {
        lines: ls.length,
        counted,
        differ,
        unpriced,
        over_value: overVal,
        short_value: shortVal,
        net_value: Math.round((overVal + shortVal) * 100) / 100,
      },
    };
  });
}));

router.get('/discrepancies', read(async (repo, req) => {
  const status = String(req.query.status || '').trim();
  const where = status ? 'WHERE status = ?' : '';
  const args = status ? [status] : [];
  return repo.all(`SELECT * FROM delivery_discrepancies ${where} ORDER BY id DESC LIMIT ?`, ...args, limitOf(req));
}));

router.get('/disposals', read(async (repo, req) => {
  const status = String(req.query.status || '').trim().toLowerCase();
  const where = status && status !== 'all' ? 'WHERE d.status = ?' : '';
  const args = status && status !== 'all' ? [status] : [];
  return repo.all(`
    SELECT d.*,
           w.name AS store_name,
           COALESCE(u1.full_name, u1.username) AS created_by_name,
           COALESCE(u2.full_name, u2.username) AS decided_by_name,
           COALESCE((SELECT COUNT(*)::int FROM disposal_lines dl WHERE dl.disposal_id = d.id), 0) AS lines,
           COALESCE((SELECT SUM(CASE WHEN dl.kind = 'waste_oil' THEN dl.qty ELSE 0 END)::double precision FROM disposal_lines dl WHERE dl.disposal_id = d.id), 0) AS waste_oil_litres
      FROM disposals d
      LEFT JOIN core.workshops w ON w.id = d.store_id
      LEFT JOIN core.users u1 ON u1.id = d.created_by
      LEFT JOIN core.users u2 ON u2.id = d.decided_by
      ${where}
     ORDER BY d.id DESC
     LIMIT ?
  `, ...args, limitOf(req));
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
  const outer = [];
  const params = [];
  const src = req.query.source;
  if (src === 'unsourced') outer.push('source IS NULL');
  else if (src && purchaseSources.includes(src)) { outer.push('source = ?'); params.push(String(src)); }
  if (req.query.status === 'partial') outer.push("status = 'partial'");
  else if (req.query.status === 'not_received') outer.push("status = 'not_received'");
  const q = clean(req.query.q);
  if (q) {
    const like = `%${q}%`;
    outer.push("(COALESCE(mrn_no,'') ILIKE ? OR COALESCE(description,'') ILIKE ? OR COALESCE(asset_code,'') ILIKE ? OR COALESCE(asset_reg,'') ILIKE ? OR COALESCE(job_no,'') ILIKE ? OR COALESCE(supplier,'') ILIKE ?)");
    params.push(like, like, like, like, like, like);
  }
  const where = outer.length ? `WHERE ${outer.join(' AND ')}` : '';
  return repo.all(`
    SELECT * FROM (
      SELECT ml.id, ml.mrn_id, m.mrn_no, m.req_date, m.requested_by, m.approval_status, m.status AS mrn_status,
             ml.description, ml.qty, ml.qty AS ordered,
             COALESCE(ml.qty_received, 0) AS qty_received, COALESCE(ml.qty_received, 0) AS received,
             GREATEST(0, COALESCE(ml.qty, 0) - COALESCE(ml.qty_received, 0)) AS pending,
             ml.unit, ml.category, ml.supply_route,
             CASE WHEN COALESCE(ml.qty_received, 0) > 0 THEN 'partial' ELSE 'not_received' END AS status,
             COALESCE((SELECT COALESCE(g.purchase_source_norm, g.purchase_source) FROM grn g WHERE g.mrn_line_id = ml.id AND COALESCE(g.purchase_source_norm, g.purchase_source) IS NOT NULL LIMIT 1), ml.purchase_source, m.purchase_source) AS source,
             (SELECT g.supplier FROM grn g WHERE g.mrn_line_id = ml.id AND g.supplier IS NOT NULL LIMIT 1) AS supplier,
             (SELECT MIN(COALESCE(g.delivery_date, g.grn_date)) FROM grn g WHERE g.mrn_line_id = ml.id AND COALESCE(g.qty, 0) > 0) AS first_received,
             (SELECT MAX(COALESCE(g.delivery_date, g.grn_date)) FROM grn g WHERE g.mrn_line_id = ml.id AND COALESCE(g.qty, 0) > 0) AS last_received,
             a.code AS asset_code, a.registration AS asset_reg, j.job_no
        FROM mrn_lines ml
        JOIN mrn m ON m.id = ml.mrn_id
        LEFT JOIN core.assets a ON a.id = m.asset_id
        LEFT JOIN job_cards j ON j.id = m.job_id
       WHERE COALESCE(ml.is_cancelled, FALSE) IS NOT TRUE
         AND COALESCE(m.approval_status, '') <> 'rejected' AND COALESCE(m.status, '') NOT IN ('closed','cancelled')
         AND COALESCE(ml.qty_received, 0) < COALESCE(ml.qty, 0) - 0.001
    ) sub
    ${where}
    ORDER BY req_date DESC, id DESC
    LIMIT ?
  `, ...params, limitOf(req));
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

async function resolveStockViewScope(repo, req, access) {
  const allStores = await repo.all(
    'SELECT id, code, name, store_type, workshop_id FROM core.store_locations WHERE COALESCE(active, TRUE) = TRUE ORDER BY id'
  );
  const allowedStores = access.global
    ? allStores
    : allStores.filter((s) => access.ids.includes(Number(s.id)));

  const raw = req.query.store_id ?? req.query.store_location_id ?? req.query.physical_store_id;
  const rawStr = raw == null ? '' : String(raw).trim();
  if (rawStr && rawStr.toLowerCase() !== 'all') {
    const reqStoreId = idOf(rawStr);
    if (!reqStoreId) fail(400, 'Invalid store_id');
    access.assert(reqStoreId, 'view');
    const store = allStores.find((s) => Number(s.id) === reqStoreId) || null;
    if (!store) fail(404, 'Store location not found');
    return {
      storeIds: [reqStoreId],
      store,
      stores: allowedStores,
      fixed: !access.global && allowedStores.length <= 1,
      multi: allowedStores.length > 1,
    };
  }

  if (access.global) {
    return {
      storeIds: null,
      store: null,
      stores: allStores,
      fixed: false,
      multi: allStores.length > 1,
    };
  }
  if (allowedStores.length === 1) {
    return {
      storeIds: [Number(allowedStores[0].id)],
      store: allowedStores[0],
      stores: allowedStores,
      fixed: true,
      multi: false,
    };
  }
  return {
    storeIds: allowedStores.map((s) => Number(s.id)),
    store: null,
    stores: allowedStores,
    fixed: false,
    multi: allowedStores.length > 1,
  };
}

router.get('/stock/summary', read(async (repo, req, access) => {
  if (ValuationService.isCanonicalValuationEnabled()) {
    const view = await resolveStockViewScope(repo, req, access);
    const val = await ValuationService.getValuationSummary(repo.coreDb(), { storeIds: view.storeIds });
    return val.sections.map((b) => ({
      section: b.section,
      items: b.items,
      total_qty: b.total_qty,
      value: b.value,
      negative_exposure_value: b.negative_exposure_value,
      negative_item_count: b.negative_item_count,
      mode: 'canonical',
      cutover: null,
    }));
  }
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

router.get('/stock/overview', read(async (repo, req, access) => {
  if (ValuationService.isCanonicalValuationEnabled()) {
    const view = await resolveStockViewScope(repo, req, access);
    const [val, workshops, countRow] = await Promise.all([
      ValuationService.getValuationSummary(repo.coreDb(), { storeIds: view.storeIds }),
      repo.all('SELECT id, code, name, is_default FROM core.workshops WHERE COALESCE(active, TRUE) = TRUE ORDER BY id'),
      repo.get(`SELECT COALESCE(SUM(CASE WHEN status = 'counting' THEN 1 ELSE 0 END), 0)::int AS counting,
                       COALESCE(SUM(CASE WHEN status = 'submitted' THEN 1 ELSE 0 END), 0)::int AS submitted FROM count_sessions`),
    ]);
    const home = workshops.find((w) => w.is_default) || workshops[0] || { id: 1, code: 'CW', name: 'Central Workshop' };
    return {
      can: {
        approve: isAdmin(req.user) || hasCap(req.user, 'stores.counts.approve', 'stores.count.approve'),
        count: isAdmin(req.user) || hasCap(req.user, 'stores.counts.edit', 'stores.count'),
        levels: isAdmin(req.user) || hasCap(req.user, 'stores.items.edit', 'stores.stock.levels'),
      },
      counts: { counting: Number(countRow?.counting || 0), submitted: Number(countRow?.submitted || 0) },
      home: { id: Number(home.id), code: home.code, name: home.name },
      kinds: val.sections.map((b) => ({
        kind: b.section,
        section: b.section,
        count: b.items,
        items: b.items,
        total_qty: b.total_qty,
        value: b.value,
        low: b.low_stock_count,
        negative_item_count: b.negative_item_count,
        negative_exposure_value: b.negative_exposure_value,
        full_count: null,
      })),
      multi: view.multi,
      fixed: view.fixed,
      store: view.store,
      stores: view.stores,
      total_value: val.total_value,
      negative_exposure_value: val.negative_exposure_value,
      negative_item_count: val.negative_item_count,
      valuation_source: 'canonical',
    };
  }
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

router.get('/stock/:section', read(async (repo, req, access) => {
  const section = String(req.params.section || '').toLowerCase();
  if (ValuationService.isCanonicalValuationEnabled()) {
    if (!ValuationService.ALL_SECTIONS.includes(section)) fail(400, 'Unknown section');
    const q = String(req.query.q || '').trim();
    const lim = Math.min(Math.max(Number(req.query.limit) || 500, 1), 2000);
    const lowOnly = req.query.low === '1' || req.query.low === 'true';
    const view = await resolveStockViewScope(repo, req, access);
    const [data, workshops] = await Promise.all([
      ValuationService.getSectionStock(repo.coreDb(), {
        section,
        storeIds: view.storeIds,
        q,
        lowOnly,
        limit: lim,
      }),
      repo.all('SELECT id, code, name, is_default FROM core.workshops WHERE COALESCE(active, TRUE) = TRUE ORDER BY id'),
    ]);
    const home = workshops.find((w) => w.is_default) || workshops[0] || { id: 1, code: 'CW', name: 'Central Workshop' };
    return {
      summary: data.summary,
      items: data.items,
      can: {
        approve: isAdmin(req.user) || hasCap(req.user, 'stores.counts.approve', 'stores.count.approve'),
        count: isAdmin(req.user) || hasCap(req.user, 'stores.counts.edit', 'stores.count'),
        levels: isAdmin(req.user) || hasCap(req.user, 'stores.items.edit', 'stores.stock.levels'),
      },
      home: { id: Number(home.id), code: home.code, name: home.name },
      multi: view.multi,
      fixed: view.fixed,
      store: view.store,
      stores: view.stores,
      valuation_source: 'canonical',
    };
  }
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

const PART_NUMBER_CATEGORY_PREFIXES = [
  { prefix: 'FLT', label: 'Filters' },
  { prefix: 'LUB', label: 'Lubricants & Fluids' },
  { prefix: 'HYD', label: 'Hydraulics' },
  { prefix: 'ENG', label: 'Engine Parts' },
  { prefix: 'ELC', label: 'Electrical' },
  { prefix: 'CON', label: 'Consumables' },
  { prefix: 'BRK', label: 'Brakes & Clutch' },
  { prefix: 'TRN', label: 'Transmission & Drivetrain' },
  { prefix: 'SUS', label: 'Suspension & Steering' },
  { prefix: 'BRG', label: 'Bearings & Seals' },
  { prefix: 'BLT', label: 'Belts & Hoses' },
  { prefix: 'BDY', label: 'Body & Cabin' },
  { prefix: 'TYR', label: 'Tyres & Wheels' },
  { prefix: 'BAT', label: 'Battery' },
  { prefix: 'HDW', label: 'Hardware & Fasteners' },
  { prefix: 'TOL', label: 'Tools' },
  { prefix: 'WLD', label: 'Welding & Gas' },
  { prefix: 'GEN', label: 'General Items' },
  { prefix: 'OTH', label: 'Other' },
];

async function livePrefixPreviews(repo) {
  const rows = await repo.all("SELECT part_number FROM core.stock_items WHERE part_number IS NOT NULL AND TRIM(part_number) <> ''");
  const maxByPrefix = new Map();
  for (const r of rows) {
    const m = String(r.part_number || '').trim().toUpperCase().match(/^([A-Z0-9]+)-(\d+)$/);
    if (m) {
      const prev = maxByPrefix.get(m[1]) || 0;
      const n = parseInt(m[2], 10);
      if (n > prev) maxByPrefix.set(m[1], n);
    }
  }
  return PART_NUMBER_CATEGORY_PREFIXES.map((p) => {
    const nextNum = (maxByPrefix.get(String(p.prefix).toUpperCase()) || 0) + 1;
    return {
      ...p,
      next_preview: `${p.prefix}-${String(nextNum).padStart(4, '0')}`,
    };
  });
}

router.get('/stock-master/prefixes', read(async (repo) => {
  return livePrefixPreviews(repo);
}));

router.get('/stock-master', read(async (repo, req) => {
  const q = String(req.query.q || '').trim();
  const clauses = ['COALESCE(active, TRUE) = TRUE'];
  const args = [];
  if (q) {
    const like = `%${q}%`;
    clauses.push("(name ILIKE ? OR COALESCE(part_number,'') ILIKE ? OR COALESCE(code,'') ILIKE ? OR COALESCE(oem_part_numbers,'') ILIKE ?)");
    args.push(like, like, like, like);
  }
  if (req.query.missing_part_no === '1' || req.query.missing_part_no === 'true') {
    clauses.push("(part_number IS NULL OR TRIM(part_number) = '')");
  }
  if (req.query.assigned_only === '1' || req.query.assigned_only === 'true') {
    clauses.push("(part_number IS NOT NULL AND TRIM(part_number) <> '')");
  }
  if (req.query.has_stock === '1' || req.query.has_stock === 'true') {
    clauses.push('COALESCE(on_hand_qty, 0) > 0');
  }
  if (req.query.section) {
    clauses.push("LOWER(COALESCE(section, '')) = LOWER(?)");
    args.push(String(req.query.section).trim());
  }
  if (req.query.category_prefix) {
    clauses.push("UPPER(COALESCE(category_prefix, '')) = UPPER(?)");
    args.push(String(req.query.category_prefix).trim());
  }
  const where = `WHERE ${clauses.join(' AND ')}`;
  const lim = Math.min(Math.max(Number(req.query.limit) || 150, 1), 500);
  const off = Math.max(Number(req.query.offset) || 0, 0);

  const [rawItems, countsRow, stores, prefixes] = await Promise.all([
    repo.all(`
      SELECT id::int AS id,
             id::int AS stock_item_id,
             code, section, name, part_no, item_key, unit,
             COALESCE(unit_price, 0)::double precision AS unit_price,
             part_number, part_number_norm, oem_part_numbers, category_prefix, category_id,
             COALESCE(on_hand_qty, 0)::double precision AS on_hand_qty,
             COALESCE(reserved_qty, 0)::double precision AS reserved_qty,
             GREATEST(0, COALESCE(on_hand_qty, 0) - COALESCE(reserved_qty, 0))::double precision AS available_qty,
             COALESCE(min_stock, 0)::double precision AS min_stock,
             rack, baseline_at, stock_tracking_enabled, active, updated_at
        FROM core.stock_items
       ${where}
       ORDER BY id DESC
       LIMIT ? OFFSET ?
    `, ...args, lim, off),
    repo.get(`
      SELECT COUNT(*)::int AS total,
             COALESCE(SUM(CASE WHEN part_number IS NOT NULL AND TRIM(part_number) <> '' THEN 1 ELSE 0 END), 0)::int AS assigned,
             COALESCE(SUM(CASE WHEN part_number IS NULL OR TRIM(part_number) = '' THEN 1 ELSE 0 END), 0)::int AS unassigned,
             COALESCE(SUM(CASE WHEN COALESCE(on_hand_qty, 0) > 0 THEN 1 ELSE 0 END), 0)::int AS baselined
        FROM core.stock_items WHERE COALESCE(active, TRUE) = TRUE
    `),
    repo.all('SELECT id, code, name, store_type FROM core.store_locations WHERE COALESCE(active, TRUE) = TRUE ORDER BY id'),
    livePrefixPreviews(repo),
  ]);
  return {
    items: rawItems,
    counts: {
      total: Number(countsRow?.total || 0),
      assigned: Number(countsRow?.assigned || 0),
      unassigned: Number(countsRow?.unassigned || 0),
      baselined: Number(countsRow?.baselined || 0),
    },
    prefixes,
    store_id: askedStore(req) || null,
    stores,
  };
}));

router.get('/unpriced-job-parts', read(async (repo, req) => {
  const clauses = ['(jp.unit_price IS NULL OR jp.unit_price <= 0)'];
  const params = [];
  const q = clean(req.query.q);
  if (q) {
    const like = `%${q}%`;
    clauses.push("(COALESCE(j.job_no,'') ILIKE ? OR COALESCE(jp.description,'') ILIKE ? OR COALESCE(a.code,'') ILIKE ? OR COALESCE(a.registration,'') ILIKE ?)");
    params.push(like, like, like, like);
  }
  return repo.all(`
    SELECT jp.*, j.job_no, j.status AS job_status, j.requested_at AS job_date,
           a.code AS asset_code, a.registration AS asset_reg
      FROM job_parts jp
      JOIN job_cards j ON j.id = jp.job_id
      LEFT JOIN core.assets a ON a.id = j.asset_id
     WHERE ${clauses.join(' AND ')}
     ORDER BY jp.id DESC
     LIMIT ?
  `, ...params, limitOf(req));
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
    repo.all(`
      SELECT g.*,
             COALESCE(g.stock_item_id, ml.stock_item_id) AS stock_item_id,
             COALESCE(NULLIF(TRIM(g.part_number), ''), sk.part_number, ml.part_number) AS part_number,
             COALESCE(
               NULLIF(TRIM(g.mapping_status), ''),
               NULLIF(TRIM(ml.mapping_status), ''),
               CASE WHEN COALESCE(NULLIF(TRIM(g.part_number), ''), sk.part_number, ml.part_number) IS NOT NULL THEN 'MAPPED' ELSE 'PENDING_MAPPING' END
             ) AS mapping_status,
             ml.non_stock_reason,
             COALESCE(iss.issued_qty, 0)::double precision AS issued_qty,
             GREATEST(0, COALESCE(g.qty, 0) - COALESCE(iss.issued_qty, 0))::double precision AS remaining
        FROM grn g
        LEFT JOIN mrn_lines ml ON ml.id = g.mrn_line_id
        LEFT JOIN core.stock_items sk ON sk.id = COALESCE(g.stock_item_id, ml.stock_item_id)
        LEFT JOIN (
          SELECT grn_id, COALESCE(SUM(qty), 0)::double precision AS issued_qty
            FROM issues
           WHERE grn_id IS NOT NULL AND NOT COALESCE(voided, FALSE)
           GROUP BY grn_id
        ) iss ON iss.grn_id = g.id
       WHERE g.mrn_id = ?
       ORDER BY g.id
    `, id),
    repo.all('SELECT id, mtn_no, from_store_location_id, to_store_location_id, from_location, to_location, status, txn_date, chain_no FROM mtn WHERE mrn_id = ? ORDER BY id', id),
    repo.all('SELECT a.*, u.username FROM mrn_approvals a LEFT JOIN core.users u ON u.id = a.approver_id WHERE a.mrn_id = ? ORDER BY a.id', id),
    base.parent_mrn_id ? repo.get('SELECT id, mrn_no, purpose, status, approval_status FROM mrn WHERE id = ?', base.parent_mrn_id) : Promise.resolve(null),
    repo.all('SELECT id, mrn_no, purpose, status, approval_status, replenishment_type FROM mrn WHERE parent_mrn_id = ? ORDER BY id', id),
  ]);

  const lineIds = lines.map((l) => Number(l.id)).filter(Boolean);
  const grnIds = grns.map((g) => Number(g.id)).filter(Boolean);
  const [linePhotos, grnPhotos, lineInvoices] = await Promise.all([
    lineIds.length
      ? repo.all(
          `SELECT p.*, COALESCE(u.full_name, u.username) AS uploaded_by_name
             FROM line_evidence_photos p LEFT JOIN core.users u ON u.id = p.uploaded_by
            WHERE p.entity_type = 'mrn_line' AND p.entity_id IN (${marks(lineIds)}) ORDER BY p.id`,
          ...lineIds
        )
      : Promise.resolve([]),
    grnIds.length
      ? repo.all(
          `SELECT p.*, COALESCE(u.full_name, u.username) AS uploaded_by_name
             FROM line_evidence_photos p LEFT JOIN core.users u ON u.id = p.uploaded_by
            WHERE p.entity_type = 'grn' AND p.entity_id IN (${marks(grnIds)}) ORDER BY p.id`,
          ...grnIds
        )
      : Promise.resolve([]),
    lineIds.length
      ? repo.all(
          `SELECT i.id, i.mrn_line_id, i.seq, i.image, i.note, i.uploaded_by, i.uploaded_at,
                  COALESCE(u.full_name, u.username) AS uploaded_by_name
             FROM mrn_line_invoices i LEFT JOIN core.users u ON u.id = i.uploaded_by
            WHERE i.mrn_line_id IN (${marks(lineIds)}) ORDER BY i.seq, i.id`,
          ...lineIds
        ).catch(() => [])
      : Promise.resolve([]),
  ]);
  const lpMap = new Map();
  for (const p of linePhotos) {
    const k = Number(p.entity_id);
    if (!lpMap.has(k)) lpMap.set(k, []);
    lpMap.get(k).push(enrichEvidenceRow(p, repo.schema));
  }
  const gpMap = new Map();
  for (const p of grnPhotos) {
    const k = Number(p.entity_id);
    if (!gpMap.has(k)) gpMap.set(k, []);
    gpMap.get(k).push(enrichEvidenceRow(p, repo.schema));
  }
  const invMap = new Map();
  for (const inv of lineInvoices) {
    const k = Number(inv.mrn_line_id);
    if (!invMap.has(k)) invMap.set(k, []);
    invMap.get(k).push(formatPurchasingInvoiceRow(inv));
  }
  for (const l of lines) l.photos = lpMap.get(Number(l.id)) || [];
  for (const g of grns) {
    const ownPhotos = gpMap.get(Number(g.id)) || [];
    const invPhotos = g.mrn_line_id ? (invMap.get(Number(g.mrn_line_id)) || []) : [];
    g.photos = ownPhotos.concat(invPhotos);
  }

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

router.post('/mrn/:id/close', requireCap('stores.mrn.edit', 'stores.mrn.approve'), write('mrn_close', async (repo, req, access) => {
  const mrn = await document(repo, 'mrn', req.params.id, access);
  const notes = clean(req.body?.notes) || 'Closed';
  await repo.run(`UPDATE mrn SET status = 'closed', closed_at = NOW(), closed_by = ?, closure_notes = ? WHERE id = ?`,
    req.user.id, notes, mrn.id);
  const updated = await document(repo, 'mrn', mrn.id, access);
  await repo.audit(req.user, 'mrn', mrn.id, 'close', { status: 'closed' }, notes);
  return { ...ok({ ok: true, mrn: updated }), event: 'request_updated', eventData: { mrn_id: mrn.id, action: 'close' } };
}));

router.post('/mrn/:id/reopen', requireCap('stores.mrn.approve', 'stores.mrn.amend_settled'), write('mrn_reopen', async (repo, req, access) => {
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
  const filter = storeFilter(access, await askedGrnStore(repo, req, access), 'g.physical_store_id');
  const clauses = [];
  const params = [];
  if (filter.sql !== 'TRUE') { clauses.push(filter.sql); params.push(...filter.args); }
  if (req.query.mrn_id) { clauses.push('g.mrn_id = ?'); params.push(toInt(req.query.mrn_id)); }
  if (req.query.awaiting === '1') clauses.push('g.unit_price IS NULL');
  if (req.query.source && purchaseSources.includes(req.query.source)) {
    clauses.push('COALESCE(g.purchase_source_norm, g.purchase_source) = ?');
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
    clauses.push(`(COALESCE(g.grn_no,'') ILIKE ? OR COALESCE(g.description,'') ILIKE ? OR COALESCE(g.supplier,'') ILIKE ?
      OR COALESCE(g.invoice_no,'') ILIKE ? OR COALESCE(g.po_no,'') ILIKE ? OR COALESCE(g.delivery_note_no,'') ILIKE ?
      OR COALESCE(g.part_number,'') ILIKE ? OR COALESCE(g.received_part_no,'') ILIKE ? OR COALESCE(g.chain_no,'') ILIKE ?
      OR COALESCE(m.mrn_no,'') ILIKE ? OR COALESCE(a.code,'') ILIKE ? OR COALESCE(a.registration,'') ILIKE ?
      OR COALESCE(a.ec_code,'') ILIKE ? OR COALESCE(j.job_no,'') ILIKE ?)`);
    for (let i = 0; i < 14; i++) params.push(like);
  }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return repo.all(`
    SELECT g.*,
           m.mrn_no, m.req_date AS mrn_req_date,
           a.code AS asset_code, a.registration AS asset_reg,
           j.job_no,
           COALESCE(g.status, gv.status, 'pending_approval') AS grn_status,
           sl.name AS physical_store_name, sl.code AS physical_store_code, sl.store_type AS physical_store_type,
           ((SELECT COUNT(*)::int FROM line_evidence_photos p WHERE p.entity_type = 'grn' AND p.entity_id = g.id)
            + CASE WHEN g.mrn_line_id IS NOT NULL THEN (SELECT COUNT(*)::int FROM mrn_line_invoices i WHERE i.mrn_line_id = g.mrn_line_id) ELSE 0 END) AS attachment_count
      FROM grn g
      LEFT JOIN grn_vouchers gv ON gv.id = g.voucher_id
      LEFT JOIN mrn m ON m.id = g.mrn_id
      LEFT JOIN core.assets a ON a.id = m.asset_id
      LEFT JOIN job_cards j ON j.id = m.job_id
      LEFT JOIN core.store_locations sl ON sl.id = g.physical_store_id
      ${where}
     ORDER BY g.id DESC
     LIMIT ?
  `, ...params, limitOf(req));
}));

router.get('/grn/:id', read(async (repo, req, access) => {
  const base = await document(repo, 'grn', req.params.id, access);
  const g = await repo.get(`
    SELECT g.*, m.mrn_no, m.req_date AS mrn_req_date,
           a.code AS asset_code, a.registration AS asset_reg, j.job_no,
           COALESCE(g.status, gv.status, 'pending_approval') AS grn_status
      FROM grn g
      LEFT JOIN grn_vouchers gv ON gv.id = g.voucher_id
      LEFT JOIN mrn m ON m.id = g.mrn_id
      LEFT JOIN core.assets a ON a.id = m.asset_id
      LEFT JOIN job_cards j ON j.id = m.job_id
     WHERE g.id = ?
  `, base.id) || base;

  let voucher = null;
  let lines = [g];
  let approvals = [];
  if (g.voucher_id) {
    voucher = await repo.get('SELECT * FROM grn_vouchers WHERE id = ?', g.voucher_id);
    if (voucher) {
      lines = await repo.all(`
        SELECT g.*, m.mrn_no, a.code AS asset_code, a.registration AS asset_reg
          FROM grn g
          LEFT JOIN mrn m ON m.id = g.mrn_id
          LEFT JOIN core.assets a ON a.id = m.asset_id
         WHERE g.voucher_id = ? OR (g.grn_no IS NOT NULL AND g.grn_no <> '' AND g.grn_no = ?)
         ORDER BY g.id
      `, voucher.id, voucher.grn_no || '');
      approvals = await repo.all(
        `SELECT a.*, u.username FROM grn_approvals a LEFT JOIN core.users u ON u.id = a.approver_id WHERE a.voucher_id = ? ORDER BY a.id`,
        voucher.id
      );
    }
  }
  if (!voucher) {
    voucher = {
      id: g.voucher_id || g.id,
      grn_no: g.grn_no,
      received_date: g.delivery_date || g.grn_date,
      supplier: g.supplier,
      invoice_no: g.invoice_no,
      po_no: g.po_no || null,
      status: g.grn_status || g.status || 'pending_approval',
      prepared_by: g.prepared_by || 'Storekeeper',
      prepared_sig: g.prepared_sig || null,
      approved_by: g.approved_by || null,
      approved_sig: g.approved_sig || null,
      approved_at: g.approved_at || null,
      rejection_reason: g.rejection_reason || null,
    };
  }
  const seenPaths = new Set();
  const allAttachments = [];
  for (const l of lines) {
    const lPhotos = await listEvidencePhotos(repo, 'grn', l.id);
    l.photos = lPhotos;
    l.attachments = lPhotos;
    for (const p of lPhotos) {
      const key = p.file_path || p.url || String(p.id);
      if (!seenPaths.has(key)) {
        seenPaths.add(key);
        allAttachments.push(p);
      }
    }
  }
  g.photos = allAttachments;
  g.attachments = allAttachments;
  return { ...g, grn: g, voucher, lines, approvals, photos: allAttachments, attachments: allAttachments };
}));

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
  const preparedBy = clean(b.prepared_by) || req.user?.fullName || req.user?.username || null;
  const id = await repo.insert(`INSERT INTO grn (status, grn_no, grn_date, mrn_id, mrn_line_id, store_item_id, description, qty,
    unit_price, supplier, invoice_no, invoice_date, delivery_date, purchase_source, purchase_source_norm, prepared_by, chain_no, store_id, physical_store_id, unit)
    VALUES ('pending_approval', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, clean(b.grn_no), b.grn_date || null,
  mrn?.id || null, line?.id || null, item?.id || null, description, qty, amount, clean(b.supplier), clean(b.invoice_no),
  b.invoice_date || null, date, source, source, preparedBy, clean(b.chain_no) || mrn?.chain_no || null, await legacyStore(repo, loc), loc.id, clean(b.unit) || line?.unit || item?.unit || 'nos');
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
  if (Array.isArray(b.attachments) && b.attachments.length) {
    await saveBatchGrnAttachmentsPg(repo, req, [id], b.attachments, 'invoice');
  }
  await move(repo, identity(item, description, line?.category), loc, { kind: 'in', qty, price: amount, date, source: 'grn', id,
    ref: clean(b.grn_no) || mrn?.mrn_no, asset: mrn?.asset_id, job: mrn?.job_id, line: line?.id });
  const receipt = await document(repo, 'grn', id, access);
  if (amount != null) await cascadePrice(repo, receipt, amount);
  await repo.audit(req.user, 'grn', id, 'create', { physical_store_id: loc.id, attachments_count: Array.isArray(b.attachments) ? b.attachments.length : 0 });
  return { ...created(receipt), event: 'stock_updated', eventData: { grn_id: id, action: 'create' } };
}));

router.patch('/grn/:id', requireCap('stores.grn.edit'), write('grn_edit', async (repo, req, access) => {
  const b = req.body || {};
  const receipt = await document(repo, 'grn', req.params.id, access);
  if (receipt.physical_store_id && !access.global && !access.can(receipt.physical_store_id, 'receive') && !access.can(receipt.physical_store_id, 'view')) {
    access.assert(receipt.physical_store_id, 'receive');
  }
  if (b.purchase_source !== undefined && b.purchase_source && !purchaseSources.includes(String(b.purchase_source))) {
    fail(400, 'Invalid purchase_source');
  }

  const sets = [];
  const params = [];
  let newAmount;
  const hasPriceNow = b.unit_price !== undefined && b.unit_price !== '' && b.unit_price !== null;
  if (b.unit_price !== undefined) {
    newAmount = price(b.unit_price);
    sets.push('unit_price = ?');
    params.push(newAmount);
    if (newAmount != null && receipt.unit_price == null && !receipt.priced_at) {
      sets.push('priced_at = ?');
      params.push(new Date().toISOString());
    }
  }
  for (const col of ['supplier', 'invoice_no', 'grn_no', 'received_part_no', 'po_no', 'delivery_note_no']) {
    if (b[col] !== undefined) {
      sets.push(`${col} = ?`);
      params.push(clean(b[col]));
    }
  }
  for (const col of ['invoice_date', 'delivery_date', 'grn_date']) {
    if (b[col] !== undefined) {
      const val = clean(b[col]);
      if (val && !/^\d{4}-\d{2}-\d{2}$/.test(val)) fail(400, `${col} must be YYYY-MM-DD`);
      sets.push(`${col} = ?`);
      params.push(val);
    }
  }
  if (b.purchase_source !== undefined) {
    const src = clean(b.purchase_source);
    sets.push('purchase_source = ?', 'purchase_source_norm = ?');
    params.push(src, src);
  }
  if (b.physical_store_id !== undefined) {
    const pId = idOf(b.physical_store_id);
    if (pId) {
      const loc = await storeFor(repo, req, access, pId, 'receive');
      sets.push('physical_store_id = ?', 'store_id = ?');
      params.push(loc.id, await legacyStore(repo, loc));
    } else if (access.global) {
      sets.push('physical_store_id = NULL');
    }
  }

  if (Array.isArray(b.attachments) && b.attachments.length) {
    await saveBatchGrnAttachmentsPg(repo, req, [receipt.id], b.attachments, 'invoice');
  }
  if (hasPriceNow) {
    await enforceGrnDocOrOverride(repo, req, [receipt.id], {
      entity: 'grn',
      entityId: receipt.id,
      action: 'override_missing_doc_pricing',
      verb: 'pricing',
      after: { grn_no: receipt.grn_no, unit_price: newAmount },
    });
  }

  if (sets.length) {
    await repo.run(`UPDATE grn SET ${sets.join(', ')} WHERE id = ?`, ...params, receipt.id);
  }
  if (b.delivery_date !== undefined && clean(b.delivery_date)) {
    await repo.run("UPDATE stock_moves SET txn_date = ? WHERE source_table = 'grn' AND source_id = ?", clean(b.delivery_date), receipt.id);
  }
  if (b.grn_no !== undefined) {
    await repo.run("UPDATE stock_moves SET ref = ? WHERE source_table = 'grn' AND source_id = ?", clean(b.grn_no), receipt.id);
  }
  if (hasPriceNow && newAmount != null) {
    await cascadePrice(repo, receipt, newAmount);
  }

  const after = await document(repo, 'grn', receipt.id, access);
  after.attachments = await listEvidencePhotos(repo, 'grn', receipt.id);
  await repo.audit(req.user, 'grn', receipt.id, 'update', {
    unit_price: after.unit_price,
    supplier: after.supplier,
    invoice_no: after.invoice_no,
    invoice_date: after.invoice_date,
    purchase_source: after.purchase_source,
  });
  return { ...ok(after), event: 'stock_updated', eventData: { grn_id: receipt.id, action: 'update' } };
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
  const grn = idOf(b.grn_id) && await document(repo, 'grn', b.grn_id, access);
  const { mrn, line } = await requestLink(repo, access, grn?.mrn_id, b.mrn_line_id || grn?.mrn_line_id);
  const loc = await storeFor(repo, req, access, fabrication ? job.issue_store_location_id || 1
    : idOf(b.physical_store_id || b.store_location_id)
      || (idOf(b.store_id) && (await workshopStore(repo, idOf(b.store_id)))?.id)
      || grn?.physical_store_id
      || askedStore(req), 'issue');
  if (grn && grn.physical_store_id && grn.physical_store_id !== loc.id) fail(403, 'The receipt belongs to another store');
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
  const issueDateStr = formatDateOnly(issue.issue_date) || '';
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

const EVIDENCE_MIME_TO_EXT = new Map([
  ['application/pdf', 'pdf'],
  ['image/jpeg', 'jpg'],
  ['image/jpg', 'jpg'],
  ['image/png', 'png'],
  ['image/webp', 'webp'],
  ['image/gif', 'gif'],
  ['application/msword', 'doc'],
  ['application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'docx'],
  ['application/vnd.ms-excel', 'xls'],
  ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'xlsx'],
  ['text/plain', 'txt'],
  ['text/csv', 'csv'],
]);
const EVIDENCE_EXT_TO_MIME = new Map([
  ['.pdf', 'application/pdf'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.doc', 'application/msword'],
  ['.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['.xls', 'application/vnd.ms-excel'],
  ['.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['.txt', 'text/plain'],
  ['.csv', 'text/csv'],
]);

function decodeEvidenceData(body = {}) {
  const raw = body.data_url || body.dataUrl || body.photo || body.image || body.file || body.base64 || '';
  if (!raw || typeof raw !== 'string') return null;
  const m = /^data:([a-zA-Z0-9.+/-]*)(?:;[^,]*)?;base64,([\s\S]+)$/i.exec(raw.trim());
  const rawName = clean(body.filename || body.file_name) || '';
  const rawMime = String((m && m[1]) || body.mime_type || body.mimeType || '').trim().toLowerCase();
  const extFromName = path.extname(rawName).toLowerCase();
  const mime = EVIDENCE_MIME_TO_EXT.has(rawMime)
    ? rawMime
    : (EVIDENCE_EXT_TO_MIME.get(extFromName) || rawMime || 'image/jpeg');
  const b64 = (m ? m[2] : raw).replace(/\s+/g, '');
  const buf = Buffer.from(b64, 'base64');
  if (!buf.length || buf.length > 15 * 1024 * 1024) return null;
  const ext = EVIDENCE_MIME_TO_EXT.get(mime);
  if (!ext) return null;
  return { buffer: buf, mime, ext, fileName: rawName || `evidence.${ext}` };
}

function formatPurchasingInvoiceRow(inv) {
  return {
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
  };
}

function enrichEvidenceRow(r, schema = null) {
  if (!r) return null;
  const mime = String(r.mime_type || '').toLowerCase();
  const fname = String(r.file_name || '');
  const isPdf = mime === 'application/pdf' || fname.toLowerCase().endsWith('.pdf');
  const isImage = mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp)$/i.test(fname);
  const rel = String(r.file_path || '').replace(/^\/?uploads[\\/]/, '').replace(/^\/+/, '');
  const uploadBase = path.resolve(appConfig.uploadDir);
  const abs = rel ? path.resolve(uploadBase, rel) : '';
  const existsOnDisk = Boolean(abs && (abs === uploadBase || abs.startsWith(uploadBase + path.sep)) && fs.existsSync(abs));
  const wsSuffix = schema ? `?ws=${encodeURIComponent(schema)}` : '';
  return {
    ...r,
    id: r.id != null ? Number(r.id) : r.id,
    entity_id: r.entity_id != null ? Number(r.entity_id) : r.entity_id,
    file_size: r.file_size != null ? Number(r.file_size) : 0,
    is_pdf: isPdf,
    is_image: isImage,
    exists_on_disk: existsOnDisk,
    url: r.url || `/api/stores/evidence-photos/${r.id}/raw${wsSuffix}`,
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
  )).map((row) => enrichEvidenceRow(row, repo.schema));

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
        rows.push(formatPurchasingInvoiceRow(inv));
      }
    }
  }
  return rows;
}

async function addEvidencePhoto(repo, req, entityType, entityId, payloadOverride = null) {
  const eId = idOf(entityId);
  if (!eId) fail(400, 'Invalid entity ID');
  if (entityType === 'grn') {
    const exists = await repo.get('SELECT id, voucher_id, grn_no FROM grn WHERE id = ?', eId);
    if (!exists) fail(404, 'GRN record not found');
  } else if (entityType === 'mrn_line') {
    const exists = await repo.get('SELECT id FROM mrn_lines WHERE id = ?', eId);
    if (!exists) fail(404, 'MRN line not found');
  }
  const srcBody = payloadOverride || req.body || {};
  const decoded = decodeEvidenceData(srcBody);
  if (!decoded) fail(400, 'Valid photo/document base64 payload required');
  const safeName = decoded.fileName.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
  const stored = `${Date.now()}_${crypto.randomBytes(6).toString('hex')}.${decoded.ext}`;
  const relPath = `evidence/${entityType}/${eId}/${stored}`;
  const absPath = path.resolve(appConfig.uploadDir, relPath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, decoded.buffer);
  const kind = clean(srcBody.kind) || (entityType === 'grn' ? 'invoice' : 'general');
  const caption = clean(srcBody.caption || srcBody.note);
  const userId = req.user ? req.user.id : null;
  const id = await repo.insert(
    `INSERT INTO line_evidence_photos (entity_type, entity_id, kind, file_path, file_name, mime_type, file_size, caption, uploaded_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    entityType, eId, kind, relPath, safeName,
    decoded.mime, decoded.buffer.length, caption, userId
  );

  // Propagate to sibling GRN lines sharing the same voucher or GRN number
  if (entityType === 'grn') {
    const grnRow = await repo.get('SELECT id, voucher_id, grn_no FROM grn WHERE id = ?', eId);
    if (grnRow && (grnRow.voucher_id || grnRow.grn_no)) {
      const siblings = await repo.all(
        `SELECT id FROM grn
          WHERE id <> ?
            AND ((voucher_id IS NOT NULL AND voucher_id = ?)
              OR (grn_no IS NOT NULL AND grn_no <> '' AND grn_no = ?))`,
        eId, grnRow.voucher_id || -1, grnRow.grn_no || ''
      );
      for (const sib of siblings) {
        const already = await repo.get(
          "SELECT id FROM line_evidence_photos WHERE entity_type = 'grn' AND entity_id = ? AND file_path = ?",
          sib.id, relPath
        );
        if (!already) {
          await repo.run(
            `INSERT INTO line_evidence_photos (entity_type, entity_id, kind, file_path, file_name, mime_type, file_size, caption, uploaded_by)
             VALUES ('grn', ?, ?, ?, ?, ?, ?, ?, ?)`,
            sib.id, kind, relPath, safeName, decoded.mime, decoded.buffer.length, caption, userId
          );
        }
      }
    }
  }

  const row = await repo.get(
    `SELECT p.*, COALESCE(u.full_name, u.username) AS uploaded_by_name
       FROM line_evidence_photos p
       LEFT JOIN core.users u ON u.id = p.uploaded_by
      WHERE p.id = ?`,
    id
  );
  return enrichEvidenceRow(row, repo.schema);
}

async function saveBatchGrnAttachmentsPg(repo, req, grnIds = [], attachments = [], defaultKind = 'invoice') {
  const cleanIds = Array.from(new Set((grnIds || []).map(idOf).filter(Boolean)));
  if (!cleanIds.length || !Array.isArray(attachments) || !attachments.length) return [];
  const saved = [];
  const primaryId = cleanIds[0];
  const userId = req.user ? req.user.id : null;
  for (const att of attachments) {
    if (!att) continue;
    const hasRaw = att.data_url || att.dataUrl || att.photo || att.image || att.file || att.base64;
    if (!hasRaw) continue;
    const first = await addEvidencePhoto(repo, req, 'grn', primaryId, {
      ...att,
      kind: att.kind || defaultKind,
    });
    saved.push(first);
    for (let i = 1; i < cleanIds.length; i++) {
      const targetId = cleanIds[i];
      const already = await repo.get(
        "SELECT id FROM line_evidence_photos WHERE entity_type = 'grn' AND entity_id = ? AND file_path = ?",
        targetId, first.file_path
      );
      if (!already) {
        await repo.run(
          `INSERT INTO line_evidence_photos (entity_type, entity_id, kind, file_path, file_name, mime_type, file_size, caption, uploaded_by)
           VALUES ('grn', ?, ?, ?, ?, ?, ?, ?, ?)`,
          targetId, first.kind, first.file_path, first.file_name, first.mime_type, first.file_size, first.caption, userId
        );
      }
    }
  }
  return saved;
}

async function enforceGrnDocOrOverride(repo, req, grnIds, { entity, entityId, action, verb, after }) {
  let hasDoc = false;
  for (const gid of grnIds) {
    const docs = await listEvidencePhotos(repo, 'grn', gid);
    if (docs.length > 0) { hasDoc = true; break; }
  }
  if (hasDoc) return;
  const b = req.body || {};
  if (!b.allow_without_doc) {
    fail(400, `Please attach the Supplier Invoice, Delivery Note, or supporting document (Image/PDF) when ${verb} this GRN, or tick the provisional override checkbox.`, {
      code: 'MISSING_GRN_DOCUMENT',
    });
  }
  if (!hasCap(req.user, 'stores.grn.override_doc') && !isAdmin(req.user)) {
    fail(403, `Your role does not allow ${verb} GRN without invoice or delivery document.`, {
      code: 'FORBIDDEN_DOC_OVERRIDE',
    });
  }
  const reason = clean(b.override_reason || b.reason);
  if (!reason) {
    fail(400, `A reason is required when ${verb} a GRN without supporting invoice/delivery documents.`, {
      code: 'DOC_OVERRIDE_REASON_REQUIRED',
    });
  }
  await repo.audit(req.user, entity, entityId, action, after, reason);
}

function unlinkIfUnreferenced(filePath) {
  if (!filePath) return;
  const uploadBase = path.resolve(appConfig.uploadDir);
  const rel = String(filePath).replace(/^\/?uploads[\\/]/, '').replace(/^\/+/, '');
  const abs = path.resolve(uploadBase, rel);
  if (abs.startsWith(uploadBase + path.sep) && fs.existsSync(abs)) {
    try { fs.unlinkSync(abs); } catch (_) {}
  }
}

router.get(['/mrn-lines/:id/photos', '/mrn/line/:id/photos'], read((repo, req) => listEvidencePhotos(repo, 'mrn_line', req.params.id)));
router.post(['/mrn-lines/:id/photos', '/mrn/line/:id/photos'], requireCap('stores.mrn.create', 'stores.mrn.edit', 'stores.mrn.approve', 'stores.grn.receive'), write('mrn_line_photo', async (repo, req, access) => {
  const lineId = idOf(req.params.id);
  const line = await repo.get('SELECT id, mrn_id FROM mrn_lines WHERE id = ?', lineId);
  if (!line) fail(404, 'MRN line not found');
  await document(repo, 'mrn', line.mrn_id, access);
  const photo = await addEvidencePhoto(repo, req, 'mrn_line', line.id);
  return created(photo);
}));
router.delete(['/mrn-lines/:id/photos/:photoId', '/mrn/line/:id/photos/:photoId'], write('mrn_line_photo_del', async (repo, req) => {
  const p = await repo.get("SELECT * FROM line_evidence_photos WHERE id = ? AND entity_type = 'mrn_line' AND entity_id = ?", idOf(req.params.photoId), idOf(req.params.id));
  if (!p) fail(404, 'Photo not found');
  const canDel = isAdmin(req.user) || Number(p.uploaded_by) === Number(req.user.id) || hasCap(req.user, 'stores.mrn.edit', 'stores.mrn.approve');
  if (!canDel) fail(403, 'Permission denied: cannot delete another user’s evidence photo');
  await repo.run('DELETE FROM line_evidence_photos WHERE id = ?', p.id);
  const rem = await repo.get('SELECT COUNT(*)::int AS c FROM line_evidence_photos WHERE file_path = ?', p.file_path);
  if (!rem || Number(rem.c) === 0) unlinkIfUnreferenced(p.file_path);
  return ok({ ok: true, id: p.id, deleted_id: p.id });
}));
router.get('/grn/:id/photos', read(async (repo, req, access) => {
  const g = await document(repo, 'grn', req.params.id, access);
  return listEvidencePhotos(repo, 'grn', g.id);
}));
router.post('/grn/:id/photos', requireCap('stores.grn.receive', 'stores.grn.edit', 'stores.grn.approve'), write('grn_photo', async (repo, req, access) => {
  const g = await document(repo, 'grn', req.params.id, access);
  const photo = await addEvidencePhoto(repo, req, 'grn', g.id);
  return { ...created(photo), event: 'stock_updated', eventData: { grn_id: g.id, action: 'photo_add' } };
}));
router.delete('/grn/:id/photos/:photoId', write('grn_photo_del', async (repo, req, access) => {
  const g = await document(repo, 'grn', req.params.id, access);
  const p = await repo.get("SELECT * FROM line_evidence_photos WHERE id = ? AND entity_type = 'grn' AND entity_id = ?", idOf(req.params.photoId), g.id);
  if (!p) fail(404, 'Photo not found');
  const canDel = isAdmin(req.user) || Number(p.uploaded_by) === Number(req.user.id) || hasCap(req.user, 'stores.grn.receive', 'stores.grn.edit');
  if (!canDel) fail(403, 'Permission denied: cannot delete another user’s evidence photo');
  await repo.run('DELETE FROM line_evidence_photos WHERE id = ?', p.id);
  const rem = await repo.get('SELECT COUNT(*)::int AS c FROM line_evidence_photos WHERE file_path = ?', p.file_path);
  if (!rem || Number(rem.c) === 0) unlinkIfUnreferenced(p.file_path);
  return { ...ok({ ok: true, id: p.id, deleted_id: p.id }), event: 'stock_updated', eventData: { grn_id: g.id, action: 'photo_delete' } };
}));
router.get('/evidence-photos/:photoId/raw', asyncHandler(async (req, res) => {
  let repo = await storesRepo.forUser(req.user);
  const requestedWs = clean(req.query.ws)?.toLowerCase();
  if (requestedWs && ['cw', 'mtr'].includes(requestedWs) && requestedWs !== repo.schema) {
    const canSwitchWs = isAdmin(req.user) || hasCap(req.user, 'workshops.all', 'stores.all');
    if (canSwitchWs) {
      repo = repo.forWorkshop(requestedWs);
    } else {
      const wsRow = await repo.coreDb().get('SELECT id FROM core.workshops WHERE LOWER(code) = ?', [requestedWs]);
      if (wsRow && await scope.mayReadAsync(req.user, Number(wsRow.id), 'mrn')) {
        repo = repo.forWorkshop(requestedWs);
      } else {
        return res.status(403).json({ error: 'Forbidden: Evidence photo belongs to another workshop' });
      }
    }
  }
  const photoId = idOf(req.params.photoId);
  let p = photoId ? await repo.get('SELECT * FROM line_evidence_photos WHERE id = ?', photoId) : null;
  if (!p && photoId && !requestedWs && (isAdmin(req.user) || hasCap(req.user, 'workshops.all', 'stores.all'))) {
    const altSchema = repo.schema === 'cw' ? 'mtr' : 'cw';
    const altRepo = repo.forWorkshop(altSchema);
    const altP = await altRepo.get('SELECT * FROM line_evidence_photos WHERE id = ?', photoId);
    if (altP) { repo = altRepo; p = altP; }
  }
  if (!p || !p.file_path) return res.status(404).json({ error: 'Photo not found' });

  const access = await storeScope(repo, req.user);
  if (!access.global) {
    if (p.entity_type === 'grn') {
      await document(repo, 'grn', p.entity_id, access);
    } else if (p.entity_type === 'mrn_line') {
      const ln = await repo.get('SELECT mrn_id FROM mrn_lines WHERE id = ?', p.entity_id);
      if (ln) await document(repo, 'mrn', ln.mrn_id, access);
    }
  }

  const uploadBase = path.resolve(appConfig.uploadDir);
  const rel = String(p.file_path).replace(/^\/?uploads[\\/]/, '').replace(/^\/+/, '');
  const abs = path.resolve(uploadBase, rel);
  if (!abs.startsWith(uploadBase + path.sep) || !fs.existsSync(abs)) {
    return res.status(404).json({ error: 'File missing on disk' });
  }
  const ext = path.extname(abs).toLowerCase();
  const safeName = String(p.file_name || path.basename(abs) || 'document').replace(/[^a-zA-Z0-9._-]/g, '_');
  const disp = req.query.download === '1' ? 'attachment' : 'inline';
  const mime = p.mime_type || EVIDENCE_EXT_TO_MIME.get(ext) || 'application/octet-stream';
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

// ===========================================================================
// PHASE 1 — SK ISSUE, ONGOING JOB ISSUES & MATERIAL ISSUE NOTES (MIN)
// ===========================================================================

router.get('/stock-items/search', read(async (repo, req, access) => {
  const rows = await items(repo, req, access);
  const q = clean(req.query.q);
  let masterRows = [];
  try {
    const clauses = ['COALESCE(active, TRUE) = TRUE'];
    const args = [];
    if (q) {
      clauses.push('(name ILIKE ? OR COALESCE(part_number, \'\') ILIKE ? OR COALESCE(oem_part_numbers, \'\') ILIKE ? OR COALESCE(code, \'\') ILIKE ?)');
      args.push(...Array(4).fill(`%${q}%`));
    }
    masterRows = await repo.all(
      `SELECT id, code, name, part_number, oem_part_numbers, section, unit, unit_price, on_hand_qty, baseline_at
         FROM core.stock_items
        WHERE ${clauses.join(' AND ')}
        ORDER BY CASE WHEN part_number IS NOT NULL AND TRIM(part_number) <> '' THEN 0 ELSE 1 END, name
        LIMIT ?`,
      ...args, limitOf(req)
    );
  } catch (err) {
    rethrowIfPgSqlError(err);
    masterRows = [];
  }

  const masterByPn = new Map();
  const masterByName = new Map();
  for (const m of masterRows) {
    if (m.part_number && String(m.part_number).trim()) {
      masterByPn.set(String(m.part_number).trim().toUpperCase(), m);
    }
    if (m.name && String(m.name).trim()) {
      const key = String(m.name).trim().toLowerCase();
      if (!masterByName.has(key)) masterByName.set(key, m);
    }
  }

  const matchedMasterIds = new Set();
  const enriched = rows.map((r) => {
    const pnKey = r.part_number ? String(r.part_number).trim().toUpperCase() : '';
    const nameKey = r.name ? String(r.name).trim().toLowerCase() : '';
    const master = (pnKey && masterByPn.get(pnKey)) || (nameKey && masterByName.get(nameKey)) || null;
    if (master) matchedMasterIds.add(Number(master.id));
    const partNumber = (master && master.part_number) || r.part_number || null;
    const onHand = r.balance != null ? Number(r.balance) : Number(master?.on_hand_qty || 0);
    return {
      ...r,
      store_item_id: r.id,
      stock_item_id: master ? Number(master.id) : null,
      part_number: partNumber,
      oem_part_numbers: master?.oem_part_numbers || null,
      on_hand_qty: onHand,
      available_qty: onHand,
      item_key: identity(r).key,
      section: master?.section || identity(r).section,
      code: partNumber || r.code || master?.code || '',
    };
  });

  // Include matching Part-Numbered core.stock_items that do not yet have a store_items row.
  for (const m of masterRows) {
    if (matchedMasterIds.has(Number(m.id))) continue;
    if (!m.part_number && !q) continue;
    enriched.push({
      id: Number(m.id),
      store_item_id: null,
      stock_item_id: Number(m.id),
      name: m.name,
      part_number: m.part_number || null,
      oem_part_numbers: m.oem_part_numbers || null,
      unit: m.unit || 'nos',
      unit_cost: m.unit_price != null ? Number(m.unit_price) : null,
      unit_price: m.unit_price != null ? Number(m.unit_price) : null,
      balance: Number(m.on_hand_qty || 0),
      on_hand_qty: Number(m.on_hand_qty || 0),
      available_qty: Number(m.on_hand_qty || 0),
      item_key: identity({ name: m.name, part_number: m.part_number }).key,
      section: m.section || 'general',
      code: m.part_number || m.code || '',
    });
  }

  return enriched;
}));

router.get('/issue-categories', read(async (repo) => {
  const rows = await repo.all(`
    SELECT DISTINCT COALESCE(NULLIF(TRIM(category), ''), 'general') AS category
      FROM issues
     WHERE NOT COALESCE(voided, FALSE)
     ORDER BY 1
  `);
  const base = ['spare_parts', 'filters', 'lubricants', 'tyres', 'batteries', 'consumables', 'tools', 'general'];
  const set = new Set([...base, ...rows.map((r) => r.category)]);
  return [...set];
}));

router.get('/issues/kpis', read(async (repo, req, access) => {
  const filter = storeFilter(access, askedStore(req), 'i.physical_store_id');
  const w = filter.sql === 'TRUE' ? 'NOT COALESCE(i.voided, FALSE)' : `NOT COALESCE(i.voided, FALSE) AND ${filter.sql}`;
  const todayStr = day();
  const ym = todayStr.slice(0, 7);
  const [agg, pendingMin] = await Promise.all([
    repo.get(`
      SELECT COUNT(*)::int AS total_issues,
             COUNT(*) FILTER (WHERE CAST(i.issue_date AS TEXT) = ?)::int AS today_issues,
             COUNT(*) FILTER (WHERE LEFT(CAST(i.issue_date AS TEXT), 7) = ?)::int AS month_issues,
             COALESCE(SUM(CASE WHEN LEFT(CAST(i.issue_date AS TEXT), 7) = ? THEN COALESCE(i.line_total, i.qty * COALESCE(i.unit_price, 0)) ELSE 0 END), 0)::double precision AS month_value,
             COUNT(*) FILTER (WHERE i.unit_price IS NULL)::int AS unpriced
        FROM issues i
       WHERE ${w}
    `, todayStr, ym, ym, ...filter.args),
    repo.get(`SELECT COUNT(*)::int AS c FROM min_notes WHERE status IN ('requested', 'pending_approval', 'approved')`),
  ]);
  return {
    total_issues: Number(agg?.total_issues || 0),
    today_issues: Number(agg?.today_issues || 0),
    month_issues: Number(agg?.month_issues || 0),
    month_value: Math.round(Number(agg?.month_value || 0) * 100) / 100,
    unpriced: Number(agg?.unpriced || 0),
    pending_min: Number(pendingMin?.c || 0),
  };
}));

router.post('/stock-issue', requireCap('stores.stock_issue', 'stores.issue'), write('stock_issue', async (repo, req, access) => {
  const b = req.body || {};
  const lines = Array.isArray(b.lines) ? b.lines : (Array.isArray(b.items) ? b.items : []);
  if (!lines.length) fail(400, 'Add at least one item to issue');

  let jobId = idOf(b.job_id);
  let assetId = idOf(b.asset_id);
  let job = null;
  let landedOn = null;
  if (jobId) {
    job = await jobFor(repo, req, jobId, 'issue');
    if (!assetId && job.asset_id) assetId = Number(job.asset_id);
  } else if (assetId) {
    const open = await repo.get(`
      SELECT id, job_no, asset_id, project_id, type, issue_store_location_id
        FROM job_cards
       WHERE asset_id = ? AND status NOT IN ('closed', 'cancelled')
       ORDER BY id DESC LIMIT 1
    `, assetId);
    if (open) {
      job = open;
      jobId = Number(open.id);
      landedOn = open.job_no;
    } else {
      const gw = await repo.get(`SELECT id, job_no, asset_id, project_id, type, issue_store_location_id FROM job_cards WHERE LOWER(COALESCE(job_no, '')) LIKE '%general%' OR LOWER(COALESCE(description, '')) LIKE '%general workshop%' ORDER BY id LIMIT 1`);
      if (gw) { job = gw; jobId = Number(gw.id); landedOn = gw.job_no || 'General Workshop'; }
    }
  } else if (!idOf(b.project_id) && !clean(b.purpose)) {
    fail(400, 'Choose the job card, vehicle, or project this issue is for');
  }

  const issueDate = /^\d{4}-\d{2}-\d{2}$/.test(String(b.issue_date || '')) ? String(b.issue_date) : day();
  const issuedBy = clean(b.issued_by) || req.user?.fullName || req.user?.username || 'Storekeeper';
  const receivedBy = clean(b.received_by) || clean(b.recipient_name) || issuedBy;
  const minNo = clean(b.min_no) || await nextNo(repo, 'min_notes', 'min_no', 'MIN-');
  const purposeText = clean(b.purpose) || landedOn || (job ? `Job Card ${job.job_no}` : 'Store Issue');
  const isFab = job && job.type === 'fabrication';
  const firstGrnId = lines.map((ln) => idOf(ln.grn_id)).find(Boolean);
  const firstGrn = firstGrnId ? await repo.get('SELECT physical_store_id FROM grn WHERE id = ?', firstGrnId) : null;
  const loc = await storeFor(repo, req, access, isFab
    ? (job.issue_store_location_id || 1)
    : (idOf(b.physical_store_id || b.store_location_id) || firstGrn?.physical_store_id || askedStore(req)), 'issue');
  const legStore = await legacyStore(repo, loc);
  const wsId = await workshopId(repo, req.user);
  const projectId = idOf(b.project_id) || (job && job.project_id ? Number(job.project_id) : null) || loc.project_id || null;
  const projectSource = idOf(b.project_id) ? 'explicit' : (job && job.project_id ? 'job_card' : (loc.project_id ? 'store_location' : null));

  const minId = await repo.insert(`
    INSERT INTO min_notes (min_no, issue_date, project_id, asset_id, job_id, workshop_id, purpose,
                           requested_by, approved_by, received_by, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'issued')
  `, minNo, issueDate, projectId, assetId || null, jobId || null, wsId, purposeText, issuedBy, 'Store Supervisor', receivedBy);

  const done = [];
  const warnings = [];
  const skipped = [];
  const createdIssues = [];

  for (const ln of lines) {
    const qty = Number(ln.qty || 0);
    if (!(qty > 0)) continue;
    const grnId = idOf(ln.grn_id);
    const grn = grnId ? await repo.get('SELECT * FROM grn WHERE id = ?', grnId) : null;
    if (grnId && !grn) { skipped.push(`Receipt #${grnId} not found`); continue; }
    if (grn && grn.physical_store_id && !access.global && !access.can(grn.physical_store_id, 'issue')) {
      fail(403, 'The receipt belongs to another store');
    }

    const mrnLineId = idOf(ln.mrn_line_id) || (grn && grn.mrn_line_id ? Number(grn.mrn_line_id) : null);
    const mrnLine = mrnLineId ? await repo.get('SELECT id, mrn_id, stock_item_id, part_number, mapping_status, non_stock_reason, store_item_id, description, unit, category FROM mrn_lines WHERE id = ?', mrnLineId) : null;
    const mrnNoRow = (grn && grn.mrn_id) || (mrnLine && mrnLine.mrn_id)
      ? await repo.get('SELECT mrn_no FROM mrn WHERE id = ?', Number(grn?.mrn_id || mrnLine?.mrn_id))
      : null;

    const reqMappingStatus = clean(ln.mapping_status) || clean(grn?.mapping_status) || clean(mrnLine?.mapping_status) || null;
    const isNonStock = reqMappingStatus === 'NON_STOCK';
    const stockItemId = isNonStock ? null : (idOf(ln.stock_item_id) || idOf(grn?.stock_item_id) || idOf(mrnLine?.stock_item_id) || null);
    const stockItem = stockItemId
      ? await repo.get('SELECT id, name, part_number, section, unit, unit_price, on_hand_qty, baseline_at FROM core.stock_items WHERE id = ?', stockItemId)
      : null;
    const item = await itemById(repo, ln.store_item_id || grn?.store_item_id || mrnLine?.store_item_id);
    const description = clean(ln.description) || clean(ln.name) || grn?.description || stockItem?.name || item?.name || mrnLine?.description;
    if (!description) continue;
    const cat = await category(repo, { category: ln.category || grn?.category || mrnLine?.category, category_id: ln.category_id }, item);
    const unitPrice = price(ln.unit_price !== '' && ln.unit_price != null ? ln.unit_price : (grn?.unit_price != null ? grn.unit_price : (stockItem?.unit_price != null ? stockItem.unit_price : item?.unit_cost)));
    const lineTotal = unitPrice != null ? Math.round(qty * Number(unitPrice) * 100) / 100 : null;
    const unit = clean(ln.unit) || grn?.unit || stockItem?.unit || item?.unit || mrnLine?.unit || 'nos';
    const partNumber = isNonStock ? null : (stockItem?.part_number || clean(ln.part_number) || clean(grn?.part_number) || clean(mrnLine?.part_number) || item?.part_number || null);
    const mappingStatus = isNonStock ? 'NON_STOCK' : (stockItem || partNumber ? 'MAPPED' : (reqMappingStatus || 'PENDING_MAPPING'));
    const nonStockReason = isNonStock ? (clean(ln.non_stock_reason) || clean(mrnLine?.non_stock_reason) || 'Direct / Non-Stock') : null;
    const shelf = identity(item || (stockItem ? { id: null, name: stockItem.name, part_number: stockItem.part_number, category: cat.category } : null), description, cat.category);

    if (b.allow_negative_override) {
      if (isFab) fail(403, 'Negative stock override is not permitted on fabrication jobs.');
      if (!hasCap(req.user, 'stores.stock.override_negative')) {
        fail(403, 'Negative stock override requires stores.stock.override_negative capability.');
      }
      const overrideReason = clean(b.override_reason || b.reason);
      if (!overrideReason || overrideReason.length < 5) {
        fail(400, 'Override reason (at least 5 characters) is required.');
      }
      req.body.override_reason = overrideReason;
    }

    if (!isNonStock) {
      const rule = await repo.get('SELECT mode, cutover FROM stock_opening WHERE section = ?', shelf.section);
      await checkStock(repo, req, shelf, loc, qty, {
        always: isFab,
        counted: !(rule?.mode === 'cutover' && issueDate < rule.cutover),
      });
    }

    const issueId = await repo.insert(`
      INSERT INTO issues (asset_id, project_id, project_id_source, job_id, grn_id, mrn_line_id, mrn_no,
                          store_item_id, stock_item_id, part_number, mapping_status, non_stock_reason,
                          description, unit, qty, unit_price, line_total,
                          issue_date, issued_by, received_by, category, category_id, min_id, min_no,
                          purpose, chain_no, physical_store_id, store_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, assetId || null, idOf(ln.project_id) || projectId, projectSource, jobId || null, grn?.id || null, mrnLineId,
      mrnNoRow?.mrn_no || clean(ln.mrn_no) || null,
      item?.id || null, stockItem?.id || null, partNumber, mappingStatus, nonStockReason,
      description, unit, qty, unitPrice, lineTotal,
      issueDate, issuedBy, receivedBy, cat.category, cat.category_id, minId, minNo,
      clean(ln.note) || purposeText, grn?.chain_no || clean(b.chain_no) || null, loc.id, legStore);

    if (stockItem && !isNonStock && !grn) {
      await repo.run(
        'UPDATE core.stock_items SET on_hand_qty = GREATEST(0, COALESCE(on_hand_qty, 0) - ?), updated_at = ? WHERE id = ?',
        qty, new Date().toISOString(), stockItem.id
      );
    }

    if (mrnLineId) {
      await repo.run('UPDATE mrn_lines SET qty_issued = COALESCE(qty_issued, 0) + ? WHERE id = ?', qty, mrnLineId);
    }
    if (jobId) {
      const already = mrnLineId
        ? await repo.get("SELECT 1 AS v FROM job_parts WHERE mrn_line_id = ? AND source_type = 'grn' LIMIT 1", mrnLineId)
        : null;
      if (!already) {
        await repo.run(`
          INSERT INTO job_parts (job_id, source_type, source_id, mrn_line_id, description, qty, unit_price, is_external_repair)
          VALUES (?, 'issue', ?, ?, ?, ?, ?, FALSE)
        `, jobId, issueId, mrnLineId, description, qty, unitPrice);
      }
    }

    await move(repo, shelf, loc, {
      kind: 'out', qty, price: unitPrice, date: issueDate, source: 'issues', id: issueId,
      ref: minNo, asset: assetId || null, job: jobId || null, line: mrnLineId, grn: grn?.id || null,
    });
    const savedIss = await repo.get('SELECT * FROM issues WHERE id = ?', issueId);
    if (savedIss) createdIssues.push(savedIss);
    done.push({
      issue_id: issueId,
      stock_item_id: stockItem?.id || null,
      part_number: partNumber,
      mapping_status: mappingStatus,
      code: partNumber || minNo,
      name: description,
      section: stockItem?.section || shelf.section,
      qty,
      unit_price: unitPrice,
      line_total: lineTotal,
      received_by: receivedBy,
      from_receipt: Boolean(grn),
    });
  }

  if (jobId && createdIssues.length) await refreshCosts(repo, [jobId], createdIssues);
  await repo.audit(req.user, 'stock_issue', minId, 'create', { min_no: minNo, job_id: jobId, count: done.length });
  return {
    ...created({ ok: true, id: minId, min_id: minId, min_no: minNo, issued: done, count: done.length, warnings, skipped }),
    event: 'stock_updated',
    eventData: { min_id: minId, action: 'stock_issue' },
  };
}));

router.get('/min', read(async (repo, req) => {
  const clauses = [];
  const params = [];
  const q = clean(req.query.q);
  if (q) {
    const like = `%${q}%`;
    clauses.push("(COALESCE(n.min_no,'') ILIKE ? OR COALESCE(n.purpose,'') ILIKE ? OR COALESCE(a.code,'') ILIKE ? OR COALESCE(a.registration,'') ILIKE ? OR COALESCE(j.job_no,'') ILIKE ? OR COALESCE(p.name,'') ILIKE ?)");
    params.push(like, like, like, like, like, like);
  }
  if (req.query.date_from) { clauses.push('CAST(n.issue_date AS TEXT) >= ?'); params.push(String(req.query.date_from)); }
  if (req.query.date_to) { clauses.push('CAST(n.issue_date AS TEXT) <= ?'); params.push(String(req.query.date_to)); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return repo.all(`
    SELECT n.*, a.code AS asset_code, a.registration AS asset_reg, j.job_no, p.name AS project_name,
           (SELECT COUNT(*)::int FROM issues i WHERE i.min_id = n.id OR i.min_no = n.min_no) AS item_count,
           (SELECT COALESCE(SUM(i.qty * COALESCE(i.unit_price, 0)), 0)::double precision FROM issues i WHERE i.min_id = n.id OR i.min_no = n.min_no) AS total_value
      FROM min_notes n
      LEFT JOIN core.assets a ON a.id = n.asset_id
      LEFT JOIN job_cards j ON j.id = n.job_id
      LEFT JOIN core.projects p ON p.id = n.project_id
      ${where}
     ORDER BY n.id DESC
     LIMIT ?
  `, ...params, limitOf(req));
}));

router.get('/min/:id', read(async (repo, req) => {
  const raw = String(req.params.id || '');
  const id = idOf(raw) || -1;
  let note = await repo.get(`
    SELECT n.*, a.code AS asset_code, a.registration AS asset_reg, j.job_no, p.name AS project_name
      FROM min_notes n
      LEFT JOIN core.assets a ON a.id = n.asset_id
      LEFT JOIN job_cards j ON j.id = n.job_id
      LEFT JOIN core.projects p ON p.id = n.project_id
     WHERE n.id = ? OR n.min_no = ?
     LIMIT 1
  `, id, raw);
  if (note) {
    const [lines, approvals] = await Promise.all([
      repo.all("SELECT i.*, COALESCE(i.unit, 'nos') AS unit_label FROM issues i WHERE i.min_id = ? OR i.min_no = ? ORDER BY i.id", note.id, note.min_no),
      repo.all('SELECT a.*, u.username FROM min_approvals a LEFT JOIN core.users u ON u.id = a.approver_id WHERE a.min_id = ? ORDER BY a.id', note.id),
    ]);
    return { note, lines, approvals };
  }
  const issue = await repo.get(`
    SELECT i.*, a.code AS asset_code, a.registration AS asset_reg, j.job_no
      FROM issues i
      LEFT JOIN core.assets a ON a.id = i.asset_id
      LEFT JOIN job_cards j ON j.id = i.job_id
     WHERE i.id = ? OR i.min_no = ?
     LIMIT 1
  `, id, raw);
  if (!issue) fail(404, 'Material Issue Note not found');
  return {
    note: {
      id: issue.id,
      min_no: issue.min_no || `MIN-${String(issue.id).padStart(4, '0')}`,
      issue_date: issue.issue_date,
      asset_id: issue.asset_id,
      job_id: issue.job_id,
      asset_code: issue.asset_code,
      asset_reg: issue.asset_reg,
      job_no: issue.job_no,
      purpose: issue.purpose,
      requested_by: issue.issued_by || 'Store Clerk',
      approved_by: 'Workshop Engineer',
      received_by: issue.received_by || 'Mechanic',
      status: 'issued',
    },
    lines: [{ ...issue, unit_label: issue.unit || 'nos' }],
    approvals: [],
  };
}));

router.post('/min', requireCap('stores.issue'), write('min_create', async (repo, req, access) => {
  const b = req.body || {};
  const itemsList = Array.isArray(b.items) ? b.items : (Array.isArray(b.lines) ? b.lines : []);
  if (!itemsList.length) fail(400, 'A Material Issue Note requires at least one item');

  let jobId = idOf(b.job_id);
  let assetId = idOf(b.asset_id);
  let job = null;
  if (jobId) {
    job = await jobFor(repo, req, jobId, 'issue');
    if (!assetId && job.asset_id) assetId = Number(job.asset_id);
  }
  const isFab = job && job.type === 'fabrication';
  const firstGrnId = itemsList.map((ln) => idOf(ln.grn_id)).find(Boolean);
  const firstGrn = firstGrnId ? await repo.get('SELECT physical_store_id FROM grn WHERE id = ?', firstGrnId) : null;
  const loc = await storeFor(repo, req, access, isFab
    ? (job.issue_store_location_id || 1)
    : (idOf(b.physical_store_id || b.store_location_id) || firstGrn?.physical_store_id || askedStore(req)), 'issue');
  const legStore = await legacyStore(repo, loc);
  const wsId = (job && job.workshop_id) || await workshopId(repo, req.user);
  const projectId = idOf(b.project_id) || (job && job.project_id) || loc.project_id || null;
  const issueDate = /^\d{4}-\d{2}-\d{2}$/.test(String(b.issue_date || '')) ? String(b.issue_date) : day();
  const minNo = clean(b.min_no) || await nextNo(repo, 'min_notes', 'min_no', 'MIN-');
  const purpose = clean(b.purpose) || (job ? `Job Card ${job.job_no}` : 'General Issue');
  const actor = await signer(repo, req.user);
  const reqBy = clean(b.requested_by) || actor.name;
  const reqSig = clean(b.requested_sig) || actor.signature;
  const reqDesig = clean(b.requested_designation) || 'Store Clerk / Requester';
  const initialStatus = clean(b.status) || 'requested';
  const chainNo = clean(b.chain_no) || null;

  const minId = await repo.insert(`
    INSERT INTO min_notes (min_no, issue_date, project_id, asset_id, job_id, workshop_id, purpose,
                           requested_by, requested_sig, requested_at, requested_designation, status, chain_no)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?, ?, ?)
  `, minNo, issueDate, projectId, assetId || null, jobId || null, wsId, purpose, reqBy, reqSig, reqDesig, initialStatus, chainNo);

  await repo.run(`
    INSERT INTO min_approvals (min_id, stage, role, approver_id, signed_name, signature, decision, reason)
    VALUES (?, 'request', 'storekeeper', ?, ?, ?, 'approved', 'Material Issue requested for vehicle / job')
  `, minId, req.user.id, reqBy, reqSig);

  const createdIssues = [];
  let sumCost = 0;
  for (const it of itemsList) {
    const qty = positiveQty(it.qty ?? 1);
    const item = await itemById(repo, it.store_item_id);
    const stockItem = !item && idOf(it.stock_item_id)
      ? await repo.get('SELECT id, name, part_number, section, unit, unit_price FROM core.stock_items WHERE id = ?', idOf(it.stock_item_id))
      : null;
    const desc = clean(it.description) || item?.name || stockItem?.name;
    if (!desc) fail(400, 'Every item needs a description');
    const unit = clean(it.unit) || item?.unit || stockItem?.unit || 'nos';
    const unitPrice = price(it.unit_price !== '' && it.unit_price != null ? it.unit_price : (item?.unit_cost ?? stockItem?.unit_price));
    const cat = await category(repo, it, item);
    const shelf = identity(item || (stockItem ? { id: null, name: stockItem.name, part_number: stockItem.part_number, category: cat.category || stockItem.section } : null), desc, cat.category);
    if (isFab) await checkStock(repo, req, shelf, loc, qty, { always: true });

    const lineTotal = unitPrice != null ? Math.round(qty * Number(unitPrice) * 100) / 100 : null;
    sumCost += lineTotal || 0;

    const issueId = await repo.insert(`
      INSERT INTO issues (asset_id, project_id, job_id, store_item_id, stock_item_id, part_number, description, qty, unit, unit_price, line_total,
                          issue_date, issued_by, category, category_id, min_id, min_no, purpose, chain_no, physical_store_id, store_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, assetId || null, idOf(it.project_id) || projectId, jobId || null, item?.id || null, stockItem?.id || null,
      stockItem?.part_number || item?.part_number || null, desc, qty, unit, unitPrice, lineTotal,
      issueDate, reqBy, cat.category, cat.category_id, minId, minNo, clean(it.purpose) || purpose, chainNo, loc.id, legStore);

    if (jobId) {
      await repo.run(`
        INSERT INTO job_parts (job_id, source_type, source_id, description, qty, unit_price, is_external_repair)
        VALUES (?, 'issue', ?, ?, ?, ?, FALSE)
      `, jobId, issueId, desc, qty, unitPrice);
    }
    await move(repo, shelf, loc, {
      kind: 'out', qty, price: unitPrice, date: issueDate, source: 'issues', id: issueId,
      ref: minNo, asset: assetId || null, job: jobId || null,
    });
    const savedIss = await repo.get('SELECT * FROM issues WHERE id = ?', issueId);
    if (savedIss) createdIssues.push(savedIss);
  }

  if (jobId && createdIssues.length) await refreshCosts(repo, [jobId], createdIssues);
  await repo.audit(req.user, 'min_notes', minId, 'create', { min_no: minNo, items: itemsList.length, total: sumCost, status: initialStatus });
  return {
    ...created({ ok: true, id: minId, min_no: minNo, chain_no: chainNo, items_count: itemsList.length, total_cost: Math.round(sumCost * 100) / 100, status: initialStatus }),
    event: 'stock_updated',
    eventData: { min_id: minId, action: 'create' },
  };
}));

router.post('/min/:id/approve', requireCap('stores.min.approve'), write('min_approve', async (repo, req, access) => {
  const raw = String(req.params.id || '');
  const n = await repo.get('SELECT * FROM min_notes WHERE id = ? OR min_no = ? LIMIT 1', idOf(raw) || -1, raw);
  if (!n) fail(404, 'Material Issue Note not found');
  await assertMinStoreAccess(repo, access, n);
  const actor = await signer(repo, req.user, 'stores.min.approve', req.body?.stand_in_for);
  let creatorId = null;
  try {
    const reqApproval = await repo.get("SELECT approver_id FROM min_approvals WHERE min_id = ? AND stage = 'request' ORDER BY id ASC LIMIT 1", n.id);
    if (reqApproval?.approver_id) creatorId = Number(reqApproval.approver_id);
  } catch (err) {
    if (repo.client === 'postgres' || !/no such table/i.test(String(err?.message))) throw err;
  }
  if (!creatorId) {
    const auditRow = await repo.get(
      "SELECT user_id FROM audit_log WHERE entity IN ('min_notes', 'stock_issue') AND entity_id = ? AND action = 'create' ORDER BY id ASC LIMIT 1",
      n.id
    );
    if (auditRow?.user_id) creatorId = Number(auditRow.user_id);
  }
  if (creatorId) noSelf(req.user, creatorId, actor, 'approve');
  else assertNotSelfLabel(req.user, actor, n.requested_by, 'approve');
  const sig = clean(req.body?.signature) || actor.signature;
  const desig = clean(req.body?.approved_designation) || 'Workshop Foreman';
  await repo.run(`UPDATE min_notes SET status = 'approved', approved_by = ?, approved_sig = ?, approved_at = NOW(), approved_designation = ? WHERE id = ?`,
    actor.name, sig, desig, n.id);
  await repo.run(`INSERT INTO min_approvals (min_id, stage, role, approver_id, signed_name, signature, decision, reason)
    VALUES (?, 'approve', ?, ?, ?, ?, 'approved', ?)`, n.id, isAdmin(req.user) ? 'admin' : 'manager', req.user.id, actor.name, sig, clean(req.body?.reason));
  await repo.audit(req.user, 'min_notes', n.id, 'approve', { approved_by: actor.name, status: 'approved' }, clean(req.body?.reason));
  return { ...ok(await repo.get('SELECT * FROM min_notes WHERE id = ?', n.id)), event: 'stock_updated', eventData: { min_id: n.id, action: 'approve' } };
}));

router.post('/min/:id/receive', requireCap('stores.issue', 'stores.stock_issue', 'stores.min.approve', 'jobs.parts'), write('min_receive', async (repo, req, access) => {
  const raw = String(req.params.id || '');
  const n = await repo.get('SELECT * FROM min_notes WHERE id = ? OR min_no = ? LIMIT 1', idOf(raw) || -1, raw);
  if (!n) fail(404, 'Material Issue Note not found');
  await assertMinStoreAccess(repo, access, n);
  const actor = await signer(repo, req.user);
  const recName = clean(req.body?.received_by) || actor.name || 'Recipient Mechanic';
  const sig = clean(req.body?.signature) || actor.signature;
  const desig = clean(req.body?.received_designation) || 'Mechanic / Fitter';
  await repo.run(`UPDATE min_notes SET status = 'issued', received_by = ?, received_sig = ?, received_at = NOW(), received_designation = ? WHERE id = ?`,
    recName, sig, desig, n.id);
  await repo.run('UPDATE issues SET received_by = ? WHERE min_id = ? OR min_no = ?', recName, n.id, n.min_no);
  await repo.run(`INSERT INTO min_approvals (min_id, stage, role, approver_id, signed_name, signature, decision, reason)
    VALUES (?, 'receive', 'mechanic', ?, ?, ?, 'approved', ?)`, n.id, req.user?.id || null, recName, sig, clean(req.body?.reason));
  await repo.audit(req.user, 'min_notes', n.id, 'receive', { received_by: recName, status: 'issued' });
  return { ...ok(await repo.get('SELECT * FROM min_notes WHERE id = ?', n.id)), event: 'stock_updated', eventData: { min_id: n.id, action: 'receive' } };
}));

router.post('/min/:id/reject', requireCap('stores.min.reject'), write('min_reject', async (repo, req, access) => {
  const raw = String(req.params.id || '');
  const n = await repo.get('SELECT * FROM min_notes WHERE id = ? OR min_no = ? LIMIT 1', idOf(raw) || -1, raw);
  if (!n) fail(404, 'Material Issue Note not found');
  await assertMinStoreAccess(repo, access, n);
  if (n.status === 'rejected') fail(409, 'Material Issue Note is already rejected');
  const reason = clean(req.body?.reason);
  if (!reason) fail(400, 'A reason is required to reject');
  const actor = await signer(repo, req.user);

  const activeIssues = await repo.all(
    "SELECT * FROM issues WHERE (min_id = ? OR (min_no IS NOT NULL AND min_no <> '' AND min_no = ?)) AND NOT COALESCE(voided, FALSE) ORDER BY id",
    n.id, n.min_no || ''
  );
  for (const iss of activeIssues) {
    const retRow = await repo.get('SELECT COALESCE(SUM(qty), 0)::double precision AS v FROM issue_returns WHERE issue_id = ?', iss.id);
    if (Number(retRow?.v || 0) > 0.0001) {
      fail(409, 'Cannot reject a Material Issue Note that already has recorded issue returns; return the remaining quantity instead.');
    }
  }

  const todayStr = day();
  const nowIso = new Date().toISOString();
  const affectedJobIds = new Set();
  for (const iss of activeIssues) {
    await repo.run('UPDATE issues SET voided = TRUE, voided_reason = ? WHERE id = ?', reason, iss.id);
    const origMoves = await repo.all(
      "SELECT * FROM stock_moves WHERE source_table = 'issues' AND source_id = ? AND kind = 'out' ORDER BY id",
      iss.id
    );
    for (const m of origMoves) {
      const revQty = Math.abs(Number(m.qty || 0));
      if (!(revQty > 0)) continue;
      await repo.run(`
        INSERT INTO stock_moves (section, item_key, item_name, store_item_id, kind, qty, unit_price,
                                 txn_date, source_table, source_id, counts, store_id, physical_store_id,
                                 ref, note, asset_id, job_id, mrn_line_id, grn_id)
        VALUES (?, ?, ?, ?, 'adjust', ?, ?, ?, 'min_reject', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, m.section, m.item_key, m.item_name, m.store_item_id || null, revQty, m.unit_price ?? null,
        todayStr, iss.id, m.counts != null ? m.counts : 1, m.store_id || null, m.physical_store_id || null,
        `REJECT ${n.min_no || n.id}`, reason, m.asset_id || null, m.job_id || null, m.mrn_line_id || null, m.grn_id || null);
    }
    if (iss.mrn_line_id) {
      await repo.run(
        'UPDATE mrn_lines SET qty_issued = GREATEST(0, COALESCE(qty_issued, 0) - ?) WHERE id = ?',
        Number(iss.qty || 0), iss.mrn_line_id
      );
    }
    if (iss.stock_item_id && !iss.grn_id && iss.mapping_status !== 'NON_STOCK') {
      await repo.run(
        'UPDATE core.stock_items SET on_hand_qty = COALESCE(on_hand_qty, 0) + ?, updated_at = ? WHERE id = ?',
        Number(iss.qty || 0), nowIso, iss.stock_item_id
      );
    }
    const delParts = await repo.all(
      "DELETE FROM job_parts WHERE source_type = 'issue' AND source_id = ? RETURNING job_id",
      iss.id
    );
    for (const dp of delParts) if (dp.job_id) affectedJobIds.add(Number(dp.job_id));
    if (iss.job_id) affectedJobIds.add(Number(iss.job_id));
  }

  await repo.run(`UPDATE min_notes SET status = 'rejected', rejection_reason = ? WHERE id = ?`, reason, n.id);
  await repo.run(`INSERT INTO min_approvals (min_id, stage, role, approver_id, signed_name, signature, decision, reason)
    VALUES (?, 'approve', 'manager', ?, ?, ?, 'rejected', ?)`, n.id, req.user.id, actor.name, clean(req.body?.signature) || actor.signature, reason);
  if (affectedJobIds.size || activeIssues.some((i) => i.asset_id)) {
    await refreshCosts(repo, [...affectedJobIds], activeIssues);
  }
  await repo.audit(req.user, 'min_notes', n.id, 'reject', { status: 'rejected', reversed_issues: activeIssues.length }, reason);
  return { ...ok(await repo.get('SELECT * FROM min_notes WHERE id = ?', n.id)), event: 'stock_updated', eventData: { min_id: n.id, action: 'reject' } };
}));

router.post('/min/:id/sign', requireCap('stores.issue'), write('min_sign', async (repo, req, access) => {
  const id = idOf(req.params.id);
  const note = await repo.get('SELECT * FROM min_notes WHERE id = ?', id);
  if (!note) fail(404, 'MIN note not found');
  await assertMinStoreAccess(repo, access, note);
  if (req.body?.approved_by !== undefined || req.body?.approved_sig !== undefined) {
    fail(403, 'Approval signatures cannot be overwritten via /sign — use the MIN approve workflow.');
  }
  const sets = [];
  const params = [];
  if (req.body?.requested_by !== undefined) { sets.push('requested_by = ?'); params.push(clean(req.body.requested_by)); }
  if (req.body?.requested_sig !== undefined) { sets.push('requested_sig = ?', 'requested_at = NOW()'); params.push(clean(req.body.requested_sig)); }
  if (req.body?.received_by !== undefined) { sets.push('received_by = ?'); params.push(clean(req.body.received_by)); }
  if (req.body?.received_sig !== undefined) { sets.push('received_sig = ?', 'received_at = NOW()'); params.push(clean(req.body.received_sig)); }
  if (sets.length) {
    params.push(note.id);
    await repo.run(`UPDATE min_notes SET ${sets.join(', ')} WHERE id = ?`, ...params);
  }
  return ok(await repo.get('SELECT * FROM min_notes WHERE id = ?', note.id));
}));

// ===========================================================================
// PHASE 2 — GRN VOUCHERS, GRN APPROVE/REJECT, RECEIVED ITEMS & STOCK TXNS
// ===========================================================================

router.get('/grn-vouchers', read(async (repo, req, access) => {
  const filter = storeFilter(access, await askedGrnStore(repo, req, access), 'v.physical_store_id');
  const clauses = [];
  const params = [];
  if (filter.sql !== 'TRUE') { clauses.push(filter.sql); params.push(...filter.args); }
  const q = clean(req.query.q);
  if (q) {
    const like = `%${q}%`;
    clauses.push("(COALESCE(v.grn_no,'') ILIKE ? OR COALESCE(v.supplier,'') ILIKE ? OR COALESCE(v.invoice_no,'') ILIKE ? OR COALESCE(v.po_no,'') ILIKE ? OR COALESCE(v.project_site,'') ILIKE ?)");
    params.push(like, like, like, like, like);
  }
  if (req.query.status) { clauses.push('v.status = ?'); params.push(String(req.query.status)); }
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  return repo.all(`
    SELECT v.*,
           (SELECT COUNT(*)::int FROM grn g WHERE g.voucher_id = v.id OR (g.grn_no IS NOT NULL AND g.grn_no <> '' AND g.grn_no = v.grn_no)) AS line_count,
           (SELECT COALESCE(SUM(g.qty * COALESCE(g.unit_price, 0)), 0)::double precision FROM grn g WHERE g.voucher_id = v.id OR (g.grn_no IS NOT NULL AND g.grn_no <> '' AND g.grn_no = v.grn_no)) AS total_value,
           (SELECT COUNT(DISTINCT p.file_path)::int FROM line_evidence_photos p JOIN grn g ON p.entity_type = 'grn' AND p.entity_id = g.id WHERE g.voucher_id = v.id OR (g.grn_no IS NOT NULL AND g.grn_no <> '' AND g.grn_no = v.grn_no)) AS attachment_count
      FROM grn_vouchers v
      ${where}
     ORDER BY v.id DESC
     LIMIT ?
  `, ...params, limitOf(req));
}));

router.get('/grn-vouchers/:id', read(async (repo, req) => {
  const raw = String(req.params.id || '');
  const id = idOf(raw) || -1;
  const voucher = await repo.get('SELECT * FROM grn_vouchers WHERE id = ? OR grn_no = ? LIMIT 1', id, raw);
  if (!voucher) fail(404, 'GRN voucher not found');
  const lines = await repo.all(`
    SELECT g.*, m.mrn_no, a.code AS asset_code, a.registration AS asset_reg
      FROM grn g
      LEFT JOIN mrn m ON m.id = g.mrn_id
      LEFT JOIN core.assets a ON a.id = m.asset_id
     WHERE g.voucher_id = ? OR (g.grn_no IS NOT NULL AND g.grn_no <> '' AND g.grn_no = ?)
     ORDER BY g.id
  `, voucher.id, voucher.grn_no || '');
  const approvals = await repo.all(`
    SELECT a.*, u.username FROM grn_approvals a LEFT JOIN core.users u ON u.id = a.approver_id
     WHERE a.voucher_id = ? ORDER BY a.id
  `, voucher.id);
  const seen = new Set();
  const attachments = [];
  for (const l of lines) {
    const lPhotos = await listEvidencePhotos(repo, 'grn', l.id);
    l.photos = lPhotos;
    l.attachments = lPhotos;
    for (const p of lPhotos) {
      const key = p.file_path || p.url || String(p.id);
      if (!seen.has(key)) { seen.add(key); attachments.push(p); }
    }
  }
  voucher.attachments = attachments;
  return { voucher, lines, approvals, attachments };
}));

router.post('/grn-vouchers', requireCap('stores.grn.receive'), write('grn_voucher_create', async (repo, req, access) => {
  const b = req.body || {};
  const grnNo = clean(b.grn_no) || await nextNo(repo, 'grn_vouchers', 'grn_no', 'GRN-');
  const receivedDate = /^\d{4}-\d{2}-\d{2}$/.test(String(b.received_date || '')) ? String(b.received_date) : day();
  const supplier = clean(b.supplier);
  const projectSite = clean(b.project_site) || 'Central Workshop';
  const poNo = clean(b.po_no);
  const invoiceNo = clean(b.invoice_no);
  const deliveryNoteNo = clean(b.delivery_note_no);
  const binCardPage = clean(b.bin_card_page);
  const actor = await signer(repo, req.user);
  const preparedBy = clean(b.prepared_by) || actor.name;
  const preparedSig = clean(b.prepared_sig) || actor.signature;
  const preparedDesig = clean(b.prepared_designation) || 'Receiving Storekeeper';
  const grnIds = Array.isArray(b.grn_ids) ? b.grn_ids.map(idOf).filter(Boolean) : [];
  const lines = Array.isArray(b.lines) ? b.lines : [];
  const loc = await storeFor(repo, req, access, idOf(b.physical_store_id || b.store_location_id), 'receive');

  let chainNo = clean(b.chain_no);
  if (!chainNo) {
    for (const l of lines) {
      if (idOf(l.mrn_id)) {
        const m = await repo.get('SELECT chain_no FROM mrn WHERE id = ?', idOf(l.mrn_id));
        if (m && m.chain_no) { chainNo = m.chain_no; break; }
      }
      if (idOf(l.mrn_line_id)) {
        const ml = await repo.get('SELECT m.chain_no FROM mrn_lines ml JOIN mrn m ON m.id = ml.mrn_id WHERE ml.id = ?', idOf(l.mrn_line_id));
        if (ml && ml.chain_no) { chainNo = ml.chain_no; break; }
      }
    }
  }

  const voucherId = await repo.insert(`
    INSERT INTO grn_vouchers (grn_no, received_date, supplier, project_site, po_no, invoice_no, delivery_note_no, bin_card_page,
                              prepared_by, prepared_sig, prepared_at, prepared_designation, status, chain_no, physical_store_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_approval', ?, ?)
  `, grnNo, receivedDate, supplier, projectSite, poNo, invoiceNo, deliveryNoteNo, binCardPage,
    preparedBy, preparedSig, new Date().toISOString(), preparedDesig, chainNo, loc.id);

  await repo.run(`
    INSERT INTO grn_approvals (voucher_id, stage, role, approver_id, signed_name, signature, decision, reason)
    VALUES (?, 'prepare', 'storekeeper', ?, ?, ?, 'approved', 'Goods received, counted and inspected')
  `, voucherId, req.user.id, preparedBy, preparedSig);

  const createdIds = [];
  for (const ln of lines) {
    const qty = Number(ln.qty || 0);
    if (!(qty > 0)) continue;
    const { mrn, line } = await requestLink(repo, access, ln.mrn_id, ln.mrn_line_id);
    const item = await itemById(repo, ln.store_item_id || ln.stock_item_id || line?.store_item_id);
    const desc = clean(ln.description) || line?.description || item?.name;
    if (!desc) continue;
    const unitPrice = price(ln.unit_price !== '' && ln.unit_price != null ? ln.unit_price : null);
    const source = clean(ln.purchase_source || b.purchase_source);
    const lineLoc = idOf(ln.physical_store_id || ln.store_location_id)
      ? await storeFor(repo, req, access, idOf(ln.physical_store_id || ln.store_location_id), 'receive')
      : loc;
    const lineLeg = await legacyStore(repo, lineLoc);
    const gid = await repo.insert(`
      INSERT INTO grn (status, voucher_id, grn_no, grn_date, mrn_id, mrn_line_id, store_item_id, description, qty, unit,
                       unit_price, supplier, po_no, invoice_no, invoice_date, delivery_note_no, delivery_date, bin_card_page,
                       purchase_source, purchase_source_norm, project_site, prepared_by, prepared_sig, prepared_at,
                       chain_no, store_id, physical_store_id)
      VALUES ('pending_approval', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, voucherId, grnNo, receivedDate, mrn?.id || null, line?.id || null, item?.id || null, desc, qty,
      clean(ln.unit) || line?.unit || item?.unit || 'nos', unitPrice, clean(ln.supplier) || supplier,
      poNo, clean(ln.invoice_no) || invoiceNo, ln.invoice_date || b.invoice_date || null, deliveryNoteNo,
      receivedDate, binCardPage, source, source, projectSite, preparedBy, preparedSig, new Date().toISOString(),
      chainNo || mrn?.chain_no || null, lineLeg, lineLoc.id);
    createdIds.push(gid);

    if (line) {
      await repo.run('UPDATE mrn_lines SET qty_received = COALESCE(qty_received, 0) + ? WHERE id = ?', qty, line.id);
      await repo.run(`
        UPDATE mrn SET status = CASE WHEN EXISTS (
          SELECT 1 FROM mrn_lines WHERE mrn_id = ? AND COALESCE(qty_received, 0) < qty AND NOT COALESCE(is_cancelled, FALSE)
        ) THEN 'partially_received' ELSE 'received' END
         WHERE id = ? AND status <> 'closed'
      `, mrn.id, mrn.id);
    }
    await move(repo, identity(item, desc, line?.category || ln.category), lineLoc, {
      kind: 'in', qty, price: unitPrice, date: receivedDate, source: 'grn', id: gid,
      ref: grnNo, asset: mrn?.asset_id || null, job: mrn?.job_id || null, line: line?.id || null,
    });
    if (unitPrice != null) {
      const rec = await document(repo, 'grn', gid, access);
      await cascadePrice(repo, rec, unitPrice);
    }
  }

  for (const gid of grnIds) {
    await repo.run('UPDATE grn SET voucher_id = ?, grn_no = COALESCE(grn_no, ?) WHERE id = ?', voucherId, grnNo, gid);
  }

  const allAffected = createdIds.concat(grnIds);
  if (allAffected.length && Array.isArray(b.attachments) && b.attachments.length) {
    await saveBatchGrnAttachmentsPg(repo, req, allAffected, b.attachments, 'invoice');
  }

  await repo.audit(req.user, 'grn_voucher', voucherId, 'create', { grn_no: grnNo, lines: allAffected.length, attachments_count: Array.isArray(b.attachments) ? b.attachments.length : 0 });
  const voucher = await repo.get('SELECT * FROM grn_vouchers WHERE id = ?', voucherId);
  return { ...created({ ...voucher, id: voucherId, grn_no: grnNo, created_grn_ids: createdIds }), event: 'stock_updated', eventData: { voucher_id: voucherId, action: 'grn_voucher' } };
}));

router.post('/grn-vouchers/:id/approve', requireCap('stores.grn.approve'), write('grn_voucher_approve', async (repo, req, access) => {
  const raw = String(req.params.id || '');
  const id = idOf(raw) || -1;
  const v = await repo.get('SELECT * FROM grn_vouchers WHERE id = ? OR grn_no = ? LIMIT 1', id, raw);
  if (!v) fail(404, 'GRN voucher not found');
  if (v.physical_store_id && !access.global && !access.can(Number(v.physical_store_id), 'view')) {
    fail(403, 'Tenancy boundary violation: document belongs to another store');
  }
  if (v.status === 'approved') fail(409, 'Already approved');
  const actor = await signer(repo, req.user, 'stores.grn.approve', req.body?.stand_in_for);
  const prepRow = await repo.get("SELECT approver_id FROM grn_approvals WHERE voucher_id = ? AND stage = 'prepare' ORDER BY id ASC LIMIT 1", v.id);
  let preparerId = prepRow?.approver_id ? Number(prepRow.approver_id) : null;
  if (!preparerId) {
    const auditRow = await repo.get("SELECT user_id FROM audit_log WHERE entity = 'grn_voucher' AND entity_id = ? AND action = 'create' ORDER BY id ASC LIMIT 1", v.id);
    if (auditRow?.user_id) preparerId = Number(auditRow.user_id);
  }
  if (preparerId) noSelf(req.user, preparerId, actor, 'approve');
  else assertNotSelfLabel(req.user, actor, v.prepared_by, 'approve');
  const vLines = await repo.all('SELECT id FROM grn WHERE voucher_id = ? OR (grn_no IS NOT NULL AND grn_no <> \'\' AND grn_no = ?)', v.id, v.grn_no || '');
  const vGrnIds = vLines.map((l) => Number(l.id)).filter(Boolean);
  if (Array.isArray(req.body?.attachments) && req.body.attachments.length && vGrnIds.length) {
    await saveBatchGrnAttachmentsPg(repo, req, vGrnIds, req.body.attachments, 'invoice');
  }
  if (vGrnIds.length) {
    await enforceGrnDocOrOverride(repo, req, vGrnIds, {
      entity: 'grn_voucher',
      entityId: v.id,
      action: 'override_missing_doc',
      verb: 'approving',
      after: { grn_no: v.grn_no, voucher_id: v.id },
    });
  }
  const sig = clean(req.body?.signature) || actor.signature;
  const desig = clean(req.body?.approved_designation) || 'Store In-Charge';
  await repo.run(`UPDATE grn_vouchers SET status = 'approved', approved_by = ?, approved_sig = ?, approved_at = NOW(), approved_designation = ? WHERE id = ?`,
    actor.name, sig, desig, v.id);
  await repo.run(`UPDATE grn SET status = 'approved', approved_by = ?, approved_sig = ?, approved_at = NOW() WHERE voucher_id = ? OR (grn_no IS NOT NULL AND grn_no <> '' AND grn_no = ?)`,
    actor.name, sig, v.id, v.grn_no || '');
  await repo.run(`INSERT INTO grn_approvals (voucher_id, stage, role, approver_id, signed_name, signature, decision, reason)
    VALUES (?, 'approve', 'manager', ?, ?, ?, 'approved', ?)`, v.id, req.user.id, actor.name, sig, clean(req.body?.reason));
  await repo.audit(req.user, 'grn_voucher', v.id, 'approve', { approved_by: actor.name });
  return { ...ok(await repo.get('SELECT * FROM grn_vouchers WHERE id = ?', v.id)), event: 'stock_updated', eventData: { voucher_id: v.id, action: 'approve' } };
}));

async function reverseGrnLinesOnReject(repo, grnRows, reason) {
  const active = grnRows.filter((g) => g && g.status !== 'rejected');
  if (!active.length) fail(409, 'GRN is already rejected');

  for (const g of active) {
    const issRow = await repo.get(`
      SELECT COALESCE(SUM(i.qty), 0)::double precision AS issued_qty,
             COALESCE((
               SELECT SUM(r.qty) FROM issue_returns r
                 JOIN issues ir ON ir.id = r.issue_id
                WHERE ir.grn_id = ? AND NOT COALESCE(ir.voided, FALSE)
             ), 0)::double precision AS returned_qty
        FROM issues i
       WHERE i.grn_id = ? AND NOT COALESCE(i.voided, FALSE)
    `, g.id, g.id);
    const netIssued = Number(issRow?.issued_qty || 0) - Number(issRow?.returned_qty || 0);
    if (netIssued > 0.0001) {
      fail(409, `Cannot reject GRN #${g.grn_no || g.id}: ${netIssued} unit(s) have already been issued; return or reject the MIN first.`);
    }
  }

  const todayStr = day();
  const touchedMrnIds = new Set();
  const affectedJobIds = new Set();
  for (const g of active) {
    await repo.run("UPDATE grn SET status = 'rejected', rejection_reason = ? WHERE id = ?", reason, g.id);
    const origMoves = await repo.all(
      "SELECT * FROM stock_moves WHERE source_table = 'grn' AND source_id = ? AND kind = 'in' ORDER BY id",
      g.id
    );
    for (const m of origMoves) {
      const revQty = Math.abs(Number(m.qty || 0));
      if (!(revQty > 0)) continue;
      await repo.run(`
        INSERT INTO stock_moves (section, item_key, item_name, store_item_id, kind, qty, unit_price,
                                 txn_date, source_table, source_id, counts, store_id, physical_store_id,
                                 ref, note, asset_id, job_id, mrn_line_id, grn_id)
        VALUES (?, ?, ?, ?, 'adjust', ?, ?, ?, 'grn_reject', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, m.section, m.item_key, m.item_name, m.store_item_id || null, -revQty, m.unit_price ?? null,
        todayStr, g.id, m.counts != null ? m.counts : 1, m.store_id || null, m.physical_store_id || null,
        `REJECT ${g.grn_no || g.id}`, reason, m.asset_id || null, m.job_id || null, m.mrn_line_id || null, g.id);
    }
    if (g.mrn_line_id) {
      await repo.run(
        'UPDATE mrn_lines SET qty_received = GREATEST(0, COALESCE(qty_received, 0) - ?) WHERE id = ?',
        Number(g.qty || 0), g.mrn_line_id
      );
    }
    if (g.mrn_id) touchedMrnIds.add(Number(g.mrn_id));
    const delParts = await repo.all(
      "DELETE FROM job_parts WHERE source_type = 'grn' AND source_id = ? RETURNING job_id",
      g.id
    );
    for (const dp of delParts) if (dp.job_id) affectedJobIds.add(Number(dp.job_id));
  }

  for (const mrnId of touchedMrnIds) {
    await repo.run(`
      UPDATE mrn
         SET status = CASE
           WHEN NOT EXISTS (
             SELECT 1 FROM mrn_lines WHERE mrn_id = ? AND COALESCE(qty_received, 0) > 0 AND NOT COALESCE(is_cancelled, FALSE)
           ) THEN 'open'
           WHEN EXISTS (
             SELECT 1 FROM mrn_lines WHERE mrn_id = ? AND COALESCE(qty_received, 0) < qty AND NOT COALESCE(is_cancelled, FALSE)
           ) THEN 'partially_received'
           ELSE 'received'
         END
       WHERE id = ? AND status <> 'closed'
    `, mrnId, mrnId, mrnId);
  }
  if (affectedJobIds.size) await refreshCosts(repo, [...affectedJobIds], []);
  return active.length;
}

router.post('/grn-vouchers/:id/reject', requireCap('stores.grn.reject', 'stores.grn.approve'), write('grn_voucher_reject', async (repo, req, access) => {
  const raw = String(req.params.id || '');
  const id = idOf(raw) || -1;
  const v = await repo.get('SELECT * FROM grn_vouchers WHERE id = ? OR grn_no = ? LIMIT 1', id, raw);
  if (!v) fail(404, 'GRN voucher not found');
  if (v.physical_store_id && !access.global && !access.can(Number(v.physical_store_id), 'view')) {
    fail(403, 'Tenancy boundary violation: document belongs to another store');
  }
  if (v.status === 'rejected') fail(409, 'GRN voucher is already rejected');
  const reason = clean(req.body?.reason);
  if (!reason) fail(400, 'A reason is required to reject');
  const actor = await signer(repo, req.user);
  const vLines = await repo.all(
    "SELECT * FROM grn WHERE voucher_id = ? OR (grn_no IS NOT NULL AND grn_no <> '' AND grn_no = ?) ORDER BY id",
    v.id, v.grn_no || ''
  );
  const reversedCount = vLines.length ? await reverseGrnLinesOnReject(repo, vLines, reason) : 0;
  await repo.run(`UPDATE grn_vouchers SET status = 'rejected', rejection_reason = ? WHERE id = ?`, reason, v.id);
  await repo.run(`INSERT INTO grn_approvals (voucher_id, stage, role, approver_id, signed_name, signature, decision, reason)
    VALUES (?, 'approve', 'manager', ?, ?, ?, 'rejected', ?)`, v.id, req.user.id, actor.name, clean(req.body?.signature) || actor.signature, reason);
  await repo.audit(req.user, 'grn_voucher', v.id, 'reject', { reason, reversed_lines: reversedCount });
  return { ...ok(await repo.get('SELECT * FROM grn_vouchers WHERE id = ?', v.id)), event: 'stock_updated', eventData: { voucher_id: v.id, action: 'reject' } };
}));

router.post('/grn-vouchers/:id/sign', requireCap('stores.grn.receive', 'stores.grn.approve'), write('grn_voucher_sign', async (repo, req, access) => {
  const id = idOf(req.params.id);
  const v = await repo.get('SELECT * FROM grn_vouchers WHERE id = ?', id);
  if (!v) fail(404, 'GRN voucher not found');
  if (v.physical_store_id && !access.global && !access.can(Number(v.physical_store_id), 'view')) {
    fail(403, 'Tenancy boundary violation: document belongs to another store');
  }
  if (req.body?.approved_by !== undefined || req.body?.approved_sig !== undefined) {
    fail(403, 'Approval signatures cannot be overwritten via /sign — use the GRN voucher approve workflow.');
  }
  const sets = [];
  const params = [];
  if (req.body?.prepared_by !== undefined) { sets.push('prepared_by = ?'); params.push(clean(req.body.prepared_by)); }
  if (req.body?.prepared_sig !== undefined) { sets.push('prepared_sig = ?', 'prepared_at = ?'); params.push(clean(req.body.prepared_sig), new Date().toISOString()); }
  if (sets.length) {
    params.push(v.id);
    await repo.run(`UPDATE grn_vouchers SET ${sets.join(', ')} WHERE id = ?`, ...params);
  }
  return ok(await repo.get('SELECT * FROM grn_vouchers WHERE id = ?', v.id));
}));

router.post('/grn/:id/approve', requireCap('stores.grn.approve'), write('grn_approve', async (repo, req, access) => {
  const g = await document(repo, 'grn', req.params.id, access);
  const actor = await signer(repo, req.user, 'stores.grn.approve', req.body?.stand_in_for);
  let preparerId = null;
  if (g.voucher_id) {
    const prepRow = await repo.get("SELECT approver_id FROM grn_approvals WHERE voucher_id = ? AND stage = 'prepare' ORDER BY id ASC LIMIT 1", g.voucher_id);
    if (prepRow?.approver_id) preparerId = Number(prepRow.approver_id);
  }
  if (!preparerId) {
    const auditRow = await repo.get("SELECT user_id FROM audit_log WHERE entity = 'grn' AND entity_id = ? AND action = 'create' ORDER BY id ASC LIMIT 1", g.id);
    if (auditRow?.user_id) preparerId = Number(auditRow.user_id);
  }
  if (preparerId) noSelf(req.user, preparerId, actor, 'approve');
  else assertNotSelfLabel(req.user, actor, g.prepared_by, 'approve');
  if (Array.isArray(req.body?.attachments) && req.body.attachments.length) {
    await saveBatchGrnAttachmentsPg(repo, req, [g.id], req.body.attachments, 'invoice');
  }
  await enforceGrnDocOrOverride(repo, req, [g.id], {
    entity: 'grn',
    entityId: g.id,
    action: 'override_missing_doc',
    verb: 'approving',
    after: { grn_no: g.grn_no, id: g.id },
  });
  const sig = clean(req.body?.signature) || actor.signature;
  await repo.run(`UPDATE grn SET status = 'approved', approved_by = ?, approved_sig = ?, approved_at = NOW() WHERE id = ?`, actor.name, sig, g.id);
  if (g.voucher_id) {
    await repo.run(`UPDATE grn_vouchers SET status = 'approved', approved_by = ?, approved_sig = ?, approved_at = NOW() WHERE id = ?`, actor.name, sig, g.voucher_id);
    await repo.run(`INSERT INTO grn_approvals (voucher_id, stage, role, approver_id, signed_name, signature, decision, reason)
      VALUES (?, 'approve', 'manager', ?, ?, ?, 'approved', ?)`, g.voucher_id, req.user.id, actor.name, sig, clean(req.body?.reason));
  }
  await repo.audit(req.user, 'grn', g.id, 'approve', { approved_by: actor.name });
  return { ...ok(await document(repo, 'grn', g.id, access)), event: 'stock_updated', eventData: { grn_id: g.id, action: 'approve' } };
}));

router.post('/grn/:id/reject', requireCap('stores.grn.reject', 'stores.grn.approve'), write('grn_reject', async (repo, req, access) => {
  const g = await document(repo, 'grn', req.params.id, access);
  if (g.status === 'rejected') fail(409, 'GRN is already rejected');
  const reason = clean(req.body?.reason);
  if (!reason) fail(400, 'A reason is required to reject');
  const actor = await signer(repo, req.user);
  await reverseGrnLinesOnReject(repo, [g], reason);
  if (g.voucher_id) {
    const remaining = await repo.get(
      "SELECT COUNT(*)::int AS c FROM grn WHERE voucher_id = ? AND COALESCE(status, 'pending_approval') <> 'rejected'",
      g.voucher_id
    );
    if (Number(remaining?.c || 0) === 0) {
      await repo.run(`UPDATE grn_vouchers SET status = 'rejected', rejection_reason = ? WHERE id = ?`, reason, g.voucher_id);
      await repo.run(`INSERT INTO grn_approvals (voucher_id, stage, role, approver_id, signed_name, signature, decision, reason)
        VALUES (?, 'approve', 'manager', ?, ?, ?, 'rejected', ?)`, g.voucher_id, req.user.id, actor.name, clean(req.body?.signature) || actor.signature, reason);
    }
  }
  await repo.audit(req.user, 'grn', g.id, 'reject', { reason, qty_reversed: Number(g.qty || 0) });
  return { ...ok(await document(repo, 'grn', g.id, access)), event: 'stock_updated', eventData: { grn_id: g.id, action: 'reject' } };
}));

router.get('/received', read(async (repo, req, access) => {
  const filter = storeFilter(access, await askedGrnStore(repo, req, access), 'g.physical_store_id');
  const clauses = ["COALESCE(g.status, 'received') <> 'rejected'"];
  const params = [];
  if (filter.sql !== 'TRUE') { clauses.push(filter.sql); params.push(...filter.args); }
  if (req.query.asset_id) { clauses.push('m.asset_id = ?'); params.push(idOf(req.query.asset_id)); }
  if (req.query.job_id) { clauses.push('m.job_id = ?'); params.push(idOf(req.query.job_id)); }
  if (req.query.mrn) { clauses.push('COALESCE(m.mrn_no, \'\') ILIKE ?'); params.push(`%${clean(req.query.mrn)}%`); }
  const q = clean(req.query.q);
  if (q) {
    const like = `%${q}%`;
    clauses.push(`(COALESCE(g.description,'') ILIKE ? OR COALESCE(g.grn_no,'') ILIKE ? OR COALESCE(m.mrn_no,'') ILIKE ?
      OR COALESCE(g.supplier,'') ILIKE ? OR COALESCE(g.invoice_no,'') ILIKE ? OR COALESCE(g.part_number,'') ILIKE ?
      OR COALESCE(g.received_part_no,'') ILIKE ? OR COALESCE(g.chain_no,'') ILIKE ? OR COALESCE(sk.part_number,'') ILIKE ?
      OR COALESCE(ml.part_number,'') ILIKE ? OR COALESCE(a.code,'') ILIKE ? OR COALESCE(a.registration,'') ILIKE ? OR COALESCE(j.job_no,'') ILIKE ?)`);
    for (let i = 0; i < 13; i++) params.push(like);
  }
  const rows = await repo.all(`
    SELECT g.id AS grn_id, g.id, g.grn_no, g.voucher_id, g.mrn_id, g.mrn_line_id, g.store_item_id,
           COALESCE(g.stock_item_id, ml.stock_item_id) AS stock_item_id,
           COALESCE(NULLIF(TRIM(g.part_number), ''), sk.part_number, ml.part_number) AS part_number,
           COALESCE(
             NULLIF(TRIM(g.mapping_status), ''),
             NULLIF(TRIM(ml.mapping_status), ''),
             CASE WHEN COALESCE(NULLIF(TRIM(g.part_number), ''), sk.part_number, ml.part_number) IS NOT NULL THEN 'MAPPED' ELSE 'PENDING_MAPPING' END
           ) AS mapping_status,
           ml.non_stock_reason,
           g.description, g.received_part_no, g.qty, g.unit, g.unit_price, g.supplier,
           g.invoice_no, CAST(COALESCE(g.delivery_date, g.grn_date) AS TEXT) AS delivery_date,
           CAST(COALESCE(g.delivery_date, g.grn_date) AS TEXT) AS received_date,
           COALESCE(g.purchase_source_norm, g.purchase_source) AS source,
           g.status, g.physical_store_id, g.store_id, g.chain_no,
           m.mrn_no, m.asset_id, m.job_id, ml.category,
           sk.section,
           COALESCE(sk.on_hand_qty, 0)::double precision AS stock_on_hand,
           sk.baseline_at AS effective_baseline_at,
           a.code AS asset_code, a.registration AS asset_reg,
           COALESCE(a.registration, a.code) AS vehicle,
           j.job_no,
           COALESCE(iss.issued_qty, 0)::double precision AS issued_qty,
           GREATEST(0, COALESCE(g.qty, 0) - COALESCE(iss.issued_qty, 0))::double precision AS remaining
      FROM grn g
      LEFT JOIN mrn m ON m.id = g.mrn_id
      LEFT JOIN mrn_lines ml ON ml.id = g.mrn_line_id
      LEFT JOIN core.stock_items sk ON sk.id = COALESCE(g.stock_item_id, ml.stock_item_id)
      LEFT JOIN core.assets a ON a.id = m.asset_id
      LEFT JOIN job_cards j ON j.id = m.job_id
      LEFT JOIN (
        SELECT grn_id, COALESCE(SUM(qty), 0)::double precision AS issued_qty
          FROM issues
         WHERE grn_id IS NOT NULL AND NOT COALESCE(voided, FALSE)
         GROUP BY grn_id
      ) iss ON iss.grn_id = g.id
     WHERE ${clauses.join(' AND ')}
     ORDER BY g.id DESC
     LIMIT ?
  `, ...params, limitOf(req, 200));
  const includeDone = req.query.include_done === '1';
  return includeDone ? rows : rows.filter((r) => Number(r.remaining) > 0.0001);
}));

router.post('/grn/bulk-receive', requireCap('stores.grn.receive'), write('grn_bulk_receive', async (repo, req, access) => {
  const b = req.body || {};
  const rows = Array.isArray(b.rows) ? b.rows : [];
  if (!rows.length) fail(400, 'Nothing to receive');
  const bulkLocId = idOf(b.physical_store_id || b.store_location_id);
  const createdIds = [];
  const mrnIds = new Set();
  const skipped = [];

  for (const r of rows) {
    const lineId = idOf(r.mrn_line_id);
    const qty = Number(r.qty || 0);
    if (!lineId || !(qty > 0)) continue;
    const { mrn, line } = await requestLink(repo, access, r.mrn_id, lineId);
    if (!line) { skipped.push({ mrn_line_id: lineId, reason: `Line #${lineId} not found` }); continue; }
    if (/tyre|batter/i.test(line.category || '') && !isAdmin(req.user) && !['edit', 'full'].includes(req.user.permissions?.tb_grn)) {
      skipped.push({ mrn_line_id: lineId, reason: 'your role may not take tyres or batteries into stores' });
      continue;
    }
    const alreadyRec = Number(line.qty_received || 0);
    const orderedQty = Number(line.qty || 0);
    if (alreadyRec + qty > orderedQty + 0.0001) {
      skipped.push({ mrn_line_id: lineId, reason: `would exceed the requested ${orderedQty} (already ${alreadyRec})` });
      continue;
    }
    const rowLoc = await storeFor(
      repo, req, access,
      idOf(r.physical_store_id || r.store_location_id) || bulkLocId || line.target_store_location_id || mrn.target_store_location_id,
      'receive'
    );
    const rowLeg = await legacyStore(repo, rowLoc);
    const item = await itemById(repo, r.store_item_id || line.store_item_id);
    const desc = clean(r.description) || line.description || item?.name;
    const unitPrice = price(r.unit_price !== '' && r.unit_price != null ? r.unit_price : null);
    const source = clean(r.purchase_source || b.purchase_source || line.purchase_source);
    if (source && !purchaseSources.includes(source)) {
      skipped.push({ mrn_line_id: lineId, reason: 'Invalid purchase_source' });
      continue;
    }
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(r.delivery_date || b.delivery_date || '')) ? String(r.delivery_date || b.delivery_date) : day();
    const grnDate = /^\d{4}-\d{2}-\d{2}$/.test(String(r.grn_date || b.grn_date || '')) ? String(r.grn_date || b.grn_date) : date;
    const grnNo = clean(r.grn_no || b.grn_no) || await nextNo(repo, 'grn', 'grn_no', 'GRN-');
    const receivedPart = clean(r.received_part_no);
    const preparedBy = clean(r.prepared_by || b.prepared_by) || req.user?.fullName || req.user?.username || null;
    const gid = await repo.insert(`
      INSERT INTO grn (status, grn_no, grn_date, mrn_id, mrn_line_id, store_item_id, description, received_part_no, qty, unit,
                       unit_price, supplier, invoice_no, invoice_date, delivery_date, purchase_source, purchase_source_norm,
                       prepared_by, chain_no, store_id, physical_store_id)
      VALUES ('pending_approval', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, grnNo, grnDate, mrn.id, line.id, item?.id || null, desc, receivedPart, qty, clean(r.unit) || line.unit || item?.unit || 'nos',
      unitPrice, clean(r.supplier || b.supplier), clean(r.invoice_no || b.invoice_no), r.invoice_date || b.invoice_date || null,
      date, source, source, preparedBy, mrn.chain_no || null, rowLeg, rowLoc.id);
    createdIds.push(gid);
    mrnIds.add(Number(mrn.id));

    await repo.run('UPDATE mrn_lines SET qty_received = COALESCE(qty_received, 0) + ? WHERE id = ?', qty, line.id);
    await repo.run(`
      UPDATE mrn SET status = CASE WHEN EXISTS (
        SELECT 1 FROM mrn_lines WHERE mrn_id = ? AND COALESCE(qty_received, 0) < qty AND NOT COALESCE(is_cancelled, FALSE)
      ) THEN 'partially_received' ELSE 'received' END
       WHERE id = ? AND status <> 'closed'
    `, mrn.id, mrn.id);
    if (Array.isArray(r.attachments) && r.attachments.length) {
      await saveBatchGrnAttachmentsPg(repo, req, [gid], r.attachments, 'invoice');
    }
    await move(repo, identity(item, desc, line.category), rowLoc, {
      kind: 'in', qty, price: unitPrice, date, source: 'grn', id: gid,
      ref: grnNo, asset: mrn.asset_id || null, job: mrn.job_id || null, line: line.id,
    });
    if (unitPrice != null) {
      const rec = await document(repo, 'grn', gid, access);
      await cascadePrice(repo, rec, unitPrice);
    }
  }
  if (createdIds.length) {
    await repo.audit(req.user, 'grn', null, 'bulk_receive', { count: createdIds.length, mrns: [...mrnIds] });
  }
  return {
    ...created({ ok: true, received: createdIds.length, count: createdIds.length, mrns: mrnIds.size, created: createdIds, skipped }),
    event: 'stock_updated',
    eventData: { action: 'bulk_receive', count: createdIds.length },
  };
}));

router.post('/grn/bulk-price', requireCap('stores.grn.edit'), write('grn_bulk_price', async (repo, req, access) => {
  const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
  if (!rows.length) fail(400, 'Nothing to save');
  let saved = 0;
  let jobsRefreshed = 0;
  let jobPartsUpdated = 0;
  for (const r of rows) {
    const id = idOf(r.id);
    if (!id) continue;
    const rec = await document(repo, 'grn', id, access);
    const sets = [];
    const params = [];
    let amt = null;
    const hasPriceNow = r.unit_price !== undefined && r.unit_price !== '' && r.unit_price !== null;
    if (r.unit_price !== undefined) {
      amt = price(r.unit_price);
      sets.push('unit_price = ?');
      params.push(amt);
      if (amt != null && rec.unit_price == null && !rec.priced_at) {
        sets.push('priced_at = ?');
        params.push(new Date().toISOString());
      }
    }
    for (const col of ['supplier', 'invoice_no', 'grn_no', 'received_part_no']) {
      if (r[col] !== undefined) { sets.push(`${col} = ?`); params.push(clean(r[col])); }
    }
    for (const col of ['invoice_date', 'grn_date', 'delivery_date']) {
      if (r[col] !== undefined) {
        const val = clean(r[col]);
        if (val && !/^\d{4}-\d{2}-\d{2}$/.test(val)) fail(400, `${col} must be YYYY-MM-DD`);
        sets.push(`${col} = ?`);
        params.push(val);
      }
    }
    if (r.purchase_source !== undefined) {
      const src = clean(r.purchase_source);
      if (src && !purchaseSources.includes(src)) continue;
      sets.push('purchase_source = ?', 'purchase_source_norm = ?');
      params.push(src, src);
    }
    const hasAtts = Array.isArray(r.attachments) && r.attachments.length > 0;
    if (!sets.length && !hasAtts) continue;
    if (sets.length) {
      await repo.run(`UPDATE grn SET ${sets.join(', ')} WHERE id = ?`, ...params, rec.id);
    }
    if (r.delivery_date !== undefined && clean(r.delivery_date)) {
      await repo.run("UPDATE stock_moves SET txn_date = ? WHERE source_table = 'grn' AND source_id = ?", clean(r.delivery_date), rec.id);
    }
    if (hasAtts) {
      await saveBatchGrnAttachmentsPg(repo, req, [rec.id], r.attachments, 'invoice');
    }
    if (hasPriceNow && amt != null) {
      const casc = await cascadePrice(repo, rec, amt);
      jobsRefreshed += casc?.jobsRefreshed || 0;
      jobPartsUpdated += casc?.jobPartsUpdated || 0;
    }
    saved++;
  }
  if (saved) await repo.audit(req.user, 'grn', null, 'bulk_price', { saved, jobs_refreshed: jobsRefreshed, job_parts_updated: jobPartsUpdated });
  return { ...ok({ ok: true, saved, jobs_refreshed: jobsRefreshed, job_parts_updated: jobPartsUpdated }), event: 'stock_updated', eventData: { action: 'bulk_price', saved } };
}));

router.post('/job-parts/bulk-price', requireCap('stores.grn.edit'), write('job_parts_bulk_price', async (repo, req) => {
  const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
  if (!rows.length) fail(400, 'Nothing to save');
  let saved = 0;
  const touchedJobs = new Set();
  for (const r of rows) {
    const id = idOf(r.id);
    if (!id || r.unit_price === '' || r.unit_price == null) continue;
    const amt = price(r.unit_price);
    const jp = await repo.get('SELECT * FROM job_parts WHERE id = ?', id);
    if (!jp) continue;
    await repo.run('UPDATE job_parts SET unit_price = ? WHERE id = ?', amt, jp.id);
    if (jp.source_type === 'issue' && jp.source_id) {
      await repo.run('UPDATE issues SET unit_price = ?, line_total = ROUND((qty * ?)::numeric, 2) WHERE id = ?', amt, amt, jp.source_id);
    }
    if (jp.job_id) touchedJobs.add(Number(jp.job_id));
    saved++;
  }
  if (touchedJobs.size) await refreshCosts(repo, [...touchedJobs], []);
  return ok({ ok: true, saved, jobs_refreshed: touchedJobs.size });
}));

router.post('/items/:id/txn', requireCap('stores.items.txn', 'stores.items.edit'), write('item_txn', async (repo, req, access) => {
  const itemId = idOf(req.params.id);
  const item = await itemById(repo, itemId);
  if (!item) fail(404, 'Item not found');
  const b = req.body || {};
  require_(b, ['txn_type', 'qty']);
  const loc = await storeFor(repo, req, access, idOf(b.physical_store_id || b.store_location_id), 'receive');
  const txnType = String(b.txn_type).trim().toLowerCase();
  const kindMap = {
    receipt: 'in',
    in: 'in',
    issue: 'out',
    out: 'out',
    opening: 'opening',
    adjust: 'adjust',
    adjustment: 'adjust',
  };
  const kind = kindMap[txnType];
  if (!kind) fail(400, 'txn_type must be receipt, issue, opening, or adjust');
  const gitTypeMap = { in: 'receipt', out: 'issue', opening: 'opening', adjust: 'adjustment' };

  const rawQty = Number(b.qty);
  if (!Number.isFinite(rawQty)) fail(400, 'Invalid qty');
  let moveQty;
  if (kind === 'in' || kind === 'out') {
    moveQty = positiveQty(rawQty);
  } else if (kind === 'opening') {
    if (rawQty < 0) fail(400, 'Opening quantity cannot be negative');
    moveQty = rawQty;
  } else {
    if (Math.abs(rawQty) < 0.000001) fail(400, 'Adjustment quantity cannot be zero');
    moveQty = rawQty;
  }

  const shelf = identity(item);
  const unitPrice = price(b.unit_price != null && b.unit_price !== '' ? b.unit_price : item.unit_cost);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.txn_date || '')) ? String(b.txn_date) : day();
  if (kind === 'out') {
    const rule = await repo.get('SELECT mode, cutover FROM stock_opening WHERE section = ?', shelf.section);
    await checkStock(repo, req, shelf, loc, moveQty, { always: false, counted: !(rule?.mode === 'cutover' && date < rule.cutover) });
  }

  const prevBal = Number(await balance(repo, shelf, loc.id) || 0);
  const signedDelta = kind === 'out' ? -moveQty : moveQty;
  const balanceAfter = Math.round((prevBal + signedDelta) * 1000) / 1000;
  const legStore = await legacyStore(repo, loc);
  const ref = clean(b.ref) || clean(b.reference) || txnType.toUpperCase();
  const note = clean(b.note) || clean(b.reason) || null;
  const txnId = await repo.insert(`
    INSERT INTO general_item_txns (store_item_id, txn_type, qty, balance_after, unit_price, ref, txn_date, source, store_id, physical_store_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'item_txn', ?, ?)
  `, item.id, gitTypeMap[kind], signedDelta, balanceAfter, unitPrice, ref, date, legStore, loc.id);

  await move(repo, shelf, loc, {
    kind, qty: moveQty, price: unitPrice, date, source: 'general_item_txns', id: txnId, ref, note,
  });
  await repo.run(`
    UPDATE store_items
       SET balance = COALESCE((
         SELECT SUM(CASE WHEN sm.kind IN ('in','opening','adjust') THEN COALESCE(sm.qty, 0) ELSE -COALESCE(sm.qty, 0) END)
           FROM stock_moves sm
          WHERE sm.store_item_id = store_items.id AND COALESCE(sm.counts, 1) = 1
       ), ?)
     WHERE id = ?
  `, balanceAfter, item.id);

  await repo.audit(req.user, 'store_item', item.id, `txn_${txnType}`, { txn_id: txnId, qty: moveQty, signed_delta: signedDelta, balance_after: balanceAfter, physical_store_id: loc.id });
  return {
    ...created({ ok: true, id: txnId, txn_id: txnId, item_id: item.id, txn_type: txnType, kind, qty: moveQty, balance_after: balanceAfter }),
    event: 'stock_updated',
    eventData: { store_item_id: item.id, action: txnType },
  };
}));

async function nextCorePartNumber(repo, prefixRaw) {
  const prefix = String(prefixRaw || 'GEN').trim().toUpperCase().replace(/[^A-Z0-9]/g, '') || 'GEN';
  const rows = await repo.all('SELECT part_number FROM core.stock_items WHERE part_number ILIKE ?', `${prefix}-%`);
  let max = 0;
  for (const r of rows) {
    const m = String(r.part_number || '').match(/(\d+)$/);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `${prefix}-${String(max + 1).padStart(4, '0')}`;
}

function normPn(v) {
  return String(v || '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '');
}

router.post('/stock-master/bulk-assign-part-numbers', requireCap('stores.items.edit'), write('bulk_assign_part_numbers', async (repo, req) => {
  const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];
  if (!items.length) fail(400, 'No items supplied for bulk assignment');
  if (items.length > 500) fail(400, 'Cannot bulk-assign more than 500 part numbers per request');

  const existingPns = await repo.all("SELECT id, part_number, part_number_norm FROM core.stock_items WHERE part_number IS NOT NULL AND TRIM(part_number) <> ''");
  const maxByPrefix = new Map();
  const usedNorm = new Map();
  for (const r of existingPns) {
    const idNum = Number(r.id);
    const norm = r.part_number_norm || normPn(r.part_number);
    if (norm) usedNorm.set(norm, idNum);
    const m = String(r.part_number || '').trim().toUpperCase().match(/^([A-Z0-9]+)-(\d+)$/);
    if (m) {
      const n = parseInt(m[2], 10);
      if (n > (maxByPrefix.get(m[1]) || 0)) maxByPrefix.set(m[1], n);
    }
  }

  const nowIso = new Date().toISOString();
  const updated = [];
  for (const raw of items) {
    const id = idOf(raw.stock_item_id || raw.id);
    if (!id) continue;
    const stockRow = await repo.get('SELECT id, name, category_prefix, part_number, part_number_norm FROM core.stock_items WHERE id = ?', id);
    if (!stockRow) fail(404, `Stock item #${id} not found`);

    const pref = (clean(raw.category_prefix) || clean(stockRow.category_prefix) || 'GEN').toUpperCase().replace(/[^A-Z0-9]/g, '') || 'GEN';
    let pn = (!raw.auto && clean(raw.part_number)) ? clean(raw.part_number).toUpperCase() : '';
    if (!pn) {
      let nextN = (maxByPrefix.get(pref) || 0) + 1;
      while (usedNorm.has(normPn(`${pref}-${String(nextN).padStart(4, '0')}`))) nextN++;
      pn = `${pref}-${String(nextN).padStart(4, '0')}`;
      maxByPrefix.set(pref, nextN);
    }
    const pnNorm = normPn(pn);
    if (!pnNorm) fail(400, `Invalid Part Number for "${stockRow.name}"`);

    const ownerId = usedNorm.get(pnNorm);
    if (ownerId && ownerId !== id) {
      fail(409, `Duplicate Part Number "${pn}" — already assigned to stock item #${ownerId}`);
    }
    if (stockRow.part_number_norm && usedNorm.get(stockRow.part_number_norm) === id) {
      usedNorm.delete(stockRow.part_number_norm);
    }
    usedNorm.set(pnNorm, id);
    const m = pn.match(/^([A-Z0-9]+)-(\d+)$/);
    if (m) {
      const n = parseInt(m[2], 10);
      if (n > (maxByPrefix.get(m[1]) || 0)) maxByPrefix.set(m[1], n);
    }

    const oem = raw.oem_part_numbers !== undefined ? (clean(raw.oem_part_numbers) || null) : undefined;
    await repo.run(
      `UPDATE core.stock_items
          SET part_number = ?,
              part_number_norm = ?,
              category_prefix = ?,
              oem_part_numbers = CASE WHEN ? THEN ? ELSE oem_part_numbers END,
              updated_at = ?
        WHERE id = ?`,
      pn, pnNorm, pref, oem !== undefined, oem !== undefined ? oem : null, nowIso, id
    );
    await repo.run(
      `UPDATE mrn_lines
          SET part_number = ?,
              mapping_status = CASE WHEN COALESCE(mapping_status, 'PENDING_MAPPING') = 'NON_STOCK' THEN mapping_status ELSE 'MAPPED' END
        WHERE stock_item_id = ?`,
      pn, id
    );
    await repo.run(
      `UPDATE grn
          SET part_number = ?,
              mapping_status = CASE WHEN COALESCE(mapping_status, 'PENDING_MAPPING') = 'NON_STOCK' THEN mapping_status ELSE 'MAPPED' END
        WHERE stock_item_id = ?`,
      pn, id
    );
    updated.push({ id, stock_item_id: id, part_number: pn, category_prefix: pref });
  }

  await repo.audit(req.user, 'stock_item', 0, 'bulk_assign_part_numbers', { count: updated.length });
  return {
    ...ok({ ok: true, count: updated.length, updated }),
    event: 'stock_updated',
    eventData: { action: 'bulk_assign_part_numbers', count: updated.length },
  };
}));

router.post('/stock-master/opening-baseline', requireCap('stores.items.edit', 'stores.stock.count', 'stores.count.approve'), write('opening_baseline', async (repo, req, access) => {
  const b = req.body || {};
  const items = Array.isArray(b.items) ? b.items : [];
  if (!items.length) fail(400, 'No items supplied for opening baseline');
  const loc = await storeFor(repo, req, access, idOf(b.store_id || b.physical_store_id), 'count');
  const baseDate = /^\d{4}-\d{2}-\d{2}$/.test(String(b.baseline_date || '')) ? String(b.baseline_date) : day();
  const notes = clean(b.notes || b.note) || 'Opening Stock Baseline';
  const coreTx = repo.coreDb();
  let count = 0;

  for (const it of items) {
    const id = idOf(it.stock_item_id || it.id);
    const rawQty = it.counted_qty ?? it.qty ?? it.on_hand_qty ?? it.opening_qty;
    const qty = rawQty === '' || rawQty == null ? NaN : Number(rawQty);
    if (!id || !Number.isFinite(qty) || qty < 0) continue;
    const stockRow = await repo.get('SELECT id, name, part_number, section, unit_price, on_hand_qty FROM core.stock_items WHERE id = ?', id);
    if (!stockRow) continue;
    const rawPrice = it.unit_cost !== undefined && it.unit_cost !== '' && it.unit_cost !== null
      ? it.unit_cost
      : (it.unit_price !== undefined && it.unit_price !== '' && it.unit_price !== null ? it.unit_price : null);
    const uPrice = rawPrice != null ? price(rawPrice) : stockRow.unit_price;

    const baselineRes = await StockLedgerService.setBaselineBalance(coreTx, {
      storeLocationId: loc.id,
      workshopId: loc.workshop_id || null,
      stockItemId: id,
      countedQty: qty,
      unitCost: uPrice != null ? Number(uPrice) : undefined,
      baselineDate: baseDate,
      notes,
      actor: req.user,
    });
    const stxId = baselineRes.transaction ? baselineRes.transaction.id : (baselineRes.balance?.last_txn_id || id);
    const txnNo = baselineRes.transaction ? baselineRes.transaction.txn_no : `OB-${baseDate.replace(/-/g, '')}-${id}`;

    // Legacy stock_moves mirror retained until Phase 2 cutover
    const shelf = identity({ id: null, name: stockRow.name, part_number: stockRow.part_number, category: stockRow.section });
    const priorMoveRow = await repo.get(`
      SELECT COUNT(*)::int AS cnt,
             COALESCE(SUM(CASE WHEN counts = 1 THEN CASE WHEN kind IN ('in','opening','adjust') THEN qty ELSE -qty END ELSE 0 END), 0)::double precision AS bal
        FROM stock_moves
       WHERE section = ? AND item_key = ? AND physical_store_id = ?
    `, shelf.section, shelf.key, loc.id);
    const hasPrior = Number(priorMoveRow?.cnt || 0) > 0;
    const curMoveBal = Number(priorMoveRow?.bal || 0);
    const moveDelta = Math.round((qty - curMoveBal) * 1000) / 1000;
    if (!hasPrior && qty > 0) {
      await move(repo, shelf, loc, {
        kind: 'opening', qty, source: 'stock_transactions', id: stxId, date: baseDate, price: uPrice, ref: txnNo, note: notes,
      });
    } else if (hasPrior && Math.abs(moveDelta) > 0.0005) {
      await move(repo, shelf, loc, {
        kind: 'adjust', qty: moveDelta, source: 'stock_transactions', id: stxId, date: baseDate, price: uPrice, ref: txnNo, note: notes,
      });
    }
    count++;
  }

  await repo.audit(req.user, 'stock_item', 0, 'opening_baseline', { store_id: loc.id, count, baseline_date: baseDate });
  return {
    ...created({ ok: true, store_id: loc.id, count, baseline_date: baseDate }),
    event: 'stock_updated',
    eventData: { action: 'opening_baseline', store_id: loc.id, count },
  };
}));

router.post('/stock-master/quick-create', requireCap('stores.items.edit', 'stores.items.create', 'stores.issue', 'stores.stock_issue'), write('item_quick_create', async (repo, req, access) => {
  const b = req.body || {};
  require_(b, 'name');
  const loc = await storeFor(repo, req, access, idOf(b.store_id || b.physical_store_id), 'request');
  const name = clean(b.name);
  const rawSection = clean(b.section) || 'general';
  const secPrefixMap = { oil: 'OIL', lubricants: 'OIL', filters: 'FLT', filter: 'FLT', batteries: 'BAT', battery: 'BAT', tyres: 'TYR', tyre: 'TYR', general: 'GEN', parts: 'PRT', part: 'PRT', tools: 'TOL', tool: 'TOL' };
  const prefix = clean(b.category_prefix || b.prefix) || secPrefixMap[rawSection.toLowerCase()] || 'GEN';
  const openingQty = Math.max(0, Number(b.opening_qty ?? b.on_hand_qty ?? b.balance ?? 0) || 0);
  const unitPrice = price(b.unit_price ?? b.unit_cost) || '0.00';
  const coreTx = repo.coreDb();

  const createdItem = await ItemMasterService.createItem(coreTx, {
    name,
    section: rawSection,
    item_type: b.item_type || undefined,
    category_prefix: prefix,
    part_number: clean(b.part_number) || undefined,
    oem_part_numbers: clean(b.oem_part_numbers) || undefined,
    unit: clean(b.unit) || 'nos',
    min_stock: Math.max(0, Number(b.min_stock || 0) || 0),
    reorder_point: Math.max(0, Number(b.reorder_point ?? b.min_stock ?? 0) || 0),
    rack: clean(b.rack) || undefined,
    default_wac_unit_cost: Number(unitPrice),
    source_table: 'quick_create',
    store_location_id: loc.id,
  }, req.user);

  const id = Number(createdItem.id);
  let onHandQty = 0;
  if (openingQty > 0) {
    const mov = await StockLedgerService.postMovement(coreTx, {
      storeLocationId: loc.id,
      workshopId: loc.workshop_id || null,
      stockItemId: id,
      txnType: 'OPENING_BALANCE',
      qtyDelta: openingQty,
      unitCost: Number(unitPrice),
      baselineDate: day(),
      refType: 'quick_create',
      refId: id,
      refNo: createdItem.part_number,
      sourceTable: 'stock_items',
      sourceId: id,
      notes: 'Quick-create opening stock',
      actor: req.user,
    });
    onHandQty = Number(mov.balance?.on_hand_qty ?? openingQty);

    // Legacy stock_moves mirror retained until Phase 2 cutover
    await move(repo, identity({ id: null, name, part_number: createdItem.part_number, category: createdItem.section }), loc, {
      kind: 'opening', qty: openingQty, source: 'stock_items', id, date: day(), price: unitPrice,
    });
  }

  const latestItem = await repo.get('SELECT * FROM core.stock_items WHERE id = ?', id);
  await repo.audit(req.user, 'stock_item', id, 'quick_create', { name, part_number: createdItem.part_number, section: createdItem.section });
  return {
    ...created({
      ...latestItem,
      stock_item_id: Number(latestItem.id),
      on_hand_qty: onHandQty,
      balance: onHandQty,
    }),
    event: 'stock_updated',
    eventData: { stock_item_id: id, action: 'quick_create' },
  };
}));

router.get('/stock-master/next-part-number', read(async (repo, req) => {
  const prefix = clean(req.query.prefix) || 'GEN';
  const nextPn = await nextCorePartNumber(repo, prefix);
  return { prefix, next_part_number: nextPn, part_number: nextPn };
}));

router.get('/stock-master/check-part-number', read(async (repo, req) => {
  const pn = clean(req.query.part_number || req.query.q);
  if (!pn) return { valid: true, exists: false, available: true, display: '', error: null, item: null };
  const norm = normPn(pn);
  if (!norm) {
    return { valid: false, exists: false, available: false, display: '', error: 'Part Number must contain letters or numbers', item: null };
  }
  const display = pn.toUpperCase();
  const excl = idOf(req.query.exclude_id);
  const row = excl
    ? await repo.get('SELECT id, name, part_number FROM core.stock_items WHERE (part_number_norm = ? OR LOWER(TRIM(COALESCE(part_number, \'\'))) = LOWER(TRIM(?))) AND id <> ? LIMIT 1', norm, pn, excl)
    : await repo.get('SELECT id, name, part_number FROM core.stock_items WHERE part_number_norm = ? OR LOWER(TRIM(COALESCE(part_number, \'\'))) = LOWER(TRIM(?)) LIMIT 1', norm, pn);
  return {
    valid: true,
    exists: Boolean(row),
    available: !row,
    display,
    error: row ? `Part Number "${display}" is already assigned to "${row.name}"` : null,
    item: row || null,
  };
}));

router.get('/stock-master/:id/bin-card', read(async (repo, req, access) => {
  const id = idOf(req.params.id);
  if (!id) fail(404, 'Stock item not found');
  const stockRow = await repo.get(`
    SELECT si.*, ic.name AS category_name
      FROM core.stock_items si
      LEFT JOIN core.item_categories ic ON ic.id = si.category_id
     WHERE si.id = ?
  `, id);
  if (!stockRow) fail(404, 'Stock item not found');

  const reqStoreId = req.query.store_id && req.query.store_id !== 'all' ? idOf(req.query.store_id) : null;
  if (reqStoreId) access.assert(reqStoreId, 'view');

  const storeFilterLoc = storeFilter(access, null, 'sl.id');
  const storeBalances = await repo.all(`
    SELECT sl.id AS store_id, sl.code AS store_code, sl.name AS store_name,
           COALESCE(sb.on_hand_qty, 0)::double precision AS on_hand_qty,
           COALESCE(sb.reserved_qty, 0)::double precision AS reserved_qty,
           sb.baseline_date
      FROM core.store_locations sl
      LEFT JOIN core.stock_item_balances sb ON sb.store_id = sl.id AND sb.stock_item_id = ?
     WHERE COALESCE(sl.active, TRUE) = TRUE AND ${storeFilterLoc.sql}
     ORDER BY sl.is_default DESC, sl.id ASC
  `, id, ...storeFilterLoc.args);

  const selectedBal = reqStoreId ? storeBalances.find((s) => Number(s.store_id) === reqStoreId) : null;
  const onHand = selectedBal ? Number(selectedBal.on_hand_qty || 0) : Number(stockRow.on_hand_qty || 0);
  const reserved = selectedBal ? Number(selectedBal.reserved_qty || 0) : Number(stockRow.reserved_qty || 0);
  const item = {
    ...stockRow,
    id: Number(stockRow.id),
    stock_item_id: Number(stockRow.id),
    on_hand_qty: onHand,
    reserved_qty: reserved,
    available_qty: Math.max(0, Math.round((onHand - reserved) * 1000) / 1000),
    unit_price: stockRow.unit_price != null ? Number(stockRow.unit_price) : null,
    min_stock: Number(stockRow.min_stock || 0),
    baseline_at: selectedBal?.baseline_date || stockRow.baseline_at || null,
  };

  const activeReservations = await repo.all(`
    SELECT ml.id AS mrn_line_id, ml.mrn_id, m.mrn_no, CAST(m.req_date AS TEXT) AS req_date,
           a.code AS asset_code, j.job_no,
           COALESCE(ml.qty, 0)::double precision AS qty,
           COALESCE(NULLIF(ml.qty_approved, 0), ml.qty, 0)::double precision AS qty_approved,
           COALESCE(ml.qty_issued, 0)::double precision AS qty_issued,
           GREATEST(0, COALESCE(NULLIF(ml.qty_approved, 0), ml.qty, 0) - COALESCE(ml.qty_issued, 0))::double precision AS reserved_qty
      FROM mrn_lines ml
      JOIN mrn m ON m.id = ml.mrn_id
      LEFT JOIN core.assets a ON a.id = m.asset_id
      LEFT JOIN job_cards j ON j.id = m.job_id
     WHERE ml.stock_item_id = ?
       AND COALESCE(ml.is_cancelled, FALSE) IS NOT TRUE
       AND m.approval_status = 'approved'
       AND COALESCE(m.status, '') NOT IN ('closed', 'cancelled', 'void')
       AND GREATEST(0, COALESCE(NULLIF(ml.qty_approved, 0), ml.qty, 0) - COALESCE(ml.qty_issued, 0)) > 0.001
     ORDER BY m.req_date DESC, ml.id DESC
     LIMIT 50
  `, id);

  const stxFilter = storeFilter(access, reqStoreId, 'stx.store_id');
  const stxRows = await repo.all(`
    SELECT stx.*, sl.name AS store_name, a.code AS asset_code, j.job_no
      FROM core.stock_transactions stx
      LEFT JOIN core.store_locations sl ON sl.id = stx.store_id
      LEFT JOIN core.assets a ON a.id = stx.asset_id
      LEFT JOIN job_cards j ON j.id = stx.job_id
     WHERE stx.stock_item_id = ? AND ${stxFilter.sql}
     ORDER BY stx.created_at DESC, stx.id DESC
     LIMIT ?
  `, id, ...stxFilter.args, limitOf(req, 100));

  const shelf = identity({ id: null, name: stockRow.name, part_number: stockRow.part_number, category: stockRow.section });
  const moveFilter = storeFilter(access, reqStoreId, 'sm.physical_store_id');
  const linkedStoreItemId = stockRow.source_table === 'store_items' ? idOf(stockRow.source_id) : null;
  const moves = linkedStoreItemId
    ? await repo.all(`
        SELECT sm.*, sl.name AS store_name, a.code AS asset_code, j.job_no
          FROM stock_moves sm
          LEFT JOIN core.store_locations sl ON sl.id = sm.physical_store_id
          LEFT JOIN core.assets a ON a.id = sm.asset_id
          LEFT JOIN job_cards j ON j.id = sm.job_id
         WHERE (sm.store_item_id = ? OR (sm.section = ? AND sm.item_key = ?))
           AND ${moveFilter.sql}
         ORDER BY sm.txn_date DESC, sm.id DESC
         LIMIT ?
      `, linkedStoreItemId, shelf.section, shelf.key, ...moveFilter.args, limitOf(req, 100))
    : await repo.all(`
        SELECT sm.*, sl.name AS store_name, a.code AS asset_code, j.job_no
          FROM stock_moves sm
          LEFT JOIN core.store_locations sl ON sl.id = sm.physical_store_id
          LEFT JOIN core.assets a ON a.id = sm.asset_id
          LEFT JOIN job_cards j ON j.id = sm.job_id
         WHERE sm.section = ? AND sm.item_key = ?
           AND ${moveFilter.sql}
         ORDER BY sm.txn_date DESC, sm.id DESC
         LIMIT ?
      `, shelf.section, shelf.key, ...moveFilter.args, limitOf(req, 100));

  const kindToTxnType = { opening: 'OPENING_BALANCE', in: 'GRN_IN', out: 'ISSUE_OUT', adjust: 'ADJUSTMENT' };
  const transactions = stxRows.length
    ? stxRows.map((t) => ({
        ...t,
        qty_delta: Number(t.qty_delta || 0),
        balance_before: Number(t.balance_before || 0),
        balance_after: Number(t.balance_after || 0),
        unit_cost: t.unit_cost != null ? Number(t.unit_cost) : null,
      }))
    : moves.map((m) => {
        const delta = m.kind === 'out' ? -Number(m.qty || 0) : Number(m.qty || 0);
        return {
          id: m.id,
          txn_no: `MV-${m.id}`,
          txn_type: kindToTxnType[m.kind] || 'ADJUSTMENT',
          qty_delta: delta,
          balance_before: 0,
          balance_after: delta,
          unit_cost: m.unit_price != null ? Number(m.unit_price) : null,
          ref_no: m.ref || `${m.source_table}#${m.source_id}`,
          job_no: m.job_no || null,
          asset_code: m.asset_code || null,
          recipient_name: null,
          created_by_name: null,
          store_name: m.store_name || '',
          notes: m.note || '',
          created_at: m.txn_date ? `${formatDateOnly(m.txn_date)}T00:00:00Z` : (m.created_at || ''),
        };
      });

  return {
    item,
    store_balances: storeBalances,
    active_reservations: activeReservations,
    transactions,
    moves,
    total_transactions: transactions.length,
  };
}));

// ===========================================================================
// PHASE 3 — TRANSFERS (MTN EDIT/LINES/SIGN), REBALANCE & MRN LINE ACTIONS
// ===========================================================================

async function refreshMtnHeader(repo, mtnId) {
  const saved = await mtnLines(repo, mtnId);
  if (!saved.length) {
    await repo.run('UPDATE mtn SET description = NULL, qty = 0, store_item_id = NULL, category = NULL, category_id = NULL WHERE id = ?', mtnId);
    return saved;
  }
  const first = saved[0];
  const categories = new Set(saved.map((l) => l.category).filter(Boolean));
  await repo.run(
    'UPDATE mtn SET description = ?, qty = ?, store_item_id = ?, category = ?, category_id = ? WHERE id = ?',
    saved.length === 1 ? first.description : `${first.description} + ${saved.length - 1} more`,
    saved.reduce((t, l) => t + Number(l.qty || 0), 0),
    saved.length === 1 ? first.store_item_id : null,
    categories.size > 1 ? 'Mixed' : ([...categories][0] || null),
    saved.length === 1 ? first.category_id : null,
    mtnId
  );
  return saved;
}

router.patch('/mtn/:id', requireCap('stores.mtn.edit'), write('mtn_edit', async (repo, req, access) => {
  const mtn = await document(repo, 'mtn', req.params.id, access);
  if (['dispatched', 'in_transit', 'received', 'accepted'].includes(mtn.status)) {
    fail(409, 'Cannot edit a transfer after dispatch');
  }
  const b = req.body || {};
  const from = (b.from_store_location_id !== undefined || b.from_store_id !== undefined) ? await endpoint(repo, b, 'from') : null;
  const to = (b.to_store_location_id !== undefined || b.to_store_id !== undefined) ? await endpoint(repo, b, 'to') : null;
  const sets = [];
  const params = [];
  if (b.txn_date !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(String(b.txn_date))) { sets.push('txn_date = ?'); params.push(b.txn_date); }
  if (b.from_location !== undefined) { sets.push('from_location = ?'); params.push(clean(b.from_location)); }
  if (b.to_location !== undefined) { sets.push('to_location = ?'); params.push(clean(b.to_location)); }
  if (b.from_place !== undefined) { sets.push('from_place = ?'); params.push(clean(b.from_place)); }
  if (b.to_place !== undefined) { sets.push('to_place = ?'); params.push(clean(b.to_place)); }
  if (b.transferred_by !== undefined) { sets.push('transferred_by = ?'); params.push(clean(b.transferred_by)); }
  if (b.received_by !== undefined) { sets.push('received_by = ?'); params.push(clean(b.received_by)); }
  if (b.reason !== undefined) { sets.push('reason = ?'); params.push(clean(b.reason)); }
  if (from) { sets.push('from_store_location_id = ?', 'from_store_id = ?'); params.push(from.id, await legacyStore(repo, from)); }
  if (to) { sets.push('to_store_location_id = ?', 'to_store_id = ?'); params.push(to.id, await legacyStore(repo, to)); }
  if (sets.length) {
    params.push(mtn.id);
    await repo.run(`UPDATE mtn SET ${sets.join(', ')} WHERE id = ?`, ...params);
  }
  await repo.audit(req.user, 'mtn', mtn.id, 'update', b);
  return ok({ ...await document(repo, 'mtn', mtn.id, access), lines: await mtnLines(repo, mtn.id) });
}));

router.post('/mtn/:id/lines', requireCap('stores.mtn.edit'), write('mtn_line_add', async (repo, req, access) => {
  const mtn = await document(repo, 'mtn', req.params.id, access);
  if (['dispatched', 'in_transit', 'received', 'accepted'].includes(mtn.status)) {
    fail(409, 'Cannot add lines after dispatch');
  }
  const b = req.body || {};
  const item = await itemById(repo, b.store_item_id || b.stock_item_id);
  const desc = clean(b.description) || item?.name;
  if (!desc) fail(400, 'A transfer line needs a description');
  const cat = await category(repo, b, item);
  const existing = await mtnLines(repo, mtn.id);
  const lineNo = existing.length + 1;
  await repo.run(`
    INSERT INTO mtn_lines (mtn_id, line_no, store_item_id, description, qty, unit, category, category_id,
                           from_store_location_id, to_store_location_id, from_store_id, to_store_id,
                           from_location, to_location, reason, remarks)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, mtn.id, lineNo, item?.id || null, desc, positiveQty(b.qty ?? 1), clean(b.unit) || item?.unit || 'nos',
    cat.category, cat.category_id, mtn.from_store_location_id || null, mtn.to_store_location_id || null,
    mtn.from_store_id || null, mtn.to_store_id || null, mtn.from_location || null, mtn.to_location || null,
    clean(b.reason) || mtn.reason || null, clean(b.remarks) || null);
  const saved = await refreshMtnHeader(repo, mtn.id);
  await repo.audit(req.user, 'mtn', mtn.id, 'add_line', { description: desc, qty: b.qty });
  return created({ ...await document(repo, 'mtn', mtn.id, access), lines: saved });
}));

router.patch('/mtn/line/:id', requireCap('stores.mtn.edit'), write('mtn_line_edit', async (repo, req, access) => {
  const lineId = idOf(req.params.id);
  const line = await repo.get('SELECT * FROM mtn_lines WHERE id = ?', lineId);
  if (!line) fail(404, 'Transfer line not found');
  const mtn = await document(repo, 'mtn', line.mtn_id, access);
  if (['dispatched', 'in_transit', 'received', 'accepted'].includes(mtn.status)) {
    fail(409, 'Cannot edit lines after dispatch');
  }
  const b = req.body || {};
  const sets = [];
  const params = [];
  if (b.description !== undefined) { sets.push('description = ?'); params.push(clean(b.description)); }
  if (b.qty !== undefined) { sets.push('qty = ?'); params.push(positiveQty(b.qty)); }
  if (b.unit !== undefined) { sets.push('unit = ?'); params.push(clean(b.unit) || 'nos'); }
  if (b.reason !== undefined) { sets.push('reason = ?'); params.push(clean(b.reason)); }
  if (b.remarks !== undefined) { sets.push('remarks = ?'); params.push(clean(b.remarks)); }
  if (sets.length) {
    params.push(line.id);
    await repo.run(`UPDATE mtn_lines SET ${sets.join(', ')} WHERE id = ?`, ...params);
  }
  const saved = await refreshMtnHeader(repo, mtn.id);
  return ok({ ...await document(repo, 'mtn', mtn.id, access), lines: saved });
}));

router.delete('/mtn/line/:id', requireCap('stores.mtn.edit'), write('mtn_line_delete', async (repo, req, access) => {
  const lineId = idOf(req.params.id);
  const line = await repo.get('SELECT * FROM mtn_lines WHERE id = ?', lineId);
  if (!line) fail(404, 'Transfer line not found');
  const mtn = await document(repo, 'mtn', line.mtn_id, access);
  if (['dispatched', 'in_transit', 'received', 'accepted'].includes(mtn.status)) {
    fail(409, 'Cannot delete lines after dispatch');
  }
  await repo.run('DELETE FROM mtn_lines WHERE id = ?', line.id);
  const saved = await refreshMtnHeader(repo, mtn.id);
  return ok({ ok: true, lines: saved });
}));

router.post('/mtn/:id/sign', requireCap('stores.mtn.edit', 'stores.mtn.approve'), write('mtn_sign', async (repo, req, access) => {
  const mtn = await document(repo, 'mtn', req.params.id, access);
  const b = req.body || {};
  if (b.approved_by !== undefined || b.approved_sig !== undefined || b.accepted_by !== undefined || b.accepted_sig !== undefined) {
    fail(403, 'Approval and acceptance signatures cannot be overwritten via /sign — use the MTN approve/accept workflow.');
  }
  const sets = [];
  const params = [];
  if (b.prepared_by !== undefined) { sets.push('prepared_by = ?'); params.push(clean(b.prepared_by)); }
  if (b.prepared_sig !== undefined) { sets.push('prepared_sig = ?', 'prepared_at = ?'); params.push(clean(b.prepared_sig), new Date().toISOString()); }
  if (b.received_by !== undefined) { sets.push('received_by = ?'); params.push(clean(b.received_by)); }
  if (b.received_sig !== undefined) { sets.push('received_sig = ?', 'received_at = NOW()'); params.push(clean(b.received_sig)); }
  if (sets.length) {
    params.push(mtn.id);
    await repo.run(`UPDATE mtn SET ${sets.join(', ')} WHERE id = ?`, ...params);
  }
  return ok(await document(repo, 'mtn', mtn.id, access));
}));

router.post('/rebalance/apply-rop', requireCap('stores.items.edit'), write('rebalance_apply_rop', async (repo, req) => {
  const rows = Array.isArray(req.body?.items) ? req.body.items : (req.body?.store_item_id ? [req.body] : []);
  let updated = 0;
  for (const r of rows) {
    const id = idOf(r.store_item_id || r.id);
    const rop = Number(r.min_stock ?? r.rop);
    if (!id || !Number.isFinite(rop) || rop < 0) continue;
    await repo.run('UPDATE store_items SET min_stock = ? WHERE id = ?', rop, id);
    updated++;
  }
  return ok({ ok: true, updated });
}));

router.post('/rebalance/create-mtn', requireCap('stores.mtn.edit'), write('rebalance_create_mtn', async (repo, req, access) => {
  const b = req.body || {};
  const lines = Array.isArray(b.lines) ? b.lines : (Array.isArray(b.items) ? b.items : []);
  if (!lines.length) fail(400, 'Select at least one rebalance item');
  const from = await endpoint(repo, b, 'from');
  const to = await endpoint(repo, b, 'to');
  if (from && to && from.id === to.id) fail(400, 'Origin and destination store locations cannot be the same');
  const ws = await workshopId(repo, req.user);
  const no = await nextNo(repo, 'mtn', 'mtn_no', 'MTN-');
  const id = await repo.insert(`
    INSERT INTO mtn (mtn_no, txn_date, from_location, to_location, reason, workshop_id, raised_by_user,
                     from_store_location_id, to_store_location_id, from_store_id, to_store_id, auto_generated)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, TRUE)
  `, no, day(), from?.name || clean(b.from_location) || null, to?.name || clean(b.to_location) || null,
    clean(b.reason) || 'Stock rebalance transfer', ws, req.user.id,
    from?.id || null, to?.id || null, from && await legacyStore(repo, from), to && await legacyStore(repo, to));
  for (const [idx, ln] of lines.entries()) {
    const item = await itemById(repo, ln.store_item_id || ln.id);
    const desc = clean(ln.description || ln.name) || item?.name;
    if (!desc) continue;
    const cat = await category(repo, ln, item);
    await repo.run(`
      INSERT INTO mtn_lines (mtn_id, line_no, store_item_id, description, qty, unit, category, category_id,
                             from_store_location_id, to_store_location_id, from_store_id, to_store_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, id, idx + 1, item?.id || null, desc, positiveQty(ln.qty || ln.transfer_qty || 1), clean(ln.unit) || item?.unit || 'nos',
      cat.category, cat.category_id, from?.id || null, to?.id || null,
      from && await legacyStore(repo, from), to && await legacyStore(repo, to));
  }
  const saved = await refreshMtnHeader(repo, id);
  await repo.audit(req.user, 'mtn', id, 'rebalance_create', { mtn_no: no, lines: saved.length });
  return created({ ...await document(repo, 'mtn', id, access), lines: saved });
}));

router.post('/mrn/line/:id/map-stock', requireCap('stores.mrn.edit', 'stores.issue', 'stores.stock_issue'), write('mrn_line_map_stock', async (repo, req) => {
  const lineId = idOf(req.params.id);
  const line = await repo.get('SELECT * FROM mrn_lines WHERE id = ?', lineId);
  if (!line) fail(404, 'MRN line not found');
  const b = req.body || {};
  const stockId = idOf(b.stock_item_id || b.store_item_id);
  const status = clean(b.mapping_status) || (stockId ? 'MAPPED' : 'NON_STOCK');

  let stockItem = null;
  if (status === 'MAPPED') {
    if (!stockId) fail(400, 'Select a Stock Master item to map');
    stockItem = await repo.get('SELECT * FROM core.stock_items WHERE id = ?', stockId);
    if (!stockItem) fail(404, 'Stock Master item not found');
  }
  const partNo = status === 'NON_STOCK' ? null : (stockItem?.part_number || clean(b.part_number) || null);
  const nonStockReason = status === 'NON_STOCK' ? (clean(b.non_stock_reason) || 'Direct / Non-Stock') : null;
  const nowIso = new Date().toISOString();

  await repo.run(`
    UPDATE mrn_lines
       SET stock_item_id = ?,
           part_number = ?,
           mapping_status = ?,
           non_stock_reason = ?,
           mapped_by = ?,
           mapped_at = ?
     WHERE id = ?
  `, stockItem ? Number(stockItem.id) : null, partNo, status, nonStockReason, req.user.id, nowIso, line.id);

  // Propagate mapping to all linked GRNs for this MRN line so Direct Issue and MRN detail stay in sync
  await repo.run(`
    UPDATE grn
       SET stock_item_id = ?,
           part_number = ?,
           mapping_status = ?
     WHERE mrn_line_id = ?
  `, stockItem ? Number(stockItem.id) : null, partNo, status, line.id);

  const updatedLine = await repo.get('SELECT * FROM mrn_lines WHERE id = ?', line.id);
  const normalizedStock = stockItem ? {
    ...stockItem,
    id: Number(stockItem.id),
    stock_item_id: Number(stockItem.id),
    on_hand_qty: Number(stockItem.on_hand_qty || 0),
  } : null;

  return {
    ...ok({
      ok: true,
      mode: status,
      line: updatedLine,
      stock_item: normalizedStock,
      non_stock_reason: nonStockReason,
    }),
    event: 'stock_updated',
    eventData: { mrn_line_id: line.id, action: 'map_stock' },
  };
}));

router.patch('/mrn/line/:id/route', requireCap('stores.mrn.edit', 'stores.mrn.approve'), write('mrn_line_route', async (repo, req) => {
  const lineId = idOf(req.params.id);
  const line = await repo.get('SELECT * FROM mrn_lines WHERE id = ?', lineId);
  if (!line) fail(404, 'MRN line not found');
  const b = req.body || {};
  const routeVal = clean(b.supply_route) || 'main_store';
  const actor = req.user?.fullName || req.user?.username || 'User';
  await repo.run(`
    UPDATE mrn_lines
       SET supply_route = ?,
           source_store_location_id = ?,
           purchase_source = COALESCE(?, purchase_source),
           route_assigned_by = ?,
           route_assigned_at = ?,
           route_assigned_reason = ?
     WHERE id = ?
  `, routeVal, idOf(b.source_store_location_id) || null, clean(b.purchase_source) || null,
    actor, new Date().toISOString(), clean(b.reason || b.route_assigned_reason) || null, line.id);
  return ok(await repo.get('SELECT * FROM mrn_lines WHERE id = ?', line.id));
}));

const cancelMrnLineHandler = write('mrn_line_cancel', async (repo, req, access) => {
  const lineId = idOf(req.params.id);
  const line = await repo.get('SELECT * FROM mrn_lines WHERE id = ?', lineId);
  if (!line) fail(404, 'MRN line not found');
  await document(repo, 'mrn', line.mrn_id, access);
  const reason = clean(req.body?.reason || req.body?.cancellation_reason) || 'Cancelled';
  const actor = req.user?.fullName || req.user?.username || 'User';
  await repo.run(`
    UPDATE mrn_lines
       SET is_cancelled = TRUE, cancellation_reason = ?, cancelled_by = ?, cancelled_at = NOW()
     WHERE id = ?
  `, reason, actor, line.id);
  const updated = await repo.get('SELECT * FROM mrn_lines WHERE id = ?', line.id);
  await repo.audit(req.user, 'mrn_line', line.id, 'cancel', { is_cancelled: true, reason }, reason);
  return { ...ok({ ...updated, ok: true, line: updated }), event: 'request_updated', eventData: { mrn_id: line.mrn_id, action: 'line_cancel' } };
});
router.post('/mrn/line/:id/cancel', requireCap('stores.mrn.edit', 'stores.mrn.approve'), cancelMrnLineHandler);
router.post('/mrn-lines/:id/cancel', requireCap('stores.mrn.edit', 'stores.mrn.approve'), cancelMrnLineHandler);

router.post('/mrn/:id/site-authority-review', requireCap('stores.mrn.site_authority'), write('mrn_site_review', async (repo, req, access) => {
  const mrn = await document(repo, 'mrn', req.params.id, access);
  if (mrn.approval_status === 'approved' || mrn.approval_status === 'rejected') {
    fail(409, `MRN approval workflow is already finalized (${mrn.approval_status})`);
  }
  const decisionRaw = String(req.body?.decision || '').trim().toLowerCase();
  const decision = decisionRaw || 'approved';
  if (!['approved', 'rejected'].includes(decision)) {
    fail(400, "Decision must be 'approved' or 'rejected'");
  }
  const actor = await signer(repo, req.user, 'stores.mrn.site_authority', req.body?.stand_in_for);
  noSelf(req.user, mrn.raised_by_user, actor, 'review');
  const reason = clean(req.body?.reason || req.body?.note);
  const signature = clean(req.body?.signature) || actor.signature;
  await repo.run(
    `UPDATE mrn
        SET site_authority_status = ?,
            site_authority_user_id = ?,
            site_authority_at = ?,
            site_authority_notes = ?
      WHERE id = ?`,
    decision, req.user.id, new Date().toISOString(), reason, mrn.id
  );
  await repo.run(
    `INSERT INTO mrn_approvals (mrn_id, stage, role, approver_id, signed_name, signature, decision, reason)
     VALUES (?, 'site_authority', ?, ?, ?, ?, ?, ?)`,
    mrn.id, actor.actingFor ? 'stand_in' : 'site_authority', req.user.id, actor.name, signature, decision, reason
  );
  await repo.audit(req.user, 'mrn', mrn.id, 'site_authority_review', {
    site_authority_status: decision,
    stand_in_for: actor.actingFor?.id || null,
  }, reason);
  return {
    ...ok(await document(repo, 'mrn', mrn.id, access)),
    event: 'request_updated',
    eventData: { mrn_id: mrn.id, action: 'site_authority_review', site_authority_status: decision },
  };
}));

require('./storesPostgresExtras').registerStoresPostgresExtras(router, {
  read, write, ok, created, limitOf, document, fail, clean, day, idOf, workshopId, nextNo, signer, noSelf,
});

module.exports = router;
