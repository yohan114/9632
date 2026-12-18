'use strict';

const express = require('express');
const { get, all, run, tx } = require('../db');
const { requireAuth } = require('../lib/auth');
const { requireModule } = require('../lib/permissions');
const { asyncHandler } = require('../lib/http');
const emitter = require('../lib/emitter');
const audit = require('../lib/audit');
const breakdowns = require('../lib/billing/breakdowns');
const siteAttribution = require('../lib/site_attribution');

const router = express.Router();

function toInt(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}
function toFloat(v) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}
function clean(s) {
  return typeof s === 'string' ? s.trim() : '';
}

function hasTable(name) {
  return !!get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name);
}

function hasColumn(table, col) {
  if (!hasTable(table)) return false;
  return all(`PRAGMA table_info(${table})`).some((c) => c.name === col);
}

const FUEL_UNIT_PRICE_EXPR = `
  CASE
    WHEN COALESCE(fi.fuel_price_cents, 0) > 0 THEN ROUND(fi.fuel_price_cents / 100.0, 2)
    WHEN COALESCE(fi.price_per_litre_cents, 0) > 0 THEN ROUND(fi.price_per_litre_cents / 100.0, 2)
    ELSE COALESCE(fi.unit_price, 0)
  END
`;

const FUEL_TOTAL_COST_EXPR = `
  CASE
    WHEN COALESCE(fi.total_cost_cents, 0) > 0 THEN ROUND(fi.total_cost_cents / 100.0, 2)
    WHEN COALESCE(fi.cost_cents, 0) > 0 THEN ROUND(fi.cost_cents / 100.0, 2)
    WHEN COALESCE(fi.total_price, 0) > 0 THEN fi.total_price
    ELSE ROUND(COALESCE(fi.litres, 0) * COALESCE(NULLIF(fi.fuel_price_cents, 0), NULLIF(fi.price_per_litre_cents, 0), 0) / 100.0, 2)
  END
`;

function resolveAssetId(raw) {
  if (!raw) return null;
  const asNum = toInt(raw);
  if (asNum) {
    const foundById = get('SELECT id FROM assets WHERE id = ?', asNum);
    if (foundById) return foundById.id;
  }
  const str = clean(String(raw));
  if (!str) return null;
  const foundByCode = get(
    'SELECT id FROM assets WHERE UPPER(code) = UPPER(?) OR UPPER(registration) = UPPER(?) OR UPPER(ec_code) = UPPER(?) LIMIT 1',
    str, str, str
  );
  return foundByCode ? foundByCode.id : null;
}

// -----------------------------------------------------------------------------
// 1. FINAL VEHICLE COSTING REPORT (PER VEHICLE & MONTH)
// -----------------------------------------------------------------------------
const handleSingleVehicleReport = asyncHandler(async (req, res) => {
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (b2Pg.isPg()) {
    try {
      return res.json(await b2Pg.vehicleCostingSingleVehicle(req.user, req.query || {}));
    } catch (err) {
      if (err && err.status) return res.status(err.status).json({ error: err.message });
      throw err;
    }
  }
  const assetId = resolveAssetId(req.query.asset_id);
  let month = clean(req.query.month); // Format: 'YYYY-MM'

  if (!assetId) {
    return res.status(400).json({ error: 'asset_id is required' });
  }

  if (!month) {
    const now = new Date();
    month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  }

  const asset = get(`
    SELECT a.*, p.name project_name
      FROM assets a
      LEFT JOIN projects p ON p.id = COALESCE(a.current_project_id, a.home_project_id)
     WHERE a.id = ?
  `, assetId);

  if (!asset) {
    return res.status(404).json({ error: 'Vehicle/Asset not found' });
  }

  // A. MONTHLY HIRING REVENUE
  // 1. Direct hiring revenue entries
  const directRevenueLines = all(`
    SELECT vhr.*, p.name project_name, u.full_name created_by_name
      FROM vehicle_hiring_revenue vhr
      LEFT JOIN projects p ON p.id = vhr.project_id
      LEFT JOIN users u ON u.id = vhr.created_by
     WHERE vhr.asset_id = ? AND vhr.month = ?
     ORDER BY vhr.date DESC, vhr.id DESC
  `, assetId, month);

  // 2. Billing line items from equipment bills / fleet_bills for this month
  const fleetBillLines = all(`
    SELECT id, invoice_number AS bill_no, period_start, period_end, project_name,
           rate_basis, billable_units AS hours_or_days,
           ROUND(rate_cents / 100.0, 2) AS rate,
           ROUND(rental_amount_cents / 100.0, 2) AS base_amount,
           ROUND(grand_total_cents / 100.0, 2) AS net_amount
      FROM fleet_bills
     WHERE asset_id = ? AND period_key = ? AND status != 'VOID'
  `, assetId, month);

  const hasLegacyBills = hasTable('bill_line_items') && hasTable('bills');
  const legacyBillingLines = (fleetBillLines.length || !hasLegacyBills) ? [] : all(`
    SELECT bli.*, b.bill_no, b.period_start, b.period_end, p.name project_name
      FROM bill_line_items bli
      JOIN bills b ON b.id = bli.bill_id
      LEFT JOIN projects p ON p.id = b.project_id
     WHERE bli.asset_id = ? AND strftime('%Y-%m', b.period_start) = ?
  `, assetId, month);

  const billingLines = fleetBillLines.length ? fleetBillLines : legacyBillingLines;

  const directRevenueTotal = directRevenueLines.reduce((acc, r) => acc + (r.total_revenue || 0), 0);
  const billingRevenueTotal = billingLines.reduce((acc, r) => acc + (r.net_amount || r.base_amount || 0), 0);
  const totalHiringRevenue = Math.round((directRevenueTotal + billingRevenueTotal) * 100) / 100;

  // B. MONTHLY VEHICLE REPAIR COST (Directly from 9632 Stores, Job Cards, Service Maintenance)
  // 1. Store Material Issues to this vehicle
  const issueRecipientExpr = hasColumn('issues', 'recipient_name')
    ? "COALESCE(i.recipient_name, i.issued_by, '')"
    : "COALESCE(i.issued_by, '')";
  const storeIssues = all(`
    SELECT i.id, i.min_no, i.min_no AS slip_no, i.issue_date, i.issue_date AS date,
           i.description, i.description AS item_name, i.qty, i.qty AS quantity, i.unit,
           COALESCE(i.unit_price, 0) unit_price,
           ROUND(i.qty * COALESCE(i.unit_price, 0), 2) total_cost,
           ${issueRecipientExpr} AS recipient_name,
           ${issueRecipientExpr} AS recipient,
           i.purpose, i.issued_by
      FROM issues i
     WHERE i.asset_id = ?
       AND strftime('%Y-%m', i.issue_date) = ?
       AND COALESCE(i.voided, 0) = 0
     ORDER BY i.issue_date DESC, i.id DESC
  `, assetId, month);

  // 2. Job Card Parts billed to this vehicle
  const jobParts = all(`
    SELECT jp.id, jc.job_no, jp.description, jp.qty,
           COALESCE(jp.unit_price, 0) unit_cost,
           ROUND(jp.qty * COALESCE(jp.unit_price, 0), 2) total_cost,
           jc.status job_status
      FROM job_parts jp
      JOIN job_cards jc ON jc.id = jp.job_id
     WHERE jc.asset_id = ? AND strftime('%Y-%m', COALESCE(jc.completed_at, jc.started_at, jc.closed_at, jc.requested_at, jc.created_at)) = ?
     ORDER BY jp.id DESC
  `, assetId, month);

  // 3. Job Card Labour hours worked on this vehicle
  const jobLabour = all(`
    SELECT jl.id, jc.job_no, jl.mechanic AS mechanic_name, jl.hours,
           COALESCE(jl.rate, 0) hourly_rate,
           ROUND(COALESCE(jl.amount, jl.hours * COALESCE(jl.rate, 0)), 2) total_cost
      FROM job_labour jl
      JOIN job_cards jc ON jc.id = jl.job_id
     WHERE jc.asset_id = ? AND strftime('%Y-%m', COALESCE(jl.work_date, jc.completed_at, jc.started_at, jc.closed_at, jc.requested_at, jc.created_at)) = ?
     ORDER BY jl.id DESC
  `, assetId, month);

  // 4. Scheduled Service Maintenance (Oils & Filters)
  const serviceOils = all(`
    SELECT so.id, sj.service_date, sj.service_type, so.oil_name, so.oil_type, so.qty, so.price,
           ROUND(so.qty * COALESCE(so.price, 0), 2) total_cost
      FROM service_oils so
      JOIN service_jobs sj ON sj.id = so.service_id
     WHERE sj.asset_id = ? AND strftime('%Y-%m', sj.service_date) = ?
  `, assetId, month);

  const serviceFilters = all(`
    SELECT sf.id, sj.service_date, sj.service_type, sf.filter_no, sf.category, sf.qty, sf.price,
           ROUND(sf.qty * COALESCE(sf.price, 0), 2) total_cost
      FROM service_filters sf
      JOIN service_jobs sj ON sj.id = sf.service_id
     WHERE sj.asset_id = ? AND strftime('%Y-%m', sj.service_date) = ?
  `, assetId, month);

  const storeIssuesTotal = storeIssues.reduce((acc, i) => acc + (i.total_cost || 0), 0);
  const jobPartsTotal = jobParts.reduce((acc, p) => acc + (p.total_cost || 0), 0);
  const jobLabourTotal = jobLabour.reduce((acc, l) => acc + (l.total_cost || 0), 0);
  const serviceMaintenanceTotal = serviceOils.reduce((acc, o) => acc + (o.total_cost || 0), 0) +
                                  serviceFilters.reduce((acc, f) => acc + (f.total_cost || 0), 0);

  const totalRepairCost = Math.round((storeIssuesTotal + jobPartsTotal + jobLabourTotal + serviceMaintenanceTotal) * 100) / 100;

  // C. MONTHLY DIESEL / FUEL COST (Directly from Fuel-System-V2 fuel_issues)
  const hasBulkTanks = hasTable('bulk_tanks');
  const tankNameExpr = hasBulkTanks
    ? "COALESCE(ft.name, bt.name, fi.station_name, 'Bowser')"
    : "COALESCE(ft.name, fi.station_name, 'Bowser')";
  const bulkTanksJoin = hasBulkTanks
    ? 'LEFT JOIN bulk_tanks bt ON CAST(bt.id AS TEXT) = CAST(fi.bulk_tank_id AS TEXT)'
    : '';
  const fuelIssues = all(`
    SELECT fi.id, fi.issue_no, fi.issue_date,
           COALESCE(fi.fuel_type, fi.fuel_kind, 'AUTO_DIESEL') AS fuel_kind,
           fi.litres,
           ${FUEL_UNIT_PRICE_EXPR} AS unit_price,
           ${FUEL_TOTAL_COST_EXPR} AS total_price,
           fi.meter_reading,
           COALESCE(fi.driver_name, fi.recipient_name) AS recipient_name,
           COALESCE(fi.station_name, fi.source, 'Bowser') AS source,
           ${tankNameExpr} AS tank_name,
           ${tankNameExpr} AS bulk_tank_name,
           u.full_name issued_by_name
      FROM fuel_issues fi
      LEFT JOIN fuel_tanks ft ON CAST(ft.id AS TEXT) = CAST(COALESCE(fi.source_tank_id, fi.bulk_tank_id) AS TEXT)
      ${bulkTanksJoin}
      LEFT JOIN users u ON u.id = fi.issued_by
     WHERE fi.asset_id = ?
       AND strftime('%Y-%m', fi.issue_date) = ?
       AND COALESCE(fi.is_voided, fi.voided, 0) = 0
     ORDER BY fi.issue_date DESC, fi.id DESC
  `, assetId, month);

  const totalDieselLitres = Math.round(fuelIssues.reduce((acc, f) => acc + (f.litres || 0), 0) * 100) / 100;
  const totalDieselCost = Math.round(fuelIssues.reduce((acc, f) => acc + (f.total_price || 0), 0) * 100) / 100;

  // D. MONTHLY DRIVER & OTHER VEHICLE COSTS
  const driverCostLines = all(`
    SELECT vdoc.*, p.name project_name, u.full_name created_by_name
      FROM vehicle_driver_other_costs vdoc
      LEFT JOIN projects p ON p.id = vdoc.project_id
      LEFT JOIN users u ON u.id = vdoc.created_by
     WHERE vdoc.asset_id = ? AND vdoc.month = ?
     ORDER BY vdoc.date DESC, vdoc.id DESC
  `, assetId, month);

  const totalDriverSalary = Math.round(driverCostLines.reduce((acc, c) => acc + (c.driver_salary || 0), 0) * 100) / 100;
  const totalBataOt = Math.round(driverCostLines.reduce((acc, c) => acc + (c.bata_ot || 0), 0) * 100) / 100;
  const totalOtherExpenses = Math.round(driverCostLines.reduce((acc, c) => acc + (c.other_expenses || 0), 0) * 100) / 100;
  const totalDriverOtherCosts = Math.round(driverCostLines.reduce((acc, c) => acc + (c.amount || (c.driver_salary + c.bata_ot + c.other_expenses) || 0), 0) * 100) / 100;

  // F. HYDRAULIC HOSE SHOP INTERNAL REPAIRS (Finance Reconciliation + Verified P&L Fold-In)
  let hydraulicHose = {
    count: 0, total: 0, our_cost_total: 0, outside_market_total: 0, market_savings: 0,
    verified_count: 0, verified_total: 0, pending_count: 0, pending_total: 0,
    excluded_count: 0, excluded_total: 0,
    included_in_total_repair_cost: false, double_count_warning: false, potential_overlaps: [], invoices: [],
  };
  try {
    const config = require('../config');
    if (config.hydraulicEnabled) {
      const hydBridge = require('../hydraulic/assetBridge');
      hydraulicHose = hydBridge.getInternalCostsForAsset(assetId, { month });
    }
  } catch (_) {}

  const workshopRepairCost = totalRepairCost;
  const verifiedHydCost = Math.round((Number(hydraulicHose.verified_total) || 0) * 100) / 100;
  const combinedRepairCost = Math.round((workshopRepairCost + verifiedHydCost) * 100) / 100;

  // E. FINAL NET VEHICLE COSTING, BREAKDOWN COST IMPACT & PROFITABILITY CALCULATION
  let bdMetrics = null;
  try {
    const bdMap = breakdowns.getMonthlyBreakdownMetricsMap(month);
    bdMetrics = bdMap.get(assetId) || null;
  } catch (_) {}
  const bdBounds = breakdowns.monthBounds(month);
  const daysInMonth = bdBounds ? bdBounds.daysInMonth : 30;
  const breakdownDays = bdMetrics ? bdMetrics.breakdownDays : 0;
  const lostHireRevenue = bdMetrics ? Math.round(bdMetrics.lostHireRevenueCents) / 100 : 0;
  const totalBreakdownImpact = Math.round((combinedRepairCost + lostHireRevenue) * 100) / 100;
  const availabilityPercent = daysInMonth > 0
    ? Math.max(0, Math.round(((daysInMonth - breakdownDays) / daysInMonth) * 1000) / 10)
    : 100;

  const totalExpenses = Math.round((combinedRepairCost + totalDieselCost + totalDriverOtherCosts) * 100) / 100;
  const netProfit = Math.round((totalHiringRevenue - totalExpenses) * 100) / 100;
  const profitMarginPct = totalHiringRevenue > 0
    ? Math.round((netProfit / totalHiringRevenue) * 1000) / 10
    : 0;

  res.json({
    asset: {
      id: asset.id,
      code: asset.code,
      registration: asset.registration,
      ec_code: asset.ec_code,
      category: asset.category || asset.type,
      brand: asset.brand || asset.make,
      model: asset.model_no || asset.type,
      meter_type: asset.meter_type || 'HOURS',
      current_hours: asset.current_hours || asset.running_hours || 0,
      project_name: asset.project_name
    },
    month,
    summary: {
      hiring_revenue: totalHiringRevenue,
      monthly_hiring_revenue: totalHiringRevenue,
      workshop_repair_cost: workshopRepairCost,
      repair_cost: combinedRepairCost,
      monthly_vehicle_repair_cost: combinedRepairCost,
      hydraulic_hose_cost: hydraulicHose.total,
      hydraulic_hose_verified_cost: verifiedHydCost,
      hydraulic_hose_pending_cost: hydraulicHose.pending_total || 0,
      hydraulic_hose_excluded_cost: hydraulicHose.excluded_total || 0,
      hydraulic_hose_our_cost: hydraulicHose.our_cost_total,
      hydraulic_hose_savings: hydraulicHose.market_savings,
      hydraulic_hose_included_in_repair: Boolean(hydraulicHose.included_in_total_repair_cost),
      hydraulic_hose_overlap_warning: hydraulicHose.double_count_warning,
      diesel_cost: totalDieselCost,
      monthly_diesel_cost: totalDieselCost,
      diesel_litres: totalDieselLitres,
      monthly_diesel_litres: totalDieselLitres,
      driver_other_cost: totalDriverOtherCosts,
      monthly_driver_other_costs: totalDriverOtherCosts,
      total_expenses: totalExpenses,
      net_profit: netProfit,
      final_net_profit: netProfit,
      profit_margin_percent: profitMarginPct,
      is_profitable: netProfit >= 0,
      breakdown_days: breakdownDays,
      lost_hire_revenue: lostHireRevenue,
      total_breakdown_impact: totalBreakdownImpact,
      availability_percent: availabilityPercent,
    },
    breakdown: {
      hiring_revenue: {
        total: totalHiringRevenue,
        direct_revenue_lines: directRevenueLines,
        billing_lines: billingLines
      },
      repair_costs: {
        total: totalRepairCost,
        store_issues_subtotal: storeIssuesTotal,
        job_parts_subtotal: jobPartsTotal,
        job_labour_subtotal: jobLabourTotal,
        service_maintenance_subtotal: serviceMaintenanceTotal,
        store_issues: storeIssues,
        job_parts: jobParts,
        job_labour: jobLabour,
        service_oils: serviceOils,
        service_filters: serviceFilters
      },
      hydraulic_hose: hydraulicHose,
      diesel_costs: {
        total_cost: totalDieselCost,
        total_litres: totalDieselLitres,
        issues: fuelIssues
      },
      driver_and_other_costs: {
        total: totalDriverOtherCosts,
        driver_salary_subtotal: totalDriverSalary,
        bata_ot_subtotal: totalBataOt,
        other_expenses_subtotal: totalOtherExpenses,
        lines: driverCostLines
      },
      downtime: {
        breakdown_days: breakdownDays,
        lost_hire_revenue: lostHireRevenue,
        workshop_repair_cost: totalRepairCost,
        total_breakdown_impact: totalBreakdownImpact,
        availability_percent: availabilityPercent,
        records: bdMetrics ? bdMetrics.records : [],
      },
    }
  });
});

router.get('/report', requireAuth, requireModule('costing'), handleSingleVehicleReport);
router.get('/single-vehicle', requireAuth, requireModule('costing'), handleSingleVehicleReport);

// -----------------------------------------------------------------------------
// 2. FLEET-WIDE MONTHLY COSTING & PROFIT SUMMARY
// -----------------------------------------------------------------------------
router.get('/fleet-summary', requireAuth, requireModule('costing'), asyncHandler(async (req, res) => {
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (b2Pg.isPg()) return res.json(await b2Pg.vehicleCostingFleetSummary(req.user, req.query || {}));
  let month = clean(req.query.month);
  if (!month) {
    const now = new Date();
    month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  }

  let siteFilter = siteAttribution.parseStrictProjectFilter(req.query);
  if (!siteFilter.specified && req.user && !req.user.isAllSitesMode && req.user.activeProjectId) {
    siteFilter = { specified: true, projectId: Number(req.user.activeProjectId), subSiteId: null, invalid: false, raw: String(req.user.activeProjectId) };
  }

  const zeroTotals = {
    total_hiring_revenue: 0,
    total_repair_cost: 0,
    total_service_cost: 0,
    total_hydraulic_hose_cost: 0,
    total_hydraulic_hose_verified_cost: 0,
    total_diesel_cost: 0,
    total_diesel_litres: 0,
    total_driver_other_cost: 0,
    total_driver_other_costs: 0,
    total_expenses: 0,
    total_net_profit: 0,
    fleet_profit_margin_percent: 0,
    total_breakdown_days: 0,
    total_lost_hire_revenue: 0,
    total_breakdown_impact: 0,
    fleet_availability_percent: 100,
  };

  if (siteFilter.invalid) {
    return res.json({
      month,
      project_id: null,
      project_name: null,
      filter_invalid: true,
      totals: zeroTotals,
      vehicles: [],
    });
  }

  const filterPid = siteFilter.specified ? siteFilter.projectId : null;
  const selectedProject = filterPid != null ? get('SELECT id, code, name FROM projects WHERE id = ?', filterPid) : null;
  const txAssetIds = new Set();
  const noteAsset = (id) => {
    const n = Number(id);
    if (Number.isInteger(n) && n > 0) txAssetIds.add(n);
  };
  const pArg = filterPid != null ? [filterPid] : [];

  // Grouped bulk queries — strictly scoped by transaction-level project_id when site filter is active
  const directRevMap = new Map(
    all(
      `SELECT asset_id, COALESCE(SUM(total_revenue), 0) AS r
         FROM vehicle_hiring_revenue
        WHERE month = ?${filterPid != null ? ' AND project_id = ?' : ''}
        GROUP BY asset_id`,
      month, ...pArg
    ).map((x) => { noteAsset(x.asset_id); return [x.asset_id, x.r]; })
  );
  const fleetBillRevMap = new Map(
    all(
      `SELECT asset_id, ROUND(COALESCE(SUM(rental_amount_cents), 0) / 100.0, 2) AS r
         FROM fleet_bills
        WHERE period_key = ? AND status != 'VOID'${filterPid != null ? ' AND project_id = ?' : ''}
        GROUP BY asset_id`,
      month, ...pArg
    ).map((x) => { noteAsset(x.asset_id); return [x.asset_id, x.r]; })
  );
  const hasLegacyBills = hasTable('bill_line_items') && hasTable('bills');
  const legacyBillRevMap = hasLegacyBills
    ? new Map(
        all(
          `SELECT bli.asset_id, COALESCE(SUM(bli.net_amount), 0) AS r
             FROM bill_line_items bli
             JOIN bills b ON b.id = bli.bill_id
            WHERE strftime('%Y-%m', b.period_start) = ?${filterPid != null ? ' AND b.project_id = ?' : ''}
            GROUP BY bli.asset_id`,
          month, ...pArg
        ).map((x) => { noteAsset(x.asset_id); return [x.asset_id, x.r]; })
      )
    : new Map();

  const issuesCostMap = new Map(
    all(
      `SELECT asset_id, COALESCE(SUM(qty * COALESCE(unit_price, 0)), 0) AS c
         FROM issues
        WHERE strftime('%Y-%m', issue_date) = ?
          AND service_id IS NULL
          AND COALESCE(voided, 0) = 0${filterPid != null ? ' AND project_id = ?' : ''}
        GROUP BY asset_id`,
      month, ...pArg
    ).map((x) => { noteAsset(x.asset_id); return [x.asset_id, x.c]; })
  );
  const jobPartsCostMap = new Map(
    all(
      `SELECT jc.asset_id, COALESCE(SUM(jp.qty * COALESCE(jp.unit_price, 0)), 0) AS c
         FROM job_parts jp
         JOIN job_cards jc ON jc.id = jp.job_id
        WHERE strftime('%Y-%m', COALESCE(jc.completed_at, jc.started_at, jc.closed_at, jc.requested_at, jc.created_at)) = ?
          AND COALESCE(jc.status, '') <> 'REJECTED'${filterPid != null ? ' AND jc.project_id = ?' : ''}
        GROUP BY jc.asset_id`,
      month, ...pArg
    ).map((x) => { noteAsset(x.asset_id); return [x.asset_id, x.c]; })
  );
  const jobLabourCostMap = new Map(
    all(
      `SELECT jc.asset_id, COALESCE(SUM(COALESCE(jl.amount, jl.hours * COALESCE(jl.rate, 0))), 0) AS c
         FROM job_labour jl
         JOIN job_cards jc ON jc.id = jl.job_id
        WHERE strftime('%Y-%m', COALESCE(jl.work_date, jc.completed_at, jc.started_at, jc.closed_at, jc.requested_at, jc.created_at)) = ?
          AND COALESCE(jc.status, '') <> 'REJECTED'${filterPid != null ? ' AND jc.project_id = ?' : ''}
        GROUP BY jc.asset_id`,
      month, ...pArg
    ).map((x) => { noteAsset(x.asset_id); return [x.asset_id, x.c]; })
  );

  // Service records strictly scoped by s.project_id
  const serviceCostMap = new Map();
  try {
    const svcSql = `(
      (SELECT COALESCE(SUM(COALESCE(NULLIF(sf.price, 0), fp.unit_price, 0) * COALESCE(sf.qty, 1)), 0)
         FROM service_filters sf LEFT JOIN filter_prices fp ON fp.filter_no_norm = sf.filter_no_norm WHERE sf.service_id = s.id)
      + (SELECT COALESCE(SUM(COALESCE(so.price, 0)), 0) FROM service_oils so WHERE so.service_id = s.id)
      + (SELECT COALESCE(SUM(COALESCE(sp.amount, COALESCE(sp.qty, 1) * COALESCE(sp.rate, 0))), 0) FROM service_parts sp WHERE sp.service_id = s.id)
      + COALESCE(s.labour_charge, 0) + COALESCE(s.sundry_amount, 0) + COALESCE(s.external_service_charge, 0)
    )`;
    for (const sr of all(
      `SELECT s.asset_id,
              ROUND(COALESCE(SUM(CASE WHEN (${svcSql}) > 0 THEN (${svcSql}) ELSE COALESCE(s.grand_total, 0) END), 0), 2) AS c
         FROM service_jobs s
        WHERE s.asset_id IS NOT NULL
          AND COALESCE(s.status, 'ACTIVE') <> 'VOIDED'
          AND substr(s.service_date, 1, 7) = ?${filterPid != null ? ' AND s.project_id = ?' : ''}
        GROUP BY s.asset_id`,
      month, ...pArg
    )) {
      noteAsset(sr.asset_id);
      serviceCostMap.set(sr.asset_id, Number(sr.c) || 0);
    }
  } catch (_) {}

  const fuelCostMap = new Map(
    all(`
      SELECT fi.asset_id,
             COALESCE(SUM(fi.litres), 0) AS litres,
             COALESCE(SUM(${FUEL_TOTAL_COST_EXPR}), 0) AS cost
        FROM fuel_issues fi
        LEFT JOIN fuel_tanks ft ON CAST(ft.id AS TEXT) = CAST(COALESCE(fi.source_tank_id, fi.bulk_tank_id) AS TEXT)
       WHERE strftime('%Y-%m', fi.issue_date) = ?
         AND COALESCE(fi.is_voided, fi.voided, 0) = 0
         ${filterPid != null ? 'AND COALESCE(ft.project_id, fi.target_project_id, fi.project_id, fi.source_project_id) = ?' : ''}
       GROUP BY fi.asset_id
    `, month, ...pArg).map((x) => { noteAsset(x.asset_id); return [x.asset_id, x]; })
  );

  const driverCostMap = new Map(
    all(`
      SELECT asset_id, COALESCE(SUM(COALESCE(amount, driver_salary + bata_ot + other_expenses)), 0) AS c
        FROM vehicle_driver_other_costs
       WHERE month = ?${filterPid != null ? ' AND project_id = ?' : ''}
       GROUP BY asset_id
    `, month, ...pArg).map((x) => { noteAsset(x.asset_id); return [x.asset_id, x.c]; })
  );

  let bdMetricsMap = new Map();
  try {
    bdMetricsMap = breakdowns.getMonthlyBreakdownMetricsMap(month);
  } catch (_) {}
  const bdBounds = breakdowns.monthBounds(month);
  const daysInMonth = bdBounds ? bdBounds.daysInMonth : 30;

  let hydFleetMap = new Map();
  try {
    const config = require('../config');
    if (config.hydraulicEnabled) {
      hydFleetMap = require('../hydraulic/assetBridge').getFleetHydraulicCostMap(month, { projectId: filterPid });
      for (const [aid, entry] of hydFleetMap.entries()) {
        if (entry && (entry.count > 0 || entry.billed_total > 0)) noteAsset(aid);
      }
    }
  } catch (_) {}

  let assets;
  if (filterPid != null) {
    const txIds = [...txAssetIds];
    if (txIds.length > 0) {
      const marks = txIds.map(() => '?').join(',');
      assets = all(`
        SELECT a.id, a.code, a.registration, COALESCE(a.category, a.type) AS category, a.brand, a.type model,
               a.current_project_id, p.name project_name
          FROM assets a
          LEFT JOIN projects p ON p.id = COALESCE(a.current_project_id, a.home_project_id)
         WHERE a.current_project_id = ? OR a.id IN (${marks})
         ORDER BY a.code
      `, filterPid, ...txIds);
    } else {
      assets = all(`
        SELECT a.id, a.code, a.registration, COALESCE(a.category, a.type) AS category, a.brand, a.type model,
               a.current_project_id, p.name project_name
          FROM assets a
          LEFT JOIN projects p ON p.id = COALESCE(a.current_project_id, a.home_project_id)
         WHERE a.current_project_id = ?
         ORDER BY a.code
      `, filterPid);
    }
  } else {
    assets = all(`
      SELECT a.id, a.code, a.registration, COALESCE(a.category, a.type) AS category, a.brand, a.type model,
             a.current_project_id, p.name project_name
        FROM assets a
        LEFT JOIN projects p ON p.id = COALESCE(a.current_project_id, a.home_project_id)
       ORDER BY a.code
    `);
  }

  const summaryRows = [];
  let fleetRevenue = 0;
  let fleetRepair = 0;
  let fleetService = 0;
  let fleetDiesel = 0;
  let fleetDriverOther = 0;
  let fleetBreakdownDays = 0;
  let fleetLostHireRevenue = 0;
  let fleetHydraulicHose = 0;
  let fleetHydraulicVerified = 0;

  for (const a of assets) {
    const rev1 = directRevMap.get(a.id) || 0;
    const rev2 = fleetBillRevMap.has(a.id) ? fleetBillRevMap.get(a.id) : (legacyBillRevMap.get(a.id) || 0);
    const hiringRevenue = Math.round((rev1 + rev2) * 100) / 100;

    const issuesCost = issuesCostMap.get(a.id) || 0;
    const jobPartsCost = jobPartsCostMap.get(a.id) || 0;
    const jobLabourCost = jobLabourCostMap.get(a.id) || 0;
    const serviceCost = Math.round((serviceCostMap.get(a.id) || 0) * 100) / 100;
    const workshopRepair = Math.round((issuesCost + jobPartsCost + jobLabourCost + serviceCost) * 100) / 100;

    const fuelRow = fuelCostMap.get(a.id) || { litres: 0, cost: 0 };
    const dieselLitres = Math.round((fuelRow.litres || 0) * 100) / 100;
    const dieselCost = Math.round((fuelRow.cost || 0) * 100) / 100;

    const driverOtherCost = Math.round((driverCostMap.get(a.id) || 0) * 100) / 100;

    const hydEntry = hydFleetMap.get(a.id) || { count: 0, billed_total: 0, verified_total: 0, verified_count: 0, pending_total: 0 };
    const hydVerified = Math.round((Number(hydEntry.verified_total) || 0) * 100) / 100;
    fleetHydraulicHose += Number(hydEntry.billed_total || 0);
    fleetHydraulicVerified += hydVerified;
    const repairCost = Math.round((workshopRepair + hydVerified) * 100) / 100;

    const bdEntry = bdMetricsMap.get(a.id);
    const breakdownDays = bdEntry ? bdEntry.breakdownDays : 0;
    const lostHireRevenue = bdEntry ? Math.round(bdEntry.lostHireRevenueCents) / 100 : 0;
    const totalBreakdownImpact = Math.round((repairCost + lostHireRevenue) * 100) / 100;
    const availabilityPercent = daysInMonth > 0
      ? Math.max(0, Math.round(((daysInMonth - breakdownDays) / daysInMonth) * 1000) / 10)
      : 100;

    const totalExpenses = Math.round((repairCost + dieselCost + driverOtherCost) * 100) / 100;
    const netProfit = Math.round((hiringRevenue - totalExpenses) * 100) / 100;
    const profitMarginPct = hiringRevenue > 0
      ? Math.round((netProfit / hiringRevenue) * 1000) / 10
      : (totalExpenses > 0 ? -100 : 0);

    fleetRevenue += hiringRevenue;
    fleetRepair += repairCost;
    fleetService += serviceCost;
    fleetDiesel += dieselCost;
    fleetDriverOther += driverOtherCost;
    fleetBreakdownDays += breakdownDays;
    fleetLostHireRevenue += lostHireRevenue;

    const isCurrentAtFilterSite = filterPid == null ? true : Number(a.current_project_id || 0) === filterPid;
    const siteAssignmentStatus = filterPid == null ? 'ALL' : (isCurrentAtFilterSite ? 'CURRENT' : 'TRANSFERRED_OUT');

    summaryRows.push({
      id: a.id,
      asset_id: a.id,
      code: a.code,
      registration: a.registration,
      category: a.category,
      brand: a.brand,
      model: a.model,
      project_name: filterPid != null ? (selectedProject ? selectedProject.name : `Project #${filterPid}`) : a.project_name,
      current_project_id: a.current_project_id || null,
      current_project_name: a.project_name || 'Unassigned',
      site_assignment_status: siteAssignmentStatus,
      is_transferred_out: siteAssignmentStatus === 'TRANSFERRED_OUT',
      hiring_revenue: hiringRevenue,
      repair_cost: repairCost,
      service_cost: serviceCost,
      hydraulic_hose_cost: hydEntry.billed_total,
      hydraulic_hose_verified_cost: hydVerified,
      hydraulic_hose_pending_cost: hydEntry.pending_total || 0,
      hydraulic_hose_count: hydEntry.count,
      diesel_cost: dieselCost,
      diesel_litres: dieselLitres,
      driver_other_cost: driverOtherCost,
      driver_other_costs: driverOtherCost,
      total_expenses: totalExpenses,
      net_profit: netProfit,
      margin_percent: profitMarginPct,
      profit_margin_percent: profitMarginPct,
      breakdown_days: breakdownDays,
      lost_hire_revenue: lostHireRevenue,
      total_breakdown_impact: totalBreakdownImpact,
      availability_percent: availabilityPercent,
    });
  }

  summaryRows.sort((a, b) => b.net_profit - a.net_profit);

  const fleetExpenses = Math.round((fleetRepair + fleetDiesel + fleetDriverOther) * 100) / 100;
  const fleetNetProfit = Math.round((fleetRevenue - fleetExpenses) * 100) / 100;
  const fleetMargin = fleetRevenue > 0 ? Math.round((fleetNetProfit / fleetRevenue) * 1000) / 10 : 0;
  const fleetLitres = Math.round(summaryRows.reduce((acc, r) => acc + (r.diesel_litres || 0), 0) * 100) / 100;
  const fleetLostHireRounded = Math.round(fleetLostHireRevenue * 100) / 100;
  const fleetTotalBdImpact = Math.round((fleetRepair + fleetLostHireRounded) * 100) / 100;
  const activeOpCount = summaryRows.filter((r) => r.hiring_revenue > 0 || r.diesel_litres > 0 || r.repair_cost > 0 || r.breakdown_days > 0).length;
  const fleetAvailPct = activeOpCount > 0 && daysInMonth > 0
    ? Math.max(0, Math.round((1 - (fleetBreakdownDays / (activeOpCount * daysInMonth))) * 1000) / 10)
    : 100;

  res.json({
    month,
    project_id: filterPid,
    project_name: selectedProject ? selectedProject.name : null,
    current_assets_count: summaryRows.filter((r) => !r.is_transferred_out).length,
    transferred_out_assets_count: summaryRows.filter((r) => r.is_transferred_out).length,
    totals: {
      total_hiring_revenue: Math.round(fleetRevenue * 100) / 100,
      total_repair_cost: Math.round(fleetRepair * 100) / 100,
      total_service_cost: Math.round(fleetService * 100) / 100,
      total_hydraulic_hose_cost: Math.round(fleetHydraulicHose * 100) / 100,
      total_hydraulic_hose_verified_cost: Math.round(fleetHydraulicVerified * 100) / 100,
      total_diesel_cost: Math.round(fleetDiesel * 100) / 100,
      total_diesel_litres: fleetLitres,
      total_driver_other_cost: Math.round(fleetDriverOther * 100) / 100,
      total_driver_other_costs: Math.round(fleetDriverOther * 100) / 100,
      total_expenses: fleetExpenses,
      total_net_profit: fleetNetProfit,
      fleet_profit_margin_percent: fleetMargin,
      total_breakdown_days: fleetBreakdownDays,
      total_lost_hire_revenue: fleetLostHireRounded,
      total_breakdown_impact: fleetTotalBdImpact,
      fleet_availability_percent: fleetAvailPct,
    },
    vehicles: summaryRows
  });
}));

// -----------------------------------------------------------------------------
// 3. VEHICLE HIRING REVENUE CRUD (/revenue AND /hiring-revenue)
// -----------------------------------------------------------------------------
const handleGetHiringRevenue = asyncHandler(async (req, res) => {
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (b2Pg.isPg()) return res.json(await b2Pg.listHiringRevenue(req.user, req.query || {}));
  const assetId = resolveAssetId(req.query.asset_id);
  const month = clean(req.query.month);
  const where = [];
  const params = [];

  if (assetId) { where.push('vhr.asset_id = ?'); params.push(assetId); }
  if (month) { where.push('vhr.month = ?'); params.push(month); }

  const whereClause = where.length ? 'WHERE ' + where.join(' AND ') : '';

  const directRows = all(`
    SELECT vhr.*,
           vhr.date AS revenue_date,
           UPPER(COALESCE(vhr.hire_type, 'HOURLY')) AS rate_type,
           vhr.quantity AS hours_or_days,
           vhr.hire_rate AS rate,
           a.code AS asset_code,
           a.registration AS asset_reg,
           p.name AS project_name,
           u.full_name AS created_by_name
      FROM vehicle_hiring_revenue vhr
      JOIN assets a ON a.id = vhr.asset_id
      LEFT JOIN projects p ON p.id = vhr.project_id
      LEFT JOIN users u ON u.id = vhr.created_by
     ${whereClause}
     ORDER BY vhr.date DESC, vhr.id DESC
  `, ...params);

  // Also include fleet_bills for the requested month/asset so generated hire bills appear seamlessly
  const billWhere = ["fb.status != 'VOID'"];
  const billParams = [];
  if (assetId) { billWhere.push('fb.asset_id = ?'); billParams.push(assetId); }
  if (month) { billWhere.push('fb.period_key = ?'); billParams.push(month); }

  const billRows = all(`
    SELECT fb.id,
           fb.asset_id,
           COALESCE(fb.issued_date, fb.period_end, fb.period_start) AS date,
           COALESCE(fb.issued_date, fb.period_end, fb.period_start) AS revenue_date,
           fb.period_key AS month,
           fb.project_id,
           fb.project_name,
           COALESCE(fb.rate_basis, 'MONTHLY') AS hire_type,
           COALESCE(fb.rate_basis, 'MONTHLY') AS rate_type,
           fb.billable_units AS quantity,
           fb.billable_units AS hours_or_days,
           ROUND(COALESCE(fb.rate_cents, 0) / 100.0, 2) AS hire_rate,
           ROUND(COALESCE(fb.rate_cents, 0) / 100.0, 2) AS rate,
           ROUND(COALESCE(fb.rental_amount_cents, fb.grand_total_cents, 0) / 100.0, 2) AS total_revenue,
           fb.invoice_number AS invoice_no,
           COALESCE(fb.notes, 'Hire Bill ' || fb.invoice_number) AS notes,
           fb.asset_code,
           fb.asset_reg_no AS asset_reg
      FROM fleet_bills fb
     WHERE ${billWhere.join(' AND ')}
     ORDER BY fb.id DESC
     LIMIT 250
  `, ...billParams);

  const combined = [...directRows, ...billRows];
  res.json({ rows: combined, items: combined });
});

const handlePostHiringRevenue = asyncHandler(async (req, res) => {
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (b2Pg.isPg()) {
    const { coreDb } = require('../db/runtime');
    const authRepo = require('../db/repos/authRepo');
    const core = coreDb();
    let assetId = toInt(req.body.asset_id);
    if (!assetId && req.body.asset_id) {
      const a = await core.get('SELECT id FROM core.assets WHERE LOWER(code) = LOWER(?) OR LOWER(registration) = LOWER(?) LIMIT 1', [String(req.body.asset_id).trim(), String(req.body.asset_id).trim()]);
      assetId = a ? Number(a.id) : null;
    }
    const date = clean(req.body.date || req.body.revenue_date) || new Date().toISOString().slice(0, 10);
    const month = clean(req.body.month) || date.slice(0, 7);
    const projectId = toInt(req.body.project_id) || null;
    const hireType = clean(req.body.hire_type || req.body.rate_type) || 'HOURLY';
    const quantity = toFloat(req.body.quantity ?? req.body.hours_or_days);
    const hireRate = toFloat(req.body.hire_rate ?? req.body.rate);
    let totalRevenue = toFloat(req.body.total_revenue ?? req.body.total_amount);
    if (!assetId || (quantity <= 0 && totalRevenue <= 0)) {
      return res.status(400).json({ error: 'Valid vehicle (ID or code) and quantity or total_revenue are required' });
    }
    if (!totalRevenue || totalRevenue <= 0) totalRevenue = Math.round(quantity * hireRate * 100) / 100;
    const invoiceNo = clean(req.body.invoice_no);
    const notes = clean(req.body.notes);
    const ins = await core.run(
      `INSERT INTO core.vehicle_hiring_revenue
         (asset_id, date, month, project_id, project_id_source, hire_type, quantity, hire_rate, total_revenue, invoice_no, notes, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [assetId, date, month, projectId, projectId ? 'explicit' : null, hireType, quantity, hireRate, totalRevenue, invoiceNo, notes, req.user.id],
      { returning: 'id' }
    );
    const id = Number(ins.lastInsertRowid);
    await authRepo.auditAsync({ userId: req.user.id, entity: 'vehicle_hiring_revenue', entityId: id, action: 'create', after: { asset_id: assetId, month, total_revenue: totalRevenue } }).catch(() => {});
    emitter.emit('data_changed', { type: 'vehicle_revenue', asset_id: assetId, month });
    return res.json({ ok: true, id, total_revenue: totalRevenue });
  }
  const assetId = resolveAssetId(req.body.asset_id);
  const date = clean(req.body.date || req.body.revenue_date) || new Date().toISOString().slice(0, 10);
  const month = clean(req.body.month) || date.slice(0, 7);
  const projectId = toInt(req.body.project_id);
  const hireType = clean(req.body.hire_type || req.body.rate_type) || 'HOURLY';
  const quantity = toFloat(req.body.quantity ?? req.body.hours_or_days);
  const hireRate = toFloat(req.body.hire_rate ?? req.body.rate);
  let totalRevenue = toFloat(req.body.total_revenue ?? req.body.total_amount);

  if (!assetId || (quantity <= 0 && totalRevenue <= 0)) {
    return res.status(400).json({ error: 'Valid vehicle (ID or code) and quantity or total_revenue are required' });
  }

  if (!totalRevenue || totalRevenue <= 0) {
    totalRevenue = Math.round(quantity * hireRate * 100) / 100;
  }

  const invoiceNo = clean(req.body.invoice_no);
  const notes = clean(req.body.notes);
  const siteAttr = siteAttribution.resolveSiteAtDate(assetId, date, { explicitProjectId: projectId });

  const info = run(`
    INSERT INTO vehicle_hiring_revenue (
      asset_id, date, month, project_id, project_id_source, hire_type, quantity, hire_rate, total_revenue, invoice_no, notes, created_by
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, assetId, date, month, siteAttr.project_id, siteAttr.project_id_source, hireType, quantity, hireRate, totalRevenue, invoiceNo, notes, req.user.id);

  audit.record({
    userId: req.user.id,
    entity: 'vehicle_hiring_revenue',
    entityId: Number(info.lastInsertRowid),
    action: 'create',
    after: { asset_id: assetId, month, hire_type: hireType, total_revenue: totalRevenue, invoice_no: invoiceNo },
  });
  emitter.emit('data_changed', { type: 'vehicle_revenue', asset_id: assetId, month });
  res.json({ ok: true, id: info.lastInsertRowid, total_revenue: totalRevenue });
});

const handleDeleteHiringRevenue = asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (b2Pg.isPg()) {
    const { coreDb } = require('../db/runtime');
    const authRepo = require('../db/repos/authRepo');
    const core = coreDb();
    const row = await core.get('SELECT id, asset_id, month, total_revenue, invoice_no FROM core.vehicle_hiring_revenue WHERE id = ?', [id]);
    if (!row) return res.status(404).json({ error: 'Record not found' });
    await core.run('DELETE FROM core.vehicle_hiring_revenue WHERE id = ?', [id]);
    await authRepo.auditAsync({ userId: req.user.id, entity: 'vehicle_hiring_revenue', entityId: id, action: 'delete', before: row }).catch(() => {});
    emitter.emit('data_changed', { type: 'vehicle_revenue', asset_id: row.asset_id, month: row.month });
    return res.json({ ok: true, id });
  }
  const row = get('SELECT id, asset_id, month, total_revenue, invoice_no FROM vehicle_hiring_revenue WHERE id = ?', id);
  if (!row) return res.status(404).json({ error: 'Record not found' });

  run('DELETE FROM vehicle_hiring_revenue WHERE id = ?', id);
  audit.record({
    userId: req.user.id,
    entity: 'vehicle_hiring_revenue',
    entityId: id,
    action: 'delete',
    before: row,
  });
  emitter.emit('data_changed', { type: 'vehicle_revenue', asset_id: row.asset_id, month: row.month });
  res.json({ ok: true, id });
});

router.get('/revenue', requireAuth, requireModule('costing'), handleGetHiringRevenue);
router.post('/revenue', requireAuth, requireModule('costing', 'add'), handlePostHiringRevenue);
router.delete('/revenue/:id', requireAuth, requireModule('costing', 'edit'), handleDeleteHiringRevenue);

router.get('/hiring-revenue', requireAuth, requireModule('costing'), handleGetHiringRevenue);
router.post('/hiring-revenue', requireAuth, requireModule('costing', 'add'), handlePostHiringRevenue);
router.delete('/hiring-revenue/:id', requireAuth, requireModule('costing', 'edit'), handleDeleteHiringRevenue);

// -----------------------------------------------------------------------------
// 4. DRIVER & OTHER COSTS CRUD
// -----------------------------------------------------------------------------
router.get('/driver-costs', requireAuth, requireModule('costing'), asyncHandler(async (req, res) => {
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (b2Pg.isPg()) return res.json(await b2Pg.listDriverCosts(req.user, req.query || {}));
  const assetId = resolveAssetId(req.query.asset_id);
  const month = clean(req.query.month);
  const where = [];
  const params = [];

  if (assetId) { where.push('vdoc.asset_id = ?'); params.push(assetId); }
  if (month) { where.push('vdoc.month = ?'); params.push(month); }

  const whereClause = where.length ? 'WHERE ' + where.join(' AND ') : '';

  const rows = all(`
    SELECT vdoc.*,
           vdoc.date AS cost_date,
           COALESCE(vdoc.description, '') AS notes,
           a.code asset_code, a.registration asset_reg, p.name project_name, u.full_name created_by_name
      FROM vehicle_driver_other_costs vdoc
      JOIN assets a ON a.id = vdoc.asset_id
      LEFT JOIN projects p ON p.id = vdoc.project_id
      LEFT JOIN users u ON u.id = vdoc.created_by
     ${whereClause}
     ORDER BY vdoc.date DESC, vdoc.id DESC
  `, ...params);

  res.json({ rows, items: rows });
}));

router.post('/driver-costs', requireAuth, requireModule('costing', 'add'), asyncHandler(async (req, res) => {
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (b2Pg.isPg()) {
    const { coreDb } = require('../db/runtime');
    const authRepo = require('../db/repos/authRepo');
    const core = coreDb();
    let assetId = toInt(req.body.asset_id);
    if (!assetId && req.body.asset_id) {
      const a = await core.get('SELECT id FROM core.assets WHERE LOWER(code) = LOWER(?) OR LOWER(registration) = LOWER(?) LIMIT 1', [String(req.body.asset_id).trim(), String(req.body.asset_id).trim()]);
      assetId = a ? Number(a.id) : null;
    }
    if (!assetId) return res.status(400).json({ error: 'Valid vehicle (ID or code) is required' });
    const date = clean(req.body.date || req.body.cost_date) || new Date().toISOString().slice(0, 10);
    const month = clean(req.body.month) || date.slice(0, 7);
    const projectId = toInt(req.body.project_id) || null;
    const costType = clean(req.body.cost_type) || 'SALARY';
    const driverName = clean(req.body.driver_name || req.body.payee);
    const driverSalary = toFloat(req.body.driver_salary);
    const bataOt = toFloat(req.body.bata_ot);
    const otherExpenses = toFloat(req.body.other_expenses);
    let amount = toFloat(req.body.amount);
    if (!amount || amount <= 0) amount = Math.round((driverSalary + bataOt + otherExpenses) * 100) / 100;
    const description = clean(req.body.description || req.body.notes);
    const ins = await core.run(
      `INSERT INTO core.vehicle_driver_other_costs
         (asset_id, date, month, project_id, project_id_source, cost_type, driver_name, driver_salary, bata_ot, other_expenses, amount, description, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [assetId, date, month, projectId, projectId ? 'explicit' : null, costType, driverName, driverSalary, bataOt, otherExpenses, amount, description, req.user.id],
      { returning: 'id' }
    );
    const id = Number(ins.lastInsertRowid);
    await authRepo.auditAsync({ userId: req.user.id, entity: 'vehicle_driver_other_costs', entityId: id, action: 'create', after: { asset_id: assetId, month, amount } }).catch(() => {});
    emitter.emit('data_changed', { type: 'vehicle_driver_cost', asset_id: assetId, month });
    return res.json({ ok: true, id, amount });
  }
  const assetId = resolveAssetId(req.body.asset_id);
  const date = clean(req.body.date || req.body.cost_date) || new Date().toISOString().slice(0, 10);
  const month = clean(req.body.month) || date.slice(0, 7);
  const projectId = toInt(req.body.project_id);
  const costType = clean(req.body.cost_type) || 'SALARY';
  const driverName = clean(req.body.driver_name || req.body.payee);
  const driverSalary = toFloat(req.body.driver_salary);
  const bataOt = toFloat(req.body.bata_ot);
  const otherExpenses = toFloat(req.body.other_expenses);
  let amount = toFloat(req.body.amount);
  const description = clean(req.body.description || req.body.notes);

  if (!assetId) {
    return res.status(400).json({ error: 'Valid vehicle (ID or code) is required' });
  }

  if (!amount || amount <= 0) {
    amount = Math.round((driverSalary + bataOt + otherExpenses) * 100) / 100;
  }
  const siteAttr = siteAttribution.resolveSiteAtDate(assetId, date, { explicitProjectId: projectId });

  const info = run(`
    INSERT INTO vehicle_driver_other_costs (
      asset_id, date, month, project_id, project_id_source, cost_type, driver_name,
      driver_salary, bata_ot, other_expenses, amount, description, created_by
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `, assetId, date, month, siteAttr.project_id, siteAttr.project_id_source, costType, driverName,
     driverSalary, bataOt, otherExpenses, amount, description, req.user.id);

  audit.record({
    userId: req.user.id,
    entity: 'vehicle_driver_other_costs',
    entityId: Number(info.lastInsertRowid),
    action: 'create',
    after: { asset_id: assetId, month, cost_type: costType, amount, driver_name: driverName },
  });
  emitter.emit('data_changed', { type: 'vehicle_driver_cost', asset_id: assetId, month });
  res.json({ ok: true, id: info.lastInsertRowid, amount });
}));

router.delete('/driver-costs/:id', requireAuth, requireModule('costing', 'edit'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (b2Pg.isPg()) {
    const { coreDb } = require('../db/runtime');
    const authRepo = require('../db/repos/authRepo');
    const core = coreDb();
    const row = await core.get('SELECT id, asset_id, month, cost_type, amount FROM core.vehicle_driver_other_costs WHERE id = ?', [id]);
    if (!row) return res.status(404).json({ error: 'Record not found' });
    await core.run('DELETE FROM core.vehicle_driver_other_costs WHERE id = ?', [id]);
    await authRepo.auditAsync({ userId: req.user.id, entity: 'vehicle_driver_other_costs', entityId: id, action: 'delete', before: row }).catch(() => {});
    emitter.emit('data_changed', { type: 'vehicle_driver_cost', asset_id: row.asset_id, month: row.month });
    return res.json({ ok: true, id });
  }
  const row = get('SELECT id, asset_id, month, cost_type, amount FROM vehicle_driver_other_costs WHERE id = ?', id);
  if (!row) return res.status(404).json({ error: 'Record not found' });

  run('DELETE FROM vehicle_driver_other_costs WHERE id = ?', id);
  audit.record({
    userId: req.user.id,
    entity: 'vehicle_driver_other_costs',
    entityId: id,
    action: 'delete',
    before: row,
  });
  emitter.emit('data_changed', { type: 'vehicle_driver_cost', asset_id: row.asset_id, month: row.month });
  res.json({ ok: true, id });
}));

// ===========================================================================
// 5. SINGLE-VEHICLE ANNUAL P&L, MAINTENANCE, FUEL & WORKING HRS/KM REPORT
// ===========================================================================
router.get('/annual-report', requireAuth, requireModule('costing'), asyncHandler(async (req, res) => {
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (!b2Pg.isPg()) {
    return res.status(501).json({ error: 'Single-Vehicle Annual P&L Report requires PostgreSQL mode.' });
  }
  const annualPg = require('../db/repos/singleVehicleAnnualReportPostgres');
  const rep = await annualPg.buildSingleVehicleAnnualReportPg(req.user, req.query || {});
  res.json(rep);
}));

router.get('/annual-report/export.xlsx', requireAuth, requireModule('costing'), asyncHandler(async (req, res) => {
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (!b2Pg.isPg()) {
    return res.status(501).json({ error: 'Single-Vehicle Annual P&L Export requires PostgreSQL mode.' });
  }
  const annualPg = require('../db/repos/singleVehicleAnnualReportPostgres');
  const { sendXlsx } = require('../lib/export');
  const rep = await annualPg.buildSingleVehicleAnnualReportPg(req.user, req.query || {});
  const slug = String(rep.asset.code || rep.asset.id).replace(/[^A-Za-z0-9_-]+/g, '_');
  return sendXlsx(res, `Annual-Vehicle-PnL-${slug}-${rep.year}.xlsx`, annualPg.buildAnnualReportXlsxSheets(rep));
}));

router.get('/annual-report/print.html', requireAuth, requireModule('costing'), asyncHandler(async (req, res) => {
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (!b2Pg.isPg()) {
    return res.status(501).send('Single-Vehicle Annual P&L Print requires PostgreSQL mode.');
  }
  const annualPg = require('../db/repos/singleVehicleAnnualReportPostgres');
  const rep = await annualPg.buildSingleVehicleAnnualReportPg(req.user, req.query || {});
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(annualPg.renderAnnualReportPrintHtml(rep));
}));

router.get('/annual-anomalies', requireAuth, requireModule('costing'), asyncHandler(async (req, res) => {
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (!b2Pg.isPg()) {
    return res.status(501).json({ error: 'Annual Fuel-vs-Revenue Anomaly Audit requires PostgreSQL mode.' });
  }
  const annualPg = require('../db/repos/singleVehicleAnnualReportPostgres');
  const out = await annualPg.scanAnnualFuelRevenueAnomaliesPg(req.user, req.query || {});
  res.json(out);
}));

router.get('/annual-fleet', requireAuth, requireModule('costing'), asyncHandler(async (req, res) => {
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (!b2Pg.isPg()) {
    return res.status(501).json({ error: 'Fleet Annual Reality P&L requires PostgreSQL mode.' });
  }
  const annualPg = require('../db/repos/singleVehicleAnnualReportPostgres');
  const out = await annualPg.buildFleetAnnualRealityReportPg(req.user, req.query || {});
  res.json(out);
}));

router.get('/annual-fleet/export.xlsx', requireAuth, requireModule('costing'), asyncHandler(async (req, res) => {
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (!b2Pg.isPg()) {
    return res.status(501).json({ error: 'Fleet Annual Reality P&L Export requires PostgreSQL mode.' });
  }
  const annualPg = require('../db/repos/singleVehicleAnnualReportPostgres');
  const { sendXlsx } = require('../lib/export');
  const out = await annualPg.buildFleetAnnualRealityReportPg(req.user, req.query || {});
  return sendXlsx(res, `Fleet-Annual-Reality-PnL-${out.year}-${out.rate_tier}.xlsx`, annualPg.buildFleetAnnualXlsxSheets(out));
}));

module.exports = router;
