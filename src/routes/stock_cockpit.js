'use strict';

const express = require('express');
const ocPg = require('../db/repos/outsourcingCockpitPostgres');
const { coreDb, workshopDb } = require('../db/runtime');
const authRepo = require('../db/repos/authRepo');
const { requireAuth, requireCap } = require('../lib/auth');
const { asyncHandler, toInt, toNum } = require('../lib/http');
const emitter = require('../lib/emitter');

const router = express.Router();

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

  const core = coreDb();
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const today = new Date().toISOString().slice(0, 10);
  const u = await core.get('SELECT full_name, username, signature FROM core.users WHERE id = ?', [req.user.id]);
  const reqBy = (u ? (u.full_name || u.username) : 'Storekeeper');
  const purpose = b.purpose ? String(b.purpose).trim() : `Restock: Central Stock Cockpit (${items.length} items)`;
  const wsRow = await core.get('SELECT id FROM core.workshops WHERE LOWER(code) = LOWER(?) LIMIT 1', [s]);
  const wsId = wsRow ? Number(wsRow.id) : (req.user.activeWorkshopId || req.user.workshop_id || 1);
  const defaultLoc = await core.get('SELECT id FROM core.store_locations WHERE active = TRUE ORDER BY is_default DESC, id LIMIT 1');
  const locId = defaultLoc ? Number(defaultLoc.id) : null;

  const out = await ws.withTransaction(async (txDb) => {
    const r = await txDb.get(`SELECT MAX(CAST(mrn_no AS BIGINT)) AS m FROM ${s}.mrn WHERE mrn_no ~ '^[0-9]+$'`);
    const mrnNo = String((r && r.m ? Number(r.m) : 167442) + 1);
    const chainNo = `CHN-${today.slice(0, 4)}-${mrnNo}`;
    const ins = await txDb.run(
      `INSERT INTO ${s}.mrn (mrn_no, req_date, request_type, purpose, requested_by, requested_sig, workshop_id, raised_by_user, target_store_location_id, chain_no)
       VALUES (?, ?, 'general', ?, ?, ?, ?, ?, ?, ?)`,
      [mrnNo, today, purpose, reqBy, u ? u.signature : null, wsId, req.user.id, locId, chainNo],
      { returning: 'id' }
    );
    const newMrnId = Number(ins.lastInsertRowid);
    for (const it of items) {
      const desc = String(it.name || '').trim();
      if (!desc) continue;
      const qty = Math.max(1, toNum(it.qty, 1));
      const unit = String(it.unit || 'nos').trim();
      const cat = String(it.category || 'General Items').trim();
      const rawSrc = String(it.purchase_source || 'head_office').toLowerCase().replace(/\s+/g, '_');
      const source = ['head_office', 'local_purchase'].includes(rawSrc) ? rawSrc : 'head_office';
      let storeItemId = toInt(it.store_item_id) || (it.section === 'general' ? toInt(it.item_id) : null);
      if (!storeItemId) {
        const existing = await txDb.get(`SELECT id FROM ${s}.store_items WHERE LOWER(name) = LOWER(?) LIMIT 1`, [desc]);
        if (existing) {
          storeItemId = Number(existing.id);
        } else {
          const catRow = await core.get('SELECT id FROM core.item_categories WHERE LOWER(name) = LOWER(?) LIMIT 1', [cat]);
          const si = await txDb.run(
            `INSERT INTO ${s}.store_items (name, category, category_id, unit, min_stock, is_general, balance)
             VALUES (?, ?, ?, ?, ?, TRUE, 0)`,
            [desc, cat, catRow ? Number(catRow.id) : null, unit, toNum(it.reorder_level, 0)],
            { returning: 'id' }
          );
          storeItemId = Number(si.lastInsertRowid);
        }
      }
      await txDb.run(
        `INSERT INTO ${s}.mrn_lines (mrn_id, store_item_id, description, qty, unit, category, purchase_source, target_store_location_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [newMrnId, storeItemId, desc, qty, unit, cat, source, locId]
      );
    }
    return { id: newMrnId, mrn_no: mrnNo };
  });
  await authRepo.auditAsync({
    userId: req.user.id, entity: 'mrn', entityId: out.id, action: 'create',
    after: { mrn_no: out.mrn_no, purpose, lines_count: items.length, source: 'stock_cockpit' },
  }).catch(() => {});
  emitter.emit('data_changed', { entity: 'mrn', action: 'create', id: out.id });
  res.status(201).json({ success: true, mrn_id: out.id, mrn_no: out.mrn_no, lines_count: items.length });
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
