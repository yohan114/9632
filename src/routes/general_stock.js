'use strict';

// General Stock API (PostgreSQL 16+). Mounted under requireModule('stores') in server.js.

const express = require('express');
const { requireCap } = require('../lib/auth');
const { asyncHandler, require_, toInt, toNum } = require('../lib/http');
const { scopedIdempotencyGuard } = require('../lib/idempotency');
const emitter = require('../lib/emitter');
const { coreDb, workshopDb } = require('../db/runtime');
const authRepo = require('../db/repos/authRepo');
const b2Pg = require('../db/repos/batchB2Postgres');
const PricingService = require('../services/inventory/PricingService');
const IssueService = require('../services/inventory/IssueService');

const router = express.Router();
router.use(scopedIdempotencyGuard('general_stock'));

router.get('/items', asyncHandler(async (req, res) => {
  res.json(await b2Pg.generalStockItems(req.user, req.query || {}));
}));

router.get('/categories', asyncHandler(async (req, res) => {
  res.json(await b2Pg.generalStockCategories(req.user));
}));

router.get('/items/:id', asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const item = await b2Pg.generalStockItem(req.user, id);
  if (!item) return res.status(404).json({ error: 'Item not found' });
  res.json(item);
}));

router.post('/items', requireCap('general.items.edit'), asyncHandler(async (req, res) => {
  const b = req.body;
  require_(b, ['name']);
  res.status(201).json(await b2Pg.createGeneralStockItem(req.user, b));
}));

router.post('/items/:id/adjust', requireCap('general.stock.adjust'), asyncHandler(async (req, res) => {
  const ws = await workshopDb(req.user);
  const id = toInt(req.params.id);
  const out = await IssueService.adjustGeneralItem(ws, coreDb(), req, id);
  if (!out) return res.status(404).json({ error: 'Item not found' });
  emitter.emit('stock_updated', { item_id: id, action: 'adjust', kind: out.meta.kind, balance: out.meta.balanceAfter });
  res.status(201).json(out.item);
}));

router.get('/summary', asyncHandler(async (req, res) => {
  res.json(await b2Pg.generalStockSummary(req.user));
}));

router.get('/low-stock', asyncHandler(async (req, res) => {
  res.json(await b2Pg.generalStockLowStock(req.user));
}));

router.post('/items/:id/price', requireCap('general.items.price'), asyncHandler(async (req, res) => {
  const ws = await workshopDb(req.user);
  const id = toInt(req.params.id);
  const updated = await PricingService.priceStoreItem(ws, coreDb(), req, id, (req.body || {}).unit_cost, { requireGeneral: true });
  if (!updated) return res.status(404).json({ error: 'Item not found' });
  emitter.emit('stock_updated', { item_id: id, action: 'price_update' });
  res.json(updated);
}));

router.get('/suggestions', asyncHandler(async (req, res) => {
  res.json(await b2Pg.generalStockSuggestions(req.user, req.query && req.query.q));
}));

module.exports = router;
