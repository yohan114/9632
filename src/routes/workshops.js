'use strict';

// Workshops & multi-schema administration (PostgreSQL 16+).

const express = require('express');
const { requireAuth, requireCap } = require('../lib/auth');
const { requireModule } = require('../lib/permissions');
const { asyncHandler, require_, toInt } = require('../lib/http');
const audit = require('../lib/audit');
const operationsRepo = require('../db/repos/operationsRepo');
const batchAPg = require('../db/repos/batchAPostgres');
const workshopsPgAdmin = require('../db/repos/workshopsPgAdmin');

const router = express.Router();
router.use(requireAuth);

router.get('/', asyncHandler(async (req, res) => {
  res.json(await operationsRepo.listWorkshops(req.user));
}));

router.put('/:id/store', requireCap('workshops.manage'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const b = req.body || {};
  const out = await operationsRepo.setWorkshopStore(req.user, id, { own: b.own, uses: b.uses, opened: b.opened });
  await audit.recordAsync({ userId: req.user.id, entity: 'workshop_store', entityId: id, action: 'update', after: { own: b.own, uses: b.uses, opened: b.opened } });
  res.json(out);
}));

router.put('/separate', requireCap('workshops.manage'), asyncHandler(async (req, res) => {
  const on = !!(req.body && req.body.on);
  const out = await operationsRepo.setWorkshopsSeparate(req.user, on);
  await audit.recordAsync({ userId: req.user.id, entity: 'workshops_separate', action: 'update', after: { on } });
  res.json(out);
}));

router.post('/', requireCap('workshops.manage'), asyncHandler(async (req, res) => {
  const created = await operationsRepo.createWorkshop(req.user, req.body || {});
  await audit.recordAsync({ userId: req.user.id, entity: 'workshop', entityId: created.id, action: 'create', after: created });
  res.status(201).json(created);
}));

router.patch('/:id', requireCap('workshops.manage'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const b = req.body || {};
  const updated = await operationsRepo.updateWorkshop(req.user, id, b);
  if (!updated) return res.status(404).json({ error: 'No such workshop' });
  await audit.recordAsync({ userId: req.user.id, entity: 'workshop', entityId: id, action: 'update', after: updated });
  res.json(updated);
}));

router.get('/mechanics', requireModule('labour', 'view'), asyncHandler(async (req, res) => {
  res.json(await batchAPg.listWorkshopMechanics(req.user));
}));

router.get('/mechanics/:id/history', requireModule('labour', 'view'), asyncHandler(async (req, res) => {
  res.json(await batchAPg.mechanicHistory(req.user, toInt(req.params.id)));
}));

router.post('/mechanics/:id/move', requireCap('mechanics.move'), asyncHandler(async (req, res) => {
  require_(req.body, ['workshop_id']);
  const mid = toInt(req.params.id);
  const out = await operationsRepo.moveWorkshopMechanic(req.user, mid, req.body.workshop_id, req.body.from_date, req.body.note);
  await audit.recordAsync({ userId: req.user.id, entity: 'mechanic_workshop', entityId: mid, action: 'move', after: { workshop_id: req.body.workshop_id, from_date: req.body.from_date } });
  res.json(out);
}));

router.get('/databases', requireCap('workshops.manage'), asyncHandler(async (_req, res) => {
  res.json(await workshopsPgAdmin.listWorkshopDatabasesPg());
}));

router.post('/verify', requireCap('workshops.manage'), asyncHandler(async (req, res) => {
  const results = await workshopsPgAdmin.runIntegrityVerificationPg();
  await audit.recordAsync({ userId: req.user && req.user.id, entity: 'multidb_integrity', action: 'verify', after: { results } });
  res.json({ ok: true, results });
}));

router.get('/grants', requireCap('workshops.manage', 'workshops.all'), asyncHandler(async (_req, res) => {
  res.json(await workshopsPgAdmin.listStoreGrantsPg());
}));

router.get('/:id/grants', requireCap('workshops.manage', 'workshops.all'), asyncHandler(async (req, res) => {
  res.json(await workshopsPgAdmin.listStoreGrantsPg(toInt(req.params.id)));
}));

router.post('/:id/grants', requireCap('workshops.manage'), asyncHandler(async (req, res) => {
  const grant = await workshopsPgAdmin.createStoreGrantPg(req.user, { ...(req.body || {}), workshop_id: toInt(req.params.id) });
  await audit.recordAsync({ userId: req.user.id, entity: 'store_grant', entityId: grant && grant.id, action: 'create', after: grant });
  res.status(201).json(grant);
}));

router.put('/grants/:gid/approve', requireCap('workshops.manage'), asyncHandler(async (req, res) => {
  const gid = toInt(req.params.gid);
  const approved = await workshopsPgAdmin.approveStoreGrantPg(req.user, gid);
  await audit.recordAsync({ userId: req.user.id, entity: 'store_grant', entityId: gid, action: 'approve', after: approved });
  res.json(approved);
}));

router.put('/grants/:gid/suspend', requireCap('workshops.manage'), asyncHandler(async (req, res) => {
  const gid = toInt(req.params.gid);
  const suspended = await workshopsPgAdmin.updateStoreGrantStatePg(req.user, gid, 'suspended', req.body && req.body.reason);
  await audit.recordAsync({ userId: req.user.id, entity: 'store_grant', entityId: gid, action: 'suspend', reason: req.body && req.body.reason });
  res.json(suspended);
}));

router.put('/grants/:gid/revoke', requireCap('workshops.manage'), asyncHandler(async (req, res) => {
  const gid = toInt(req.params.gid);
  const revoked = await workshopsPgAdmin.updateStoreGrantStatePg(req.user, gid, 'revoked', req.body && req.body.reason);
  await audit.recordAsync({ userId: req.user.id, entity: 'store_grant', entityId: gid, action: 'revoke', reason: req.body && req.body.reason });
  res.json(revoked);
}));

module.exports = router;
