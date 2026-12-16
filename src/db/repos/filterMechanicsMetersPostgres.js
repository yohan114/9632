'use strict';

const { coreDb, workshopDb } = require('../runtime');
const authRepo = require('./authRepo');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');

const num = (v) => (v == null ? 0 : Number(v) || 0);
const statusOf = (qty, reorder) => (num(qty) <= 0 ? 'critical' : (num(qty) <= num(reorder) ? 'low' : 'ok'));

async function safeGet(db, sql, params = [], fallback = null) {
  try { return (await db.get(sql, params)) || fallback; } catch (err) { rethrowIfPgSqlError(err); return fallback; }
}
async function safeAll(db, sql, params = []) {
  try { return (await db.all(sql, params)) || []; } catch (err) { rethrowIfPgSqlError(err); return []; }
}

// ===========================================================================
// 1. Filter Stock
// ===========================================================================
async function listFilterStock(user, query = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const clauses = [];
  const params = [];
  if (query.q && String(query.q).trim()) {
    const like = `%${String(query.q).trim().toLowerCase()}%`;
    clauses.push("(LOWER(COALESCE(filter_type,'')) LIKE ? OR LOWER(COALESCE(brand,'')) LIKE ? OR LOWER(COALESCE(part_no,'')) LIKE ? OR LOWER(COALESCE(compatible_assets,'')) LIKE ?)");
    params.push(like, like, like, like);
  }
  if (query.low_stock === '1') clauses.push('qty_in_stock <= COALESCE(reorder_level, 0)');
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 1000, 1), 2000);
  const rows = await safeAll(ws, `
    SELECT id, filter_type, brand, part_no, unit, qty_in_stock, reorder_level,
           COALESCE(unit_cost, 0) AS unit_cost,
           ROUND((qty_in_stock * COALESCE(unit_cost, 0))::numeric, 2) AS stock_value,
           supplier, compatible_assets, created_at, updated_at
      FROM ${s}.filter_stock ${where}
     ORDER BY filter_type
     LIMIT ?
  `, [...params, limit]);
  return rows.map((r) => ({ ...r, id: num(r.id), qty_in_stock: num(r.qty_in_stock), unit_cost: num(r.unit_cost), stock_value: num(r.stock_value), status: statusOf(r.qty_in_stock, r.reorder_level) }));
}

async function filterStockSummary(user) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const r = await safeGet(ws, `
    SELECT COUNT(*)::int AS total_types,
           ROUND(COALESCE(SUM(qty_in_stock * COALESCE(unit_cost, 0)), 0)::numeric, 2) AS total_value,
           COALESCE(SUM(CASE WHEN qty_in_stock <= COALESCE(reorder_level, 0) THEN 1 ELSE 0 END), 0)::int AS low_stock_count
      FROM ${s}.filter_stock
  `, [], { total_types: 0, total_value: 0, low_stock_count: 0 });
  return { total_types: num(r.total_types), total_value: num(r.total_value), low_stock_count: num(r.low_stock_count) };
}

async function filterStockLow(user) {
  return listFilterStock(user, { low_stock: '1', limit: 1000 });
}

async function filterStockLedger(user, id) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const filter = await safeGet(ws, `
    SELECT id, filter_type, brand, part_no, unit, qty_in_stock, reorder_level,
           COALESCE(unit_cost, 0) AS unit_cost,
           ROUND((qty_in_stock * COALESCE(unit_cost, 0))::numeric, 2) AS stock_value,
           supplier, compatible_assets, created_at, updated_at
      FROM ${s}.filter_stock WHERE id = ?
  `, [Number(id) || 0]);
  if (!filter) return null;
  filter.status = statusOf(filter.qty_in_stock, filter.reorder_level);
  const ledger = await safeAll(ws, `
    SELECT l.id, l.kind, l.qty, l.balance_after, l.unit_price, l.note, l.txn_date, l.created_at,
           l.asset_id, a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
           l.job_id, j.job_no
      FROM ${s}.filter_stock_ledger l
      LEFT JOIN core.assets a ON a.id = l.asset_id
      LEFT JOIN ${s}.job_cards j ON j.id = l.job_id
     WHERE l.filter_id = ?
     ORDER BY l.id DESC LIMIT 500
  `, [Number(id) || 0]);
  return { filter, ledger };
}

async function createFilterStock(user, body = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const opening = num(body.qty_in_stock);
  const unitCost = num(body.unit_cost);
  const reorder = body.reorder_level != null ? num(body.reorder_level) : 5;
  const created = await ws.withTransaction(async (tx) => {
    const res = await tx.run(
      `INSERT INTO ${s}.filter_stock (filter_type, brand, part_no, unit, qty_in_stock, reorder_level, unit_cost, supplier, compatible_assets)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [body.filter_type, body.brand || null, body.part_no || null, body.unit || 'nos', opening, reorder, unitCost, body.supplier || null, body.compatible_assets || null],
      { returning: 'id' }
    );
    const newId = Number(res.lastInsertRowid);
    if (opening > 0) {
      await tx.run(
        `INSERT INTO ${s}.filter_stock_ledger (filter_id, kind, qty, balance_after, unit_price, note, txn_date)
         VALUES (?, 'receipt', ?, ?, ?, 'opening balance', CURRENT_DATE)`,
        [newId, opening, opening, unitCost || null]
      );
    }
    return newId;
  });
  await authRepo.auditAsync({ userId: user.id, entity: 'filter_stock', entityId: created, action: 'create', after: { filter_type: body.filter_type } }).catch(() => {});
  const out = await filterStockLedger(user, created);
  return out ? out.filter : { id: created };
}

async function receiveFilterStock(user, id, body = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const filterId = Number(id) || 0;
  const f = await safeGet(ws, `SELECT id, qty_in_stock, unit_cost FROM ${s}.filter_stock WHERE id = ?`, [filterId]);
  if (!f) return null;
  const qty = Math.abs(num(body.qty));
  if (!(qty > 0)) { const e = new Error('Enter a quantity greater than 0'); e.status = 400; throw e; }
  const priceGiven = !(body.unit_cost === '' || body.unit_cost == null);
  const unitPrice = priceGiven ? num(body.unit_cost) : (f.unit_cost || null);
  const note = [body.supplier ? `Supplier: ${body.supplier}` : '', body.invoice_no ? `Inv: ${body.invoice_no}` : ''].filter(Boolean).join(' · ') || null;
  const balanceAfter = num(f.qty_in_stock) + qty;
  const txnDate = body.date || new Date().toISOString().slice(0, 10);
  await ws.withTransaction(async (tx) => {
    await tx.run(
      `INSERT INTO ${s}.filter_stock_ledger (filter_id, kind, qty, balance_after, unit_price, note, txn_date)
       VALUES (?, 'receipt', ?, ?, ?, ?, ?)`,
      [filterId, qty, balanceAfter, unitPrice, note, txnDate]
    );
    await tx.run(
      `UPDATE ${s}.filter_stock
          SET qty_in_stock = ?, unit_cost = COALESCE(?, unit_cost), supplier = COALESCE(?, supplier), updated_at = CURRENT_TIMESTAMP
        WHERE id = ?`,
      [balanceAfter, priceGiven ? num(body.unit_cost) : null, body.supplier || null, filterId]
    );
  });
  await authRepo.auditAsync({ userId: user.id, entity: 'filter_stock', entityId: filterId, action: 'receive', after: { qty, balance: balanceAfter } }).catch(() => {});
  const out = await filterStockLedger(user, filterId);
  return out ? out.filter : { id: filterId, qty_in_stock: balanceAfter };
}

// ===========================================================================
// 2. Mechanics
// ===========================================================================
const VALID_WORKER_TYPES = new Set(['labour', 'staff']);
const VALID_SALARY_BASES = new Set(['hourly', 'daily', 'monthly']);

function normWorkerType(v, fb = 'labour') {
  const s = String(v || '').trim().toLowerCase();
  return VALID_WORKER_TYPES.has(s) ? s : fb;
}

function normSalaryBasis(v, fb = 'hourly') {
  const s = String(v || '').trim().toLowerCase();
  return VALID_SALARY_BASES.has(s) ? s : fb;
}

function numOrNull(v) {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
}

async function listMechanics(user, query = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const activeOnly = query.active === '1' || query.active === 'true';
  const wt = query.worker_type ? normWorkerType(query.worker_type, '') : '';
  const availDate = /^\d{4}-\d{2}-\d{2}$/.test(String(query.available_on || '')) ? String(query.available_on) : null;
  const strictAvail = query.strict_available === '1' || query.strict_available === 'true';

  const conds = [];
  const params = [];
  if (activeOnly) conds.push('COALESCE(m.active, TRUE) IS TRUE');
  if (wt) {
    conds.push("COALESCE(m.worker_type, 'labour') = ?");
    params.push(wt);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const attJoin = availDate
    ? `LEFT JOIN ${s}.mechanic_attendance ma ON ma.mechanic_id = m.id AND ma.work_date = ?`
    : '';
  const attSelect = availDate ? ', ma.status AS attendance_status' : '';
  const allParams = availDate ? [availDate, ...params] : params;

  const rows = await safeAll(ws, `
    SELECT m.*,
           COALESCE(m.worker_type, 'labour') AS worker_type,
           COALESCE(m.salary_basis, 'hourly') AS salary_basis,
           (SELECT lr.rate FROM ${s}.labour_rates lr WHERE lr.mechanic = m.name ORDER BY lr.effective_from DESC, lr.id DESC LIMIT 1) AS current_rate,
           (SELECT lr.rate FROM ${s}.labour_rates lr WHERE lr.mechanic = m.name ORDER BY lr.effective_from DESC, lr.id DESC LIMIT 1) AS rate
           ${attSelect}
      FROM ${s}.mechanics m
      ${attJoin}
      ${where}
     ORDER BY m.name ASC
  `, allParams);

  if (availDate) {
    const anyMarked = rows.some((r) => Boolean(r.attendance_status));
    if (anyMarked || strictAvail) {
      return rows.filter((r) => r.attendance_status === 'present' || r.attendance_status === 'half_day');
    }
  }
  return rows;
}

async function createMechanic(user, body = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const name = String(body.name || '').trim();
  if (!name) { const e = new Error('Mechanic name is required'); e.status = 400; throw e; }
  const nameNorm = name.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
  const workerType = normWorkerType(body.worker_type, 'labour');
  const designation = body.designation != null ? (String(body.designation).trim() || null) : null;
  const monthlySalary = numOrNull(body.monthly_salary);
  const dailyRate = numOrNull(body.daily_rate);
  const otRate = numOrNull(body.ot_rate);
  const defaultBasis = dailyRate != null ? 'daily' : (workerType === 'staff' ? 'monthly' : 'hourly');
  const salaryBasis = normSalaryBasis(body.salary_basis, defaultBasis);
  const res = await ws.run(
    `INSERT INTO ${s}.mechanics (name, name_norm, active, status, notes, worker_type, designation, salary_basis, monthly_salary, daily_rate, ot_rate)
     VALUES (?, ?, TRUE, 'active', ?, ?, ?, ?, ?, ?, ?)`,
    [name, nameNorm, body.notes || null, workerType, designation, salaryBasis, monthlySalary, dailyRate, otRate],
    { returning: 'id' }
  );
  const id = Number(res.lastInsertRowid);
  if (body.hourly_rate != null && body.hourly_rate !== '' && Number.isFinite(Number(body.hourly_rate))) {
    await ws.run(
      `INSERT INTO ${s}.labour_rates (mechanic, rate, effective_from) VALUES (?, ?, CURRENT_DATE)`,
      [name, Number(body.hourly_rate)]
    );
  }
  return safeGet(ws, `SELECT * FROM ${s}.mechanics WHERE id = ?`, [id]);
}

async function setMechanicActive(user, id, active) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const m = await safeGet(ws, `SELECT * FROM ${s}.mechanics WHERE id = ?`, [Number(id) || 0]);
  if (!m) return null;
  await ws.run(`UPDATE ${s}.mechanics SET active = ? WHERE id = ?`, [Boolean(active), Number(id)]);
  return safeGet(ws, `SELECT * FROM ${s}.mechanics WHERE id = ?`, [Number(id)]);
}

async function updateMechanic(user, id, body = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const m = await safeGet(ws, `SELECT * FROM ${s}.mechanics WHERE id = ?`, [Number(id) || 0]);
  if (!m) return null;
  const sets = [];
  const params = [];
  for (const field of ['name', 'status', 'left_date', 'left_reason', 'notes', 'designation']) {
    if (body[field] !== undefined) {
      sets.push(`${field} = ?`);
      params.push(body[field] === '' ? null : body[field]);
    }
  }
  if (body.name) {
    sets.push('name_norm = ?');
    params.push(String(body.name).trim().toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim());
  }
  if (body.worker_type !== undefined) {
    sets.push('worker_type = ?');
    params.push(normWorkerType(body.worker_type, 'labour'));
  }
  if (body.salary_basis !== undefined) {
    sets.push('salary_basis = ?');
    params.push(normSalaryBasis(body.salary_basis, 'hourly'));
  }
  if (body.monthly_salary !== undefined) {
    sets.push('monthly_salary = ?');
    params.push(numOrNull(body.monthly_salary));
  }
  if (body.daily_rate !== undefined) {
    sets.push('daily_rate = ?');
    params.push(numOrNull(body.daily_rate));
  }
  if (body.ot_rate !== undefined) {
    sets.push('ot_rate = ?');
    params.push(numOrNull(body.ot_rate));
  }
  if (body.active !== undefined) {
    sets.push('active = ?');
    params.push(Boolean(body.active));
  }
  if (sets.length) {
    await ws.run(`UPDATE ${s}.mechanics SET ${sets.join(', ')} WHERE id = ?`, [...params, Number(id)]);
  }
  if (body.hourly_rate != null && body.hourly_rate !== '' && Number.isFinite(Number(body.hourly_rate))) {
    const targetName = body.name ? String(body.name).trim() : m.name;
    await ws.run(
      `INSERT INTO ${s}.labour_rates (mechanic, rate, effective_from) VALUES (?, ?, CURRENT_DATE)`,
      [targetName, Number(body.hourly_rate)]
    );
  }
  return safeGet(ws, `SELECT * FROM ${s}.mechanics WHERE id = ?`, [Number(id)]);
}

async function transferMechanic(user, id, body = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const workshopId = Number(body.workshop_id) || 1;
  const fromDate = body.from_date ? String(body.from_date).slice(0, 10) : new Date().toISOString().slice(0, 10);
  await ws.run(
    `INSERT INTO ${s}.mechanic_workshops (mechanic_id, workshop_id, from_date, set_by, note)
     VALUES (?, ?, ?, ?, ?)`,
    [Number(id), workshopId, fromDate, user.id, body.note || null]
  );
  return { ok: true, mechanic_id: Number(id), workshop_id: workshopId, from_date: fromDate };
}

async function listRates(user) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  return safeAll(ws, `SELECT * FROM ${s}.labour_rates ORDER BY mechanic, effective_from DESC, id DESC`);
}

async function upsertRate(user, body = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const mechanic = String(body.mechanic || body.role || '').trim();
  const rate = num(body.rate);
  if (!mechanic || !(rate >= 0)) { const e = new Error('mechanic and rate are required'); e.status = 400; throw e; }
  const eff = body.effective_from ? String(body.effective_from).slice(0, 10) : new Date().toISOString().slice(0, 10);
  await ws.run(`INSERT INTO ${s}.labour_rates (mechanic, rate, effective_from) VALUES (?, ?, ?)`, [mechanic, rate, eff]);
  return { ok: true, mechanic, rate, effective_from: eff };
}

async function listUnassignedMechanics(user) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  return safeAll(ws, `
    SELECT w.mechanic AS name, LOWER(TRIM(w.mechanic)) AS norm, COUNT(*)::int AS entries
      FROM ${s}.job_daily_work w
     WHERE w.mechanic IS NOT NULL AND TRIM(w.mechanic) <> ''
       AND NOT EXISTS (
         SELECT 1 FROM ${s}.labour_rates lr WHERE LOWER(TRIM(lr.mechanic)) = LOWER(TRIM(w.mechanic))
       )
     GROUP BY w.mechanic
     ORDER BY entries DESC, w.mechanic ASC
  `);
}

async function listMechanicAliases(user) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  return safeAll(ws, `
    SELECT ma.*, m.name AS mechanic_name
      FROM ${s}.mechanic_aliases ma
      LEFT JOIN ${s}.mechanics m ON m.id = ma.mechanic_id
     ORDER BY ma.id DESC LIMIT 300
  `);
}

async function getMechanicById(user, id) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const mech = await safeGet(ws, `SELECT * FROM ${s}.mechanics WHERE id = ?`, [Number(id) || 0]);
  if (!mech) return null;
  const history = await safeAll(ws, `SELECT * FROM ${s}.mechanic_workshops WHERE mechanic_id = ? ORDER BY from_date DESC, id DESC`, [Number(id)]);
  return { ...mech, history };
}

async function linkMechanicAlias(user, aliasId, mechanicId) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  await ws.run(`UPDATE ${s}.mechanic_aliases SET mechanic_id = ? WHERE id = ?`, [Number(mechanicId), Number(aliasId)]);
  return { ok: true, id: Number(aliasId), mechanic_id: Number(mechanicId) };
}

// ===========================================================================
// 3. Meters
// ===========================================================================
async function checkMeter(query = {}) {
  const core = coreDb();
  const assetId = Number(query.asset_id) || null;
  let last = null;
  if (assetId) {
    last = await safeGet(core, 'SELECT reading, meter_type, reading_date FROM core.meter_readings WHERE asset_id = ? ORDER BY reading_date DESC, id DESC LIMIT 1', [assetId]);
  }
  return {
    ok: true,
    asset_id: assetId,
    previous_reading: last ? num(last.reading) : null,
    meter_type: last ? last.meter_type : (query.meter_type || 'KM'),
    warnings: [],
  };
}

async function listMeters(query = {}) {
  const core = coreDb();
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 200, 10), 1000);
  const conds = [];
  const params = [];
  if (query.asset_id) { conds.push('m.asset_id = ?'); params.push(Number(query.asset_id)); }
  if (query.meter_type) { conds.push('UPPER(COALESCE(m.meter_type,\'\')) = ?'); params.push(String(query.meter_type).toUpperCase()); }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const rows = await safeAll(core, `
    SELECT m.*, a.code AS asset_code, a.registration
      FROM core.meter_readings m
      LEFT JOIN core.assets a ON a.id = m.asset_id
      ${where}
     ORDER BY m.reading_date DESC, m.id DESC
     LIMIT ?
  `, [...params, limit]);
  return { readings: rows, rows, count: rows.length };
}

async function createMeterReading(user, body = {}) {
  const core = coreDb();
  let assetId = Number(body.asset_id) || null;
  if (!assetId && (body.asset_code || body.assetCode)) {
    const code = String(body.asset_code || body.assetCode).trim();
    const row = await safeGet(core, 'SELECT id FROM core.assets WHERE LOWER(code) = LOWER(?) OR LOWER(registration) = LOWER(?) LIMIT 1', [code, code]);
    assetId = row ? Number(row.id) : null;
  }
  const val = num(body.reading ?? body.reading_value ?? body.value);
  if (!assetId) { const e = new Error('asset_id is required'); e.status = 400; throw e; }
  if (!Number.isFinite(val) || val <= 0) { const e = new Error('Valid reading > 0 is required'); e.status = 400; throw e; }
  const meterType = String(body.meter_type || 'HOURS').toUpperCase();
  const date = body.reading_date || new Date().toISOString().slice(0, 10);
  const res = await core.run(
    `INSERT INTO core.meter_readings (asset_id, reading, meter_type, reading_date, recorded_by, source, notes)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [assetId, val, meterType, date, user ? user.id : null, String(body.source || 'MANUAL').toUpperCase(), body.notes || null],
    { returning: 'id' }
  );
  // Keep asset meter snapshot in sync monotonically
  if (meterType === 'KM') {
    await core.run(
      'UPDATE core.assets SET running_km = GREATEST(COALESCE(running_km, 0), ?), meter_updated_at = NOW() WHERE id = ?',
      [val, assetId]
    );
  } else {
    await core.run(
      'UPDATE core.assets SET running_hours = GREATEST(COALESCE(running_hours, 0), ?), current_hours = GREATEST(COALESCE(current_hours, 0), ?), meter_updated_at = NOW() WHERE id = ?',
      [val, val, assetId]
    );
  }
  return { ok: true, id: Number(res.lastInsertRowid), asset_id: assetId, meter_type: meterType, reading: val, reading_value: val, reading_date: date };
}

async function getMeterSummary(assetId) {
  const core = coreDb();
  const id = Number(assetId) || 0;
  const asset = await safeGet(core, 'SELECT id, code, registration, running_km AS current_km, running_km, running_hours, current_hours, meter_type, meter_updated_at FROM core.assets WHERE id = ?', [id]);
  if (!asset) return null;
  const recent = await safeAll(core, 'SELECT * FROM core.meter_readings WHERE asset_id = ? ORDER BY reading_date DESC, id DESC LIMIT 20', [id]);
  return { asset, recent };
}

module.exports = {
  listFilterStock, filterStockSummary, filterStockLow, filterStockLedger, createFilterStock, receiveFilterStock,
  listMechanics, createMechanic, setMechanicActive, updateMechanic, transferMechanic, listRates, upsertRate,
  listUnassignedMechanics, listMechanicAliases, getMechanicById, linkMechanicAlias,
  checkMeter, listMeters, createMeterReading, getMeterSummary,
};
