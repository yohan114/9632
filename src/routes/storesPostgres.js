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
  for (const row of rows) {
    if (loc) row.balance = await balance(repo, identity(row), loc);
    else row.balance = 0;
    row.total_value = Math.round(row.balance * row.unit_cost * 100) / 100;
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
const FLOW_ISSUED_SQL = `ROUND(CAST(
    COALESCE((SELECT SUM(i.qty) FROM issues i JOIN grn g ON g.id = i.grn_id WHERE g.mrn_line_id = ml.id), 0)
  - COALESCE((SELECT SUM(r.qty) FROM issue_returns r JOIN issues i ON i.id = r.issue_id JOIN grn g ON g.id = i.grn_id
               WHERE g.mrn_line_id = ml.id), 0)
  + COALESCE((SELECT SUM(t.qty) FROM tyre_battery_issues t WHERE t.mrn_line_id = ml.id), 0) AS numeric), 2)`;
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
         (SELECT COUNT(*)::int FROM grn g WHERE g.mrn_line_id = ml.id AND g.unit_price IS NULL) AS unpriced,
         (SELECT MIN(g.id) FROM grn g WHERE g.mrn_line_id = ml.id AND g.unit_price IS NULL) AS unpriced_grn_id,
         (SELECT MIN(g.id) FROM grn g WHERE g.mrn_line_id = ml.id
            AND g.qty > COALESCE((SELECT SUM(i.qty) FROM issues i WHERE i.grn_id = g.id), 0)
                      - COALESCE((SELECT SUM(r.qty) FROM issue_returns r JOIN issues i ON i.id = r.issue_id WHERE i.grn_id = g.id), 0)) AS shelf_grn_id,
         ${FLOW_ISSUED_SQL} AS issued,
         (SELECT ROUND(CAST(COALESCE(SUM(g.qty * g.unit_price), 0) AS numeric), 2) FROM grn g WHERE g.mrn_line_id = ml.id AND g.unit_price IS NOT NULL) AS value,
         m.approved_at,
         (SELECT MIN(COALESCE(g.delivery_date, g.grn_date)) FROM grn g WHERE g.mrn_line_id = ml.id AND COALESCE(g.qty, 0) > 0) AS first_received,
         (SELECT MAX(COALESCE(g.delivery_date, g.grn_date)) FROM grn g WHERE g.mrn_line_id = ml.id AND COALESCE(g.qty, 0) > 0) AS last_received
    FROM mrn_lines ml
    JOIN mrn m ON m.id = ml.mrn_id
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
      r.price_grn = await repo.get(
        'SELECT id, grn_no, qty, unit_price, supplier, invoice_no, invoice_date, purchase_source, description FROM grn WHERE id = ?',
        r.unpriced_grn_id
      );
    }
  }
  return rows;
}));

router.get('/flow/monitor', read(async (repo, req) => {
  const own = await scope.filterAsync(req.user, 'm.workshop_id');
  const sums = FLOW_STEPS.filter((s) => !['imported', 'rejected'].includes(s))
    .map((s) => `COALESCE(SUM(CASE WHEN ${FLOW_STEP_WHERE[s]} THEN 1 ELSE 0 END), 0)::int AS ${s}`)
    .join(', ');
  const counts = await repo.get(
    `SELECT ${sums}, COALESCE(SUM(CASE WHEN ${FLOW_STEP_WHERE.unpriced} THEN x.unpriced ELSE 0 END), 0)::int AS unpriced_receipts
       FROM (${FLOW_LINE_SQL} ${own.sql ? 'WHERE ' + own.sql : ''}) x`,
    ...own.params
  ) || {};
  for (const k of Object.keys(counts)) counts[k] = Number(counts[k] || 0);

  const mOwn = own.sql ? ` AND ${own.sql}` : '';
  const INFLOW = "TRIM(COALESCE(m.requested_by, '')) <> ''";
  const [
    toCertRow, toAppRow, issuesTodayRow, tbIssuesTodayRow, recTodayRow,
    mtnWeekRow, countSessRow, oldUnitsRow, dispRow, discRow,
  ] = await Promise.all([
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
    repo.get(`SELECT COALESCE(SUM(CASE WHEN status = 'draft' THEN 1 ELSE 0 END), 0)::int AS draft,
                     COALESCE(SUM(CASE WHEN status = 'submitted' THEN 1 ELSE 0 END), 0)::int AS submitted
                FROM disposals`),
    repo.get("SELECT COUNT(*)::int AS n FROM delivery_discrepancies WHERE status IN ('open', 'investigating')"),
  ]);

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
    disposals: { draft: Number(dispRow?.draft || 0), submitted: Number(dispRow?.submitted || 0) },
    open_discrepancies: Number(discRow?.n || 0),
    store: null,
  };
}));

router.get('/mrn', read((repo, req, access) => list(repo, req, access, 'mrn', 'target_store_location_id')));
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
             ml.part_number,
             (SELECT COUNT(*)::int FROM line_evidence_photos p WHERE p.entity_type = 'mrn_line' AND p.entity_id = ml.id) AS photo_count,
             (SELECT g.id FROM grn g WHERE g.mrn_line_id = ml.id ORDER BY g.id DESC LIMIT 1) AS latest_grn_id,
             (SELECT g.unit_price FROM grn g WHERE g.mrn_line_id = ml.id ORDER BY g.id DESC LIMIT 1) AS latest_unit_price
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
router.get('/mrn/:id', read(async (repo, req, access) => {
  const mrn = await document(repo, 'mrn', req.params.id, access);
  return { mrn, lines: await mrnLines(repo, mrn.id), approvals: await repo.all('SELECT * FROM mrn_approvals WHERE mrn_id = ? ORDER BY id', mrn.id) };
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

async function requestLink(repo, access, mrnValue, lineValue) {
  const lineId = idOf(lineValue);
  const line = lineId && await repo.get('SELECT * FROM mrn_lines WHERE id = ?', lineId);
  if (lineId && !line) fail(400, 'Unknown MRN line');
  const mrnId = idOf(mrnValue) || line?.mrn_id;
  if (line && line.mrn_id !== mrnId) fail(400, 'MRN line does not belong to the request');
  const mrn = mrnId && await document(repo, 'mrn', mrnId, access);
  return { mrn: mrn || null, line: line || null };
}

router.get('/grn', read((repo, req, access) => list(repo, req, access, 'grn', 'physical_store_id')));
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

router.get('/issues', read((repo, req, access) => list(repo, req, access, 'issues', 'physical_store_id')));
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

const mtnLines = (repo, id) => repo.all('SELECT * FROM mtn_lines WHERE mtn_id = ? ORDER BY line_no, id', id);
router.get('/mtn', read(async (repo, req, access) => {
  const from = storeFilter(access, askedStore(req), 'from_store_location_id');
  const to = storeFilter(access, askedStore(req), 'to_store_location_id');
  return repo.all(`SELECT * FROM mtn WHERE (${from.sql} OR ${to.sql}) ORDER BY id DESC LIMIT ?`, ...from.args, ...to.args, limitOf(req));
}));
router.get('/mtn/:id', read(async (repo, req, access) => {
  const mtn = await document(repo, 'mtn', req.params.id, access);
  return { ...mtn, lines: await mtnLines(repo, mtn.id) };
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

module.exports = router;
