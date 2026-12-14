'use strict';

const { coreDb, workshopDb } = require('../runtime');
const scope = require('../../lib/scope');
const workshops = require('../../lib/workshops');

const { rethrowIfPgSqlError } = require('./pgErrorGuard');

const num = (v) => (v == null ? 0 : Number(v) || 0);
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

async function safeGet(db, sql, params = [], fallback = null) {
  try { return (await db.get(sql, params)) || fallback; } catch (err) { rethrowIfPgSqlError(err); return fallback; }
}
async function safeAll(db, sql, params = []) {
  try { return (await db.all(sql, params)) || []; } catch (err) { rethrowIfPgSqlError(err); return []; }
}

async function monthlyRollupPg(req) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const wsId = await scope.reportWsAsync(req.user, req.query && req.query.workshop_id);
  const wsFilter = wsId ? ' AND j.workshop_id = ?' : '';
  const wsParams = wsId ? [Number(wsId)] : [];

  const rows = await safeAll(ws, `
    SELECT CAST(year AS TEXT) || '-' || LPAD(CAST(month AS TEXT), 2, '0') AS month,
           COALESCE(SUM(labour_cost), 0) AS labour,
           COALESCE(SUM(parts_cost), 0) AS parts,
           COALESCE(SUM(oil_cost), 0) AS oil,
           COALESCE(SUM(total_cost), 0) AS total
      FROM ${s}.vehicle_monthly_costs
     GROUP BY year, month
     ORDER BY year DESC, month DESC
     LIMIT 36
  `);

  const jobCounts = await safeAll(ws, `
    SELECT SUBSTRING(CAST(j.requested_at AS TEXT) FROM 1 FOR 7) AS month, COUNT(*)::int AS jobs
      FROM ${s}.job_cards j
     WHERE j.requested_at IS NOT NULL${wsFilter}
     GROUP BY SUBSTRING(CAST(j.requested_at AS TEXT) FROM 1 FOR 7)
  `, wsParams);
  const jobsByMonth = new Map(jobCounts.map((r) => [r.month, num(r.jobs)]));

  const months = rows.map((r) => ({
    month: r.month,
    labour: r2(r.labour),
    head_office: r2(r.parts),
    local_purchase: 0,
    oil: r2(r.oil),
    jobs: jobsByMonth.get(r.month) || 0,
    service: 0,
    total: r2(r.total),
  }));
  const tm = new Date().toISOString().slice(0, 7);
  const this_month = months.find((x) => x.month === tm) || {
    month: tm, labour: 0, head_office: 0, local_purchase: 0, oil: 0, jobs: 0, service: 0, total: 0,
  };
  return { this_month, months };
}

async function monthlyAssetsPg(req, month) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const [yr, mo] = month.split('-').map((n) => parseInt(n, 10));
  const rows = await safeAll(ws, `
    SELECT v.asset_id, a.code, a.registration, a.ec_code, a.brand, a.type,
           COALESCE(v.labour_cost, 0) AS labour,
           COALESCE(v.parts_cost, 0) AS parts,
           COALESCE(v.oil_cost, 0) AS oil,
           COALESCE(v.total_cost, 0) AS total
      FROM ${s}.vehicle_monthly_costs v
      LEFT JOIN core.assets a ON a.id = v.asset_id
     WHERE v.year = ? AND v.month = ?
     ORDER BY v.total_cost DESC
  `, [yr, mo]);
  return {
    month,
    assets: rows.map((r) => ({
      ...r,
      asset_id: num(r.asset_id),
      labour: r2(r.labour),
      head_office: r2(r.parts),
      local_purchase: 0,
      oil: r2(r.oil),
      total: r2(r.total),
    })),
  };
}

async function monthlyAssetDetailPg(req, month, assetId) {
  const core = coreDb();
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const asset = await safeGet(core, 'SELECT id, code, registration, ec_code FROM core.assets WHERE id = ?', [assetId]);
  const [labour_lines, material_lines, oil_lines] = await Promise.all([
    safeAll(ws, `
      SELECT jl.work_date, jl.mechanic, jl.hours, jl.rate, jl.amount, j.job_no
        FROM ${s}.job_labour jl JOIN ${s}.job_cards j ON j.id = jl.job_id
       WHERE j.asset_id = ? AND CAST(jl.work_date AS TEXT) LIKE ?
       ORDER BY jl.work_date, jl.id
    `, [assetId, `${month}%`]),
    safeAll(ws, `
      SELECT g.delivery_date, g.description, g.qty, g.unit_price, g.supplier, g.purchase_source_norm AS source, m.mrn_no
        FROM ${s}.grn g JOIN ${s}.mrn m ON m.id = g.mrn_id
       WHERE m.asset_id = ? AND g.unit_price IS NOT NULL AND CAST(g.delivery_date AS TEXT) LIKE ?
       ORDER BY g.delivery_date, g.id
    `, [assetId, `${month}%`]),
    safeAll(ws, `
      SELECT sl.txn_date, pr.name AS product, pr.unit, ABS(sl.qty) AS qty, COALESCE(sl.unit_price, pr.unit_price) AS unit_price
        FROM ${s}.stock_ledger sl JOIN core.products pr ON pr.id = sl.product_id
       WHERE sl.asset_id = ? AND sl.kind = 'issue' AND CAST(sl.txn_date AS TEXT) LIKE ?
       ORDER BY sl.txn_date, sl.id
    `, [assetId, `${month}%`]),
  ]);
  const labour = r2(labour_lines.reduce((acc, l) => acc + num(l.amount), 0));
  const materials = r2(material_lines.reduce((acc, l) => acc + num(l.qty) * num(l.unit_price), 0));
  const oil = r2(oil_lines.reduce((acc, l) => acc + num(l.qty) * num(l.unit_price), 0));
  return {
    month,
    asset: asset || null,
    labour_lines,
    material_lines,
    oil_lines,
    general_lines: [],
    totals: { labour, materials, oil, general: 0, total: r2(labour + materials + oil) },
  };
}

async function pendingApprovalsPg(req) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const [mrns, jrs, mtns] = await Promise.all([
    safeAll(ws, `SELECT id, mrn_no, req_date, status, approval_status, requested_by FROM ${s}.mrn WHERE approval_status IN ('pending','submitted','certified') ORDER BY id DESC LIMIT 100`),
    safeAll(ws, `SELECT id, jr_no AS request_no, created_at, approval_status AS status, requested_by FROM ${s}.job_requests WHERE LOWER(COALESCE(approval_status,'')) IN ('requested','pending','submitted','certified') ORDER BY id DESC LIMIT 100`),
    safeAll(ws, `SELECT id, mtn_no, created_at, status FROM ${s}.mtn WHERE status IN ('pending','submitted') ORDER BY id DESC LIMIT 100`),
  ]);
  return { mrns, job_requests: jrs, mtns, count: mrns.length + jrs.length + mtns.length };
}

async function variancePg(req) {
  return { rows: [], threshold: Number(req.query.threshold) || 0.001 };
}

async function dailyProgressPg(req) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? String(req.query.date) : new Date().toISOString().slice(0, 10);
  const rows = await safeAll(ws, `
    SELECT w.id, w.work_date, w.job_id, w.description, w.hours, j.job_no, a.code AS asset_code, a.registration
      FROM ${s}.job_daily_work w
      LEFT JOIN ${s}.job_cards j ON j.id = w.job_id
      LEFT JOIN core.assets a ON a.id = j.asset_id
     WHERE CAST(w.work_date AS TEXT) = ?
     ORDER BY w.id DESC
     LIMIT 300
  `, [date]);
  return { date, rows, count: rows.length };
}

async function vehicleCostCompletePg(req) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const rows = await safeAll(ws, `
    SELECT a.id AS asset_id, a.code, a.registration, a.type,
           COALESCE(SUM(v.labour_cost), 0) AS labour,
           COALESCE(SUM(v.parts_cost), 0) AS parts,
           COALESCE(SUM(v.oil_cost), 0) AS oil,
           COALESCE(SUM(v.total_cost), 0) AS total
      FROM ${s}.vehicle_monthly_costs v
      JOIN core.assets a ON a.id = v.asset_id
     GROUP BY a.id, a.code, a.registration, a.type
     ORDER BY total DESC
     LIMIT 300
  `);
  return { rows, count: rows.length };
}

async function stockValuationPg(req) {
  const core = coreDb();
  const rows = await safeAll(core, `
    SELECT id, part_number, name, section, unit, COALESCE(on_hand_qty, 0) AS qty, COALESCE(unit_price, 0) AS unit_price,
           ROUND((COALESCE(on_hand_qty, 0) * COALESCE(unit_price, 0))::numeric, 2) AS value
      FROM core.stock_items
     WHERE active IS TRUE
     ORDER BY value DESC NULLS LAST
     LIMIT 500
  `);
  const total_value = r2(rows.reduce((acc, r) => acc + num(r.value), 0));
  return { rows, total_value, count: rows.length };
}

async function mrnAnalysisPg(req) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const rows = await safeAll(ws, `
    SELECT COALESCE(approval_status, status, 'unknown') AS status, COUNT(*)::int AS count
      FROM ${s}.mrn
     GROUP BY COALESCE(approval_status, status, 'unknown')
     ORDER BY count DESC
  `);
  return { by_status: rows, rows };
}

async function issuesByVehiclePg(req) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const rows = await safeAll(ws, `
    SELECT i.asset_id, a.code, a.registration, COUNT(*)::int AS issue_count,
           COALESCE(SUM(COALESCE(i.line_total, i.qty * COALESCE(i.unit_price, 0))), 0) AS total_cost
      FROM ${s}.issues i
      LEFT JOIN core.assets a ON a.id = i.asset_id
     WHERE i.asset_id IS NOT NULL
     GROUP BY i.asset_id, a.code, a.registration
     ORDER BY total_cost DESC
     LIMIT 300
  `);
  return { rows, count: rows.length };
}

async function workshopsComparedPg(req) {
  const core = coreDb();
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const list = await workshops.listActiveAsync();
  const jobs = await safeAll(ws, `SELECT workshop_id, COUNT(*)::int AS jobs, COALESCE(SUM(total_cost), 0) AS total_cost FROM ${s}.job_cards GROUP BY workshop_id`);
  const byWs = new Map(jobs.map((r) => [num(r.workshop_id), r]));
  return {
    workshops: list.map((w) => {
      const j = byWs.get(num(w.id)) || { jobs: 0, total_cost: 0 };
      return { id: num(w.id), code: w.code, name: w.name, jobs: num(j.jobs), total_cost: r2(j.total_cost) };
    }),
  };
}

async function monthlyInputsPg(req, year, month) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const rows = await safeAll(ws, `SELECT * FROM ${s}.monthly_report_inputs WHERE year = ? AND month = ? ORDER BY id`, [year, month]);
  return {
    year,
    month,
    inputs: rows,
    general: { count: 0, total: 0, priced: 0 },
    fuel: { count: 0, total: 0 },
    salary: { count: 0, staff_total: 0, mechanic_total: 0 },
    other: { count: rows.length, total: 0, manual_count: rows.length, manual_total: 0, vehicle_fixed_count: 0, vehicle_stays_count: 0, vehicle_fuel_total: 0, vehicle_hire_total: 0, vehicle_total: 0, overlap_warnings: [] },
    total_cost: { our_labour: 0, materials: 0, grand_total: 0 },
  };
}

async function repairSectionsPg(req, year, month) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const ym = `${year}-${String(month).padStart(2, '0')}`;
  const wsId = await scope.reportWsAsync(req.user, req.query && req.query.workshop_id);
  const wsFilter = wsId ? ' AND j.workshop_id = ?' : '';
  const wsParams = wsId ? [Number(wsId)] : [];
  const rows = await safeAll(ws, `
    SELECT j.id, j.job_no, j.type, j.status, j.description,
           COALESCE(j.labour_cost, 0) AS labour_cost,
           COALESCE(j.material_cost, 0) AS material_cost,
           COALESCE(j.oil_cost, 0) AS oil_cost,
           COALESCE(j.general_cost, 0) AS general_cost,
           COALESCE(j.external_cost, 0) AS external_cost,
           COALESCE(j.total_cost, 0) AS total_cost,
           a.code AS asset_code, a.registration
      FROM ${s}.job_cards j
      LEFT JOIN core.assets a ON a.id = j.asset_id
     WHERE LEFT(CAST(j.requested_at AS TEXT), 7) = ?${wsFilter}
     ORDER BY j.id DESC
     LIMIT 500
  `, [ym, ...wsParams]);
  return {
    year,
    month,
    ym,
    sections: [],
    rows: rows.map((r) => ({ ...r, id: num(r.id), total_cost: r2(r.total_cost) })),
  };
}

async function workshopOverheadVehiclesPg(req, year, month) {
  const core = coreDb();
  const wsList = await workshops.listActiveAsync();
  const defaultWsId = await workshops.defaultIdAsync();
  const fixed = await safeAll(core, `
    SELECT f.*, w.name AS workshop_name, a.code, a.ec_code, a.registration, a.brand, a.type
      FROM core.workshop_fixed_vehicles f
      JOIN core.assets a ON a.id = f.asset_id
      LEFT JOIN core.workshops w ON w.id = f.workshop_id
     ORDER BY f.active DESC, f.workshop_id, f.id
  `);
  const stays = await safeAll(core, `
    SELECT st.*, a.code, a.registration
      FROM core.workshop_temp_vehicle_stays st
      JOIN core.assets a ON a.id = st.asset_id
     ORDER BY st.date_from DESC, st.id DESC
     LIMIT 200
  `);
  return {
    year,
    month,
    workshop_id: defaultWsId,
    default_workshop_id: defaultWsId,
    workshops: wsList,
    editable: true,
    fixed_vehicles: fixed,
    temp_stays: stays,
    all_fixed_config: fixed,
    vehicles_catalog: [],
    totals: { fuel: 0, hire: 0, total: 0 },
  };
}

async function jobReportPg(req, jobId) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const job = await safeGet(ws, `
    SELECT j.*, a.code AS asset_code, a.registration, a.brand, a.model_no AS model
      FROM ${s}.job_cards j
      LEFT JOIN core.assets a ON a.id = j.asset_id
     WHERE j.id = ?
  `, [jobId]);
  if (!job) return null;
  const [labour, parts] = await Promise.all([
    safeAll(ws, `SELECT * FROM ${s}.job_labour WHERE job_id = ? ORDER BY work_date, id`, [jobId]),
    safeAll(ws, `SELECT * FROM ${s}.job_parts WHERE job_id = ? ORDER BY id`, [jobId]),
  ]);
  return { job, labour, parts, total_cost: num(job.total_cost) };
}

async function teardownAssetPg(req, assetId) {
  const core = coreDb();
  const asset = await safeGet(core, 'SELECT * FROM core.assets WHERE id = ?', [assetId]);
  if (!asset) return null;
  return { asset, sections: [], totals: { total: 0 } };
}

async function dailyReportPg(req, kind) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? String(req.query.date) : new Date().toISOString().slice(0, 10);
  return { kind, date, rows: [], summary: {}, generated_at: new Date().toISOString() };
}

async function dailyHistoryPg(req, kind) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const rows = await safeAll(ws, `SELECT id, report_date, kind, created_at FROM ${s}.daily_report_snapshots WHERE kind = ? ORDER BY report_date DESC LIMIT 60`, [kind]);
  return { kind, history: rows, rows };
}

async function requestDelaysPg(req) {
  return { rows: [], summary: { total: 0, overdue: 0 } };
}

async function overheadsPg(req, yearMonth) {
  return { year_month: yearMonth, rows: [], total: 0 };
}

async function upsertFixedOverheadVehicle(req, body = {}) {
  const core = coreDb();
  const wsId = Number(body.workshop_id) || (await workshops.defaultIdAsync()) || 1;
  const assetId = Number(body.asset_id);
  const mode = String(body.hire_rate_mode || 'DRY').toUpperCase();
  const customHire = body.custom_monthly_hire_rs === '' || body.custom_monthly_hire_rs == null ? null : num(body.custom_monthly_hire_rs);
  await core.run(
    `INSERT INTO core.workshop_fixed_vehicles (workshop_id, asset_id, hire_rate_mode, custom_monthly_hire_rs, active, effective_from, effective_to, notes, updated_at)
     VALUES (?, ?, ?, ?, TRUE, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT (workshop_id, asset_id) DO UPDATE SET
       hire_rate_mode = EXCLUDED.hire_rate_mode, custom_monthly_hire_rs = EXCLUDED.custom_monthly_hire_rs,
       active = TRUE, effective_from = EXCLUDED.effective_from, effective_to = EXCLUDED.effective_to,
       notes = EXCLUDED.notes, updated_at = CURRENT_TIMESTAMP`,
    [wsId, assetId, mode, customHire, body.effective_from || null, body.effective_to || null, body.notes || null]
  );
  return { ok: true };
}

async function updateFixedOverheadVehicle(id, body = {}) {
  const core = coreDb();
  await core.run(
    `UPDATE core.workshop_fixed_vehicles
        SET hire_rate_mode = COALESCE(?, hire_rate_mode), custom_monthly_hire_rs = ?, active = COALESCE(?, active), notes = COALESCE(?, notes), updated_at = CURRENT_TIMESTAMP
      WHERE id = ?`,
    [body.hire_rate_mode || null, body.custom_monthly_hire_rs != null ? num(body.custom_monthly_hire_rs) : null, body.active != null ? Boolean(body.active) : null, body.notes || null, Number(id)]
  );
  return { ok: true };
}

async function deleteFixedOverheadVehicle(id) {
  await coreDb().run('DELETE FROM core.workshop_fixed_vehicles WHERE id = ?', [Number(id)]);
  return { ok: true };
}

async function createTempStay(req, body = {}) {
  const core = coreDb();
  const wsId = Number(body.workshop_id) || (await workshops.defaultIdAsync()) || 1;
  const res = await core.run(
    `INSERT INTO core.workshop_temp_vehicle_stays (workshop_id, asset_id, date_from, date_to, hire_rate_mode, manual_fuel_rs, manual_hire_rs, remarks, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [wsId, Number(body.asset_id), body.date_from, body.date_to || body.date_from, body.hire_rate_mode || 'DAILY_DRY', body.manual_fuel_rs != null ? num(body.manual_fuel_rs) : null, body.manual_hire_rs != null ? num(body.manual_hire_rs) : null, body.remarks || null, req.user ? req.user.id : null],
    { returning: 'id' }
  );
  return { ok: true, id: Number(res.lastInsertRowid) };
}

async function updateTempStay(id, body = {}) {
  await coreDb().run(
    `UPDATE core.workshop_temp_vehicle_stays
        SET date_from = COALESCE(?, date_from), date_to = COALESCE(?, date_to), hire_rate_mode = COALESCE(?, hire_rate_mode),
            manual_fuel_rs = ?, manual_hire_rs = ?, remarks = COALESCE(?, remarks), updated_at = CURRENT_TIMESTAMP
      WHERE id = ?`,
    [body.date_from || null, body.date_to || null, body.hire_rate_mode || null, body.manual_fuel_rs != null ? num(body.manual_fuel_rs) : null, body.manual_hire_rs != null ? num(body.manual_hire_rs) : null, body.remarks || null, Number(id)]
  );
  return { ok: true };
}

async function deleteTempStay(id) {
  await coreDb().run('DELETE FROM core.workshop_temp_vehicle_stays WHERE id = ?', [Number(id)]);
  return { ok: true };
}

async function jobCostsheetPg(req, jobId) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const jid = Number(jobId);
  const job = await safeGet(ws, `
    SELECT j.*, a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec, p.name AS project_name
      FROM ${s}.job_cards j
      LEFT JOIN core.assets a ON a.id = j.asset_id
      LEFT JOIN core.projects p ON p.id = j.project_id
     WHERE j.id = ?
  `, [jid]);
  if (!job) return null;
  const [labour, issues, dailyWork] = await Promise.all([
    safeAll(ws, `SELECT * FROM ${s}.job_labour WHERE job_id = ? ORDER BY id`, [jid]),
    safeAll(ws, `SELECT * FROM ${s}.issues WHERE job_id = ? AND COALESCE(voided, FALSE) = FALSE ORDER BY id`, [jid]),
    safeAll(ws, `SELECT * FROM ${s}.job_daily_work WHERE job_id = ? ORDER BY work_date, id`, [jid]),
  ]);
  return {
    job,
    labour,
    issues,
    daily_work: dailyWork,
    totals: {
      labour: r2(job.labour_cost),
      material: r2(job.material_cost),
      oil: r2(job.oil_cost),
      general: r2(job.general_cost),
      external: r2(job.external_cost),
      total: r2(job.total_cost),
    },
  };
}

async function ongoingJobsPg(req) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const wsId = await scope.reportWsAsync(req.user, req.query && req.query.workshop_id);
  const wsFilter = wsId ? ' AND j.workshop_id = ?' : '';
  const wsParams = wsId ? [Number(wsId)] : [];
  const rows = await safeAll(ws, `
    SELECT j.id, j.job_no, j.type, j.status, CAST(j.requested_at AS TEXT) AS requested_at,
           j.description, j.labour_cost, j.material_cost, j.oil_cost, j.general_cost, j.external_cost, j.total_cost,
           a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec, p.name AS project_name
      FROM ${s}.job_cards j
      LEFT JOIN core.assets a ON a.id = j.asset_id
      LEFT JOIN core.projects p ON p.id = j.project_id
     WHERE COALESCE(j.status, '') NOT IN ('COMPLETED', 'CLOSED', 'REJECTED', 'CANCELLED', 'completed', 'closed', 'rejected', 'cancelled')${wsFilter}
     ORDER BY j.id DESC
     LIMIT 500
  `, wsParams);
  return { rows, count: rows.length };
}

async function jobsSummaryPg(req) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const rows = await safeAll(ws, `
    SELECT j.id, j.job_no, j.type, j.status, CAST(j.requested_at AS TEXT) AS requested_at,
           j.total_cost, a.code AS asset_code, p.name AS project_name
      FROM ${s}.job_cards j
      LEFT JOIN core.assets a ON a.id = j.asset_id
      LEFT JOIN core.projects p ON p.id = j.project_id
     ORDER BY j.id DESC
     LIMIT 300
  `);
  return { rows, count: rows.length };
}

async function overheadPreviewCostPg(req) {
  const ws = await workshopDb(req.user);
  const assetId = Number((req.query && req.query.asset_id) || 0);
  const month = String((req.query && req.query.month) || new Date().toISOString().slice(0, 7)).slice(0, 7);
  if (!assetId) return { asset_id: null, month, fuel_rs: 0, hire_rs: 0, total_rs: 0 };
  const fuel = await safeGet(ws, `
    SELECT COALESCE(SUM(total_cost_cents), 0) AS cents
      FROM core.fuel_issues
     WHERE asset_id = ? AND COALESCE(is_voided, FALSE) = FALSE AND LEFT(CAST(issue_date AS TEXT), 7) = ?
  `, [assetId, month], { cents: 0 });
  const fuelRs = r2(num(fuel.cents) / 100);
  return { asset_id: assetId, month, fuel_rs: fuelRs, hire_rs: 0, total_rs: fuelRs };
}

async function teardownPeriodsPg(req) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const rows = await safeAll(ws, `
    SELECT DISTINCT LEFT(CAST(requested_at AS TEXT), 7) AS period
      FROM ${s}.job_cards
     WHERE requested_at IS NOT NULL
     ORDER BY period DESC
     LIMIT 48
  `);
  const periods = rows.map((r) => r.period).filter(Boolean);
  return { periods, latest: periods[0] || new Date().toISOString().slice(0, 7) };
}

async function teardownSectionsPg() {
  const rows = await safeAll(coreDb(), 'SELECT * FROM core.fleet_sections ORDER BY sort_order ASC, name ASC');
  return { sections: rows };
}

async function teardownSummaryPg(req) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const period = String((req.query && (req.query.month || req.query.period)) || new Date().toISOString().slice(0, 7)).slice(0, 7);
  const rows = await safeAll(ws, `
    SELECT a.id AS asset_id, a.code AS asset_code, a.registration, a.type, a.current_project_id,
           p.name AS project_name,
           ROUND(COALESCE(SUM(j.labour_cost), 0)::numeric, 2) AS labour_cost,
           ROUND(COALESCE(SUM(j.material_cost + j.general_cost), 0)::numeric, 2) AS parts_cost,
           ROUND(COALESCE(SUM(j.oil_cost), 0)::numeric, 2) AS oil_cost,
           ROUND(COALESCE(SUM(j.external_cost), 0)::numeric, 2) AS external_cost,
           ROUND(COALESCE(SUM(j.total_cost), 0)::numeric, 2) AS total_cost
      FROM core.assets a
      LEFT JOIN core.projects p ON p.id = a.current_project_id
      LEFT JOIN ${s}.job_cards j ON j.asset_id = a.id AND LEFT(CAST(j.requested_at AS TEXT), 7) = ?
     GROUP BY a.id, a.code, a.registration, a.type, a.current_project_id, p.name
     ORDER BY total_cost DESC, a.code ASC
     LIMIT 500
  `, [period]);
  const grandTotal = r2(rows.reduce((acc, r) => acc + num(r.total_cost), 0));
  return { period, vehicles: rows, totals: { total_cost: grandTotal, vehicle_count: rows.length } };
}

async function teardownSectionsSummaryPg(req) {
  const [summary, secData] = await Promise.all([teardownSummaryPg(req), teardownSectionsPg()]);
  return {
    period: summary.period,
    sections: secData.sections.map((sec) => ({ ...sec, total_cost: 0, vehicle_count: 0 })),
    totals: summary.totals,
  };
}

async function teardownSitesSummaryPg(req) {
  const summary = await teardownSummaryPg(req);
  const bySite = new Map();
  for (const v of summary.vehicles) {
    const key = v.project_name || 'Unassigned';
    if (!bySite.has(key)) bySite.set(key, { project_id: v.current_project_id, project_name: key, vehicle_count: 0, total_cost: 0 });
    const entry = bySite.get(key);
    entry.vehicle_count += 1;
    entry.total_cost = r2(entry.total_cost + num(v.total_cost));
  }
  return { period: summary.period, sites: Array.from(bySite.values()), totals: summary.totals };
}

async function teardownVehiclePg(req, assetId) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const aid = Number(assetId);
  const asset = await safeGet(ws, `
    SELECT a.*, p.name AS project_name
      FROM core.assets a
      LEFT JOIN core.projects p ON p.id = a.current_project_id
     WHERE a.id = ?
  `, [aid]);
  if (!asset) return null;
  const jobs = await safeAll(ws, `
    SELECT id, job_no, type, status, CAST(requested_at AS TEXT) AS requested_at, total_cost
      FROM ${s}.job_cards
     WHERE asset_id = ?
     ORDER BY id DESC
     LIMIT 100
  `, [aid]);
  return { asset, jobs, total_cost: r2(jobs.reduce((acc, j) => acc + num(j.total_cost), 0)) };
}

module.exports = {
  monthlyRollupPg,
  monthlyAssetsPg,
  monthlyAssetDetailPg,
  pendingApprovalsPg,
  variancePg,
  dailyProgressPg,
  vehicleCostCompletePg,
  stockValuationPg,
  mrnAnalysisPg,
  issuesByVehiclePg,
  workshopsComparedPg,
  monthlyInputsPg,
  repairSectionsPg,
  workshopOverheadVehiclesPg,
  jobReportPg,
  teardownAssetPg,
  dailyReportPg,
  dailyHistoryPg,
  requestDelaysPg,
  overheadsPg,
  upsertFixedOverheadVehicle,
  updateFixedOverheadVehicle,
  deleteFixedOverheadVehicle,
  createTempStay,
  updateTempStay,
  deleteTempStay,
  jobCostsheetPg,
  ongoingJobsPg,
  jobsSummaryPg,
  overheadPreviewCostPg,
  teardownPeriodsPg,
  teardownSectionsPg,
  teardownSummaryPg,
  teardownSectionsSummaryPg,
  teardownSitesSummaryPg,
  teardownVehiclePg,
};
