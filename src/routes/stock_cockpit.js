'use strict';

const express = require('express');
const ocPg = require('../db/repos/outsourcingCockpitPostgres');
const storesRepo = require('../db/repos/storesRepo');
const { coreDb } = require('../db/runtime');
const { requireAuth, requireCap } = require('../lib/auth');
const { asyncHandler, toInt, toNum } = require('../lib/http');
const { scopedIdempotencyGuard } = require('../lib/idempotency');
const { fail, storeScope, location, workshopStore, workshopId } = require('../lib/storesAsync');
const MrnService = require('../services/inventory/MrnService');
const emitter = require('../lib/emitter');

const router = express.Router();
router.use(scopedIdempotencyGuard('stock_cockpit', {
  skip: (req) => req.path === '/create-reorder-mrn',
}));

router.get('/overview', requireAuth, asyncHandler(async (req, res) => {
  res.json(await ocPg.cockpitOverview(req.user, req.query || {}));
}));

router.get('/search', requireAuth, asyncHandler(async (req, res) => {
  res.json(await ocPg.cockpitSearch(req.user, req.query));
}));

router.post('/create-reorder-mrn', requireCap('stores.reorder_mrn'), asyncHandler(async (req, res) => {
  const b = req.body || {};
  const items = Array.isArray(b.items) ? b.items : [];
  if (!items.length) return res.status(400).json({ error: 'At least one item must be selected to generate a restock MRN' });

  const lines = items
    .map((it) => {
      const desc = String(it.name || it.description || '').trim();
      if (!desc) return null;
      const rawSrc = String(it.purchase_source || 'head_office').toLowerCase().replace(/\s+/g, '_');
      const source = ['head_office', 'local_purchase'].includes(rawSrc) ? rawSrc : (rawSrc === 'local' ? 'local_purchase' : 'head_office');
      return {
        store_item_id: toInt(it.store_item_id) || (it.section === 'general' ? toInt(it.item_id) : null),
        stock_item_id: toInt(it.stock_item_id) || null,
        description: desc,
        qty: Math.max(1, toNum(it.qty, 1)),
        unit: String(it.unit || 'nos').trim(),
        category: String(it.category || 'General Items').trim(),
        purchase_source: source,
        reorder_level: toNum(it.reorder_level, 0),
      };
    })
    .filter(Boolean);
  if (!lines.length) return res.status(400).json({ error: 'At least one valid item description is required' });

  const purpose = b.purpose ? String(b.purpose).trim() : `Restock: Central Stock Cockpit (${lines.length} items)`;
  const repo = await storesRepo.forUser(req.user);

  const storeFor = async (tx, _req, access, id, action) => {
    const fallbackId = access.primary
      || (access.global && (await workshopStore(tx, await workshopId(tx, req.user)))?.id)
      || (await coreDb().get('SELECT id FROM core.store_locations WHERE active = TRUE ORDER BY is_default DESC, id LIMIT 1'))?.id
      || null;
    const loc = await location(tx, id || fallbackId);
    if (!loc && !id) fail(403, 'No store assigned — contact administrator');
    if (!loc) fail(400, 'Unknown or inactive store location');
    access.assert(loc.id, action);
    return loc;
  };
  const document = async (tx, _type, id) => {
    const row = await tx.get('SELECT * FROM mrn WHERE id = ?', Number(id));
    if (!row) fail(404, 'MRN not found');
    return row;
  };

  const result = await repo.mutation(req, 'cockpit_reorder_mrn', async (tx) => {
    const access = await storeScope(tx, req.user);
    const out = await MrnService.createMrn(tx, req, access, {
      request_type: 'general',
      purpose,
      target_store_location_id: toInt(b.target_store_location_id || b.store_location_id) || null,
      lines,
    }, {
      storeFor,
      document,
      autoCreateStoreItem: true,
      auditMeta: { source: 'stock_cockpit' },
    });
    return {
      status: 201,
      body: { success: true, mrn_id: out.mrn.id, mrn_no: out.mrn.mrn_no, lines_count: out.lines.length },
      event: 'data_changed',
      eventData: { entity: 'mrn', action: 'create', id: out.mrn.id },
    };
  });

  if (!result.replayed && result.event) emitter.emit(result.event, result.eventData);
  return storesRepo.sendResult(res, result);
}));

router.get('/negative-stock', requireAuth, requireCap('stores.view'), asyncHandler(async (req, res) => {
  res.json(await ocPg.cockpitNegativeStock(req.user));
}));

router.post('/reconcile-negative', requireAuth, requireCap('stores.count.approve'), asyncHandler(async (req, res) => {
  const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];
  res.json(await ocPg.reconcileNegativeItemsPg(items, req.user));
}));

router.post('/sync-oil-cache', requireAuth, requireCap('stores.count.approve'), asyncHandler(async (req, res) => {
  res.json(await ocPg.syncOilStockCachePg(req.user));
}));

router.get('/guard-policy', requireAuth, requireCap('stores.view'), asyncHandler(async (_req, res) => {
  res.json(await ocPg.getGuardPolicy());
}));

router.post('/guard-policy', requireAuth, requireCap('stores.count.approve'), asyncHandler(async (req, res) => {
  res.json(await ocPg.setGuardPolicy(req.user, req.body));
}));

module.exports = router;
