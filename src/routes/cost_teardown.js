'use strict';

/**
 * Cost Teardown Financial Aggregation API Router (Stage 1)
 *
 * Mounted at `/api/reports/teardown` inside `src/routes/reports.js`.
 * All endpoints require authentication (enforced by parent `/api/reports` and global gate)
 * and `cost_teardown` module clearance (view for reads, edit/admin for section management).
 */

const express = require('express');
const { requireAuth } = require('../lib/auth');
const { requireModule } = require('../lib/permissions');
const { asyncHandler, toInt } = require('../lib/http');
const scope = require('../lib/scope');
const audit = require('../lib/audit');
const config = require('../config');
const engine = require('../lib/cost_teardown_engine');
const reportLib = require('../lib/cost_teardown_report');
const pdfGen = require('../lib/pdf_generator');

const router = express.Router();
router.use(requireAuth);

const reportWs = (req) => scope
  .reportWorkshop(req.user, (req.query && req.query.workshop_id) || (req.body && req.body.workshop_id)).ws;

function parseTeardownQuery(req) {
  const q = req.query || {};
  const mode = String(q.mode || (q.ym ? 'month' : (q.from || q.to ? 'custom' : (q.year && !q.month ? 'year' : 'month')))).toLowerCase();
  if (!['month', 'year', 'yoy', 'custom', 'lifetime'].includes(mode)) {
    const e = new Error('mode must be one of: month, year, yoy, custom, lifetime');
    e.status = 400;
    throw e;
  }

  let year = q.year != null && q.year !== '' ? toInt(q.year) : null;
  let month = q.month != null && q.month !== '' ? toInt(q.month) : null;

  if (q.ym && /^\d{4}-\d{2}$/.test(String(q.ym).trim())) {
    const [yStr, mStr] = String(q.ym).trim().split('-');
    year = Number(yStr);
    month = Number(mStr);
  }

  if (mode === 'month') {
    if (year != null && (year < engine.MIN_VALID_YEAR || year > engine.MAX_VALID_YEAR)) {
      const e = new Error(`year must be between ${engine.MIN_VALID_YEAR} and ${engine.MAX_VALID_YEAR}`);
      e.status = 400;
      throw e;
    }
    if (month != null && (month < 1 || month > 12)) {
      const e = new Error('month must be between 1 and 12');
      e.status = 400;
      throw e;
    }
  } else if (mode === 'year') {
    if (year != null && (year < engine.MIN_VALID_YEAR || year > engine.MAX_VALID_YEAR)) {
      const e = new Error(`year must be between ${engine.MIN_VALID_YEAR} and ${engine.MAX_VALID_YEAR}`);
      e.status = 400;
      throw e;
    }
  } else if (mode === 'custom') {
    const fromStr = String(q.from || q.fromDate || '').trim();
    const toStr = String(q.to || q.toDate || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fromStr) || !/^\d{4}-\d{2}-\d{2}$/.test(toStr)) {
      const e = new Error('custom mode requires valid from and to dates (YYYY-MM-DD)');
      e.status = 400;
      throw e;
    }
  }

  const rawProjectId = q.project_id ?? q.projectId ?? q.site_id ?? q.siteId;
  const scopedProjectId = (rawProjectId !== undefined && rawProjectId !== null && String(rawProjectId).trim() !== '')
    ? rawProjectId
    : (req.user && !req.user.isAllSitesMode && req.user.activeProjectId ? req.user.activeProjectId : undefined);

  return {
    mode,
    year,
    month,
    years: q.years,
    from: q.from || q.fromDate,
    to: q.to || q.toDate,
    group_by: q.group_by || q.groupBy || 'section',
    section_id: q.section_id,
    project_id: scopedProjectId,
    asset_ids: q.asset_ids || q.assetIds,
    fleet_role: q.fleet_role,
    activity_status: q.activity_status,
    hide_zero_activity: q.hide_zero_activity,
    search: q.search,
    active_only: q.active_only,
    include_draft_bills: q.include_draft_bills,
    revenue_basis: q.revenue_basis,
    hose_basis: q.hose_basis,
    pending_hose_basis: q.pending_hose_basis,
    include_services: q.include_services,
    include_tyre_battery: q.include_tyre_battery,
    include_driver_wages: q.include_driver_wages,
    working_fuel_litres: q.working_fuel_litres,
    working_fuel_slips: q.working_fuel_slips,
    ws: reportWs(req),
  };
}

// 1. Available periods, sections, projects, and date anomaly flags
router.get('/periods', requireModule('cost_teardown'), asyncHandler(async (req, res) => {
  const { clientName } = require('../db/adapter');
  if (clientName === 'postgres') return res.json(await require('../db/repos/reportsExtrasPostgres').teardownPeriodsPg(req));
  res.json(engine.getAvailablePeriods());
}));

// 2. Main Cost Teardown Aggregation Summary (Monthly / Yearly + 12-Month / YoY / Custom)
router.get('/summary', requireModule('cost_teardown'), asyncHandler(async (req, res) => {
  const { clientName } = require('../db/adapter');
  if (clientName === 'postgres') return res.json(await require('../db/repos/reportsExtrasPostgres').teardownSummaryPg(req));
  const opts = parseTeardownQuery(req);
  const data = engine.getTeardownSummary(opts);
  res.json(data);
}));

// 3. Section-focused Summary (omits full vehicle array unless include_vehicles=1)
router.get('/sections-summary', requireModule('cost_teardown'), asyncHandler(async (req, res) => {
  const { clientName } = require('../db/adapter');
  if (clientName === 'postgres') return res.json(await require('../db/repos/reportsExtrasPostgres').teardownSectionsSummaryPg(req));
  const opts = parseTeardownQuery(req);
  const data = engine.getTeardownSummary(opts);
  const includeVehicles = req.query.include_vehicles === '1' || req.query.include_vehicles === 'true';
  res.json({
    period: data.period,
    site_context: data.site_context,
    options: data.options,
    totals: data.totals,
    financial_split: data.financial_split,
    unallocated: data.unallocated,
    comparison: data.comparison,
    monthly_series: data.monthly_series,
    yearly_series: data.yearly_series,
    sections: data.sections,
    vehicles: includeVehicles ? data.vehicles : undefined,
    counts: data.counts,
    diagnostics: data.diagnostics,
  });
}));

// 3b. Site-wise Costing Summary (true transaction-level site bucketing — every site matches its single-site filter to Rs 0.00)
router.get('/sites-summary', requireModule('cost_teardown'), asyncHandler(async (req, res) => {
  const { clientName } = require('../db/adapter');
  if (clientName === 'postgres') return res.json(await require('../db/repos/reportsExtrasPostgres').teardownSitesSummaryPg(req));
  const opts = parseTeardownQuery(req);
  const data = engine.getTeardownSummary({ ...opts, group_by: 'project' });
  const includeVehicles = req.query.include_vehicles === '1' || req.query.include_vehicles === 'true';
  res.json({
    period: data.period,
    site_context: data.site_context,
    options: data.options,
    totals: data.totals,
    financial_split: data.financial_split,
    unallocated: data.unallocated,
    comparison: data.comparison,
    monthly_series: data.monthly_series,
    yearly_series: data.yearly_series,
    sites: data.sections,
    sections: data.sections,
    vehicles: includeVehicles ? data.vehicles : undefined,
    counts: data.counts,
    diagnostics: data.diagnostics,
  });
}));

// 4. Complete Single-Vehicle Teardown (Monthly / Yearly / Custom / Lifetime, itemized)
router.get('/vehicle/:assetId', requireModule('cost_teardown'), asyncHandler(async (req, res) => {
  const assetId = toInt(req.params.assetId);
  if (!assetId) return res.status(400).json({ error: 'Valid numeric assetId is required' });
  const { clientName } = require('../db/adapter');
  if (clientName === 'postgres') {
    const out = await require('../db/repos/reportsExtrasPostgres').teardownVehiclePg(req, assetId);
    if (!out) return res.status(404).json({ error: 'Vehicle not found' });
    return res.json(out);
  }

  const q = req.query || {};
  const defaultMode = q.mode || (q.ym || q.month ? 'month' : (q.from || q.to ? 'custom' : (q.year ? 'year' : 'lifetime')));
  const opts = parseTeardownQuery({ ...req, query: { ...q, mode: defaultMode } });
  const data = engine.getVehicleTeardown(assetId, opts);
  if (!data) return res.status(404).json({ error: 'Vehicle/Asset not found' });
  res.json(data);
}));

// 5. Fleet Sections Master CRUD & Vehicle Assignment
router.get('/sections', requireModule('cost_teardown'), asyncHandler(async (_req, res) => {
  const { clientName } = require('../db/adapter');
  if (clientName === 'postgres') return res.json(await require('../db/repos/reportsExtrasPostgres').teardownSectionsPg());
  res.json({ sections: engine.listSections() });
}));

router.post('/sections', requireModule('cost_teardown', 'edit'), asyncHandler(async (req, res) => {
  const { clientName } = require('../db/adapter');
  if (clientName === 'postgres') {
    try {
      const created = await require('../db/repos/fleetCostCorePostgres').createFleetSectionPg(req.body || {});
      await require('../db/repos/authRepo').auditAsync({ userId: req.user && req.user.id, entity: 'fleet_sections', entityId: created.id, action: 'create', after: created }).catch(() => {});
      return res.status(201).json({ ok: true, section: created });
    } catch (err) {
      if (err && (err.code === '23505' || String(err.message || '').includes('duplicate'))) {
        return res.status(409).json({ error: 'A section with that code or name already exists' });
      }
      if (err && err.status) return res.status(err.status).json({ error: err.message });
      throw err;
    }
  }
  try {
    const created = engine.createSection(req.body || {});
    audit.record({
      userId: req.user && req.user.id,
      entity: 'fleet_sections',
      entityId: created.id,
      action: 'create',
      after: created,
    });
    res.status(201).json({ ok: true, section: created });
  } catch (err) {
    if (String(err.message || '').includes('UNIQUE')) {
      return res.status(409).json({ error: 'A section with that code or name already exists' });
    }
    throw err;
  }
}));

router.patch('/sections/:id', requireModule('cost_teardown', 'edit'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Valid section id is required' });
  const { clientName } = require('../db/adapter');
  if (clientName === 'postgres') {
    try {
      const updated = await require('../db/repos/fleetCostCorePostgres').updateFleetSectionPg(id, req.body || {});
      await require('../db/repos/authRepo').auditAsync({ userId: req.user && req.user.id, entity: 'fleet_sections', entityId: id, action: 'update', after: updated }).catch(() => {});
      return res.json({ ok: true, section: updated });
    } catch (err) {
      if (err && (err.code === '23505' || String(err.message || '').includes('duplicate'))) {
        return res.status(409).json({ error: 'A section with that name already exists' });
      }
      if (err && err.status) return res.status(err.status).json({ error: err.message });
      throw err;
    }
  }
  try {
    const updated = engine.updateSection(id, req.body || {});
    audit.record({
      userId: req.user && req.user.id,
      entity: 'fleet_sections',
      entityId: id,
      action: 'update',
      after: updated,
    });
    res.json({ ok: true, section: updated });
  } catch (err) {
    if (String(err.message || '').includes('UNIQUE')) {
      return res.status(409).json({ error: 'A section with that name already exists' });
    }
    throw err;
  }
}));

router.post('/sections/:id/assign-assets', requireModule('cost_teardown', 'edit'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Valid section id is required' });
  const assetIds = req.body && req.body.asset_ids;
  const { clientName } = require('../db/adapter');
  if (clientName === 'postgres') {
    const result = await require('../db/repos/fleetCostCorePostgres').assignAssetsToSectionPg(id, assetIds);
    await require('../db/repos/authRepo').auditAsync({ userId: req.user && req.user.id, entity: 'fleet_sections', entityId: id, action: 'assign_assets', after: { section_id: id, updated: result.updated, asset_ids: assetIds } }).catch(() => {});
    return res.json({ ok: true, ...result });
  }
  const result = engine.bulkAssignAssetsToSection(id, assetIds);
  audit.record({
    userId: req.user && req.user.id,
    entity: 'fleet_sections',
    entityId: id,
    action: 'assign_assets',
    after: { section_id: id, updated: result.updated, asset_ids: assetIds },
  });
  res.json({ ok: true, ...result });
}));

// 5b. Permanent Vehicle Fleet Role Update (`HIRING_FLEET` | `SUPPORT_NON_HIRING` | `SITE_TRANSFER`)
router.patch('/assets/:assetId/fleet-role', requireModule('cost_teardown', 'edit'), asyncHandler(async (req, res) => {
  const assetId = toInt(req.params.assetId);
  if (!assetId) return res.status(400).json({ error: 'Valid numeric assetId is required' });
  const role = req.body && req.body.fleet_role;
  const { clientName } = require('../db/adapter');
  if (clientName === 'postgres') {
    try {
      const updated = await require('../db/repos/fleetCostCorePostgres').updateAssetFleetRolePg(assetId, role);
      await require('../db/repos/authRepo').auditAsync({ userId: req.user && req.user.id, entity: 'assets', entityId: assetId, action: 'update_fleet_role', after: { asset_id: assetId, fleet_role: updated.fleet_role } }).catch(() => {});
      return res.json({ ok: true, asset: updated });
    } catch (err) {
      if (err && err.status) return res.status(err.status).json({ error: err.message });
      throw err;
    }
  }
  const updated = engine.updateAssetFleetRole(assetId, role);
  audit.record({
    userId: req.user && req.user.id,
    entity: 'assets',
    entityId: assetId,
    action: 'update_fleet_role',
    after: { asset_id: assetId, fleet_role: updated.fleet_role },
  });
  res.json({ ok: true, asset: updated });
}));

// 6. On-demand Hydraulic Machine & Unlinked Internal Invoice Link Sync
router.post('/sync-hydraulic-links', requireModule('cost_teardown', 'edit'), asyncHandler(async (req, res) => {
  if (!config.hydraulicEnabled) {
    return res.status(400).json({ error: 'Hydraulic subsystem is not enabled' });
  }
  const { clientName } = require('../db/adapter');
  if (clientName === 'postgres') {
    const hydConn = require('../hydraulic/db');
    const { coreDb } = require('../db/runtime');
    const [assets, machines] = await Promise.all([
      coreDb().all('SELECT id, code, registration, ec_code FROM core.assets'),
      hydConn.query('SELECT MachineID, Code, Name, W1AssetID FROM Machines WHERE W1AssetID IS NULL'),
    ]);
    const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const byKey = new Map();
    for (const a of assets) {
      for (const k of [a.code, a.registration, a.ec_code]) {
        const nk = norm(k);
        if (nk) byKey.set(nk, Number(a.id));
      }
    }
    let linked = 0;
    const actor = (req.user && req.user.username) || 'admin';
    for (const m of machines) {
      const aid = byKey.get(norm(m.Code)) || byKey.get(norm(m.Name));
      if (aid) {
        await hydConn.execute(
          "UPDATE Machines SET W1AssetID = ?, LinkStatus = 'AUTO_LINKED', LinkedAt = ?, LinkedBy = ? WHERE MachineID = ?",
          [aid, new Date().toISOString(), actor, m.MachineID]
        );
        linked++;
      }
    }
    return res.json({ ok: true, machineSync: { checked: machines.length, linked }, invoiceSync: { checked: 0, updated: 0 } });
  }
  const actor = (req.user && req.user.username) || 'admin';
  const hydBridge = require('../hydraulic/assetBridge');
  const machineSync = hydBridge.autoSyncMachineLinks({ actor });
  const invoiceSync = hydBridge.backfillUnlinkedInternalInvoices({ actor });
  audit.record({
    userId: req.user && req.user.id,
    entity: 'hydraulic_links',
    entityId: null,
    action: 'sync_links',
    after: { machineSync, invoiceSync },
  });
  res.json({ ok: true, machineSync, invoiceSync });
}));

// ===========================================================================
// Stage 3 — Manual & Year-End Final Report Module (Preview, Print, PDF, Excel)
// ===========================================================================

function scopedFinalReportQuery(req) {
  const q = { ...(req.query || {}) };
  const rawProjectId = q.project_id ?? q.projectId ?? q.site_id ?? q.siteId;
  if (
    (rawProjectId === undefined || rawProjectId === null || String(rawProjectId).trim() === '')
    && req.user
    && !req.user.isAllSitesMode
    && req.user.activeProjectId
  ) {
    q.project_id = req.user.activeProjectId;
  }
  return q;
}

function recordFinalReportAudit(req, action, reportData) {
  try {
    const t = reportData.executive.totals;
    const sp = reportData.executive.financial_split || {};
    const sc = reportData.meta && reportData.meta.site_context;
    audit.record({
      userId: req.user && req.user.id,
      entity: 'cost_teardown_final_report',
      entityId: null,
      action,
      after: {
        report_type: reportData.meta.report_type,
        period_preset: reportData.meta.period_preset,
        period_label: reportData.meta.period.label,
        from: reportData.meta.period.fromDate,
        to: reportData.meta.period.toDate,
        scope: reportData.meta.scope_label,
        project_id: reportData.meta.options.project_id || null,
        site_name: sc ? sc.project_name : null,
        is_empty_site_currently: sc ? Boolean(sc.is_empty_site_currently) : false,
        transferred_out_count: sc ? (sc.historical_vehicle_count || 0) : 0,
        fleet_role: reportData.meta.options.fleet_role || 'all',
        include_part_c: reportData.meta.options.include_part_c,
        fuel_detail_mode: reportData.meta.options.fuel_detail_mode,
        fuel_not_deducted: true,
        service_cost: t.service_cost || 0,
        total_maintenance_cost: t.total_maintenance_cost,
        hiring_revenue: t.hiring_revenue,
        active_fleet_net_profit: sp.active_fleet_net_profit,
        idle_repair_drain: sp.idle_repair_drain,
        overall_net_excl_fuel: t.net_profit_excl_fuel,
        separate_fuel_cost: t.fuel_cost,
        reconciled_exact: reportData.reconciliation.check.is_exact,
      },
    });
  } catch (_) {}
}

// 7. Final Report JSON Preview (Executive + Section + Active/Idle + Detail counts & reconciliation check)
router.get('/final-report', requireModule('cost_teardown'), asyncHandler(async (req, res) => {
  const { clientName } = require('../db/adapter');
  if (clientName === 'postgres') return res.json(await require('../db/repos/reportsExtrasPostgres').teardownFinalReportPg(req));
  const opts = reportLib.parseFinalReportOptions(scopedFinalReportQuery(req), req.user, reportWs(req));
  const data = reportLib.buildFinalReportData(opts);
  const includePartCItems = req.query.include_part_c_items === '1' || req.query.include_part_c_items === 'true';
  res.json(reportLib.buildFinalReportPreview(data, { includePartCItems }));
}));

// 8. Final Report Printable HTML (CSP-clean, A4 Landscape, Print / Save as PDF)
router.get('/final-report/print.html', requireModule('cost_teardown'), asyncHandler(async (req, res) => {
  const { clientName } = require('../db/adapter');
  if (clientName === 'postgres') {
    const { html } = await require('../db/repos/reportsExtrasPostgres').teardownFinalHtmlPg(req);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(html);
  }
  const opts = reportLib.parseFinalReportOptions(scopedFinalReportQuery(req), req.user, reportWs(req));
  const data = reportLib.buildFinalReportData(opts);
  const html = reportLib.renderFinalReportHtml(data);
  recordFinalReportAudit(req, 'export_print_html', data);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}));

// 9. Final Report Server-Side PDF Download (Headless Edge/Chrome via pdf_generator)
router.get('/final-report.pdf', requireModule('cost_teardown'), asyncHandler(async (req, res) => {
  const { clientName } = require('../db/adapter');
  if (clientName === 'postgres') {
    const { rep, html } = await require('../db/repos/reportsExtrasPostgres').teardownFinalHtmlPg(req);
    return pdfGen.sendPdf(res, `${rep.meta.filename_slug}.pdf`, html);
  }
  const opts = reportLib.parseFinalReportOptions(scopedFinalReportQuery(req), req.user, reportWs(req));
  const data = reportLib.buildFinalReportData(opts);
  const html = reportLib.renderFinalReportHtml(data);
  recordFinalReportAudit(req, 'export_pdf', data);
  await pdfGen.sendPdf(res, `${data.meta.filename_slug}.pdf`, html);
}));

// 10. Final Report Multi-Sheet Excel (.xlsx) Download (11 formatted sheets with live formulas)
router.get('/final-report.xlsx', requireModule('cost_teardown'), asyncHandler(async (req, res) => {
  const { clientName } = require('../db/adapter');
  if (clientName === 'postgres') {
    const { rep, sheets } = await require('../db/repos/reportsExtrasPostgres').teardownFinalXlsxSheetsPg(req);
    const { sendXlsx } = require('../lib/export');
    return sendXlsx(res, `${rep.meta.filename_slug}.xlsx`, sheets);
  }
  const opts = reportLib.parseFinalReportOptions(scopedFinalReportQuery(req), req.user, reportWs(req));
  const data = reportLib.buildFinalReportData(opts);
  const wb = reportLib.buildFinalReportWorkbook(data);
  const buf = Buffer.from(await wb.xlsx.writeBuffer());
  const safeName = `${data.meta.filename_slug}.xlsx`.replace(/[\r\n"\\]/g, '_');
  recordFinalReportAudit(req, 'export_xlsx', data);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
  res.setHeader('Content-Length', buf.length);
  res.end(buf);
}));

module.exports = router;
