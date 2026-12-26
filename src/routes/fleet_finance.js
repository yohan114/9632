'use strict';

/**
 * Fleet Financial Reporting & Vehicle Profitability Routes (PostgreSQL 16+).
 *
 * Mounts at /api/fleet/finance
 */

const express = require('express');
const router = express.Router();

const { coreDb } = require('../db/runtime');
const authRepo = require('../db/repos/authRepo');
const batchAPg = require('../db/repos/batchAPostgres');
const { requireAuth, requireCap } = require('../lib/auth');
const { asyncHandler } = require('../lib/http');
const { sendXlsx } = require('../lib/export');

router.get('/vehicle-profitability', requireAuth, requireCap('fleet.profitability.view'), asyncHandler(async (req, res) => {
  res.json(await batchAPg.computeVehicleProfitabilityPg(req.user, req.query || {}));
}));

router.get('/vehicle-profitability.xlsx', requireAuth, requireCap('fleet.profitability.view'), asyncHandler(async (req, res) => {
  const data = await batchAPg.computeVehicleProfitabilityPg(req.user, req.query || {});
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
  res.json({ ok: true, periodKey, sealedCount, summary: data?.summary || {} });
}));

module.exports = router;
