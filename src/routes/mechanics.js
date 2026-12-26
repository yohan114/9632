'use strict';

const express = require('express');
const fmmPg = require('../db/repos/filterMechanicsMetersPostgres');
const { requireCap } = require('../lib/auth');
const { asyncHandler, require_, toInt } = require('../lib/http');
const mechanics = require('../lib/mechanics');
const { requireModule } = require('../lib/permissions');

const router = express.Router();

router.get('/', asyncHandler(async (req, res) => {
  res.json(await fmmPg.listMechanics(req.user, req.query));
}));

router.post('/', requireCap('mechanics.create', 'attendance.record'), asyncHandler(async (req, res) => {
  require_(req.body, ['name']);
  res.status(201).json(await fmmPg.createMechanic(req.user, req.body));
}));

router.post('/:id/resign', requireCap('mechanics.create', 'mechanics.edit', 'labour.rates.edit', 'dailywork.edit'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const out = await fmmPg.setMechanicActive(req.user, id, false);
  if (!out) return res.status(404).json({ error: 'Mechanic not found' });
  res.json(out);
}));

router.post('/:id/reinstate', requireCap('mechanics.create', 'mechanics.edit', 'labour.rates.edit', 'dailywork.edit'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const out = await fmmPg.setMechanicActive(req.user, id, true);
  if (!out) return res.status(404).json({ error: 'Mechanic not found' });
  res.json(out);
}));

router.post('/:id/transfer', requireCap('mechanics.move', 'workshops.manage'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  res.json(await fmmPg.transferMechanic(req.user, id, req.body));
}));

router.patch('/:id', requireCap('mechanics.create', 'mechanics.edit', 'labour.rates.edit', 'attendance.record'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const out = await fmmPg.updateMechanic(req.user, id, req.body);
  if (!out) return res.status(404).json({ error: 'Mechanic not found' });
  res.json(out);
}));

router.post('/resolve', asyncHandler((req, res) => {
  require_(req.body, ['text']);
  res.json({ split: mechanics.splitMechanics(req.body.text), resolved: { resolved: false, name: req.body.text } });
}));

router.get('/rates', requireModule('labour'), asyncHandler(async (req, res) => {
  res.json(await fmmPg.listRates(req.user));
}));

router.post('/rates', requireCap('labour.rates.edit'), asyncHandler(async (req, res) => {
  const b = req.body;
  require_(b, ['mechanic', 'rate']);
  res.status(201).json(await fmmPg.upsertRate(req.user, { role: b.mechanic, rate: b.rate, effective_from: b.effective_from }));
}));

router.get('/unassigned', requireModule('labour'), asyncHandler(async (req, res) => {
  res.json(await fmmPg.listUnassignedMechanics(req.user));
}));

router.get('/aliases', requireModule('aliases'), asyncHandler(async (req, res) => {
  res.json(await fmmPg.listMechanicAliases(req.user));
}));

router.get('/:id', requireModule('labour'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const data = await fmmPg.getMechanicById(req.user, id);
  if (!data) return res.status(404).json({ error: 'Mechanic not found' });
  res.json({ mechanic: data, transfers: data.history || [], rates: [] });
}));

router.post('/aliases/:id/link', requireCap('aliases.mechanic.resolve'), asyncHandler(async (req, res) => {
  require_(req.body, ['mechanic_id']);
  const id = toInt(req.params.id);
  res.json(await fmmPg.linkMechanicAlias(req.user, id, toInt(req.body.mechanic_id)));
}));

module.exports = router;
