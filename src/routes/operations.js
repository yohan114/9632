'use strict';

// Operations (multi-site Stage 7, PostgreSQL 16+).

const express = require('express');
const { requireCap } = require('../lib/auth');
const { asyncHandler, toInt } = require('../lib/http');
const permissions = require('../lib/permissions');
const scope = require('../lib/scope');
const b2Pg = require('../db/repos/batchB2Postgres');

const router = express.Router();

router.use((req, res, next) => (req.user ? next() : res.status(401).json({ error: 'Authentication required' })));

const sees = (section) => (req, res, next) => {
  if (req.user && req.user.roles && req.user.roles.includes('admin')) return next();
  if (permissions.meets(permissions.effectiveLevel(req.user, 'operations'), 'view') ||
      permissions.meets(permissions.effectiveLevel(req.user, section), 'view')) return next();
  return res.status(403).json({ error: `Your account has no view access to ${section} or operations` });
};
const headOffice = (req, res, next) => (scope.headOffice(req.user) ? next()
  : res.status(403).json({ error: 'Only head office sees every workshop at a glance.' }));

router.get('/fleet', sees('assets'), asyncHandler(async (req, res) => {
  res.json(await b2Pg.operationsFleet(req.user, req.query || {}));
}));

router.get('/places', sees('assets'), asyncHandler(async (_req, res) => {
  res.json(await b2Pg.operationsPlaces());
}));

router.get('/machines/:id/moves', sees('assets'), asyncHandler(async (req, res) => {
  res.json(await b2Pg.operationsMachineMoves(req.user, toInt(req.params.id)));
}));

router.post('/machines/:id/move', requireCap('assets.move'), asyncHandler(async (req, res) => {
  const aid = toInt(req.params.id);
  const out = await b2Pg.operationsMoveMachine(req.user, aid, req.body || {});
  if (!out) return res.status(404).json({ error: 'Machine not found' });
  res.status(201).json(out);
}));

router.get('/glance', headOffice, asyncHandler(async (_req, res) => {
  res.json(await b2Pg.operationsGlance());
}));

router.get('/glance/:ws/:what', headOffice, asyncHandler(async (req, res) => {
  const ws = toInt(req.params.ws);
  res.json(await b2Pg.operationsGlanceDetail(ws, req.params.what));
}));

router.get('/handovers', sees('jobs'), asyncHandler(async (req, res) => {
  res.json(await b2Pg.operationsHandovers(req.user, req.query.days));
}));

module.exports = router;
