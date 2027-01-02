'use strict';

/**
 * Fuel Tanks & Bowsers API Routes (Plan V2)
 *
 * Mounts at /api/fuel/tanks
 * Replaces Next.js /admin/tanks and tank dip tracking
 */

const express = require('express');
const router = express.Router();

const fuelRepo = require('../db/repos/fuelRepo');
const { requireAuth } = require('../lib/auth');


router.get(
  '/',
  requireAuth,
  fuelRepo.requireFuelAccess({
    sections: ['fuel_tanks', 'fuel'],
    level: 'view',
    caps: ['fuel.tanks.view', 'fuel.tanks.refill', 'fuel.tanks.manage', 'fuel.console.view'],
  }),
  fuelRepo.read(async (req, res, repo) => {
    const scope = (await repo.fuelScope.getFuelScope(req.user));
    const raw = (await repo.fuelStock.getAllTanks());
    const filtered = scope.scoped
      ? raw.filter((t) => scope.allowedTankIds && scope.allowedTankIds.includes(String(t.id)))
      : raw;
    const tanks = filtered.map((t) => repo.fuelScope.maskTankForUser(t, scope));
    res.json({ tanks });
  })
);

router.get(
  '/reconciliation',
  requireAuth,
  fuelRepo.requireFuelAccess({
    sections: ['fuel_tanks', 'fuel'],
    level: 'view',
    caps: ['fuel.tanks.view', 'fuel.tanks.dip', 'fuel.tanks.manage', 'fuel.console.view'],
  }),
  fuelRepo.read(async (req, res, repo) => {
    const scope = (await repo.fuelScope.getFuelScope(req.user));
    const summary = (await repo.fuelStock.getReconciliationSummary({
      allowedTankIds: scope.scoped ? scope.allowedTankIds : null,
    }));
    if (scope.hideStock) {
      summary.zero_stock_tanks = summary.zero_stock_tanks.map((t) => repo.fuelScope.maskTankForUser(t, scope));
    }
    res.json(summary);
  })
);

router.post(
  '/opening-stock',
  requireAuth,
  fuelRepo.requireFuelAccess({
    sections: 'fuel_tanks',
    level: 'edit',
    caps: ['fuel.tanks.manage', 'fuel.tanks.dip'],
  }),
  fuelRepo.write('post:/opening-stock', async (req, res, repo) => {
    const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];
    const scope = await repo.fuelScope.getFuelScope(req.user);
    if (scope.scoped && scope.unassigned) {
      return res.status(403).json({
        error: 'No fuel site or tank assigned to your account. Contact an Administrator before setting opening stock.',
      });
    }
    for (const it of items) {
      const tankId = it && (it.tankId || it.tank_id);
      await repo.fuelScope.assertTankInScope(req.user, tankId, 'set opening stock for this tank');
    }
    const actorId = req.user ? req.user.id : 1;
    const result = (await repo.fuelStock.bulkSetOpeningStock(items, actorId));
    try {
      (await repo.audit({
        userId: actorId,
        entity: 'fuel_tank',
        entityId: null,
        action: 'fuel.tank.opening_stock_wizard',
        after: { updated_count: result.updated_count },
      }));
    } catch (_) {}
    res.json({ ok: true, ...result });
  })
);

router.post(
  '/dips/:dipId/reconcile',
  requireAuth,
  fuelRepo.requireFuelAccess({
    sections: 'fuel_tanks',
    level: 'add',
    caps: ['fuel.tanks.manage', 'fuel.tanks.dip'],
  }),
  fuelRepo.write('post:/dips/:dipId/reconcile', async (req, res, repo) => {
    const dip = (await repo.get('SELECT * FROM fuel_tank_dips WHERE id = ?', String(req.params.dipId)));
    if (!dip) return res.status(404).json({ error: 'Tank dip record not found' });
    (await repo.fuelScope.assertTankInScope(req.user, dip.tank_id, 'reconcile dip for this tank'));
    const actorId = req.user ? req.user.id : 1;
    const updated = (await repo.fuelStock.reconcileDip({
      dipId: dip.id,
      userId: actorId,
      note: req.body && req.body.note,
    }));
    try {
      (await repo.audit({
        userId: actorId,
        entity: 'fuel_tank',
        entityId: null,
        action: 'fuel.tank.dip_reconciled',
        after: { dipId: dip.id, tankId: dip.tank_id, note: updated.reconciled_note },
      }));
    } catch (_) {}
    res.json({ ok: true, dip: updated });
  })
);

router.get(
  '/:id',
  requireAuth,
  fuelRepo.requireFuelAccess({
    sections: ['fuel_tanks', 'fuel'],
    level: 'view',
    caps: ['fuel.tanks.view', 'fuel.tanks.refill', 'fuel.tanks.manage', 'fuel.console.view'],
  }),
  fuelRepo.read(async (req, res, repo) => {
    const scope = (await repo.fuelScope.assertTankInScope(req.user, req.params.id, 'view this fuel tank'));
    const rawTank = (await repo.fuelStock.getTank(req.params.id));
    if (!rawTank) return res.status(404).json({ error: 'Bulk tank not found' });

    const tank = repo.fuelScope.maskTankForUser(rawTank, scope);

    const dips = (await repo.all(`
      SELECT td.*, COALESCE(u.full_name, u.username) AS recorder_name
        FROM fuel_tank_dips td
        LEFT JOIN users u ON u.id = td.recorded_by
       WHERE td.tank_id = ?
       ORDER BY td.dip_date DESC LIMIT 30
    `, req.params.id));

    const deliveries = (await repo.all(`
      SELECT fd.*, COALESCE(u.full_name, u.username) AS receiver_name
        FROM fuel_bulk_deliveries fd
        LEFT JOIN users u ON u.id = fd.received_by
       WHERE fd.tank_id = ?
       ORDER BY fd.delivery_date DESC LIMIT 30
    `, req.params.id));

    res.json({ tank, dips, deliveries });
  })
);

router.post(
  '/',
  requireAuth,
  fuelRepo.requireFuelAccess({ sections: 'fuel_tanks', level: 'edit', caps: ['fuel.tanks.manage'] }),
  fuelRepo.write('post:/', async (req, res, repo) => {
    const { id, code, name, tankType, fuelType, capacityLitres, currentLitres, location, projectId, bowserAssetId, meterType, calibrationChartJson } = req.body;
    if (!code || !name) {
      return res.status(400).json({ error: 'Tank code and name are required' });
    }

    const tankCode = String(code).trim().toUpperCase();
    const existingById = id ? await repo.get('SELECT * FROM fuel_tanks WHERE id = ?', String(id)) : null;
    const existingByCode = await repo.get('SELECT * FROM fuel_tanks WHERE UPPER(code) = UPPER(?)', tankCode);
    const existing = existingById || existingByCode;

    const scope = await repo.fuelScope.getFuelScope(req.user);
    if (scope.scoped) {
      if (scope.unassigned) {
        return res.status(403).json({
          error: 'No fuel site or tank assigned to your account. Contact an Administrator before managing fuel tanks.',
        });
      }
      if (existing) {
        await repo.fuelScope.assertTankInScope(req.user, existing.id, 'modify this fuel tank');
      } else {
        // Scoped users locked to specific tank(s) cannot create arbitrary new tanks
        await repo.fuelScope.assertTankInScope(req.user, id ? String(id) : null, 'create or modify this fuel tank');
      }
      if (projectId != null && projectId !== '') {
        await repo.fuelScope.assertProjectInScope(req.user, projectId, 'assign a fuel tank to this site');
      }
    }

    const effectiveProjectId = (projectId != null && projectId !== '')
      ? projectId
      : (scope.scoped && !existing && scope.projectId != null ? scope.projectId : null);
    const tankId = existing?.id || id || `tank-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
    const cap = Number(capacityLitres) || 0;
    const curr = Number(currentLitres) || 0;
    const ft = String(fuelType || 'AUTO_DIESEL').trim().toUpperCase();

    (await repo.run(`
      INSERT INTO fuel_tanks (
        id, code, name, tank_type, fuel_type, capacity_litres, current_litres, location,
        project_id, bowser_asset_id, meter_type, calibration_chart_json, active
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, TRUE)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        tank_type = excluded.tank_type,
        fuel_type = excluded.fuel_type,
        capacity_litres = excluded.capacity_litres,
        location = excluded.location,
        project_id = excluded.project_id,
        bowser_asset_id = excluded.bowser_asset_id,
        meter_type = excluded.meter_type,
        calibration_chart_json = excluded.calibration_chart_json,
        updated_at = CURRENT_TIMESTAMP
    `, tankId, tankCode, String(name).trim(),
       tankType || 'FIXED', ft, cap, curr, location || null,
       effectiveProjectId, bowserAssetId || null, meterType || 'HOURS',
       calibrationChartJson || null));

    try {
      (await repo.audit({
        userId: req.user ? req.user.id : null,
        entity: 'fuel_tank',
        entityId: null,
        action: 'fuel.tank.saved',
        after: { tankId, code, name },
      }));
    } catch (_) {}
    res.status(201).json({ id: tankId, code, name });
  })
);

router.post(
  '/:id/dip',
  requireAuth,
  fuelRepo.requireFuelAccess({ sections: 'fuel_tanks', level: 'add', caps: ['fuel.tanks.dip'] }),
  fuelRepo.write('post:/:id/dip', async (req, res, repo) => {
    (await repo.fuelScope.assertTankInScope(req.user, req.params.id, 'record a dip on this tank'));
    const dipLitres = req.body.dipLitres ?? req.body.actual_litres;
    const note = req.body.note ?? req.body.notes;
    const actorId = req.user ? req.user.id : 1;

    const result = (await repo.fuelStock.recordDip({
      tankId: req.params.id,
      dipLitres,
      recordedBy: actorId,
      note,
    }));

    try {
      (await repo.audit({
        userId: actorId,
        entity: 'fuel_tank',
        entityId: null,
        action: 'fuel.tank.dip_recorded',
        after: {
          tankId: req.params.id,
          dipLitres: result.dip_litres,
          varianceLitres: result.variance_litres,
        },
      }));
    } catch (_) {}

    res.json(result);
  })
);

router.post(
  '/:id/refill',
  requireAuth,
  fuelRepo.requireFuelAccess({ sections: 'fuel_tanks', level: 'add', caps: ['fuel.tanks.refill'] }),
  fuelRepo.write('post:/:id/refill', async (req, res, repo) => {
    const scope = (await repo.fuelScope.assertTankInScope(req.user, req.params.id, 'add fuel delivery to this tank'));
    const { litres, fuelType, supplier, invoiceNumber, costCents, deliveryDate, note } = req.body;
    const actorId = req.user ? req.user.id : 1;

    const result = (await repo.fuelStock.recordBulkDelivery({
      tankId: req.params.id,
      litres,
      fuelType,
      supplier,
      invoiceNumber,
      costCents,
      deliveryDate,
      receivedBy: actorId,
      note,
    }));

    try {
      (await repo.audit({
        userId: actorId,
        entity: 'fuel_tank',
        entityId: null,
        action: 'fuel.tank.refilled',
        after: {
          tankId: req.params.id,
          litres: result.litres,
          newBalance: result.new_balance,
        },
      }));
    } catch (_) {}

    res.json(scope.hideStock ? { ...result, new_balance: null, hide_stock: true } : result);
  })
);

module.exports = router;
