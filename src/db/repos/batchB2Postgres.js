'use strict';

const { coreDb: rawCoreDb, workshopDb: rawWorkshopDb } = require('../runtime');
const scope = require('../../lib/scope');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');
const IssueService = require('../../services/inventory/IssueService');
const StockCountService = require('../../services/inventory/StockCountService');
const CanonicalCostingService = require('../../services/costing/CanonicalCostingService');
const money = require('../../lib/money');

function isPg() {
  return true;
}

function wrapDb(raw, inTx = false) {
  const sp = raw.schema === 'core' ? 'core, public' : `${raw.schema}, core, public`;
  const runScoped = (method, sql, params) => {
    if (inTx) return raw[method](sql, params);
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
      await txRaw.query(`SET LOCAL search_path TO ${sp}`);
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
  const ToolCustodyService = require('../../services/inventory/ToolCustodyService');
  const toolCode = String(body.tool_code || body.code || `TL-${Date.now()}`).trim();
  const created = await db.get(`
    INSERT INTO workshop_tools (tool_code, name, category, type, serial_no, brand, model_no, purchase_cost, replacement_cost, status, location, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'in_store', ?, ?)
    RETURNING *
  `,
    toolCode, String(body.name || '').trim(), body.category || 'hand_tool', body.type || 'common',
    body.serial_no || null, body.brand || null, body.model_no || null,
    Number(body.purchase_cost || 0) || 0, Number(body.replacement_cost || 0) || 0,
    body.location || null, body.notes || null
  );
  if (created && (body.track_in_stock || body.stock_item_id || body.opening_stock)) {
    const rawWs = await rawWorkshopDb(user);
    await ToolCustodyService.registerStockedTool(rawWs, created, body, user);
  }
  return created;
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
  const hasLogs = await safeGet(db, 'SELECT 1 AS hit FROM tool_issue_logs WHERE tool_id = ? LIMIT 1', tid);
  const hasScrap = await safeGet(db, 'SELECT 1 AS hit FROM tool_scrap_requests WHERE tool_id = ? LIMIT 1', tid);
  if (hasLogs || hasScrap) {
    await db.run('UPDATE workshop_tools SET active = FALSE WHERE id = ?', tid);
    return { deleted: false, deactivated: true, id: tid, message: 'Tool has history records; deactivated instead of purged' };
  }
  await db.run('DELETE FROM workshop_tools WHERE id = ?', tid);
  return { deleted: true, ok: true, id: tid };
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
    SELECT sr.*, t.name AS tool_name, t.tool_code,
           t.brand AS tool_brand, t.model_no AS tool_model, t.serial_no AS tool_serial,
           t.specifications AS tool_specs, t.purchase_cost, t.replacement_cost,
           t.location, t.category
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
  const month = /^\d{4}-\d{2}$/.test(String(query.month || '')) ? String(query.month) : new Date().toISOString().slice(0, 7);
  const [yr, mo] = month.split('-').map(Number);
  const days = new Date(yr, mo, 0).getDate();
  const from = `${month}-01`;
  const to = `${month}-${String(days).padStart(2, '0')}`;
  const assets = await safeAll(db, `
    SELECT a.id, a.code, a.registration, a.ec_code, a.brand, a.type, a.category, a.status,
           a.current_project_id, p.name AS project_name, p.code AS project_code
      FROM assets a
      LEFT JOIN projects p ON p.id = a.current_project_id
      ${w}
     ORDER BY COALESCE(p.name, 'ZZZ'), a.code ASC
     LIMIT 1000
  `, ...params);
  const bySite = new Map();
  for (const a of assets) {
    const label = a.project_name || 'Unassigned / Yard';
    if (!bySite.has(label)) {
      bySite.set(label, {
        label,
        project_id: a.current_project_id ? Number(a.current_project_id) : null,
        machines: 0,
        working: 0,
        down_workshop: 0,
        down_field: 0,
        idle: 0,
        out_of_use: 0,
        down_days: 0,
        machine_days: 0,
        availability: 100,
        list: [],
      });
    }
    const g = bySite.get(label);
    const isOut = String(a.status || '').toUpperCase() === 'DISPOSED' || String(a.status || '').toUpperCase() === 'INACTIVE';
    const state = isOut ? 'out_of_use' : 'working';
    g.machines += 1;
    if (isOut) g.out_of_use += 1;
    else { g.working += 1; g.machine_days += days; }
    g.list.push({
      id: Number(a.id),
      code: a.code,
      registration: a.registration,
      ec_code: a.ec_code,
      type: a.type,
      state,
      job: null,
      down_days: 0,
    });
  }
  const rows = Array.from(bySite.values()).sort((a, b) => b.machines - a.machines || a.label.localeCompare(b.label));
  const machines = assets.length;
  const working = rows.reduce((s, r) => s + r.working, 0);
  const out_of_use = rows.reduce((s, r) => s + r.out_of_use, 0);
  const machineDays = rows.reduce((s, r) => s + r.machine_days, 0);
  return {
    month,
    from,
    to,
    days,
    rows,
    total: {
      machines,
      machine_days: machineDays,
      working,
      down_days: 0,
      down_field: 0,
      down_workshop: 0,
      idle: 0,
      out_of_use,
      availability: machineDays ? 100 : 0,
    },
  };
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
  const toProjectRaw = body.to_project_id !== undefined ? body.to_project_id : body.project_id;
  const toProjectId = toProjectRaw ? Number(toProjectRaw) : null;
  const toSiteId = body.to_site_id ? Number(body.to_site_id) : null;
  const moveDate = (body.moved_on || body.move_date || new Date().toISOString().slice(0, 10)).slice(0, 10);
  await db.run('UPDATE core.assets SET current_project_id = ? WHERE id = ?', toProjectId, aid);
  await db.run(
    'INSERT INTO asset_moves (asset_id, move_date, from_project_id, to_project_id, to_site_id, moved_by, note) VALUES (?, ?, ?, ?, ?, ?, ?)',
    aid, moveDate, asset.current_project_id || null, toProjectId, toSiteId, user ? user.id : null, body.note || body.reason || null
  );
  return safeGet(db, 'SELECT * FROM assets WHERE id = ?', aid);
}

async function operationsGlance() {
  const db = coreDb();
  const today = new Date().toISOString().slice(0, 10);
  const workshops = await safeAll(db, 'SELECT id, code, name, active FROM workshops ORDER BY id ASC');
  const rows = workshops.map((w) => ({
    ...w,
    workshop_id: Number(w.id),
    open_jobs: 0,
    machines_down: 0,
    waiting_parts: 0,
    approvals: 0,
    present: 0,
    unsigned_days: 0,
    cost_month: 0,
    pending_requests: 0,
    low_stock: 0,
  }));
  return {
    date: today,
    month: today.slice(0, 7),
    attendance: false,
    rows,
    workshops: rows,
    generated_at: new Date().toISOString(),
  };
}

async function operationsGlanceDetail(wsId, what) {
  return { workshop_id: Number(wsId), what: String(what || ''), items: [] };
}

async function operationsHandovers(user, days = 30) {
  const db = await workshopDb(user);
  return safeAll(db, `
    SELECT j.id, j.job_no, j.status, CAST(j.completed_at AS TEXT) AS completed_at,
           a.code AS asset_code, a.registration AS asset_reg, p.name AS project_name
      FROM job_cards j
      LEFT JOIN assets a ON a.id = j.asset_id
      LEFT JOIN projects p ON p.id = j.project_id
     WHERE j.completed_at IS NOT NULL
     ORDER BY j.completed_at DESC
     LIMIT 100
  `);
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
  const txns = await safeAll(db, 'SELECT * FROM general_item_txns WHERE store_item_id = ? ORDER BY id DESC LIMIT 100', Number(id));
  return { ...item, transactions: txns };
}

async function generalStockSummary(user) {
  const db = await workshopDb(user);
  const row = await safeGet(db, `
    SELECT COUNT(*)::int AS total_items,
           COUNT(DISTINCT NULLIF(TRIM(COALESCE(category, '')), ''))::int AS categories,
           COALESCE(SUM(COALESCE(balance, 0)), 0) AS total_qty,
           ROUND(COALESCE(SUM(COALESCE(balance, 0) * COALESCE(unit_cost, 0)), 0)::numeric, 2) AS total_value,
           COALESCE(SUM(CASE WHEN COALESCE(balance, 0) <= COALESCE(min_stock, 0) AND COALESCE(min_stock, 0) > 0 THEN 1 ELSE 0 END), 0)::int AS low_stock_count
      FROM store_items
  `) || {};
  return {
    total_items: Number(row.total_items || 0),
    categories: Number(row.categories || 0),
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
  const rows = term
    ? await safeAll(db, 'SELECT id, item_no AS item_code, item_no, name, category, unit, unit_cost AS unit_price, unit_cost, balance FROM store_items WHERE name ILIKE ? OR COALESCE(item_no,\'\') ILIKE ? OR COALESCE(part_number,\'\') ILIKE ? ORDER BY name ASC LIMIT 40', `%${term}%`, `%${term}%`, `%${term}%`)
    : await safeAll(db, 'SELECT id, item_no AS item_code, item_no, name, category, unit, unit_cost AS unit_price, unit_cost, balance FROM store_items ORDER BY name ASC LIMIT 40');
  const grouped = {};
  for (const r of rows) {
    const cat = r.category || 'General';
    if (!grouped[cat]) grouped[cat] = [];
    grouped[cat].push(r);
  }
  return grouped;
}

async function createGeneralStockItem(user, body = {}) {
  const rawWs = await rawWorkshopDb(user);
  const s = rawWs.schema;
  const openingQty = Math.max(0, Number(body.balance || 0));
  const unitCost = Number(body.unit_cost ?? body.unit_price ?? 0);
  const minStock = Number(body.min_stock ?? body.min_level ?? 0);

  return rawWs.withTransaction(async (txDb) => {
    const item = await txDb.get(
      `INSERT INTO ${s}.store_items (item_no, name, category, unit, unit_cost, balance, min_stock, is_general)
       VALUES (?, ?, ?, ?, ?, ?, ?, TRUE)
       RETURNING *`,
      [
        body.item_no || body.item_code || null, String(body.name || '').trim(), body.category || null,
        body.unit || 'pcs', unitCost, openingQty, minStock,
      ]
    );
    const coreTx = txDb.withSchema('core');
    const physId = await StockCountService.resolvePhysicalStoreId(
      coreTx,
      body.physical_store_id || body.store_location_id,
      (user && (user.activeWorkshopId || user.workshop_id)) || null,
      user && (user.activeStoreId || user.store_location_id)
    );
    const loc = physId ? await coreTx.get('SELECT * FROM core.store_locations WHERE id = ?', [physId]) : null;
    const txRepo = {
      client: 'postgres',
      schema: s,
      coreDb: () => coreTx,
      get: (sql, ...args) => txDb.get(sql.replace(/\b(store_items)\b/g, `${s}.$1`), args),
      all: (sql, ...args) => txDb.all(sql.replace(/\b(store_items)\b/g, `${s}.$1`), args),
      run: (sql, ...args) => txDb.run(sql.replace(/\b(store_items)\b/g, `${s}.$1`), args),
    };
    const stockItem = await IssueService.provisionStoreItemOpening(txRepo, { user }, loc, item, openingQty);
    if (stockItem) item.stock_item_id = stockItem.id;
    return item;
  });
}

// ===========================================================================
// 4. RUNNING CHARTS
// ===========================================================================
async function runningChartsMeta(user) {
  const db = await workshopDb(user);
  const [projects, standard_rates, assets, imports] = await Promise.all([
    safeAll(db, 'SELECT id, code, name FROM projects WHERE COALESCE(active, TRUE) = TRUE ORDER BY name'),
    safeAll(db, 'SELECT * FROM core.standard_fuel_rates ORDER BY id ASC'),
    safeAll(db, 'SELECT id, code, registration, ec_code, type, category FROM assets ORDER BY code'),
    safeAll(db, 'SELECT * FROM core.running_chart_imports ORDER BY id DESC LIMIT 50'),
  ]);
  return {
    active_project_id: (user && user.activeProjectId) || null,
    is_all_sites: Boolean(!user || user.isAllSitesMode || (user.roles && user.roles.includes('admin'))),
    projects,
    standard_rates,
    assets,
    imports,
  };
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
  const [entries, imports] = await Promise.all([
    safeAll(db, `
      SELECT rc.*, a.code AS asset_code, a.registration AS asset_registration, p.name AS project_name
        FROM core.running_chart_entries rc
        LEFT JOIN core.assets a ON a.id = rc.asset_id
        LEFT JOIN core.projects p ON p.id = rc.project_id
        ${w}
       ORDER BY rc.id DESC
       LIMIT 500
    `, ...params),
    safeAll(db, 'SELECT * FROM core.running_chart_imports ORDER BY id DESC LIMIT 30'),
  ]);
  return { entries, imports, summaries: [], service_hints: [], total: entries.length };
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
  const fcc = require('./fleetCostCorePostgres');
  const month = (query.month && /^\d{4}-\d{2}$/.test(String(query.month).trim()))
    ? String(query.month).trim()
    : new Date().toISOString().slice(0, 7);
  const yr = Number(month.slice(0, 4));
  const mo = Number(month.slice(5, 7));
  const daysInMonth = new Date(yr, mo, 0).getDate() || 30;
  const fromDate = `${month}-01`;
  const toDate = `${month}-${String(daysInMonth).padStart(2, '0')}`;
  const rawPid = query.project_id ?? query.projectId ?? query.site_id;
  let filterPid = (rawPid !== undefined && rawPid !== null && String(rawPid).trim() !== '') ? Number(rawPid) : null;
  if (!filterPid && user && !user.isAllSitesMode && user.activeProjectId) {
    filterPid = Number(user.activeProjectId);
  }
  if (filterPid != null && (!Number.isInteger(filterPid) || filterPid <= 0)) filterPid = null;

  const data = await fcc.loadPeriodFinancials(user, {
    fromDate,
    toDate,
    fromYm: month,
    toYm: month,
    projectId: filterPid,
    includeDraftBills: true,
  });

  const projById = new Map(data.projects.map((p) => [Number(p.id), p]));
  const selectedProject = filterPid != null ? (projById.get(filterPid) || null) : null;

  const summaryRows = [];
  let fleetRevenue = 0;
  let fleetRepair = 0;
  let fleetService = 0;
  let fleetDiesel = 0;
  let fleetDieselLitres = 0;
  let fleetDriverOther = 0;
  let fleetHydraulicHose = 0;
  let fleetHydraulicVerified = 0;

  for (const a of data.assets) {
    const aid = Number(a.id);
    if (filterPid != null && Number(a.current_project_id || 0) !== filterPid && !data.txAssetIds.has(aid)) continue;
    const acc = data.byAsset.get(aid) || data.emptyAcc();
    const hiringRevenue = r2(acc.rental_rev_rs + acc.direct_rev_rs);
    const effectiveParts = acc.parts_rs > 0 ? acc.parts_rs : acc.issues_rs;
    const serviceCost = r2(acc.service_rs);
    const workshopRepair = data.costing_source === 'canonical'
      ? money.add(acc.labour_rs, effectiveParts, acc.oil_rs, acc.external_rs, acc.ccom_rs, acc.other_job_rs || 0, serviceCost, acc.tb_rs || 0)
      : r2(acc.labour_rs + effectiveParts + acc.oil_rs + acc.external_rs + acc.ccom_rs + serviceCost);
    const hydBilled = r2(acc.hyd_billed_rs);
    const hydVerified = r2(acc.hyd_verified_rs);
    const hydPending = r2(acc.hyd_pending_rs);
    const repairCost = r2(workshopRepair + hydVerified);
    const dieselLitres = r2(acc.fuel_litres);
    const dieselCost = r2(acc.fuel_cost_rs);
    const driverOtherCost = r2(acc.driver_rs);

    const totalExpenses = r2(repairCost + dieselCost + driverOtherCost);
    const netProfit = r2(hiringRevenue - totalExpenses);
    const profitMarginPct = hiringRevenue > 0
      ? Math.round((netProfit / hiringRevenue) * 1000) / 10
      : (totalExpenses > 0 ? -100 : 0);

    fleetRevenue += hiringRevenue;
    fleetRepair += repairCost;
    fleetService += serviceCost;
    fleetDiesel += dieselCost;
    fleetDieselLitres += dieselLitres;
    fleetDriverOther += driverOtherCost;
    fleetHydraulicHose += hydBilled;
    fleetHydraulicVerified += hydVerified;

    const isCurrentAtFilterSite = filterPid == null ? true : Number(a.current_project_id || 0) === filterPid;
    const siteAssignmentStatus = filterPid == null ? 'ALL' : (isCurrentAtFilterSite ? 'CURRENT' : 'TRANSFERRED_OUT');

    summaryRows.push({
      id: aid,
      asset_id: aid,
      code: a.code || a.ec_code || '',
      registration: a.registration || '',
      ec_code: a.ec_code || '',
      category: a.category || a.type || '',
      brand: a.brand || '',
      model: a.model_no || a.type || '',
      project_name: filterPid != null ? (selectedProject ? selectedProject.name : `Project #${filterPid}`) : (a.current_project_name || a.home_project_name || 'Unassigned'),
      current_project_id: a.current_project_id ? Number(a.current_project_id) : null,
      current_project_name: a.current_project_name || a.home_project_name || 'Unassigned',
      site_assignment_status: siteAssignmentStatus,
      is_transferred_out: siteAssignmentStatus === 'TRANSFERRED_OUT',
      hiring_revenue: hiringRevenue,
      repair_cost: repairCost,
      maintenance_cost: repairCost,
      service_cost: serviceCost,
      hydraulic_hose_cost: hydBilled,
      hydraulic_hose_verified_cost: hydVerified,
      hydraulic_hose_pending_cost: hydPending,
      hydraulic_hose_count: Number(acc.hyd_count || 0),
      diesel_cost: dieselCost,
      diesel_litres: dieselLitres,
      driver_other_cost: driverOtherCost,
      driver_other_costs: driverOtherCost,
      total_expenses: totalExpenses,
      net_profit: netProfit,
      margin_percent: profitMarginPct,
      profit_margin_percent: profitMarginPct,
      breakdown_days: 0,
      lost_hire_revenue: 0,
      total_breakdown_impact: repairCost,
      availability_percent: 100,
    });
  }

  summaryRows.sort((a, b) => (b.net_profit - a.net_profit) || (b.total_expenses - a.total_expenses));

  const fleetExpenses = r2(fleetRepair + fleetDiesel + fleetDriverOther);
  const fleetNetProfit = r2(fleetRevenue - fleetExpenses);
  const fleetMargin = fleetRevenue > 0 ? Math.round((fleetNetProfit / fleetRevenue) * 1000) / 10 : 0;

  const totals = {
    total_hiring_revenue: r2(fleetRevenue),
    total_repair_cost: r2(fleetRepair),
    total_service_cost: r2(fleetService),
    total_hydraulic_hose_cost: r2(fleetHydraulicHose),
    total_hydraulic_hose_verified_cost: r2(fleetHydraulicVerified),
    total_diesel_cost: r2(fleetDiesel),
    total_diesel_litres: r2(fleetDieselLitres),
    total_driver_other_cost: r2(fleetDriverOther),
    total_driver_other_costs: r2(fleetDriverOther),
    total_expenses: fleetExpenses,
    total_net_profit: fleetNetProfit,
    fleet_profit_margin_percent: fleetMargin,
    total_breakdown_days: 0,
    total_lost_hire_revenue: 0,
    total_breakdown_impact: r2(fleetRepair),
    fleet_availability_percent: 100,
  };

  return {
    ...(data.costing_source === 'canonical' ? { costing_source: 'canonical' } : {}),
    month,
    project_id: filterPid,
    project_name: selectedProject ? selectedProject.name : null,
    current_assets_count: summaryRows.filter((r) => !r.is_transferred_out).length,
    transferred_out_assets_count: summaryRows.filter((r) => r.is_transferred_out).length,
    totals,
    summary: { ...totals, total_vehicles: summaryRows.length, total_maintenance_cost: totals.total_repair_cost },
    vehicles: summaryRows,
  };
}

async function listHiringRevenue(user, query = {}) {
  const db = await workshopDb(user);
  const where = [];
  const params = [];
  if (query.asset_id) { where.push('r.asset_id = ?'); params.push(Number(query.asset_id)); }
  if (query.project_id) { where.push('r.project_id = ?'); params.push(Number(query.project_id)); }
  if (query.month && /^\d{4}-\d{2}$/.test(String(query.month))) {
    where.push('LEFT(CAST(r.month AS TEXT), 7) = ?');
    params.push(String(query.month));
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const billWhere = ["fb.status != 'VOID'"];
  const billParams = [];
  if (query.asset_id) { billWhere.push('fb.asset_id = ?'); billParams.push(Number(query.asset_id)); }
  if (query.project_id) { billWhere.push('fb.project_id = ?'); billParams.push(Number(query.project_id)); }
  if (query.month && /^\d{4}-\d{2}$/.test(String(query.month))) {
    billWhere.push('fb.period_key = ?');
    billParams.push(String(query.month));
  }
  const [directRows, billRows] = await Promise.all([
    safeAll(db, `
      SELECT r.*,
             r.date AS revenue_date,
             UPPER(COALESCE(r.hire_type, 'HOURLY')) AS rate_type,
             r.quantity AS hours_or_days,
             r.hire_rate AS rate,
             a.code AS asset_code, a.registration AS asset_reg, p.name AS project_name,
             u.full_name AS created_by_name
        FROM core.vehicle_hiring_revenue r
        LEFT JOIN core.assets a ON a.id = r.asset_id
        LEFT JOIN core.projects p ON p.id = r.project_id
        LEFT JOIN core.users u ON u.id = r.created_by
        ${w}
       ORDER BY r.date DESC, r.id DESC
       LIMIT 500
    `, ...params),
    safeAll(db, `
      SELECT fb.id, fb.asset_id,
             COALESCE(CAST(fb.issued_date AS TEXT), fb.period_end, fb.period_start) AS date,
             COALESCE(CAST(fb.issued_date AS TEXT), fb.period_end, fb.period_start) AS revenue_date,
             fb.period_key AS month,
             fb.project_id,
             COALESCE(fb.rate_basis, 'MONTHLY') AS hire_type,
             UPPER(COALESCE(fb.rate_basis, 'MONTHLY')) AS rate_type,
             COALESCE(fb.billable_units, 1) AS quantity,
             COALESCE(fb.billable_units, 1) AS hours_or_days,
             ROUND(COALESCE(fb.rate_cents, 0) / 100.0, 2) AS hire_rate,
             ROUND(COALESCE(fb.rate_cents, 0) / 100.0, 2) AS rate,
             ROUND(COALESCE(fb.rental_amount_cents, fb.grand_total_cents, 0) / 100.0, 2) AS total_revenue,
             fb.invoice_number AS invoice_no,
             COALESCE(fb.notes, 'Hire Bill ' || fb.invoice_number) AS notes,
             a.code AS asset_code, a.registration AS asset_reg,
             COALESCE(fb.project_name, p.name) AS project_name,
             'fleet_bill' AS source
        FROM core.fleet_bills fb
        LEFT JOIN core.assets a ON a.id = fb.asset_id
        LEFT JOIN core.projects p ON p.id = fb.project_id
       WHERE ${billWhere.join(' AND ')}
       ORDER BY fb.id DESC
       LIMIT 500
    `, ...billParams),
  ]);
  const combined = [...directRows, ...billRows];
  return { rows: combined, items: combined };
}

async function vehicleCostingSingleVehicle(user, query = {}) {
  const db = await workshopDb(user);
  const raw = query.asset_id;
  const month = (query.month && /^\d{4}-\d{2}$/.test(String(query.month)))
    ? String(query.month)
    : new Date().toISOString().slice(0, 7);
  let asset = null;
  const asNum = Number(raw);
  if (Number.isInteger(asNum) && asNum > 0) {
    asset = await safeGet(db, `
      SELECT a.*, p.name AS project_name
        FROM core.assets a
        LEFT JOIN core.projects p ON p.id = COALESCE(a.current_project_id, a.home_project_id)
       WHERE a.id = ?
    `, asNum);
  }
  if (!asset && raw) {
    const str = String(raw).trim();
    asset = await safeGet(db, `
      SELECT a.*, p.name AS project_name
        FROM core.assets a
        LEFT JOIN core.projects p ON p.id = COALESCE(a.current_project_id, a.home_project_id)
       WHERE UPPER(a.code) = UPPER(?) OR UPPER(COALESCE(a.registration,'')) = UPPER(?) OR UPPER(COALESCE(a.ec_code,'')) = UPPER(?)
       LIMIT 1
    `, str, str, str);
  }
  if (!asset) {
    const err = new Error('Vehicle/Asset not found');
    err.status = raw ? 404 : 400;
    throw err;
  }
  const assetId = Number(asset.id);
  const hydConn = require('../../hydraulic/db');
  const safeHyd = async (sql, params = []) => {
    try { return (await hydConn.query(sql, params)) || []; } catch (_) { return []; }
  };

  const [
    directRevenueLines,
    billingLines,
    storeIssues,
    jobParts,
    jobLabour,
    serviceOils,
    serviceFilters,
    fuelIssues,
    driverCostLines,
    hydInvoices,
  ] = await Promise.all([
    safeAll(db, `
      SELECT vhr.*, p.name AS project_name, u.full_name AS created_by_name
        FROM core.vehicle_hiring_revenue vhr
        LEFT JOIN core.projects p ON p.id = vhr.project_id
        LEFT JOIN core.users u ON u.id = vhr.created_by
       WHERE vhr.asset_id = ? AND LEFT(CAST(vhr.month AS TEXT), 7) = ?
       ORDER BY vhr.date DESC, vhr.id DESC
    `, assetId, month),
    safeAll(db, `
      SELECT id, invoice_number AS bill_no, period_start, period_end, project_name,
             rate_basis, billable_units AS hours_or_days,
             ROUND(COALESCE(rate_cents, 0) / 100.0, 2) AS rate,
             ROUND(COALESCE(rental_amount_cents, 0) / 100.0, 2) AS base_amount,
             ROUND(COALESCE(grand_total_cents, rental_amount_cents, 0) / 100.0, 2) AS net_amount
        FROM core.fleet_bills
       WHERE asset_id = ? AND period_key = ? AND status != 'VOID'
    `, assetId, month),
    safeAll(db, `
      SELECT i.id, i.min_no, i.min_no AS slip_no, i.issue_date, i.issue_date AS date,
             i.mrn_line_id,
             i.description, i.description AS item_name, i.qty, i.qty AS quantity, i.unit,
             COALESCE(i.unit_price, 0)::double precision AS unit_price,
             ROUND((COALESCE(i.qty, 0) * COALESCE(i.unit_price, 0))::numeric, 2) AS total_cost,
             COALESCE(i.received_by, i.issued_by, '') AS recipient_name,
             COALESCE(i.received_by, i.issued_by, '') AS recipient,
             i.purpose, i.issued_by
        FROM issues i
       WHERE i.asset_id = ? AND i.service_id IS NULL AND LEFT(CAST(i.issue_date AS TEXT), 7) = ?
         AND COALESCE(i.voided, FALSE) IS NOT TRUE
       ORDER BY i.issue_date DESC, i.id DESC
    `, assetId, month),
    safeAll(db, `
      SELECT jp.id, jp.source_type, jp.source_id, jp.mrn_line_id,
             jc.job_no, jp.description, jp.qty,
             COALESCE(jp.unit_price, 0)::double precision AS unit_cost,
             ROUND((COALESCE(jp.qty, 0) * COALESCE(jp.unit_price, 0))::numeric, 2) AS total_cost,
             jc.status AS job_status
        FROM job_parts jp
        JOIN job_cards jc ON jc.id = jp.job_id
       WHERE jc.asset_id = ?
         AND LEFT(COALESCE(CAST(jc.completed_at AS TEXT), CAST(jc.started_at AS TEXT), CAST(jc.closed_at AS TEXT), CAST(jc.requested_at AS TEXT), CAST(jc.created_at AS TEXT), ''), 7) = ?
       ORDER BY jp.id DESC
    `, assetId, month),
    safeAll(db, `
      SELECT jl.id, jc.job_no, jl.mechanic AS mechanic_name, jl.hours,
             COALESCE(jl.rate, 0)::double precision AS hourly_rate,
             ROUND(COALESCE(jl.amount, COALESCE(jl.hours, 0) * COALESCE(jl.rate, 0))::numeric, 2) AS total_cost
        FROM job_labour jl
        JOIN job_cards jc ON jc.id = jl.job_id
       WHERE jc.asset_id = ?
         AND LEFT(COALESCE(CAST(jl.work_date AS TEXT), CAST(jc.completed_at AS TEXT), CAST(jc.started_at AS TEXT), CAST(jc.closed_at AS TEXT), CAST(jc.requested_at AS TEXT), CAST(jc.created_at AS TEXT), ''), 7) = ?
       ORDER BY jl.id DESC
    `, assetId, month),
    safeAll(db, `
      SELECT so.id, sj.service_date, sj.service_type, so.oil_name, so.oil_type, so.qty, so.price,
             ROUND(COALESCE(so.price, 0)::numeric, 2) AS total_cost
        FROM service_oils so
        JOIN service_jobs sj ON sj.id = so.service_id
       WHERE sj.asset_id = ? AND COALESCE(sj.status, 'ACTIVE') <> 'VOIDED' AND LEFT(CAST(sj.service_date AS TEXT), 7) = ?
    `, assetId, month),
    safeAll(db, `
      SELECT sf.id, sj.service_date, sj.service_type, sf.filter_no, sf.category, sf.qty,
             COALESCE(NULLIF(sf.price, 0), fp.unit_price, 0)::double precision AS price,
             ROUND((COALESCE(sf.qty, 1) * COALESCE(NULLIF(sf.price, 0), fp.unit_price, 0))::numeric, 2) AS total_cost
        FROM service_filters sf
        JOIN service_jobs sj ON sj.id = sf.service_id
        LEFT JOIN core.filter_prices fp ON fp.filter_no_norm = sf.filter_no_norm
       WHERE sj.asset_id = ? AND COALESCE(sj.status, 'ACTIVE') <> 'VOIDED' AND LEFT(CAST(sj.service_date AS TEXT), 7) = ?
    `, assetId, month),
    safeAll(db, `
      SELECT fi.id, fi.issue_no, fi.issue_date,
             COALESCE(fi.fuel_type, fi.fuel_kind, 'AUTO_DIESEL') AS fuel_kind,
             COALESCE(fi.litres, 0)::double precision AS litres,
             CASE
               WHEN COALESCE(fi.fuel_price_cents, 0) > 0 THEN ROUND(fi.fuel_price_cents / 100.0, 2)
               WHEN COALESCE(fi.price_per_litre_cents, 0) > 0 THEN ROUND(fi.price_per_litre_cents / 100.0, 2)
               ELSE COALESCE(fi.unit_price, 0)
             END AS unit_price,
             CASE
               WHEN COALESCE(fi.total_cost_cents, 0) > 0 THEN ROUND(fi.total_cost_cents / 100.0, 2)
               WHEN COALESCE(fi.cost_cents, 0) > 0 THEN ROUND(fi.cost_cents / 100.0, 2)
               WHEN COALESCE(fi.total_price, 0) > 0 THEN fi.total_price
               ELSE ROUND((COALESCE(fi.litres, 0) * COALESCE(NULLIF(fi.fuel_price_cents, 0), NULLIF(fi.price_per_litre_cents, 0), 0) / 100.0)::numeric, 2)
             END AS total_price,
             fi.meter_reading,
             COALESCE(fi.driver_name, fi.recipient_name) AS recipient_name,
             COALESCE(fi.station_name, fi.source, 'Bowser') AS source,
             COALESCE(ft.name, fi.station_name, 'Bowser') AS tank_name,
             COALESCE(ft.name, fi.station_name, 'Bowser') AS bulk_tank_name,
             u.full_name AS issued_by_name
        FROM core.fuel_issues fi
        LEFT JOIN core.fuel_tanks ft ON CAST(ft.id AS TEXT) = CAST(COALESCE(fi.source_tank_id, fi.bulk_tank_id) AS TEXT)
        LEFT JOIN core.users u ON u.id = fi.issued_by
       WHERE fi.asset_id = ? AND LEFT(CAST(fi.issue_date AS TEXT), 7) = ?
         AND COALESCE(fi.is_voided, FALSE) IS NOT TRUE
         AND COALESCE(fi.voided, FALSE) IS NOT TRUE
       ORDER BY fi.issue_date DESC, fi.id DESC
    `, assetId, month),
    safeAll(db, `
      SELECT vdoc.*, p.name AS project_name, u.full_name AS created_by_name
        FROM core.vehicle_driver_other_costs vdoc
        LEFT JOIN core.projects p ON p.id = vdoc.project_id
        LEFT JOIN core.users u ON u.id = vdoc.created_by
       WHERE vdoc.asset_id = ? AND LEFT(CAST(vdoc.month AS TEXT), 7) = ?
       ORDER BY vdoc.date DESC, vdoc.id DESC
    `, assetId, month),
    safeHyd(`
      SELECT i.InvoiceID, i.InvoiceNo, i.InvoiceDate, i.GrandTotal, i.W1CostStatus, i.W1CostBasisAmount,
             m.Code AS MachineCode, m.Name AS MachineName
        FROM Invoices i
        JOIN Machines m ON m.MachineID = i.MachineID
       WHERE m.W1AssetID = ? AND COALESCE(i.IsInternal, 0) = 1 AND COALESCE(i.Status, '') = 'Finalized'
         AND SUBSTR(i.InvoiceDate, 1, 7) = ?
       ORDER BY i.InvoiceDate DESC
    `, [assetId, month]),
  ]);

  const directRevenueTotal = r2(directRevenueLines.reduce((s, r) => s + Number(r.total_revenue || 0), 0));
  const billingRevenueTotal = r2(billingLines.reduce((s, r) => s + Number(r.net_amount || r.base_amount || 0), 0));
  const totalHiringRevenue = r2(directRevenueTotal + billingRevenueTotal);

  const storeIssueIds = new Set(storeIssues.map((r) => Number(r.id)).filter(Boolean));
  const storeIssueMrnLines = new Set(storeIssues.map((r) => Number(r.mrn_line_id)).filter(Boolean));
  const nonDupJobParts = jobParts.filter((jp) => {
    if (jp.source_type === 'issue' && jp.source_id != null && storeIssueIds.has(Number(jp.source_id))) return false;
    if (jp.source_type === 'grn' && jp.mrn_line_id != null && storeIssueMrnLines.has(Number(jp.mrn_line_id))) return false;
    return true;
  });
  const storeIssuesTotal = r2(storeIssues.reduce((s, r) => s + Number(r.total_cost || 0), 0));
  const jobPartsTotal = r2(nonDupJobParts.reduce((s, r) => s + Number(r.total_cost || 0), 0));
  const jobLabourTotal = r2(jobLabour.reduce((s, r) => s + Number(r.total_cost || 0), 0));
  const serviceMaintenanceTotal = r2(
    serviceOils.reduce((s, r) => s + Number(r.total_cost || 0), 0)
    + serviceFilters.reduce((s, r) => s + Number(r.total_cost || 0), 0)
  );
  const workshopRepairCost = r2(storeIssuesTotal + jobPartsTotal + jobLabourTotal + serviceMaintenanceTotal);
  const totalDieselLitres = r2(fuelIssues.reduce((s, r) => s + Number(r.litres || 0), 0));
  const totalDieselCost = r2(fuelIssues.reduce((s, r) => s + Number(r.total_price || 0), 0));
  const totalDriverSalary = r2(driverCostLines.reduce((s, r) => s + Number(r.driver_salary || 0), 0));
  const totalBataOt = r2(driverCostLines.reduce((s, r) => s + Number(r.bata_ot || 0), 0));
  const totalOtherExpenses = r2(driverCostLines.reduce((s, r) => s + Number(r.other_expenses || 0), 0));
  const totalDriverOtherCosts = r2(driverCostLines.reduce((s, r) => s + Number(r.amount || (Number(r.driver_salary || 0) + Number(r.bata_ot || 0) + Number(r.other_expenses || 0))), 0));

  let hydTotal = 0, hydVerified = 0, hydVerifiedCnt = 0, hydPending = 0, hydPendingCnt = 0, hydExcluded = 0, hydExcludedCnt = 0;
  const formattedHyd = hydInvoices.map((hi) => {
    const gt = Number(hi.GrandTotal || 0);
    const st = String(hi.W1CostStatus || 'PENDING_REVIEW').toUpperCase();
    const basis = Number(hi.W1CostBasisAmount || gt);
    hydTotal += gt;
    if (['INCLUDE_OUR_COST', 'INCLUDE_BILLED', 'VERIFIED', 'INCLUDED', 'APPROVED'].includes(st)) {
      hydVerified += basis;
      hydVerifiedCnt++;
    } else if (['EXCLUDE_DUPLICATE', 'SHOP_OVERHEAD', 'EXCLUDED'].includes(st)) {
      hydExcluded += gt;
      hydExcludedCnt++;
    } else {
      hydPending += gt;
      hydPendingCnt++;
    }
    return {
      invoice_id: hi.InvoiceID,
      invoice_no: hi.InvoiceNo,
      invoice_date: hi.InvoiceDate,
      billed_total: r2(gt),
      cost_basis: r2(basis),
      w1_cost_status: st,
    };
  });
  const hydraulicHose = {
    count: formattedHyd.length,
    total: r2(hydTotal),
    our_cost_total: r2(hydVerified),
    outside_market_total: r2(hydTotal),
    market_savings: 0,
    verified_count: hydVerifiedCnt,
    verified_total: r2(hydVerified),
    pending_count: hydPendingCnt,
    pending_total: r2(hydPending),
    excluded_count: hydExcludedCnt,
    excluded_total: r2(hydExcluded),
    included_in_total_repair_cost: hydVerified > 0,
    double_count_warning: false,
    potential_overlaps: [],
    invoices: formattedHyd,
  };

  const useCanonical = CanonicalCostingService.isCanonicalCostingEnabled();
  let canonicalVmc = null;
  if (useCanonical) {
    const [yrNum, moNum] = month.split('-').map(Number);
    const vmcOut = await CanonicalCostingService.getVehicleMonthlyCosts(rawCoreDb(), {
      schemas: 'all',
      assetId,
      year: yrNum,
      month: moNum,
    });
    canonicalVmc = vmcOut.rows[0] || {
      fuel_cost: 0, oil_cost: 0, filter_cost: 0, battery_cost: 0, parts_cost: 0,
      labour_cost: 0, service_cost: 0, tyre_cost: 0, external_cost: 0, general_cost: 0,
      other_cost: 0, total_cost: 0,
    };
  }

  const effectiveWorkshopRepairCost = useCanonical
    ? money.fromCents(money.toCents(canonicalVmc.total_cost) - money.toCents(canonicalVmc.fuel_cost))
    : workshopRepairCost;
  const effectiveDieselCost = useCanonical ? money.round(canonicalVmc.fuel_cost) : totalDieselCost;
  const combinedRepairCost = money.add(effectiveWorkshopRepairCost, hydraulicHose.verified_total);
  const totalExpenses = money.add(combinedRepairCost, effectiveDieselCost, totalDriverOtherCosts);
  const netProfit = money.add(totalHiringRevenue, -totalExpenses);
  const profitMarginPct = totalHiringRevenue > 0 ? Math.round((netProfit / totalHiringRevenue) * 1000) / 10 : 0;

  return {
    ...(useCanonical ? { costing_source: 'canonical', canonical_vmc: canonicalVmc } : {}),
    asset: {
      id: asset.id,
      code: asset.code,
      registration: asset.registration,
      ec_code: asset.ec_code,
      category: asset.category || asset.type,
      brand: asset.brand || asset.make,
      model: asset.model_no || asset.type,
      meter_type: asset.meter_type || 'HOURS',
      current_hours: Number(asset.current_hours || asset.running_hours || 0),
      project_name: asset.project_name,
    },
    month,
    summary: {
      hiring_revenue: totalHiringRevenue,
      monthly_hiring_revenue: totalHiringRevenue,
      workshop_repair_cost: effectiveWorkshopRepairCost,
      repair_cost: combinedRepairCost,
      monthly_vehicle_repair_cost: combinedRepairCost,
      hydraulic_hose_cost: hydraulicHose.total,
      hydraulic_hose_verified_cost: hydraulicHose.verified_total,
      hydraulic_hose_pending_cost: hydraulicHose.pending_total,
      hydraulic_hose_excluded_cost: hydraulicHose.excluded_total,
      hydraulic_hose_our_cost: hydraulicHose.our_cost_total,
      hydraulic_hose_savings: hydraulicHose.market_savings,
      hydraulic_hose_included_in_repair: hydraulicHose.included_in_total_repair_cost,
      hydraulic_hose_overlap_warning: false,
      diesel_cost: effectiveDieselCost,
      monthly_diesel_cost: effectiveDieselCost,
      diesel_litres: totalDieselLitres,
      monthly_diesel_litres: totalDieselLitres,
      driver_other_cost: totalDriverOtherCosts,
      monthly_driver_other_costs: totalDriverOtherCosts,
      total_expenses: totalExpenses,
      net_profit: netProfit,
      final_net_profit: netProfit,
      profit_margin_percent: profitMarginPct,
      is_profitable: netProfit >= 0,
      breakdown_days: 0,
      lost_hire_revenue: 0,
      total_breakdown_impact: combinedRepairCost,
      availability_percent: 100,
    },
    breakdown: {
      hiring_revenue: { total: totalHiringRevenue, direct_revenue_lines: directRevenueLines, billing_lines: billingLines },
      repair_costs: {
        total: effectiveWorkshopRepairCost,
        store_issues_subtotal: useCanonical ? money.add(canonicalVmc.parts_cost, canonicalVmc.general_cost, canonicalVmc.filter_cost) : storeIssuesTotal,
        job_parts_subtotal: useCanonical ? money.add(canonicalVmc.external_cost, canonicalVmc.other_cost) : jobPartsTotal,
        job_labour_subtotal: useCanonical ? canonicalVmc.labour_cost : jobLabourTotal,
        service_maintenance_subtotal: useCanonical ? money.add(canonicalVmc.service_cost, canonicalVmc.oil_cost, canonicalVmc.tyre_cost, canonicalVmc.battery_cost) : serviceMaintenanceTotal,
        store_issues: storeIssues,
        job_parts: jobParts,
        job_labour: jobLabour,
        service_oils: serviceOils,
        service_filters: serviceFilters,
      },
      hydraulic_hose: hydraulicHose,
      diesel_costs: { total_cost: effectiveDieselCost, total_litres: totalDieselLitres, issues: fuelIssues },
      driver_and_other_costs: {
        total: totalDriverOtherCosts,
        driver_salary_subtotal: totalDriverSalary,
        bata_ot_subtotal: totalBataOt,
        other_expenses_subtotal: totalOtherExpenses,
        lines: driverCostLines,
      },
      downtime: {
        breakdown_days: 0,
        lost_hire_revenue: 0,
        workshop_repair_cost: effectiveWorkshopRepairCost,
        total_breakdown_impact: combinedRepairCost,
        availability_percent: 100,
        records: [],
      },
    },
  };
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
  const rows = await safeAll(db, `
    SELECT d.*,
           d.date AS cost_date,
           COALESCE(d.description, '') AS notes,
           a.code AS asset_code, a.registration AS asset_reg,
           p.name AS project_name, u.full_name AS created_by_name
      FROM core.vehicle_driver_other_costs d
      LEFT JOIN core.assets a ON a.id = d.asset_id
      LEFT JOIN core.projects p ON p.id = d.project_id
      LEFT JOIN core.users u ON u.id = d.created_by
      ${w}
     ORDER BY d.date DESC, d.id DESC
     LIMIT 500
  `, ...params);
  return { rows, items: rows };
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
  const rows = await safeAll(db, "SELECT key, value FROM core.settings WHERE key LIKE 'fabrication.%'");
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

async function saveFabricationSettings(body = {}) {
  const db = coreDb();
  for (const [k, v] of Object.entries(body || {})) {
    const key = k.startsWith('fabrication.') ? k : `fabrication.${k}`;
    await db.run(
      'INSERT INTO core.settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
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
  const [sheet, adjustments] = await Promise.all([
    safeGet(db, 'SELECT * FROM fabrication_costing_sheets WHERE job_id = ? LIMIT 1', jid),
    safeAll(db, 'SELECT * FROM fabrication_costing_adjustments WHERE job_id = ? ORDER BY id DESC', jid),
  ]);
  return {
    job,
    sheet: sheet || null,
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
  vehicleCostingSingleVehicle,
  listHiringRevenue,
  listDriverCosts,
  listFabricationCategories,
  getFabricationSettings,
  saveFabricationSettings,
  getFabricationCosting,
  getFabricationSummary,
};
