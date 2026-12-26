'use strict';

/**
 * Cost Teardown Financial Aggregation API Router (PostgreSQL 16+).
 *
 * Mounted at `/api/reports/teardown` inside `src/routes/reports.js`.
 */

const express = require('express');
const { requireAuth } = require('../lib/auth');
const { requireModule } = require('../lib/permissions');
const { asyncHandler, toInt } = require('../lib/http');
const { sendXlsx } = require('../lib/export');
const config = require('../config');
const pdfGen = require('../lib/pdf_generator');
const reportsExtrasPg = require('../db/repos/reportsExtrasPostgres');
const fleetCostCorePg = require('../db/repos/fleetCostCorePostgres');
const authRepo = require('../db/repos/authRepo');
const { coreDb } = require('../db/runtime');

const router = express.Router();
router.use(requireAuth);

router.get('/periods', requireModule('cost_teardown'), asyncHandler(async (req, res) => {
  res.json(await reportsExtrasPg.teardownPeriodsPg(req));
}));

router.get('/summary', requireModule('cost_teardown'), asyncHandler(async (req, res) => {
  res.json(await reportsExtrasPg.teardownSummaryPg(req));
}));

router.get('/sections-summary', requireModule('cost_teardown'), asyncHandler(async (req, res) => {
  res.json(await reportsExtrasPg.teardownSectionsSummaryPg(req));
}));

router.get('/sites-summary', requireModule('cost_teardown'), asyncHandler(async (req, res) => {
  res.json(await reportsExtrasPg.teardownSitesSummaryPg(req));
}));

router.get('/vehicle/:assetId', requireModule('cost_teardown'), asyncHandler(async (req, res) => {
  const assetId = toInt(req.params.assetId);
  if (!assetId) return res.status(400).json({ error: 'Valid numeric assetId is required' });
  const out = await reportsExtrasPg.teardownVehiclePg(req, assetId);
  if (!out) return res.status(404).json({ error: 'Vehicle not found' });
  res.json(out);
}));

router.get('/sections', requireModule('cost_teardown'), asyncHandler(async (_req, res) => {
  res.json(await reportsExtrasPg.teardownSectionsPg());
}));

router.post('/sections', requireModule('cost_teardown', 'edit'), asyncHandler(async (req, res) => {
  try {
    const created = await fleetCostCorePg.createFleetSectionPg(req.body || {});
    await authRepo.auditAsync({ userId: req.user && req.user.id, entity: 'fleet_sections', entityId: created.id, action: 'create', after: created }).catch(() => {});
    return res.status(201).json({ ok: true, section: created });
  } catch (err) {
    if (err && (err.code === '23505' || String(err.message || '').includes('duplicate'))) {
      return res.status(409).json({ error: 'A section with that code or name already exists' });
    }
    if (err && err.status) return res.status(err.status).json({ error: err.message });
    throw err;
  }
}));

router.patch('/sections/:id', requireModule('cost_teardown', 'edit'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Valid section id is required' });
  try {
    const updated = await fleetCostCorePg.updateFleetSectionPg(id, req.body || {});
    await authRepo.auditAsync({ userId: req.user && req.user.id, entity: 'fleet_sections', entityId: id, action: 'update', after: updated }).catch(() => {});
    return res.json({ ok: true, section: updated });
  } catch (err) {
    if (err && (err.code === '23505' || String(err.message || '').includes('duplicate'))) {
      return res.status(409).json({ error: 'A section with that name already exists' });
    }
    if (err && err.status) return res.status(err.status).json({ error: err.message });
    throw err;
  }
}));

router.post('/sections/:id/assign-assets', requireModule('cost_teardown', 'edit'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Valid section id is required' });
  const assetIds = req.body && req.body.asset_ids;
  const result = await fleetCostCorePg.assignAssetsToSectionPg(id, assetIds);
  await authRepo.auditAsync({ userId: req.user && req.user.id, entity: 'fleet_sections', entityId: id, action: 'assign_assets', after: { section_id: id, updated: result.updated, asset_ids: assetIds } }).catch(() => {});
  res.json({ ok: true, ...result });
}));

router.patch('/assets/:assetId/fleet-role', requireModule('cost_teardown', 'edit'), asyncHandler(async (req, res) => {
  const assetId = toInt(req.params.assetId);
  if (!assetId) return res.status(400).json({ error: 'Valid numeric assetId is required' });
  const role = req.body && req.body.fleet_role;
  try {
    const updated = await fleetCostCorePg.updateAssetFleetRolePg(assetId, role);
    await authRepo.auditAsync({ userId: req.user && req.user.id, entity: 'assets', entityId: assetId, action: 'update_fleet_role', after: { asset_id: assetId, fleet_role: updated.fleet_role } }).catch(() => {});
    return res.json({ ok: true, asset: updated });
  } catch (err) {
    if (err && err.status) return res.status(err.status).json({ error: err.message });
    throw err;
  }
}));

router.post('/sync-hydraulic-links', requireModule('cost_teardown', 'edit'), asyncHandler(async (req, res) => {
  if (!config.hydraulicEnabled) {
    return res.status(400).json({ error: 'Hydraulic subsystem is not enabled' });
  }
  const hydConn = require('../hydraulic/db');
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
  res.json({ ok: true, machineSync: { checked: machines.length, linked }, invoiceSync: { checked: 0, updated: 0 } });
}));

router.get('/final-report', requireModule('cost_teardown'), asyncHandler(async (req, res) => {
  res.json(await reportsExtrasPg.teardownFinalReportPg(req));
}));

router.get('/final-report/print.html', requireModule('cost_teardown'), asyncHandler(async (req, res) => {
  const { html } = await reportsExtrasPg.teardownFinalHtmlPg(req);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}));

router.get('/final-report.pdf', requireModule('cost_teardown'), asyncHandler(async (req, res) => {
  const { rep, html } = await reportsExtrasPg.teardownFinalHtmlPg(req);
  return pdfGen.sendPdf(res, `${rep.meta.filename_slug}.pdf`, html);
}));

router.get('/final-report.xlsx', requireModule('cost_teardown'), asyncHandler(async (req, res) => {
  const { rep, sheets } = await reportsExtrasPg.teardownFinalXlsxSheetsPg(req);
  return sendXlsx(res, `${rep.meta.filename_slug}.xlsx`, sheets);
}));

module.exports = router;
