'use strict';

// Filter Stock API (PostgreSQL 16+). Mounted under requireModule('filters') in server.js.

const express = require('express');
const fmmPg = require('../db/repos/filterMechanicsMetersPostgres');
const { requireCap } = require('../lib/auth');
const { asyncHandler, require_, toInt } = require('../lib/http');
const { scopedIdempotencyGuard } = require('../lib/idempotency');
const emitter = require('../lib/emitter');
const scope = require('../lib/scope');

const router = express.Router();
router.use(scopedIdempotencyGuard('filter_stock'));

router.use(asyncHandler(async (req, res, next) => {
  const own = await scope.ownStoreAsync(req.user);
  return own
    ? res.status(409).json({ error: 'Filters are kept store by store now. Open Stores → Stock → Filter to see your store.' })
    : next();
}));

router.get('/', asyncHandler(async (req, res) => {
  res.json(await fmmPg.listFilterStock(req.user, req.query));
}));

router.get('/summary', asyncHandler(async (req, res) => {
  res.json(await fmmPg.filterStockSummary(req.user));
}));

router.get('/low-stock', asyncHandler(async (req, res) => {
  res.json(await fmmPg.filterStockLow(req.user));
}));

router.get('/:id/ledger', asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const out = await fmmPg.filterStockLedger(req.user, id);
  if (!out) return res.status(404).json({ error: 'Filter type not found' });
  res.json(out);
}));

router.post('/', requireCap('filters.stock.edit'), asyncHandler(async (req, res) => {
  const b = req.body;
  require_(b, ['filter_type']);
  const created = await fmmPg.createFilterStock(req.user, b);
  emitter.emit('filter_updated', { filter_id: created.id, action: 'create' });
  res.status(201).json(created);
}));

router.post('/:id/receive', requireCap('filters.stock.receive'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const updated = await fmmPg.receiveFilterStock(req.user, id, req.body);
  if (!updated) return res.status(404).json({ error: 'Filter type not found' });
  emitter.emit('filter_updated', { filter_id: id, action: 'receive', balance: updated.qty_in_stock });
  res.status(201).json(updated);
}));

router.post('/:id/issue', requireCap('filters.stock.issue'), asyncHandler((_req, res) => {
  res.status(410).json({ error: 'Filters are issued on the Service record, or from Stores → Issue, now. Both take them off the store\'s stock.' });
}));

module.exports = router;
