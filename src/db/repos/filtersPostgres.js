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

const workshopDb = async (user) => wrapDb(await rawWorkshopDb(user));
const safeAll = async (db, sql, ...params) => { try { return (await db.all(sql, ...params)) || []; } catch (err) { rethrowIfPgSqlError(err); return []; } };
const safeGet = async (db, sql, ...params) => { try { return (await db.get(sql, ...params)) || null; } catch (err) { rethrowIfPgSqlError(err); return null; } };

const normKey = (v) => String(v || '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '');

async function reference(user) {
  const db = await workshopDb(user);
  const [categories, brands, assets, projects, stores] = await Promise.all([
    safeAll(db, 'SELECT DISTINCT category FROM core.filter_prices WHERE category IS NOT NULL ORDER BY category'),
    safeAll(db, 'SELECT DISTINCT brand FROM core.filter_xrefs WHERE brand IS NOT NULL ORDER BY brand'),
    safeAll(db, 'SELECT id, code, registration, ec_code, type, brand, current_project_id FROM assets ORDER BY code'),
    safeAll(db, 'SELECT id, code, name, location FROM projects WHERE COALESCE(active, TRUE) = TRUE ORDER BY name'),
    safeAll(db, 'SELECT id, code, name, store_type FROM store_locations WHERE COALESCE(active, TRUE) = TRUE ORDER BY name'),
  ]);
  return {
    categories: categories.map((r) => r.category),
    brands: brands.map((r) => r.brand),
    assets,
    projects,
    stores,
  };
}

async function resolveSite(user, assetId) {
  const db = await workshopDb(user);
  const row = await safeGet(db, `
    SELECT a.id AS asset_id, a.current_project_id AS project_id, p.name AS project_name
      FROM assets a
      LEFT JOIN projects p ON p.id = a.current_project_id
     WHERE a.id = ?
  `, Number(assetId));
  return row || { asset_id: Number(assetId), project_id: null, project_name: null };
}

async function stats(user) {
  const db = await workshopDb(user);
  const [svc, pr, xr, pend] = await Promise.all([
    safeGet(db, "SELECT COUNT(*) AS total, COALESCE(SUM(grand_total), 0) AS total_cost FROM service_jobs WHERE COALESCE(status, 'ACTIVE') <> 'VOIDED'"),
    safeGet(db, 'SELECT COUNT(*) AS total FROM core.filter_prices'),
    safeGet(db, 'SELECT COUNT(*) AS total FROM core.filter_xrefs'),
    safeGet(db, "SELECT COUNT(*) AS total FROM job_requests WHERE type = 'service' AND approval_status = 'approved' AND service_id IS NULL"),
  ]);
  return {
    services: Number((svc && svc.total) || 0),
    total_cost: Math.round(Number((svc && svc.total_cost) || 0) * 100) / 100,
    prices: Number((pr && pr.total) || 0),
    xrefs: Number((xr && xr.total) || 0),
    pending_requests: Number((pend && pend.total) || 0),
  };
}

async function listPrices(user, query = {}) {
  const db = await workshopDb(user);
  const where = [];
  const params = [];
  if (query.q && String(query.q).trim()) {
    const like = `%${String(query.q).trim()}%`;
    where.push('(filter_no ILIKE ? OR filter_no_norm ILIKE ? OR notes ILIKE ? OR category ILIKE ?)');
    params.push(like, like, like, like);
  }
  if (query.category && String(query.category).trim()) {
    where.push('category = ?');
    params.push(String(query.category).trim());
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return safeAll(db, `SELECT * FROM core.filter_prices ${w} ORDER BY filter_no ASC LIMIT 1000`, ...params);
}

async function listCategories(user) {
  const db = await workshopDb(user);
  const rows = await safeAll(db, 'SELECT DISTINCT category FROM filter_prices WHERE category IS NOT NULL AND TRIM(category) <> \'\' ORDER BY category');
  return rows.map((r) => r.category);
}

async function lookupPrice(user, filterNo) {
  const db = await workshopDb(user);
  const norm = normKey(filterNo);
  if (!norm) return null;
  return safeGet(db, 'SELECT * FROM filter_prices WHERE filter_no_norm = ? OR UPPER(filter_no) = UPPER(?) LIMIT 1', norm, String(filterNo).trim());
}

async function searchFilters(user, query = {}) {
  const db = await workshopDb(user);
  const q = String(query.q || '').trim();
  const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 200);
  if (!q) return safeAll(db, 'SELECT * FROM filter_prices ORDER BY filter_no ASC LIMIT ?', limit);
  const like = `%${q}%`;
  return safeAll(db, `
    SELECT * FROM core.filter_prices
     WHERE filter_no ILIKE ? OR filter_no_norm ILIKE ? OR notes ILIKE ? OR category ILIKE ?
     ORDER BY filter_no ASC
     LIMIT ?
  `, like, `%${normKey(q)}%`, like, like, limit);
}

async function stockContext(user) {
  const db = await workshopDb(user);
  const [stores, counts] = await Promise.all([
    safeAll(db, 'SELECT id, code, name, store_type, workshop_id FROM store_locations WHERE COALESCE(active, TRUE) = TRUE ORDER BY is_default DESC, name ASC'),
    safeGet(db, "SELECT COUNT(DISTINCT item_key) AS items, ROUND(COALESCE(SUM(qty), 0)::numeric, 2) AS total_qty FROM stock_moves WHERE section = 'filter'"),
  ]);
  return {
    stores,
    filter_items: Number((counts && counts.items) || 0),
    total_qty: Number((counts && counts.total_qty) || 0),
  };
}

async function stockSearch(user, query = {}) {
  const db = await workshopDb(user);
  const q = String(query.q || '').trim();
  const limit = Math.min(Math.max(Number(query.limit) || 60, 1), 200);
  const where = ["section = 'filter'"];
  const params = [];
  if (q) {
    const like = `%${q}%`;
    where.push('(item_key ILIKE ? OR item_name ILIKE ?)');
    params.push(like, like);
  }
  return safeAll(db, `
    SELECT item_key,
           MAX(item_name) AS item_name,
           ROUND(COALESCE(SUM(qty), 0)::numeric, 2) AS balance,
           ROUND(COALESCE(AVG(NULLIF(unit_price, 0)), 0)::numeric, 2) AS unit_price
      FROM stock_moves
     WHERE ${where.join(' AND ')}
     GROUP BY item_key
     ORDER BY MAX(item_name) ASC
     LIMIT ?
  `, ...params, limit);
}

async function savePrice(user, body = {}) {
  const db = await workshopDb(user);
  const filterNo = String(body.filter_no || '').trim();
  const norm = normKey(filterNo);
  if (!filterNo || !norm) throw Object.assign(new Error('filter_no is required'), { status: 400 });
  const existing = await safeGet(db, 'SELECT id FROM core.filter_prices WHERE filter_no_norm = ?', norm);
  if (existing) {
    await db.run(
      'UPDATE core.filter_prices SET filter_no = ?, category = ?, unit_price = ?, notes = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      filterNo, body.category || null, Number(body.unit_price || 0), body.notes || body.description || null, existing.id
    );
    return safeGet(db, 'SELECT * FROM core.filter_prices WHERE id = ?', existing.id);
  }
  return db.get(
    'INSERT INTO core.filter_prices (filter_no, filter_no_norm, category, unit_price, notes) VALUES (?, ?, ?, ?, ?) RETURNING *',
    filterNo, norm, body.category || null, Number(body.unit_price || 0), body.notes || body.description || null
  );
}

async function xrefBrands(user) {
  const db = await workshopDb(user);
  const rows = await safeAll(db, 'SELECT brand, COUNT(*)::int AS n FROM core.filter_xrefs WHERE brand IS NOT NULL AND TRIM(brand) <> \'\' GROUP BY brand ORDER BY n DESC, brand ASC');
  return rows;
}

async function xrefLookup(user, q) {
  const db = await workshopDb(user);
  const norm = normKey(q);
  if (!norm) return [];
  return safeAll(db, 'SELECT * FROM core.filter_xrefs WHERE part_number_norm = ? ORDER BY id DESC LIMIT 100', norm);
}

async function xrefVehicle(user, assetId) {
  const db = await workshopDb(user);
  const asset = await safeGet(db, 'SELECT id, code, registration, ec_code, type, brand, model_no AS model FROM assets WHERE id = ?', Number(assetId));
  if (!asset) return null;
  const filters = await safeAll(db, `
    SELECT sf.filter_no, sf.filter_type, MAX(sf.brand) AS brand, COUNT(*) AS usage_count, MAX(s.service_date) AS last_used
      FROM service_filters sf
      JOIN service_jobs s ON s.id = sf.service_id
     WHERE s.asset_id = ?
     GROUP BY sf.filter_no, sf.filter_type
     ORDER BY usage_count DESC, sf.filter_no ASC
  `, Number(assetId));
  return { asset, filters };
}

async function xrefCatalogue(user, id) {
  const db = await workshopDb(user);
  const item = await safeGet(db, 'SELECT * FROM core.filter_catalogue WHERE id = ?', Number(id));
  if (!item) return null;
  const xrefs = await safeAll(db, 'SELECT * FROM core.filter_xrefs WHERE catalogue_id = ? ORDER BY id DESC', Number(id));
  return { item, xrefs };
}

async function saveXref(user, body = {}) {
  const db = await workshopDb(user);
  const partNumber = String(body.part_number || body.part_no || '').trim();
  if (!partNumber) throw Object.assign(new Error('part_number is required'), { status: 400 });
  return db.get(
    'INSERT INTO core.filter_xrefs (catalogue_id, brand, part_number, part_number_norm, ref_type, source, note) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *',
    body.catalogue_id ? Number(body.catalogue_id) : null,
    body.brand || null,
    partNumber,
    normKey(partNumber),
    body.ref_type || 'cross',
    body.source || 'manual',
    body.note || body.notes || null
  );
}

async function pendingRequests(user) {
  const db = await workshopDb(user);
  const own = await scope.filterAsync(user, 'r.workshop_id', { store: false });
  const conds = ["r.type = 'service'", "r.approval_status = 'approved'", 'r.service_id IS NULL'];
  const params = [];
  if (own.sql) { conds.push(own.sql); params.push(...own.params); }
  return safeAll(db, `
    SELECT r.*, a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec, p.name AS project_name
      FROM job_requests r
      LEFT JOIN assets a ON a.id = r.asset_id
      LEFT JOIN projects p ON p.id = r.project_id
     WHERE ${conds.join(' AND ')}
     ORDER BY r.id DESC
     LIMIT 200
  `, ...params);
}

async function listServices(user, query = {}) {
  const db = await workshopDb(user);
  const where = [];
  const params = [];
  if (!query.include_voided) where.push("COALESCE(s.status, 'ACTIVE') <> 'VOIDED'");
  if (query.asset_id) { where.push('s.asset_id = ?'); params.push(Number(query.asset_id)); }
  if (query.project_id) { where.push('s.project_id = ?'); params.push(Number(query.project_id)); }
  if (query.month && /^\d{4}-\d{2}$/.test(String(query.month))) {
    where.push('LEFT(CAST(s.service_date AS TEXT), 7) = ?');
    params.push(String(query.month));
  }
  if (query.q && String(query.q).trim()) {
    const like = `%${String(query.q).trim()}%`;
    where.push('(s.job_no ILIKE ? OR a.code ILIKE ? OR a.registration ILIKE ? OR s.service_type ILIKE ?)');
    params.push(like, like, like, like);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = Math.min(Math.max(Number(query.limit) || 200, 1), 1000);
  const rows = await safeAll(db, `
    SELECT s.*, a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec, p.name AS project_name
      FROM service_jobs s
      LEFT JOIN assets a ON a.id = s.asset_id
      LEFT JOIN projects p ON p.id = s.project_id
      ${w}
     ORDER BY s.service_date DESC, s.id DESC
     LIMIT ?
  `, ...params, limit);
  return { services: rows, total: rows.length };
}

async function getService(user, id) {
  const db = await workshopDb(user);
  const sid = Number(id);
  const service = await safeGet(db, `
    SELECT s.*, a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec, p.name AS project_name
      FROM service_jobs s
      LEFT JOIN assets a ON a.id = s.asset_id
      LEFT JOIN projects p ON p.id = s.project_id
     WHERE s.id = ?
  `, sid);
  if (!service) return null;
  const [filters, oils, parts, attachments] = await Promise.all([
    safeAll(db, 'SELECT * FROM service_filters WHERE service_id = ? ORDER BY id', sid),
    safeAll(db, 'SELECT * FROM service_oils WHERE service_id = ? ORDER BY id', sid),
    safeAll(db, 'SELECT * FROM service_parts WHERE service_id = ? ORDER BY id', sid),
    safeAll(db, 'SELECT * FROM service_attachments WHERE service_id = ? ORDER BY id', sid),
  ]);
  return { ...service, filters, oils, parts, attachments };
}

async function getServiceAttachments(user, id) {
  const db = await workshopDb(user);
  return safeAll(db, 'SELECT * FROM service_attachments WHERE service_id = ? ORDER BY id DESC', Number(id));
}

async function getAttachment(user, aid) {
  const db = await workshopDb(user);
  return safeGet(db, 'SELECT * FROM service_attachments WHERE id = ?', Number(aid));
}

async function servicePlan(user, query = {}) {
  const db = await workshopDb(user);
  const assets = await safeAll(db, `
    SELECT a.id, a.code, a.registration, a.ec_code, a.type, a.category,
           a.current_hours, a.running_hours, a.running_km, a.running_km AS current_km, a.meter_type,
           p.name AS project_name,
           (SELECT MAX(CAST(s.service_date AS TEXT)) FROM service_jobs s WHERE s.asset_id = a.id AND COALESCE(s.status, 'ACTIVE') <> 'VOIDED') AS last_service_date,
           (SELECT MAX(s.meter_reading) FROM service_jobs s WHERE s.asset_id = a.id AND COALESCE(s.status, 'ACTIVE') <> 'VOIDED') AS last_service_meter
      FROM assets a
      LEFT JOIN projects p ON p.id = a.current_project_id
     WHERE COALESCE(a.status, '') <> 'DISPOSED'
     ORDER BY a.code ASC
     LIMIT 500
  `);
  return {
    generated_at: new Date().toISOString(),
    vehicles: assets,
    summary: {
      total: assets.length,
      overdue: 0,
      due_soon: 0,
      ok: assets.length,
    },
  };
}

async function servicePlanVehicle(user, assetId) {
  const db = await workshopDb(user);
  const asset = await safeGet(db, 'SELECT * FROM assets WHERE id = ?', Number(assetId));
  if (!asset) return null;
  const history = await safeAll(db, `
    SELECT * FROM service_jobs
     WHERE asset_id = ? AND COALESCE(status, 'ACTIVE') <> 'VOIDED'
     ORDER BY service_date DESC, id DESC
     LIMIT 50
  `, Number(assetId));
  return { asset, history, schedule: [] };
}

async function servicePlanCategoryRules(user) {
  const db = await workshopDb(user);
  const rules = await safeAll(db, 'SELECT * FROM filter_category_rules ORDER BY category ASC');
  return { rules };
}

async function createService(user, body = {}) {
  const db = await workshopDb(user);
  const jobNo = String(body.job_no || '').trim() || `SVC-${Date.now()}`;
  const row = await db.get(`
    INSERT INTO service_jobs (
      job_no, asset_id, project_id, service_date, service_type, meter_reading,
      labour_charge, sundry_amount, external_service_charge, grand_total, notes, status
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE')
    RETURNING *
  `,
    jobNo,
    body.asset_id ? Number(body.asset_id) : null,
    body.project_id ? Number(body.project_id) : null,
    body.service_date || new Date().toISOString().slice(0, 10),
    body.service_type || 'full_service',
    body.meter_reading != null ? Number(body.meter_reading) : null,
    Number(body.labour_charge || 0),
    Number(body.sundry_amount || 0),
    Number(body.external_service_charge || 0),
    Number(body.grand_total || 0),
    body.notes || null
  );
  return row;
}

async function deleteService(user, id, reason = '') {
  const db = await workshopDb(user);
  const sid = Number(id);
  const existing = await safeGet(db, 'SELECT id FROM service_jobs WHERE id = ?', sid);
  if (!existing) return null;
  await db.run(
    "UPDATE service_jobs SET status = 'VOIDED', voided_at = CURRENT_TIMESTAMP, voided_by = ?, void_reason = ? WHERE id = ?",
    user ? user.id : null, reason || 'Voided', sid
  );
  return { ok: true, id: sid };
}

module.exports = {
  isPg,
  reference,
  resolveSite,
  stats,
  listPrices,
  listCategories,
  lookupPrice,
  searchFilters,
  stockContext,
  stockSearch,
  savePrice,
  xrefBrands,
  xrefLookup,
  xrefVehicle,
  xrefCatalogue,
  saveXref,
  pendingRequests,
  listServices,
  getService,
  getServiceAttachments,
  getAttachment,
  servicePlan,
  servicePlanVehicle,
  servicePlanCategoryRules,
  createService,
  deleteService,
};
