'use strict';

const express = require('express');
const { requireAuth, requireCap } = require('../lib/auth');
const { asyncHandler, toInt } = require('../lib/http');
const batchAPg = require('../db/repos/batchAPostgres');

const router = express.Router();

router.use(requireAuth);

router.get('/pending', asyncHandler(async (req, res) => {
  const list = await batchAPg.listPendingDualAuth(req.user);
  res.json({ total: list.length, requests: list });
}));

router.get('/integrity', requireCap('system.status', 'access.manage'), asyncHandler(async (_req, res) => {
  res.json(await batchAPg.verifyLedgerIntegrity());
}));

router.post('/:id/approve', requireCap('dual_auth.override'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const note = req.body.note ? String(req.body.note).trim() : '';
  const out = await batchAPg.approveDualAuth(req.user, id, note);
  const { status, ...body } = out;
  res.status(status).json(body);
}));

router.post('/:id/reject', requireCap('dual_auth.override'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const note = req.body.note ? String(req.body.note).trim() : 'Rejected by second reviewer';
  const out = await batchAPg.rejectDualAuth(req.user, id, note);
  const { status, ...body } = out;
  res.status(status).json(body);
}));

router.get('/users/:userId/workshops', requireCap('users.manage', 'access.manage'), asyncHandler(async (req, res) => {
  const userId = toInt(req.params.userId);
  const workshops = await batchAPg.workshopsForUser(userId);
  res.json({ user_id: userId, workshops });
}));

router.post('/users/:userId/workshops', requireCap('users.manage', 'access.manage'), asyncHandler(async (req, res) => {
  const userId = toInt(req.params.userId);
  const workshopIds = Array.isArray(req.body.workshop_ids) ? req.body.workshop_ids.map(Number).filter(Boolean) : [];
  const primaryId = toInt(req.body.primary_workshop_id) || (workshopIds[0] || null);
  const workshops = await batchAPg.setUserWorkshops(userId, workshopIds, primaryId);
  res.json({ ok: true, user_id: userId, workshops });
}));

module.exports = router;
