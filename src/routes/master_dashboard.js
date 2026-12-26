'use strict';

/**
 * Consolidated Master Dashboard API Routes (PostgreSQL 16+).
 *
 * Mounts at /api/master-dashboard
 */

const express = require('express');
const router = express.Router();

const dashboardPg = require('../db/repos/dashboardPostgres');
const batchAPg = require('../db/repos/batchAPostgres');
const { coreDb, workshopDb } = require('../db/runtime');
const { requireAuth, requireCap } = require('../lib/auth');
const { asyncHandler, toInt } = require('../lib/http');
const { sendXlsx } = require('../lib/export');
const audit = require('../lib/audit');
const secPg = require('../lib/security_audit_pg');
const config = require('../config');

router.get('/summary', requireAuth, requireCap('master_dashboard.view'), asyncHandler(async (req, res) => {
  res.json(await dashboardPg.getMasterSummary(req.user));
}));

router.get('/cutover-status', requireAuth, asyncHandler(async (req, res) => {
  if (!req.user || !req.user.roles || !req.user.roles.includes('admin')) {
    return res.status(403).json({ error: 'Only System Administrators can inspect database parity' });
  }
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
  res.json({
    mode: 'postgres',
    legacy_cutover_required: false,
    parity_status: 'postgresql_primary',
    schemas: schemaRows,
    counts: counts || {},
    checked_at: new Date().toISOString(),
  });
}));

router.post('/sync-live', requireAuth, asyncHandler(async (req, res) => {
  if (!req.user || !req.user.roles || !req.user.roles.includes('admin')) {
    return res.status(403).json({ error: 'Only System Administrators can trigger a live database sync' });
  }
  if (req.body && req.body.dryRun) {
    return res.json({
      ok: true,
      dryRun: true,
      mode: 'postgres',
      message: 'WorkshopOne is running natively on PostgreSQL; legacy delta sync is not needed.',
    });
  }
  return res.status(409).json({
    error: 'Legacy delta sync is retired. PostgreSQL 16+ is the sole primary database.',
    mode: 'postgres',
  });
}));

router.get('/data-hygiene.xlsx', requireAuth, requireCap('master_dashboard.view'), asyncHandler(async (req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  const core = coreDb();
  const ws = await workshopDb(req.user);
  const s = ws.schema;

  const [unpricedIssues, overdueMrns, unresolvedAliases, missingDocs] = await Promise.all([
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
  const toRs = (cents) => Math.round(Number(cents || 0)) / 100;

  const pgData = await batchAPg.getExport3SystemDataPg(req.user, y, m);
  const { pl, hy, recon, openJobsRow, assetRow, fuelMonth } = pgData;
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
      total_direct: toRs(r.totalDirectCostCents),
      net_contrib: toRs(r.operatingContributionCents),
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
  const summary = secPg.buildPgBackupSummary(config.backupDir);
  const listed = secPg.listPgBackupFiles(config.backupDir);
  res.json({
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
}));

router.post('/backups/prune', requireAuth, asyncHandler(async (req, res) => {
  if (!req.user || !req.user.roles || !req.user.roles.includes('admin')) {
    return res.status(403).json({ error: 'Only System Administrators can prune system backups' });
  }
  const requested = req.body && req.body.keep !== undefined ? toInt(req.body.keep) : null;
  const keep = requested ? Math.max(3, requested) : Math.max(3, config.backupRetention || 10);
  const result = secPg.prunePgBackups(config.backupDir, keep);
  await audit.recordAsync({
    userId: req.user.id,
    entity: 'system_backup',
    action: 'prune',
    after: result,
  });
  res.json({ ok: true, ...result, summary: secPg.buildPgBackupSummary(config.backupDir) });
}));

module.exports = router;
