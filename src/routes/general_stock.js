'use strict';

// General Stock API (PostgreSQL 16+). Mounted under requireModule('stores') in server.js.

const express = require('express');
const { requireCap } = require('../lib/auth');
const { asyncHandler, require_, toInt, toNum } = require('../lib/http');
const emitter = require('../lib/emitter');
const { workshopDb } = require('../db/runtime');
const authRepo = require('../db/repos/authRepo');
const b2Pg = require('../db/repos/batchB2Postgres');

const router = express.Router();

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
  const s = ws.schema;
  const id = toInt(req.params.id);
  const item = await ws.get(`SELECT id, name, balance, min_stock, unit_cost FROM ${s}.store_items WHERE id = ? AND is_general = TRUE`, [id]);
  if (!item) return res.status(404).json({ error: 'Item not found' });
  const b = req.body || {};
  const rawKind = String(b.txn_type || b.kind || '').toLowerCase();
  const kind = rawKind === 'in' ? 'receipt' : rawKind === 'out' ? 'issue' : (['receipt', 'issue', 'adjustment'].includes(rawKind) ? rawKind : null);
  if (!kind) return res.status(400).json({ error: 'txn_type must be receipt, issue or adjustment' });
  const qtyMag = Math.abs(toNum(b.qty, 0));
  if (kind !== 'adjustment' && !(qtyMag > 0)) return res.status(400).json({ error: 'Enter a quantity greater than 0' });
  const jobId = b.job_id != null && b.job_id !== '' ? toInt(b.job_id) : null;
  let job = null;
  if (jobId) {
    job = await ws.get(`SELECT id, job_no, status, asset_id, project_id FROM ${s}.job_cards WHERE id = ?`, [jobId]);
    if (!job) return res.status(400).json({ error: 'Unknown job_id' });
  }
  const prev = Number(item.balance) || 0;
  let signed;
  let balanceAfter;
  if (kind === 'receipt') { signed = qtyMag; balanceAfter = prev + qtyMag; }
  else if (kind === 'issue') { signed = -qtyMag; balanceAfter = prev - qtyMag; }
  else { balanceAfter = qtyMag; signed = qtyMag - prev; }
  const explicitPrice = b.unit_price === '' || b.unit_price == null ? null : toNum(b.unit_price);
  const txnPrice = explicitPrice != null ? explicitPrice : ((kind === 'issue' || jobId) && item.unit_cost != null ? Number(item.unit_cost) : null);
  const assetId = toInt(b.asset_id) || (job ? job.asset_id : null);
  const projectId = toInt(b.project_id) || (job ? job.project_id : null);
  const txnDate = b.txn_date || new Date().toISOString().slice(0, 10);
  await ws.withTransaction(async (txDb) => {
    await txDb.run(
      `INSERT INTO ${s}.general_item_txns (store_item_id, txn_type, qty, balance_after, unit_price, asset_id, project_id, job_id, ref, txn_date)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, kind, signed, balanceAfter, txnPrice, assetId || null, projectId || null, jobId || null, b.reason || b.ref || b.note || null, txnDate]
    );
    await txDb.run(`UPDATE ${s}.store_items SET balance = ? WHERE id = ?`, [balanceAfter, id]);
  });
  await authRepo.auditAsync({
    userId: req.user.id, entity: 'store_item', entityId: id, action: 'stock_adjust',
    after: { kind, qty: signed, balance: balanceAfter, job_id: jobId }, reason: b.reason || b.note || null,
  }).catch(() => {});
  emitter.emit('stock_updated', { item_id: id, action: 'adjust', kind, balance: balanceAfter });
  const updated = await ws.get(`SELECT * FROM ${s}.store_items WHERE id = ?`, [id]);
  res.status(201).json({ ...updated, balance: Number(updated.balance || 0), unit_cost: updated.unit_cost == null ? null : Number(updated.unit_cost) });
}));

router.get('/summary', asyncHandler(async (req, res) => {
  res.json(await b2Pg.generalStockSummary(req.user));
}));

router.get('/low-stock', asyncHandler(async (req, res) => {
  res.json(await b2Pg.generalStockLowStock(req.user));
}));

router.post('/items/:id/price', requireCap('general.items.price'), asyncHandler(async (req, res) => {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const id = toInt(req.params.id);
  const item = await ws.get(`SELECT id, name, unit_cost FROM ${s}.store_items WHERE id = ? AND is_general = TRUE`, [id]);
  if (!item) return res.status(404).json({ error: 'Item not found' });
  const raw = (req.body || {}).unit_cost;
  let priceVal = null;
  if (raw != null && String(raw).trim() !== '') {
    priceVal = toNum(String(raw).replace(/,/g, '').trim());
    if (priceVal == null || !Number.isFinite(priceVal)) return res.status(400).json({ error: 'Price must be a number' });
    if (priceVal < 0) return res.status(400).json({ error: 'Price cannot be negative' });
  }
  await ws.withTransaction(async (txDb) => {
    await txDb.run(`UPDATE ${s}.store_items SET unit_cost = ? WHERE id = ?`, [priceVal, id]);
    if (priceVal != null && priceVal > 0) {
      await txDb.run(`UPDATE ${s}.general_item_txns SET unit_price = ? WHERE store_item_id = ? AND (unit_price IS NULL OR unit_price <= 0)`, [priceVal, id]);
      await txDb.run(
        `UPDATE ${s}.issues SET unit_price = ?, store_item_id = COALESCE(store_item_id, ?)
          WHERE (unit_price IS NULL OR unit_price <= 0)
            AND (store_item_id = ? OR (store_item_id IS NULL AND grn_id IS NULL AND mrn_line_id IS NULL AND LOWER(TRIM(description)) = LOWER(TRIM(?))))`,
        [priceVal, id, id, item.name]
      );
    }
  });
  await authRepo.auditAsync({
    userId: req.user.id, entity: 'store_item', entityId: id, action: 'price_update',
    before: { unit_cost: item.unit_cost }, after: { unit_cost: priceVal },
  }).catch(() => {});
  const updated = await ws.get(`SELECT * FROM ${s}.store_items WHERE id = ?`, [id]);
  res.json({ ...updated, balance: Number(updated.balance || 0), unit_cost: updated.unit_cost == null ? null : Number(updated.unit_cost) });
}));

router.get('/suggestions', asyncHandler(async (req, res) => {
  res.json(await b2Pg.generalStockSuggestions(req.user, req.query && req.query.q));
}));

module.exports = router;
