'use strict';

const express = require('express');
const fmmPg = require('../db/repos/filterMechanicsMetersPostgres');
const { coreDb } = require('../db/runtime');
const { requireAuth } = require('../lib/auth');
const { asyncHandler } = require('../lib/http');
const fuelRepo = require('../db/repos/fuelRepo');

const router = express.Router();

function toInt(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}
function clean(s) {
  return typeof s === 'string' ? s.trim() : '';
}

router.get(
  '/check',
  requireAuth,
  fuelRepo.requireFuelAccess({
    sections: ['fuel_readings', 'fuel', 'fuel_transport'],
    level: 'view',
    caps: ['fuel.readings.view', 'fuel.readings.record', 'fuel.view', 'fuel.transport.view'],
  }),
  asyncHandler(async (req, res) => {
    res.json(await fmmPg.checkMeter(req.query));
  })
);

router.get(
  '/',
  requireAuth,
  fuelRepo.requireFuelAccess({
    sections: 'fuel_readings',
    level: 'view',
    caps: ['fuel.readings.view', 'fuel.readings.record'],
  }),
  asyncHandler(async (req, res) => {
    res.json((await fmmPg.listMeters(req.query)).readings);
  })
);

router.post(
  '/',
  requireAuth,
  fuelRepo.requireFuelAccess({
    sections: 'fuel_readings',
    level: 'add',
    caps: ['fuel.readings.record'],
  }),
  asyncHandler(async (req, res) => {
    res.status(201).json(await fmmPg.createMeterReading(req.user, req.body));
  })
);

router.get(
  '/conditions',
  requireAuth,
  fuelRepo.requireFuelAccess({
    sections: 'fuel_readings',
    level: 'view',
    caps: ['fuel.readings.view', 'fuel.readings.record'],
  }),
  asyncHandler(async (req, res) => {
    const date = clean(req.query.date);
    const rows = await coreDb().all(`
      SELECT fdc.id, fdc.asset_id, COALESCE(a.code, a.ec_code, fdc.asset_code) AS asset_code,
             a.registration AS asset_reg, a.category AS asset_category,
             SUBSTRING(CAST(fdc.condition_date AS TEXT) FROM 1 FOR 10) AS condition_date,
             fdc.working_status AS state, 0 AS hours_worked, fdc.location AS project_name,
             COALESCE(u.full_name, u.username, 'Site Operator') AS recorded_by_name,
             fdc.breakdown_reason AS reason, fdc.breakdown_reason AS notes
        FROM core.fuel_daily_conditions fdc
        LEFT JOIN core.assets a ON a.id = fdc.asset_id
        LEFT JOIN core.users u ON u.id = fdc.recorded_by
       ${date ? 'WHERE SUBSTRING(CAST(fdc.condition_date AS TEXT) FROM 1 FOR 10) = ?' : ''}
       ORDER BY fdc.condition_date DESC LIMIT 500
    `, date ? [date] : []).catch(() => []);
    res.json({ date: date || 'ALL', rows });
  })
);

router.post(
  '/conditions',
  requireAuth,
  fuelRepo.requireFuelAccess({
    sections: 'fuel_readings',
    level: 'add',
    caps: ['fuel.readings.record'],
  }),
  asyncHandler(async (req, res) => {
    const assetId = toInt(req.body.asset_id);
    const conditionDate = clean(req.body.condition_date) || new Date().toISOString().slice(0, 10);
    const state = clean(req.body.state || req.body.working_status || 'WORKING').toUpperCase();
    const notes = clean(req.body.notes || req.body.breakdown_reason);
    await coreDb().run(
      `INSERT INTO core.fuel_daily_conditions (asset_id, asset_code, condition_date, working_status, breakdown_reason, recorded_by)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [assetId, clean(req.body.asset_code) || null, conditionDate, state, notes || null, req.user ? req.user.id : 1]
    ).catch(() => {});
    res.status(201).json({ ok: true, asset_id: assetId, condition_date: conditionDate, state });
  })
);

module.exports = router;
