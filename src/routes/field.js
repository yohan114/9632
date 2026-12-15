'use strict';

// Field work (multi-site Stage 6, src/lib/field.js).
//
//   GET   /board                 open field jobs, the machines still down first     (Job Cards view)
//   GET   /month?month=          a month of field work, per job and per site         (Job Cards view)
//   GET   /places                the projects and sites a field job can be at        (Job Cards view)
//   GET   /settings              the rate per km for the field vehicle               (Job Cards view)
//   PUT   /settings              change it                                           jobs.settings
//   POST  /breakdown             report a breakdown: opens a field job card now      jobs.breakdown
//   GET   /jobs/:id              one card's field side                               (Job Cards view)
//   PATCH /jobs/:id              in the field or not, site, times, km                jobs.field
//   POST  /jobs/:id/arrived      the mechanic arrived — now                          jobs.field
//   POST  /jobs/:id/working      the machine is working again — now                  jobs.field
//
// Mounted outside the Job Cards section gate, like attendance: reading needs Job Cards view; each
// write is decided by its capability — so an assistant transport manager, who only views job cards,
// can still report a breakdown. With the workshops kept apart, a card of another workshop is out of
// reach (Stage 3).

const express = require('express');
const { get } = require('../db');
const { requireCap } = require('../lib/auth');
const { asyncHandler, toInt } = require('../lib/http');
const permissions = require('../lib/permissions');
const scope = require('../lib/scope');
const field = require('../lib/field');
const emitter = require('../lib/emitter');
const audit = require('../lib/audit');
const operationsRepo = require('../db/repos/operationsRepo');

const router = express.Router();

router.use((req, res, next) => {
  if (!req.user) return res.status(401).json({ error: 'Authentication required' });
  if (req.user.roles && req.user.roles.includes('admin')) return next();
  if (permissions.meets(permissions.effectiveLevel(req.user, 'field'), 'view') ||
      permissions.meets(permissions.effectiveLevel(req.user, 'jobs'), 'view')) return next();
  return res.status(403).json({ error: 'Your account has no view access to field or jobs' });
});
router.param('id', (req, res, next, id) => {
  if (operationsRepo.isPg()) return next();
  return scope.jobParam(req, res, next, id);
});

router.get('/', asyncHandler(async (req, res) => {
  if (operationsRepo.isPg()) return res.json(await operationsRepo.fieldBoard(req.user));
  res.json(field.board(req.user));
}));

router.get('/board', asyncHandler(async (req, res) => {
  if (operationsRepo.isPg()) return res.json(await operationsRepo.fieldBoard(req.user));
  res.json(field.board(req.user));
}));

router.get('/month', asyncHandler(async (req, res) => {
  const ym = String(req.query.month || (operationsRepo.isPg() ? operationsRepo.todayIso() : field.nowStamp()).slice(0, 7)).slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(ym)) return res.status(400).json({ error: 'A valid ?month=YYYY-MM is required' });
  if (operationsRepo.isPg()) return res.json(await operationsRepo.fieldMonth(req.user, ym));
  res.json(field.month(ym, scope.reportWorkshop(req.user, req.query.workshop_id).ws));
}));

// The projects and sites a field job can be at (the Stage 2 places list, without the workshops).
router.get('/places', asyncHandler(async (_req, res) => {
  if (operationsRepo.isPg()) return res.json(await operationsRepo.fieldPlaces());
  res.json(require('../lib/places').list().filter((p) => p.kind !== 'workshop'));
}));

router.get('/settings', asyncHandler(async (_req, res) => {
  if (operationsRepo.isPg()) return res.json(await operationsRepo.fieldSettings());
  res.json(field.settings());
}));
router.put('/settings', requireCap('jobs.settings'), asyncHandler(async (req, res) => {
  if (operationsRepo.isPg()) {
    const out = await operationsRepo.saveFieldSettings(req.user, req.body || {});
    return res.json(out);
  }
  const out = field.saveSettings(req.user, req.body || {});
  audit.record({ userId: req.user && req.user.id, entity: 'field_settings', action: 'update', after: out });
  res.json(out);
}));

router.post('/breakdown', requireCap('jobs.breakdown'), asyncHandler(async (req, res) => {
  if (operationsRepo.isPg()) {
    const job = await operationsRepo.reportFieldBreakdown(req.user, req.body || {});
    emitter.emit('job_updated', { job_id: job.id, action: 'create' });
    emitter.emit('dashboard_refresh', { reason: 'breakdown' });
    return res.status(201).json({ job, field: field.viewFromDailyWork(job, []) });
  }
  const job = field.reportBreakdown(req.user, req.body || {});
  audit.record({ userId: req.user && req.user.id, entity: 'field_breakdown', entityId: job.id, action: 'create', after: { job_no: job.job_no, asset_id: job.asset_id } });
  emitter.emit('job_updated', { job_id: job.id, action: 'create' });
  emitter.emit('dashboard_refresh', { reason: 'breakdown' });
  res.status(201).json({ job, field: field.view(job) });
}));

router.get('/jobs/:id', asyncHandler(async (req, res) => {
  const isPg = operationsRepo.isPg();
  const job = isPg
    ? await operationsRepo.fieldJob(req.user, toInt(req.params.id))
    : get('SELECT * FROM job_cards WHERE id = ?', toInt(req.params.id));
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(isPg ? field.viewFromDailyWork(job, []) : field.view(job));
}));

router.patch('/jobs/:id', requireCap('jobs.field'), asyncHandler(async (req, res) => {
  const jid = toInt(req.params.id);
  if (operationsRepo.isPg()) {
    const job = await operationsRepo.updateFieldJob(req.user, jid, req.body || {});
    emitter.emit('job_updated', { job_id: jid, action: 'field' });
    return res.json(field.viewFromDailyWork(job, []));
  }
  const out = field.update(req.user, jid, req.body || {});
  audit.record({ userId: req.user && req.user.id, entity: 'field_job', entityId: jid, action: 'update', after: req.body || {} });
  emitter.emit('job_updated', { job_id: jid, action: 'field' });
  res.json(out);
}));

router.post('/jobs/:id/:step(arrived|working)', requireCap('jobs.field'), asyncHandler(async (req, res) => {
  const jid = toInt(req.params.id);
  if (operationsRepo.isPg()) {
    const job = await operationsRepo.stampFieldJob(req.user, jid, req.params.step);
    emitter.emit('job_updated', { job_id: jid, action: 'field' });
    emitter.emit('dashboard_refresh', { reason: 'field' });
    return res.json(field.viewFromDailyWork(job, []));
  }
  const out = field.stamp(req.user, jid, req.params.step);
  audit.record({ userId: req.user && req.user.id, entity: 'field_job', entityId: jid, action: `stamp_${req.params.step}`, after: out });
  emitter.emit('job_updated', { job_id: jid, action: 'field' });
  emitter.emit('dashboard_refresh', { reason: 'field' });
  res.json(out);
}));

module.exports = router;
