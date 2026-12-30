'use strict';

/**
 * PostgreSQL Monthly Cost Report Engine (14-sheet ExcelJS workbook + preview +
 * Repair Sections Reconciler + itemized Repair Detail HTML).
 * Mirrors src/lib/monthly_cost_report.js and src/routes/reports.js 1:1 on PG16.
 */

const ExcelJS = require('exceljs');
const { coreDb, workshopDb } = require('../runtime');
const scope = require('../../lib/scope');
const workshops = require('../../lib/workshops');
const jobstate = require('../../lib/jobstate');
const mechanics = require('../../lib/mechanics');
const { loadLabourRateContextPg, toIsoDate } = require('./dailyWorkLabourPostgres');
const CanonicalCostingService = require('../../services/costing/CanonicalCostingService');
const money = require('../../lib/money');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');

const COMPANY = 'Edward and Christie (Pvt) Ltd — Badalgama W/S';
const MONEY = '#,##0.00';
const MONTHS = ['', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const SIG_TITLES = [
  { role: 'Prepared By', title: '(Cost Officer)' },
  { role: 'Checked By', title: '(Mechanical Engineer)' },
  { role: 'Approved By', title: '(Senior Operation Manager)' },
];
const TRANSPORT_POOL_RS = 482300;
const GW = '(general workshop)';
const REPORT_OIL_RE = /\b(engine\s*oil|15w[\s-]?40|20w[\s-]?50|10w[\s-]?30|5w[\s-]?30|5w[\s-]?40|sae\s*\d+|gear\s*oil|80w[\s-]?90|85w[\s-]?140|gl[\s-]?[45]|hydraulic\s*oil|aw[\s-]?(?:32|46|68)|vg[\s-]?(?:32|46|68)|atf|dexron|grease|ep[\s-]?[012]|lithium\s*grease)\b/i;

const num = (v) => (v == null ? 0 : Number(v) || 0);
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const dateOnly = (v) => toIsoDate(v);
const isReportOilDesc = (desc) => REPORT_OIL_RE.test(String(desc || ''));

function colL(n) {
  let s = '';
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = (n - m - 1) / 26;
  }
  return s;
}

const THIN = { style: 'thin', color: { argb: 'FF999999' } };
function border(c) { c.border = { top: THIN, left: THIN, bottom: THIN, right: THIN }; }
function headerCell(c) {
  c.font = { bold: true, size: 10 };
  c.alignment = { horizontal: 'center', vertical: 'middle', wrapText: true };
  c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEDEFF1' } };
  border(c);
  return c;
}
function moneyCell(ws, row, col, v) {
  const c = ws.getCell(row, col);
  c.value = r2(v);
  c.numFmt = MONEY;
  c.alignment = { horizontal: 'right' };
  border(c);
  return c;
}
function textCell(ws, row, col, v, opts) {
  const c = ws.getCell(row, col);
  c.value = v == null ? '' : v;
  c.alignment = { vertical: 'top', wrapText: !!(opts && opts.wrap) };
  border(c);
  return c;
}
function formulaMoney(ws, row, col, formula, result, bold) {
  const c = ws.getCell(row, col);
  c.value = { formula, result: r2(result) };
  c.numFmt = MONEY;
  c.alignment = { horizontal: 'right' };
  if (bold) c.font = { bold: true };
  border(c);
  return c;
}
function titleBand(ws, ncols, subtitle, period, companyTitle) {
  ws.mergeCells(1, 1, 1, ncols);
  const a = ws.getCell(1, 1);
  a.value = companyTitle || COMPANY;
  a.font = { bold: true, size: 13 };
  a.alignment = { horizontal: 'center' };
  ws.mergeCells(2, 1, 2, ncols);
  const b = ws.getCell(2, 1);
  b.value = subtitle + ' — ' + period;
  b.font = { bold: true, size: 11 };
  b.alignment = { horizontal: 'center' };
  ws.getRow(1).height = 20;
  ws.getRow(2).height = 18;
}
function signatures(ws, row, ncols) {
  const span = Math.max(1, Math.floor(ncols / 3));
  const cols = [1, 1 + span, 1 + 2 * span];
  cols.forEach((col, i) => {
    ws.getCell(row, col).value = '…................................';
    const rc = ws.getCell(row + 1, col);
    rc.value = SIG_TITLES[i].role;
    rc.font = { bold: true };
    ws.getCell(row + 2, col).value = SIG_TITLES[i].title;
  });
}

async function safeAll(db, sql, params = []) {
  try { return (await db.all(sql, params)) || []; } catch (err) { rethrowIfPgSqlError(err); return []; }
}
async function safeGet(db, sql, params = [], fallback = null) {
  try { return (await db.get(sql, params)) || fallback; } catch (err) { rethrowIfPgSqlError(err); return fallback; }
}

/**
 * Compute all monthly cost report sections in PostgreSQL with full parity to SQLite.
 */
async function buildMonthlyCostDataPg(req, year, month, { computeOverheadVehiclesSummaryPg }) {
  const ws = await workshopDb(req.user);
  const core = coreDb();
  const s = ws.schema;
  const ym = `${year}-${String(month).padStart(2, '0')}`;
  const period = `${MONTHS[month] || month} ${year}`;
  const wsId = await scope.reportWsAsync(req.user, (req.query && req.query.workshop_id) || (req.body && req.body.workshop_id));
  const defaultWsId = (await workshops.defaultIdAsync()) || 1;
  const effWsId = wsId ? Number(wsId) : null;
  const wsRow = effWsId ? await safeGet(core, 'SELECT id, name, code FROM core.workshops WHERE id = ?', [effWsId]) : null;
  const companyTitle = wsRow && wsRow.name ? `Edward and Christie (Pvt) Ltd — ${wsRow.name}` : COMPANY;

  const wsFilter = (col) => (effWsId ? ` AND COALESCE(${col}, ${defaultWsId}) = ${effWsId}` : '');

  // 1. Load manual inputs, labour rate context, workshop overhead vehicles, and primary datasets in parallel
  const [
    inputRows,
    rateCtx,
    ovData,
    closedRaw,
    sparesRaw,
    fabClosedRaw,
    fabPendingRaw,
    svcAllRows,
    tbRows,
    jlMonthRows,
    dwMonthRows,
  ] = await Promise.all([
    safeAll(ws, `
      SELECT id, year, month, sheet, seq, asset_id, vehicle, label, project, qty,
             rate::double precision AS rate,
             amount1::double precision AS amount1,
             amount2::double precision AS amount2,
             amount3::double precision AS amount3,
             note, CAST(line_date AS TEXT) AS line_date, workshop_id
        FROM ${s}.monthly_report_inputs
       WHERE year = ? AND month = ?${wsFilter('workshop_id')}
       ORDER BY workshop_id, sheet, seq, id
    `, [year, month]),
    loadLabourRateContextPg(ws, s),
    computeOverheadVehiclesSummaryPg(effWsId, year, month),
    safeAll(ws, `
      SELECT j.id, j.job_no, CAST(j.completed_at AS TEXT) AS completed_at,
             CAST(j.requested_at AS TEXT) AS requested_at, CAST(j.created_at AS TEXT) AS created_at,
             CAST(j.partial_closed_at AS TEXT) AS partial_closed_at,
             j.status, j.description, j.site, j.type,
             j.flat_labour::double precision AS flat_labour,
             COALESCE(j.outside_estimate, 0)::double precision AS outside_estimate,
             COALESCE(j.material_cost, 0)::double precision AS material,
             COALESCE(j.oil_cost, 0)::double precision AS oil,
             COALESCE(j.general_cost, 0)::double precision AS general,
             COALESCE(j.other_cost, 0)::double precision AS other,
             COALESCE(j.external_cost, 0)::double precision AS external_cost,
             j.field, j.field_km, j.field_location,
             a.type AS atype, a.registration AS reg, a.code AS code, a.ec_code AS ec,
             p.name AS project,
             COALESCE((SELECT SUM(jl.amount) FROM ${s}.job_labour jl WHERE jl.job_id = j.id AND TO_CHAR(jl.work_date, 'YYYY-MM') = ?), 0)::double precision AS labour,
             COALESCE((SELECT SUM(w.outside_labour) FROM ${s}.job_daily_work w WHERE w.job_id = j.id), 0)::double precision AS entry_outside_all,
             COALESCE((SELECT SUM(w.outside_labour) FROM ${s}.job_daily_work w WHERE w.job_id = j.id AND TO_CHAR(w.work_date, 'YYYY-MM') = ?), 0)::double precision AS entry_outside_month
        FROM ${s}.job_cards j
        LEFT JOIN core.assets a ON a.id = j.asset_id
        LEFT JOIN core.projects p ON p.id = j.project_id
       WHERE ${jobstate.reportClosedSql('j')}
         AND j.completed_at IS NOT NULL
         AND LEFT(CAST(j.completed_at AS TEXT), 7) = ?
         AND (j.description IS NULL OR (j.description NOT LIKE 'Stores materials%' AND j.description NOT LIKE 'auto-created container%'))
         AND COALESCE(j.type, 'repair') = 'repair'${wsFilter('j.workshop_id')}
       ORDER BY j.completed_at, j.id
    `, [ym, ym, ym]),
    safeAll(ws, `
      SELECT j.id, j.asset_id, j.description AS descr,
             COALESCE(j.material_cost, 0)::double precision AS material,
             a.type AS atype, a.registration AS reg, a.code AS code, a.ec_code AS ec, p.name AS project
        FROM ${s}.job_cards j
        LEFT JOIN core.assets a ON a.id = j.asset_id
        LEFT JOIN core.projects p ON p.id = j.project_id
       WHERE LEFT(COALESCE(CAST(j.completed_at AS TEXT), CAST(j.requested_at AS TEXT), CAST(j.created_at AS TEXT)), 7) = ?
         AND (j.description LIKE 'Stores materials%' OR j.description LIKE 'auto-created container%')
         AND COALESCE(j.material_cost, 0) > 0${wsFilter('j.workshop_id')}
       ORDER BY j.material_cost DESC, j.id
    `, [ym]),
    safeAll(ws, `
      SELECT j.id, j.job_no, CAST(j.completed_at AS TEXT) AS completed_at,
             CAST(j.requested_at AS TEXT) AS requested_at, CAST(j.created_at AS TEXT) AS created_at,
             j.status, j.description, j.site, j.type,
             COALESCE(j.outside_estimate, 0)::double precision AS outside_estimate,
             COALESCE(j.material_cost, 0)::double precision AS material,
             COALESCE(j.oil_cost, 0)::double precision AS oil,
             COALESCE(j.general_cost, 0)::double precision AS general,
             COALESCE(j.other_cost, 0)::double precision AS other,
             a.type AS atype, a.registration AS reg, a.code AS code, a.ec_code AS ec, p.name AS project,
             COALESCE((SELECT SUM(jl.amount) FROM ${s}.job_labour jl WHERE jl.job_id = j.id AND TO_CHAR(jl.work_date, 'YYYY-MM') = ?), 0)::double precision AS labour,
             COALESCE((SELECT SUM(w.outside_labour) FROM ${s}.job_daily_work w WHERE w.job_id = j.id), 0)::double precision AS entry_outside_all
        FROM ${s}.job_cards j
        LEFT JOIN core.assets a ON a.id = j.asset_id
        LEFT JOIN core.projects p ON p.id = j.project_id
       WHERE ${jobstate.reportClosedSql('j')}
         AND j.completed_at IS NOT NULL
         AND LEFT(CAST(j.completed_at AS TEXT), 7) = ?
         AND j.type = 'fabrication'${wsFilter('j.workshop_id')}
       ORDER BY j.completed_at, j.id
    `, [ym, ym]),
    safeAll(ws, `
      SELECT j.id, j.job_no, CAST(j.completed_at AS TEXT) AS completed_at,
             CAST(j.requested_at AS TEXT) AS requested_at, CAST(j.created_at AS TEXT) AS created_at,
             j.status, j.description, j.site, j.type,
             COALESCE(j.outside_estimate, 0)::double precision AS outside_estimate,
             a.type AS atype, a.registration AS reg, a.code AS code, a.ec_code AS ec, p.name AS project,
             COALESCE((SELECT SUM(jl.amount) FROM ${s}.job_labour jl WHERE jl.job_id = j.id AND TO_CHAR(jl.work_date, 'YYYY-MM') = ?), 0)::double precision AS labour,
             COALESCE((SELECT SUM(w.outside_labour) FROM ${s}.job_daily_work w WHERE w.job_id = j.id AND TO_CHAR(w.work_date, 'YYYY-MM') = ?), 0)::double precision AS entry_outside_month
        FROM ${s}.job_cards j
        LEFT JOIN core.assets a ON a.id = j.asset_id
        LEFT JOIN core.projects p ON p.id = j.project_id
       WHERE ${jobstate.reportPendingSql('j')}
         AND j.type = 'fabrication'
         AND LEFT(COALESCE(CAST(j.requested_at AS TEXT), CAST(j.created_at AS TEXT)), 7) <= ?
         AND (
           EXISTS (SELECT 1 FROM ${s}.job_daily_work w WHERE w.job_id = j.id AND TO_CHAR(w.work_date, 'YYYY-MM') = ?)
           OR EXISTS (SELECT 1 FROM ${s}.issues iss WHERE iss.job_id = j.id AND TO_CHAR(iss.issue_date, 'YYYY-MM') = ?)
           OR EXISTS (SELECT 1 FROM ${s}.mrn m WHERE m.job_id = j.id AND TO_CHAR(m.req_date, 'YYYY-MM') = ?)
         )${wsFilter('j.workshop_id')}
       ORDER BY COALESCE(j.requested_at, j.created_at) DESC, j.id DESC
    `, [ym, ym, ym, ym, ym, ym]),
    safeAll(ws, `
      SELECT sv.id, CAST(sv.service_date AS TEXT) AS service_date, sv.job_no, sv.vehicle_label,
             sv.site_location, sv.repair_details, sv.service_type, sv.performed_by_type,
             COALESCE(sv.outside_estimate, 0)::double precision AS outside_estimate,
             COALESCE(sv.labour_charge, 0)::double precision AS labour,
             COALESCE(sv.parts_subtotal, 0)::double precision AS parts,
             COALESCE(sv.sundry_amount, 0)::double precision AS sundry,
             COALESCE(sv.external_service_charge, 0)::double precision AS external_service_charge,
             COALESCE(sv.grand_total, 0)::double precision AS grand_total,
             COALESCE(sv.workshop_id, (SELECT jx.workshop_id FROM ${s}.job_cards jx WHERE jx.job_no = sv.job_no AND COALESCE(sv.job_no, '') <> '' ORDER BY jx.id DESC LIMIT 1), sv.store_id, ${defaultWsId})::int AS ws_id,
             sv.asset_id,
             a.type AS atype, a.registration AS reg, a.code AS code, a.ec_code AS ec,
             COALESCE((SELECT SUM(COALESCE(so.price, 0)) FROM ${s}.service_oils so WHERE so.service_id = sv.id), 0)::double precision AS oil,
             COALESCE((SELECT SUM(COALESCE(sp.amount, COALESCE(sp.qty, 1) * COALESCE(sp.rate, 0))) FROM ${s}.service_parts sp WHERE sp.service_id = sv.id), 0)::double precision AS other_parts,
             COALESCE((SELECT SUM(COALESCE(NULLIF(sf.price, 0), fp.unit_price, 0) * COALESCE(sf.qty, 1))
                         FROM ${s}.service_filters sf
                         LEFT JOIN core.filter_prices fp ON fp.filter_no_norm = sf.filter_no_norm
                        WHERE sf.service_id = sv.id), 0)::double precision AS calc_filters
        FROM ${s}.service_jobs sv
        LEFT JOIN core.assets a ON a.id = sv.asset_id
       WHERE COALESCE(sv.status, 'ACTIVE') <> 'VOIDED'
         AND TO_CHAR(sv.service_date, 'YYYY-MM') = ?
       ORDER BY sv.service_date, sv.id
    `, [ym]),
    safeAll(ws, `
      SELECT tbi.id, LOWER(COALESCE(tbi.kind, 'tyre')) AS kind,
             CAST(tbi.issue_date AS TEXT) AS issue_date, tbi.vehicle, tbi.qty, tbi.qty_raw,
             tbi.site, tbi.category,
             COALESCE(tbi.unit_price, tbp.unit_price, 0)::double precision AS unit_price
        FROM ${s}.tyre_battery_issues tbi
        LEFT JOIN core.tyre_battery_prices tbp ON tbp.kind = tbi.kind AND tbp.category_norm = tbi.category_norm
        LEFT JOIN ${s}.job_cards jt ON jt.id = tbi.job_id
       WHERE TO_CHAR(tbi.issue_date, 'YYYY-MM') = ?${wsFilter('COALESCE(jt.workshop_id, tbi.store_id)')}
       ORDER BY tbi.issue_date, tbi.id
    `, [ym]),
    safeAll(ws, `
      SELECT jl.id, jl.job_id, jl.mechanic,
             COALESCE(jl.hours, 0)::double precision AS hours,
             COALESCE(jl.rate, 0)::double precision AS rate,
             COALESCE(jl.amount, 0)::double precision AS amount,
             CAST(jl.work_date AS TEXT) AS work_date,
             a.type AS atype, a.registration AS reg, a.code AS code, a.ec_code AS ec,
             p.name AS project
        FROM ${s}.job_labour jl
        LEFT JOIN ${s}.job_cards j ON j.id = jl.job_id
        LEFT JOIN core.assets a ON a.id = j.asset_id
        LEFT JOIN core.projects p ON p.id = j.project_id
       WHERE TO_CHAR(jl.work_date, 'YYYY-MM') = ?${wsFilter('j.workshop_id')}
    `, [ym]),
    safeAll(ws, `
      SELECT w.id, w.job_id, CAST(w.work_date AS TEXT) AS work_date, w.mechanic, w.description,
             COALESCE(w.hours, 0)::double precision AS hours,
             COALESCE(w.is_external, FALSE) AS is_external,
             COALESCE(w.external_value, 0)::double precision AS external_value,
             COALESCE(w.outside_labour, 0)::double precision AS outside_labour,
             a.type AS atype, a.registration AS reg, a.code AS code, a.ec_code AS ec,
             p.name AS project
        FROM ${s}.job_daily_work w
        LEFT JOIN ${s}.job_cards j ON j.id = w.job_id
        LEFT JOIN core.assets a ON a.id = COALESCE(w.asset_id, j.asset_id)
        LEFT JOIN core.projects p ON p.id = j.project_id
       WHERE TO_CHAR(w.work_date, 'YYYY-MM') = ?${wsFilter('j.workshop_id')}
       ORDER BY w.work_date, w.id
    `, [ym]),
  ]);

  // Organize manual inputs by sheet
  const inputsBySheet = {
    fuel: [],
    other: [],
    salary: [],
    daily_outside: [],
    service_outside: [],
    pending: [],
    settings: [],
    mechanic_override: [],
    adj_service: [],
    adj_battery: [],
    adj_tyre: [],
    adj_oils: [],
    adj_general: [],
  };
  for (const r of inputRows) {
    const sh = String(r.sheet || 'other');
    if (!inputsBySheet[sh]) inputsBySheet[sh] = [];
    inputsBySheet[sh].push({ ...r, line_date: r.line_date ? dateOnly(r.line_date) : '' });
  }

  // Per-month configurable report parameters (defaults preserve historical months 100%)
  const settingsMap = new Map();
  for (const st of (inputsBySheet.settings || [])) {
    const k = String(st.label || '').trim().toLowerCase();
    if (k) settingsMap.set(k, num(st.amount1));
  }
  const transportPoolRs = settingsMap.has('transport_pool_rs') ? settingsMap.get('transport_pool_rs') : TRANSPORT_POOL_RS;
  const outsideUpliftFactor = settingsMap.has('outside_uplift_factor') && settingsMap.get('outside_uplift_factor') > 0
    ? settingsMap.get('outside_uplift_factor') : 1.67;
  const defaultMechRate = settingsMap.has('default_mechanic_rate') && settingsMap.get('default_mechanic_rate') > 0
    ? settingsMap.get('default_mechanic_rate') : 250;
  const reportSettings = {
    transport_pool_rs: r2(transportPoolRs),
    outside_uplift_factor: r2(outsideUpliftFactor),
    default_mechanic_rate: r2(defaultMechRate),
  };

  // 2. Pending Repair Jobs (manual override from monthly_report_inputs sheet 'pending', else open jobs with daily work in ym)
  const pendingManualNos = (inputsBySheet.pending || []).map((r) => String(r.label || '').trim()).filter(Boolean);
  let pendingRaw = [];
  if (pendingManualNos.length) {
    const ph = pendingManualNos.map(() => '?').join(',');
    const manualRows = await safeAll(ws, `
      SELECT j.id, j.job_no, CAST(j.completed_at AS TEXT) AS completed_at,
             CAST(j.requested_at AS TEXT) AS requested_at, CAST(j.created_at AS TEXT) AS created_at,
             CAST(j.partial_closed_at AS TEXT) AS partial_closed_at,
             j.status, j.description, j.site, j.type,
             j.flat_labour::double precision AS flat_labour,
             COALESCE(j.outside_estimate, 0)::double precision AS outside_estimate,
             j.field, j.field_km, j.field_location,
             a.type AS atype, a.registration AS reg, a.code AS code, a.ec_code AS ec, p.name AS project,
             COALESCE((SELECT SUM(jl.amount) FROM ${s}.job_labour jl WHERE jl.job_id = j.id AND TO_CHAR(jl.work_date, 'YYYY-MM') = ?), 0)::double precision AS labour,
             COALESCE((SELECT SUM(w.outside_labour) FROM ${s}.job_daily_work w WHERE w.job_id = j.id AND TO_CHAR(w.work_date, 'YYYY-MM') = ?), 0)::double precision AS entry_outside_month
        FROM ${s}.job_cards j
        LEFT JOIN core.assets a ON a.id = j.asset_id
        LEFT JOIN core.projects p ON p.id = j.project_id
       WHERE j.job_no IN (${ph})${wsFilter('j.workshop_id')}
    `, [ym, ym, ...pendingManualNos]);
    const byNo = new Map(manualRows.map((x) => [x.job_no, x]));
    for (const jn of pendingManualNos) {
      const row = byNo.get(jn);
      if (row && row.status !== jobstate.PARTIAL) pendingRaw.push(row);
    }
  } else {
    pendingRaw = await safeAll(ws, `
      SELECT j.id, j.job_no, CAST(j.completed_at AS TEXT) AS completed_at,
             CAST(j.requested_at AS TEXT) AS requested_at, CAST(j.created_at AS TEXT) AS created_at,
             CAST(j.partial_closed_at AS TEXT) AS partial_closed_at,
             j.status, j.description, j.site, j.type,
             j.flat_labour::double precision AS flat_labour,
             COALESCE(j.outside_estimate, 0)::double precision AS outside_estimate,
             j.field, j.field_km, j.field_location,
             a.type AS atype, a.registration AS reg, a.code AS code, a.ec_code AS ec, p.name AS project,
             COALESCE((SELECT SUM(jl.amount) FROM ${s}.job_labour jl WHERE jl.job_id = j.id AND TO_CHAR(jl.work_date, 'YYYY-MM') = ?), 0)::double precision AS labour,
             COALESCE((SELECT SUM(w.outside_labour) FROM ${s}.job_daily_work w WHERE w.job_id = j.id AND TO_CHAR(w.work_date, 'YYYY-MM') = ?), 0)::double precision AS entry_outside_month
        FROM ${s}.job_cards j
        LEFT JOIN core.assets a ON a.id = j.asset_id
        LEFT JOIN core.projects p ON p.id = j.project_id
       WHERE ${jobstate.reportPendingSql('j')}
         AND COALESCE(j.type, 'repair') = 'repair'
         AND (j.description IS NULL OR (j.description NOT LIKE 'Stores materials%' AND j.description NOT LIKE 'auto-created container%'))
         AND (
           j.job_no = '2025/10/R/759'
           OR j.job_no LIKE '2026/%'
           OR (
             j.job_no NOT LIKE '2025/%'
             AND j.job_no NOT LIKE '2024/%'
             AND j.job_no NOT LIKE '2023/%'
             AND j.job_no NOT LIKE '2022/%'
           )
         )
         AND LEFT(COALESCE(CAST(j.requested_at AS TEXT), CAST(j.created_at AS TEXT)), 7) <= ?
         AND EXISTS (SELECT 1 FROM ${s}.job_daily_work w WHERE w.job_id = j.id AND TO_CHAR(w.work_date, 'YYYY-MM') = ?)${wsFilter('j.workshop_id')}
       ORDER BY COALESCE(j.requested_at, j.created_at) DESC, j.id DESC
    `, [ym, ym, ym, ym]);
  }

  // Batch month-scoped material/oil/general costs for Pending Repair + Pending Fabrication jobs + Spares Supply descriptions (zero N+1)
  const pendingIds = pendingRaw.map((j) => Number(j.id));
  const fabPendingIds = fabPendingRaw.map((j) => Number(j.id));
  const allPendingIds = [...new Set([...pendingIds, ...fabPendingIds])];
  const sparesIds = sparesRaw.map((j) => Number(j.id));

  const useCanonical = CanonicalCostingService.isCanonicalCostingEnabled();
  const [pendPartsRows, pendShelfIssuesRows, pendOilRows, pendGenRows, fabPendIssuesRows, sparesPartsRows] = await Promise.all([
    allPendingIds.length ? safeAll(ws, `
      SELECT jp.job_id, jp.description, COALESCE(jp.qty, 0)::double precision AS qty,
             COALESCE(jp.unit_price, 0)::double precision AS unit_price
        FROM ${s}.job_parts jp
        JOIN ${s}.mrn_lines ml ON ml.id = jp.mrn_line_id
        JOIN ${s}.mrn m ON m.id = ml.mrn_id
       WHERE jp.job_id = ANY(?::bigint[])
         AND TO_CHAR(m.req_date, 'YYYY-MM') = ?
    `, [allPendingIds, ym]) : Promise.resolve([]),
    (useCanonical && pendingIds.length) ? safeAll(ws, `
      SELECT i.job_id, i.description, COALESCE(i.qty, 0)::double precision AS qty,
             COALESCE(i.unit_price, 0)::double precision AS unit_price,
             CAST(i.issue_date AS TEXT) AS issue_date
        FROM ${s}.issues i
       WHERE i.job_id = ANY(?::bigint[])
         AND COALESCE(i.voided, FALSE) = FALSE
         AND TO_CHAR(i.issue_date, 'YYYY-MM') = ?
         AND NOT EXISTS (
           SELECT 1
             FROM ${s}.job_parts jp
             JOIN ${s}.mrn_lines ml ON ml.id = jp.mrn_line_id
             JOIN ${s}.mrn m ON m.id = ml.mrn_id
            WHERE jp.job_id = i.job_id
              AND TO_CHAR(m.req_date, 'YYYY-MM') = ?
              AND ((jp.source_type = 'issue' AND jp.source_id = i.id)
                OR (i.mrn_line_id IS NOT NULL AND jp.mrn_line_id = i.mrn_line_id))
         )
    `, [pendingIds, ym, ym]) : Promise.resolve([]),
    pendingIds.length ? safeAll(ws, `
      SELECT sl.job_id,
             ROUND(COALESCE(SUM(ABS(sl.qty) * COALESCE(sl.unit_price, pr.unit_price, 0)), 0)::numeric, 2)::double precision AS v
        FROM ${s}.stock_ledger sl
        JOIN core.products pr ON pr.id = sl.product_id
       WHERE sl.job_id = ANY(?::bigint[])
         AND sl.kind = 'issue'
         AND COALESCE(pr.category, '') <> 'fuel'
         AND LOWER(COALESCE(pr.name, '')) NOT LIKE '%cotton waste%'
         AND COALESCE(sl.voided, FALSE) = FALSE
         AND sl.mtn_id IS NULL
         AND COALESCE(sl.consumer, '') <> 'Site Transfer'
         AND sl.mtn_no IS NULL
         AND TO_CHAR(sl.txn_date, 'YYYY-MM') = ?
       GROUP BY sl.job_id
    `, [pendingIds, ym]) : Promise.resolve([]),
    pendingIds.length ? safeAll(ws, `
      SELECT t.job_id,
             ROUND(COALESCE(SUM(ABS(t.qty) * COALESCE(t.unit_price, si.unit_cost, 0)), 0)::numeric, 2)::double precision AS v
        FROM ${s}.general_item_txns t
        JOIN ${s}.store_items si ON si.id = t.store_item_id
       WHERE t.job_id = ANY(?::bigint[])
         AND t.txn_type = 'issue'
         AND t.mtn_id IS NULL
         AND COALESCE(t.ref, '') <> 'MTN Transfer'
         AND TO_CHAR(t.txn_date, 'YYYY-MM') = ?
       GROUP BY t.job_id
    `, [pendingIds, ym]) : Promise.resolve([]),
    fabPendingIds.length ? safeAll(ws, `
      SELECT i.job_id, i.description, COALESCE(i.qty, 0)::double precision AS qty,
             COALESCE(i.unit_price, 0)::double precision AS unit_price
        FROM ${s}.issues i
       WHERE i.job_id = ANY(?::bigint[])
         AND COALESCE(i.voided, FALSE) = FALSE
         AND TO_CHAR(i.issue_date, 'YYYY-MM') = ?
         AND NOT EXISTS (
           SELECT 1
             FROM ${s}.job_parts jp
             JOIN ${s}.mrn_lines ml ON ml.id = jp.mrn_line_id
             JOIN ${s}.mrn m ON m.id = ml.mrn_id
            WHERE jp.job_id = i.job_id
              AND TO_CHAR(m.req_date, 'YYYY-MM') = ?
              AND ((jp.source_type = 'issue' AND jp.source_id = i.id)
                OR (i.mrn_line_id IS NOT NULL AND jp.mrn_line_id = i.mrn_line_id))
         )
    `, [fabPendingIds, ym, ym]) : Promise.resolve([]),
    sparesIds.length ? safeAll(ws, `
      SELECT job_id, description FROM ${s}.job_parts WHERE job_id = ANY(?::bigint[])
    `, [sparesIds]) : Promise.resolve([]),
  ]);

  const pendMatByJob = new Map();
  const pendOilPartsByJob = new Map();
  for (const p of pendPartsRows) {
    const jid = Number(p.job_id);
    const v = num(p.qty) * num(p.unit_price);
    const isOil = useCanonical
      ? ((await CanonicalCostingService.isLubricantName(core, p.description, `${ym}-01`)) || isReportOilDesc(p.description))
      : isReportOilDesc(p.description);
    if (isOil) {
      pendOilPartsByJob.set(jid, (pendOilPartsByJob.get(jid) || 0) + v);
    } else {
      pendMatByJob.set(jid, (pendMatByJob.get(jid) || 0) + v);
    }
  }
  if (useCanonical && pendShelfIssuesRows.length) {
    for (const p of pendShelfIssuesRows) {
      const jid = Number(p.job_id);
      const v = money.multiply(num(p.qty), num(p.unit_price));
      const isOil = (await CanonicalCostingService.isLubricantName(core, p.description, p.issue_date || `${ym}-01`)) || isReportOilDesc(p.description);
      if (isOil) {
        pendOilPartsByJob.set(jid, money.add(pendOilPartsByJob.get(jid) || 0, v));
      } else {
        pendMatByJob.set(jid, money.add(pendMatByJob.get(jid) || 0, v));
      }
    }
  }
  const pendOilSlByJob = new Map(pendOilRows.map((x) => [Number(x.job_id), num(x.v)]));
  const pendGenByJob = new Map(pendGenRows.map((x) => [Number(x.job_id), num(x.v)]));

  // Format Closed Jobs
  let closedSnapMap = null;
  if (useCanonical && closedRaw.length) {
    const closedIds = closedRaw.map((j) => Number(j.id));
    const snaps = await safeAll(ws, `
      SELECT job_id::bigint AS job_id,
             labour_cost::double precision AS labour_cost,
             material_cost::double precision AS material_cost,
             oil_cost::double precision AS oil_cost,
             general_cost::double precision AS general_cost,
             external_cost::double precision AS external_cost,
             other_cost::double precision AS other_cost,
             total_cost::double precision AS total_cost
        FROM ${s}.job_costs
       WHERE job_id = ANY(?::bigint[])
       ORDER BY id DESC
    `, [closedIds]);
    closedSnapMap = new Map();
    for (const sn of snaps) {
      if (!closedSnapMap.has(Number(sn.job_id))) closedSnapMap.set(Number(sn.job_id), sn);
    }
  }

  const closedJobs = closedRaw.map((j) => {
    const snap = closedSnapMap ? closedSnapMap.get(Number(j.id)) : null;
    const lab = useCanonical && snap ? r2(snap.labour_cost) : r2(num(j.flat_labour) > 0 ? j.flat_labour : j.labour);
    const mat = useCanonical && snap ? r2(snap.material_cost) : r2(j.material);
    const oil = useCanonical && snap ? r2(snap.oil_cost) : r2(j.oil);
    const gen = useCanonical && snap ? r2(snap.general_cost) : r2(j.general);
    const ext = useCanonical && snap ? r2(snap.external_cost) : r2(j.external_cost);
    const other = useCanonical && snap ? r2(snap.other_cost) : r2(j.other);
    const tot = useCanonical
      ? money.add(lab, mat, oil, gen, ext, other)
      : r2(lab + mat + oil + gen + other);
    const outEst = r2(num(j.outside_estimate) || num(j.entry_outside_all));
    return {
      id: num(j.id),
      job_no: j.job_no,
      type: j.type || 'repair',
      status: j.status,
      completed_at: j.completed_at,
      requested_at: j.requested_at,
      partial_closed_at: j.partial_closed_at,
      partly_closed: j.status === jobstate.PARTIAL,
      flat_labour: j.flat_labour != null ? r2(j.flat_labour) : null,
      atype: j.atype || '',
      reg: j.reg || j.code || '',
      code: j.code || '',
      ec: j.ec || '',
      vehicle: j.reg || j.code || '',
      asset_code: j.code || '',
      registration: j.reg || '',
      project: j.project || j.site || '',
      project_name: j.project || j.site || '',
      description: j.description || '',
      field: Boolean(j.field),
      field_km: j.field_km,
      labour: lab,
      labour_cost: lab,
      material: mat,
      material_cost: mat,
      oil,
      oil_cost: oil,
      general: gen,
      general_cost: gen,
      other,
      external: ext,
      external_cost: ext,
      outside_estimate: outEst,
      total: tot,
      total_cost: tot,
    };
  });

  // Format Pending Jobs (month-scoped costs only)
  const pendingJobs = pendingRaw.map((j) => {
    const jid = num(j.id);
    const lab = r2(num(j.flat_labour) > 0 ? j.flat_labour : j.labour);
    const mat = r2(pendMatByJob.get(jid) || 0);
    const oil = r2((pendOilPartsByJob.get(jid) || 0) + (pendOilSlByJob.get(jid) || 0));
    const gen = r2(pendGenByJob.get(jid) || 0);
    const other = 0;
    const tot = r2(lab + mat + oil + gen + other);
    const outEst = r2(num(j.outside_estimate) || num(j.entry_outside_month));
    return {
      id: jid,
      job_no: j.job_no,
      type: j.type || 'repair',
      status: j.status,
      completed_at: j.completed_at,
      requested_at: j.requested_at || j.created_at,
      flat_labour: j.flat_labour != null ? r2(j.flat_labour) : null,
      atype: j.atype || '',
      reg: j.reg || j.code || '',
      code: j.code || '',
      ec: j.ec || '',
      vehicle: j.reg || j.code || '',
      asset_code: j.code || '',
      registration: j.reg || '',
      project: j.project || j.site || '',
      project_name: j.project || j.site || '',
      description: j.description || '',
      field: Boolean(j.field),
      field_km: j.field_km,
      labour: lab,
      labour_cost: lab,
      material: mat,
      material_cost: mat,
      oil,
      oil_cost: oil,
      general: gen,
      general_cost: gen,
      other,
      external: 0,
      external_cost: 0,
      outside_estimate: outEst,
      total: tot,
      total_cost: tot,
    };
  });

  // Format Spares Supply (grouped per asset)
  const partsBySpareJob = {};
  for (const p of sparesPartsRows) {
    if (p.description) (partsBySpareJob[p.job_id] = partsBySpareJob[p.job_id] || []).push(p.description);
  }
  const spareMap = new Map();
  for (const x of sparesRaw) {
    const key = x.asset_id != null ? `a:${x.asset_id}` : `j:${x.id}`;
    let g = spareMap.get(key);
    if (!g) {
      g = { atype: '', reg: '', ec: '', project: '', material: 0, parts: [] };
      spareMap.set(key, g);
    }
    g.material += num(x.material);
    if (!g.atype && x.atype) g.atype = x.atype;
    if (!g.reg && (x.reg || x.ec || x.code)) g.reg = x.reg || x.ec || x.code;
    if (!g.ec && (x.ec || x.code)) g.ec = x.ec || x.code;
    if (!g.project && x.project) g.project = x.project;
    (partsBySpareJob[x.id] || []).forEach((d) => g.parts.push(d));
  }
  const sparesSupply = [...spareMap.values()]
    .map((g) => ({
      atype: g.atype,
      reg: g.reg,
      vehicle: g.reg,
      ec: g.ec,
      project: g.project,
      desc: g.parts.join('; '),
      items: g.parts.join('; '),
      material: r2(g.material),
      total_spares: r2(g.material),
      total: r2(g.material),
      total_cost: r2(g.material),
    }))
    .sort((a, b) => b.material - a.material);

  // Format Other Labour = job_labour in ym NOT on Closed or Pending repair jobs (one line per vehicle)
  const labourShownIds = new Set([...closedJobs.map((j) => j.id), ...pendingJobs.map((j) => j.id)]);
  const dailyOutsideManual = new Map();
  const dailyOutsideRows = [];
  for (const row of (inputsBySheet.daily_outside || [])) {
    const key = String(row.vehicle || '').trim().toLowerCase();
    if (key) {
      dailyOutsideManual.set(key, { amount1: num(row.amount1), line_date: row.line_date || '', note: row.note || '', vehicle: row.vehicle });
      dailyOutsideRows.push(row);
    }
  }

  const olLabByVeh = new Map();
  for (const jl of jlMonthRows) {
    if (jl.job_id != null && labourShownIds.has(Number(jl.job_id))) continue;
    const vehkey = jl.reg || jl.code || GW;
    if (!olLabByVeh.has(vehkey)) {
      olLabByVeh.set(vehkey, { atype: jl.atype || '', reg: vehkey, ec: jl.ec || '', project: jl.project || '', labour: 0 });
    }
    const g = olLabByVeh.get(vehkey);
    g.labour += num(jl.amount);
    if (!g.atype && jl.atype) g.atype = jl.atype;
    if (!g.ec && jl.ec) g.ec = jl.ec;
    if (!g.project && jl.project) g.project = jl.project;
  }

  const olDescByVeh = new Map();
  const olEntryOutByVeh = new Map();
  for (const w of dwMonthRows) {
    if (w.job_id != null && labourShownIds.has(Number(w.job_id))) continue;
    const vehkey = w.reg || w.code || GW;
    const lowKey = vehkey.trim().toLowerCase();
    if (w.description && String(w.description).trim()) {
      const list = olDescByVeh.get(vehkey) || [];
      if (!list.includes(w.description)) list.push(w.description);
      olDescByVeh.set(vehkey, list);
    }
    if (num(w.outside_labour) > 0) {
      olEntryOutByVeh.set(lowKey, r2((olEntryOutByVeh.get(lowKey) || 0) + num(w.outside_labour)));
    }
  }

  const seenOlKeys = new Set();
  const otherLabour = [...olLabByVeh.values()]
    .filter((g) => r2(g.labour) > 0)
    .map((g) => {
      const lowKey = String(g.reg || '').trim().toLowerCase();
      seenOlKeys.add(lowKey);
      const desc = (olDescByVeh.get(g.reg) || []).join('; ');
      const man = dailyOutsideManual.get(lowKey);
      const outside = r2(man && man.amount1 > 0 ? man.amount1 : (olEntryOutByVeh.get(lowKey) || 0));
      return {
        atype: g.atype,
        reg: g.reg,
        vehicle: g.reg,
        ec: g.ec,
        project: g.project,
        desc: desc || (man && man.note) || '',
        description: desc || (man && man.note) || '',
        line_date: (man && man.line_date) || '',
        note: (man && man.note) || '',
        labour: r2(g.labour),
        outside,
      };
    });
  for (const row of dailyOutsideRows) {
    const lowKey = String(row.vehicle || '').trim().toLowerCase();
    if (!lowKey || seenOlKeys.has(lowKey)) continue;
    seenOlKeys.add(lowKey);
    otherLabour.push({
      atype: '',
      reg: row.vehicle,
      vehicle: row.vehicle,
      ec: '',
      project: row.project || '',
      desc: row.note || 'Manual daily-work outside entry',
      description: row.note || 'Manual daily-work outside entry',
      line_date: row.line_date || '',
      note: row.note || '',
      labour: r2(num(row.amount2)),
      outside: r2(num(row.amount1)),
    });
  }
  otherLabour.sort((a, b) => (b.labour - a.labour) || (b.outside - a.outside));

  // Format Fabrication Jobs
  const fabMatIssuesByJob = new Map();
  const fabOilIssuesByJob = new Map();
  for (const iss of fabPendIssuesRows) {
    const jid = Number(iss.job_id);
    const v = num(iss.qty) * num(iss.unit_price);
    if (isReportOilDesc(iss.description)) fabOilIssuesByJob.set(jid, (fabOilIssuesByJob.get(jid) || 0) + v);
    else fabMatIssuesByJob.set(jid, (fabMatIssuesByJob.get(jid) || 0) + v);
  }
  const fabClosed = fabClosedRaw.map((j) => {
    const lab = r2(j.labour), mat = r2(j.material), oil = r2(j.oil), other = r2(num(j.general) + num(j.other));
    return {
      ...j,
      id: num(j.id),
      reg: j.reg || j.code || '',
      labour: lab, material: mat, oil, general: r2(j.general), other: r2(j.other),
      total: r2(lab + mat + oil + other),
      outside_estimate: r2(num(j.outside_estimate) || num(j.entry_outside_all)),
    };
  });
  const fabPending = fabPendingRaw.map((j) => {
    const jid = num(j.id);
    const lab = r2(j.labour);
    const mat = r2((pendMatByJob.get(jid) || 0) + (fabMatIssuesByJob.get(jid) || 0));
    const oil = r2((pendOilPartsByJob.get(jid) || 0) + (fabOilIssuesByJob.get(jid) || 0));
    return {
      ...j,
      id: jid,
      reg: j.reg || j.code || '',
      labour: lab, material: mat, oil, general: 0, other: 0,
      total: r2(lab + mat + oil),
      outside_estimate: r2(num(j.outside_estimate) || num(j.entry_outside_month)),
    };
  });
  const fabSums = {
    labour: r2([...fabClosed, ...fabPending].reduce((a, x) => a + x.labour, 0)),
    material: r2([...fabClosed, ...fabPending].reduce((a, x) => a + x.material, 0)),
    oil: r2([...fabClosed, ...fabPending].reduce((a, x) => a + x.oil, 0)),
    other: r2([...fabClosed, ...fabPending].reduce((a, x) => a + num(x.general) + num(x.other), 0)),
    total: r2([...fabClosed, ...fabPending].reduce((a, x) => a + x.total, 0)),
    outside: r2([...fabClosed, ...fabPending].reduce((a, x) => a + x.outside_estimate, 0)),
  };

  // Repair sums & subtotals
  const sumSec = (arr) => ({
    labour: r2(arr.reduce((a, x) => a + num(x.labour), 0)),
    material: r2(arr.reduce((a, x) => a + num(x.material), 0)),
    oil: r2(arr.reduce((a, x) => a + num(x.oil), 0)),
    general: r2(arr.reduce((a, x) => a + num(x.general), 0)),
    external: r2(arr.reduce((a, x) => a + num(x.external), 0)),
    other: r2(arr.reduce((a, x) => a + num(x.general) + num(x.other), 0)),
    total: r2(arr.reduce((a, x) => a + num(x.total || x.labour), 0)),
    outside: r2(arr.reduce((a, x) => a + num(x.outside_estimate != null ? x.outside_estimate : x.outside), 0)),
  });
  const closedSec = sumSec(closedJobs);
  const pendingSec = sumSec(pendingJobs);
  const otherLabourSec = {
    labour: r2(otherLabour.reduce((a, x) => a + num(x.labour), 0)),
    material: 0, oil: 0, other: 0,
    total: r2(otherLabour.reduce((a, x) => a + num(x.labour), 0)),
    outside: r2(otherLabour.reduce((a, x) => a + num(x.outside), 0)),
  };
  const sparesSec = {
    labour: 0,
    material: r2(sparesSupply.reduce((a, x) => a + num(x.material), 0)),
    oil: 0, other: 0,
    total: r2(sparesSupply.reduce((a, x) => a + num(x.material), 0)),
    outside: 0,
  };
  const repairSums = {
    labour: r2(closedSec.labour + pendingSec.labour + otherLabourSec.labour),
    material: r2(closedSec.material + pendingSec.material + sparesSec.material),
    oil: r2(closedSec.oil + pendingSec.oil),
    other: r2(closedSec.other + pendingSec.other),
    total: r2(closedSec.total + pendingSec.total + otherLabourSec.total + sparesSec.total),
    outside: r2(closedSec.outside + pendingSec.outside + otherLabourSec.outside),
  };

  // Exact daily work labour tally (split crews + effective-dated rates, fallback Rs 250 — matching reports.js:2205-2218)
  let totalDailyWorkLabour = 0;
  for (const w of dwMonthRows) {
    if (w.is_external) continue;
    const hrs = num(w.hours);
    if (!(hrs > 0)) continue;
    for (const raw of mechanics.splitMechanics(w.mechanic)) {
      const canonical = rateCtx.resolveName(raw);
      const rate = rateCtx.rateOnDate(canonical, w.work_date, defaultMechRate);
      totalDailyWorkLabour += hrs * rate;
    }
  }
  totalDailyWorkLabour = r2(totalDailyWorkLabour);
  const allocatedLabour = r2(closedSec.labour + pendingSec.labour + otherLabourSec.labour);
  const tallyDiff = r2(totalDailyWorkLabour - allocatedLabour);

  // 3. Service Cost (with proportional Rs 482,300 transport pool computed across all company services)
  const calcSvcSub = (sv) => {
    const oil = r2(sv.oil);
    const otherParts = r2(sv.other_parts);
    const filter = num(sv.calc_filters) > 0 ? r2(sv.calc_filters) : Math.max(0, r2(num(sv.parts) - oil - otherParts));
    const lab = r2(sv.labour);
    return { oil, otherParts, filter, lab, subCost: r2(lab + filter + oil + otherParts) };
  };
  const totalSvcSubAll = svcAllRows.reduce((acc, sv) => acc + calcSvcSub(sv).subCost, 0);
  const svcFiltered = effWsId ? svcAllRows.filter((sv) => Number(sv.ws_id) === effWsId) : svcAllRows;

  const serviceSums = { labour: 0, filter: 0, oil: 0, other: 0, sundry: 0, external_service_charge: 0, total: 0, subCost: 0, transport: 0, outsideNoTrn: 0, outsideWithTrn: 0 };
  const serviceRows = svcFiltered.map((sv) => {
    const { oil, otherParts, filter, lab, subCost } = calcSvcSub(sv);
    const outsideNoTrn = r2(sv.outside_estimate);
    const trnCost = totalSvcSubAll > 0 ? r2((transportPoolRs / totalSvcSubAll) * subCost) : 0;
    const outsideWithTrn = r2(trnCost + outsideNoTrn);
    const svcRowSundry = r2(sv.sundry);
    const svcRowExt = r2(sv.external_service_charge);
    serviceSums.labour += lab;
    serviceSums.filter += filter;
    serviceSums.oil += oil;
    serviceSums.other += otherParts;
    serviceSums.sundry += svcRowSundry;
    serviceSums.external_service_charge += svcRowExt;
    serviceSums.subCost += subCost;
    serviceSums.total += subCost;
    serviceSums.transport += trnCost;
    serviceSums.outsideNoTrn += outsideNoTrn;
    serviceSums.outsideWithTrn += outsideWithTrn;
    return {
      id: num(sv.id),
      is_manual: false,
      service_date: dateOnly(sv.service_date),
      job_no: sv.job_no || '',
      atype: sv.atype || '',
      reg: sv.reg || sv.code || sv.vehicle_label || '',
      code: sv.code || '',
      ec: sv.ec || '',
      vehicle: sv.reg || sv.code || sv.vehicle_label || '',
      site_location: sv.site_location || '',
      repair_details: sv.repair_details || 'service',
      performed_by_type: sv.performed_by_type || 'INTERNAL_WORKSHOP',
      labour: lab,
      filter,
      oil,
      other: otherParts,
      parts: r2(filter + oil + otherParts),
      sundry: r2(sv.sundry),
      external_service_charge: r2(sv.external_service_charge),
      subCost,
      transport: trnCost,
      outside_estimate: outsideNoTrn,
      outside: outsideNoTrn,
      outsideWithTrn,
      total: r2(subCost + num(sv.sundry) + num(sv.external_service_charge)),
    };
  });
  for (const r of (inputsBySheet.adj_service || [])) {
    const lab = r2(r.amount1);
    const otherAmt = r2(r.amount2);
    const outAmt = r2(r.amount3);
    const subCost = r2(lab + otherAmt);
    serviceSums.labour += lab;
    serviceSums.other += otherAmt;
    serviceSums.subCost += subCost;
    serviceSums.total += subCost;
    serviceSums.outsideNoTrn += outAmt;
    serviceSums.outsideWithTrn += outAmt;
    serviceRows.push({
      id: num(r.id),
      is_manual: true,
      service_date: r.line_date || '',
      job_no: 'MANUAL',
      atype: '',
      reg: r.vehicle || '',
      code: r.vehicle || '',
      ec: '',
      vehicle: r.vehicle || 'Manual Adjustment',
      site_location: r.project || '',
      repair_details: r.label || r.note || 'Manual service adjustment',
      performed_by_type: 'MANUAL',
      labour: lab,
      filter: 0,
      oil: 0,
      other: otherAmt,
      parts: otherAmt,
      sundry: 0,
      external_service_charge: 0,
      subCost,
      transport: 0,
      outside_estimate: outAmt,
      outside: outAmt,
      outsideWithTrn: outAmt,
      total: subCost,
      note: r.note || '',
    });
  }
  for (const k of Object.keys(serviceSums)) serviceSums[k] = r2(serviceSums[k]);

  // 4 & 5. Battery & Tyre Cost (live ledger + any manual sheet adjustments)
  const mapAdjTb = (kind, list) => (list || []).map((r) => {
    const q = num(r.qty) || 1;
    const up = num(r.rate) || num(r.amount1);
    return {
      id: num(r.id),
      is_manual: true,
      kind,
      issue_date: r.line_date || '',
      vehicle: r.vehicle || '',
      site: r.project || '',
      category: r.label || 'Manual adjustment',
      qty: q,
      unit_price: r2(up),
      cost: r2(q * up),
      note: r.note || '',
    };
  });
  // Fetch any direct non-job Battery & Tyre issues from cw.issues not already in tyre_battery_issues (e.g. post-Jul 2026)
  const extraTbIssues = await safeAll(ws, `
    SELECT i.id,
           CASE WHEN LOWER(COALESCE(i.category, '')) = 'battery' THEN 'battery' ELSE 'tyre' END AS kind,
           CAST(i.issue_date AS TEXT) AS issue_date,
           COALESCE(NULLIF(a.registration,''), NULLIF(a.code,''), 'General Workshop') AS vehicle,
           COALESCE(prj.name, '') AS site,
           COALESCE(NULLIF(TRIM(i.description),''), i.category) AS category,
           ABS(COALESCE(i.qty, 0))::double precision AS qty,
           COALESCE(i.unit_price, si.unit_cost, 0)::double precision AS unit_price
      FROM ${s}.issues i
      LEFT JOIN ${s}.store_items si ON si.id = i.store_item_id
      LEFT JOIN core.assets a ON a.id = i.asset_id
      LEFT JOIN core.projects prj ON prj.id = i.project_id
      LEFT JOIN ${s}.job_cards jc ON jc.id = i.job_id
     WHERE TO_CHAR(i.issue_date, 'YYYY-MM') = ?
       AND COALESCE(i.voided, FALSE) = FALSE
       AND i.job_id IS NULL
       AND LOWER(COALESCE(i.category, '')) IN ('battery', 'tyres & wheels')
       AND NOT EXISTS (
         SELECT 1 FROM ${s}.tyre_battery_issues tb
          WHERE CAST(tb.issue_date AS TEXT) = CAST(i.issue_date AS TEXT)
            AND (tb.asset_id = i.asset_id OR (i.min_no IS NOT NULL AND tb.min_number = i.min_no))
       )${wsFilter('COALESCE(jc.workshop_id, i.store_id)')}
     ORDER BY i.issue_date, i.id
  `, [ym]);

  const batteryRows = [
    ...tbRows.filter((r) => r.kind === 'battery').map((x) => ({
      ...x,
      id: num(x.id),
      is_manual: false,
      issue_date: dateOnly(x.issue_date),
      qty: num(x.qty),
      unit_price: r2(x.unit_price),
      cost: r2(num(x.qty) * num(x.unit_price)),
    })),
    ...extraTbIssues.filter((r) => r.kind === 'battery').map((x) => ({
      ...x,
      id: num(x.id),
      is_manual: false,
      issue_date: dateOnly(x.issue_date),
      qty: num(x.qty),
      unit_price: r2(x.unit_price),
      cost: r2(num(x.qty) * num(x.unit_price)),
    })),
    ...mapAdjTb('battery', inputsBySheet.adj_battery),
  ];
  const tyreRows = [
    ...tbRows.filter((r) => r.kind === 'tyre').map((x) => ({
      ...x,
      id: num(x.id),
      is_manual: false,
      issue_date: dateOnly(x.issue_date),
      qty: num(x.qty),
      unit_price: r2(x.unit_price),
      cost: r2(num(x.qty) * num(x.unit_price)),
    })),
    ...extraTbIssues.filter((r) => r.kind === 'tyre').map((x) => ({
      ...x,
      id: num(x.id),
      is_manual: false,
      issue_date: dateOnly(x.issue_date),
      qty: num(x.qty),
      unit_price: r2(x.unit_price),
      cost: r2(num(x.qty) * num(x.unit_price)),
    })),
    ...mapAdjTb('tyre', inputsBySheet.adj_tyre),
  ];
  const batteryTotal = r2(batteryRows.reduce((a, x) => a + x.cost, 0));
  const tyreTotal = r2(tyreRows.reduce((a, x) => a + x.cost, 0));

  // 6 & 7. Oils & Lubrication + General Items (excluding Repair-sheet jobs & Service oils; ABS(qty) for General!)
  const repairJobIdsSet = new Set([...closedJobs.map((j) => j.id), ...pendingJobs.map((j) => j.id)]);
  const svcSigSet = new Set(
    svcAllRows
      .filter((x) => x.asset_id != null && x.service_date)
      .map((x) => `${x.asset_id}|${dateOnly(x.service_date)}`)
  );

  const [rawOilRows, rawGitRows, rawDirectIssueRows] = await Promise.all([
    safeAll(ws, `
      SELECT sl.id, sl.job_id, sl.asset_id, CAST(sl.txn_date AS TEXT) AS txn_date,
             pr.name AS product, pr.unit, ABS(sl.qty)::double precision AS qty,
             COALESCE(sl.unit_price, pr.unit_price, 0)::double precision AS unit_price,
             (ABS(sl.qty) * COALESCE(sl.unit_price, pr.unit_price, 0))::double precision AS cost,
             sl.consumer, sl.consumer_type,
             a.registration AS reg, a.code AS code, prj.name AS project, jc.job_no
        FROM ${s}.stock_ledger sl
        JOIN core.products pr ON pr.id = sl.product_id
        LEFT JOIN core.assets a ON a.id = sl.asset_id
        LEFT JOIN core.projects prj ON prj.id = sl.project_id
        LEFT JOIN ${s}.job_cards jc ON jc.id = sl.job_id
       WHERE sl.kind = 'issue'
         AND COALESCE(pr.category, '') <> 'fuel'
         AND LOWER(COALESCE(pr.name, '')) NOT LIKE '%cotton waste%'
         AND COALESCE(sl.voided, FALSE) = FALSE
         AND sl.mtn_id IS NULL
         AND COALESCE(sl.consumer, '') <> 'Site Transfer'
         AND sl.mtn_no IS NULL
         AND COALESCE(sl.consumer_type, '') <> 'service'
         AND TO_CHAR(sl.txn_date, 'YYYY-MM') = ?${wsFilter('COALESCE(jc.workshop_id, sl.store_id)')}
       ORDER BY sl.txn_date, sl.id
    `, [ym]),
    safeAll(ws, `
      SELECT t.id, CAST(t.txn_date AS TEXT) AS txn_date, si.name AS item,
             ABS(t.qty)::double precision AS qty,
             COALESCE(t.unit_price, si.unit_cost, 0)::double precision AS unit_price,
             (ABS(t.qty) * COALESCE(t.unit_price, si.unit_cost, 0))::double precision AS cost,
             t.ref, a.registration AS reg, a.code AS code, jc.job_no,
             t.source_issue_id, t.job_id
        FROM ${s}.general_item_txns t
        JOIN ${s}.store_items si ON si.id = t.store_item_id
        LEFT JOIN core.assets a ON a.id = t.asset_id
        LEFT JOIN ${s}.job_cards jc ON jc.id = t.job_id
       WHERE t.txn_type = 'issue'
         AND t.mtn_id IS NULL
         AND COALESCE(t.ref, '') <> 'MTN Transfer'
         AND TO_CHAR(t.txn_date, 'YYYY-MM') = ?${wsFilter('COALESCE(jc.workshop_id, t.store_id)')}
       ORDER BY t.txn_date, t.id
    `, [ym]),
    safeAll(ws, `
      SELECT i.id, CAST(i.issue_date AS TEXT) AS txn_date, i.description AS item,
             ABS(i.qty)::double precision AS qty,
             COALESCE(i.unit_price, si.unit_cost, 0)::double precision AS unit_price,
             (ABS(i.qty) * COALESCE(i.unit_price, si.unit_cost, 0))::double precision AS cost,
             i.min_no AS ref, i.purpose AS consumer,
             a.registration AS reg, a.code AS code, jc.job_no, i.category, i.job_id
        FROM ${s}.issues i
        LEFT JOIN ${s}.store_items si ON si.id = i.store_item_id
        LEFT JOIN core.assets a ON a.id = i.asset_id
        LEFT JOIN ${s}.job_cards jc ON jc.id = i.job_id
       WHERE TO_CHAR(i.issue_date, 'YYYY-MM') = ?
         AND COALESCE(i.voided, FALSE) = FALSE
         AND (
           (i.grn_id IS NULL AND i.mrn_no IS NULL AND i.mrn_line_id IS NULL)
           OR (i.job_id IS NULL AND LOWER(COALESCE(i.category, '')) IN ('general items', 'general item', 'general', 'consumables', 'hardware & fasteners', 'welding & gas'))
         )
         AND (i.source_table IS NULL OR i.source_table NOT IN ('general_item_txns', 'stock_ledger'))
         AND NOT EXISTS (SELECT 1 FROM ${s}.stock_ledger sl WHERE sl.source_issue_id = i.id)
         AND NOT EXISTS (SELECT 1 FROM ${s}.general_item_txns git WHERE git.source_issue_id = i.id)
         AND NOT EXISTS (
           SELECT 1 FROM ${s}.job_parts jp
            WHERE jp.job_id = i.job_id
              AND (jp.source_type = 'issue' OR jp.mrn_line_id = i.id OR LOWER(TRIM(jp.description)) = LOWER(TRIM(i.description)))
         )
         AND COALESCE(i.category, '') NOT IN ('Battery', 'Tyres & Wheels', 'Filters')
         AND LOWER(COALESCE(i.description, '')) NOT LIKE '%filter%'${wsFilter('COALESCE(jc.workshop_id, i.store_id)')}
       ORDER BY i.issue_date, i.id
    `, [ym]),
  ]);

  const oilRows = [
    ...rawOilRows.filter((x) =>
      (x.job_id == null || !repairJobIdsSet.has(Number(x.job_id))) &&
      !(x.asset_id != null && svcSigSet.has(`${x.asset_id}|${dateOnly(x.txn_date)}`))
    ).map((x) => ({
      ...x,
      id: num(x.id),
      is_manual: false,
      txn_date: dateOnly(x.txn_date),
      qty: num(x.qty),
      unit_price: r2(x.unit_price),
      cost: r2(x.cost),
    })),
    ...(inputsBySheet.adj_oils || []).map((r) => {
      const q = num(r.qty) || 1;
      const up = num(r.rate) || num(r.amount1);
      return {
        id: num(r.id),
        is_manual: true,
        txn_date: r.line_date || '',
        product: r.label || 'Manual oil entry',
        unit: 'L',
        qty: q,
        unit_price: r2(up),
        cost: r2(q * up),
        reg: r.vehicle || '',
        code: r.vehicle || '',
        project: r.project || '',
        consumer: r.note || 'Manual',
        note: r.note || '',
      };
    }),
  ];
  const oilsTotal = r2(oilRows.reduce((a, x) => a + r2(x.cost), 0));

  const gitRows = rawGitRows.filter((r) => {
    if (r.job_id != null && repairJobIdsSet.has(Number(r.job_id))) return false;
    if (isReportOilDesc(r.item)) return false;
    if (String(r.item || '').toLowerCase().includes('filter')) return false;
    return true;
  }).map((r) => ({ ...r, id: num(r.id), is_manual: false, source_kind: 'git', txn_date: dateOnly(r.txn_date), qty: num(r.qty), unit_price: r2(r.unit_price), cost: r2(r.cost) }));
  const coveredIssueIds = new Set(gitRows.filter((r) => r.source_issue_id != null).map((r) => Number(r.source_issue_id)));
  const extraGen = rawDirectIssueRows.filter((iss) => {
    if (coveredIssueIds.has(Number(iss.id))) return false;
    if (iss.job_id != null && repairJobIdsSet.has(Number(iss.job_id))) return false;
    if (isReportOilDesc(iss.item)) return false;
    return true;
  }).map((r) => ({ ...r, id: num(r.id), is_manual: false, source_kind: 'issue', txn_date: dateOnly(r.txn_date), qty: num(r.qty), unit_price: r2(r.unit_price), cost: r2(r.cost) }));
  const manualGen = (inputsBySheet.adj_general || []).map((r) => {
    const q = num(r.qty) || 1;
    const up = num(r.rate) || num(r.amount1);
    return {
      id: num(r.id),
      is_manual: true,
      source_kind: 'manual',
      txn_date: r.line_date || '',
      item: r.label || 'Manual general item',
      qty: q,
      unit_price: r2(up),
      cost: r2(q * up),
      reg: r.vehicle || '',
      code: r.vehicle || '',
      ref: r.note || 'MANUAL',
      note: r.note || '',
    };
  });
  const generalRows = [...gitRows, ...extraGen, ...manualGen].sort((a, b) =>
    String(a.txn_date).localeCompare(String(b.txn_date)) || (Number(a.id) - Number(b.id))
  );
  const generalTotal = r2(generalRows.reduce((a, x) => a + r2(x.cost), 0));
  const generalPriced = generalRows.filter((x) => r2(x.cost) > 0).length;

  // 8. Fuel & Rental Cost (from manual inputs)
  const fuelInputs = inputsBySheet.fuel || [];
  let fuelQty = 0, fuelCost = 0, fuelRental = 0;
  const fuelRows = fuelInputs.map((x) => {
    const litres = num(x.qty), rate = num(x.rate), cost = r2(litres * rate);
    const ratio = num(x.amount1), rRate = num(x.amount2), minRate = num(x.amount3);
    const rentalCost = r2(
      ratio > 0
        ? (ratio > 5 ? Math.max(litres * ratio * rRate, minRate * rRate) : Math.max((litres / ratio) * rRate, minRate * rRate))
        : num(x.note)
    );
    fuelQty += litres;
    fuelCost += cost;
    fuelRental += rentalCost;
    return { ...x, litres, rate, cost, ratio, rRate, minRate, rentalCost };
  });
  fuelQty = r2(fuelQty);
  fuelCost = r2(fuelCost);
  fuelRental = r2(fuelRental);

  // 9. Salaries Cost (Staff manual inputs + Attendance-based Staff & Labour Mechanics: Real Day Rate × Working Days + OT)
  const mechanicsLib = require('../../lib/mechanics');
  const salaryManualInputs = inputsBySheet.salary || [];
  const [attMonthRows, mechAliasRows] = await Promise.all([
    safeAll(ws, `
      SELECT m.id, m.name, COALESCE(m.worker_type, 'labour') AS worker_type, m.designation,
             COALESCE(m.salary_basis, 'hourly') AS salary_basis, m.monthly_salary, m.daily_rate, m.ot_rate,
             (SELECT lr.rate FROM ${s}.labour_rates lr WHERE lr.mechanic = m.name ORDER BY lr.effective_from DESC, lr.id DESC LIMIT 1) AS hourly_rate,
             ma.status, ma.time_in, ma.time_out, ma.break_minutes, COALESCE(ma.ot_hours, 0)::double precision AS ot_hours
        FROM ${s}.mechanic_attendance ma
        JOIN ${s}.mechanics m ON m.id = ma.mechanic_id
       WHERE TO_CHAR(ma.work_date, 'YYYY-MM') = ?
    `, [ym]),
    safeAll(ws, `SELECT raw_norm, mechanic_id FROM ${s}.mechanic_aliases WHERE mechanic_id IS NOT NULL`),
  ]);
  const aliasToMechId = new Map();
  for (const al of (mechAliasRows || [])) {
    if (al.raw_norm && al.mechanic_id != null) aliasToMechId.set(String(al.raw_norm), Number(al.mechanic_id));
  }

  const attByWorker = new Map();
  for (const ar of attMonthRows) {
    const wid = Number(ar.id);
    const cur = attByWorker.get(wid) || {
      id: wid,
      name: String(ar.name || '').trim(),
      worker_type: String(ar.worker_type || 'labour').toLowerCase(),
      designation: ar.designation || '',
      salary_basis: String(ar.salary_basis || 'hourly').toLowerCase(),
      monthly_salary: ar.monthly_salary != null ? num(ar.monthly_salary) : 0,
      daily_rate: ar.daily_rate != null ? num(ar.daily_rate) : 0,
      ot_rate: ar.ot_rate != null ? num(ar.ot_rate) : 0,
      hourly_rate: ar.hourly_rate != null ? num(ar.hourly_rate) : 0,
      paid_days: 0,
      present_days: 0,
      absent_days: 0,
      attended_hours: 0,
      ot_hours: 0,
    };
    const st = String(ar.status || '').toLowerCase();
    cur.ot_hours += num(ar.ot_hours);
    if (st === 'present') {
      cur.paid_days += 1;
      cur.present_days += 1;
      let hrs = 8;
      if (ar.time_in && ar.time_out && /^\d{2}:\d{2}/.test(ar.time_in) && /^\d{2}:\d{2}/.test(ar.time_out)) {
        const [h1, m1] = String(ar.time_in).split(':').map(Number);
        const [h2, m2] = String(ar.time_out).split(':').map(Number);
        let span = (h2 * 60 + m2) - (h1 * 60 + m1);
        if (span < 0) span += 1440;
        const mins = span - (Number(ar.break_minutes) || 0);
        if (mins > 0) hrs = mins / 60;
      }
      cur.attended_hours += hrs;
    } else if (st === 'half_day') {
      cur.paid_days += 0.5;
      cur.present_days += 0.5;
      let hrs = 4;
      if (ar.time_in && ar.time_out && /^\d{2}:\d{2}/.test(ar.time_in) && /^\d{2}:\d{2}/.test(ar.time_out)) {
        const [h1, m1] = String(ar.time_in).split(':').map(Number);
        const [h2, m2] = String(ar.time_out).split(':').map(Number);
        let span = (h2 * 60 + m2) - (h1 * 60 + m1);
        if (span < 0) span += 1440;
        const mins = span - (Number(ar.break_minutes) || 0);
        if (mins > 0) hrs = mins / 60;
      }
      cur.attended_hours += hrs;
    } else if (st === 'holiday' || st === 'leave') {
      cur.paid_days += 1;
    } else if (st === 'absent') {
      cur.absent_days += 1;
    }
    attByWorker.set(wid, cur);
  }

  const calcAttendanceSalary = (w) => {
    const otWages = r2((w.ot_hours || 0) * (w.ot_rate || 0));
    let normalWages = 0;
    if (w.paid_days > 0) {
      if ((w.salary_basis === 'daily' || w.daily_rate > 0) && w.daily_rate > 0) {
        normalWages = r2(w.paid_days * w.daily_rate);
      } else if (w.monthly_salary > 0) {
        const deduction = w.absent_days * (w.monthly_salary / 30);
        normalWages = r2(Math.max(0, w.monthly_salary - deduction));
      } else if (w.hourly_rate > 0) {
        normalWages = r2(w.attended_hours * w.hourly_rate);
      }
    }
    const amount = r2(normalWages + otWages);
    const rate = w.paid_days > 0 ? r2(amount / w.paid_days) : (w.daily_rate || w.hourly_rate || 0);
    return { amount, normalWages, otWages, rate };
  };

  const manualStaffKeys = new Set(salaryManualInputs.map((x) => mechanicsLib.normalizeMechanic(x.label || '')).filter(Boolean));
  const attendanceStaffRows = [];
  const attLabourById = new Map();
  const attLabourByNorm = new Map();
  for (const w of attByWorker.values()) {
    w.attended_hours = r2(w.attended_hours);
    w.paid_days = r2(w.paid_days);
    w.ot_hours = r2(w.ot_hours);
    const normName = mechanicsLib.normalizeMechanic(w.name);
    if (w.worker_type === 'staff') {
      if ((w.paid_days > 0 || w.ot_hours > 0) && !manualStaffKeys.has(normName)) {
        const { amount, normalWages, otWages, rate } = calcAttendanceSalary(w);
        attendanceStaffRows.push({
          mechanic_id: w.id,
          label: w.name,
          qty: w.paid_days,
          days_present: w.paid_days,
          daily_rate: w.daily_rate || 0,
          ot_hours: w.ot_hours || 0,
          ot_rate: w.ot_rate || 0,
          normal_wages: normalWages,
          ot_wages: otWages,
          project: w.designation || 'Workshop Staff',
          rate: w.daily_rate || rate,
          amount1: amount,
          note: w.daily_rate > 0
            ? `${w.paid_days}d × Rs ${w.daily_rate}${w.ot_hours ? ` + ${w.ot_hours}h OT` : ''}`
            : `Auto from Attendance (${w.paid_days}d${w.ot_hours ? ` + ${w.ot_hours}h OT` : ''})`,
          source: 'attendance',
        });
      }
    } else {
      attLabourById.set(w.id, w);
      if (normName) attLabourByNorm.set(normName, w);
    }
  }
  attendanceStaffRows.sort((a, b) => String(a.label || '').localeCompare(String(b.label || '')));
  const salaryInputs = [...salaryManualInputs, ...attendanceStaffRows];
  const staffSalaryTotal = r2(salaryInputs.reduce((a, x) => a + num(x.amount1), 0));
  const staffOverheadTop8 = staffSalaryTotal;
  const mechOverrideMap = new Map();
  for (const ov of (inputsBySheet.mechanic_override || [])) {
    const nm = String(ov.label || '').trim();
    if (!nm) continue;
    mechOverrideMap.set(mechanicsLib.normalizeMechanic(nm), {
      mechanic: nm,
      override_amount: ov.amount1 != null && ov.amount1 !== '' ? r2(ov.amount1) : null,
      note: ov.note || '',
    });
  }
  const mechAggByNorm = new Map();
  for (const jl of jlMonthRows) {
    const nm = String(jl.mechanic || '').trim();
    if (!nm) continue;
    const norm = mechanicsLib.normalizeMechanic(nm);
    const aliasMid = aliasToMechId.get(norm);
    const attMatch = attLabourByNorm.get(norm) || (aliasMid ? attLabourById.get(aliasMid) : null);
    const canonName = attMatch ? attMatch.name : nm;
    const canonKey = mechanicsLib.normalizeMechanic(canonName);
    const cur = mechAggByNorm.get(canonKey) || { mechanic: canonName, hours: 0, amount: 0, attInfo: attMatch || null };
    cur.hours += num(jl.hours);
    cur.amount += num(jl.amount);
    if (!cur.attInfo && attMatch) cur.attInfo = attMatch;
    mechAggByNorm.set(canonKey, cur);
  }
  const seenMechKeys = new Set();
  const mechanicSalaries = [...mechAggByNorm.entries()].map(([key, m]) => {
    seenMechKeys.add(key);
    const ov = mechOverrideMap.get(key);
    const attInfo = m.attInfo || attLabourByNorm.get(key);
    const attCalc = attInfo ? calcAttendanceSalary(attInfo) : null;
    // Strictly use Real Day Rate × Working Days (+ OT) when attendance daily_rate or monthly_salary is configured
    const hasSalaryRate = Boolean(attInfo && (attInfo.daily_rate > 0 || attInfo.monthly_salary > 0));
    const calcAmt = hasSalaryRate ? attCalc.amount : r2(m.amount + (attCalc ? attCalc.otWages : 0));
    const ovAmt = ov && ov.override_amount != null ? ov.override_amount : null;
    return {
      mechanic_id: attInfo ? attInfo.id : null,
      mechanic: m.mechanic,
      hours: r2(m.hours),
      rate: m.hours ? r2(calcAmt / m.hours) : (attInfo ? (attInfo.daily_rate || attInfo.hourly_rate || 0) : 0),
      daily_rate: attInfo ? attInfo.daily_rate : 0,
      days_present: attInfo ? attInfo.paid_days : 0,
      attended_hours: attInfo ? attInfo.attended_hours : 0,
      ot_hours: attInfo ? attInfo.ot_hours : 0,
      ot_rate: attInfo ? attInfo.ot_rate : 0,
      normal_wages: attCalc ? attCalc.normalWages : 0,
      ot_wages: attCalc ? attCalc.otWages : 0,
      workdone_price: r2(m.amount),
      calc_amount: calcAmt,
      override_amount: ovAmt,
      amount: ovAmt != null ? ovAmt : calcAmt,
      note: (ov && ov.note) || (attInfo && attInfo.daily_rate > 0 ? `${attInfo.paid_days}d × Rs ${attInfo.daily_rate}${attInfo.ot_hours ? ` + ${attInfo.ot_hours}h OT` : ''}` : ''),
    };
  });
  for (const [key, w] of attLabourByNorm.entries()) {
    if (!seenMechKeys.has(key) && (w.paid_days > 0 || w.ot_hours > 0)) {
      seenMechKeys.add(key);
      const ov = mechOverrideMap.get(key);
      const { amount: attAmt, normalWages, otWages } = calcAttendanceSalary(w);
      const ovAmt = ov && ov.override_amount != null ? ov.override_amount : null;
      const effAmt = ovAmt != null ? ovAmt : attAmt;
      mechanicSalaries.push({
        mechanic_id: w.id,
        mechanic: w.name,
        hours: 0,
        rate: w.daily_rate || w.hourly_rate || 0,
        daily_rate: w.daily_rate || 0,
        days_present: w.paid_days,
        attended_hours: w.attended_hours,
        ot_hours: w.ot_hours || 0,
        ot_rate: w.ot_rate || 0,
        normal_wages: normalWages,
        ot_wages: otWages,
        workdone_price: 0,
        calc_amount: attAmt,
        override_amount: ovAmt,
        amount: effAmt,
        note: (ov && ov.note) || (w.daily_rate > 0 ? `${w.paid_days}d × Rs ${w.daily_rate}${w.ot_hours ? ` + ${w.ot_hours}h OT` : ''}` : `From Attendance (${w.paid_days}d)`),
      });
    }
  }
  mechanicSalaries.sort((a, b) => String(a.mechanic || '').localeCompare(String(b.mechanic || '')));
  for (const [key, ov] of mechOverrideMap.entries()) {
    if (!seenMechKeys.has(key) && ov.override_amount != null) {
      mechanicSalaries.push({
        mechanic: ov.mechanic,
        hours: 0,
        rate: 0,
        days_present: 0,
        attended_hours: 0,
        calc_amount: 0,
        override_amount: ov.override_amount,
        amount: ov.override_amount,
        note: ov.note || '',
      });
    }
  }
  mechanicSalaries.sort((a, b) => b.amount - a.amount);
  const mechanicLabourTotal = r2(mechanicSalaries.reduce((a, m) => a + m.amount, 0));

  // 10. Other Cost (manual inputs + Workshop Overhead Vehicles Fuel & Hire)
  const otherManualInputs = inputsBySheet.other || [];
  const otherManualTotal = r2(otherManualInputs.reduce((a, x) => a + num(x.amount1), 0));
  const ovSum = ovData.summary || { fixed_count: 0, stays_count: 0, fuel_total: 0, hire_total: 0, grand_total: 0 };
  const otherTotal = r2(otherManualTotal + num(ovSum.grand_total));

  // Overlap warnings: workshop vehicles also entered on Sheet 8 Fuel
  const fuelVehSet = new Set(fuelInputs.map((f) => String(f.vehicle || '').trim().toUpperCase()).filter(Boolean));
  const ovEntries = [...(ovData.fixed || []), ...(ovData.stays || [])];
  const overlapWarnings = [];
  for (const v of ovEntries) {
    const reg = String(v.reg_no || v.registration || v.code || '').trim().toUpperCase();
    if (reg && fuelVehSet.has(reg)) overlapWarnings.push({ vehicle: reg });
  }

  // 11. Total Cost & 12. Material Summary (matching monthly_cost_report.js buildTotal / buildMaterialSummary)
  const repairSundry = r2((repairSums.labour + repairSums.material + repairSums.oil + repairSums.other) * 0.01);
  const serviceSundry = r2((serviceSums.labour + serviceSums.filter + serviceSums.oil + serviceSums.other) * 0.01);
  const fabSundry = r2((fabSums.labour + fabSums.material + fabSums.oil + fabSums.other) * 0.01);
  const totalSundry = r2(repairSundry + serviceSundry + fabSundry);

  const totalWorkDoneLabour = r2(repairSums.labour + serviceSums.labour + fabSums.labour + staffOverheadTop8);
  const totalSparesCol = r2(repairSums.material + serviceSums.filter + fabSums.material + tyreTotal + batteryTotal);
  const totalLubricantsCol = r2(repairSums.oil + serviceSums.oil + fabSums.oil + oilsTotal);
  const totalOtherMatCol = r2(repairSums.other + serviceSums.other + fabSums.other + generalTotal);
  const totalMaterials = r2(totalSparesCol + totalLubricantsCol + totalOtherMatCol);
  const totWages = r2(staffSalaryTotal + mechanicLabourTotal);
  const totalOverheadsCol = r2((fuelCost + fuelRental) + totWages + otherTotal);
  const grandTotal = r2(
    (repairSums.material + repairSums.oil + repairSums.other + repairSundry)
    + (serviceSums.filter + serviceSums.oil + serviceSums.other + serviceSundry)
    + (fabSums.material + fabSums.oil + fabSums.other + fabSundry)
    + tyreTotal + batteryTotal + oilsTotal + generalTotal
    + totalOverheadsCol
  );

  // 13 & 14. Make-or-Buy Profit/Loss, Cost Comparison & Job-wise Comparison (EXACT SQLite formulas)
  const repCLab = closedSec.labour;
  const repPLab = pendingSec.labour;
  const repOLab = otherLabourSec.labour;
  const repCOut = closedSec.outside;
  const repPOut = pendingSec.outside;
  const repOOut = otherLabourSec.outside;
  const svcLab = serviceSums.labour;
  const svcOut = serviceSums.outsideWithTrn;
  const fabOut = fabSums.outside;

  const totOurLab = r2(repCLab + repPLab + repOLab + svcLab);
  const totOutEst = r2(repCOut + repPOut + repOOut + svcOut + fabOut);
  const totSaving = r2(totOutEst - totOurLab);
  const savingPct = totOutEst > 0 ? (totSaving / totOutEst) : 0;

  const totVehicles = r2(fuelCost + fuelRental);
  const totOverheads = otherTotal;
  const totAbsorbed = r2(totWages + totVehicles + totOverheads);
  const absorbedSaving = r2(totOutEst - totAbsorbed);
  const absorbedPct = totOutEst > 0 ? (absorbedSaving / totOutEst) : 0;
  const isZeroActivity = totAbsorbed === 0 && totOutEst === 0;

  const repairCount = closedJobs.length + pendingJobs.length + otherLabour.length + sparesSupply.length;

  const preview = {
    profit_loss: {
      is_profit: isZeroActivity ? true : (absorbedSaving >= 0),
      is_zero: isZeroActivity,
      saving_amount: isZeroActivity ? 0 : r2(Math.abs(absorbedSaving)),
      saving_pct: isZeroActivity ? 0 : Math.abs(absorbedPct),
      in_house_cost: totAbsorbed,
      outside_cost: totOutEst,
    },
    repair: {
      count: repairCount,
      total: repairSums.total,
      closed_count: closedJobs.length,
      closed_total: closedSec.total,
      pending_count: pendingJobs.length,
      pending_total: pendingSec.total,
      other_labour_count: otherLabour.length,
      other_labour_total: otherLabourSec.total,
      spares_supply_count: sparesSupply.length,
      spares_supply_total: sparesSec.total,
    },
    service: { count: serviceRows.length, total: serviceSums.total },
    battery: { count: batteryRows.length, total: batteryTotal },
    tyre: { count: tyreRows.length, total: tyreTotal },
    oils: { count: oilRows.length, total: oilsTotal, job_oil: repairSums.oil, service_oil: serviceSums.oil },
    general: { count: generalRows.length, total: generalTotal, priced: generalPriced },
    fuel: { count: fuelRows.length, total: fuelCost, rental: fuelRental },
    salary: { count: salaryInputs.length + mechanicSalaries.length, staff_total: staffSalaryTotal, mechanic_total: mechanicLabourTotal, total: totWages },
    other: {
      count: otherManualInputs.length + (ovSum.fixed_count + ovSum.stays_count) * 2,
      total: otherTotal,
      manual_count: otherManualInputs.length,
      manual_total: otherManualTotal,
      vehicle_fixed_count: ovSum.fixed_count || 0,
      vehicle_stays_count: ovSum.stays_count || 0,
      vehicle_fuel_total: r2(ovSum.fuel_total),
      vehicle_hire_total: r2(ovSum.hire_total),
      vehicle_total: r2(ovSum.grand_total),
      overlap_warnings: overlapWarnings,
    },
    total_cost: {
      our_labour: totalWorkDoneLabour,
      materials: totalMaterials,
      overheads: totalOverheadsCol,
      sundry: totalSundry,
      grand_total: grandTotal,
    },
    material_summary: {
      spares: repairSums.material,
      filters: serviceSums.filter,
      oils: r2(repairSums.oil + serviceSums.oil + oilsTotal),
      tyres: tyreTotal,
      batteries: batteryTotal,
      general: generalTotal,
      total_material: totalMaterials,
    },
    cost_comparison: {
      our_labour: totOurLab,
      outside_estimate: totOutEst,
      saving: totSaving,
      saving_pct: savingPct,
    },
    job_wise_comparison: {
      total_jobs: repairCount + serviceRows.length,
      labour_cost: totOurLab,
      outside_estimate: totOutEst,
      saving: totSaving,
    },
    grand_total: grandTotal,
  };

  // Seeded lists for Edit Monthly Inputs modal (Daily Work Outside & Service Outside)
  const daily_work = otherLabour.map((o) => ({
    line_date: o.line_date || '',
    vehicle: o.reg,
    labour: r2(o.labour),
    outside: r2(o.outside),
    note: o.note || '',
  }));
  const service_jobs = serviceRows.map((sv) => ({
    id: sv.id,
    service_date: sv.service_date || '',
    job_no: sv.job_no,
    vehicle: sv.vehicle,
    labour: sv.labour,
    outside: sv.outside_estimate,
    total: sv.subCost,
  }));

  return {
    ...(useCanonical ? { costing_source: 'canonical' } : {}),
    year,
    month,
    ym,
    period,
    workshop_id: effWsId || defaultWsId,
    filter_workshop_id: effWsId,
    companyTitle,
    report_settings: reportSettings,
    inputs: inputsBySheet,
    daily_work,
    service_jobs,
    preview,
    repair: {
      closed_jobs: closedJobs,
      pending_jobs: pendingJobs,
      other_labour: otherLabour,
      spares_supply: sparesSupply,
      closed_sec: closedSec,
      pending_sec: pendingSec,
      other_labour_sec: otherLabourSec,
      spares_sec: sparesSec,
      sums: repairSums,
      tally: {
        total_daily_work_labour: totalDailyWorkLabour,
        closed_labour: closedSec.labour,
        pending_labour: pendingSec.labour,
        other_labour: otherLabourSec.labour,
        allocated_sum: allocatedLabour,
        difference: tallyDiff,
        is_balanced: Math.abs(tallyDiff) < 0.01,
      },
    },
    fabrication: {
      closed_jobs: fabClosed,
      pending_jobs: fabPending,
      count: fabClosed.length + fabPending.length,
      sums: fabSums,
    },
    service: {
      rows: serviceRows,
      sums: serviceSums,
      totalSvcSubAll,
    },
    battery: { rows: batteryRows, total: batteryTotal },
    tyre: { rows: tyreRows, total: tyreTotal },
    oils: { rows: oilRows, total: oilsTotal },
    general: { rows: generalRows, total: generalTotal, priced: generalPriced },
    fuel: { rows: fuelRows, qty: fuelQty, cost: fuelCost, rental: fuelRental },
    salaries: { staff: salaryInputs, staff_total: staffSalaryTotal, overhead_top8: staffOverheadTop8, mechanics: mechanicSalaries, mechanic_total: mechanicLabourTotal },
    other: { manual: otherManualInputs, manual_total: otherManualTotal, ovData, total: otherTotal, overlap_warnings: overlapWarnings },
    totals: {
      repairSundry, serviceSundry, fabSundry, totalSundry,
      totalWorkDoneLabour, totalSparesCol, totalLubricantsCol, totalOtherMatCol, totalMaterials,
      totalOverheadsCol, grandTotal,
      totOurLab, totOutEst, totSaving, savingPct,
      totWages, totVehicles, totOverheads, totAbsorbed, absorbedSaving, absorbedPct, isZeroActivity,
    },
  };
}

/**
 * Build the complete 14-sheet (or 15-sheet with Fabrication) ExcelJS workbook for PostgreSQL mode.
 */
async function buildMonthlyCostWorkbookPg(req, year, month, deps) {
  const d = await buildMonthlyCostDataPg(req, year, month, deps);
  const wb = new ExcelJS.Workbook();
  wb.creator = 'WorkshopOne';
  wb.created = new Date();
  const ct = d.companyTitle;
  const period = d.period;
  const KEYS = [[9, 'labour'], [10, 'material'], [11, 'oil'], [12, 'other'], [13, 'total']];

  // Sheet 1: PROFIT OR LOSS (populated after Cost Comparison so formulas resolve cleanly)
  const wsPL = wb.addWorksheet('PROFIT OR LOSS');

  // Sheet 2: Repair cost
  const wsRep = wb.addWorksheet('Repair cost');
  [6, 14, 16, 20, 12, 12, 18, 44, 12, 13, 12, 13, 14, 14, 12, 12].forEach((w, i) => { wsRep.getColumn(i + 1).width = w; });
  titleBand(wsRep, 15, 'Workshop repairing cost calculation for vehicles and machinery', period, ct);
  ['Se: no', 'Date (complete date)', 'Job Card No', 'Type of Machinery / Vehicle', 'Reg: No', 'Company Code', 'Project / Plant', 'Details of Repairing']
    .forEach((t, i) => { wsRep.mergeCells(4, i + 1, 5, i + 1); headerCell(wsRep.getCell(4, i + 1)).value = t; });
  wsRep.mergeCells(4, 9, 4, 13); headerCell(wsRep.getCell(4, 9)).value = 'Repairing Cost (Rs)';
  ['Labor cost', 'Spare parts cost', 'Lubricant cost', 'Other material cost', 'Total Cost'].forEach((t, i) => { headerCell(wsRep.getCell(5, 9 + i)).value = t; });
  wsRep.mergeCells(4, 14, 5, 14); headerCell(wsRep.getCell(4, 14)).value = 'Remarks';
  wsRep.mergeCells(4, 15, 5, 15); headerCell(wsRep.getCell(4, 15)).value = 'Transport';
  headerCell(wsRep.getCell(4, 16)).value = 'Outside uplift factor';
  moneyCell(wsRep, 5, 16, d.report_settings.outside_uplift_factor);

  let r = 6, se = 1;
  const repBanner = (txt) => {
    wsRep.mergeCells(r, 1, r, 15);
    const c = wsRep.getCell(r, 1);
    c.value = txt; c.font = { bold: true, size: 11 };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE3E9EF' } };
    for (let col = 1; col <= 15; col++) border(wsRep.getCell(r, col));
    r++;
  };
  const repSub = (label, first, lastRow, sec) => {
    wsRep.mergeCells(r, 1, r, 8);
    const c = wsRep.getCell(r, 1); c.value = label; c.font = { bold: true }; c.alignment = { horizontal: 'right' }; border(c);
    for (let col = 2; col <= 8; col++) border(wsRep.getCell(r, col));
    for (const [col, key] of KEYS) {
      if (lastRow >= first) formulaMoney(wsRep, r, col, `SUM(${colL(col)}${first}:${colL(col)}${lastRow})`, sec[key], true);
      else moneyCell(wsRep, r, col, 0).font = { bold: true };
    }
    if (lastRow >= first) formulaMoney(wsRep, r, 14, `SUM(N${first}:N${lastRow})`, sec.outside, true);
    else moneyCell(wsRep, r, 14, 0).font = { bold: true };
    textCell(wsRep, r, 15, '');
    return r++;
  };
  const writeJobRow = (wsSheet, j, dateVal) => {
    const other = r2(num(j.general) + num(j.other));
    const tot = r2(num(j.labour) + num(j.material) + num(j.oil) + other);
    textCell(wsSheet, r, 1, se); textCell(wsSheet, r, 2, dateOnly(dateVal)); textCell(wsSheet, r, 3, j.job_no || '');
    textCell(wsSheet, r, 4, j.atype || ''); textCell(wsSheet, r, 5, j.reg || j.code || ''); textCell(wsSheet, r, 6, j.ec || '');
    textCell(wsSheet, r, 7, j.project || ''); textCell(wsSheet, r, 8, j.description || '', { wrap: true });
    moneyCell(wsSheet, r, 9, j.labour); moneyCell(wsSheet, r, 10, j.material); moneyCell(wsSheet, r, 11, j.oil);
    moneyCell(wsSheet, r, 12, other); moneyCell(wsSheet, r, 13, tot);
    if (num(j.outside_estimate) > 0) moneyCell(wsSheet, r, 14, j.outside_estimate); else textCell(wsSheet, r, 14, '');
    textCell(wsSheet, r, 15, j.field ? `Field${j.field_km ? ` · ${j.field_km} km` : ''}` : '');
    r++; se++;
  };

  repBanner(`Closed Jobs — completed & closed in ${period}; labour = this month's work (${d.repair.closed_jobs.length})`);
  const cFirst = r;
  for (const j of d.repair.closed_jobs) writeJobRow(wsRep, j, j.completed_at);
  const cSub = repSub('Closed jobs subtotal', cFirst, r - 1, d.repair.closed_sec);

  repBanner(`Pending Jobs — repairs still in progress as of ${period}, THIS MONTH'S cost only (${d.repair.pending_jobs.length})`);
  const pFirst = r;
  for (const j of d.repair.pending_jobs) writeJobRow(wsRep, j, j.requested_at);
  const pSub = repSub('Pending jobs subtotal', pFirst, r - 1, d.repair.pending_sec);

  repBanner(`Other Labour — daily work in ${period} not on a job above; one line per vehicle (${d.repair.other_labour.length})`);
  const oFirst = r;
  for (const ol of d.repair.other_labour) {
    textCell(wsRep, r, 1, se); textCell(wsRep, r, 2, ''); textCell(wsRep, r, 3, '');
    textCell(wsRep, r, 4, ol.atype || ''); textCell(wsRep, r, 5, ol.reg || ''); textCell(wsRep, r, 6, ol.ec || '');
    textCell(wsRep, r, 7, ol.project || ''); textCell(wsRep, r, 8, ol.desc || '', { wrap: true });
    moneyCell(wsRep, r, 9, ol.labour); moneyCell(wsRep, r, 10, 0); moneyCell(wsRep, r, 11, 0);
    moneyCell(wsRep, r, 12, 0); moneyCell(wsRep, r, 13, ol.labour);
    if (num(ol.outside) > 0) moneyCell(wsRep, r, 14, ol.outside); else textCell(wsRep, r, 14, '');
    textCell(wsRep, r, 15, '');
    r++; se++;
  }
  const oSub = repSub('Other labour subtotal', oFirst, r - 1, d.repair.other_labour_sec);

  repBanner(`Spares Supply — stores materials issued (spare parts only, no repair) in ${period} (${d.repair.spares_supply.length})`);
  const sFirst = r;
  for (const ss of d.repair.spares_supply) {
    textCell(wsRep, r, 1, se); textCell(wsRep, r, 2, ''); textCell(wsRep, r, 3, '');
    textCell(wsRep, r, 4, ss.atype || ''); textCell(wsRep, r, 5, ss.reg || ''); textCell(wsRep, r, 6, ss.ec || '');
    textCell(wsRep, r, 7, ss.project || ''); textCell(wsRep, r, 8, ss.desc || '', { wrap: true });
    moneyCell(wsRep, r, 9, 0); moneyCell(wsRep, r, 10, ss.material); moneyCell(wsRep, r, 11, 0);
    moneyCell(wsRep, r, 12, 0); moneyCell(wsRep, r, 13, ss.material);
    textCell(wsRep, r, 14, ''); textCell(wsRep, r, 15, '');
    r++; se++;
  }
  const sSub = repSub('Spares supply subtotal', sFirst, r - 1, d.repair.spares_sec);

  const repGr = r;
  wsRep.mergeCells(repGr, 1, repGr, 8);
  const repGl = wsRep.getCell(repGr, 1); repGl.value = 'Grand total cost (closed + pending + other labour + spares supply)'; repGl.font = { bold: true }; repGl.alignment = { horizontal: 'right' }; border(repGl);
  for (let col = 2; col <= 8; col++) border(wsRep.getCell(repGr, col));
  for (const [col, key] of KEYS) formulaMoney(wsRep, repGr, col, `${colL(col)}${cSub}+${colL(col)}${pSub}+${colL(col)}${oSub}+${colL(col)}${sSub}`, d.repair.sums[key], true);
  formulaMoney(wsRep, repGr, 14, `N${cSub}+N${pSub}+N${oSub}+N${sSub}`, d.repair.sums.outside, true);
  textCell(wsRep, repGr, 15, '');
  const topN3 = wsRep.getCell(3, 14); topN3.value = { formula: `N${repGr}`, result: d.repair.sums.outside }; topN3.numFmt = MONEY; topN3.font = { bold: true };
  signatures(wsRep, repGr + 3, 15);

  // Optional Sheet 2b: Fabrication cost (if present)
  let fabGr = null;
  if (d.fabrication.count > 0) {
    const wsFab = wb.addWorksheet('Fabrication cost');
    [6, 14, 16, 20, 18, 12, 20, 40, 14, 14, 14, 14, 14, 16, 16].forEach((w, i) => { wsFab.getColumn(i + 1).width = w; });
    titleBand(wsFab, 15, 'Fabrication cost — jobs completed or in progress', period, ct);
    ['Se: no', 'Date', 'Job No', 'Type', 'Vehicle / Reg No', 'EC No', 'Project', 'Description of Work', 'Work done (Labour) (Rs)', 'Spare parts (Rs)', 'Lubricant (Rs)', 'Other (Rs)', 'Total (Rs)', 'Outside labor (Rs)', 'Remarks']
      .forEach((t, i) => { wsFab.mergeCells(4, i + 1, 5, i + 1); headerCell(wsFab.getCell(4, i + 1)).value = t; });
    r = 6; se = 1;
    for (const j of [...d.fabrication.closed_jobs, ...d.fabrication.pending_jobs]) writeJobRow(wsFab, j, j.completed_at || j.requested_at);
    fabGr = r;
    wsFab.mergeCells(fabGr, 1, fabGr, 8);
    const fgl = wsFab.getCell(fabGr, 1); fgl.value = 'Grand total fabrication cost'; fgl.font = { bold: true }; fgl.alignment = { horizontal: 'right' }; border(fgl);
    for (let col = 2; col <= 8; col++) border(wsFab.getCell(fabGr, col));
    for (const [col, key] of KEYS) formulaMoney(wsFab, fabGr, col, `SUM(${colL(col)}6:${colL(col)}${fabGr - 1})`, d.fabrication.sums[key], true);
    formulaMoney(wsFab, fabGr, 14, `SUM(N6:N${fabGr - 1})`, d.fabrication.sums.outside, true);
    textCell(wsFab, fabGr, 15, '');
    signatures(wsFab, fabGr + 3, 15);
  }

  // Sheet 3: Service cost
  const wsSvc = wb.addWorksheet('Service cost');
  [6, 14, 16, 20, 12, 12, 18, 40, 12, 13, 12, 13, 14, 14, 14, 4, 16, 20].forEach((w, i) => { wsSvc.getColumn(i + 1).width = w; });
  titleBand(wsSvc, 17, 'Workshop servicing cost calculation for vehicles and machinery', period, ct);
  ['Se: no', 'Date (complete date)', 'Job Card No', 'Type of Machinery / Vehicle', 'Reg: No', 'Company Code', 'Project / Plant', 'Details']
    .forEach((t, i) => { wsSvc.mergeCells(4, i + 1, 5, i + 1); headerCell(wsSvc.getCell(4, i + 1)).value = t; });
  wsSvc.mergeCells(4, 9, 4, 13); headerCell(wsSvc.getCell(4, 9)).value = 'Repairing Cost (Rs)';
  ['Labor cost', 'Filter cost', 'Lubricant cost', 'Other material cost', 'Sub Cost'].forEach((t, i) => { headerCell(wsSvc.getCell(5, 9 + i)).value = t; });
  headerCell(wsSvc.getCell(5, 14)).value = 'Transport Cost';
  headerCell(wsSvc.getCell(5, 15)).value = 'Outside Value Without Transport';
  wsSvc.mergeCells(4, 17, 5, 17); headerCell(wsSvc.getCell(4, 17)).value = 'Outside Value with Transport';
  headerCell(wsSvc.getCell(4, 18)).value = 'Transport cost pool (Rs)';
  moneyCell(wsSvc, 5, 18, d.report_settings.transport_pool_rs);

  r = 6; se = 1;
  for (const sv of d.service.rows) {
    textCell(wsSvc, r, 1, se); textCell(wsSvc, r, 2, sv.service_date); textCell(wsSvc, r, 3, sv.job_no);
    textCell(wsSvc, r, 4, sv.atype); textCell(wsSvc, r, 5, sv.vehicle); textCell(wsSvc, r, 6, sv.ec);
    textCell(wsSvc, r, 7, sv.site_location); textCell(wsSvc, r, 8, sv.repair_details, { wrap: true });
    moneyCell(wsSvc, r, 9, sv.labour); moneyCell(wsSvc, r, 10, sv.filter); moneyCell(wsSvc, r, 11, sv.oil);
    moneyCell(wsSvc, r, 12, sv.other); moneyCell(wsSvc, r, 13, sv.subCost);
    if (d.service.totalSvcSubAll > 0) formulaMoney(wsSvc, r, 14, `(${d.report_settings.transport_pool_rs}/${r2(d.service.totalSvcSubAll)})*M${r}`, sv.transport);
    else moneyCell(wsSvc, r, 14, 0);
    if (sv.outside_estimate > 0) moneyCell(wsSvc, r, 15, sv.outside_estimate); else textCell(wsSvc, r, 15, '');
    textCell(wsSvc, r, 16, '');
    formulaMoney(wsSvc, r, 17, `N${r}+O${r}`, sv.outsideWithTrn);
    r++; se++;
  }
  const svcGr = r;
  wsSvc.mergeCells(svcGr, 1, svcGr, 8);
  const svcGl = wsSvc.getCell(svcGr, 1); svcGl.value = 'Grand total cost'; svcGl.font = { bold: true }; svcGl.alignment = { horizontal: 'right' }; border(svcGl);
  for (let col = 2; col <= 8; col++) border(wsSvc.getCell(svcGr, col));
  for (const [col, key] of [[9, 'labour'], [10, 'filter'], [11, 'oil'], [12, 'other'], [13, 'subCost'], [14, 'transport'], [15, 'outsideNoTrn'], [17, 'outsideWithTrn']]) {
    if (svcGr > 6) formulaMoney(wsSvc, svcGr, col, `SUM(${colL(col)}6:${colL(col)}${svcGr - 1})`, d.service.sums[key], true);
    else moneyCell(wsSvc, svcGr, col, 0).font = { bold: true };
  }
  textCell(wsSvc, svcGr, 16, '');
  signatures(wsSvc, svcGr + 3, 17);

  // Sheet 4: Battery cost
  const wsBat = wb.addWorksheet('Battery cost');
  [6, 14, 20, 12, 10, 20, 16, 14, 13, 14, 12].forEach((w, i) => { wsBat.getColumn(i + 1).width = w; });
  titleBand(wsBat, 11, 'Battery cost calculation for vehicles and machinery', period, ct);
  ['Se: no', 'Date', 'Type of Machinery / Vehicle', 'Reg: No', 'Qty', 'Project / Plant', 'Battery Category']
    .forEach((t, i) => { wsBat.mergeCells(4, i + 1, 5, i + 1); headerCell(wsBat.getCell(4, i + 1)).value = t; });
  wsBat.mergeCells(4, 8, 4, 10); headerCell(wsBat.getCell(4, 8)).value = 'Repairing Cost (Rs)';
  ['Battery Cost', 'Other', 'Total Cost'].forEach((t, i) => { headerCell(wsBat.getCell(5, 8 + i)).value = t; });
  wsBat.mergeCells(4, 11, 5, 11); headerCell(wsBat.getCell(4, 11)).value = 'Remarks';
  r = 6; se = 1;
  for (const x of d.battery.rows) {
    textCell(wsBat, r, 1, se); textCell(wsBat, r, 2, dateOnly(x.issue_date)); textCell(wsBat, r, 3, '');
    textCell(wsBat, r, 4, x.vehicle || ''); textCell(wsBat, r, 5, x.qty_raw || x.qty || '');
    textCell(wsBat, r, 6, x.site || ''); textCell(wsBat, r, 7, x.category || '');
    moneyCell(wsBat, r, 8, x.cost); moneyCell(wsBat, r, 9, 0); moneyCell(wsBat, r, 10, x.cost); textCell(wsBat, r, 11, '');
    r++; se++;
  }
  const batGr = r;
  wsBat.mergeCells(batGr, 1, batGr, 7);
  const batGl = wsBat.getCell(batGr, 1); batGl.value = 'Grand total cost'; batGl.font = { bold: true }; batGl.alignment = { horizontal: 'right' }; border(batGl);
  for (let col = 2; col <= 7; col++) border(wsBat.getCell(batGr, col));
  if (batGr > 6) {
    formulaMoney(wsBat, batGr, 8, `SUM(H6:H${batGr - 1})`, d.battery.total, true);
    formulaMoney(wsBat, batGr, 9, `SUM(I6:I${batGr - 1})`, 0, true);
    formulaMoney(wsBat, batGr, 10, `SUM(J6:J${batGr - 1})`, d.battery.total, true);
  } else {
    moneyCell(wsBat, batGr, 8, 0).font = { bold: true };
    moneyCell(wsBat, batGr, 9, 0).font = { bold: true };
    moneyCell(wsBat, batGr, 10, 0).font = { bold: true };
  }
  textCell(wsBat, batGr, 11, '');
  signatures(wsBat, batGr + 3, 11);

  // Sheet 5: Tyre work cost
  const wsTyr = wb.addWorksheet('Tyre work cost');
  [6, 14, 20, 12, 10, 18, 34, 13, 14, 13, 13, 12].forEach((w, i) => { wsTyr.getColumn(i + 1).width = w; });
  titleBand(wsTyr, 12, 'Tyre work cost calculation for vehicles and machinery', period, ct);
  ['Se: no', 'Date', 'Type of Machinery / Vehicle', 'Reg: No', 'Qty', 'Project / Plant', 'Details of Repairing']
    .forEach((t, i) => { wsTyr.mergeCells(4, i + 1, 5, i + 1); headerCell(wsTyr.getCell(4, i + 1)).value = t; });
  wsTyr.mergeCells(4, 8, 4, 11); headerCell(wsTyr.getCell(4, 8)).value = 'Repairing Cost (Rs)';
  ['Tyre cost', 'Tube and Flap cost', 'Out side work cost', 'Total Cost'].forEach((t, i) => { headerCell(wsTyr.getCell(5, 8 + i)).value = t; });
  wsTyr.mergeCells(4, 12, 5, 12); headerCell(wsTyr.getCell(4, 12)).value = 'Remarks';
  r = 6; se = 1;
  for (const x of d.tyre.rows) {
    textCell(wsTyr, r, 1, se); textCell(wsTyr, r, 2, dateOnly(x.issue_date)); textCell(wsTyr, r, 3, '');
    textCell(wsTyr, r, 4, x.vehicle || ''); textCell(wsTyr, r, 5, x.qty_raw || x.qty || '');
    textCell(wsTyr, r, 6, x.site || ''); textCell(wsTyr, r, 7, x.category || '', { wrap: true });
    moneyCell(wsTyr, r, 8, x.cost); moneyCell(wsTyr, r, 9, 0); moneyCell(wsTyr, r, 10, 0); moneyCell(wsTyr, r, 11, x.cost); textCell(wsTyr, r, 12, '');
    r++; se++;
  }
  const tyrGr = r;
  wsTyr.mergeCells(tyrGr, 1, tyrGr, 7);
  const tyrGl = wsTyr.getCell(tyrGr, 1); tyrGl.value = 'Grand total cost'; tyrGl.font = { bold: true }; tyrGl.alignment = { horizontal: 'right' }; border(tyrGl);
  for (let col = 2; col <= 7; col++) border(wsTyr.getCell(tyrGr, col));
  if (tyrGr > 6) {
    formulaMoney(wsTyr, tyrGr, 8, `SUM(H6:H${tyrGr - 1})`, d.tyre.total, true);
    formulaMoney(wsTyr, tyrGr, 9, `SUM(I6:I${tyrGr - 1})`, 0, true);
    formulaMoney(wsTyr, tyrGr, 10, `SUM(J6:J${tyrGr - 1})`, 0, true);
    formulaMoney(wsTyr, tyrGr, 11, `SUM(K6:K${tyrGr - 1})`, d.tyre.total, true);
  } else {
    [8, 9, 10, 11].forEach((c) => { moneyCell(wsTyr, tyrGr, c, 0).font = { bold: true }; });
  }
  textCell(wsTyr, tyrGr, 12, '');
  signatures(wsTyr, tyrGr + 3, 12);

  // Sheet 6: Oils & Lubrication
  const wsOil = wb.addWorksheet('Oils & Lubrication');
  [6, 14, 26, 22, 18, 10, 13, 14, 16].forEach((w, i) => { wsOil.getColumn(i + 1).width = w; });
  titleBand(wsOil, 9, 'Oils & Lubrication cost — issues not billed to this report’s Repair jobs or a service', period, ct);
  ['Se: no', 'Date', 'Product', 'Vehicle / Consumer', 'Project / Plant', 'Qty', 'Unit Price (Rs)', 'Total Cost (Rs)', 'Remarks']
    .forEach((t, i) => { wsOil.mergeCells(4, i + 1, 5, i + 1); headerCell(wsOil.getCell(4, i + 1)).value = t; });
  r = 6; se = 1;
  for (const x of d.oils.rows) {
    textCell(wsOil, r, 1, se); textCell(wsOil, r, 2, dateOnly(x.txn_date)); textCell(wsOil, r, 3, x.product || '', { wrap: true });
    textCell(wsOil, r, 4, x.reg || x.code || x.consumer || ''); textCell(wsOil, r, 5, x.project || x.consumer_type || '');
    const qc = wsOil.getCell(r, 6); qc.value = r2(x.qty); qc.numFmt = '#,##0.##'; qc.alignment = { horizontal: 'right' }; border(qc);
    moneyCell(wsOil, r, 7, x.unit_price); moneyCell(wsOil, r, 8, x.cost);
    textCell(wsOil, r, 9, x.job_no ? `Job ${x.job_no} (open — not on Repair sheet)` : '');
    r++; se++;
  }
  const oilGr = r;
  wsOil.mergeCells(oilGr, 1, oilGr, 7);
  const oilGl = wsOil.getCell(oilGr, 1); oilGl.value = 'Grand total cost'; oilGl.font = { bold: true }; oilGl.alignment = { horizontal: 'right' }; border(oilGl);
  for (let col = 2; col <= 7; col++) border(wsOil.getCell(oilGr, col));
  if (oilGr > 6) formulaMoney(wsOil, oilGr, 8, `SUM(H6:H${oilGr - 1})`, d.oils.total, true); else moneyCell(wsOil, oilGr, 8, 0).font = { bold: true };
  textCell(wsOil, oilGr, 9, '');
  signatures(wsOil, oilGr + 3, 9);

  // Sheet 7: General Items
  const wsGen = wb.addWorksheet('General Items');
  [6, 14, 30, 24, 10, 13, 14, 18].forEach((w, i) => { wsGen.getColumn(i + 1).width = w; });
  titleBand(wsGen, 8, 'General / store item consumption (workshop consumables & hardware)', period, ct);
  ['Se: no', 'Date', 'Item', 'Vehicle / Consumer', 'Qty', 'Unit Price (Rs)', 'Total Cost (Rs)', 'Remarks']
    .forEach((t, i) => { wsGen.mergeCells(4, i + 1, 5, i + 1); headerCell(wsGen.getCell(4, i + 1)).value = t; });
  r = 6; se = 1;
  for (const x of d.general.rows) {
    textCell(wsGen, r, 1, se); textCell(wsGen, r, 2, dateOnly(x.txn_date)); textCell(wsGen, r, 3, x.item || '', { wrap: true });
    textCell(wsGen, r, 4, x.reg || x.code || x.consumer || x.ref || '');
    const qc = wsGen.getCell(r, 5); qc.value = r2(x.qty); qc.numFmt = '#,##0.##'; qc.alignment = { horizontal: 'right' }; border(qc);
    moneyCell(wsGen, r, 6, x.unit_price);
    formulaMoney(wsGen, r, 7, `E${r}*F${r}`, x.cost);
    textCell(wsGen, r, 8, x.job_no ? `Job ${x.job_no}` : (x.ref || ''));
    r++; se++;
  }
  const genGr = r;
  wsGen.mergeCells(genGr, 1, genGr, 6);
  const genGl = wsGen.getCell(genGr, 1); genGl.value = 'Grand total cost'; genGl.font = { bold: true }; genGl.alignment = { horizontal: 'right' }; border(genGl);
  for (let col = 2; col <= 6; col++) border(wsGen.getCell(genGr, col));
  if (genGr > 6) formulaMoney(wsGen, genGr, 7, `SUM(G6:G${genGr - 1})`, d.general.total, true); else moneyCell(wsGen, genGr, 7, 0).font = { bold: true };
  textCell(wsGen, genGr, 8, '');
  signatures(wsGen, genGr + 3, 8);

  // Sheet 8: Fuel & Rental Cost
  const wsFuel = wb.addWorksheet('Fuel & Rental Cost');
  [6, 14, 14, 20, 12, 10, 12, 14, 14, 12, 14, 14, 12, 12].forEach((w, i) => { wsFuel.getColumn(i + 1).width = w; });
  titleBand(wsFuel, 14, 'Fuel cost calculation for vehicles and machinery', period, ct);
  ['Se: no', 'Date (from)', 'Date (to)', 'Type of Machinery / Vehicle', 'Reg: No', 'Qty (L)']
    .forEach((t, i) => { wsFuel.mergeCells(4, i + 1, 5, i + 1); headerCell(wsFuel.getCell(4, i + 1)).value = t; });
  wsFuel.mergeCells(4, 7, 4, 8); headerCell(wsFuel.getCell(4, 7)).value = 'Fuel Cost (Rs)';
  ['Fuel Rate', 'Fuel Cost'].forEach((t, i) => { headerCell(wsFuel.getCell(5, 7 + i)).value = t; });
  wsFuel.mergeCells(4, 9, 4, 12); headerCell(wsFuel.getCell(4, 9)).value = 'Rental Cost (Rs)';
  ['L/Hr or Km/L', 'Rate', 'Minimum Rate', 'Rental Cost'].forEach((t, i) => { headerCell(wsFuel.getCell(5, 9 + i)).value = t; });
  wsFuel.mergeCells(4, 13, 5, 13); headerCell(wsFuel.getCell(4, 13)).value = 'Standard Rate';
  wsFuel.mergeCells(4, 14, 5, 14); headerCell(wsFuel.getCell(4, 14)).value = 'Remarks';
  const mFrom = `${year}-${String(month).padStart(2, '0')}-01`;
  const mTo = `${year}-${String(month).padStart(2, '0')}-${String(new Date(year, month, 0).getDate()).padStart(2, '0')}`;
  r = 6; se = 1;
  for (const x of d.fuel.rows) {
    textCell(wsFuel, r, 1, se); textCell(wsFuel, r, 2, mFrom); textCell(wsFuel, r, 3, mTo);
    textCell(wsFuel, r, 4, x.label || ''); textCell(wsFuel, r, 5, x.vehicle || '');
    const qc = wsFuel.getCell(r, 6); qc.value = x.litres; qc.numFmt = '#,##0.##'; qc.alignment = { horizontal: 'right' }; border(qc);
    moneyCell(wsFuel, r, 7, x.rate);
    formulaMoney(wsFuel, r, 8, `F${r}*G${r}`, x.cost);
    const kc = wsFuel.getCell(r, 9); kc.value = x.ratio; kc.numFmt = '#,##0.##'; kc.alignment = { horizontal: 'right' }; border(kc);
    moneyCell(wsFuel, r, 10, x.rRate); moneyCell(wsFuel, r, 11, x.minRate);
    moneyCell(wsFuel, r, 12, x.rentalCost);
    textCell(wsFuel, r, 13, '0'); textCell(wsFuel, r, 14, '');
    r++; se++;
  }
  const fuelGr = r;
  wsFuel.mergeCells(fuelGr, 1, fuelGr, 5);
  const fgl2 = wsFuel.getCell(fuelGr, 1); fgl2.value = 'Grand total cost'; fgl2.font = { bold: true }; fgl2.alignment = { horizontal: 'right' }; border(fgl2);
  for (let col = 2; col <= 5; col++) border(wsFuel.getCell(fuelGr, col));
  const fq = wsFuel.getCell(fuelGr, 6); fq.value = fuelGr > 6 ? { formula: `SUM(F6:F${fuelGr - 1})`, result: d.fuel.qty } : 0; fq.numFmt = '#,##0.##'; fq.font = { bold: true }; border(fq);
  border(wsFuel.getCell(fuelGr, 7));
  if (fuelGr > 6) formulaMoney(wsFuel, fuelGr, 8, `SUM(H6:H${fuelGr - 1})`, d.fuel.cost, true); else moneyCell(wsFuel, fuelGr, 8, 0).font = { bold: true };
  border(wsFuel.getCell(fuelGr, 9)); border(wsFuel.getCell(fuelGr, 10)); border(wsFuel.getCell(fuelGr, 11));
  if (fuelGr > 6) formulaMoney(wsFuel, fuelGr, 12, `SUM(L6:L${fuelGr - 1})`, d.fuel.rental, true); else moneyCell(wsFuel, fuelGr, 12, 0).font = { bold: true };
  textCell(wsFuel, fuelGr, 13, ''); textCell(wsFuel, fuelGr, 14, '');
  signatures(wsFuel, fuelGr + 3, 14);

  // Sheet 9: Salaries Cost
  const wsSal = wb.addWorksheet('Salaries Cost');
  [6, 22, 8, 20, 14, 12, 14, 4, 18, 16, 12, 14].forEach((w, i) => { wsSal.getColumn(i + 1).width = w; });
  titleBand(wsSal, 12, 'Salaries cost calculation', period, ct);
  ['Se: no', 'Name', 'Days', 'Project / Plant'].forEach((t, i) => { wsSal.mergeCells(4, i + 1, 5, i + 1); headerCell(wsSal.getCell(4, i + 1)).value = t; });
  wsSal.mergeCells(4, 5, 4, 7); headerCell(wsSal.getCell(4, 5)).value = 'Salaries Cost (Rs)';
  ['Rate', 'Cost', 'Total Cost'].forEach((t, i) => { headerCell(wsSal.getCell(5, 5 + i)).value = t; });
  [['Name', 9], ['Total Working Hours', 10], ['Hourly Rate', 11], ['Total', 12]].forEach(([t, col]) => { wsSal.mergeCells(4, col, 5, col); headerCell(wsSal.getCell(4, col)).value = t; });
  r = 6; se = 1;
  for (const x of d.salaries.staff) {
    const days = num(x.qty), cost = num(x.amount1), rate = days ? cost / days : num(x.rate);
    textCell(wsSal, r, 1, se); textCell(wsSal, r, 2, x.label || ''); textCell(wsSal, r, 3, x.qty || ''); textCell(wsSal, r, 4, x.project || '');
    moneyCell(wsSal, r, 5, rate);
    formulaMoney(wsSal, r, 6, `E${r}*C${r}`, cost);
    formulaMoney(wsSal, r, 7, `F${r}`, cost);
    r++; se++;
  }
  const salGr = r;
  wsSal.mergeCells(salGr, 1, salGr, 4);
  const sgl = wsSal.getCell(salGr, 1); sgl.value = 'Grand total cost'; sgl.font = { bold: true }; sgl.alignment = { horizontal: 'right' }; border(sgl);
  for (let col = 2; col <= 4; col++) border(wsSal.getCell(salGr, col));
  border(wsSal.getCell(salGr, 5)); border(wsSal.getCell(salGr, 6));
  if (salGr > 6) formulaMoney(wsSal, salGr, 7, `SUM(G6:G${salGr - 1})`, d.salaries.staff_total, true); else moneyCell(wsSal, salGr, 7, 0).font = { bold: true };
  let rr = 6;
  for (const m of d.salaries.mechanics) {
    textCell(wsSal, rr, 9, m.mechanic);
    const hc = wsSal.getCell(rr, 10); hc.value = m.hours; hc.numFmt = '#,##0.##'; hc.alignment = { horizontal: 'right' }; border(hc);
    moneyCell(wsSal, rr, 11, m.rate);
    formulaMoney(wsSal, rr, 12, `K${rr}*J${rr}`, m.amount);
    rr++;
  }
  let mechSalGr = null;
  if (d.salaries.mechanics.length) {
    mechSalGr = rr;
    wsSal.getCell(rr, 9).value = 'Total'; wsSal.getCell(rr, 9).font = { bold: true }; border(wsSal.getCell(rr, 9));
    const th = wsSal.getCell(rr, 10); th.value = { formula: `SUM(J6:J${rr - 1})`, result: r2(d.salaries.mechanics.reduce((a, m) => a + m.hours, 0)) }; th.numFmt = '#,##0.##'; th.font = { bold: true }; border(th);
    border(wsSal.getCell(rr, 11));
    formulaMoney(wsSal, rr, 12, `SUM(L6:L${rr - 1})`, d.salaries.mechanic_total, true);
  }
  signatures(wsSal, Math.max(salGr, rr) + 3, 7);

  // Sheet 10: Other Cost
  const wsOth = wb.addWorksheet('Other Cost');
  [6, 34, 26, 16, 36].forEach((w, i) => { wsOth.getColumn(i + 1).width = w; });
  titleBand(wsOth, 5, 'Other (overhead) cost — including Workshop Vehicles (Fuel & Hire)', period, ct);
  ['Se: no', 'Cost Type', 'Project / Plant / Period', 'Total Cost', 'Remarks']
    .forEach((t, i) => { wsOth.mergeCells(4, i + 1, 5, i + 1); headerCell(wsOth.getCell(4, i + 1)).value = t; });
  r = 6; se = 1;
  for (const x of d.other.manual) {
    textCell(wsOth, r, 1, se); textCell(wsOth, r, 2, x.label || ''); textCell(wsOth, r, 3, x.project || '');
    moneyCell(wsOth, r, 4, x.amount1); textCell(wsOth, r, 5, x.note || '');
    r++; se++;
  }
  for (const v of [...(d.other.ovData.fixed || []), ...(d.other.ovData.stays || [])]) {
    const tag = v.date_from ? 'Temp Workshop Vehicle' : 'Fixed Workshop Vehicle';
    const reg = v.reg_no || v.registration || v.code || `#${v.asset_id}`;
    const scopeLbl = `${v.workshop_name || 'Workshop'} · ${v.period_label || period}`;
    textCell(wsOth, r, 1, se); textCell(wsOth, r, 2, `Vehicle Fuel Cost — ${reg}${v.type ? ' (' + v.type + ')' : ''}`);
    textCell(wsOth, r, 3, scopeLbl); moneyCell(wsOth, r, 4, v.fuel_cost_rs || 0);
    textCell(wsOth, r, 5, `${tag} · ${num(v.litres)} L`, { wrap: true });
    r++; se++;
    textCell(wsOth, r, 1, se); textCell(wsOth, r, 2, `Vehicle Hire Cost — ${reg}${v.type ? ' (' + v.type + ')' : ''}`);
    textCell(wsOth, r, 3, scopeLbl); moneyCell(wsOth, r, 4, v.hire_cost_rs || 0);
    textCell(wsOth, r, 5, `${tag} · ${v.hire_rate_mode || 'DRY'}`, { wrap: true });
    r++; se++;
  }
  const othGr = r;
  wsOth.mergeCells(othGr, 1, othGr, 3);
  const ogl = wsOth.getCell(othGr, 1); ogl.value = 'Grand total cost'; ogl.font = { bold: true }; ogl.alignment = { horizontal: 'right' }; border(ogl);
  for (let col = 2; col <= 3; col++) border(wsOth.getCell(othGr, col));
  if (othGr > 6) formulaMoney(wsOth, othGr, 4, `SUM(D6:D${othGr - 1})`, d.other.total, true); else moneyCell(wsOth, othGr, 4, 0).font = { bold: true };
  textCell(wsOth, othGr, 5, '');
  signatures(wsOth, othGr + 3, 5);

  // Sheet 11: Total cost
  const wsTot = wb.addWorksheet('Total cost');
  [4, 18, 15, 15, 14, 15, 15, 14, 18, 16, 4, 16].forEach((w, i) => { wsTot.getColumn(i + 1).width = w; });
  wsTot.mergeCells(1, 2, 1, 10); const ta = wsTot.getCell(1, 2); ta.value = ct; ta.font = { bold: true, size: 13 }; ta.alignment = { horizontal: 'center' };
  wsTot.mergeCells(2, 2, 2, 10); const tb = wsTot.getCell(2, 2); tb.value = 'Workshop repairing and servicing cost calculation'; tb.font = { bold: true, size: 11 }; tb.alignment = { horizontal: 'center' };
  wsTot.mergeCells(3, 2, 3, 10); const tc = wsTot.getCell(3, 2); tc.value = 'Summary for the month of ' + period; tc.font = { bold: true, size: 11 }; tc.alignment = { horizontal: 'center' };
  ['', '', 'Work done', '', 'Spare parts cost', 'Lubricant cost', 'Other material cost', 'Overhead cost', 'Sundry', 'Cost Without Overhead', 'Total Cost', '', 'Outside Labor Cost']
    .forEach((t, i) => { if (t) headerCell(wsTot.getCell(7, i + 1)).value = t; });

  const totRowDefs = [
    { row: 8, label: 'Repair', cells: { 3: [`'Repair cost'!I${repGr}`, d.repair.sums.labour], 5: [`'Repair cost'!J${repGr}`, d.repair.sums.material], 6: [`'Repair cost'!K${repGr}`, d.repair.sums.oil], 7: [`'Repair cost'!L${repGr}`, d.repair.sums.other] }, sundryPct: 0.01, outsideRef: [`'Repair cost'!N${repGr}`, d.repair.sums.outside] },
    { row: 9, label: 'Service', cells: { 3: [`'Service cost'!I${svcGr}`, d.service.sums.labour], 5: [`'Service cost'!J${svcGr}`, d.service.sums.filter], 6: [`'Service cost'!K${svcGr}`, d.service.sums.oil], 7: [`'Service cost'!L${svcGr}`, d.service.sums.other] }, sundryPct: 0.01, outsideRef: [`'Service cost'!Q${svcGr}`, d.service.sums.outsideWithTrn] },
    { row: 10, label: 'Fabrication', cells: fabGr ? { 3: [`'Fabrication cost'!I${fabGr}`, d.fabrication.sums.labour], 5: [`'Fabrication cost'!J${fabGr}`, d.fabrication.sums.material], 6: [`'Fabrication cost'!K${fabGr}`, d.fabrication.sums.oil], 7: [`'Fabrication cost'!L${fabGr}`, d.fabrication.sums.other] } : {}, sundryPct: fabGr ? 0.01 : 0, outsideRef: fabGr ? [`'Fabrication cost'!N${fabGr}`, d.fabrication.sums.outside] : null },
    { row: 11, label: 'Tyre work cost', cells: { 5: [`'Tyre work cost'!H${tyrGr}`, d.tyre.total], 7: [`'Tyre work cost'!I${tyrGr}`, 0] }, sundryPct: 0 },
    { row: 12, label: 'Battery cost', cells: { 5: [`'Battery cost'!H${batGr}`, d.battery.total], 7: [`'Battery cost'!I${batGr}`, 0] }, sundryPct: 0 },
    { row: 13, label: 'Oils & Lubrication', cells: { 6: [`'Oils & Lubrication'!H${oilGr}`, d.oils.total] }, sundryPct: 0 },
    { row: 14, label: 'General Items', cells: { 7: [`'General Items'!G${genGr}`, d.general.total] }, sundryPct: 0 },
    { row: 15, label: 'Fuel & Rental Cost', cells: { 8: [`'Fuel & Rental Cost'!H${fuelGr}+'Fuel & Rental Cost'!L${fuelGr}`, d.fuel.cost + d.fuel.rental] }, sundryPct: 0 },
    { row: 16, label: 'Salaries Cost', cells: { 8: [mechSalGr ? `'Salaries Cost'!G${salGr}+'Salaries Cost'!L${mechSalGr}` : `'Salaries Cost'!G${salGr}`, r2(d.salaries.staff_total + d.salaries.mechanic_total)] }, sundryPct: 0 },
    { row: 17, label: 'Other Cost', cells: { 8: [`'Other Cost'!D${othGr}`, d.other.total] }, sundryPct: 0 },
  ];
  for (const def of totRowDefs) {
    const lc = wsTot.getCell(def.row, 2); lc.value = def.label; lc.font = { bold: true }; border(lc);
    let direct = 0;
    for (let col = 3; col <= 8; col++) {
      if (def.cells[col]) { const [f, v] = def.cells[col]; formulaMoney(wsTot, def.row, col, f, v); direct += r2(v); }
      else border(wsTot.getCell(def.row, col));
    }
    const sun = def.sundryPct > 0 ? r2(direct * def.sundryPct) : 0;
    if (def.sundryPct > 0) formulaMoney(wsTot, def.row, 9, `SUM(C${def.row}:H${def.row})*1%`, sun); else border(wsTot.getCell(def.row, 9));
    const matAndOh = r2((def.cells[5] ? def.cells[5][1] : 0) + (def.cells[6] ? def.cells[6][1] : 0) + (def.cells[7] ? def.cells[7][1] : 0) + (def.cells[8] ? def.cells[8][1] : 0) + sun);
    if (def.sundryPct > 0 || def.row <= 13) formulaMoney(wsTot, def.row, 10, `SUM(C${def.row}:I${def.row})`, r2(direct + sun)); else border(wsTot.getCell(def.row, 10));
    formulaMoney(wsTot, def.row, 11, `SUM(E${def.row}:I${def.row})`, matAndOh, true);
    if (def.outsideRef) formulaMoney(wsTot, def.row, 13, def.outsideRef[0], def.outsideRef[1]); else border(wsTot.getCell(def.row, 13));
  }
  textCell(wsTot, 18, 2, 'Overhead Staff').font = { bold: true };
  formulaMoney(wsTot, 18, 3, "SUM('Salaries Cost'!G6:G13)", d.salaries.overhead_top8);
  for (let col = 4; col <= 13; col++) border(wsTot.getCell(18, col));

  const gRow = 19;
  const gLbl = wsTot.getCell(gRow, 2); gLbl.value = 'Grand total cost'; gLbl.font = { bold: true }; gLbl.alignment = { horizontal: 'right' }; border(gLbl);
  formulaMoney(wsTot, gRow, 3, 'SUM(C8:C18)', d.totals.totalWorkDoneLabour, true);
  border(wsTot.getCell(gRow, 4));
  formulaMoney(wsTot, gRow, 5, 'SUM(E8:E17)', d.totals.totalSparesCol, true);
  formulaMoney(wsTot, gRow, 6, 'SUM(F8:F17)', d.totals.totalLubricantsCol, true);
  formulaMoney(wsTot, gRow, 7, 'SUM(G8:G17)', d.totals.totalOtherMatCol, true);
  formulaMoney(wsTot, gRow, 8, 'SUM(H8:H17)', d.totals.totalOverheadsCol, true);
  formulaMoney(wsTot, gRow, 9, 'SUM(I8:I17)', d.totals.totalSundry, true);
  formulaMoney(wsTot, gRow, 10, 'SUM(J8:J17)', r2(d.repair.sums.total + d.service.sums.total + d.fabrication.sums.total + d.tyre.total + d.battery.total + d.oils.total + d.totals.totalSundry), true);
  formulaMoney(wsTot, gRow, 11, 'SUM(K8:K17)', d.totals.grandTotal, true);
  border(wsTot.getCell(gRow, 12));
  formulaMoney(wsTot, gRow, 13, 'SUM(M8:M17)', d.totals.totOutEst, true);
  signatures(wsTot, 22, 10);

  // Sheet 12: Material Summary
  const wsMat = wb.addWorksheet('Material Summary');
  [4, 30, 20, 20, 20, 20, 18].forEach((w, i) => { wsMat.getColumn(i + 1).width = w; });
  titleBand(wsMat, 7, 'Consolidated material & consumables summary — spares, lubricants, tyres, batteries, general items', period, ct);
  wsMat.mergeCells(5, 2, 5, 7); wsMat.getCell(5, 2).value = 'SECTION 1  —  MATERIAL COST BY CATEGORY'; wsMat.getCell(5, 2).font = { bold: true, size: 11 };
  ['Material category', 'On repair jobs (Rs)', 'On service jobs (Rs)', 'Direct issues (Rs)', 'Total (Rs)', '% of material cost'].forEach((t, i) => { headerCell(wsMat.getCell(6, 2 + i)).value = t; });
  const matCats = [
    { row: 7, label: 'Spare parts', rep: `'Repair cost'!J${repGr}`, repVal: d.repair.sums.material },
    { row: 8, label: 'Filters (service jobs)', svc: `'Service cost'!J${svcGr}`, svcVal: d.service.sums.filter },
    { row: 9, label: 'Lubricants & oils', rep: `'Repair cost'!K${repGr}`, repVal: d.repair.sums.oil, svc: `'Service cost'!K${svcGr}`, svcVal: d.service.sums.oil, dir: `'Oils & Lubrication'!H${oilGr}`, dirVal: d.oils.total },
    { row: 10, label: 'Tyres, tubes & flaps', dir: `'Tyre work cost'!K${tyrGr}`, dirVal: d.tyre.total },
    { row: 11, label: 'Batteries', dir: `'Battery cost'!J${batGr}`, dirVal: d.battery.total },
    { row: 12, label: 'General / store items', dir: `'General Items'!G${genGr}`, dirVal: d.general.total },
  ];
  let mRep = 0, mSvc = 0, mDir = 0, mTot = 0;
  for (const c of matCats) {
    textCell(wsMat, c.row, 2, c.label);
    const rv = num(c.repVal), sv = num(c.svcVal), dv = num(c.dirVal), tot = r2(rv + sv + dv);
    if (c.rep) formulaMoney(wsMat, c.row, 3, c.rep, rv); else border(wsMat.getCell(c.row, 3));
    if (c.svc) formulaMoney(wsMat, c.row, 4, c.svc, sv); else border(wsMat.getCell(c.row, 4));
    if (c.dir) formulaMoney(wsMat, c.row, 5, c.dir, dv); else border(wsMat.getCell(c.row, 5));
    formulaMoney(wsMat, c.row, 6, `SUM(C${c.row}:E${c.row})`, tot);
    const pc = wsMat.getCell(c.row, 7); pc.value = { formula: `IFERROR(F${c.row}/$F$13,0)`, result: d.totals.totalMaterials ? tot / d.totals.totalMaterials : 0 }; pc.numFmt = '0.0%'; border(pc);
    mRep += rv; mSvc += sv; mDir += dv; mTot += tot;
  }
  textCell(wsMat, 13, 2, 'Total material cost').font = { bold: true };
  formulaMoney(wsMat, 13, 3, 'SUM(C7:C12)', mRep, true);
  formulaMoney(wsMat, 13, 4, 'SUM(D7:D12)', mSvc, true);
  formulaMoney(wsMat, 13, 5, 'SUM(E7:E12)', mDir, true);
  formulaMoney(wsMat, 13, 6, 'SUM(F7:F12)', mTot, true);
  const pm13 = wsMat.getCell(13, 7); pm13.value = { formula: 'IFERROR(F13/$F$13,0)', result: 1 }; pm13.numFmt = '0.0%'; pm13.font = { bold: true }; border(pm13);

  // Sheet 13: Cost Comparison
  const wsCC = wb.addWorksheet('Cost Comparison');
  [4, 34, 12, 20, 22, 20, 14].forEach((w, i) => { wsCC.getColumn(i + 1).width = w; });
  titleBand(wsCC, 7, 'Cost comparison — in-house workshop vs outside repairer', period, ct);
  wsCC.mergeCells(5, 2, 5, 7); wsCC.getCell(5, 2).value = 'A.  Like-for-like comparison — all repair and service jobs, same basis on both sides'; wsCC.getCell(5, 2).font = { bold: true, size: 11 };
  ['Category', 'Jobs', 'Our labor cost (Rs)', 'Outside estimate Labor (Rs)', 'Saving / (Extra) (Rs)', 'Saving %'].forEach((t, i) => { headerCell(wsCC.getCell(6, 2 + i)).value = t; });
  const pct = (sav, out) => (out ? sav / out : 0);
  const ccRows = [
    { row: 7, label: 'Repair — closed jobs', cnt: d.repair.closed_jobs.length, labF: `'Repair cost'!I${cSub}`, lab: d.repair.closed_sec.labour, outF: `'Repair cost'!N${cSub}`, out: d.repair.closed_sec.outside },
    { row: 8, label: 'Repair — pending / work-in-progress jobs', cnt: d.repair.pending_jobs.length, labF: `'Repair cost'!I${pSub}`, lab: d.repair.pending_sec.labour, outF: `'Repair cost'!N${pSub}`, out: d.repair.pending_sec.outside },
    { row: 9, label: 'Repair — other labour (daily work)', cnt: d.repair.other_labour.length, labF: `'Repair cost'!I${oSub}`, lab: d.repair.other_labour_sec.labour, outF: `'Repair cost'!N${oSub}`, out: d.repair.other_labour_sec.outside },
  ];
  for (const cr of ccRows) {
    textCell(wsCC, cr.row, 2, cr.label);
    const cc = wsCC.getCell(cr.row, 3); cc.value = cr.cnt; border(cc);
    formulaMoney(wsCC, cr.row, 4, cr.labF, cr.lab);
    formulaMoney(wsCC, cr.row, 5, cr.outF, cr.out);
    formulaMoney(wsCC, cr.row, 6, `E${cr.row}-D${cr.row}`, cr.out - cr.lab);
    const pc = wsCC.getCell(cr.row, 7); pc.value = { formula: `IF(E${cr.row}=0,"",F${cr.row}/E${cr.row})`, result: pct(cr.out - cr.lab, cr.out) }; pc.numFmt = '0.0%'; border(pc);
  }
  const repLab = d.repair.sums.labour, repOut = d.repair.sums.outside;
  textCell(wsCC, 10, 2, 'Repair — total').font = { bold: true };
  const c10 = wsCC.getCell(10, 3); c10.value = { formula: 'SUM(C7:C9)', result: d.repair.closed_jobs.length + d.repair.pending_jobs.length + d.repair.other_labour.length }; c10.font = { bold: true }; border(c10);
  formulaMoney(wsCC, 10, 4, 'SUM(D7:D9)', repLab, true);
  formulaMoney(wsCC, 10, 5, 'SUM(E7:E9)', repOut, true);
  formulaMoney(wsCC, 10, 6, 'E10-D10', repOut - repLab, true);
  const p10 = wsCC.getCell(10, 7); p10.value = { formula: 'IF(E10=0,"",F10/E10)', result: pct(repOut - repLab, repOut) }; p10.numFmt = '0.0%'; p10.font = { bold: true }; border(p10);

  textCell(wsCC, 11, 2, 'Service — total');
  const c11 = wsCC.getCell(11, 3); c11.value = d.service.rows.length; border(c11);
  formulaMoney(wsCC, 11, 4, `'Service cost'!I${svcGr}`, d.service.sums.labour);
  formulaMoney(wsCC, 11, 5, `'Service cost'!Q${svcGr}`, d.service.sums.outsideWithTrn);
  formulaMoney(wsCC, 11, 6, 'E11-D11', d.service.sums.outsideWithTrn - d.service.sums.labour);
  const p11 = wsCC.getCell(11, 7); p11.value = { formula: 'IF(E11=0,"",F11/E11)', result: pct(d.service.sums.outsideWithTrn - d.service.sums.labour, d.service.sums.outsideWithTrn) }; p11.numFmt = '0.0%'; border(p11);

  textCell(wsCC, 12, 2, 'TOTAL — repair + service').font = { bold: true };
  const c12 = wsCC.getCell(12, 3); c12.value = { formula: 'C10+C11', result: d.repair.closed_jobs.length + d.repair.pending_jobs.length + d.repair.other_labour.length + d.service.rows.length }; c12.font = { bold: true }; border(c12);
  formulaMoney(wsCC, 12, 4, 'D10+D11', d.totals.totOurLab, true);
  formulaMoney(wsCC, 12, 5, 'E10+E11', d.totals.totOutEst, true);
  formulaMoney(wsCC, 12, 6, 'E12-D12', d.totals.totSaving, true);
  const p12 = wsCC.getCell(12, 7); p12.value = { formula: 'IF(E12=0,"",F12/E12)', result: d.totals.savingPct }; p12.numFmt = '0.0%'; p12.font = { bold: true }; border(p12);

  // Section C: Make-or-buy (rows 23-31 — referenced by PROFIT OR LOSS sheet)
  wsCC.mergeCells(23, 2, 23, 7); wsCC.getCell(23, 2).value = "C.  Make-or-buy — the same month's work priced three ways"; wsCC.getCell(23, 2).font = { bold: true, size: 11 };
  ['Basis of the in-house figure', '', 'In-house (Rs)', 'Outside — estimated (Rs)', 'Saving / (Extra) (Rs)', 'Saving %'].forEach((t, i) => { if (t) headerCell(wsCC.getCell(24, 2 + i)).value = t; });
  textCell(wsCC, 25, 2, '1.  Labor charged to jobs (recovery basis)');
  formulaMoney(wsCC, 25, 4, 'D12', d.totals.totOurLab);
  formulaMoney(wsCC, 25, 5, 'E12', d.totals.totOutEst);
  formulaMoney(wsCC, 25, 6, 'E25-D25', d.totals.totSaving);
  const p25 = wsCC.getCell(25, 7); p25.value = { formula: 'IF(E25=0,"",F25/E25)', result: d.totals.savingPct }; p25.numFmt = '0.0%'; border(p25);

  textCell(wsCC, 26, 2, '2.  Wages & salaries actually paid');
  formulaMoney(wsCC, 26, 4, "'Total cost'!H16", d.totals.totWages);
  formulaMoney(wsCC, 26, 5, 'E12', d.totals.totOutEst);
  formulaMoney(wsCC, 26, 6, 'E26-D26', d.totals.totOutEst - d.totals.totWages);
  const p26 = wsCC.getCell(26, 7); p26.value = { formula: 'IF(E26=0,"",F26/E26)', result: pct(d.totals.totOutEst - d.totals.totWages, d.totals.totOutEst) }; p26.numFmt = '0.0%'; border(p26);

  textCell(wsCC, 27, 2, '3.  Fully absorbed — wages + workshop vehicles + site overheads').font = { bold: true };
  formulaMoney(wsCC, 27, 4, 'D28+D29+D30', d.totals.totAbsorbed, true);
  formulaMoney(wsCC, 27, 5, 'E12', d.totals.totOutEst, true);
  formulaMoney(wsCC, 27, 6, 'E27-D27', d.totals.absorbedSaving, true);
  const p27 = wsCC.getCell(27, 7); p27.value = { formula: 'IF(E27=0,"",F27/E27)', result: d.totals.absorbedPct }; p27.numFmt = '0.0%'; p27.font = { bold: true }; border(p27);

  textCell(wsCC, 28, 2, '        Wages & salaries paid'); formulaMoney(wsCC, 28, 4, "'Total cost'!H16", d.totals.totWages);
  textCell(wsCC, 29, 2, '        Workshop vehicles — fuel & rental'); formulaMoney(wsCC, 29, 4, "'Total cost'!H15", d.totals.totVehicles);
  textCell(wsCC, 30, 2, '        Site overheads — electricity, telephone, misc'); formulaMoney(wsCC, 30, 4, "'Total cost'!H17", d.totals.totOverheads);

  // Sheet 14: Job-wise Comparison
  const wsJW = wb.addWorksheet('Job-wise Comparison');
  [4, 6, 16, 16, 44, 14, 14, 16, 14, 12, 10, 10].forEach((w, i) => { wsJW.getColumn(i + 1).width = w; });
  titleBand(wsJW, 12, 'Job-wise comparison — our labor cost vs outside estimate', period, ct);
  ['Se: no', 'Job Card No', 'Reg: No', 'Details of work', 'Our labor cost (Rs)', 'Our total cost (Rs)', 'Outside estimate Labor (Rs)', 'Saving / (Extra) (Rs)', 'Saving %', 'Estimate given?', 'Duplicate card?']
    .forEach((t, i) => { headerCell(wsJW.getCell(5, 2 + i)).value = t; });
  r = 6; se = 1;
  const jwBanner = (txt) => {
    wsJW.mergeCells(r, 2, r, 12);
    const c = wsJW.getCell(r, 2); c.value = txt; c.font = { bold: true, size: 11 };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE3E9EF' } };
    for (let col = 2; col <= 12; col++) border(wsJW.getCell(r, col));
    r++;
  };
  const writeJwRow = (jobNo, reg, desc, lab, tot, outEst) => {
    textCell(wsJW, r, 2, se); textCell(wsJW, r, 3, jobNo || ''); textCell(wsJW, r, 4, reg || ''); textCell(wsJW, r, 5, desc || '', { wrap: true });
    moneyCell(wsJW, r, 6, lab); moneyCell(wsJW, r, 7, tot); moneyCell(wsJW, r, 8, outEst);
    formulaMoney(wsJW, r, 9, `H${r}-F${r}`, outEst - lab);
    const pc = wsJW.getCell(r, 10); pc.value = { formula: `IF(H${r}=0,"",I${r}/H${r})`, result: outEst ? (outEst - lab) / outEst : 0 }; pc.numFmt = '0.0%'; border(pc);
    textCell(wsJW, r, 11, outEst > 0 ? 'Yes' : 'No'); textCell(wsJW, r, 12, '');
    r++; se++;
  };
  jwBanner('Repair — closed jobs');
  for (const j of d.repair.closed_jobs) writeJwRow(j.job_no, j.reg, j.description, j.labour, j.total, j.outside_estimate);
  jwBanner('Repair — pending / work-in-progress jobs');
  for (const j of d.repair.pending_jobs) writeJwRow(j.job_no, j.reg, j.description, j.labour, j.total, j.outside_estimate);
  jwBanner('Repair — other labour (daily work)');
  for (const ol of d.repair.other_labour) writeJwRow('', ol.reg, ol.desc, ol.labour, ol.labour, ol.outside);
  jwBanner('Service — total');
  for (const sv of d.service.rows) writeJwRow(sv.job_no, sv.vehicle, sv.repair_details, sv.labour, sv.subCost, sv.outsideWithTrn);
  const jwGr = r;
  wsJW.mergeCells(jwGr, 2, jwGr, 5);
  const jwGl = wsJW.getCell(jwGr, 2); jwGl.value = 'Grand Total'; jwGl.font = { bold: true }; jwGl.alignment = { horizontal: 'right' }; border(jwGl);
  for (let col = 3; col <= 5; col++) border(wsJW.getCell(jwGr, col));
  formulaMoney(wsJW, jwGr, 6, `SUM(F6:F${jwGr - 1})`, d.totals.totOurLab, true);
  formulaMoney(wsJW, jwGr, 7, `SUM(G6:G${jwGr - 1})`, r2(d.repair.sums.total + d.service.sums.total), true);
  formulaMoney(wsJW, jwGr, 8, `SUM(H6:H${jwGr - 1})`, d.totals.totOutEst, true);
  formulaMoney(wsJW, jwGr, 9, `H${jwGr}-F${jwGr}`, d.totals.totSaving, true);
  const pJw = wsJW.getCell(jwGr, 10); pJw.value = { formula: `IFERROR(I${jwGr}/H${jwGr},0)`, result: d.totals.savingPct }; pJw.numFmt = '0.0%'; pJw.font = { bold: true }; border(pJw);
  textCell(wsJW, jwGr, 11, ''); textCell(wsJW, jwGr, 12, '');
  signatures(wsJW, jwGr + 3, 11);

  // Fill Sheet 1: PROFIT OR LOSS
  [4, 38, 18, 20, 20, 12, 12, 12].forEach((w, i) => { wsPL.getColumn(i + 1).width = w; });
  titleBand(wsPL, 7, 'PROFIT OR LOSS — running the workshop in-house vs sending the work outside', period, ct);
  wsPL.mergeCells(5, 2, 5, 7);
  const h5 = wsPL.getCell(5, 2); h5.value = 'HEADLINE RESULT — fully absorbed basis (wages + workshop vehicles + site overheads)'; h5.font = { bold: true, size: 11 }; h5.alignment = { horizontal: 'center' };
  wsPL.mergeCells(6, 2, 7, 7);
  const resCell = wsPL.getCell(6, 2);
  resCell.value = { formula: 'IF($E$17>=0,"PROFIT","LOSS")', result: d.totals.isZeroActivity ? 'PROFIT' : (d.totals.absorbedSaving >= 0 ? 'PROFIT' : 'LOSS') };
  resCell.font = { bold: true, size: 24, color: { argb: (d.totals.absorbedSaving < 0 && !d.totals.isZeroActivity) ? 'FFC5221F' : 'FF008000' } };
  resCell.alignment = { horizontal: 'center', vertical: 'middle' };
  wsPL.mergeCells(8, 2, 9, 7);
  const valCell = wsPL.getCell(8, 2);
  valCell.value = { formula: '"Rs "&TEXT(ABS($E$17),"#,##0.00")', result: `Rs ${Math.abs(d.totals.absorbedSaving).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` };
  valCell.font = { bold: true, size: 20 }; valCell.alignment = { horizontal: 'center', vertical: 'middle' };
  ['', 'Basis of the in-house figure', 'In-house cost (Rs)', 'Outside cost (Rs)', 'Profit / (Loss) (Rs)', '%', 'Result']
    .forEach((t, col) => { if (t) headerCell(wsPL.getCell(14, col + 1)).value = t; });
  const plLines = [
    { row: 15, label: '1.  Labor we charged to jobs  (recovery basis)', refRow: 25, inH: d.totals.totOurLab, out: d.totals.totOutEst, sav: d.totals.totSaving, pct: d.totals.savingPct },
    { row: 16, label: '2.  Wages & salaries we actually paid', refRow: 26, inH: d.totals.totWages, out: d.totals.totOutEst, sav: d.totals.totOutEst - d.totals.totWages, pct: pct(d.totals.totOutEst - d.totals.totWages, d.totals.totOutEst) },
    { row: 17, label: '3.  Fully absorbed  — wages + workshop vehicles + site overheads', refRow: 27, inH: d.totals.totAbsorbed, out: d.totals.totOutEst, sav: d.totals.absorbedSaving, pct: d.totals.absorbedPct },
  ];
  for (const pl of plLines) {
    textCell(wsPL, pl.row, 2, pl.label);
    formulaMoney(wsPL, pl.row, 3, `'Cost Comparison'!D${pl.refRow}`, pl.inH);
    formulaMoney(wsPL, pl.row, 4, `'Cost Comparison'!E${pl.refRow}`, pl.out);
    formulaMoney(wsPL, pl.row, 5, `'Cost Comparison'!F${pl.refRow}`, pl.sav);
    const c6 = wsPL.getCell(pl.row, 6); c6.value = { formula: `'Cost Comparison'!G${pl.refRow}`, result: pl.pct }; c6.numFmt = '0.0%'; border(c6);
    const c7 = wsPL.getCell(pl.row, 7); c7.value = { formula: `IF(E${pl.row}>=0,"PROFIT","LOSS")`, result: pl.sav >= 0 ? 'PROFIT' : 'LOSS' }; c7.font = { bold: true }; border(c7);
  }
  signatures(wsPL, 22, 7);

  return { wb, data: d };
}

/**
 * Build the itemized 4-section Monthly Repair Detail HTML bill in PostgreSQL mode.
 */
async function buildMonthlyRepairDetailHtmlPg(req, year, month, deps) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const d = await buildMonthlyCostDataPg(req, year, month, deps);

  const allJobIds = [
    ...d.repair.closed_jobs.map((j) => j.id),
    ...d.repair.pending_jobs.map((j) => j.id),
  ];

  // Batch load line items for all jobs in 4 parallel queries (zero N+1)
  const [labLines, partLines, oilLines, genLines] = allJobIds.length ? await Promise.all([
    safeAll(ws, `
      SELECT job_id, mechanic, CAST(work_date AS TEXT) AS work_date,
             COALESCE(hours, 0)::double precision AS hours,
             COALESCE(rate, 0)::double precision AS rate,
             COALESCE(amount, 0)::double precision AS amount
        FROM ${s}.job_labour
       WHERE job_id = ANY(?::bigint[])
       ORDER BY work_date, id
    `, [allJobIds]),
    safeAll(ws, `
      SELECT job_id, description, COALESCE(qty, 0)::double precision AS qty,
             COALESCE(unit_price, 0)::double precision AS unit_price
        FROM ${s}.job_parts
       WHERE job_id = ANY(?::bigint[])
         AND COALESCE(is_external_repair, FALSE) = FALSE
         AND COALESCE(source_type, '') <> 'external'
       ORDER BY id
    `, [allJobIds]),
    safeAll(ws, `
      SELECT sl.job_id, pr.name AS product_name, pr.unit,
             ABS(sl.qty)::double precision AS qty,
             COALESCE(sl.unit_price, pr.unit_price, 0)::double precision AS unit_price
        FROM ${s}.stock_ledger sl
        JOIN core.products pr ON pr.id = sl.product_id
       WHERE sl.job_id = ANY(?::bigint[])
         AND sl.kind = 'issue' AND COALESCE(sl.voided, FALSE) = FALSE
       ORDER BY sl.txn_date, sl.id
    `, [allJobIds]),
    safeAll(ws, `
      SELECT t.job_id, si.name AS item_name,
             ABS(t.qty)::double precision AS qty,
             COALESCE(t.unit_price, si.unit_cost, 0)::double precision AS unit_price
        FROM ${s}.general_item_txns t
        JOIN ${s}.store_items si ON si.id = t.store_item_id
       WHERE t.job_id = ANY(?::bigint[]) AND t.txn_type = 'issue'
       ORDER BY t.txn_date, t.id
    `, [allJobIds]),
  ]) : [[], [], [], []];

  const groupByJob = (arr) => {
    const m = new Map();
    for (const row of arr) {
      const id = Number(row.job_id);
      if (!m.has(id)) m.set(id, []);
      m.get(id).push(row);
    }
    return m;
  };
  const labByJob = groupByJob(labLines);
  const partByJob = groupByJob(partLines);
  const oilByJob = groupByJob(oilLines);
  const genByJob = groupByJob(genLines);

  const esc = (v) => String(v == null ? '' : v).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const money = (n) => (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const n2 = (n) => (Number(n) || 0).toLocaleString('en-US');

  const g = { labour: 0, material: 0, oil: 0, other: 0, total: 0, jobs: 0 };
  const renderJob = (j, seIdx) => {
    const other = r2(num(j.general) + num(j.other));
    const total = r2(num(j.labour) + num(j.material) + num(j.oil) + other);
    g.labour += num(j.labour);
    g.material += num(j.material);
    g.oil += num(j.oil);
    g.other += other;
    g.total += total;
    g.jobs += 1;
    const line = (type, item, qty, rate, amt) => `<tr><td>${type}</td><td>${esc(item)}</td><td class="num">${qty}</td><td class="num">${rate}</td><td class="num">${money(amt)}</td></tr>`;
    const rows = [];
    for (const l of (labByJob.get(j.id) || [])) rows.push(line('Labour', `${l.mechanic || ''}${l.work_date ? ` · ${dateOnly(l.work_date)}` : ''}`, n2(l.hours), money(l.rate), l.amount));
    for (const p of (partByJob.get(j.id) || [])) rows.push(line('Part', p.description || '', n2(p.qty), money(p.unit_price), num(p.qty) * num(p.unit_price)));
    for (const o of (oilByJob.get(j.id) || [])) rows.push(line('Oil', `${o.product_name || ''}${o.unit ? ` (${o.unit})` : ''}`, n2(o.qty), money(o.unit_price), num(o.qty) * num(o.unit_price)));
    for (const gl of (genByJob.get(j.id) || [])) rows.push(line('General', gl.item_name || '', n2(gl.qty), money(gl.unit_price), num(gl.qty) * num(gl.unit_price)));
    const body = rows.join('') || '<tr><td colspan="5" class="muted">No line items recorded.</td></tr>';
    return `<div class="job">
      <div class="jh"><b>${seIdx}. Job ${esc(j.job_no)}</b> — ${esc(j.vehicle || '')}${j.project ? ` · ${esc(j.project)}` : ''} · <span class="st">${esc(j.status)}</span> · ${esc(dateOnly(j.completed_at || j.requested_at))}
        ${j.description ? `<div class="desc">${esc(j.description)}</div>` : ''}</div>
      <table class="det"><thead><tr><th>Type</th><th>Item / Description</th><th class="num">Qty</th><th class="num">Rate/Price</th><th class="num">Amount</th></tr></thead>
      <tbody>${body}</tbody>
      <tfoot><tr class="jt"><td colspan="4">Job total — Labour ${money(j.labour)} · Spare ${money(j.material)} · Lube ${money(j.oil)} · Other ${money(other)}</td><td class="num"><b>${money(total)}</b></td></tr></tfoot>
      </table></div>`;
  };

  const closedHtml = `<h2>Closed Jobs — completed &amp; closed in ${esc(d.period)} (${d.repair.closed_jobs.length})</h2>`
    + (d.repair.closed_jobs.length ? d.repair.closed_jobs.map((j, i) => renderJob(j, i + 1)).join('') : '<p class="muted">None.</p>');
  const pendingHtml = `<h2>Pending Jobs — repairs still in progress as of ${esc(d.period)} (${d.repair.pending_jobs.length})</h2>`
    + (d.repair.pending_jobs.length ? d.repair.pending_jobs.map((j, i) => renderJob(j, i + 1)).join('') : '<p class="muted">None.</p>');

  const otherRows = d.repair.other_labour.map((ol, i) => {
    g.labour += num(ol.labour);
    g.total += num(ol.labour);
    return `<tr><td>${i + 1}</td><td>${esc(ol.atype)}</td><td><b>${esc(ol.reg)}</b></td><td>${esc(ol.ec)}</td><td>${esc(ol.project)}</td><td>${esc(ol.desc)}</td><td class="num">${money(ol.labour)}</td><td class="num">${ol.outside > 0 ? money(ol.outside) : '—'}</td></tr>`;
  }).join('');
  const otherHtml = `<h2>Other Labour — daily work in ${esc(d.period)} not on a job above (${d.repair.other_labour.length} vehicles)</h2>`
    + (otherRows ? `<table class="det"><thead><tr><th>#</th><th>Type</th><th>Vehicle</th><th>EC</th><th>Project</th><th>Description</th><th class="num">Our Labour</th><th class="num">Outside Est.</th></tr></thead><tbody>${otherRows}</tbody></table>` : '<p class="muted">None.</p>');

  const sparesRows = d.repair.spares_supply.map((ss, i) => {
    g.material += num(ss.material);
    g.total += num(ss.material);
    return `<tr><td>${i + 1}</td><td>${esc(ss.atype)}</td><td><b>${esc(ss.reg)}</b></td><td>${esc(ss.ec)}</td><td>${esc(ss.project)}</td><td>${esc(ss.desc)}</td><td class="num">${money(ss.material)}</td></tr>`;
  }).join('');
  const sparesHtml = `<h2>Spares Supply — stores materials issued in ${esc(d.period)} (${d.repair.spares_supply.length} vehicles)</h2>`
    + (sparesRows ? `<table class="det"><thead><tr><th>#</th><th>Type</th><th>Vehicle</th><th>EC</th><th>Project</th><th>Parts Issued</th><th class="num">Spares Cost</th></tr></thead><tbody>${sparesRows}</tbody></table>` : '<p class="muted">None.</p>');

  return `<!doctype html><html><head><meta charset="utf-8"><title>Repair Detail ${esc(d.period)}</title>
<style>
  @page { size: A4; margin: 12mm; } body { font-family: Arial, sans-serif; color:#000; font-size:11px; margin:0; padding:12px; }
  h1 { font-size:17px; margin:0 0 2px; } h2 { font-size:13px; margin:16px 0 6px; border-bottom:2px solid #333; padding-bottom:2px; }
  .sub { color:#444; margin-bottom:8px; } button { padding:8px 14px; font-size:14px; margin:10px 0; cursor:pointer; }
  .job { border:1px solid #bbb; border-radius:4px; padding:6px 8px; margin:0 0 8px; break-inside:avoid; }
  .jh { margin-bottom:4px; } .jh .st { color:#1d5a73; font-weight:bold; } .desc { color:#555; font-size:10px; margin-top:2px; }
  table.det { width:100%; border-collapse:collapse; } .det th,.det td { border:1px solid #ccc; padding:2px 5px; }
  .det th { background:#f0f0f0; text-align:left; } td.num,th.num { text-align:right; white-space:nowrap; }
  .det tfoot .jt td { background:#f7f7f7; font-weight:bold; } .muted { color:#999; }
  .grand { margin-top:14px; border-top:3px double #333; padding-top:8px; }
  .grand table { width:auto; margin-left:auto; border-collapse:collapse; } .grand td { padding:3px 12px; } .grand .tot { font-size:15px; font-weight:bold; border-top:2px solid #333; }
  @media print { .noprint { display:none; } }
</style></head><body>
<button class="noprint" data-print>🖨 Print / Save as PDF</button><script src="/js/dom-actions.js"></script>
<h1>${esc(d.companyTitle)}</h1>
<div class="sub">Monthly Repair Detail — <b>${esc(d.period)}</b> · ${g.jobs} job(s)</div>
${closedHtml}
${pendingHtml}
${otherHtml}
${sparesHtml}
<div class="grand"><table>
  <tr><td>Labour</td><td class="num">${money(g.labour)}</td></tr>
  <tr><td>Spare parts</td><td class="num">${money(g.material)}</td></tr>
  <tr><td>Lubricant</td><td class="num">${money(g.oil)}</td></tr>
  <tr><td>Other material</td><td class="num">${money(g.other)}</td></tr>
  <tr class="tot"><td>Grand total (${g.jobs} jobs)</td><td class="num">${money(g.total)}</td></tr>
</table></div>
</body></html>`;
}

module.exports = {
  buildMonthlyCostDataPg,
  buildMonthlyCostWorkbookPg,
  buildMonthlyRepairDetailHtmlPg,
};
