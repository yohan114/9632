'use strict';

const { clientName } = require('../adapter');
const { coreDb: rawCoreDb, workshopDb: rawWorkshopDb } = require('../runtime');
const scope = require('../../lib/scope');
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
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// ===========================================================================
// 1. TOOLS
// ===========================================================================
async function listTools(user, query = {}) {
  const db = await workshopDb(user);
  const where = [];
  const params = [];
  const includeScrapped = query.include_scrapped === '1' || query.status === 'scrapped';
  if (!includeScrapped) where.push('t.active IS TRUE');
  if (query.type && query.type !== 'all') { where.push('t.type = ?'); params.push(String(query.type)); }
  if (query.category) { where.push('t.category = ?'); params.push(String(query.category)); }
  if (query.status) { where.push('t.status = ?'); params.push(String(query.status)); }
  if (query.condition) { where.push('t.condition = ?'); params.push(String(query.condition)); }
  if (query.mechanic_id) { where.push('t.mechanic_id = ?'); params.push(Number(query.mechanic_id)); }
  if (query.workshop_id) { where.push('t.workshop_id = ?'); params.push(Number(query.workshop_id)); }
  if (query.q && String(query.q).trim()) {
    const like = `%${String(query.q).trim()}%`;
    where.push('(t.name ILIKE ? OR t.tool_code ILIKE ? OR t.category ILIKE ? OR COALESCE(t.serial_no,\'\') ILIKE ? OR COALESCE(t.brand,\'\') ILIKE ? OR COALESCE(t.mechanic_name,\'\') ILIKE ? OR COALESCE(t.location,\'\') ILIKE ?)');
    params.push(like, like, like, like, like, like, like);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const tools = await safeAll(db, `
    SELECT t.*,
           (SELECT til.issued_to_name FROM tool_issue_logs til WHERE til.tool_id = t.id AND til.return_date IS NULL ORDER BY til.id DESC LIMIT 1) AS current_borrower,
           (SELECT til.issue_date FROM tool_issue_logs til WHERE til.tool_id = t.id AND til.return_date IS NULL ORDER BY til.id DESC LIMIT 1) AS borrowed_since,
           (SELECT til.id FROM tool_issue_logs til WHERE til.tool_id = t.id AND til.return_date IS NULL ORDER BY til.id DESC LIMIT 1) AS active_issue_id,
           (SELECT tsr.request_no FROM tool_scrap_requests tsr WHERE tsr.tool_id = t.id ORDER BY tsr.id DESC LIMIT 1) AS last_scrap_request_no
      FROM workshop_tools t
      ${w}
     ORDER BY t.type ASC, t.name ASC, t.id ASC
     LIMIT 1000
  `, ...params);
  return { tools, total: tools.length };
}

async function toolsStats(user) {
  const db = await workshopDb(user);
  const row = await safeGet(db, `
    SELECT COUNT(*) FILTER (WHERE active IS TRUE)::int AS total,
           COUNT(*) FILTER (WHERE active IS TRUE AND type = 'common')::int AS common_tools,
           COUNT(*) FILTER (WHERE active IS TRUE AND type = 'mechanic')::int AS mechanic_tools,
           COUNT(*) FILTER (WHERE active IS TRUE AND status = 'in_store')::int AS in_store,
           COUNT(*) FILTER (WHERE active IS TRUE AND status IN ('issued', 'in_use'))::int AS in_use,
           COUNT(*) FILTER (WHERE active IS TRUE AND (status = 'damaged' OR condition IN ('damaged', 'broken')))::int AS damaged,
           COUNT(*) FILTER (WHERE status = 'scrapped' OR active IS NOT TRUE)::int AS scrapped,
           COUNT(DISTINCT mechanic_id) FILTER (WHERE active IS TRUE AND mechanic_id IS NOT NULL)::int AS mechanics_count
      FROM workshop_tools
  `) || {};
  const openLogs = await safeGet(db, 'SELECT COUNT(*)::int AS c FROM tool_issue_logs WHERE return_date IS NULL') || { c: 0 };
  const pendingScrap = await safeGet(db, "SELECT COUNT(*)::int AS c FROM tool_scrap_requests WHERE status = 'pending_approval'") || { c: 0 };
  const total = Number(row.total || 0);
  const inUse = Number(row.in_use || 0);
  const pend = Number(pendingScrap.c || 0);
  const scrapped = Number(row.scrapped || 0);
  const mechs = Number(row.mechanics_count || 0);
  return {
    total,
    total_active: total,
    total_tools: total,
    common_tools: Number(row.common_tools || 0),
    mechanic_tools: Number(row.mechanic_tools || 0),
    in_store: Number(row.in_store || 0),
    in_use: inUse,
    borrowed_now: inUse,
    checked_out: Number(openLogs.c || 0),
    damaged: Number(row.damaged || 0),
    pending_scrap: pend,
    pending_scrap_count: pend,
    scrapped,
    scrapped_total: scrapped,
    mechanics_count: mechs,
    mechanics_with_boxes: mechs,
  };
}

async function mechanicBoxes(user) {
  const db = await workshopDb(user);
  const rows = await safeAll(db, `
    SELECT m.id, m.name, m.active,
           COUNT(t.id)::int AS tool_count,
           COUNT(t.id)::int AS assigned_tools_count,
           SUM(CASE WHEN t.status IN ('in_store', 'in_use') AND COALESCE(t.condition,'') NOT IN ('damaged', 'broken', 'scrapped') THEN 1 ELSE 0 END)::int AS good_tools_count,
           SUM(CASE WHEN t.status IN ('in_store', 'in_use') THEN 1 ELSE 0 END)::int AS active_tools,
           SUM(CASE WHEN t.status = 'damaged' OR t.condition IN ('damaged', 'broken') THEN 1 ELSE 0 END)::int AS damaged_tools,
           SUM(CASE WHEN t.status = 'damaged' OR t.condition IN ('damaged', 'broken') THEN 1 ELSE 0 END)::int AS damaged_tools_count,
           CASE WHEN COUNT(t.id) > 0 THEN COALESCE(MAX(t.toolbox_name), m.name || '''s Tool Box') ELSE NULL END AS toolbox_name,
           CASE WHEN COUNT(t.id) > 0 THEN 1 ELSE 0 END AS has_toolbox,
           COALESCE(SUM(t.replacement_cost), 0) AS total_value,
           COALESCE(SUM(t.replacement_cost), 0) AS total_box_value
      FROM mechanics m
      LEFT JOIN workshop_tools t ON t.mechanic_id = m.id AND t.active IS TRUE
     GROUP BY m.id, m.name, m.active
     ORDER BY has_toolbox DESC, m.active DESC, tool_count DESC, m.name ASC
  `);
  return rows;
}

async function getTool(user, id) {
  const db = await workshopDb(user);
  const tool = await safeGet(db, 'SELECT * FROM workshop_tools WHERE id = ?', Number(id));
  if (!tool) return null;
  const logs = await safeAll(db, 'SELECT * FROM tool_issue_logs WHERE tool_id = ? ORDER BY id DESC LIMIT 100', Number(id));
  return { ...tool, logs };
}

async function createTool(user, body = {}) {
  const db = await workshopDb(user);
  const toolCode = String(body.tool_code || body.code || `TL-${Date.now()}`).trim();
  return db.get(`
    INSERT INTO workshop_tools (tool_code, name, category, type, serial_no, brand, model_no, status, location, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'in_store', ?, ?)
    RETURNING *
  `,
    toolCode, String(body.name || '').trim(), body.category || 'hand_tool', body.type || 'common',
    body.serial_no || null, body.brand || null, body.model_no || null, body.location || null, body.notes || null
  );
}

async function updateTool(user, id, body = {}) {
  const db = await workshopDb(user);
  const tid = Number(id);
  const existing = await safeGet(db, 'SELECT * FROM workshop_tools WHERE id = ?', tid);
  if (!existing) return null;
  const sets = [];
  const params = [];
  for (const col of ['tool_code', 'name', 'category', 'type', 'serial_no', 'brand', 'model_no', 'condition', 'status', 'location', 'notes']) {
    if (body[col] !== undefined) { sets.push(`${col} = ?`); params.push(body[col]); }
  }
  if (sets.length) {
    await db.run(`UPDATE workshop_tools SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, ...params, tid);
  }
  return safeGet(db, 'SELECT * FROM workshop_tools WHERE id = ?', tid);
}

async function deleteTool(user, id) {
  const db = await workshopDb(user);
  const tid = Number(id);
  const existing = await safeGet(db, 'SELECT id FROM workshop_tools WHERE id = ?', tid);
  if (!existing) return null;
  await db.run('DELETE FROM workshop_tools WHERE id = ?', tid);
  return { ok: true, id: tid };
}

async function listToolLogs(user, query = {}) {
  const db = await workshopDb(user);
  const where = [];
  const params = [];
  if (query.open === '1' || query.open === 'true') where.push('tl.return_date IS NULL');
  if (query.tool_id) { where.push('tl.tool_id = ?'); params.push(Number(query.tool_id)); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return safeAll(db, `
    SELECT tl.*, t.name AS tool_name, t.tool_code
      FROM tool_issue_logs tl
      LEFT JOIN workshop_tools t ON t.id = tl.tool_id
      ${w}
     ORDER BY tl.id DESC
     LIMIT 300
  `, ...params);
}

async function listToolScrapRequests(user, query = {}) {
  const db = await workshopDb(user);
  const where = [];
  const params = [];
  if (query.status) { where.push('sr.status = ?'); params.push(String(query.status)); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return safeAll(db, `
    SELECT sr.*, t.name AS tool_name, t.tool_code
      FROM tool_scrap_requests sr
      LEFT JOIN workshop_tools t ON t.id = sr.tool_id
      ${w}
     ORDER BY sr.id DESC
     LIMIT 200
  `, ...params);
}

async function getToolScrapRequest(user, id) {
  const db = await workshopDb(user);
  return safeGet(db, `
    SELECT sr.*, t.name AS tool_name, t.tool_code
      FROM tool_scrap_requests sr
      LEFT JOIN workshop_tools t ON t.id = sr.tool_id
     WHERE sr.id = ?
  `, Number(id));
}

// ===========================================================================
// 2. OPERATIONS
// ===========================================================================
async function operationsFleet(user, query = {}) {
  const db = await workshopDb(user);
  const where = [];
  const params = [];
  if (query.q && String(query.q).trim()) {
    const like = `%${String(query.q).trim()}%`;
    where.push('(a.code ILIKE ? OR a.registration ILIKE ? OR a.ec_code ILIKE ? OR a.type ILIKE ?)');
    params.push(like, like, like, like);
  }
  if (query.project_id) { where.push('a.current_project_id = ?'); params.push(Number(query.project_id)); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return safeAll(db, `
    SELECT a.id, a.code, a.registration, a.ec_code, a.brand, a.type, a.category, a.status,
           a.current_project_id, p.name AS project_name, p.code AS project_code
      FROM assets a
      LEFT JOIN projects p ON p.id = a.current_project_id
      ${w}
     ORDER BY a.code ASC
     LIMIT 1000
  `, ...params);
}

async function operationsPlaces() {
  const db = coreDb();
  const [projects, sites] = await Promise.all([
    safeAll(db, "SELECT id, code, name, 'project' AS kind FROM projects WHERE COALESCE(active, TRUE) = TRUE ORDER BY name"),
    safeAll(db, "SELECT id, project_id, name, 'site' AS kind FROM sites ORDER BY name"),
  ]);
  return [...projects, ...sites];
}

async function operationsMachineMoves(user, assetId) {
  const db = await workshopDb(user);
  return safeAll(db, `
    SELECT m.*, fp.name AS from_project_name, tp.name AS to_project_name
      FROM asset_moves m
      LEFT JOIN projects fp ON fp.id = m.from_project_id
      LEFT JOIN projects tp ON tp.id = m.to_project_id
     WHERE m.asset_id = ?
     ORDER BY m.id DESC
     LIMIT 100
  `, Number(assetId));
}

async function operationsMoveMachine(user, assetId, body = {}) {
  const db = await workshopDb(user);
  const aid = Number(assetId);
  const asset = await safeGet(db, 'SELECT * FROM assets WHERE id = ?', aid);
  if (!asset) return null;
  const toProjectId = body.project_id ? Number(body.project_id) : null;
  await db.run('UPDATE core.assets SET current_project_id = ? WHERE id = ?', toProjectId, aid);
  try {
    await db.run(
      'INSERT INTO asset_moves (asset_id, from_project_id, to_project_id, moved_at, moved_by, note) VALUES (?, ?, ?, CURRENT_TIMESTAMP, ?, ?)',
      aid, asset.current_project_id || null, toProjectId, user ? user.id : null, body.note || null
    );
  } catch (err) { rethrowIfPgSqlError(err); }
  return safeGet(db, 'SELECT * FROM assets WHERE id = ?', aid);
}

async function operationsGlance() {
  const db = coreDb();
  const workshops = await safeAll(db, 'SELECT id, code, name, active FROM workshops ORDER BY id ASC');
  return {
    generated_at: new Date().toISOString(),
    workshops: workshops.map((w) => ({
      ...w,
      open_jobs: 0,
      pending_requests: 0,
      low_stock: 0,
    })),
  };
}

async function operationsGlanceDetail(wsId, what) {
  return { workshop_id: Number(wsId), what: String(what || ''), items: [] };
}

async function operationsHandovers(user, days = 30) {
  const db = await workshopDb(user);
  const rows = await safeAll(db, `
    SELECT j.id, j.job_no, j.status, CAST(j.completed_at AS TEXT) AS completed_at,
           a.code AS asset_code, a.registration AS asset_reg, p.name AS project_name
      FROM job_cards j
      LEFT JOIN assets a ON a.id = j.asset_id
      LEFT JOIN projects p ON p.id = j.project_id
     WHERE j.completed_at IS NOT NULL
     ORDER BY j.completed_at DESC
     LIMIT 100
  `);
  return { days: Number(days) || 30, handovers: rows };
}

// ===========================================================================
// 3. GENERAL STOCK
// ===========================================================================
async function generalStockCategories(user) {
  const db = await workshopDb(user);
  const rows = await safeAll(db, "SELECT DISTINCT category FROM store_items WHERE category IS NOT NULL AND TRIM(category) <> '' ORDER BY category");
  return rows.map((r) => r.category);
}

async function generalStockItems(user, query = {}) {
  const db = await workshopDb(user);
  const where = [];
  const params = [];
  if (query.q && String(query.q).trim()) {
    const like = `%${String(query.q).trim()}%`;
    where.push('(name ILIKE ? OR COALESCE(item_no,\'\') ILIKE ? OR COALESCE(part_number,\'\') ILIKE ? OR COALESCE(category,\'\') ILIKE ?)');
    params.push(like, like, like, like);
  }
  if (query.category) { where.push('category = ?'); params.push(String(query.category)); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return safeAll(db, `SELECT * FROM store_items ${w} ORDER BY name ASC LIMIT 1000`, ...params);
}

async function generalStockItem(user, id) {
  const db = await workshopDb(user);
  const item = await safeGet(db, 'SELECT * FROM store_items WHERE id = ?', Number(id));
  if (!item) return null;
  const txns = await safeAll(db, 'SELECT * FROM general_item_txns WHERE item_id = ? ORDER BY id DESC LIMIT 100', Number(id));
  return { ...item, transactions: txns };
}

async function generalStockSummary(user) {
  const db = await workshopDb(user);
  const row = await safeGet(db, `
    SELECT COUNT(*)::int AS total_items,
           COALESCE(SUM(COALESCE(balance, 0)), 0) AS total_qty,
           ROUND(COALESCE(SUM(COALESCE(balance, 0) * COALESCE(unit_cost, 0)), 0)::numeric, 2) AS total_value,
           COALESCE(SUM(CASE WHEN COALESCE(balance, 0) <= COALESCE(min_stock, 0) AND COALESCE(min_stock, 0) > 0 THEN 1 ELSE 0 END), 0)::int AS low_stock_count
      FROM store_items
  `) || {};
  return {
    total_items: Number(row.total_items || 0),
    total_qty: r2(row.total_qty),
    total_value: r2(row.total_value),
    low_stock_count: Number(row.low_stock_count || 0),
  };
}

async function generalStockLowStock(user) {
  const db = await workshopDb(user);
  return safeAll(db, `
    SELECT * FROM store_items
     WHERE COALESCE(min_stock, 0) > 0 AND COALESCE(balance, 0) <= COALESCE(min_stock, 0)
     ORDER BY balance ASC, name ASC
     LIMIT 300
  `);
}

async function generalStockSuggestions(user, q = '') {
  const db = await workshopDb(user);
  const term = String(q || '').trim();
  if (!term) return safeAll(db, 'SELECT id, item_no AS item_code, item_no, name, category, unit, unit_cost AS unit_price, unit_cost, balance FROM store_items ORDER BY name ASC LIMIT 40');
  const like = `%${term}%`;
  return safeAll(db, 'SELECT id, item_no AS item_code, item_no, name, category, unit, unit_cost AS unit_price, unit_cost, balance FROM store_items WHERE name ILIKE ? OR COALESCE(item_no,\'\') ILIKE ? OR COALESCE(part_number,\'\') ILIKE ? ORDER BY name ASC LIMIT 40', like, like, like);
}

async function createGeneralStockItem(user, body = {}) {
  const db = await workshopDb(user);
  return db.get(`
    INSERT INTO store_items (item_no, name, category, unit, unit_cost, balance, min_stock, is_general)
    VALUES (?, ?, ?, ?, ?, ?, ?, TRUE)
    RETURNING *
  `,
    body.item_no || body.item_code || null, String(body.name || '').trim(), body.category || null,
    body.unit || 'pcs', Number(body.unit_cost ?? body.unit_price ?? 0), Number(body.balance || 0), Number(body.min_stock ?? body.min_level ?? 0)
  );
}

// ===========================================================================
// 4. RUNNING CHARTS
// ===========================================================================
async function runningChartsMeta(user) {
  const db = await workshopDb(user);
  const [projects, assets, imports] = await Promise.all([
    safeAll(db, 'SELECT id, code, name FROM projects WHERE COALESCE(active, TRUE) = TRUE ORDER BY name'),
    safeAll(db, 'SELECT id, code, registration, ec_code, type, category FROM assets ORDER BY code'),
    safeAll(db, 'SELECT * FROM running_chart_imports ORDER BY id DESC LIMIT 50'),
  ]);
  return { projects, assets, imports };
}

async function runningChartsStandardRates(user) {
  const db = await workshopDb(user);
  return safeAll(db, 'SELECT * FROM core.standard_fuel_rates ORDER BY id ASC');
}

async function listRunningCharts(user, query = {}) {
  const db = await workshopDb(user);
  const where = [];
  const params = [];
  if (query.month && /^\d{4}-\d{2}$/.test(String(query.month))) {
    where.push('LEFT(CAST(rc.entry_date AS TEXT), 7) = ?');
    params.push(String(query.month));
  }
  if (query.asset_id) { where.push('rc.asset_id = ?'); params.push(Number(query.asset_id)); }
  if (query.project_id) { where.push('rc.project_id = ?'); params.push(Number(query.project_id)); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const entries = await safeAll(db, `
    SELECT rc.*, a.code AS asset_code, a.registration AS asset_registration, p.name AS project_name
      FROM running_chart_entries rc
      LEFT JOIN assets a ON a.id = rc.asset_id
      LEFT JOIN projects p ON p.id = rc.project_id
      ${w}
     ORDER BY rc.id DESC
     LIMIT 500
  `, ...params);
  return { entries, total: entries.length };
}

async function runningChartsConsumptionAudit(user, query = {}) {
  const data = await listRunningCharts(user, query);
  return {
    month: query.month || new Date().toISOString().slice(0, 7),
    entries: data.entries,
    flagged: [],
    summary: { total: data.total, flagged: 0 },
  };
}

// ===========================================================================
// 5. VEHICLE COSTING
// ===========================================================================
async function vehicleCostingFleetSummary(user, query = {}) {
  const db = await workshopDb(user);
  const month = String(query.month || new Date().toISOString().slice(0, 7)).slice(0, 7);
  const assets = await safeAll(db, `
    SELECT a.id, a.code, a.registration, a.ec_code, a.type, a.category, a.current_project_id,
           p.name AS project_name,
           ROUND(COALESCE((SELECT SUM(j.total_cost) FROM job_cards j WHERE j.asset_id = a.id AND LEFT(CAST(j.requested_at AS TEXT), 7) = ?), 0)::numeric, 2) AS maintenance_cost
      FROM assets a
      LEFT JOIN projects p ON p.id = a.current_project_id
     ORDER BY a.code ASC
     LIMIT 500
  `, month);
  const totalMaint = r2(assets.reduce((s, a) => s + Number(a.maintenance_cost || 0), 0));
  return { month, vehicles: assets, summary: { total_vehicles: assets.length, total_maintenance_cost: totalMaint } };
}

async function listHiringRevenue(user, query = {}) {
  const db = await workshopDb(user);
  const where = [];
  const params = [];
  if (query.asset_id) { where.push('r.asset_id = ?'); params.push(Number(query.asset_id)); }
  if (query.project_id) { where.push('r.project_id = ?'); params.push(Number(query.project_id)); }
  if (query.month && /^\d{4}-\d{2}$/.test(String(query.month))) {
    where.push('LEFT(CAST(r.period_month AS TEXT), 7) = ?');
    params.push(String(query.month));
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return safeAll(db, `
    SELECT r.*, a.code AS asset_code, a.registration AS asset_reg, p.name AS project_name
      FROM vehicle_hiring_revenue r
      LEFT JOIN assets a ON a.id = r.asset_id
      LEFT JOIN projects p ON p.id = r.project_id
      ${w}
     ORDER BY r.id DESC
     LIMIT 500
  `, ...params);
}

async function listDriverCosts(user, query = {}) {
  const db = await workshopDb(user);
  const where = [];
  const params = [];
  if (query.asset_id) { where.push('d.asset_id = ?'); params.push(Number(query.asset_id)); }
  if (query.month && /^\d{4}-\d{2}$/.test(String(query.month))) {
    where.push('LEFT(CAST(d.month AS TEXT), 7) = ?');
    params.push(String(query.month));
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return safeAll(db, `
    SELECT d.*, a.code AS asset_code, a.registration AS asset_reg
      FROM core.vehicle_driver_other_costs d
      LEFT JOIN assets a ON a.id = d.asset_id
      ${w}
     ORDER BY d.id DESC
     LIMIT 500
  `, ...params);
}

// ===========================================================================
// 6. FABRICATION
// ===========================================================================
async function listFabricationCategories(user) {
  const db = await workshopDb(user);
  return safeAll(db, 'SELECT * FROM fabrication_categories WHERE is_active IS TRUE ORDER BY display_order ASC, label ASC');
}

async function getFabricationSettings() {
  const db = coreDb();
  const rows = await safeAll(db, "SELECT key, value FROM settings WHERE key LIKE 'fabrication.%'");
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

async function saveFabricationSettings(body = {}) {
  const db = coreDb();
  for (const [k, v] of Object.entries(body || {})) {
    const key = k.startsWith('fabrication.') ? k : `fabrication.${k}`;
    await db.run(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
      key, String(v)
    );
  }
  return getFabricationSettings();
}

async function getFabricationCosting(user, jobId) {
  const db = await workshopDb(user);
  const jid = Number(jobId);
  const job = await safeGet(db, "SELECT * FROM job_cards WHERE id = ? AND type = 'fabrication'", jid);
  if (!job) return null;
  const adjustments = await safeAll(db, 'SELECT * FROM fabrication_cost_adjustments WHERE job_id = ? ORDER BY id DESC', jid);
  return {
    job,
    adjustments,
    totals: {
      labour: r2(job.labour_cost),
      material: r2(job.material_cost),
      external: r2(job.external_cost),
      total: r2(job.total_cost),
    },
  };
}

async function getFabricationSummary(user) {
  const db = await workshopDb(user);
  const row = await safeGet(db, `
    SELECT COUNT(*) AS total_jobs,
           COALESCE(SUM(CASE WHEN COALESCE(status, '') NOT IN ('COMPLETED', 'CLOSED', 'REJECTED', 'completed', 'closed', 'rejected') THEN 1 ELSE 0 END), 0) AS open_jobs,
           ROUND(COALESCE(SUM(total_cost), 0)::numeric, 2) AS total_cost
      FROM job_cards
     WHERE type = 'fabrication'
  `) || {};
  return {
    total_jobs: Number(row.total_jobs || 0),
    open_jobs: Number(row.open_jobs || 0),
    total_cost: r2(row.total_cost),
  };
}

module.exports = {
  isPg,
  listTools,
  toolsStats,
  mechanicBoxes,
  getTool,
  createTool,
  updateTool,
  deleteTool,
  listToolLogs,
  listToolScrapRequests,
  getToolScrapRequest,
  operationsFleet,
  operationsPlaces,
  operationsMachineMoves,
  operationsMoveMachine,
  operationsGlance,
  operationsGlanceDetail,
  operationsHandovers,
  generalStockCategories,
  generalStockItems,
  generalStockItem,
  generalStockSummary,
  generalStockLowStock,
  generalStockSuggestions,
  createGeneralStockItem,
  runningChartsMeta,
  runningChartsStandardRates,
  listRunningCharts,
  runningChartsConsumptionAudit,
  vehicleCostingFleetSummary,
  listHiringRevenue,
  listDriverCosts,
  listFabricationCategories,
  getFabricationSettings,
  saveFabricationSettings,
  getFabricationCosting,
  getFabricationSummary,
};
