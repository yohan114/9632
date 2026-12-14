'use strict';

const { coreDb, workshopDb } = require('../runtime');
const scope = require('../../lib/scope');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');

const num = (v) => (v == null ? 0 : Number(v) || 0);
const KINDS = ['tyre', 'battery'];

async function safeGet(db, sql, params = [], fallback = null) {
  try { return (await db.get(sql, params)) || fallback; } catch (err) { rethrowIfPgSqlError(err); return fallback; }
}
async function safeAll(db, sql, params = []) {
  try { return (await db.all(sql, params)) || []; } catch (err) { rethrowIfPgSqlError(err); return []; }
}

async function ownIssuesAsync(user) {
  const f = await scope.storeFilterAsync(user, 'i.store_id');
  return { sql: f.sql ? ` AND ${f.sql}` : '', params: f.params };
}

async function summary(user) {
  const core = coreDb();
  const ws = await workshopDb(user);
  const s = ws.schema;
  const own = await ownIssuesAsync(user);
  const out = {};
  for (const kind of KINDS) {
    const base = await safeGet(ws, `SELECT COUNT(*)::int AS issues, COALESCE(SUM(qty),0) AS qty, COUNT(DISTINCT category_norm)::int AS categories FROM ${s}.tyre_battery_issues i WHERE i.kind = ?${own.sql}`, [kind, ...own.params], { issues: 0, qty: 0, categories: 0 });
    const priced = await safeGet(ws, `
      SELECT COUNT(*)::int AS n FROM ${s}.tyre_battery_issues i
      LEFT JOIN core.tyre_battery_prices p ON p.kind = i.kind AND p.category_norm = i.category_norm
      WHERE i.kind = ? AND COALESCE(i.unit_price, p.unit_price, 0) > 0${own.sql}`, [kind, ...own.params], { n: 0 });
    const pricedCats = await safeGet(core, 'SELECT COUNT(*)::int AS n FROM core.tyre_battery_prices WHERE kind = ? AND COALESCE(unit_price,0) > 0', [kind], { n: 0 });
    out[kind] = {
      issues: num(base.issues),
      qty: num(base.qty),
      categories: num(base.categories),
      priced_issues: num(priced.n),
      priced_categories: num(pricedCats.n),
    };
  }
  return out;
}

async function categories(user, kind) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const own = await ownIssuesAsync(user);
  const rows = await safeAll(ws, `
    SELECT i.category_norm, MAX(i.category) AS category, COUNT(*)::int AS issues,
           ROUND(COALESCE(SUM(i.qty), 0)::numeric, 2) AS qty,
           MAX(p.unit_price) AS unit_price
      FROM ${s}.tyre_battery_issues i
      LEFT JOIN core.tyre_battery_prices p ON p.kind = i.kind AND p.category_norm = i.category_norm
     WHERE i.kind = ? AND COALESCE(i.category_norm, '') <> ''${own.sql}
     GROUP BY i.category_norm
     ORDER BY issues DESC, i.category_norm
  `, [kind, ...own.params]);
  return { kind, categories: rows.map((r) => ({ ...r, issues: num(r.issues), qty: num(r.qty), unit_price: r.unit_price == null ? null : num(r.unit_price) })) };
}

async function issues(user, query = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const own = await ownIssuesAsync(user);
  const conds = [];
  const params = [];
  if (KINDS.includes(String(query.kind || ''))) {
    conds.push('i.kind = ?');
    params.push(String(query.kind));
  }
  if (query.month && /^\d{4}-\d{2}$/.test(String(query.month))) {
    conds.push('CAST(i.issue_date AS TEXT) LIKE ?');
    params.push(`${query.month}%`);
  }
  if (query.category_norm) {
    conds.push('i.category_norm = ?');
    params.push(String(query.category_norm));
  }
  const q = String(query.q || '').trim();
  if (q) {
    const like = `%${q.toLowerCase()}%`;
    conds.push("(LOWER(COALESCE(i.description,'')) LIKE ? OR LOWER(COALESCE(i.category,'')) LIKE ? OR LOWER(COALESCE(a.code,'')) LIKE ? OR LOWER(COALESCE(a.registration,'')) LIKE ?)");
    params.push(like, like, like, like);
  }
  if (own.sql) { conds.push(own.sql.replace(/^ AND /, '')); params.push(...own.params); }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 500, 1), 5000);
  const rows = await safeAll(ws, `
    SELECT i.*, p.unit_price AS category_price,
           COALESCE(i.unit_price, p.unit_price) AS effective_price,
           a.code AS asset_code, a.registration AS asset_reg
      FROM ${s}.tyre_battery_issues i
      LEFT JOIN core.tyre_battery_prices p ON p.kind = i.kind AND p.category_norm = i.category_norm
      LEFT JOIN core.assets a ON a.id = i.asset_id
      ${where}
     ORDER BY i.issue_date DESC, i.id DESC
     LIMIT ?
  `, [...params, limit]);
  return { issues: rows, rows, count: rows.length };
}

async function specs(query = {}) {
  const core = coreDb();
  const conds = [];
  const params = [];
  if (KINDS.includes(String(query.kind || ''))) {
    conds.push('kind = ?');
    params.push(String(query.kind));
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const rows = await safeAll(core, `SELECT * FROM core.tb_specs ${where} ORDER BY id DESC LIMIT 500`, params);
  return { specs: rows, rows };
}

async function requests(user, query = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const own = await scope.filterAsync(user, 'm.workshop_id');
  const conds = [];
  const params = [];
  if (own.sql) { conds.push(own.sql); params.push(...own.params); }
  if (KINDS.includes(String(query.kind || ''))) {
    conds.push('t.kind = ?');
    params.push(String(query.kind));
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const rows = await safeAll(ws, `
    SELECT t.*, m.mrn_no, m.req_date, m.status AS mrn_status, m.workshop_id,
           a.code AS asset_code, a.registration AS asset_reg
      FROM ${s}.tb_request_lines t
      LEFT JOIN ${s}.mrn_lines ml ON ml.id = t.mrn_line_id
      LEFT JOIN ${s}.mrn m ON m.id = ml.mrn_id
      LEFT JOIN core.assets a ON a.id = COALESCE(t.asset_id, m.asset_id)
      ${where}
     ORDER BY t.id DESC
     LIMIT 300
  `, params);
  return { requests: rows, rows, count: rows.length };
}

async function requestById(user, id) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  return safeGet(ws, `
    SELECT t.*, m.mrn_no, m.req_date, m.status AS mrn_status, m.workshop_id,
           a.code AS asset_code, a.registration AS asset_reg
      FROM ${s}.tb_request_lines t
      LEFT JOIN ${s}.mrn_lines ml ON ml.id = t.mrn_line_id
      LEFT JOIN ${s}.mrn m ON m.id = ml.mrn_id
      LEFT JOIN core.assets a ON a.id = COALESCE(t.asset_id, m.asset_id)
     WHERE t.id = ? OR t.mrn_line_id = ?
     LIMIT 1
  `, [Number(id) || 0, Number(id) || 0]);
}

async function vehicleUnits(user, assetId) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const id = Number(assetId) || 0;
  const [tyres, batteries] = await Promise.all([
    safeAll(ws, `SELECT * FROM ${s}.tyres WHERE current_asset_id = ? ORDER BY id DESC`, [id]),
    safeAll(ws, `SELECT * FROM ${s}.batteries WHERE current_asset_id = ? ORDER BY id DESC`, [id]),
  ]);
  return { asset_id: id, tyres, batteries };
}

async function listTyres(user, query = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const rows = await safeAll(ws, `
    SELECT t.*, a.code AS asset_code, a.registration AS asset_reg
      FROM ${s}.tyres t
      LEFT JOIN core.assets a ON a.id = t.current_asset_id
     ORDER BY t.id DESC
     LIMIT 500
  `);
  return { tyres: rows, rows };
}

async function tyreById(user, id) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const tyre = await safeGet(ws, `SELECT * FROM ${s}.tyres WHERE id = ?`, [Number(id) || 0]);
  if (!tyre) return null;
  const [events, photos] = await Promise.all([
    safeAll(ws, `SELECT * FROM ${s}.tyre_events WHERE tyre_id = ? ORDER BY id DESC`, [tyre.id]),
    safeAll(ws, `SELECT * FROM ${s}.tyre_photos WHERE tyre_id = ? ORDER BY id DESC`, [tyre.id]),
  ]);
  return { ...tyre, events, photos };
}

async function returnsOutstanding(user) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const own = await ownIssuesAsync(user);
  const rows = await safeAll(ws, `
    SELECT i.id AS issue_id, i.kind, i.issue_date, i.qty, i.category AS spec_label, i.serial_no,
           i.position, i.min_number AS mrn_no, a.code AS asset_code, a.registration, i.issued_by
      FROM ${s}.tyre_battery_issues i
      LEFT JOIN core.assets a ON a.id = i.asset_id
     WHERE i.source = 'request' AND i.kind IN ('tyre','battery')
       AND NOT EXISTS (SELECT 1 FROM ${s}.tb_returns r WHERE r.issue_id = i.id)${own.sql}
     ORDER BY i.issue_date, i.id
     LIMIT 200
  `, own.params);
  return { rows, outstanding: rows };
}

async function returnsSummary(user) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const r = await safeGet(ws, `SELECT COUNT(*)::int AS total FROM ${s}.tb_returns`, [], { total: 0 });
  return { total: num(r.total), outstanding: 0, returned: num(r.total) };
}

async function savePrices(user, kind, prices = []) {
  const core = coreDb();
  let saved = 0;
  for (const p of prices) {
    if (!p || !p.category_norm) continue;
    await core.run(
      `INSERT INTO core.tyre_battery_prices (kind, category_norm, category, unit_price, updated_at)
       VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT (kind, category_norm) DO UPDATE SET unit_price = EXCLUDED.unit_price, category = COALESCE(EXCLUDED.category, core.tyre_battery_prices.category), updated_at = CURRENT_TIMESTAMP`,
      [kind, String(p.category_norm), p.category || p.category_norm, p.unit_price != null ? num(p.unit_price) : null]
    );
    saved++;
  }
  return { ok: true, saved };
}

async function patchIssuePrice(user, id, body = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const price = body.unit_price === '' || body.unit_price == null ? null : num(body.unit_price);
  await ws.run(`UPDATE ${s}.tyre_battery_issues SET unit_price = ? WHERE id = ?`, [price, Number(id)]);
  return safeGet(ws, `SELECT * FROM ${s}.tyre_battery_issues WHERE id = ?`, [Number(id)]);
}

async function patchSpecPrice(user, id, body = {}) {
  const core = coreDb();
  const price = body.unit_price === '' || body.unit_price == null ? null : num(body.unit_price);
  await core.run('UPDATE core.tb_specs SET unit_price = ?, source = ? WHERE id = ?', [price, user.username, Number(id)]);
  return safeGet(core, 'SELECT * FROM core.tb_specs WHERE id = ?', [Number(id)]);
}

module.exports = {
  summary, categories, issues, specs, requests, requestById,
  vehicleUnits, listTyres, tyreById, returnsOutstanding, returnsSummary,
  savePrices, patchIssuePrice, patchSpecPrice,
};
