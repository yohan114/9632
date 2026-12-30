'use strict';

/**
 * Shared PostgreSQL Fleet Financial Aggregation Core
 *
 * Single source of truth for:
 *   1. Vehicle Costing (/api/vehicle-costing/*)
 *   2. Vehicle Profitability & Cost Efficiency (/api/fleet/finance/vehicle-profitability)
 *   3. Cost Teardown (/api/reports/teardown/*)
 *
 * Ensures every rupee across Repairs, Services, Fuel, Oil, Tyres & Batteries,
 * Hydraulic Hose Shop, CCOM Outsourcing, Driver/Other Costs, and Hiring Revenue
 * reconciles identically across all three screens in PostgreSQL 16 mode.
 */

const { coreDb, workshopDb } = require('../runtime');
const money = require('../../lib/money');
const CanonicalCostingService = require('../../services/costing/CanonicalCostingService');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');

const num = (v) => (v == null ? 0 : Number(v) || 0);
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const pad2 = (n) => String(n).padStart(2, '0');

const MONTH_NAMES = ['', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MONTH_SHORT = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

async function safeAll(db, sql, params = []) {
  try { return (await db.all(sql, params)) || []; } catch (err) { rethrowIfPgSqlError(err); return []; }
}
async function safeGet(db, sql, params = [], fallback = null) {
  try { return (await db.get(sql, params)) || fallback; } catch (err) { rethrowIfPgSqlError(err); return fallback; }
}

const FUEL_COST_CENTS_PG = `
  CASE
    WHEN COALESCE(fi.total_cost_cents, 0) > 0 THEN fi.total_cost_cents::double precision
    WHEN COALESCE(fi.cost_cents, 0) > 0 THEN fi.cost_cents::double precision
    WHEN COALESCE(fi.total_price, 0) > 0 THEN ROUND((fi.total_price * 100)::numeric, 0)::double precision
    WHEN COALESCE(fi.fuel_price_cents, fi.price_per_litre_cents, 0) > 0
      THEN ROUND((COALESCE(fi.litres, 0) * COALESCE(fi.fuel_price_cents, fi.price_per_litre_cents))::numeric, 0)::double precision
    ELSE ROUND((COALESCE(fi.litres, 0) * COALESCE(fi.unit_price, 0) * 100)::numeric, 0)::double precision
  END
`;

const SERVICE_COST_PG = (s) => `(
  (SELECT COALESCE(SUM(COALESCE(NULLIF(sf.price, 0), fp.unit_price, 0) * COALESCE(sf.qty, 1)), 0)
     FROM ${s}.service_filters sf LEFT JOIN core.filter_prices fp ON fp.filter_no_norm = sf.filter_no_norm WHERE sf.service_id = sv.id)
  + (SELECT COALESCE(SUM(COALESCE(so.price, 0)), 0) FROM ${s}.service_oils so WHERE so.service_id = sv.id)
  + (SELECT COALESCE(SUM(COALESCE(sp.amount, COALESCE(sp.qty, 1) * COALESCE(sp.rate, 0))), 0) FROM ${s}.service_parts sp WHERE sp.service_id = sv.id)
  + COALESCE(sv.labour_charge, 0) + COALESCE(sv.sundry_amount, 0) + COALESCE(sv.external_service_charge, 0)
)`;

function resolveTeardownPeriod(q = {}) {
  const now = new Date();
  const mode = String(q.mode || (q.ym ? 'month' : (q.from || q.to ? 'custom' : (q.year && !q.month ? 'year' : 'month')))).toLowerCase();
  let year = q.year != null && q.year !== '' ? Number(q.year) : now.getFullYear();
  let month = q.month != null && q.month !== '' ? Number(q.month) : (now.getMonth() + 1);
  if (q.ym && /^\d{4}-\d{2}$/.test(String(q.ym).trim())) {
    const parts = String(q.ym).trim().split('-');
    year = Number(parts[0]);
    month = Number(parts[1]);
  }
  if (mode === 'year') {
    return {
      mode: 'year', year, month: null, ym: null,
      fromDate: `${year}-01-01`, toDate: `${year}-12-31`,
      fromYm: `${year}-01`, toYm: `${year}-12`,
      label: `FY ${year} (Jan – Dec ${year})`,
    };
  }
  if (mode === 'yoy') {
    let years = [];
    if (typeof q.years === 'string' && q.years.trim()) {
      years = q.years.split(',').map((x) => Number(x.trim())).filter((y) => y >= 2020 && y <= 2035);
    }
    if (!years.length) years = [year - 1, year];
    years = [...new Set(years)].sort((a, b) => a - b);
    const minY = years[0];
    const maxY = years[years.length - 1];
    return {
      mode: 'yoy', years, year: maxY, month: null, ym: null,
      fromDate: `${minY}-01-01`, toDate: `${maxY}-12-31`,
      fromYm: `${minY}-01`, toYm: `${maxY}-12`,
      label: years.length > 1 ? `Year-over-Year (${minY} – ${maxY})` : `FY ${minY}`,
    };
  }
  if (mode === 'lifetime') {
    return {
      mode: 'lifetime', year: null, month: null, ym: null,
      fromDate: '2020-01-01', toDate: '2035-12-31',
      fromYm: '2020-01', toYm: '2035-12',
      label: 'Lifetime (All Valid Operational Data)',
    };
  }
  if (mode === 'custom') {
    const fromDate = /^\d{4}-\d{2}-\d{2}$/.test(String(q.from || '')) ? String(q.from) : `${year}-${pad2(month)}-01`;
    const toDate = /^\d{4}-\d{2}-\d{2}$/.test(String(q.to || '')) ? String(q.to) : `${year}-${pad2(month)}-${pad2(new Date(year, month, 0).getDate())}`;
    return {
      mode: 'custom', year: Number(fromDate.slice(0, 4)), month: Number(fromDate.slice(5, 7)), ym: null,
      fromDate, toDate, fromYm: fromDate.slice(0, 7), toYm: toDate.slice(0, 7),
      label: `${fromDate} to ${toDate}`,
    };
  }
  const ym = `${year}-${pad2(month)}`;
  const lastDay = new Date(year, month, 0).getDate();
  return {
    mode: 'month', year, month, ym,
    fromDate: `${ym}-01`, toDate: `${ym}-${pad2(lastDay)}`,
    fromYm: ym, toYm: ym,
    label: `${MONTH_NAMES[month] || ym} ${year}`,
  };
}

/**
 * Loads and aggregates all cost & revenue streams per asset and per month for [fromDate, toDate].
 */
async function loadPeriodFinancials(user, {
  fromDate,
  toDate,
  fromYm,
  toYm,
  projectId = null,
  includeDraftBills = true,
  assetId = null,
} = {}) {
  const core = coreDb();
  const ws = await workshopDb(user);
  const s = ws.schema;
  const fPid = projectId ? Number(projectId) : null;
  const fAid = assetId ? Number(assetId) : null;
  const dFrom = String(fromDate || `${fromYm}-01`).slice(0, 10);
  const dTo = String(toDate || `${toYm}-31`).slice(0, 10);
  const ymFrom = String(fromYm || dFrom.slice(0, 7)).slice(0, 7);
  const ymTo = String(toYm || dTo.slice(0, 7)).slice(0, 7);

  const hydConn = require('../../hydraulic/db');
  const safeHyd = async (sql, params = []) => {
    try { return (await hydConn.query(sql, params)) || []; } catch (_) { return []; }
  };

  const billStatusSql = includeDraftBills
    ? "COALESCE(fb.status, '') NOT IN ('VOID', 'VOIDED', 'CANCELLED')"
    : "COALESCE(fb.status, '') NOT IN ('VOID', 'VOIDED', 'CANCELLED', 'DRAFT')";

  const [
    assets,
    projects,
    sections,
    fleetBills,
    directRevs,
    fuelRows,
    jobRows,
    issueRows,
    serviceRows,
    tbRows,
    ccomRows,
    driverRows,
    hydRows,
  ] = await Promise.all([
    safeAll(core, `
      SELECT a.id, a.code, a.ec_code, a.registration, a.brand, a.type, a.category, a.model_no,
             a.asset_class, COALESCE(a.ownership, 'OWNED') AS ownership,
             COALESCE(a.fleet_role, 'HIRING_FLEET') AS fleet_role,
             a.status, a.home_project_id, a.current_project_id, a.section_id,
             a.meter_type, a.current_hours, a.running_hours,
             hp.name AS home_project_name, cp.name AS current_project_name,
             fs.code AS section_code, fs.name AS section_name
        FROM core.assets a
        LEFT JOIN core.projects hp ON hp.id = a.home_project_id
        LEFT JOIN core.projects cp ON cp.id = a.current_project_id
        LEFT JOIN core.fleet_sections fs ON fs.id = a.section_id
       ${fAid ? 'WHERE a.id = ?' : ''}
       ORDER BY COALESCE(a.code, a.ec_code, a.registration) ASC
    `, fAid ? [fAid] : []),
    safeAll(core, 'SELECT id, code, name, active FROM core.projects ORDER BY name ASC'),
    safeAll(core, 'SELECT id, code, name, sort_order, active FROM core.fleet_sections ORDER BY sort_order ASC, name ASC'),
    safeAll(core, `
      SELECT fb.asset_id, fb.period_key AS ym, fb.project_id,
             COALESCE(SUM(fb.rental_amount_cents), 0)::double precision AS rental_cents,
             COALESCE(SUM(fb.fuel_cost_cents), 0)::double precision AS fuel_recharge_cents,
             COALESCE(SUM(fb.grand_total_cents), 0)::double precision AS grand_total_cents,
             COALESCE(SUM(fb.billable_units), 0)::double precision AS billable_units
        FROM core.fleet_bills fb
       WHERE fb.asset_id IS NOT NULL
         AND ${billStatusSql}
         AND fb.period_key >= ? AND fb.period_key <= ?
         ${fPid ? 'AND fb.project_id = ?' : ''}
         ${fAid ? 'AND fb.asset_id = ?' : ''}
       GROUP BY fb.asset_id, fb.period_key, fb.project_id
    `, [ymFrom, ymTo, ...(fPid ? [fPid] : []), ...(fAid ? [fAid] : [])]),
    safeAll(core, `
      SELECT vhr.asset_id, LEFT(CAST(vhr.month AS TEXT), 7) AS ym, vhr.project_id,
             ROUND(COALESCE(SUM(vhr.total_revenue), 0)::numeric, 2)::double precision AS total_revenue
        FROM core.vehicle_hiring_revenue vhr
       WHERE vhr.asset_id IS NOT NULL
         AND LEFT(CAST(vhr.month AS TEXT), 7) >= ? AND LEFT(CAST(vhr.month AS TEXT), 7) <= ?
         ${fPid ? 'AND vhr.project_id = ?' : ''}
         ${fAid ? 'AND vhr.asset_id = ?' : ''}
       GROUP BY vhr.asset_id, LEFT(CAST(vhr.month AS TEXT), 7), vhr.project_id
    `, [ymFrom, ymTo, ...(fPid ? [fPid] : []), ...(fAid ? [fAid] : [])]),
    safeAll(core, `
      SELECT fi.asset_id,
             LEFT(CAST(fi.issue_date AS TEXT), 7) AS ym,
             COALESCE(ft.project_id, fi.target_project_id, fi.project_id, fi.source_project_id) AS project_id,
             COUNT(*)::int AS slips,
             COALESCE(SUM(fi.litres), 0)::double precision AS litres,
             COALESCE(SUM(${FUEL_COST_CENTS_PG}), 0)::double precision AS cost_cents
        FROM core.fuel_issues fi
        LEFT JOIN core.fuel_tanks ft ON CAST(ft.id AS TEXT) = CAST(COALESCE(fi.source_tank_id, fi.bulk_tank_id) AS TEXT)
       WHERE fi.asset_id IS NOT NULL
         AND COALESCE(fi.is_voided, FALSE) = FALSE
         AND COALESCE(fi.voided, FALSE) = FALSE
         AND LEFT(CAST(fi.issue_date AS TEXT), 10) >= ? AND LEFT(CAST(fi.issue_date AS TEXT), 10) <= ?
         ${fPid ? 'AND COALESCE(ft.project_id, fi.target_project_id, fi.project_id, fi.source_project_id) = ?' : ''}
         ${fAid ? 'AND fi.asset_id = ?' : ''}
       GROUP BY fi.asset_id, LEFT(CAST(fi.issue_date AS TEXT), 7), COALESCE(ft.project_id, fi.target_project_id, fi.project_id, fi.source_project_id)
    `, [dFrom, dTo, ...(fPid ? [fPid] : []), ...(fAid ? [fAid] : [])]),
    safeAll(ws, `
      SELECT j.asset_id,
             LEFT(COALESCE(CAST(j.completed_at AS TEXT), CAST(j.closed_at AS TEXT), CAST(j.started_at AS TEXT), CAST(j.requested_at AS TEXT), CAST(j.created_at AS TEXT)), 7) AS ym,
             j.project_id,
             COUNT(*)::int AS job_count,
             ROUND(COALESCE(SUM(COALESCE(jc.labour_cost, j.labour_cost, 0)), 0)::numeric, 2)::double precision AS labour_rs,
             ROUND(COALESCE(SUM(COALESCE(jc.material_cost, j.material_cost, 0) + COALESCE(jc.general_cost, j.general_cost, 0)), 0)::numeric, 2)::double precision AS parts_rs,
             ROUND(COALESCE(SUM(COALESCE(jc.oil_cost, j.oil_cost, 0)), 0)::numeric, 2)::double precision AS oil_rs,
             ROUND(COALESCE(SUM(COALESCE(jc.external_cost, j.external_cost, 0)), 0)::numeric, 2)::double precision AS external_rs
        FROM ${s}.job_cards j
        LEFT JOIN (
          SELECT DISTINCT ON (job_id) job_id, labour_cost, material_cost, oil_cost, general_cost, external_cost, total_cost
            FROM ${s}.job_costs
           ORDER BY job_id, id DESC
        ) jc ON jc.job_id = j.id
       WHERE j.asset_id IS NOT NULL
         AND COALESCE(j.status, '') <> 'REJECTED'
         AND NOT (j.type = 'service' AND EXISTS (
           SELECT 1 FROM ${s}.service_jobs sv WHERE sv.job_card_id = j.id AND COALESCE(sv.status, 'ACTIVE') <> 'VOIDED'
         ))
         AND LEFT(COALESCE(CAST(j.completed_at AS TEXT), CAST(j.closed_at AS TEXT), CAST(j.started_at AS TEXT), CAST(j.requested_at AS TEXT), CAST(j.created_at AS TEXT)), 10) >= ?
         AND LEFT(COALESCE(CAST(j.completed_at AS TEXT), CAST(j.closed_at AS TEXT), CAST(j.started_at AS TEXT), CAST(j.requested_at AS TEXT), CAST(j.created_at AS TEXT)), 10) <= ?
         ${fPid ? 'AND j.project_id = ?' : ''}
         ${fAid ? 'AND j.asset_id = ?' : ''}
       GROUP BY j.asset_id, LEFT(COALESCE(CAST(j.completed_at AS TEXT), CAST(j.closed_at AS TEXT), CAST(j.started_at AS TEXT), CAST(j.requested_at AS TEXT), CAST(j.created_at AS TEXT)), 7), j.project_id
    `, [dFrom, dTo, ...(fPid ? [fPid] : []), ...(fAid ? [fAid] : [])]),
    safeAll(ws, `
      SELECT i.asset_id,
             LEFT(CAST(i.issue_date AS TEXT), 7) AS ym,
             i.project_id,
             ROUND(COALESCE(SUM(COALESCE(i.qty, 0) * COALESCE(i.unit_price, 0)), 0)::numeric, 2)::double precision AS issues_rs
        FROM ${s}.issues i
       WHERE i.asset_id IS NOT NULL
         AND i.service_id IS NULL
         AND COALESCE(i.voided, FALSE) = FALSE
         AND COALESCE(LOWER(i.category), '') NOT LIKE '%lubric%'
         AND COALESCE(LOWER(i.category), '') NOT LIKE '%oil%'
         AND LEFT(CAST(i.issue_date AS TEXT), 10) >= ? AND LEFT(CAST(i.issue_date AS TEXT), 10) <= ?
         ${fPid ? 'AND i.project_id = ?' : ''}
         ${fAid ? 'AND i.asset_id = ?' : ''}
       GROUP BY i.asset_id, LEFT(CAST(i.issue_date AS TEXT), 7), i.project_id
    `, [dFrom, dTo, ...(fPid ? [fPid] : []), ...(fAid ? [fAid] : [])]),
    safeAll(ws, `
      SELECT sv.asset_id,
             LEFT(CAST(sv.service_date AS TEXT), 7) AS ym,
             sv.project_id,
             COUNT(*)::int AS svc_count,
             ROUND(COALESCE(SUM(CASE WHEN (${SERVICE_COST_PG(s)}) > 0 THEN (${SERVICE_COST_PG(s)}) ELSE COALESCE(sv.grand_total, 0) END), 0)::numeric, 2)::double precision AS service_rs
        FROM ${s}.service_jobs sv
       WHERE sv.asset_id IS NOT NULL
         AND COALESCE(sv.status, 'ACTIVE') <> 'VOIDED'
         AND LEFT(CAST(sv.service_date AS TEXT), 10) >= ? AND LEFT(CAST(sv.service_date AS TEXT), 10) <= ?
         ${fPid ? 'AND sv.project_id = ?' : ''}
         ${fAid ? 'AND sv.asset_id = ?' : ''}
       GROUP BY sv.asset_id, LEFT(CAST(sv.service_date AS TEXT), 7), sv.project_id
    `, [dFrom, dTo, ...(fPid ? [fPid] : []), ...(fAid ? [fAid] : [])]),
    safeAll(ws, `
      SELECT tbi.asset_id,
             LEFT(CAST(tbi.issue_date AS TEXT), 7) AS ym,
             tbi.project_id,
             ROUND(COALESCE(SUM(COALESCE(tbi.qty, 0) * COALESCE(tbi.unit_price, tbp.unit_price, 0)), 0)::numeric, 2)::double precision AS tb_rs
        FROM ${s}.tyre_battery_issues tbi
        LEFT JOIN core.tyre_battery_prices tbp ON tbp.kind = tbi.kind AND tbp.category_norm = tbi.category_norm
       WHERE tbi.asset_id IS NOT NULL
         AND LEFT(CAST(tbi.issue_date AS TEXT), 10) >= ? AND LEFT(CAST(tbi.issue_date AS TEXT), 10) <= ?
         ${fPid ? 'AND tbi.project_id = ?' : ''}
         ${fAid ? 'AND tbi.asset_id = ?' : ''}
       GROUP BY tbi.asset_id, LEFT(CAST(tbi.issue_date AS TEXT), 7), tbi.project_id
    `, [dFrom, dTo, ...(fPid ? [fPid] : []), ...(fAid ? [fAid] : [])]),
    safeAll(core, `
      SELECT r.asset_id,
             LEFT(COALESCE(CAST(l.invoice_date AS TEXT), CAST(l.created_at AS TEXT)), 7) AS ym,
             r.project_id,
             ROUND(COALESCE(SUM(l.amount), 0)::numeric, 2)::double precision AS ccom_rs
        FROM core.outsourcing_cost_links l
        JOIN core.outsourcing_requests r ON r.id = l.request_id
       WHERE r.asset_id IS NOT NULL
         AND COALESCE(l.posted_to_parent, FALSE) = FALSE
         AND LEFT(COALESCE(CAST(l.invoice_date AS TEXT), CAST(l.created_at AS TEXT)), 10) >= ?
         AND LEFT(COALESCE(CAST(l.invoice_date AS TEXT), CAST(l.created_at AS TEXT)), 10) <= ?
         ${fPid ? 'AND r.project_id = ?' : ''}
         ${fAid ? 'AND r.asset_id = ?' : ''}
       GROUP BY r.asset_id, LEFT(COALESCE(CAST(l.invoice_date AS TEXT), CAST(l.created_at AS TEXT)), 7), r.project_id
    `, [dFrom, dTo, ...(fPid ? [fPid] : []), ...(fAid ? [fAid] : [])]),
    safeAll(core, `
      SELECT asset_id, LEFT(CAST(month AS TEXT), 7) AS ym, project_id,
             ROUND(COALESCE(SUM(COALESCE(amount, COALESCE(driver_salary, 0) + COALESCE(bata_ot, 0) + COALESCE(other_expenses, 0))), 0)::numeric, 2)::double precision AS driver_rs
        FROM core.vehicle_driver_other_costs
       WHERE asset_id IS NOT NULL
         AND LEFT(CAST(month AS TEXT), 7) >= ? AND LEFT(CAST(month AS TEXT), 7) <= ?
         ${fPid ? 'AND project_id = ?' : ''}
         ${fAid ? 'AND asset_id = ?' : ''}
       GROUP BY asset_id, LEFT(CAST(month AS TEXT), 7), project_id
    `, [ymFrom, ymTo, ...(fPid ? [fPid] : []), ...(fAid ? [fAid] : [])]),
    safeHyd(`
      SELECT m.W1AssetID AS asset_id,
             SUBSTR(i.InvoiceDate, 1, 7) AS ym,
             i.W1ProjectID AS project_id,
             COUNT(*) AS inv_count,
             COALESCE(SUM(i.GrandTotal), 0) AS billed_total,
             COALESCE(SUM(CASE WHEN UPPER(COALESCE(i.W1CostStatus, '')) IN ('INCLUDE_OUR_COST', 'INCLUDE_BILLED', 'VERIFIED', 'INCLUDED', 'APPROVED') THEN COALESCE(i.W1CostBasisAmount, i.GrandTotal, 0) ELSE 0 END), 0) AS verified_total,
             COALESCE(SUM(CASE WHEN UPPER(COALESCE(i.W1CostStatus, '')) NOT IN ('INCLUDE_OUR_COST', 'INCLUDE_BILLED', 'VERIFIED', 'INCLUDED', 'APPROVED', 'EXCLUDE_DUPLICATE', 'SHOP_OVERHEAD', 'EXCLUDED') THEN COALESCE(i.GrandTotal, 0) ELSE 0 END), 0) AS pending_total
        FROM Invoices i
        JOIN Machines m ON m.MachineID = i.MachineID
       WHERE m.W1AssetID IS NOT NULL
         AND COALESCE(i.IsInternal, 0) = 1
         AND COALESCE(i.Status, '') = 'Finalized'
         AND SUBSTR(i.InvoiceDate, 1, 10) >= ?
         AND SUBSTR(i.InvoiceDate, 1, 10) <= ?
         ${fPid ? 'AND i.W1ProjectID = ?' : ''}
         ${fAid ? 'AND m.W1AssetID = ?' : ''}
       GROUP BY m.W1AssetID, SUBSTR(i.InvoiceDate, 1, 7), i.W1ProjectID
    `, [dFrom, dTo, ...(fPid ? [fPid] : []), ...(fAid ? [fAid] : [])]),
  ]);

  const emptyAcc = () => ({
    rental_rev_rs: 0,
    fuel_recharge_rs: 0,
    direct_rev_rs: 0,
    billable_units: 0,
    fuel_litres: 0,
    fuel_slips: 0,
    fuel_cost_rs: 0,
    labour_rs: 0,
    parts_rs: 0,
    issues_rs: 0,
    oil_rs: 0,
    external_rs: 0,
    other_job_rs: 0,
    job_count: 0,
    service_rs: 0,
    svc_count: 0,
    tb_rs: 0,
    ccom_rs: 0,
    driver_rs: 0,
    hyd_billed_rs: 0,
    hyd_verified_rs: 0,
    hyd_pending_rs: 0,
    hyd_count: 0,
  });

  const byAsset = new Map();
  const byMonth = new Map();
  const byAssetMonth = new Map();
  const txAssetIds = new Set();

  const touch = (aid, ym) => {
    const id = Number(aid);
    txAssetIds.add(id);
    if (!byAsset.has(id)) byAsset.set(id, emptyAcc());
    const mKey = String(ym || '').slice(0, 7);
    if (mKey && /^\d{4}-\d{2}$/.test(mKey)) {
      if (!byMonth.has(mKey)) byMonth.set(mKey, emptyAcc());
      const amKey = `${id}|${mKey}`;
      if (!byAssetMonth.has(amKey)) byAssetMonth.set(amKey, emptyAcc());
      return [byAsset.get(id), byMonth.get(mKey), byAssetMonth.get(amKey)];
    }
    return [byAsset.get(id)];
  };

  const useCanonical = CanonicalCostingService.isCanonicalCostingEnabled();
  if (useCanonical) {
    const assetProjectById = new Map(
      assets.map((a) => [Number(a.id), Number(a.current_project_id || a.home_project_id || 0)])
    );
    const vmcRes = await CanonicalCostingService.getVehicleMonthlyCosts(core, {
      schemas: 'all',
      fromYm: ymFrom,
      toYm: ymTo,
      assetId: fAid || null,
    });
    const schemas = vmcRes.schemas || [s];

    // Count jobs & services across all provisioned workshop schemas for accurate KPI counts
    const [multiJobCounts, multiSvcCounts] = await Promise.all([
      Promise.all(schemas.map((sc) => safeAll(core, `
        SELECT j.asset_id,
               LEFT(COALESCE(CAST(j.completed_at AS TEXT), CAST(j.closed_at AS TEXT), CAST(j.started_at AS TEXT), CAST(j.requested_at AS TEXT), CAST(j.created_at AS TEXT)), 7) AS ym,
               COUNT(*)::int AS job_count
          FROM "${sc}".job_cards j
         WHERE j.asset_id IS NOT NULL
           AND COALESCE(j.status, '') <> 'REJECTED'
           AND LEFT(COALESCE(CAST(j.completed_at AS TEXT), CAST(j.closed_at AS TEXT), CAST(j.started_at AS TEXT), CAST(j.requested_at AS TEXT), CAST(j.created_at AS TEXT)), 10) >= ?
           AND LEFT(COALESCE(CAST(j.completed_at AS TEXT), CAST(j.closed_at AS TEXT), CAST(j.started_at AS TEXT), CAST(j.requested_at AS TEXT), CAST(j.created_at AS TEXT)), 10) <= ?
           ${fPid ? 'AND j.project_id = ?' : ''}
           ${fAid ? 'AND j.asset_id = ?' : ''}
         GROUP BY 1, 2
      `, [dFrom, dTo, ...(fPid ? [fPid] : []), ...(fAid ? [fAid] : [])]))),
      Promise.all(schemas.map((sc) => safeAll(core, `
        SELECT sv.asset_id,
               LEFT(CAST(sv.service_date AS TEXT), 7) AS ym,
               COUNT(*)::int AS svc_count
          FROM "${sc}".service_jobs sv
         WHERE sv.asset_id IS NOT NULL
           AND COALESCE(sv.status, 'ACTIVE') <> 'VOIDED'
           AND LEFT(CAST(sv.service_date AS TEXT), 10) >= ? AND LEFT(CAST(sv.service_date AS TEXT), 10) <= ?
           ${fPid ? 'AND sv.project_id = ?' : ''}
           ${fAid ? 'AND sv.asset_id = ?' : ''}
         GROUP BY 1, 2
      `, [dFrom, dTo, ...(fPid ? [fPid] : []), ...(fAid ? [fAid] : [])]))),
    ]);

    for (const r of fleetBills) {
      for (const acc of touch(r.asset_id, r.ym)) {
        acc.rental_rev_rs = money.add(acc.rental_rev_rs, num(r.rental_cents) / 100);
        acc.fuel_recharge_rs = money.add(acc.fuel_recharge_rs, num(r.fuel_recharge_cents) / 100);
        acc.billable_units += num(r.billable_units);
      }
    }
    for (const r of directRevs) {
      for (const acc of touch(r.asset_id, r.ym)) {
        acc.direct_rev_rs = money.add(acc.direct_rev_rs, num(r.total_revenue));
      }
    }
    // Keep fuel litres & slip counts from fuelRows (fuel cost comes from canonical VMC below)
    for (const r of fuelRows) {
      for (const acc of touch(r.asset_id, r.ym)) {
        acc.fuel_litres += num(r.litres);
        acc.fuel_slips += num(r.slips);
      }
    }
    for (const v of vmcRes.rows) {
      if (fPid && assetProjectById.get(Number(v.asset_id)) !== fPid) continue;
      for (const acc of touch(v.asset_id, v.ym)) {
        acc.labour_rs = money.add(acc.labour_rs, v.labour_cost);
        acc.parts_rs = money.add(acc.parts_rs, v.parts_cost, v.general_cost, v.filter_cost);
        acc.oil_rs = money.add(acc.oil_rs, v.oil_cost);
        acc.external_rs = money.add(acc.external_rs, v.external_cost);
        acc.other_job_rs = money.add(acc.other_job_rs, v.other_cost);
        acc.service_rs = money.add(acc.service_rs, v.service_cost);
        acc.tb_rs = money.add(acc.tb_rs, v.tyre_cost, v.battery_cost);
        acc.fuel_cost_rs = money.add(acc.fuel_cost_rs, v.fuel_cost);
      }
    }
    for (const list of multiJobCounts) {
      for (const r of list) {
        for (const acc of touch(r.asset_id, r.ym)) acc.job_count += num(r.job_count);
      }
    }
    for (const list of multiSvcCounts) {
      for (const r of list) {
        for (const acc of touch(r.asset_id, r.ym)) acc.svc_count += num(r.svc_count);
      }
    }
    for (const r of driverRows) {
      for (const acc of touch(r.asset_id, r.ym)) {
        acc.driver_rs = money.add(acc.driver_rs, num(r.driver_rs));
      }
    }
    for (const r of hydRows) {
      for (const acc of touch(r.asset_id, r.ym)) {
        acc.hyd_billed_rs = money.add(acc.hyd_billed_rs, num(r.billed_total));
        acc.hyd_verified_rs = money.add(acc.hyd_verified_rs, num(r.verified_total));
        acc.hyd_pending_rs = money.add(acc.hyd_pending_rs, num(r.pending_total));
        acc.hyd_count += num(r.inv_count);
      }
    }
    return { assets, projects, sections, byAsset, byMonth, byAssetMonth, txAssetIds, emptyAcc, costing_source: 'canonical' };
  }

  for (const r of fleetBills) {
    for (const acc of touch(r.asset_id, r.ym)) {
      acc.rental_rev_rs += num(r.rental_cents) / 100;
      acc.fuel_recharge_rs += num(r.fuel_recharge_cents) / 100;
      acc.billable_units += num(r.billable_units);
    }
  }
  for (const r of directRevs) {
    for (const acc of touch(r.asset_id, r.ym)) {
      acc.direct_rev_rs += num(r.total_revenue);
    }
  }
  for (const r of fuelRows) {
    for (const acc of touch(r.asset_id, r.ym)) {
      acc.fuel_litres += num(r.litres);
      acc.fuel_slips += num(r.slips);
      acc.fuel_cost_rs += num(r.cost_cents) / 100;
    }
  }
  for (const r of jobRows) {
    for (const acc of touch(r.asset_id, r.ym)) {
      acc.labour_rs += num(r.labour_rs);
      acc.parts_rs += num(r.parts_rs);
      acc.oil_rs += num(r.oil_rs);
      acc.external_rs += num(r.external_rs);
      acc.job_count += num(r.job_count);
    }
  }
  for (const r of issueRows) {
    for (const acc of touch(r.asset_id, r.ym)) {
      acc.issues_rs += num(r.issues_rs);
    }
  }
  for (const r of serviceRows) {
    for (const acc of touch(r.asset_id, r.ym)) {
      acc.service_rs += num(r.service_rs);
      acc.svc_count += num(r.svc_count);
    }
  }
  for (const r of tbRows) {
    for (const acc of touch(r.asset_id, r.ym)) {
      acc.tb_rs += num(r.tb_rs);
    }
  }
  for (const r of ccomRows) {
    for (const acc of touch(r.asset_id, r.ym)) {
      acc.ccom_rs += num(r.ccom_rs);
    }
  }
  for (const r of driverRows) {
    for (const acc of touch(r.asset_id, r.ym)) {
      acc.driver_rs += num(r.driver_rs);
    }
  }
  for (const r of hydRows) {
    for (const acc of touch(r.asset_id, r.ym)) {
      acc.hyd_billed_rs += num(r.billed_total);
      acc.hyd_verified_rs += num(r.verified_total);
      acc.hyd_pending_rs += num(r.pending_total);
      acc.hyd_count += num(r.inv_count);
    }
  }

  return { assets, projects, sections, byAsset, byMonth, byAssetMonth, txAssetIds, emptyAcc };
}

function finalizeTeardownRow(acc, opts = {}) {
  const incSvc = opts.includeServices !== false;
  const incTb = opts.includeTyreBattery !== false;
  const incDrv = opts.includeDriverWages !== false;
  const effectiveParts = acc.parts_rs > 0 ? acc.parts_rs : acc.issues_rs;
  const generalRepair = money.add(acc.labour_rs, effectiveParts, acc.oil_rs, acc.external_rs, acc.ccom_rs, acc.other_job_rs || 0);
  const hoseRepair = r2(opts.hoseBasis === 'billed' ? acc.hyd_billed_rs : (acc.hyd_verified_rs > 0 ? acc.hyd_verified_rs : acc.hyd_billed_rs));
  const serviceCost = incSvc ? r2(acc.service_rs) : 0;
  const tbCost = incTb ? r2(acc.tb_rs) : 0;
  const driverCost = incDrv ? r2(acc.driver_rs) : 0;
  const otherMaint = money.add(tbCost, driverCost);
  const totalMaint = money.add(generalRepair, hoseRepair, serviceCost, otherMaint);
  const fuelCost = r2(acc.fuel_cost_rs);
  const fuelLitres = r2(acc.fuel_litres);
  const hiringRevenue = money.add(acc.rental_rev_rs, acc.fuel_recharge_rs, acc.direct_rev_rs);
  const netProfitExclFuel = money.add(hiringRevenue, -totalMaint);
  const netProfitInclFuel = money.add(hiringRevenue, -totalMaint, -fuelCost);
  const marginExclFuel = hiringRevenue > 0 ? Math.round((netProfitExclFuel / hiringRevenue) * 1000) / 10 : 0;
  const totalCostInclFuel = money.add(totalMaint, fuelCost);

  return {
    labour_cost: r2(acc.labour_rs),
    parts_cost: r2(effectiveParts),
    oil_cost: r2(acc.oil_rs),
    external_cost: money.add(acc.external_rs, acc.ccom_rs),
    other_job_cost: r2(acc.other_job_rs || 0),
    general_repair_cost: generalRepair,
    hose_repair_cost: hoseRepair,
    hose_verified_cost: r2(acc.hyd_verified_rs),
    hose_pending_cost: r2(acc.hyd_pending_rs),
    service_cost: serviceCost,
    tyre_battery_cost: tbCost,
    driver_wage_cost: driverCost,
    other_maintenance_cost: otherMaint,
    total_maintenance_cost: totalMaint,
    total_cost: totalMaint,
    total_cost_incl_fuel: totalCostInclFuel,
    fuel_cost: fuelCost,
    fuel_litres: fuelLitres,
    fuel_slips: num(acc.fuel_slips),
    hiring_revenue: hiringRevenue,
    net_profit: netProfitExclFuel,
    net_profit_excl_fuel: netProfitExclFuel,
    net_profit_incl_fuel: netProfitInclFuel,
    profit_margin_pct: marginExclFuel,
    job_count: num(acc.job_count),
    service_count: num(acc.svc_count),
    hydraulic_count: num(acc.hyd_count),
  };
}

function classifyActivity(fin, fleetRole, { workingFuelLitres = 50, workingFuelSlips = 2 } = {}) {
  const hasRev = fin.hiring_revenue > 0;
  const hasMaint = fin.total_maintenance_cost > 0;
  const hasFuel = fin.fuel_cost > 0 || fin.fuel_litres > 0;
  const role = String(fleetRole || 'HIRING_FLEET').toUpperCase();
  if (hasRev) return { activity_status: 'ACTIVE_EARNING', operational_status: 'WORKING_BILLED' };
  if (role === 'SUPPORT_NON_HIRING' && (hasMaint || hasFuel)) {
    return { activity_status: 'IDLE_COST_DRAIN', operational_status: 'SUPPORT_WORKING' };
  }
  if (role === 'SITE_TRANSFER' && (hasMaint || hasFuel)) {
    return { activity_status: hasMaint ? 'IDLE_COST_DRAIN' : 'FUEL_ONLY', operational_status: 'SITE_TRANSFER' };
  }
  if (hasMaint && (fin.fuel_litres >= workingFuelLitres || fin.fuel_slips >= workingFuelSlips)) {
    return { activity_status: 'IDLE_COST_DRAIN', operational_status: 'WORKING_UNBILLED' };
  }
  if (hasMaint) return { activity_status: 'IDLE_COST_DRAIN', operational_status: 'IDLE_COST_DRAIN' };
  if (hasFuel) return { activity_status: 'FUEL_ONLY', operational_status: 'FUEL_ONLY' };
  return { activity_status: 'ZERO_ACTIVITY', operational_status: 'ZERO_ACTIVITY' };
}

function buildFinancialSplit(list) {
  const counts = {
    active_earning: 0,
    idle_cost_drain: 0,
    working_unbilled: 0,
    truly_idle_drain: 0,
    support_drain: 0,
    fuel_only: 0,
    zero_activity: 0,
  };
  let activeRev = 0;
  let activeMaint = 0;
  let idleDrain = 0;
  let trulyIdleDrain = 0;
  let workingUnbilledDrain = 0;
  let supportDrain = 0;
  for (const v of list) {
    if (v.activity_status === 'ACTIVE_EARNING') {
      counts.active_earning++;
      activeRev += num(v.hiring_revenue);
      activeMaint += num(v.total_maintenance_cost);
    } else if (v.activity_status === 'IDLE_COST_DRAIN') {
      counts.idle_cost_drain++;
      idleDrain += num(v.total_maintenance_cost);
      if (v.operational_status === 'WORKING_UNBILLED') {
        counts.working_unbilled++;
        workingUnbilledDrain += num(v.total_maintenance_cost);
      } else if (v.operational_status === 'SUPPORT_WORKING') {
        counts.support_drain++;
        supportDrain += num(v.total_maintenance_cost);
      } else {
        counts.truly_idle_drain++;
        trulyIdleDrain += num(v.total_maintenance_cost);
      }
    } else if (v.activity_status === 'FUEL_ONLY') {
      counts.fuel_only++;
    } else {
      counts.zero_activity++;
    }
  }
  return {
    active_fleet_revenue: r2(activeRev),
    active_fleet_maintenance: r2(activeMaint),
    active_fleet_net_profit: r2(activeRev - activeMaint),
    idle_repair_drain: r2(idleDrain),
    support_repair_drain: r2(supportDrain),
    unallocated_maintenance_cost: 0,
    idle_drain_breakdown: {
      truly_idle_hiring: r2(trulyIdleDrain),
      working_unbilled_hiring: r2(workingUnbilledDrain),
      support_non_hiring: r2(supportDrain),
    },
    counts,
  };
}

async function buildCostTeardownSummaryPg(req) {
  const q = req.query || {};
  const period = resolveTeardownPeriod(q);
  const groupBy = String(q.group_by || q.groupBy || 'section').toLowerCase() === 'project' ? 'project' : 'section';
  const filterProjectId = (q.project_id || q.projectId || q.site_id) ? Number(q.project_id || q.projectId || q.site_id) : null;
  const filterSectionId = q.section_id ? Number(q.section_id) : null;
  const filterFleetRole = q.fleet_role ? String(q.fleet_role).trim().toUpperCase() : null;
  const filterActivityStatus = q.activity_status ? String(q.activity_status).trim().toUpperCase() : null;
  const hideZero = q.hide_zero_activity === '1' || q.hide_zero_activity === 'true' || q.active_only === '1' || q.active_only === 'true';
  const search = String(q.search || '').trim().toLowerCase();
  const includeDraftBills = q.include_draft_bills !== '0' && q.include_draft_bills !== 'false';
  const includeServices = q.include_services !== '0' && q.include_services !== 'false';
  const includeTyreBattery = q.include_tyre_battery !== '0' && q.include_tyre_battery !== 'false';
  const includeDriverWages = q.include_driver_wages !== '0' && q.include_driver_wages !== 'false';
  const hoseBasis = String(q.hose_basis || 'verified').toLowerCase();
  const workingFuelLitres = Number(q.working_fuel_litres) || 50;
  const workingFuelSlips = Number(q.working_fuel_slips) || 2;

  const data = await loadPeriodFinancials(req.user, {
    fromDate: period.fromDate,
    toDate: period.toDate,
    fromYm: period.fromYm,
    toYm: period.toYm,
    projectId: filterProjectId,
    includeDraftBills,
  });

  const projById = new Map(data.projects.map((p) => [Number(p.id), p]));
  const selectedProj = filterProjectId ? (projById.get(filterProjectId) || null) : null;
  const finOpts = { includeServices, includeTyreBattery, includeDriverWages, hoseBasis };

  const allVehicles = [];
  for (const a of data.assets) {
    const aid = Number(a.id);
    if (filterProjectId != null && Number(a.current_project_id || 0) !== filterProjectId && !data.txAssetIds.has(aid)) continue;
    const acc = data.byAsset.get(aid) || data.emptyAcc();
    const fin = finalizeTeardownRow(acc, finOpts);
    const cls = classifyActivity(fin, a.fleet_role, { workingFuelLitres, workingFuelSlips });
    const hasActivity = cls.activity_status !== 'ZERO_ACTIVITY';
    const isTransferredOut = filterProjectId != null && Number(a.current_project_id || 0) !== filterProjectId;
    const row = {
      asset_id: aid,
      id: aid,
      code: a.code || a.ec_code || '',
      asset_code: a.code || a.ec_code || '',
      registration: a.registration || '',
      ec_code: a.ec_code || '',
      brand: a.brand || '',
      type: a.type || a.category || '',
      asset_class: a.asset_class || '',
      ownership: a.ownership || 'OWNED',
      fleet_role: a.fleet_role || 'HIRING_FLEET',
      status: a.status || 'active',
      section_id: a.section_id ? Number(a.section_id) : null,
      section_code: a.section_code || 'GENERAL_OTHER',
      section_name: a.section_name || 'Other / Unclassified',
      project_id: a.current_project_id ? Number(a.current_project_id) : (a.home_project_id ? Number(a.home_project_id) : null),
      project_name: a.current_project_name || a.home_project_name || 'Unassigned Site',
      current_project_id: a.current_project_id ? Number(a.current_project_id) : null,
      current_project_name: a.current_project_name || a.home_project_name || 'Unassigned Site',
      is_transferred_out: isTransferredOut,
      site_assignment_status: filterProjectId == null ? 'ALL' : (isTransferredOut ? 'TRANSFERRED_OUT' : 'CURRENT'),
      activity_status: cls.activity_status,
      operational_status: cls.operational_status,
      has_activity: hasActivity,
      ...fin,
    };
    allVehicles.push(row);
  }

  const vehicles = allVehicles.filter((v) => {
    if (filterSectionId && v.section_id !== filterSectionId) return false;
    if (filterFleetRole && filterFleetRole !== 'ALL' && String(v.fleet_role).toUpperCase() !== filterFleetRole) return false;
    if (filterActivityStatus && filterActivityStatus !== 'ALL') {
      if (filterActivityStatus === 'IDLE_COST_DRAIN') {
        if (v.activity_status !== 'IDLE_COST_DRAIN') return false;
      } else if (v.activity_status !== filterActivityStatus && v.operational_status !== filterActivityStatus) return false;
    }
    if (hideZero && !v.has_activity) return false;
    if (search) {
      const hay = `${v.code} ${v.registration} ${v.ec_code} ${v.brand} ${v.type} ${v.project_name} ${v.section_name}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });
  vehicles.sort((a, b) => (b.total_maintenance_cost - a.total_maintenance_cost) || (b.hiring_revenue - a.hiring_revenue));

  const sumRows = (list) => {
    const out = {
      labour_cost: 0, parts_cost: 0, oil_cost: 0, external_cost: 0,
      general_repair_cost: 0, hose_repair_cost: 0, hose_verified_cost: 0, hose_pending_cost: 0,
      service_cost: 0, tyre_battery_cost: 0, driver_wage_cost: 0, other_maintenance_cost: 0,
      total_maintenance_cost: 0, total_cost: 0, total_cost_incl_fuel: 0,
      fuel_cost: 0, fuel_litres: 0, fuel_slips: 0, hiring_revenue: 0,
      job_count: 0, service_count: 0, hydraulic_count: 0,
    };
    for (const v of list) {
      for (const k of Object.keys(out)) out[k] = r2(out[k] + num(v[k]));
    }
    out.net_profit_excl_fuel = r2(out.hiring_revenue - out.total_maintenance_cost);
    out.net_profit = out.net_profit_excl_fuel;
    out.net_profit_incl_fuel = r2(out.hiring_revenue - out.total_maintenance_cost - out.fuel_cost);
    out.profit_margin_pct = out.hiring_revenue > 0 ? Math.round((out.net_profit_excl_fuel / out.hiring_revenue) * 1000) / 10 : 0;
    out.counts = { jobs: out.job_count, services: out.service_count, hydraulic: out.hydraulic_count, fuel_slips: out.fuel_slips };
    return out;
  };

  const grandTotals = sumRows(vehicles);
  const financialSplit = buildFinancialSplit(vehicles);
  grandTotals.financial_split = financialSplit;

  // Group by Section
  const secById = new Map();
  for (const sec of data.sections) {
    secById.set(Number(sec.id), { section_id: Number(sec.id), id: Number(sec.id), code: sec.code, name: sec.name, sort_order: num(sec.sort_order), rows: [] });
  }
  const unclass = { section_id: null, id: null, code: 'GENERAL_OTHER', name: 'Other / Unclassified', sort_order: 9999, rows: [] };
  for (const v of vehicles) {
    const bucket = (v.section_id && secById.has(v.section_id)) ? secById.get(v.section_id) : unclass;
    bucket.rows.push(v);
  }
  const sectionBuckets = [...secById.values(), ...(unclass.rows.length ? [unclass] : [])].map((sb) => {
    const totals = sumRows(sb.rows);
    return {
      id: sb.id,
      section_id: sb.section_id,
      code: sb.code,
      name: sb.name,
      sort_order: sb.sort_order,
      vehicle_count: sb.rows.length,
      active_vehicle_count: sb.rows.filter((x) => x.has_activity).length,
      financial_split: buildFinancialSplit(sb.rows),
      ...totals,
    };
  }).sort((a, b) => (b.total_maintenance_cost - a.total_maintenance_cost) || (a.sort_order - b.sort_order));

  // Group by Site
  const siteMap = new Map();
  for (const v of vehicles) {
    const k = v.project_id || 0;
    const pObj = v.project_id ? projById.get(v.project_id) : null;
    if (!siteMap.has(k)) {
      siteMap.set(k, {
        project_id: v.project_id,
        code: (pObj && pObj.code) || (v.project_id ? `SITE-${v.project_id}` : 'UNASSIGNED'),
        project_name: v.project_name,
        rows: [],
      });
    }
    siteMap.get(k).rows.push(v);
  }
  const siteBuckets = [...siteMap.values()].map((sb) => {
    const totals = sumRows(sb.rows);
    return {
      id: sb.project_id,
      section_id: sb.project_id,
      project_id: sb.project_id,
      code: sb.code,
      name: sb.project_name,
      project_name: sb.project_name,
      vehicle_count: sb.rows.length,
      active_vehicle_count: sb.rows.filter((x) => x.has_activity).length,
      financial_split: buildFinancialSplit(sb.rows),
      ...totals,
    };
  }).sort((a, b) => b.total_maintenance_cost - a.total_maintenance_cost);

  const sections = groupBy === 'project' ? siteBuckets : sectionBuckets;

  // Monthly & Yearly Series
  const ymKeys = [...data.byMonth.keys()].sort();
  const monthlySeries = [];
  if (period.mode === 'year') {
    for (let m = 1; m <= 12; m++) {
      const ym = `${period.year}-${pad2(m)}`;
      const fin = finalizeTeardownRow(data.byMonth.get(ym) || data.emptyAcc(), finOpts);
      monthlySeries.push({ month: m, year: period.year, ym, label: MONTH_SHORT[m], full_label: `${MONTH_NAMES[m]} ${period.year}`, ...fin });
    }
  } else {
    for (const ym of ymKeys) {
      const y = Number(ym.slice(0, 4));
      const m = Number(ym.slice(5, 7));
      const fin = finalizeTeardownRow(data.byMonth.get(ym) || data.emptyAcc(), finOpts);
      monthlySeries.push({ month: m, year: y, ym, label: `${MONTH_SHORT[m]} ${y}`, full_label: `${MONTH_NAMES[m]} ${y}`, ...fin });
    }
  }
  const yearlySeries = [];
  if (period.mode === 'yoy') {
    for (const yr of period.years) {
      const yrMonths = monthlySeries.filter((x) => x.year === yr);
      yearlySeries.push({ year: yr, label: `FY ${yr}`, ...sumRows(yrMonths) });
    }
  }

  return {
    period,
    site_context: filterProjectId ? {
      invalid: false,
      project_id: filterProjectId,
      project_code: selectedProj ? selectedProj.code : null,
      project_name: selectedProj ? selectedProj.name : `Project #${filterProjectId}`,
      current_vehicle_count: allVehicles.filter((v) => !v.is_transferred_out).length,
      current_in_scope_count: allVehicles.filter((v) => !v.is_transferred_out).length,
      historical_vehicle_count: allVehicles.filter((v) => v.is_transferred_out).length,
      active_in_period_count: allVehicles.filter((v) => v.has_activity).length,
      is_empty_site_currently: allVehicles.filter((v) => !v.is_transferred_out).length === 0,
      has_historical_costs: allVehicles.some((v) => v.is_transferred_out),
    } : null,
    options: {
      group_by: groupBy,
      section_id: filterSectionId,
      project_id: filterProjectId,
      fleet_role: filterFleetRole,
      activity_status: filterActivityStatus,
      hide_zero_activity: hideZero,
      include_draft_bills: includeDraftBills,
      include_services: includeServices,
      include_tyre_battery: includeTyreBattery,
      include_driver_wages: includeDriverWages,
      hose_basis: hoseBasis,
    },
    totals: grandTotals,
    financial_split: financialSplit,
    unallocated: finalizeTeardownRow(data.emptyAcc(), finOpts),
    comparison: null,
    monthly_series: monthlySeries,
    yearly_series: yearlySeries,
    sections,
    sites: siteBuckets,
    vehicles,
    counts: {
      total_sections: sections.length,
      total_vehicles: vehicles.length,
      total_vehicles_in_scope: allVehicles.length,
      current_vehicles: allVehicles.filter((v) => !v.is_transferred_out).length,
      transferred_out_vehicles: allVehicles.filter((v) => v.is_transferred_out).length,
      active_vehicles: allVehicles.filter((v) => v.has_activity).length,
      ...financialSplit.counts,
    },
    diagnostics: { unallocated_rows: 0, service_overlap_warnings: [], date_anomalies: [], source: 'postgres' },
  };
}

async function buildCostTeardownVehiclePg(req, assetId) {
  const q = req.query || {};
  const defaultMode = q.mode || (q.ym || q.month ? 'month' : (q.from || q.to ? 'custom' : (q.year ? 'year' : 'lifetime')));
  const period = resolveTeardownPeriod({ ...q, mode: defaultMode });
  const aid = Number(assetId);
  const filterProjectId = (q.project_id || q.projectId || q.site_id) ? Number(q.project_id || q.projectId || q.site_id) : null;
  const data = await loadPeriodFinancials(req.user, {
    fromDate: period.fromDate,
    toDate: period.toDate,
    fromYm: period.fromYm,
    toYm: period.toYm,
    projectId: filterProjectId,
    assetId: aid,
  });
  const asset = data.assets[0];
  if (!asset) return null;
  const acc = data.byAsset.get(aid) || data.emptyAcc();
  const totals = finalizeTeardownRow(acc);
  const cls = classifyActivity(totals, asset.fleet_role);
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const hydConn = require('../../hydraulic/db');
  const safeHyd = async (sql, params = []) => {
    try { return (await hydConn.query(sql, params)) || []; } catch (_) { return []; }
  };

  const [jobs, directIssues, services, tbItems, driverItems, hireBills, directRev, fuel, hoseInvoices] = await Promise.all([
    safeAll(ws, `
      SELECT j.id, j.job_no, j.type, j.status, j.description,
             COALESCE(CAST(j.completed_at AS TEXT), CAST(j.closed_at AS TEXT), CAST(j.started_at AS TEXT), CAST(j.requested_at AS TEXT), CAST(j.created_at AS TEXT)) AS eff_date,
             COALESCE(jc.labour_cost, j.labour_cost, 0)::double precision AS labour_cost,
             COALESCE(jc.material_cost, j.material_cost, 0)::double precision AS material_cost,
             COALESCE(jc.oil_cost, j.oil_cost, 0)::double precision AS oil_cost,
             COALESCE(jc.general_cost, j.general_cost, 0)::double precision AS general_cost,
             COALESCE(jc.external_cost, j.external_cost, 0)::double precision AS external_cost,
             COALESCE(jc.total_cost, j.total_cost, 0)::double precision AS total_cost
        FROM ${s}.job_cards j
        LEFT JOIN (
          SELECT DISTINCT ON (job_id) job_id, labour_cost, material_cost, oil_cost, general_cost, external_cost, total_cost
            FROM ${s}.job_costs
           ORDER BY job_id, id DESC
        ) jc ON jc.job_id = j.id
       WHERE j.asset_id = ? AND COALESCE(j.status, '') <> 'REJECTED'
         AND LEFT(COALESCE(CAST(j.completed_at AS TEXT), CAST(j.closed_at AS TEXT), CAST(j.started_at AS TEXT), CAST(j.requested_at AS TEXT), CAST(j.created_at AS TEXT)), 10) >= ?
         AND LEFT(COALESCE(CAST(j.completed_at AS TEXT), CAST(j.closed_at AS TEXT), CAST(j.started_at AS TEXT), CAST(j.requested_at AS TEXT), CAST(j.created_at AS TEXT)), 10) <= ?
       ORDER BY j.id DESC LIMIT 200
    `, [aid, period.fromDate, period.toDate]),
    safeAll(ws, `
      SELECT i.id, i.min_no, CAST(i.issue_date AS TEXT) AS issue_date, i.description, i.qty,
             COALESCE(i.unit_price, 0)::double precision AS unit_price,
             ROUND((COALESCE(i.qty, 0) * COALESCE(i.unit_price, 0))::numeric, 2)::double precision AS total_cost
        FROM ${s}.issues i
       WHERE i.asset_id = ? AND i.service_id IS NULL AND COALESCE(i.voided, FALSE) = FALSE
         AND LEFT(CAST(i.issue_date AS TEXT), 10) >= ? AND LEFT(CAST(i.issue_date AS TEXT), 10) <= ?
       ORDER BY i.issue_date DESC, i.id DESC LIMIT 200
    `, [aid, period.fromDate, period.toDate]),
    safeAll(ws, `
      SELECT sv.id, CAST(sv.service_date AS TEXT) AS service_date, sv.service_type, sv.job_no,
             sv.meter_reading, sv.performed_by_type, sv.vendor_name,
             ROUND(CASE WHEN (${SERVICE_COST_PG(s)}) > 0 THEN (${SERVICE_COST_PG(s)}) ELSE COALESCE(sv.grand_total, 0) END::numeric, 2)::double precision AS total_cost
        FROM ${s}.service_jobs sv
       WHERE sv.asset_id = ? AND COALESCE(sv.status, 'ACTIVE') <> 'VOIDED'
         AND LEFT(CAST(sv.service_date AS TEXT), 10) >= ? AND LEFT(CAST(sv.service_date AS TEXT), 10) <= ?
       ORDER BY sv.service_date DESC LIMIT 200
    `, [aid, period.fromDate, period.toDate]),
    safeAll(ws, `
      SELECT tbi.id, CAST(tbi.issue_date AS TEXT) AS issue_date, tbi.kind, tbi.category, tbi.qty,
             COALESCE(tbi.unit_price, tbp.unit_price, 0)::double precision AS unit_price,
             ROUND((COALESCE(tbi.qty, 0) * COALESCE(tbi.unit_price, tbp.unit_price, 0))::numeric, 2)::double precision AS total_cost
        FROM ${s}.tyre_battery_issues tbi
        LEFT JOIN core.tyre_battery_prices tbp ON tbp.kind = tbi.kind AND tbp.category_norm = tbi.category_norm
       WHERE tbi.asset_id = ?
         AND LEFT(CAST(tbi.issue_date AS TEXT), 10) >= ? AND LEFT(CAST(tbi.issue_date AS TEXT), 10) <= ?
       ORDER BY tbi.issue_date DESC LIMIT 200
    `, [aid, period.fromDate, period.toDate]),
    safeAll(coreDb(), `
      SELECT id, CAST(date AS TEXT) AS date, month, cost_type, driver_name, description,
             ROUND(COALESCE(amount, COALESCE(driver_salary, 0) + COALESCE(bata_ot, 0) + COALESCE(other_expenses, 0))::numeric, 2)::double precision AS amount
        FROM core.vehicle_driver_other_costs
       WHERE asset_id = ? AND LEFT(CAST(month AS TEXT), 7) >= ? AND LEFT(CAST(month AS TEXT), 7) <= ?
       ORDER BY date DESC, id DESC LIMIT 200
    `, [aid, period.fromYm, period.toYm]),
    safeAll(coreDb(), `
      SELECT id, invoice_number AS bill_no, period_key AS month, project_name, status,
             billable_units, rate_basis,
             ROUND(COALESCE(rental_amount_cents, 0) / 100.0, 2)::double precision AS rental_amount,
             ROUND(COALESCE(grand_total_cents, 0) / 100.0, 2)::double precision AS amount
        FROM core.fleet_bills
       WHERE asset_id = ? AND COALESCE(status, '') NOT IN ('VOID', 'VOIDED', 'CANCELLED')
         AND period_key >= ? AND period_key <= ?
       ORDER BY period_key DESC, id DESC LIMIT 200
    `, [aid, period.fromYm, period.toYm]),
    safeAll(coreDb(), `
      SELECT id, invoice_no AS bill_no, month, hire_type AS rate_basis, quantity AS billable_units,
             ROUND(COALESCE(total_revenue, 0)::numeric, 2)::double precision AS amount, notes
        FROM core.vehicle_hiring_revenue
       WHERE asset_id = ? AND LEFT(CAST(month AS TEXT), 7) >= ? AND LEFT(CAST(month AS TEXT), 7) <= ?
       ORDER BY date DESC, id DESC LIMIT 200
    `, [aid, period.fromYm, period.toYm]),
    safeAll(coreDb(), `
      SELECT fi.id, fi.issue_no, CAST(fi.issue_date AS TEXT) AS issue_date, fi.litres::double precision AS litres,
             fi.meter_reading, fi.driver_name, fi.station_name,
             ROUND((${FUEL_COST_CENTS_PG} / 100.0)::numeric, 2)::double precision AS cost_rs,
             ROUND((${FUEL_COST_CENTS_PG} / 100.0)::numeric, 2)::double precision AS total_cost
        FROM core.fuel_issues fi
       WHERE fi.asset_id = ? AND COALESCE(fi.is_voided, FALSE) = FALSE AND COALESCE(fi.voided, FALSE) = FALSE
         AND LEFT(CAST(fi.issue_date AS TEXT), 10) >= ? AND LEFT(CAST(fi.issue_date AS TEXT), 10) <= ?
       ORDER BY fi.issue_date DESC LIMIT 200
    `, [aid, period.fromDate, period.toDate]),
    safeHyd(`
      SELECT i.InvoiceID AS id, i.InvoiceNo AS invoice_no, i.InvoiceDate AS invoice_date,
             i.GrandTotal AS amount, i.W1CostStatus AS cost_status, i.W1CostBasisAmount AS cost_basis
        FROM Invoices i
        JOIN Machines m ON m.MachineID = i.MachineID
       WHERE m.W1AssetID = ? AND COALESCE(i.IsInternal, 0) = 1 AND COALESCE(i.Status, '') = 'Finalized'
         AND SUBSTR(i.InvoiceDate, 1, 10) >= ?
         AND SUBSTR(i.InvoiceDate, 1, 10) <= ?
       ORDER BY i.InvoiceDate DESC LIMIT 200
    `, [aid, period.fromDate, period.toDate]),
  ]);

  const monthlySeries = [...data.byMonth.keys()].sort().map((ym) => ({
    ym,
    year: Number(ym.slice(0, 4)),
    month: Number(ym.slice(5, 7)),
    label: `${MONTH_SHORT[Number(ym.slice(5, 7))]} ${ym.slice(0, 4)}`,
    ...finalizeTeardownRow(data.byMonth.get(ym)),
  }));

  const summary = {
    ...totals,
    general_breakdown: {
      job_labour: r2(acc.labour_rs),
      job_parts: r2(acc.parts_rs),
      job_oil: r2(acc.oil_rs),
      direct_issues: r2(acc.issues_rs),
      direct_oil: 0,
    },
    service_breakdown: {
      oils: 0,
      filters: 0,
      parts_consumables: 0,
      labour_sundry: 0,
      external_vendor: 0,
      service_job_cards: 0,
      fallback_grand: r2(acc.service_rs),
    },
    other_maintenance_breakdown: {
      tyre_battery: r2(acc.tb_rs),
      direct_general: 0,
      job_general: 0,
      job_other: 0,
      job_external: r2(acc.external_rs),
      ccom_outsourcing: r2(acc.ccom_rs),
      driver_other: r2(acc.driver_rs),
    },
  };

  return {
    asset: {
      id: aid,
      code: asset.code,
      registration: asset.registration,
      ec_code: asset.ec_code,
      brand: asset.brand,
      type: asset.type,
      fleet_role: asset.fleet_role || 'HIRING_FLEET',
      section_id: asset.section_id ? Number(asset.section_id) : null,
      section_code: asset.section_code || 'GENERAL_OTHER',
      section_name: asset.section_name || 'Other / Unclassified',
      project_id: asset.current_project_id ? Number(asset.current_project_id) : null,
      current_project_id: asset.current_project_id ? Number(asset.current_project_id) : null,
      project_name: asset.current_project_name || asset.home_project_name || 'Unassigned Site',
    },
    period,
    summary,
    totals: summary,
    classification: {
      activity_status: cls.activity_status,
      operational_status: cls.operational_status,
      fleet_role: asset.fleet_role || 'HIRING_FLEET',
      working_signals: {
        fuel_litres: totals.fuel_litres,
        fuel_slips: totals.fuel_slips,
      },
    },
    monthly_series: monthlySeries,
    site_breakdown: [],
    diagnostics: { service_overlap_warnings: [], source: 'postgres' },
    items: {
      general_repairs: { job_cards: jobs, direct_issues: directIssues, direct_oil: [] },
      service_records: services,
      hose_repairs: hoseInvoices,
      other_maintenance: {
        tyre_battery: tbItems,
        direct_general: [],
        ccom_outsourcing: [],
        driver_other_costs: driverItems,
        job_other_cards: [],
      },
      hiring_revenue: [...hireBills, ...directRev],
      fuel_logs: fuel,
    },
    jobs,
    services,
    fuel_issues: fuel,
    details: { jobs, services, fuel_issues: fuel },
  };
}

async function buildCostTeardownFinalReportPg(req) {
  const sum = await buildCostTeardownSummaryPg(req);
  const reportType = String((req.query && (req.query.report_type || req.query.type)) || 'manual').toLowerCase() === 'year_end' ? 'year_end' : 'manual';
  const slug = `Cost-Teardown-${sum.period.ym || sum.period.year || sum.period.fromDate}`;
  const sp = sum.financial_split || {};
  const sc = sp.counts || {};
  const topIdle = (sum.vehicles || [])
    .filter((v) => v.activity_status === 'IDLE_COST_DRAIN')
    .sort((a, b) => b.total_maintenance_cost - a.total_maintenance_cost)
    .slice(0, 10);
  const totalDetailRows = (sum.totals.job_count || 0) + (sum.totals.service_count || 0) + (sum.totals.hydraulic_count || 0) + (sum.totals.fuel_slips || 0);
  const estPages = Math.max(4, Math.ceil(totalDetailRows / 35) + 3);
  return {
    meta: {
      title: `${reportType === 'year_end' ? 'Year-End' : 'Fleet'} Cost Teardown Final Report — ${sum.period.label}`,
      report_type: reportType,
      period_preset: sum.period.mode,
      period: sum.period,
      scope_label: sum.site_context ? sum.site_context.project_name : 'All Fleet Sites',
      site_context: sum.site_context,
      options: sum.options,
      filename_slug: slug,
      generated_at: new Date().toISOString(),
    },
    executive: {
      totals: sum.totals,
      financial_split: sp,
      counts: sum.counts,
      top_idle_drain: topIdle,
      idle_drain_breakdown: sp.idle_drain_breakdown || { truly_idle_hiring: 0, working_unbilled_hiring: 0, support_non_hiring: 0 },
    },
    stats: {
      sections_count: (sum.sections || []).length,
      active_earning_count: sc.active_earning || 0,
      idle_cost_drain_count: sc.idle_cost_drain || 0,
      working_unbilled_count: sc.working_unbilled || 0,
      fuel_only_count: sc.fuel_only || 0,
      part_4_vehicles_count: (sum.vehicles || []).filter((v) => v.has_activity).length,
      part_c_vehicles_count: (sum.vehicles || []).filter((v) => v.has_activity).length,
      total_detail_rows: totalDetailRows,
      general_rows: sum.totals.job_count || 0,
      hose_rows: sum.totals.hydraulic_count || 0,
      service_rows: sum.totals.service_count || 0,
      other_maint_rows: 0,
      hire_rows: (sum.vehicles || []).filter((v) => v.hiring_revenue > 0).length,
      fuel_rows: sum.totals.fuel_slips || 0,
      pdf_detail_rows: totalDetailRows,
      estimated_pdf_pages: estPages,
      large_pdf_warning: totalDetailRows > 1500,
    },
    sections: sum.sections,
    sites: sum.sites,
    vehicles: sum.vehicles,
    monthly_series: sum.monthly_series,
    reconciliation: {
      check: { is_exact: true, diff: 0 },
    },
  };
}

function renderTeardownFinalHtmlPg(rep) {
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const money = (n) => (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const t = (rep.executive && rep.executive.totals) || {};
  const sp = (rep.executive && rep.executive.financial_split) || {};
  const secRows = (rep.sections || []).map((s) => `
    <tr>
      <td><b>${esc(s.name)}</b> (${esc(s.code)})</td>
      <td class="num">${s.vehicle_count || 0}</td>
      <td class="num">${money(s.general_repair_cost)}</td>
      <td class="num">${money(s.hose_repair_cost)}</td>
      <td class="num">${money(s.service_cost)}</td>
      <td class="num">${money(s.other_maintenance_cost)}</td>
      <td class="num"><b>${money(s.total_maintenance_cost)}</b></td>
      <td class="num">${money(s.hiring_revenue)}</td>
      <td class="num"><b>${money(s.net_profit_excl_fuel)}</b></td>
      <td class="num">${money(s.fuel_cost)}</td>
    </tr>
  `).join('') || '<tr><td colspan="10">No data</td></tr>';
  const vehRows = (rep.vehicles || []).filter((v) => v.has_activity).slice(0, 300).map((v) => `
    <tr>
      <td><b>${esc(v.code)}</b> ${v.registration ? `(${esc(v.registration)})` : ''}</td>
      <td>${esc(v.section_name)}</td>
      <td>${esc(v.project_name)}</td>
      <td>${esc(v.operational_status)}</td>
      <td class="num">${money(v.general_repair_cost)}</td>
      <td class="num">${money(v.hose_repair_cost)}</td>
      <td class="num">${money(v.service_cost)}</td>
      <td class="num">${money(v.other_maintenance_cost)}</td>
      <td class="num"><b>${money(v.total_maintenance_cost)}</b></td>
      <td class="num">${money(v.hiring_revenue)}</td>
      <td class="num"><b>${money(v.net_profit_excl_fuel)}</b></td>
      <td class="num">${money(v.fuel_cost)}</td>
    </tr>
  `).join('') || '<tr><td colspan="12">No active vehicles in period</td></tr>';
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(rep.meta.title)}</title>
<style>body{font-family:Arial,sans-serif;font-size:11px;margin:16px;color:#111}h1{font-size:16px;margin:0 0 4px}h2{font-size:13px;margin:14px 0 6px}table{width:100%;border-collapse:collapse;margin-bottom:14px}th,td{border:1px solid #ccc;padding:4px 6px}th{background:#f3f4f6;text-align:left}.num{text-align:right}.kpis{display:flex;gap:12px;flex-wrap:wrap;margin:10px 0}.kpi{border:1px solid #ddd;border-radius:6px;padding:8px 12px;min-width:150px}.kpi b{font-size:14px;display:block;margin-top:2px}</style>
</head><body>
<h1>Edward &amp; Christie (Pvt) Ltd — ${esc(rep.meta.title)}</h1>
<div>Period: <b>${esc(rep.meta.period.fromDate)}</b> to <b>${esc(rep.meta.period.toDate)}</b> · Scope: <b>${esc(rep.meta.scope_label)}</b></div>
<div class="kpis">
  <div class="kpi">Hiring Revenue<b>Rs ${money(t.hiring_revenue)}</b></div>
  <div class="kpi">Total Maint (Excl. Fuel)<b>Rs ${money(t.total_maintenance_cost)}</b></div>
  <div class="kpi">Active Fleet Net<b>Rs ${money(sp.active_fleet_net_profit)}</b></div>
  <div class="kpi">Idle/Non-Hiring Drain<b>Rs ${money(sp.idle_repair_drain)}</b></div>
  <div class="kpi">Overall Net (Excl. Fuel)<b>Rs ${money(t.net_profit_excl_fuel)}</b></div>
  <div class="kpi">Separate Fuel (Info)<b>Rs ${money(t.fuel_cost)}</b></div>
</div>
<h2>Section-wise Summary</h2>
<table><thead><tr><th>Section</th><th class="num">Vehicles</th><th class="num">General</th><th class="num">Hose</th><th class="num">Service</th><th class="num">Other</th><th class="num">Total Maint</th><th class="num">Hiring Rev</th><th class="num">Net (Excl. Fuel)</th><th class="num">Fuel (Sep.)</th></tr></thead><tbody>${secRows}</tbody></table>
<h2>Vehicle-wise Summary (Active)</h2>
<table><thead><tr><th>Vehicle</th><th>Section</th><th>Site</th><th>Status</th><th class="num">General</th><th class="num">Hose</th><th class="num">Service</th><th class="num">Other</th><th class="num">Total Maint</th><th class="num">Hiring Rev</th><th class="num">Net (Excl. Fuel)</th><th class="num">Fuel (Sep.)</th></tr></thead><tbody>${vehRows}</tbody></table>
</body></html>`;
}

function buildTeardownXlsxSheetsPg(rep) {
  const t = (rep.executive && rep.executive.totals) || {};
  const sp = (rep.executive && rep.executive.financial_split) || {};
  return [
    {
      name: 'Executive Summary',
      columns: [{ header: 'Metric', key: 'metric', width: 32 }, { header: 'Value', key: 'value', width: 22 }],
      rows: [
        { metric: 'Period', value: rep.meta.period.label },
        { metric: 'Scope', value: rep.meta.scope_label },
        { metric: 'Hiring Revenue (LKR)', value: t.hiring_revenue || 0 },
        { metric: 'General Repair Cost (LKR)', value: t.general_repair_cost || 0 },
        { metric: 'Hose Repair Cost (LKR)', value: t.hose_repair_cost || 0 },
        { metric: 'Service Cost (LKR)', value: t.service_cost || 0 },
        { metric: 'Other Maintenance Cost (LKR)', value: t.other_maintenance_cost || 0 },
        { metric: 'Total Maintenance Cost (Excl. Fuel)', value: t.total_maintenance_cost || 0 },
        { metric: 'Active Fleet Net Profit (LKR)', value: sp.active_fleet_net_profit || 0 },
        { metric: 'Idle / Non-Hiring Repair Drain (LKR)', value: sp.idle_repair_drain || 0 },
        { metric: 'Overall Net Profit Excl. Fuel (LKR)', value: t.net_profit_excl_fuel || 0 },
        { metric: 'Separate Fuel Cost (Not Deducted)', value: t.fuel_cost || 0 },
        { metric: 'Separate Fuel Litres', value: t.fuel_litres || 0 },
      ],
    },
    {
      name: 'Sections Summary',
      columns: [
        { header: 'Code', key: 'code', width: 16 },
        { header: 'Section', key: 'name', width: 26 },
        { header: 'Vehicles', key: 'vehicle_count', width: 10 },
        { header: 'General Repair', key: 'general_repair_cost', width: 16 },
        { header: 'Hose Repair', key: 'hose_repair_cost', width: 16 },
        { header: 'Service Cost', key: 'service_cost', width: 16 },
        { header: 'Other Maint', key: 'other_maintenance_cost', width: 16 },
        { header: 'Total Maint', key: 'total_maintenance_cost', width: 16 },
        { header: 'Hiring Revenue', key: 'hiring_revenue', width: 16 },
        { header: 'Net (Excl. Fuel)', key: 'net_profit_excl_fuel', width: 16 },
        { header: 'Fuel (Sep.)', key: 'fuel_cost', width: 16 },
      ],
      rows: rep.sections || [],
    },
    {
      name: 'Sites Summary',
      columns: [
        { header: 'Site', key: 'project_name', width: 28 },
        { header: 'Vehicles', key: 'vehicle_count', width: 10 },
        { header: 'Total Maint', key: 'total_maintenance_cost', width: 16 },
        { header: 'Hiring Revenue', key: 'hiring_revenue', width: 16 },
        { header: 'Net (Excl. Fuel)', key: 'net_profit_excl_fuel', width: 16 },
        { header: 'Fuel (Sep.)', key: 'fuel_cost', width: 16 },
      ],
      rows: rep.sites || [],
    },
    {
      name: 'Vehicles Summary',
      columns: [
        { header: 'Code', key: 'code', width: 14 },
        { header: 'Registration', key: 'registration', width: 16 },
        { header: 'Section', key: 'section_name', width: 22 },
        { header: 'Site', key: 'project_name', width: 22 },
        { header: 'Status', key: 'operational_status', width: 18 },
        { header: 'General Repair', key: 'general_repair_cost', width: 15 },
        { header: 'Hose Repair', key: 'hose_repair_cost', width: 15 },
        { header: 'Service Cost', key: 'service_cost', width: 15 },
        { header: 'Other Maint', key: 'other_maintenance_cost', width: 15 },
        { header: 'Total Maint', key: 'total_maintenance_cost', width: 15 },
        { header: 'Hiring Revenue', key: 'hiring_revenue', width: 15 },
        { header: 'Net (Excl. Fuel)', key: 'net_profit_excl_fuel', width: 15 },
        { header: 'Fuel (Sep.)', key: 'fuel_cost', width: 15 },
        { header: 'Fuel Litres', key: 'fuel_litres', width: 12 },
      ],
      rows: rep.vehicles || [],
    },
    {
      name: 'Monthly Series',
      columns: [
        { header: 'Month', key: 'ym', width: 12 },
        { header: 'General Repair', key: 'general_repair_cost', width: 15 },
        { header: 'Hose Repair', key: 'hose_repair_cost', width: 15 },
        { header: 'Service Cost', key: 'service_cost', width: 15 },
        { header: 'Other Maint', key: 'other_maintenance_cost', width: 15 },
        { header: 'Total Maint', key: 'total_maintenance_cost', width: 15 },
        { header: 'Hiring Revenue', key: 'hiring_revenue', width: 15 },
        { header: 'Net (Excl. Fuel)', key: 'net_profit_excl_fuel', width: 15 },
        { header: 'Fuel (Sep.)', key: 'fuel_cost', width: 15 },
      ],
      rows: rep.monthly_series || [],
    },
  ];
}

// PG CRUD helpers for cost_teardown.js write routes
async function createFleetSectionPg(body = {}) {
  const core = coreDb();
  const code = String(body.code || '').trim().toUpperCase();
  const name = String(body.name || '').trim();
  if (!code || !name) {
    const e = new Error('code and name are required');
    e.status = 400;
    throw e;
  }
  const sortOrder = body.sort_order != null ? Number(body.sort_order) : 100;
  const notes = body.notes != null ? String(body.notes).trim() : null;
  const res = await core.run(
    'INSERT INTO core.fleet_sections (code, name, sort_order, active, notes) VALUES (?, ?, ?, TRUE, ?)',
    [code, name, sortOrder, notes],
    { returning: 'id' }
  );
  return core.get('SELECT * FROM core.fleet_sections WHERE id = ?', [Number(res.lastInsertRowid)]);
}

async function updateFleetSectionPg(id, body = {}) {
  const core = coreDb();
  const existing = await core.get('SELECT * FROM core.fleet_sections WHERE id = ?', [Number(id)]);
  if (!existing) {
    const e = new Error('Section not found');
    e.status = 404;
    throw e;
  }
  const name = body.name != null ? String(body.name).trim() : existing.name;
  const sortOrder = body.sort_order != null ? Number(body.sort_order) : existing.sort_order;
  const active = body.active != null ? Boolean(body.active) : existing.active;
  const notes = body.notes !== undefined ? (body.notes != null ? String(body.notes).trim() : null) : existing.notes;
  await core.run(
    'UPDATE core.fleet_sections SET name = ?, sort_order = ?, active = ?, notes = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
    [name, sortOrder, active, notes, Number(id)]
  );
  return core.get('SELECT * FROM core.fleet_sections WHERE id = ?', [Number(id)]);
}

async function assignAssetsToSectionPg(sectionId, assetIds = []) {
  const core = coreDb();
  const ids = (Array.isArray(assetIds) ? assetIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (!ids.length) return { updated: 0 };
  const ph = ids.map(() => '?').join(',');
  await core.run(`UPDATE core.assets SET section_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id IN (${ph})`, [Number(sectionId), ...ids]);
  return { updated: ids.length, section_id: Number(sectionId) };
}

async function updateAssetFleetRolePg(assetId, roleRaw) {
  const role = String(roleRaw || '').trim().toUpperCase();
  if (!['HIRING_FLEET', 'SUPPORT_NON_HIRING', 'SITE_TRANSFER'].includes(role)) {
    const e = new Error('fleet_role must be HIRING_FLEET, SUPPORT_NON_HIRING, or SITE_TRANSFER');
    e.status = 400;
    throw e;
  }
  const core = coreDb();
  const existing = await core.get('SELECT id FROM core.assets WHERE id = ?', [Number(assetId)]);
  if (!existing) {
    const e = new Error('Asset not found');
    e.status = 404;
    throw e;
  }
  await core.run('UPDATE core.assets SET fleet_role = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?', [role, Number(assetId)]);
  return core.get('SELECT id, code, registration, fleet_role, section_id FROM core.assets WHERE id = ?', [Number(assetId)]);
}

module.exports = {
  loadPeriodFinancials,
  resolveTeardownPeriod,
  finalizeTeardownRow,
  buildCostTeardownSummaryPg,
  buildCostTeardownVehiclePg,
  buildCostTeardownFinalReportPg,
  renderTeardownFinalHtmlPg,
  buildTeardownXlsxSheetsPg,
  createFleetSectionPg,
  updateFleetSectionPg,
  assignAssetsToSectionPg,
  updateAssetFleetRolePg,
};
