'use strict';

const express = require('express');
const { requireAuth, requireCap, hasCap } = require('../lib/auth');
const { requireModule } = require('../lib/permissions');
const { asyncHandler, toInt } = require('../lib/http');
const clampLimit = (v, def, max) => Math.min(Math.max(toInt(v, def) || def, 1), max);
const rc = require('../lib/running_charts');

const router = express.Router();
router.use(requireAuth, requireModule('running_charts'));

const MAX_UPLOAD_BYTES = 45 * 1024 * 1024;

function isAllSitesUser(user) {
  if (!user) return false;
  if (user.roles && user.roles.includes('admin')) return true;
  return Boolean(user.isAllSitesMode || hasCap(user, 'fuel.all_sites', 'workshops.all'));
}

function getPinnedProjectId(user) {
  if (!user) return null;
  const raw = user.activeProjectId != null ? user.activeProjectId : user.project_id;
  return raw != null && raw !== '' ? Number(raw) : null;
}

function resolveScopedProjectId(req, requestedRaw, { required = false } = {}) {
  const requested = requestedRaw != null && requestedRaw !== '' ? toInt(requestedRaw) : null;
  const pinned = getPinnedProjectId(req.user);
  if (!isAllSitesUser(req.user) && pinned) {
    if (requested && requested !== pinned) {
      const err = new Error('Forbidden: Running chart data belongs to another site/project');
      err.status = 403;
      throw err;
    }
    return pinned;
  }
  if (required && !requested) {
    const err = new Error('project_id is required');
    err.status = 400;
    throw err;
  }
  return requested;
}

function parseUploadBody(body) {
  const filename = String((body && body.filename) || 'running_chart.xlsx').trim();
  if (body && typeof body.csv_text === 'string' && body.csv_text.trim()) {
    const buffer = Buffer.from(body.csv_text, 'utf8');
    return { buffer, filename: filename.endsWith('.csv') ? filename : `${filename}.csv` };
  }

  let rawB64 = (body && (body.base64 || body.data_url)) || '';
  if (typeof rawB64 !== 'string' || !rawB64.trim()) {
    const err = new Error('Workbook file payload (base64, data_url, or csv_text) is required');
    err.status = 400;
    throw err;
  }
  const commaIdx = rawB64.indexOf(',');
  if (rawB64.startsWith('data:') && commaIdx >= 0) {
    rawB64 = rawB64.slice(commaIdx + 1);
  }
  const buffer = Buffer.from(rawB64.replace(/\s+/g, ''), 'base64');
  if (!buffer.length) {
    const err = new Error('Uploaded file payload is empty');
    err.status = 400;
    throw err;
  }
  if (buffer.length > MAX_UPLOAD_BYTES) {
    const err = new Error('Uploaded workbook exceeds 45 MB limit');
    err.status = 413;
    throw err;
  }
  return { buffer, filename };
}

router.get('/meta', requireCap('running_charts.view'), asyncHandler(async (req, res) => {
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (b2Pg.isPg()) return res.json(await b2Pg.runningChartsMeta(req.user));
  const allProjects = rc.listProjects();
  const pinned = getPinnedProjectId(req.user);
  const projects = !isAllSitesUser(req.user) && pinned
    ? allProjects.filter((p) => Number(p.id) === pinned)
    : allProjects;
  res.json({
    projects,
    standard_rates: rc.listStandardRates(),
    active_project_id: pinned || null,
    is_all_sites: isAllSitesUser(req.user),
  });
}));

router.get('/standard-rates', requireCap('running_charts.view'), asyncHandler(async (req, res) => {
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (b2Pg.isPg()) return res.json({ rates: await b2Pg.runningChartsStandardRates(req.user) });
  res.json({ rates: rc.listStandardRates() });
}));

router.get('/', requireCap('running_charts.view'), asyncHandler(async (req, res) => {
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (b2Pg.isPg()) return res.json(await b2Pg.listRunningCharts(req.user, req.query || {}));
  const projectId = resolveScopedProjectId(req, req.query.project_id, { required: false });
  const result = rc.listEntries({
    projectId,
    yearMonth: req.query.month || req.query.year_month || null,
    assetId: toInt(req.query.asset_id),
    vehicle: req.query.vehicle || null,
    rChartNo: req.query.r_chart_no || null,
    anomalyOnly: req.query.anomaly_only === '1' || req.query.anomaly_only === 'true',
    sheetKind: req.query.sheet_kind || null,
    sort: req.query.sort || null,
    limit: clampLimit(req.query.limit, 500, 5000),
  });
  res.json(result);
}));

router.post('/preview', requireCap('running_charts.import'), asyncHandler(async (req, res) => {
  const { buffer, filename } = parseUploadBody(req.body);
  const projectId = resolveScopedProjectId(req, req.body && req.body.project_id, { required: false });
  const preview = await rc.previewWorkbook({
    buffer,
    filename,
    projectId,
    yearMonthOverride: req.body && (req.body.year_month || req.body.month),
    sheetKindHint: req.body && req.body.sheet_kind,
  });
  res.json(preview);
}));

router.post('/commit', requireCap('running_charts.import'), asyncHandler(async (req, res) => {
  const { buffer, filename } = parseUploadBody(req.body);
  const projectId = resolveScopedProjectId(req, req.body && req.body.project_id, { required: true });
  const result = await rc.commitImport({
    buffer,
    filename,
    projectId,
    yearMonthOverride: req.body && (req.body.year_month || req.body.month),
    sheetKindHint: req.body && req.body.sheet_kind,
    notes: req.body && req.body.notes,
    userId: req.user.id,
  });
  res.status(result.idempotent_replay ? 200 : 201).json(result);
}));

router.get('/consumption-audit', requireCap('running_charts.view'), asyncHandler(async (req, res) => {
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (b2Pg.isPg()) return res.json(await b2Pg.runningChartsConsumptionAudit(req.user, req.query || {}));
  const projectId = resolveScopedProjectId(req, req.query.project_id, { required: false });
  const audit = rc.getConsumptionAudit({
    projectId,
    yearMonth: req.query.month || req.query.year_month || null,
    sheetKind: req.query.sheet_kind || null,
  });
  res.json(audit);
}));

router.get('/reconciliation', requireCap('running_charts.view'), asyncHandler(async (req, res) => {
  const projectId = resolveScopedProjectId(req, req.query.project_id, { required: true });
  const yearMonth = String(req.query.month || req.query.year_month || '').trim();
  if (!/^\d{4}-\d{2}$/.test(yearMonth)) {
    return res.status(400).json({ error: 'Valid month (YYYY-MM) query parameter is required' });
  }
  const recon = rc.reconcileMonth({ projectId, yearMonth });
  res.json(recon);
}));

const handleCorrectEntry = asyncHandler(async (req, res) => {
  const body = req.body || {};
  const pinned = getPinnedProjectId(req.user);
  const updated = rc.correctEntry({
    entryId: toInt(req.params.id),
    startMeter: body.start_meter !== undefined ? body.start_meter : body.corrected_start_meter,
    endMeter: body.end_meter !== undefined ? body.end_meter : body.corrected_end_meter,
    workedUnits: body.worked_units !== undefined ? body.worked_units : body.corrected_worked_units,
    clockHours: body.clock_hours !== undefined ? body.clock_hours : body.corrected_clock_hours,
    reason: body.reason || body.correction_note,
    userId: req.user.id,
    checkProjectAccess: (pid) => {
      if (!isAllSitesUser(req.user) && pinned && Number(pid) !== pinned) {
        const err = new Error('Forbidden: Running chart entry belongs to another site/project');
        err.status = 403;
        throw err;
      }
    },
  });
  res.json({ entry: updated });
});

router.patch('/entries/:id', requireCap('running_charts.correct'), handleCorrectEntry);
router.post('/entries/:id/correct', requireCap('running_charts.correct'), handleCorrectEntry);

router.post('/imports/:id/verify', requireCap('running_charts.verify'), asyncHandler(async (req, res) => {
  const pinned = getPinnedProjectId(req.user);
  const verified = rc.verifyImport({
    importId: toInt(req.params.id),
    notes: req.body && req.body.notes,
    userId: req.user.id,
    checkProjectAccess: (pid) => {
      if (!isAllSitesUser(req.user) && pinned && Number(pid) !== pinned) {
        const err = new Error('Forbidden: Import batch belongs to another site/project');
        err.status = 403;
        throw err;
      }
    },
  });
  res.json(verified);
}));

router.get('/export.xlsx', requireCap('running_charts.export'), asyncHandler(async (req, res) => {
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (b2Pg.isPg()) {
    const data = await b2Pg.listRunningCharts(req.user, req.query || {});
    const { sendXlsx } = require('../lib/export');
    return sendXlsx(res, 'running-charts.xlsx', [{
      name: 'Running Charts',
      columns: [
        { header: 'ID', key: 'id', width: 10 },
        { header: 'Vehicle', key: 'asset_code', width: 16 },
        { header: 'Site', key: 'project_name', width: 22 },
      ],
      rows: data.entries || [],
    }]);
  }
  const projectId = resolveScopedProjectId(req, req.query.project_id, { required: false });
  const yearMonth = req.query.month || req.query.year_month || null;
  const wb = await rc.buildExportWorkbook({ projectId, yearMonth });
  const suffix = `${projectId ? `p${projectId}-` : ''}${yearMonth || 'all'}`.replace(/[^a-zA-Z0-9_-]/g, '');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="running-charts-${suffix}.xlsx"`);
  await wb.xlsx.write(res);
  res.end();
}));

module.exports = router;
