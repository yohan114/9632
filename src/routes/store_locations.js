'use strict';

/**
 * Physical Store Locations REST Router (PostgreSQL 16+).
 */

const express = require('express');
const { requireAuth, requireCap } = require('../lib/auth');
const { asyncHandler, toInt } = require('../lib/http');
const { scopedIdempotencyGuard } = require('../lib/idempotency');
const pgRepo = require('../db/repos/storeLocationsPostgres');

const router = express.Router();
router.use(requireAuth);
router.use(scopedIdempotencyGuard('store_locations'));

router.get('/', requireCap('stores.locations.view'), asyncHandler(async (req, res) => {
  const activeOnly = req.query.active_only === 'true' || req.query.activeOnly === 'true';
  const type = req.query.type ? String(req.query.type).trim() : undefined;
  const parentStoreId = req.query.parent_store_id !== undefined ? toInt(req.query.parent_store_id) : undefined;
  const siteId = req.query.site_id ? toInt(req.query.site_id) : undefined;
  const workshopId = req.query.workshop_id ? toInt(req.query.workshop_id) : undefined;

  res.json(await pgRepo.listStoreLocations({ activeOnly, type, parentStoreId, siteId, workshopId }, req.user));
}));

router.get('/tree', requireCap('stores.locations.view'), asyncHandler(async (req, res) => {
  res.json(await pgRepo.getStoreHierarchyTree(req.user));
}));

router.get('/reconciliation', requireCap('stores.locations.view'), asyncHandler(async (req, res) => {
  res.json(await pgRepo.reconcileLegacyAndPhysicalStores(req.user));
}));

router.get('/in-transit', requireCap('stores.locations.view'), asyncHandler(async (req, res) => {
  const section = req.query.section ? String(req.query.section).trim() : null;
  res.json(await pgRepo.inTransit(req.user, section));
}));

router.get('/:id', requireCap('stores.locations.view'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const store = await pgRepo.getStoreLocationById(id, req.user);
  if (!store) return res.status(404).json({ error: `Store location with ID ${id} not found.` });
  res.json(store);
}));

router.get('/:id/stock', requireCap('stores.locations.view'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const result = await pgRepo.getStoreLocationStock(req.user, id, req.query || {});
  if (!result) return res.status(404).json({ error: `Store location with ID ${id} not found.` });
  res.json(result);
}));

router.post('/:id/quick-adjust', requireCap('stores.count.approve'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  try {
    const out = await pgRepo.quickAdjust(req.user, id, req.body || {});
    if (!out) return res.status(404).json({ error: `Store location ID ${id} not found.` });
    return res.json(out);
  } catch (err) {
    return res.status(err.status || 400).json({ error: err.message, ...(err.data || {}) });
  }
}));

router.post('/', requireCap('stores.locations.manage'), asyncHandler(async (req, res) => {
  try {
    return res.status(201).json(await pgRepo.createStoreLocation(req.body || {}));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}));

router.put('/:id', requireCap('stores.locations.manage'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  try {
    return res.json(await pgRepo.updateStoreLocation(id, req.body || {}));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}));

router.put('/:id/retire', requireCap('stores.locations.manage'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  try {
    return res.json(await pgRepo.retireStoreLocation(id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}));

router.get('/:id/access', requireCap('stores.locations.access'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  res.json(await pgRepo.getStoreLocationAccess(id));
}));

router.post('/:id/access', requireCap('stores.locations.access'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const userId = toInt(req.body.user_id || req.body.userId);
  if (!userId) return res.status(400).json({ error: 'user_id is required.' });
  try {
    return res.json(await pgRepo.setUserStoreLocationAccess(userId, id, req.body || {}));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}));

router.delete('/:id/access/:userId', requireCap('stores.locations.access'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const userId = toInt(req.params.userId);
  if (!userId) return res.status(400).json({ error: 'userId is required.' });
  try {
    return res.json(await pgRepo.revokeUserStoreLocationAccess(userId, id));
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
}));

router.get('/user/:userId', requireCap('stores.locations.access'), asyncHandler(async (req, res) => {
  const userId = toInt(req.params.userId);
  res.json(await pgRepo.getUserStoreLocations(userId));
}));

module.exports = router;
