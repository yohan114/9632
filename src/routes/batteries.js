'use strict';

const express = require('express');
const { coreDb, workshopDb } = require('../db/runtime');
const batteries = require('../db/repos/batteriesRepo');
const { requireCap } = require('../lib/auth');
const { asyncHandler, toInt } = require('../lib/http');
const { transact } = require('../lib/battery_idempotency');
const emitter = require('../lib/emitter');

const router = express.Router();

router.use(asyncHandler(async (req, res, next) => {
  req.batteryDb = await workshopDb(req.user);
  req.batteryStore = await batteries.storeContext(coreDb(), req.user);
  next();
}));

// Check scope before dispatch or replay, so a cached response cannot bypass store access.
router.param('id', (req, res, next, id) => {
  (async () => {
    const battery = await batteries.storeForId(req.batteryDb, toInt(id));
    const refusal = battery && await batteries.storeRefusal(req.batteryDb, req.batteryStore, battery.store_id);
    if (refusal) return res.status(403).json(refusal);
    next();
  })().catch(next);
});

function mutation(operation, idempotent = false) {
  return asyncHandler(async (req, res) => {
    const work = (tx) => batteries[operation](tx, req, req.batteryStore);
    const result = idempotent ? await transact(req.batteryDb, req, operation, work) : await req.batteryDb.withTransaction(work);
    if (result.audit) {
      const { entity, action, entityId, userId, after } = result.audit;
      try {
        emitter.notify(entity, action, { id: entityId, reason: null, actor_id: userId || null,
          asset_id: after && after.asset_id, job_id: after && after.job_id });
      } catch { /* advisory */ }
    }
    if (result.replayed) res.setHeader('Idempotent-Replayed', 'true');
    return res.status(result.status).json(result.body);
  });
}

router.get('/', asyncHandler(async (req, res) => {
  res.json(await batteries.list(req.batteryDb, req.query, req.batteryStore));
}));

router.post('/', requireCap('batteries.register'), mutation('create', true));

router.get('/warranty-radar', asyncHandler(async (req, res) => {
  res.json(await batteries.warrantyRadar(req.batteryDb, req.batteryStore));
}));

router.get('/whereis/:serial', asyncHandler(async (req, res) => {
  const { serial } = req.params;
  const battery = await batteries.bySerial(req.batteryDb, serial);
  if (!battery) return res.status(404).json({ error: 'Serial not found' });
  const refusal = await batteries.storeRefusal(req.batteryDb, req.batteryStore, battery.store_id);
  if (refusal) return res.status(403).json(refusal);
  const current_asset = battery.current_asset_id ? await batteries.assetById(req.batteryDb, battery.current_asset_id) : null;
  res.json({ serial, battery, current_asset });
}));

router.get('/:id', asyncHandler(async (req, res) => {
  const result = await batteries.detail(req.batteryDb, toInt(req.params.id));
  if (!result) return res.status(404).json({ error: 'Battery not found' });
  res.json(result);
}));

router.post('/:id/photos', requireCap('batteries.photos'), mutation('addPhotos'));
router.delete('/:id/photos/:photoId', requireCap('batteries.photos'), mutation('deletePhoto'));
router.patch('/:id/photo', requireCap('batteries.photos'), mutation('patchPhoto'));
router.post('/:id/event', requireCap('batteries.event'), mutation('event', true));
router.post('/:id/link', requireCap('batteries.event'), mutation('link', true));
router.post('/:id/swap', requireCap('batteries.event'), mutation('swap', true));

module.exports = router;
