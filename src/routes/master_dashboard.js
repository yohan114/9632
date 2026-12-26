'use strict';

/**
 * Consolidated Master Dashboard API Routes (Plan V2)
 *
 * Mounts at /api/master-dashboard
 * Provides unified executive KPIs spanning Operations, Fuel, Hire Billing, and Stores.
 */

const express = require('express');
const path = require('path');
const router = express.Router();

const { get, all } = require('../db');
const { clientName } = require('../db/adapter');
const dashboardPg = require('../db/repos/dashboardPostgres');
const { requireAuth, requireCap } = require('../lib/auth');
const { asyncHandler, toInt } = require('../lib/http');
const { sendXlsx } = require('../lib/export');
const jobstate = require('../lib/jobstate');
const audit = require('../lib/audit');
const backup = require('../lib/backup');
const config = require('../config');

router.get('/summary', requireAuth, requireCap('master_dashboard.view'), asyncHandler(async (req, res) => {
  if (clientName === 'postgres') return res.json(await dashboardPg.getMasterSummary(req.user));
  const today = new Date().toISOString().slice(0, 10);
  const monthStart = today.slice(0, 7) + '-01';
  const y = new Date().getFullYear();
  const m = new Date().getMonth() + 1;

  // 1. Fleet count
  const assetCounts = get(`
    SELECT COUNT(*) AS total_assets,
           SUM(CASE WHEN in_register = 1 THEN 1 ELSE 0 END) AS registered_assets,
           SUM(CASE WHEN UPPER(status) = 'ACTIVE' OR status IS NULL THEN 1 ELSE 0 END) AS active_assets
      FROM assets
  `) || { total_assets: 0, registered_assets: 0, active_assets: 0 };

  // 2. Open job cards
  let openJobs = 0;
  try {
    // The one definition of an open card (src/lib/jobstate.js): a partly closed card has released
    // the vehicle and is not open, as on every other dashboard.
    const jobRow = get(`SELECT COUNT(*) AS count FROM job_cards WHERE ${jobstate.openSql()}`);
    openJobs = jobRow ? jobRow.count : 0;
  } catch (e) { console.warn('[master_dashboard] openJobs check failed:', e.message); }

  // 3. Fuel issues today and this month
  const todayFuel = get(`
    SELECT COUNT(*) AS count, COALESCE(SUM(litres), 0) AS litres, COALESCE(SUM(total_cost_cents), 0) AS cost_cents
      FROM fuel_issues
     WHERE is_voided = 0 AND issue_date >= ?
  `, today) || { count: 0, litres: 0, cost_cents: 0 };

  const monthFuel = get(`
    SELECT COUNT(*) AS count, COALESCE(SUM(litres), 0) AS litres, COALESCE(SUM(total_cost_cents), 0) AS cost_cents
      FROM fuel_issues
     WHERE is_voided = 0 AND issue_date >= ?
  `, monthStart) || { count: 0, litres: 0, cost_cents: 0 };

  // 4. Finalised / active rental revenue this month
  const monthBilling = get(`
    SELECT COUNT(*) AS bills_count,
           COALESCE(SUM(rental_amount_cents), 0) AS rental_revenue_cents,
           COALESCE(SUM(fuel_cost_cents), 0) AS fuel_recharge_revenue_cents,
           COALESCE(SUM(grand_total_cents), 0) AS grand_total_cents
      FROM fleet_bills
     WHERE year = ? AND month = ? AND status != 'VOID'
  `, y, m) || { bills_count: 0, rental_revenue_cents: 0, fuel_recharge_revenue_cents: 0, grand_total_cents: 0 };

  // 5. Bulk tanks alert (low stock < 20% capacity)
  const lowTanks = all(`
    SELECT id, code, name, capacity_litres, current_litres,
           ROUND((current_litres / MAX(1, capacity_litres)) * 100, 1) AS pct_full
      FROM fuel_tanks
     WHERE active = 1 AND capacity_litres > 0 AND (current_litres / capacity_litres) < 0.20
     ORDER BY pct_full ASC
  `);

  // 6. Pending approvals count
  let pendingCorrections = 0;
  try {
    const pRow = get("SELECT COUNT(*) AS count FROM fuel_corrections WHERE status = 'PENDING'");
    pendingCorrections = pRow ? pRow.count : 0;
  } catch (e) { console.warn('[master_dashboard] pendingCorrections check failed:', e.message); }

  // 7. Data completeness & hygiene indicators
  const dataHealth = {
    unpricedStoreIssues: 0,
    overdueOpenMrns: 0,
    unresolvedAssetAliases: 0,
    latestFuelTariffDate: null,
    staleFuelTariffDays: null,
    missingVehicleDocVersions: 0,
  };
  try {
    const r = get("SELECT COUNT(*) AS c FROM issues WHERE (unit_price IS NULL OR unit_price <= 0) AND COALESCE(voided, 0) = 0");
    dataHealth.unpricedStoreIssues = r ? Number(r.c) || 0 : 0;
  } catch (_) {}
  try {
    const r = get("SELECT COUNT(*) AS c FROM mrn WHERE status IN ('open','pending','approved','ordered') AND req_date < date('now', '-30 days')");
    dataHealth.overdueOpenMrns = r ? Number(r.c) || 0 : 0;
  } catch (_) {}
  try {
    const r = get("SELECT COUNT(*) AS c FROM asset_aliases WHERE resolved = 0");
    dataHealth.unresolvedAssetAliases = r ? Number(r.c) || 0 : 0;
  } catch (_) {}
  try {
    const r = get("SELECT MAX(effective_date) AS d FROM fuel_prices");
    const d = r && r.d ? String(r.d).slice(0, 10) : null;
    dataHealth.latestFuelTariffDate = d;
    if (d && /^\d{4}-\d{2}-\d{2}$/.test(d)) {
      const diffMs = Date.parse(today + 'T00:00:00Z') - Date.parse(d + 'T00:00:00Z');
      dataHealth.staleFuelTariffDays = Math.max(0, Math.round(diffMs / 86400000));
    }
  } catch (_) {}
  try {
    const r = get("SELECT COUNT(*) AS c FROM vehicle_documents WHERE is_required = 1 AND is_exempt = 0 AND current_version_id IS NULL");
    dataHealth.missingVehicleDocVersions = r ? Number(r.c) || 0 : 0;
  } catch (_) {}

  const grossRev = (Number(monthBilling.rental_revenue_cents) || 0) + (Number(monthBilling.fuel_recharge_revenue_cents) || 0);
  const fuelCost = Number(monthFuel.cost_cents) || 0;
  const contribution = grossRev - fuelCost;

  // 8. Integrated Hydraulic Hose Shop executive KPIs (server-side RBAC gated)
  let hydraulicSummary = null;
  try {
    if (config.hydraulicEnabled) {
      const { hasCap } = require('../lib/auth');
      const permissions = require('../lib/permissions');
      const isAdm = req.user && Array.isArray(req.user.roles) && req.user.roles.includes('admin');
      const canHyd = isAdm || permissions.reaches(req.user, 'hydraulic', 'view') || hasCap(req.user, 'hydraulic.view') || hasCap(req.user, 'hydraulic.report.operational');
      if (canHyd) {
        const hydBridge = require('../hydraulic/assetBridge');
        hydraulicSummary = hydBridge.getExecutiveSummary({ month: `${y}-${String(m).padStart(2, '0')}` });
      }
    }
  } catch (e) { console.warn('[master_dashboard] hydraulic summary skipped:', e.message); }

  res.json({
    date: today,
    monthKey: `${y}-${String(m).padStart(2, '0')}`,
    fleet: {
      total: assetCounts.total_assets,
      active: assetCounts.active_assets,
      openJobCards: openJobs,
    },
    fuel: {
      todayLitres: todayFuel.litres,
      todayCostCents: todayFuel.cost_cents,
      todayIssuesCount: todayFuel.count,
      monthLitres: monthFuel.litres,
      monthCostCents: monthFuel.cost_cents,
      monthIssuesCount: monthFuel.count,
      lowStockTanks: lowTanks,
      pendingCorrections,
    },
    billing: {
      finalBillsCount: monthBilling.bills_count,
      rentalRevenueCents: monthBilling.rental_revenue_cents,
      fuelRechargeRevenueCents: monthBilling.fuel_recharge_revenue_cents,
      grandTotalCents: monthBilling.grand_total_cents,
      operatingContributionCents: contribution,
    },
    hydraulic: hydraulicSummary,
    dataHealth,
  });
}));

router.get('/cutover-status', requireAuth, asyncHandler(async (req, res) => {
  if (!req.user || !req.user.roles || !req.user.roles.includes('admin')) {
    return res.status(403).json({ error: 'Only System Administrators can inspect legacy cutover parity' });
  }
  if (clientName === 'postgres') {
    const { coreDb, workshopDb } = require('../db/runtime');
    const core = coreDb();
    const ws = await workshopDb(req.user);
    const [schemaRows, counts] = await Promise.all([
      core.all(`
        SELECT table_schema, COUNT(*)::int AS tables
          FROM information_schema.tables
         WHERE table_type = 'BASE TABLE'
           AND table_schema NOT IN ('pg_catalog', 'information_schema')
         GROUP BY table_schema
         ORDER BY table_schema
      `),
      core.get(`
        SELECT (SELECT COUNT(*)::int FROM core.users) AS users,
               (SELECT COUNT(*)::int FROM core.assets) AS assets,
               (SELECT COUNT(*)::int FROM core.workshops) AS workshops,
               (SELECT COUNT(*)::int FROM "${ws.schema}".job_cards) AS job_cards
      `).catch(() => ({})),
    ]);
    return res.json({
      mode: 'postgres',
      legacy_cutover_required: false,
      parity_status: 'postgresql_primary',
      schemas: schemaRows,
      counts: counts || {},
      checked_at: new Date().toISOString(),
    });
  }
  const { getCutoverParityReport } = require('../../scripts/sync_all_live_data');
  const report = getCutoverParityReport({ mergedPath: config.dbPath });
  res.json(report);
}));

router.post('/sync-live', requireAuth, asyncHandler(async (req, res) => {
  if (!req.user || !req.user.roles || !req.user.roles.includes('admin')) {
    return res.status(403).json({ error: 'Only System Administrators can trigger a live database delta sync' });
  }
  if (clientName === 'postgres') {
    if (req.body && req.body.dryRun) {
      return res.json({
        ok: true,
        dryRun: true,
        mode: 'postgres',
        message: 'WorkshopOne is running natively on PostgreSQL; legacy SQLite live delta sync is not needed.',
      });
    }
    return res.status(409).json({
      error: 'Legacy SQLite live delta sync is disabled in PostgreSQL mode. PostgreSQL is the primary database.',
      mode: 'postgres',
    });
  }
  const { runLiveDeltaSync, getCutoverParityReport } = require('../../scripts/sync_all_live_data');
  if (req.body && req.body.dryRun) {
    return res.json({ ok: true, dryRun: true, parity: getCutoverParityReport({ mergedPath: config.dbPath }) });
  }

  let preSyncBackup = null;
  try {
    const snapPath = await backup.snapshot();
    preSyncBackup = snapPath ? path.basename(String(snapPath)) : null;
  } catch (err) {
    return res.status(500).json({ error: `Pre-sync safety backup failed; sync aborted: ${err.message}` });
  }

  const stats = runLiveDeltaSync({ quiet: true, mergedPath: config.dbPath });
  audit.record({
    userId: req.user.id,
    entity: 'system_sync',
    action: 'live_delta_sync',
    after: { stats, preSyncBackup },
  });
  try {
    const emitter = require('../lib/emitter');
    emitter.emit('data_changed', { type: 'live_sync', stats });
  } catch (_) {}
  res.json({ ok: true, stats, preSyncBackup, syncedAt: new Date().toISOString() });
}));

router.get('/data-hygiene.xlsx', requireAuth, requireCap('master_dashboard.view'), asyncHandler(async (req, res) => {
  const today = new Date().toISOString().slice(0, 10);

  let unpricedIssues = [];
  let overdueMrns = [];
  let unresolvedAliases = [];
  let missingDocs = [];

  if (clientName === 'postgres') {
    const { coreDb, workshopDb } = require('../db/runtime');
    const core = coreDb();
    const ws = await workshopDb(req.user);
    const s = ws.schema;
    [unpricedIssues, overdueMrns, unresolvedAliases, missingDocs] = await Promise.all([
      ws.all(`
        SELECT i.id, CAST(i.issue_date AS TEXT) AS issue_date, i.min_no,
               COALESCE(a.code, '') AS asset_code,
               COALESCE(j.job_no, '') AS job_no,
               i.description, i.qty::double precision AS qty, i.unit, i.category, i.issued_by
          FROM ${s}.issues i
          LEFT JOIN core.assets a ON a.id = i.asset_id
          LEFT JOIN ${s}.job_cards j ON j.id = i.job_id
         WHERE (i.unit_price IS NULL OR i.unit_price <= 0)
           AND COALESCE(i.voided, FALSE) = FALSE
         ORDER BY i.issue_date DESC, i.id DESC
         LIMIT 5000
      `),
      ws.all(`
        SELECT m.id, m.mrn_no, CAST(m.req_date AS TEXT) AS req_date, m.status,
               (CURRENT_DATE - CAST(m.req_date AS DATE))::int AS age_days,
               COALESCE(a.code, '') AS asset_code,
               m.purpose, m.requested_by,
               (SELECT COUNT(*)::int FROM ${s}.mrn_lines ml WHERE ml.mrn_id = m.id) AS line_count,
               (SELECT ROUND(COALESCE(SUM(ml.qty), 0)::numeric, 2)::double precision FROM ${s}.mrn_lines ml WHERE ml.mrn_id = m.id AND COALESCE(ml.is_cancelled, FALSE) = FALSE) AS qty_req,
               (SELECT ROUND(COALESCE(SUM(ml.qty_received), 0)::numeric, 2)::double precision FROM ${s}.mrn_lines ml WHERE ml.mrn_id = m.id AND COALESCE(ml.is_cancelled, FALSE) = FALSE) AS qty_recd
          FROM ${s}.mrn m
          LEFT JOIN core.assets a ON a.id = m.asset_id
         WHERE LOWER(COALESCE(m.status, '')) IN ('open', 'pending', 'approved', 'ordered')
           AND m.req_date IS NOT NULL
           AND CAST(m.req_date AS DATE) < CURRENT_DATE - INTERVAL '30 days'
         ORDER BY m.req_date ASC, m.id ASC
      `),
      core.all(`
        SELECT id, raw_text, COALESCE(source, 'general') AS source, hit_count, CAST(updated_at AS TEXT) AS updated_at
          FROM core.asset_aliases
         WHERE COALESCE(resolved, 0) = 0
         ORDER BY hit_count DESC, updated_at DESC
      `),
      core.all(`
        SELECT a.code AS asset_code,
               COALESCE(a.registration, '') AS registration,
               COALESCE(a.type, '') AS asset_type,
               COUNT(vd.id)::int AS missing_count,
               STRING_AGG(vdt.name, ', ' ORDER BY vdt.name) AS missing_types
          FROM core.vehicle_documents vd
          JOIN core.assets a ON a.id = vd.asset_id
          JOIN core.vehicle_doc_types vdt ON vdt.id = vd.doc_type_id
         WHERE COALESCE(vd.is_required, FALSE) = TRUE
           AND COALESCE(vd.is_exempt, FALSE) = FALSE
           AND vd.current_version_id IS NULL
         GROUP BY a.id, a.code, a.registration, a.type
         ORDER BY missing_count DESC, a.code ASC
      `),
    ]);
  } else {
    try {
      unpricedIssues = all(`
        SELECT i.id, i.issue_date, i.min_no,
               COALESCE(a.code, '') AS asset_code,
               COALESCE(j.job_no, '') AS job_no,
               i.description, i.qty, i.unit, i.category, i.issued_by
          FROM issues i
          LEFT JOIN assets a ON a.id = i.asset_id
          LEFT JOIN job_cards j ON j.id = i.job_id
         WHERE (i.unit_price IS NULL OR i.unit_price <= 0)
           AND COALESCE(i.voided, 0) = 0
         ORDER BY i.issue_date DESC, i.id DESC
         LIMIT 5000
      `);
    } catch (_) {}

    try {
      overdueMrns = all(`
        SELECT m.id, m.mrn_no, m.req_date, m.status,
               CAST(julianday('now') - julianday(m.req_date) AS INTEGER) AS age_days,
               COALESCE(a.code, '') AS asset_code,
               m.purpose, m.requested_by,
               (SELECT COUNT(*) FROM mrn_lines ml WHERE ml.mrn_id = m.id) AS line_count,
               (SELECT ROUND(COALESCE(SUM(ml.qty), 0), 2) FROM mrn_lines ml WHERE ml.mrn_id = m.id AND COALESCE(ml.is_cancelled, 0) = 0) AS qty_req,
               (SELECT ROUND(COALESCE(SUM(ml.qty_received), 0), 2) FROM mrn_lines ml WHERE ml.mrn_id = m.id AND COALESCE(ml.is_cancelled, 0) = 0) AS qty_recd
          FROM mrn m
          LEFT JOIN assets a ON a.id = m.asset_id
         WHERE m.status IN ('open', 'pending', 'approved', 'ordered')
           AND m.req_date < date('now', '-30 days')
         ORDER BY m.req_date ASC, m.id ASC
      `);
    } catch (_) {}

    try {
      unresolvedAliases = all(`
        SELECT id, raw_text, COALESCE(source, 'general') AS source, hit_count, updated_at
          FROM asset_aliases
         WHERE resolved = 0
         ORDER BY hit_count DESC, updated_at DESC
      `);
    } catch (_) {}

    try {
      missingDocs = all(`
        SELECT a.code AS asset_code,
               COALESCE(a.registration, '') AS registration,
               COALESCE(a.type, '') AS asset_type,
               COUNT(vd.id) AS missing_count,
               GROUP_CONCAT(vdt.name, ', ') AS missing_types
          FROM vehicle_documents vd
          JOIN assets a ON a.id = vd.asset_id
          JOIN vehicle_doc_types vdt ON vdt.id = vd.doc_type_id
         WHERE vd.is_required = 1
           AND vd.is_exempt = 0
           AND vd.current_version_id IS NULL
         GROUP BY a.id
         ORDER BY missing_count DESC, a.code ASC
      `);
    } catch (_) {}
  }

  await sendXlsx(res, `data-hygiene-worklist-${today}.xlsx`, [
    {
      name: 'Unpriced Store Issues',
      columns: [
        { header: 'Issue ID', key: 'id', width: 12 },
        { header: 'Issue Date', key: 'issue_date', width: 14 },
        { header: 'MIN No', key: 'min_no', width: 16 },
        { header: 'Vehicle', key: 'asset_code', width: 16 },
        { header: 'Job No', key: 'job_no', width: 16 },
        { header: 'Description', key: 'description', width: 34 },
        { header: 'Qty', key: 'qty', width: 10 },
        { header: 'Unit', key: 'unit', width: 10 },
        { header: 'Category', key: 'category', width: 16 },
        { header: 'Issued By', key: 'issued_by', width: 18 },
      ],
      rows: unpricedIssues,
    },
    {
      name: 'Overdue Open MRNs',
      columns: [
        { header: 'MRN ID', key: 'id', width: 10 },
        { header: 'MRN No', key: 'mrn_no', width: 16 },
        { header: 'Request Date', key: 'req_date', width: 14 },
        { header: 'Age (Days)', key: 'age_days', width: 12 },
        { header: 'Status', key: 'status', width: 12 },
        { header: 'Vehicle', key: 'asset_code', width: 16 },
        { header: 'Purpose', key: 'purpose', width: 30 },
        { header: 'Requested By', key: 'requested_by', width: 18 },
        { header: 'Lines', key: 'line_count', width: 10 },
        { header: 'Qty Req', key: 'qty_req', width: 12 },
        { header: 'Qty Recd', key: 'qty_recd', width: 12 },
      ],
      rows: overdueMrns,
    },
    {
      name: 'Unresolved Aliases',
      columns: [
        { header: 'Alias ID', key: 'id', width: 12 },
        { header: 'Raw Text', key: 'raw_text', width: 34 },
        { header: 'Section', key: 'source', width: 16 },
        { header: 'Hits', key: 'hit_count', width: 10 },
        { header: 'Last Seen', key: 'updated_at', width: 20 },
      ],
      rows: unresolvedAliases,
    },
    {
      name: 'Missing Vehicle Docs',
      columns: [
        { header: 'Vehicle Code', key: 'asset_code', width: 16 },
        { header: 'Registration', key: 'registration', width: 16 },
        { header: 'Type', key: 'asset_type', width: 18 },
        { header: 'Missing Count', key: 'missing_count', width: 14 },
        { header: 'Missing Statutory Documents', key: 'missing_types', width: 48 },
      ],
      rows: missingDocs,
    },
  ]);
}));

router.get('/export-3system.xlsx', requireAuth, requireCap('master_dashboard.view'), asyncHandler(async (req, res) => {
  const now = new Date();
  const y = Number(req.query.year) || now.getFullYear();
  const m = Number(req.query.month) || (now.getMonth() + 1);
  const periodKey = `${y}-${String(m).padStart(2, '0')}`;
  const monthStart = `${periodKey}-01`;
  const monthEnd = `${periodKey}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`;
  const toRs = (cents) => Math.round(Number(cents || 0)) / 100;

  // 1. Fleet P&L (Workshop + Fuel + Hire + Verified Hydraulic Hose)
  const batchAPg = require('../db/repos/batchAPostgres');
  let pl;
  let hy = null;
  let recon = { summary: {}, items: [] };
  let openJobsRow;
  let assetRow;
  let fuelMonth;
  if (batchAPg.isPg()) {
    const pgData = await batchAPg.getExport3SystemDataPg(req.user, y, m);
    pl = pgData.pl;
    hy = pgData.hy;
    recon = pgData.recon;
    openJobsRow = pgData.openJobsRow;
    assetRow = pgData.assetRow;
    fuelMonth = pgData.fuelMonth;
  } else {
    const fleetFinance = require('./fleet_finance');
    pl = fleetFinance.computeVehicleProfitability({ year: y, month: m });

    // 2. Hydraulic Shop Executive Summary & Reconciliation Audit Trail
    try {
      if (config.hydraulicEnabled) {
        const hydBridge = require('../hydraulic/assetBridge');
        hy = hydBridge.getExecutiveSummary({ month: periodKey });
        recon = hydBridge.getW1VehicleCostReconciliation({});
      }
    } catch (_) {}

    openJobsRow = get(`SELECT COUNT(*) AS c FROM job_cards WHERE ${jobstate.openSql()}`) || { c: 0 };
    assetRow = get('SELECT COUNT(*) AS total, SUM(CASE WHEN in_register = 1 THEN 1 ELSE 0 END) AS reg FROM assets') || { total: 0, reg: 0 };
    fuelMonth = get(
      'SELECT COUNT(*) AS cnt, COALESCE(SUM(litres),0) AS litres, COALESCE(SUM(total_cost_cents),0) AS cents FROM fuel_issues WHERE COALESCE(is_voided,0) = 0 AND issue_date >= ? AND issue_date <= ?',
      monthStart, monthEnd + ' 23:59:59'
    ) || { cnt: 0, litres: 0, cents: 0 };
  }
  const s = pl.summary || {};

  const execRows = [
    { domain: 'Period', metric: 'Accounting Period', value: periodKey },
    { domain: 'WorkshopOne Fleet', metric: 'Total / Registered Assets', value: `${assetRow.total} / ${assetRow.reg}` },
    { domain: 'WorkshopOne Fleet', metric: 'Currently Open Job Cards', value: Number(openJobsRow.c || 0) },
    { domain: 'Fuel & Hire', metric: 'Monthly Gross Hire & Fuel Recharge Revenue (LKR)', value: toRs(s.totalGrossRevenueCents) },
    { domain: 'Fuel & Hire', metric: 'Monthly Diesel Litres Issued', value: Math.round((Number(fuelMonth.litres) || 0) * 100) / 100 },
    { domain: 'Fuel & Hire', metric: 'Monthly Direct Diesel Cost (LKR)', value: toRs(s.totalFuelCostCents) },
    { domain: 'Workshop Maintenance', metric: 'Total Fleet Maintenance incl. Verified Hydraulic (LKR)', value: toRs(s.totalMaintenanceCents) },
    { domain: 'Hydraulic Hose Shop', metric: 'Verified Hydraulic Folded into Vehicle P&L (LKR)', value: toRs(s.totalHydraulicHoseCents) },
    { domain: 'Fuel & Hire', metric: 'Driver & Other Costs (LKR)', value: toRs(s.totalDriverOtherCents) },
    { domain: 'Consolidated P&L', metric: 'Fleet Net Operating Contribution (LKR)', value: toRs(s.totalOperatingContributionCents) },
    ...(hy ? [
      { domain: 'Hydraulic Hose Shop', metric: 'External Commercial Revenue — Period (LKR)', value: Number(hy.monthExternalRevenue || 0) },
      { domain: 'Hydraulic Hose Shop', metric: 'External Commercial Revenue — All-Time (LKR)', value: Number(hy.allTimeExternalRevenue || 0) },
      { domain: 'Hydraulic Hose Shop', metric: 'Own-Fleet Internal Hose Work — Period (LKR)', value: Number(hy.monthInternalWorkValue || 0) },
      { domain: 'Hydraulic Hose Shop', metric: 'Own-Fleet Internal Hose Work — All-Time (LKR)', value: Number(hy.allTimeInternalWorkValue || 0) },
      { domain: 'Hydraulic Hose Shop', metric: 'Cash on Hand GL 1110 (LKR)', value: Number(hy.cashOnHand || 0) },
      { domain: 'Hydraulic Hose Shop', metric: 'Trade Receivables GL 1200 (LKR)', value: Number(hy.receivables || 0) },
      { domain: 'Hydraulic Hose Shop', metric: 'Hydraulic Inventory Value / Low Stock SKUs', value: `Rs. ${Number(hy.inventoryShelfValue || 0).toLocaleString()} (${hy.lowStockCount || 0} low)` },
      { domain: 'Hydraulic Hose Shop', metric: 'Pending Labour Bills (Count / Amount)', value: `${hy.pendingLabourBillsCount || 0} / Rs. ${Number(hy.pendingLabourBillsAmount || 0).toLocaleString()}` },
    ] : []),
  ];

  const vehicleRows = (pl.report || [])
    .filter((r) => r.grossRevenueCents > 0 || r.totalDirectCostCents > 0)
    .map((r) => ({
      asset_code: r.assetCode || '',
      registration: r.registration || '',
      asset_type: r.assetType || '',
      project_name: r.projectName || '',
      gross_revenue: toRs(r.grossRevenueCents),
      diesel_litres: Number(r.fuelLitres || 0),
      diesel_cost: toRs(r.fuelCostCents),
      workshop_maint: toRs((r.maintenanceLabourCents || 0) + (r.maintenancePartsCents || 0) + (r.maintenanceOilCents || 0) + (r.ccomOutsourceCents || 0)),
      hydraulic_hose: toRs(r.hydraulicHoseCostCents || 0),
      tb_cost: toRs(r.tyreBatteryCostCents || 0),
      driver_cost: toRs(r.driverOtherCostCents || 0),
      total_direct: toRs(r.totalDirectCostCents || 0),
      net_contrib: toRs(r.operatingContributionCents || 0),
      margin_pct: r.marginPct,
    }));

  const reconRows = (recon.items || []).map((it) => ({
    invoice_no: it.InvoiceNo || '',
    invoice_date: it.InvoiceDate || '',
    vehicle: it.w1Asset ? it.w1Asset.code : (it.MachineName || it.BilledToName || ''),
    w1_job: it.w1JobCard ? it.w1JobCard.job_no : '',
    shop_cost: Number(it.OurCostEffective || 0),
    billed_total: Number(it.GrandTotal || 0),
    market_savings: Number(it.MarketSavings || 0),
    status: it.W1CostStatus || 'PENDING_REVIEW',
    folded_amount: it.W1CostBasisAmount != null ? Number(it.W1CostBasisAmount) : 0,
    overlaps: (it.overlaps || []).map((o) => `${o.ref} (${o.date})`).join('; '),
    reviewed_by: it.W1CostReviewedBy || '',
    review_note: it.W1CostReviewNote || '',
  }));

  await sendXlsx(res, `workshopone-3system-board-pack-${periodKey}.xlsx`, [
    {
      name: 'Executive Summary',
      columns: [
        { header: 'System / Domain', key: 'domain', width: 24 },
        { header: 'Metric', key: 'metric', width: 48 },
        { header: 'Value', key: 'value', width: 26 },
      ],
      rows: execRows,
    },
    {
      name: 'Vehicle 3-System P&L',
      columns: [
        { header: 'Vehicle Code', key: 'asset_code', width: 16 },
        { header: 'Registration', key: 'registration', width: 16 },
        { header: 'Type', key: 'asset_type', width: 18 },
        { header: 'Site', key: 'project_name', width: 22 },
        { header: 'Gross Revenue (LKR)', key: 'gross_revenue', width: 20 },
        { header: 'Diesel Litres', key: 'diesel_litres', width: 14 },
        { header: 'Diesel Cost (LKR)', key: 'diesel_cost', width: 18 },
        { header: 'Workshop & C.COM (LKR)', key: 'workshop_maint', width: 22 },
        { header: 'Hydraulic Verified (LKR)', key: 'hydraulic_hose', width: 22 },
        { header: 'Tyre & Battery (LKR)', key: 'tb_cost', width: 18 },
        { header: 'Driver / Other (LKR)', key: 'driver_cost', width: 18 },
        { header: 'Total Direct (LKR)', key: 'total_direct', width: 20 },
        { header: 'Operating Contrib (LKR)', key: 'net_contrib', width: 22 },
        { header: 'Margin %', key: 'margin_pct', width: 12 },
      ],
      rows: vehicleRows,
    },
    {
      name: 'Hydraulic Reconciliation',
      columns: [
        { header: 'Invoice No', key: 'invoice_no', width: 18 },
        { header: 'Date', key: 'invoice_date', width: 12 },
        { header: 'Vehicle / Machine', key: 'vehicle', width: 18 },
        { header: 'Linked W1 Job', key: 'w1_job', width: 16 },
        { header: 'Shop Cost (LKR)', key: 'shop_cost', width: 16 },
        { header: 'Billed Value (LKR)', key: 'billed_total', width: 18 },
        { header: 'Market Savings (LKR)', key: 'market_savings', width: 18 },
        { header: 'P&L Status', key: 'status', width: 20 },
        { header: 'Folded P&L Amt (LKR)', key: 'folded_amount', width: 20 },
        { header: 'W1 Same-Month Overlaps', key: 'overlaps', width: 34 },
        { header: 'Reviewed By', key: 'reviewed_by', width: 16 },
        { header: 'Review Note', key: 'review_note', width: 32 },
      ],
      rows: reconRows,
    },
  ]);
}));

router.get('/backups', requireAuth, asyncHandler((req, res) => {
  if (!req.user || !req.user.roles || !req.user.roles.includes('admin')) {
    return res.status(403).json({ error: 'Only System Administrators can inspect system backups' });
  }
  if (clientName === 'postgres') {
    const secPg = require('../lib/security_audit_pg');
    const summary = secPg.buildPgBackupSummary(config.backupDir);
    const listed = secPg.listPgBackupFiles(config.backupDir);
    return res.json({
      mode: 'postgres',
      dir: listed.dir,
      count: listed.files.length,
      backups: listed.files.map((f) => ({
        name: f.name,
        bytes: f.bytes,
        mtime: f.mtime,
      })),
      ...summary,
    });
  }
  res.json(backup.listBackups(config.backupDir));
}));

router.post('/backups/prune', requireAuth, asyncHandler(async (req, res) => {
  if (!req.user || !req.user.roles || !req.user.roles.includes('admin')) {
    return res.status(403).json({ error: 'Only System Administrators can prune system backups' });
  }
  const requested = req.body && req.body.keep !== undefined ? toInt(req.body.keep) : null;
  const keep = requested ? Math.max(3, requested) : Math.max(3, config.backupRetention || 10);
  if (clientName === 'postgres') {
    const secPg = require('../lib/security_audit_pg');
    const result = secPg.prunePgBackups(config.backupDir, keep);
    await audit.recordAsync({
      userId: req.user.id,
      entity: 'system_backup',
      action: 'prune',
      after: result,
    });
    return res.json({ ok: true, ...result, summary: secPg.buildPgBackupSummary(config.backupDir) });
  }
  const result = backup.prune(config.backupDir, keep);
  await audit.recordAsync({
    userId: req.user.id,
    entity: 'system_backup',
    action: 'prune',
    after: result,
  });
  res.json({ ok: true, ...result, summary: backup.listBackups(config.backupDir) });
}));

module.exports = router;
