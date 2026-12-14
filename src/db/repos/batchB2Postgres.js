'use strict';

const { clientName } = require('../adapter');
const { coreDb: rawCoreDb, workshopDb: rawWorkshopDb } = require('../runtime');
const scope = require('../../lib/scope');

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
const safeAll = async (db, sql, ...params) => { try { return (await db.all(sql, ...params)) || []; } catch (_) { return []; } };
const safeGet = async (db, sql, ...params) => { try { return (await db.get(sql, ...params)) || null; } catch (_) { return null; } };
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// ===========================================================================
// 1. TOOLS
// ===========================================================================
async function listTools(user, query = {}) {
  const db = await workshopDb(user);
  const where = [];
  const params = [];
  if (query.q && String(query.q).trim()) {
    const like = `%${String(query.q).trim()}%`;
    where.push('(name ILIKE ? OR code ILIKE ? OR category ILIKE ? OR serial_no ILIKE ?)');
    params.push(like, like, like, like);
  }
  if (query.status) { where.push('status = ?'); params.push(String(query.status)); }
  if (query.category) { where.push('category = ?'); params.push(String(query.category)); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return safeAll(db, `SELECT * FROM tools ${w} ORDER BY name ASC, id DESC LIMIT 1000`, ...params);
}

async function toolsStats(user) {
  const db = await workshopDb(user);
  const row = await safeGet(db, `
    SELECT COUNT(*) AS total,
           COALESCE(SUM(COALESCE(qty_total, 1)), 0) AS total_qty,
           COALESCE(SUM(COALESCE(qty_available, 0)), 0) AS available_qty,
           COALESCE(SUM(CASE WHEN status = 'damaged' THEN 1 ELSE 0 END), 0) AS damaged,
           COALESCE(SUM(CASE WHEN status = 'scrapped' THEN 1 ELSE 0 END), 0) AS scrapped
      FROM tools
  `) || {};
  const openLogs = await safeGet(db, "SELECT COUNT(*) AS c FROM tool_logs WHERE returned_at IS NULL") || { c: 0 };
  const pendingScrap = await safeGet(db, "SELECT COUNT(*) AS c FROM tool_scrap_requests WHERE status = 'pending'") || { c: 0 };
  return {
    total: Number(row.total || 0),
    total_qty: Number(row.total_qty || 0),
    available_qty: Number(row.available_qty || 0),
    damaged: Number(row.damaged || 0),
    scrapped: Number(row.scrapped || 0),
    checked_out: Number(openLogs.c || 0),
    pending_scrap: Number(pendingScrap.c || 0),
  };
}

async function mechanicBoxes(user) {
  const db = await workshopDb(user);
  const rows = await safeAll(db, `
    SELECT tl.mechanic_name, COUNT(*) AS active_tools,
           COALESCE(SUM(COALESCE(tl.qty, 1)), 0) AS total_qty
      FROM tool_logs tl
     WHERE tl.returned_at IS NULL
     GROUP BY tl.mechanic_name
     ORDER BY tl.mechanic_name ASC
  `);
  return rows;
}

async function getTool(user, id) {
  const db = await workshopDb(user);
  const tool = await safeGet(db, 'SELECT * FROM tools WHERE id = ?', Number(id));
  if (!tool) return null;
  const logs = await safeAll(db, 'SELECT * FROM tool_logs WHERE tool_id = ? ORDER BY id DESC LIMIT 100', Number(id));
  return { ...tool, logs };
}

async function createTool(user, body = {}) {
  const db = await workshopDb(user);
  const qty = Math.max(1, Number(body.qty_total || body.qty || 1));
  return db.get(`
    INSERT INTO tools (code, name, category, serial_no, qty_total, qty_available, status, location, notes)
    VALUES (?, ?, ?, ?, ?, ?, 'available', ?, ?)
    RETURNING *
  `,
    body.code || null, String(body.name || '').trim(), body.category || null, body.serial_no || null,
    qty, qty, body.location || null, body.notes || null
  );
}

async function updateTool(user, id, body = {}) {
  const db = await workshopDb(user);
  const tid = Number(id);
  const existing = await safeGet(db, 'SELECT * FROM tools WHERE id = ?', tid);
  if (!existing) return null;
  const sets = [];
  const params = [];
  for (const col of ['code', 'name', 'category', 'serial_no', 'qty_total', 'qty_available', 'status', 'location', 'notes']) {
    if (body[col] !== undefined) { sets.push(`${col} = ?`); params.push(body[col]); }
  }
  if (sets.length) {
    await db.run(`UPDATE tools SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, ...params, tid);
  }
  return safeGet(db, 'SELECT * FROM tools WHERE id = ?', tid);
}

async function deleteTool(user, id) {
  const db = await workshopDb(user);
  const tid = Number(id);
  const existing = await safeGet(db, 'SELECT id FROM tools WHERE id = ?', tid);
  if (!existing) return null;
  await db.run('DELETE FROM tools WHERE id = ?', tid);
  return { ok: true, id: tid };
}

async function listToolLogs(user, query = {}) {
  const db = await workshopDb(user);
  const where = [];
  const params = [];
  if (query.open === '1' || query.open === 'true') where.push('tl.returned_at IS NULL');
  if (query.tool_id) { where.push('tl.tool_id = ?'); params.push(Number(query.tool_id)); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return safeAll(db, `
    SELECT tl.*, t.name AS tool_name, t.code AS tool_code
      FROM tool_logs tl
      LEFT JOIN tools t ON t.id = tl.tool_id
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
    SELECT sr.*, t.name AS tool_name, t.code AS tool_code
      FROM tool_scrap_requests sr
      LEFT JOIN tools t ON t.id = sr.tool_id
      ${w}
     ORDER BY sr.id DESC
     LIMIT 200
  `, ...params);
}

async function getToolScrapRequest(user, id) {
  const db = await workshopDb(user);
  return safeGet(db, `
    SELECT sr.*, t.name AS tool_name, t.code AS tool_code
      FROM tool_scrap_requests sr
      LEFT JOIN tools t ON t.id = sr.tool_id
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
  } catch (_) {}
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
    where.push('(name ILIKE ? OR item_code ILIKE ? OR category ILIKE ?)');
    params.push(like, like, like);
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
    SELECT COUNT(*) AS total_items,
           COALESCE(SUM(COALESCE(balance, 0)), 0) AS total_qty,
           ROUND(COALESCE(SUM(COALESCE(balance, 0) * COALESCE(unit_price, 0)), 0)::numeric, 2) AS total_value,
           COALESCE(SUM(CASE WHEN COALESCE(balance, 0) <= COALESCE(min_level, 0) AND COALESCE(min_level, 0) > 0 THEN 1 ELSE 0 END), 0) AS low_stock_count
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
     WHERE COALESCE(min_level, 0) > 0 AND COALESCE(balance, 0) <= COALESCE(min_level, 0)
     ORDER BY balance ASC, name ASC
     LIMIT 300
  `);
}

async function generalStockSuggestions(user, q = '') {
  const db = await workshopDb(user);
  const term = String(q || '').trim();
  if (!term) return safeAll(db, 'SELECT id, item_code, name, category, unit, unit_price, balance FROM store_items ORDER BY name ASC LIMIT 40');
  const like = `%${term}%`;
  return safeAll(db, 'SELECT id, item_code, name, category, unit, unit_price, balance FROM store_items WHERE name ILIKE ? OR item_code ILIKE ? ORDER BY name ASC LIMIT 40', like, like);
}

async function createGeneralStockItem(user, body = {}) {
  const db = await workshopDb(user);
  return db.get(`
    INSERT INTO store_items (item_code, name, category, unit, unit_price, balance, min_level)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    RETURNING *
  `,
    body.item_code || null, String(body.name || '').trim(), body.category || null,
    body.unit || 'pcs', Number(body.unit_price || 0), Number(body.balance || 0), Number(body.min_level || 0)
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
  return safeAll(db, 'SELECT * FROM running_chart_standard_rates ORDER BY id ASC');
}

async function listRunningCharts(user, query = {}) {
  const db = await workshopDb(user);
  const where = [];
  const params = [];
  if (query.month && /^\d{4}-\d{2}$/.test(String(query.month))) {
    where.push('LEFT(CAST(entry_date AS TEXT), 7) = ?');
    params.push(String(query.month));
  }
  if (query.asset_id) { where.push('asset_id = ?'); params.push(Number(query.asset_id)); }
  if (query.project_id) { where.push('project_id = ?'); params.push(Number(query.project_id)); }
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
      FROM vehicle_driver_costs d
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
  return safeAll(db, 'SELECT * FROM fabrication_categories ORDER BY name ASC');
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
