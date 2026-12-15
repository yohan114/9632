'use strict';

/**
 * Fleet Financial Reporting & Vehicle Profitability Routes (Plan V2)
 *
 * Mounts at /api/fleet/finance
 * Implements Plan V2 §13 & §14:
 * Reconciles revenue, fuel direct expense, maintenance labour/parts/oil/CCOM,
 * driver wage, and hired-in costs to compute Operating Contribution and Full-Cost Result.
 */

const express = require('express');
const router = express.Router();

const { get, all, run, tx } = require('../db');
const { requireAuth, requireCap } = require('../lib/auth');
const { asyncHandler } = require('../lib/http');
const { sendXlsx } = require('../lib/export');
const audit = require('../lib/audit');
const siteAttribution = require('../lib/site_attribution');
const batchAPg = require('../db/repos/batchAPostgres');

const SERVICE_COST_SQL = `(
  (SELECT COALESCE(SUM(COALESCE(NULLIF(sf.price, 0), fp.unit_price, 0) * COALESCE(sf.qty, 1)), 0)
     FROM service_filters sf LEFT JOIN filter_prices fp ON fp.filter_no_norm = sf.filter_no_norm WHERE sf.service_id = s.id)
  + (SELECT COALESCE(SUM(COALESCE(so.price, 0)), 0) FROM service_oils so WHERE so.service_id = s.id)
  + (SELECT COALESCE(SUM(COALESCE(sp.amount, COALESCE(sp.qty, 1) * COALESCE(sp.rate, 0))), 0) FROM service_parts sp WHERE sp.service_id = s.id)
  + COALESCE(s.labour_charge, 0) + COALESCE(s.sundry_amount, 0) + COALESCE(s.external_service_charge, 0)
)`;

function computeVehicleProfitability(rawQuery = {}) {
  const { year, month, assetCode } = rawQuery || {};
  const y = Number(year) || new Date().getFullYear();
  const m = Number(month) || (new Date().getMonth() + 1);
  const periodKey = `${y}-${String(m).padStart(2, '0')}`;
  const periodStart = `${periodKey}-01`;
  const periodEnd = `${periodKey}-${new Date(y, m, 0).getDate()}`;

  const siteFilter = siteAttribution.parseStrictProjectFilter(rawQuery);
  const emptySummary = {
    totalGrossRevenueCents: 0,
    totalFuelCostCents: 0,
    totalMaintenanceCents: 0,
    totalServiceCostCents: 0,
    totalTyreBatteryCents: 0,
    totalCcomOutsourceCents: 0,
    totalHydraulicHoseCents: 0,
    totalDriverOtherCents: 0,
    totalOperatingContributionCents: 0,
    totalDieselLitres: 0,
  };

  if (siteFilter.invalid) {
    return {
      year: y,
      month: m,
      periodKey,
      projectId: null,
      projectName: null,
      filterInvalid: true,
      totalAssets: 0,
      sealedCount: 0,
      lastSealedAt: null,
      summary: emptySummary,
      report: [],
    };
  }

  const filterPid = siteFilter.specified ? siteFilter.projectId : null;
  const selectedProject = filterPid != null ? get('SELECT id, code, name FROM projects WHERE id = ?', filterPid) : null;
  const txAssetIds = new Set();
  const noteAsset = (id) => {
    const n = Number(id);
    if (Number.isInteger(n) && n > 0) txAssetIds.add(n);
  };

  const billParams = [y, m];
  const billProjSql = filterPid != null ? ' AND project_id = ?' : '';
  if (filterPid != null) billParams.push(filterPid);

  const billRows = all(`
    SELECT asset_id, asset_code,
           COALESCE(SUM(rental_amount_cents), 0) AS rental_revenue_cents,
           COALESCE(SUM(fuel_cost_cents), 0) AS fuel_recharge_revenue_cents,
           COALESCE(SUM(billable_units), 0) AS total_billable_units,
           rate_basis
      FROM fleet_bills
     WHERE year = ? AND month = ? AND status != 'VOID'${billProjSql}
     GROUP BY asset_id, asset_code
  `, ...billParams);
  const billMap = new Map();
  for (const b of billRows) {
    if (b.asset_id) {
      noteAsset(b.asset_id);
      const prev = billMap.get(b.asset_id);
      if (prev) {
        prev.rental_revenue_cents += Number(b.rental_revenue_cents) || 0;
        prev.fuel_recharge_revenue_cents += Number(b.fuel_recharge_revenue_cents) || 0;
        prev.total_billable_units += Number(b.total_billable_units) || 0;
      } else {
        billMap.set(b.asset_id, {
          ...b,
          rental_revenue_cents: Number(b.rental_revenue_cents) || 0,
          fuel_recharge_revenue_cents: Number(b.fuel_recharge_revenue_cents) || 0,
          total_billable_units: Number(b.total_billable_units) || 0,
        });
      }
    }
    if (b.asset_code && !billMap.has(b.asset_code)) billMap.set(b.asset_code, b);
  }

  // Direct manual vehicle_hiring_revenue entries (scoped by project_id when filtered)
  try {
    const vhrParams = [periodKey];
    const vhrProjSql = filterPid != null ? ' AND project_id = ?' : '';
    if (filterPid != null) vhrParams.push(filterPid);
    const vhrRows = all(`
      SELECT asset_id, ROUND(COALESCE(SUM(total_revenue), 0) * 100) AS rev_cents
        FROM vehicle_hiring_revenue
       WHERE asset_id IS NOT NULL AND month = ?${vhrProjSql}
       GROUP BY asset_id
    `, ...vhrParams);
    for (const vr of vhrRows) {
      if (!vr.rev_cents) continue;
      noteAsset(vr.asset_id);
      const prev = billMap.get(vr.asset_id) || { rental_revenue_cents: 0, fuel_recharge_revenue_cents: 0, total_billable_units: 0 };
      prev.rental_revenue_cents += Number(vr.rev_cents) || 0;
      billMap.set(vr.asset_id, prev);
    }
  } catch (_) {}

  const fuelParams = [periodStart, periodEnd + ' 23:59:59'];
  const fuelProjSql = filterPid != null
    ? ' AND COALESCE(ft.project_id, fi.target_project_id, fi.project_id, fi.source_project_id) = ?'
    : '';
  if (filterPid != null) fuelParams.push(filterPid);

  const fuelRows = all(`
    SELECT fi.asset_id, fi.asset_code,
           COALESCE(SUM(fi.litres), 0) AS fuel_litres,
           COALESCE(SUM(
             CASE
               WHEN COALESCE(fi.total_cost_cents, 0) > 0 THEN fi.total_cost_cents
               WHEN COALESCE(fi.cost_cents, 0) > 0 THEN fi.cost_cents
               WHEN COALESCE(fi.total_price, 0) > 0 THEN ROUND(fi.total_price * 100)
               WHEN COALESCE(fi.fuel_price_cents, fi.price_per_litre_cents, 0) > 0 THEN ROUND(COALESCE(fi.litres, 0) * COALESCE(fi.fuel_price_cents, fi.price_per_litre_cents))
               ELSE ROUND(COALESCE(fi.litres, 0) * COALESCE(fi.unit_price, 0) * 100)
             END
           ), 0) AS fuel_cost_cents
      FROM fuel_issues fi
      LEFT JOIN fuel_tanks ft ON CAST(ft.id AS TEXT) = CAST(COALESCE(fi.source_tank_id, fi.bulk_tank_id) AS TEXT)
     WHERE COALESCE(fi.is_voided, fi.voided, 0) = 0
       AND fi.issue_date >= ? AND fi.issue_date <= ?${fuelProjSql}
     GROUP BY fi.asset_id, fi.asset_code
  `, ...fuelParams);
  const fuelMap = new Map();
  for (const f of fuelRows) {
    if (f.asset_id) {
      noteAsset(f.asset_id);
      const prev = fuelMap.get(f.asset_id);
      if (prev) {
        prev.fuel_litres += Number(f.fuel_litres) || 0;
        prev.fuel_cost_cents += Number(f.fuel_cost_cents) || 0;
      } else {
        fuelMap.set(f.asset_id, {
          ...f,
          fuel_litres: Number(f.fuel_litres) || 0,
          fuel_cost_cents: Number(f.fuel_cost_cents) || 0,
        });
      }
    }
    if (f.asset_code && !fuelMap.has(f.asset_code)) fuelMap.set(f.asset_code, f);
  }

  const maintMap = new Map();
  const ensureMaint = (id) => {
    if (!maintMap.has(id)) {
      maintMap.set(id, { labour_cents: 0, parts_cents: 0, oil_cents: 0, outsource_cents: 0, service_cents: 0, tb_cents: 0, hydraulic_cents: 0, driver_cents: 0 });
    }
    return maintMap.get(id);
  };

  try {
    const jcParams = [periodStart, periodEnd + ' 23:59:59'];
    const jcProjSql = filterPid != null ? ' AND j.project_id = ?' : '';
    if (filterPid != null) jcParams.push(filterPid);

    const maintRows = all(`
      SELECT j.asset_id,
             ROUND(COALESCE(SUM(jc.labour_cost), 0) * 100) AS labour_cents,
             ROUND(COALESCE(SUM(COALESCE(jc.material_cost, 0) + COALESCE(jc.general_cost, 0)), 0) * 100) AS parts_cents,
             ROUND(COALESCE(SUM(jc.oil_cost), 0) * 100) AS oil_cents,
             ROUND(COALESCE(SUM(jc.external_cost), 0) * 100) AS outsource_cents
        FROM job_cards j
        JOIN job_costs jc ON jc.job_id = j.id
       WHERE j.asset_id IS NOT NULL
         AND COALESCE(j.status, '') <> 'REJECTED'
         AND NOT (j.type = 'service' AND EXISTS (
           SELECT 1 FROM service_jobs sj WHERE sj.job_card_id = j.id AND COALESCE(sj.status, 'ACTIVE') <> 'VOIDED'
         ))
         AND COALESCE(j.completed_at, j.closed_at, j.started_at, j.created_at) >= ?
         AND COALESCE(j.completed_at, j.closed_at, j.started_at, j.created_at) <= ?${jcProjSql}
       GROUP BY j.asset_id
    `, ...jcParams);
    for (const mr of maintRows) {
      noteAsset(mr.asset_id);
      const mRow = ensureMaint(mr.asset_id);
      mRow.labour_cents += Number(mr.labour_cents) || 0;
      mRow.parts_cents += Number(mr.parts_cents) || 0;
      mRow.oil_cents += Number(mr.oil_cents) || 0;
      mRow.outsource_cents += Number(mr.outsource_cents) || 0;
    }

    const issParams = [periodStart, periodEnd + ' 23:59:59'];
    const issProjSql = filterPid != null ? ' AND project_id = ?' : '';
    if (filterPid != null) issParams.push(filterPid);

    const issueRows = all(`
      SELECT asset_id,
             ROUND(COALESCE(SUM(qty * COALESCE(unit_price, 0)), 0) * 100) AS issue_parts_cents
        FROM issues
       WHERE asset_id IS NOT NULL
         AND service_id IS NULL
         AND COALESCE(voided, 0) = 0
         AND COALESCE(LOWER(category), '') NOT LIKE '%lubric%'
         AND COALESCE(LOWER(category), '') NOT LIKE '%oil%'
         AND issue_date >= ? AND issue_date <= ?${issProjSql}
       GROUP BY asset_id
    `, ...issParams);
    for (const ir of issueRows) {
      if (ir.issue_parts_cents > 0) noteAsset(ir.asset_id);
      const mRow = ensureMaint(ir.asset_id);
      if (!mRow.parts_cents && ir.issue_parts_cents > 0) {
        mRow.parts_cents = Number(ir.issue_parts_cents) || 0;
      }
    }
  } catch (_) {}

  // Scheduled / Preventive Service records (dedicated stream, zero double-counting with Job Cards)
  try {
    const svcParams = [periodKey];
    const svcProjSql = filterPid != null ? ' AND s.project_id = ?' : '';
    if (filterPid != null) svcParams.push(filterPid);
    const svcRows = all(`
      SELECT s.asset_id,
             ROUND(COALESCE(SUM(CASE WHEN (${SERVICE_COST_SQL}) > 0 THEN (${SERVICE_COST_SQL}) ELSE COALESCE(s.grand_total, 0) END), 0) * 100) AS svc_cents
        FROM service_jobs s
       WHERE s.asset_id IS NOT NULL
         AND COALESCE(s.status, 'ACTIVE') <> 'VOIDED'
         AND substr(s.service_date, 1, 7) = ?${svcProjSql}
       GROUP BY s.asset_id
    `, ...svcParams);
    for (const sr of svcRows) {
      noteAsset(sr.asset_id);
      ensureMaint(sr.asset_id).service_cents += Number(sr.svc_cents) || 0;
    }
  } catch (_) {}

  // Tyre & Battery issues priced directly or via tyre_battery_prices catalog
  try {
    const tbParams = [periodKey];
    const tbProjSql = filterPid != null ? ' AND i.project_id = ?' : '';
    if (filterPid != null) tbParams.push(filterPid);
    const tbRows = all(`
      SELECT i.asset_id,
             ROUND(COALESCE(SUM(COALESCE(i.qty, 0) * COALESCE(i.unit_price, p.unit_price, 0)), 0) * 100) AS tb_cents
        FROM tyre_battery_issues i
        LEFT JOIN tyre_battery_prices p ON p.kind = i.kind AND p.category_norm = i.category_norm
       WHERE i.asset_id IS NOT NULL
         AND substr(i.issue_date, 1, 7) = ?${tbProjSql}
       GROUP BY i.asset_id
    `, ...tbParams);
    for (const tr of tbRows) {
      noteAsset(tr.asset_id);
      ensureMaint(tr.asset_id).tb_cents += Number(tr.tb_cents) || 0;
    }
  } catch (_) {}

  // CCOM outsourcing invoices not yet folded into parent job_costs.external_cost
  try {
    const outParams = [periodKey];
    const outProjSql = filterPid != null ? ' AND r.project_id = ?' : '';
    if (filterPid != null) outParams.push(filterPid);
    const outRows = all(`
      SELECT r.asset_id,
             ROUND(COALESCE(SUM(l.amount), 0) * 100) AS out_cents
        FROM outsourcing_cost_links l
        JOIN outsourcing_requests r ON r.id = l.request_id
       WHERE r.asset_id IS NOT NULL
         AND COALESCE(l.posted_to_parent, 0) = 0
         AND substr(COALESCE(l.invoice_date, l.created_at), 1, 7) = ?${outProjSql}
       GROUP BY r.asset_id
    `, ...outParams);
    for (const orow of outRows) {
      noteAsset(orow.asset_id);
      ensureMaint(orow.asset_id).outsource_cents += Number(orow.out_cents) || 0;
    }
  } catch (_) {}

  // Driver wage & other vehicle costs
  try {
    const drvParams = [periodKey];
    const drvProjSql = filterPid != null ? ' AND project_id = ?' : '';
    if (filterPid != null) drvParams.push(filterPid);
    const drvRows = all(`
      SELECT asset_id,
             ROUND(COALESCE(SUM(amount), 0) * 100) AS drv_cents
        FROM vehicle_driver_other_costs
       WHERE asset_id IS NOT NULL
         AND month = ?${drvProjSql}
       GROUP BY asset_id
    `, ...drvParams);
    for (const dr of drvRows) {
      noteAsset(dr.asset_id);
      ensureMaint(dr.asset_id).driver_cents += Number(dr.drv_cents) || 0;
    }
  } catch (_) {}

  // Finance-verified Hydraulic Hose Shop internal costs (strictly filtered by W1ProjectID when project filter is active)
  try {
    const config = require('../config');
    if (config.hydraulicEnabled) {
      const hydBridge = require('../hydraulic/assetBridge');
      const hydMap = hydBridge.getFleetHydraulicCostMap(periodKey, { projectId: filterPid });
      for (const [aid, entry] of hydMap.entries()) {
        if (entry && entry.verified_total > 0) {
          noteAsset(aid);
          ensureMaint(aid).hydraulic_cents += Math.round(Number(entry.verified_total) * 100);
        }
      }
    }
  } catch (_) {}

  // Build asset list: when filtered by site, include ONLY assets currently assigned to that site
  // PLUS historical/transferred-out assets that incurred transactions at that site during this period.
  const assetConditions = [];
  const assetParams = [];

  if (assetCode) {
    assetConditions.push('(UPPER(a.ec_code) LIKE UPPER(?) OR UPPER(a.registration) LIKE UPPER(?) OR UPPER(a.code) LIKE UPPER(?))');
    assetParams.push(`%${assetCode}%`, `%${assetCode}%`, `%${assetCode}%`);
  }
  if (filterPid != null) {
    const txIds = [...txAssetIds];
    if (txIds.length > 0) {
      const marks = txIds.map(() => '?').join(',');
      assetConditions.push(`(a.current_project_id = ? OR a.id IN (${marks}))`);
      assetParams.push(filterPid, ...txIds);
    } else {
      assetConditions.push('a.current_project_id = ?');
      assetParams.push(filterPid);
    }
  }

  const assetWhere = assetConditions.length ? `WHERE ${assetConditions.join(' AND ')}` : '';
  const assets = all(`
    SELECT a.id, a.ec_code, a.code, a.registration, a.brand, a.type, COALESCE(a.ownership, 'OWNED') AS ownership, a.home_project_id, a.current_project_id,
           hp.name AS home_project_name, cp.name AS current_project_name
      FROM assets a
      LEFT JOIN projects hp ON hp.id = a.home_project_id
      LEFT JOIN projects cp ON cp.id = a.current_project_id
     ${assetWhere}
     ORDER BY COALESCE(a.ec_code, a.code) ASC
  `, ...assetParams);

  const report = assets.map((a) => {
    const b = billMap.get(a.id) || (a.ec_code && billMap.get(a.ec_code)) || (a.code && billMap.get(a.code)) || { rental_revenue_cents: 0, fuel_recharge_revenue_cents: 0, total_billable_units: 0 };
    const f = fuelMap.get(a.id) || (a.ec_code && fuelMap.get(a.ec_code)) || (a.code && fuelMap.get(a.code)) || { fuel_litres: 0, fuel_cost_cents: 0 };
    const mt = maintMap.get(a.id) || { labour_cents: 0, parts_cents: 0, oil_cents: 0, outsource_cents: 0, service_cents: 0, tb_cents: 0, hydraulic_cents: 0, driver_cents: 0 };

    const rentalRev = Number(b.rental_revenue_cents) || 0;
    const fuelRev = Number(b.fuel_recharge_revenue_cents) || 0;
    const grossRev = rentalRev + fuelRev;

    const fuelCost = Number(f.fuel_cost_cents) || 0;
    const labourCost = Number(mt.labour_cents) || 0;
    const partsCost = Number(mt.parts_cents) || 0;
    const oilCost = Number(mt.oil_cents) || 0;
    const ccomCost = Number(mt.outsource_cents) || 0;
    const serviceCost = Number(mt.service_cents) || 0;
    const tbCost = Number(mt.tb_cents) || 0;
    const hydraulicCost = Number(mt.hydraulic_cents) || 0;
    const driverCost = Number(mt.driver_cents) || 0;
    const totalMaintCost = labourCost + partsCost + oilCost + ccomCost + serviceCost + tbCost + hydraulicCost;

    const totalDirectCost = fuelCost + totalMaintCost + driverCost;
    const operatingContribution = grossRev - totalDirectCost;
    const marginPct = grossRev > 0 ? ((operatingContribution / grossRev) * 100).toFixed(1) : 'N/A';
    const assetCodeVal = a.ec_code || a.code || a.registration || `AST-${a.id}`;
    const isCurrentAtFilterSite = filterPid == null ? true : Number(a.current_project_id || 0) === filterPid;
    const siteAssignmentStatus = filterPid == null ? 'ALL' : (isCurrentAtFilterSite ? 'CURRENT' : 'TRANSFERRED_OUT');

    return {
      assetId: a.id,
      assetCode: assetCodeVal,
      registration: a.registration,
      assetType: a.type,
      ownership: a.ownership,
      projectId: filterPid != null ? filterPid : (a.current_project_id || a.home_project_id || null),
      projectName: filterPid != null
        ? (selectedProject ? selectedProject.name : `Project #${filterPid}`)
        : (a.current_project_name || a.home_project_name || 'Central Workshop'),
      currentProjectId: a.current_project_id || null,
      currentProjectName: a.current_project_name || a.home_project_name || 'Unassigned',
      siteAssignmentStatus,
      isTransferredOut: siteAssignmentStatus === 'TRANSFERRED_OUT',
      periodKey,
      billableUnits: b.total_billable_units,
      rentalRevenueCents: rentalRev,
      fuelRechargeRevenueCents: fuelRev,
      grossRevenueCents: grossRev,
      fuelLitres: Number(f.fuel_litres) || 0,
      fuelCostCents: fuelCost,
      maintenanceLabourCents: labourCost,
      maintenancePartsCents: partsCost,
      maintenanceOilCents: oilCost,
      serviceCostCents: serviceCost,
      ccomOutsourceCents: ccomCost,
      tyreBatteryCostCents: tbCost,
      hydraulicHoseCostCents: hydraulicCost,
      driverOtherCostCents: driverCost,
      totalMaintenanceCents: totalMaintCost,
      totalDirectCostCents: totalDirectCost,
      operatingContributionCents: operatingContribution,
      marginPct,
    };
  });

  let sealedCount = 0;
  let lastSealedAt = null;
  try {
    const sRow = get(
      'SELECT COUNT(*) AS c, MAX(sealed_at) AS last_at FROM fleet_monthly_snapshots WHERE year = ? AND month = ? AND is_sealed = 1',
      y, m
    );
    if (sRow) {
      sealedCount = Number(sRow.c) || 0;
      lastSealedAt = sRow.last_at || null;
    }
  } catch (_) {}

  const summary = {
    totalGrossRevenueCents: report.reduce((sum, r) => sum + r.grossRevenueCents, 0),
    totalFuelCostCents: report.reduce((sum, r) => sum + r.fuelCostCents, 0),
    totalMaintenanceCents: report.reduce((sum, r) => sum + r.totalMaintenanceCents, 0),
    totalServiceCostCents: report.reduce((sum, r) => sum + (r.serviceCostCents || 0), 0),
    totalTyreBatteryCents: report.reduce((sum, r) => sum + r.tyreBatteryCostCents, 0),
    totalCcomOutsourceCents: report.reduce((sum, r) => sum + r.ccomOutsourceCents, 0),
    totalHydraulicHoseCents: report.reduce((sum, r) => sum + (r.hydraulicHoseCostCents || 0), 0),
    totalDriverOtherCents: report.reduce((sum, r) => sum + r.driverOtherCostCents, 0),
    totalOperatingContributionCents: report.reduce((sum, r) => sum + r.operatingContributionCents, 0),
    totalDieselLitres: report.reduce((sum, r) => sum + r.fuelLitres, 0),
  };

  return {
    year: y,
    month: m,
    periodKey,
    projectId: filterPid,
    projectName: selectedProject ? selectedProject.name : null,
    totalAssets: report.length,
    currentAssetsCount: report.filter((r) => !r.isTransferredOut).length,
    transferredOutAssetsCount: report.filter((r) => r.isTransferredOut).length,
    sealedCount,
    lastSealedAt,
    summary,
    report,
  };
}

function scopedFinanceQuery(req) {
  const q = { ...(req.query || {}) };
  const sf = siteAttribution.parseStrictProjectFilter(q);
  if (!sf.specified && req.user && !req.user.isAllSitesMode && req.user.activeProjectId) {
    q.project_id = req.user.activeProjectId;
  }
  return q;
}

router.get('/vehicle-profitability', requireAuth, requireCap('fleet.profitability.view'), asyncHandler(async (req, res) => {
  if (batchAPg.isPg()) return res.json(await batchAPg.computeVehicleProfitabilityPg(req.user, req.query || {}));
  res.json(computeVehicleProfitability(scopedFinanceQuery(req)));
}));

router.get('/vehicle-profitability.xlsx', requireAuth, requireCap('fleet.profitability.view'), asyncHandler(async (req, res) => {
  const data = batchAPg.isPg()
    ? await batchAPg.computeVehicleProfitabilityPg(req.user, req.query || {})
    : computeVehicleProfitability(scopedFinanceQuery(req));
  const toRs = (cents) => Math.round(Number(cents || 0)) / 100;

  const detailColumns = [
    { header: 'Vehicle Code', key: 'asset_code', width: 16 },
    { header: 'Registration', key: 'registration', width: 16 },
    { header: 'Type', key: 'asset_type', width: 18 },
    { header: 'Ownership', key: 'ownership', width: 12 },
    { header: 'Site', key: 'project_name', width: 24 },
    { header: 'Billable Units', key: 'billable_units', width: 14 },
    { header: 'Rental Revenue (LKR)', key: 'rental_revenue', width: 20 },
    { header: 'Fuel Recharge (LKR)', key: 'fuel_recharge', width: 20 },
    { header: 'Gross Revenue (LKR)', key: 'gross_revenue', width: 20 },
    { header: 'Diesel Litres', key: 'diesel_litres', width: 14 },
    { header: 'Diesel Cost (LKR)', key: 'diesel_cost', width: 18 },
    { header: 'Labour (LKR)', key: 'labour_cost', width: 16 },
    { header: 'Parts (LKR)', key: 'parts_cost', width: 16 },
    { header: 'Oil (LKR)', key: 'oil_cost', width: 14 },
    { header: 'Tyre & Battery (LKR)', key: 'tb_cost', width: 18 },
    { header: 'C.COM Outsourcing (LKR)', key: 'ccom_cost', width: 20 },
    { header: 'Hydraulic Hose Shop (LKR)', key: 'hydraulic_cost', width: 22 },
    { header: 'Driver / Other (LKR)', key: 'driver_cost', width: 18 },
    { header: 'Total Direct Costs (LKR)', key: 'total_direct_cost', width: 22 },
    { header: 'Operating Contribution (LKR)', key: 'operating_contribution', width: 24 },
    { header: 'Margin (%)', key: 'margin_pct', width: 12 },
  ];

  const detailRows = data.report.map((r) => ({
    asset_code: r.assetCode || '',
    registration: r.registration || '',
    asset_type: r.assetType || '',
    ownership: r.ownership || 'OWNED',
    project_name: r.projectName || '',
    billable_units: Number(r.billableUnits || 0),
    rental_revenue: toRs(r.rentalRevenueCents),
    fuel_recharge: toRs(r.fuelRechargeRevenueCents),
    gross_revenue: toRs(r.grossRevenueCents),
    diesel_litres: Number(r.fuelLitres || 0),
    diesel_cost: toRs(r.fuelCostCents),
    labour_cost: toRs(r.maintenanceLabourCents),
    parts_cost: toRs(r.maintenancePartsCents),
    oil_cost: toRs(r.maintenanceOilCents),
    tb_cost: toRs(r.tyreBatteryCostCents),
    ccom_cost: toRs(r.ccomOutsourceCents),
    hydraulic_cost: toRs(r.hydraulicHoseCostCents),
    driver_cost: toRs(r.driverOtherCostCents),
    total_direct_cost: toRs(r.totalDirectCostCents),
    operating_contribution: toRs(r.operatingContributionCents),
    margin_pct: r.marginPct,
  }));

  const s = data.summary;
  const summaryColumns = [
    { header: 'Metric', key: 'metric', width: 30 },
    { header: 'Value', key: 'value', width: 24 },
  ];
  const summaryRows = [
    { metric: 'Period', value: data.periodKey },
    { metric: 'Total Assets', value: data.totalAssets },
    { metric: 'Sealed Snapshots', value: data.sealedCount },
    { metric: 'Gross Revenue (LKR)', value: toRs(s.totalGrossRevenueCents) },
    { metric: 'Diesel Litres Issued', value: Number(s.totalDieselLitres || 0) },
    { metric: 'Diesel Cost (LKR)', value: toRs(s.totalFuelCostCents) },
    { metric: 'Workshop Maintenance Total (LKR)', value: toRs(s.totalMaintenanceCents) },
    { metric: 'Hydraulic Hose Shop Verified (LKR)', value: toRs(s.totalHydraulicHoseCents) },
    { metric: 'Tyre & Battery (LKR)', value: toRs(s.totalTyreBatteryCents) },
    { metric: 'Driver / Other (LKR)', value: toRs(s.totalDriverOtherCents) },
    { metric: 'Operating Contribution (LKR)', value: toRs(s.totalOperatingContributionCents) },
  ];

  await sendXlsx(res, `fleet-profitability-${data.periodKey}.xlsx`, [
    { name: 'Vehicle Profitability', columns: detailColumns, rows: detailRows },
    { name: 'Summary', columns: summaryColumns, rows: summaryRows },
  ]);
}));

router.post('/seal-period', requireAuth, requireCap('finance.period.close'), asyncHandler(async (req, res) => {
  const { year, month } = req.body;
  if (!year || !month) return res.status(400).json({ error: 'year and month are required' });

  const y = Number(year);
  const m = Number(month);
  if (!Number.isInteger(y) || !Number.isInteger(m) || m < 1 || m > 12) {
    return res.status(400).json({ error: 'Valid numeric year and month (1-12) are required' });
  }
  const periodKey = `${y}-${String(m).padStart(2, '0')}`;
  const actorId = req.user ? req.user.id : 1;

  if (batchAPg.isPg()) {
    const { coreDb } = require('../db/runtime');
    const authRepo = require('../db/repos/authRepo');
    const core = coreDb();
    const data = await batchAPg.computeVehicleProfitabilityPg(req.user, { year: y, month: m });
    const rows = Array.isArray(data?.report) ? data.report : [];
    const activeRows = rows.filter((r) => (r.grossRevenueCents || 0) !== 0 || (r.totalDirectCostCents || 0) !== 0 || (r.fuelLitres || 0) > 0);
    const nowIso = new Date().toISOString();
    let sealedCount = 0;
    await core.withTransaction(async (txDb) => {
      for (const r of activeRows) {
        const snapId = `snap-${periodKey}-${r.assetId}`;
        await txDb.run(
          `INSERT INTO core.fleet_monthly_snapshots (
             id, asset_id, asset_code, year, month, period_key,
             rental_revenue_cents, fuel_recharge_revenue_cents, fuel_cost_cents,
             maintenance_labour_cents, maintenance_parts_cents, maintenance_oil_cents,
             ccom_outsourcing_cents, driver_wage_cents, operating_contribution_cents,
             full_cost_result_cents, diesel_litres, is_sealed, sealed_at, sealed_by, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, TRUE, ?, ?, NOW())
           ON CONFLICT (asset_id, year, month) DO UPDATE SET
             asset_code = EXCLUDED.asset_code,
             rental_revenue_cents = EXCLUDED.rental_revenue_cents,
             fuel_recharge_revenue_cents = EXCLUDED.fuel_recharge_revenue_cents,
             fuel_cost_cents = EXCLUDED.fuel_cost_cents,
             maintenance_labour_cents = EXCLUDED.maintenance_labour_cents,
             maintenance_parts_cents = EXCLUDED.maintenance_parts_cents,
             maintenance_oil_cents = EXCLUDED.maintenance_oil_cents,
             ccom_outsourcing_cents = EXCLUDED.ccom_outsourcing_cents,
             driver_wage_cents = EXCLUDED.driver_wage_cents,
             operating_contribution_cents = EXCLUDED.operating_contribution_cents,
             full_cost_result_cents = EXCLUDED.full_cost_result_cents,
             diesel_litres = EXCLUDED.diesel_litres,
             is_sealed = TRUE, sealed_at = EXCLUDED.sealed_at, sealed_by = EXCLUDED.sealed_by, updated_at = NOW()`,
          [
            snapId, r.assetId, r.assetCode || String(r.assetId), y, m, periodKey,
            Math.round(r.rentalRevenueCents || 0), Math.round(r.fuelRechargeRevenueCents || 0), Math.round(r.fuelCostCents || 0),
            Math.round(r.maintenanceLabourCents || 0), Math.round((r.maintenancePartsCents || 0) + (r.tyreBatteryCostCents || 0)), Math.round(r.maintenanceOilCents || 0),
            Math.round(r.ccomOutsourceCents || 0), Math.round(r.driverOtherCostCents || 0),
            Math.round(r.operatingContributionCents || 0), Math.round(r.operatingContributionCents || 0),
            Number(r.fuelLitres || 0), nowIso, actorId,
          ]
        );
        sealedCount++;
      }
    });
    await authRepo.auditAsync({ userId: actorId, entity: 'fleet_monthly_snapshots', entityId: null, action: 'seal_period', after: { periodKey, sealedCount } }).catch(() => {});
    return res.json({ ok: true, periodKey, sealedCount, summary: data?.summary || {} });
  }

  const { report, summary } = computeVehicleProfitability({ year: y, month: m });
  const activeRows = report.filter((r) => r.grossRevenueCents !== 0 || r.totalDirectCostCents !== 0 || r.fuelLitres > 0);
  let sealedCount = 0;

  try {
    tx(() => {
      for (const r of activeRows) {
        const snapId = `snap-${periodKey}-${r.assetId}`;
        run(`
          INSERT INTO fleet_monthly_snapshots (
            id, asset_id, asset_code, year, month, period_key,
            rental_revenue_cents, fuel_recharge_revenue_cents, fuel_cost_cents,
            maintenance_labour_cents, maintenance_parts_cents, maintenance_oil_cents,
            ccom_outsourcing_cents, driver_wage_cents, operating_contribution_cents,
            full_cost_result_cents, diesel_litres, is_sealed, sealed_at, sealed_by, updated_at
          ) VALUES (
            ?, ?, ?, ?, ?, ?,
            ?, ?, ?,
            ?, ?, ?,
            ?, ?, ?,
            ?, ?, 1, datetime('now'), ?, datetime('now')
          )
          ON CONFLICT(asset_id, year, month) DO UPDATE SET
            asset_code = excluded.asset_code,
            rental_revenue_cents = excluded.rental_revenue_cents,
            fuel_recharge_revenue_cents = excluded.fuel_recharge_revenue_cents,
            fuel_cost_cents = excluded.fuel_cost_cents,
            maintenance_labour_cents = excluded.maintenance_labour_cents,
            maintenance_parts_cents = excluded.maintenance_parts_cents,
            maintenance_oil_cents = excluded.maintenance_oil_cents,
            ccom_outsourcing_cents = excluded.ccom_outsourcing_cents,
            driver_wage_cents = excluded.driver_wage_cents,
            operating_contribution_cents = excluded.operating_contribution_cents,
            full_cost_result_cents = excluded.full_cost_result_cents,
            diesel_litres = excluded.diesel_litres,
            is_sealed = 1,
            sealed_at = datetime('now'),
            sealed_by = excluded.sealed_by,
            updated_at = datetime('now')
        `,
          snapId, r.assetId, r.assetCode, y, m, periodKey,
          r.rentalRevenueCents, r.fuelRechargeRevenueCents, r.fuelCostCents,
          r.maintenanceLabourCents, r.maintenancePartsCents + r.tyreBatteryCostCents, r.maintenanceOilCents,
          r.ccomOutsourceCents, r.driverOtherCostCents, r.operatingContributionCents,
          r.operatingContributionCents, r.fuelLitres, actorId
        );
        sealedCount++;
      }
    });
  } catch (e) {
    console.warn('[fleet_finance] Snapshot persistence skipped:', e.message);
  }

  audit.record({
    userId: actorId,
    entity: 'fleet_monthly_snapshots',
    entityId: null,
    action: 'seal_period',
    after: { year: y, month: m, periodKey, sealedCount, summary },
  });
  res.json({ success: true, periodKey, sealedCount, sealedBy: actorId, sealedAt: new Date().toISOString() });
}));

module.exports = router;
module.exports.computeVehicleProfitability = computeVehicleProfitability;
