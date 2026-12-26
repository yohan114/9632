'use strict';

// Field work (multi-site Stage 6, PostgreSQL 16+).

const express = require('express');
const { requireCap } = require('../lib/auth');
const { asyncHandler, toInt } = require('../lib/http');
const permissions = require('../lib/permissions');
const field = require('../lib/field');
const emitter = require('../lib/emitter');
const operationsRepo = require('../db/repos/operationsRepo');

const router = express.Router();

router.use((req, res, next) => {
  if (!req.user) return res.status(401).json({ error: 'Authentication required' });
  if (req.user.roles && req.user.roles.includes('admin')) return next();
  if (permissions.meets(permissions.effectiveLevel(req.user, 'field'), 'view') ||
      permissions.meets(permissions.effectiveLevel(req.user, 'jobs'), 'view')) return next();
  return res.status(403).json({ error: 'Your account has no view access to field or jobs' });
});

router.get('/', asyncHandler(async (req, res) => {
  res.json(await operationsRepo.fieldBoard(req.user));
}));

router.get('/board', asyncHandler(async (req, res) => {
  res.json(await operationsRepo.fieldBoard(req.user));
}));

router.get('/month', asyncHandler(async (req, res) => {
  const ym = String(req.query.month || operationsRepo.todayIso().slice(0, 7)).slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(ym)) return res.status(400).json({ error: 'A valid ?month=YYYY-MM is required' });
  res.json(await operationsRepo.fieldMonth(req.user, ym));
}));

router.get('/places', asyncHandler(async (_req, res) => {
  res.json(await operationsRepo.fieldPlaces());
}));

router.get('/settings', asyncHandler(async (_req, res) => {
  res.json(await operationsRepo.fieldSettings());
}));

router.put('/settings', requireCap('jobs.settings'), asyncHandler(async (req, res) => {
  res.json(await operationsRepo.saveFieldSettings(req.user, req.body || {}));
}));

router.post('/breakdown', requireCap('jobs.breakdown'), asyncHandler(async (req, res) => {
  const job = await operationsRepo.reportFieldBreakdown(req.user, req.body || {});
  emitter.emit('job_updated', { job_id: job.id, action: 'create' });
  emitter.emit('dashboard_refresh', { reason: 'breakdown' });
  res.status(201).json({ job, field: field.viewFromDailyWork(job, []) });
}));

router.get('/jobs/:id', asyncHandler(async (req, res) => {
  const job = await operationsRepo.fieldJob(req.user, toInt(req.params.id));
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(field.viewFromDailyWork(job, []));
}));

router.patch('/jobs/:id', requireCap('jobs.field'), asyncHandler(async (req, res) => {
  const jid = toInt(req.params.id);
  const job = await operationsRepo.updateFieldJob(req.user, jid, req.body || {});
  emitter.emit('job_updated', { job_id: jid, action: 'field' });
  res.json(field.viewFromDailyWork(job, []));
}));

router.post('/jobs/:id/:step(arrived|working)', requireCap('jobs.field'), asyncHandler(async (req, res) => {
  const jid = toInt(req.params.id);
  const job = await operationsRepo.stampFieldJob(req.user, jid, req.params.step);
  emitter.emit('job_updated', { job_id: jid, action: 'field' });
  emitter.emit('dashboard_refresh', { reason: 'field' });
  res.json(field.viewFromDailyWork(job, []));
}));

module.exports = router;
