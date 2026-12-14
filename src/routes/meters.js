'use strict';

const express = require('express');
const { get, all, run, tx } = require('../db');
const { clientName } = require('../db/adapter');
const fmmPg = require('../db/repos/filterMechanicsMetersPostgres');
const { coreDb } = require('../db/runtime');
const { requireAuth } = require('../lib/auth');
const { asyncHandler } = require('../lib/http');
const emitter = require('../lib/emitter');
const audit = require('../lib/audit');
const v2Engine = require('../lib/fuel/v2_engine');
const fuelScope = require('../lib/fuel/scope');

const router = express.Router();

function toInt(v) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}
function toFloat(v) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}
function clean(s) {
  return typeof s === 'string' ? s.trim() : '';
}

function hasTable(name) {
  return !!get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name);
}

// -----------------------------------------------------------------------------
// 0. LIVE METER CHECK (Used by Daily Pump Readings modal)
// -----------------------------------------------------------------------------
router.get(
  '/check',
  requireAuth,
  fuelScope.requireFuelAccess({
    sections: ['fuel_readings', 'fuel', 'fuel_transport'],
    level: 'view',
    caps: ['fuel.readings.view', 'fuel.readings.record', 'fuel.view', 'fuel.transport.view'],
  }),
  asyncHandler(async (req, res) => {
    if (clientName === 'postgres') return res.json(await fmmPg.checkMeter(req.query));
    const result = v2Engine.checkMeterReading(req.query);
    res.json(result);
  })
);

// -----------------------------------------------------------------------------
// 1. METER READINGS (HOURS / KM TELEMETRY — MERGED LEDGER)
// -----------------------------------------------------------------------------
router.get(
  '/',
  requireAuth,
  fuelScope.requireFuelAccess({
    sections: 'fuel_readings',
    level: 'view',
    caps: ['fuel.readings.view', 'fuel.readings.record'],
  }),
  asyncHandler(async (req, res) => {
  if (clientName === 'postgres') return res.json((await fmmPg.listMeters(req.query)).readings);
  const assetId = toInt(req.query.asset_id);
  const assetCode = clean(req.query.asset_code);
  const sourceFilter = clean(req.query.source).toUpperCase();
  const typeFilter = clean(req.query.meter_type).toUpperCase();
  const search = clean(req.query.search);
  const limit = Math.min(Math.max(toInt(req.query.limit) || 200, 10), 1000);

  let resolvedId = assetId;
  if (!resolvedId && assetCode) {
    const a = v2Engine.resolveVehicle(assetCode);
    if (a) resolvedId = a.id;
  }

  const conds = [];
  const params = [];

  if (resolvedId) {
    conds.push('m.asset_id = ?');
    params.push(resolvedId);
  }
  if (sourceFilter && sourceFilter !== 'ALL') {
    if (sourceFilter === 'RUNNING_CHART') {
      conds.push("UPPER(m.source) IN ('RUNNING_CHART', 'DAILY_LOG')");
    } else if (sourceFilter === 'MANUAL') {
      conds.push("UPPER(m.source) IN ('MANUAL', 'MANUAL_ENTRY')");
    } else {
      conds.push('UPPER(m.source) = ?');
      params.push(sourceFilter);
    }
  }
  if (typeFilter && typeFilter !== 'ALL') {
    conds.push('UPPER(m.meter_type) = ?');
    params.push(typeFilter);
  }
  if (search) {
    conds.push(
      '(UPPER(m.asset_code) LIKE UPPER(?) OR UPPER(m.asset_reg) LIKE UPPER(?) OR UPPER(COALESCE(m.notes, \'\')) LIKE UPPER(?) OR UPPER(COALESCE(m.running_chart_no, \'\')) LIKE UPPER(?))'
    );
    params.push(`%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`);
  }

  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const hasRcTbl = hasTable('running_chart_entries') && hasTable('running_chart_imports');
  const hasFiTbl = hasTable('fuel_issues');
  const rcExpr = hasRcTbl
    ? `(SELECT NULLIF(TRIM(rc.r_chart_no), '') FROM running_chart_entries rc
         JOIN running_chart_imports rci ON rci.id = rc.import_id
        WHERE rci.status = 'COMMITTED' AND rc.asset_id = u.asset_id AND rc.entry_date = substr(u.reading_date, 1, 10)
          AND rc.r_chart_no IS NOT NULL AND TRIM(rc.r_chart_no) != ''
        ORDER BY rc.id DESC LIMIT 1)`
    : 'NULL';
  const fiExpr = hasFiTbl
    ? `(SELECT NULLIF(TRIM(fi.running_chart_no), '') FROM fuel_issues fi
        WHERE fi.asset_id = u.asset_id AND substr(fi.issue_date, 1, 10) = substr(u.reading_date, 1, 10)
          AND COALESCE(fi.voided, 0) = 0 AND COALESCE(fi.is_voided, 0) = 0
          AND fi.running_chart_no IS NOT NULL AND TRIM(fi.running_chart_no) != ''
        ORDER BY fi.id DESC LIMIT 1)`
    : 'NULL';

  const rows = all(`
    SELECT * FROM (
      SELECT u.*,
             COALESCE(${rcExpr}, ${fiExpr}) AS running_chart_no
        FROM (
          SELECT CAST(mr.id AS TEXT) AS id,
                 mr.asset_id,
                 COALESCE(a.code, a.ec_code) AS asset_code,
                 a.registration AS asset_reg,
                 a.category AS asset_category,
                 mr.reading AS reading,
                 COALESCE(mr.meter_type, 'HOURS') AS meter_type,
                 mr.reading_date,
                 COALESCE(usr.full_name, usr.username, 'Operator') AS recorded_by_name,
                 UPPER(COALESCE(mr.source, 'MANUAL')) AS source,
                 mr.notes
            FROM meter_readings mr
            JOIN assets a ON a.id = mr.asset_id
            LEFT JOIN users usr ON usr.id = mr.recorded_by
          UNION ALL
          SELECT fmr.id AS id,
                 fmr.asset_id,
                 COALESCE(a.code, a.ec_code, fmr.asset_code) AS asset_code,
                 a.registration AS asset_reg,
                 a.category AS asset_category,
                 fmr.meter_reading AS reading,
                 COALESCE(fmr.meter_type, 'HOURS') AS meter_type,
                 fmr.reading_date,
                 COALESCE(usr.full_name, usr.username, 'Pump Operator') AS recorded_by_name,
                 UPPER(COALESCE(fmr.source, 'FUEL_ISSUE')) AS source,
                 'Fuel System Reading' AS notes
            FROM fuel_meter_readings fmr
            LEFT JOIN assets a ON a.id = fmr.asset_id
            LEFT JOIN users usr ON usr.id = fmr.recorded_by
           WHERE NOT EXISTS (
             SELECT 1 FROM meter_readings mr2
              WHERE mr2.asset_id = fmr.asset_id
                AND ABS(mr2.reading - fmr.meter_reading) < 0.1
                AND substr(mr2.reading_date, 1, 10) = substr(fmr.reading_date, 1, 10)
           )
        ) u
    ) m
    ${where}
    ORDER BY m.reading_date DESC, m.reading DESC
    LIMIT ?
  `, ...params, limit);

  res.json(rows);
  })
);

router.post(
  '/',
  requireAuth,
  fuelScope.requireFuelAccess({
    sections: 'fuel_readings',
    level: 'add',
    caps: ['fuel.readings.record'],
  }),
  asyncHandler(async (req, res) => {
    if (clientName === 'postgres') return res.status(201).json(await fmmPg.createMeterReading(req.user, req.body));
    const rawAsset = req.body.asset_code || req.body.assetCode || req.body.asset_id;
    const reading = toFloat(req.body.reading || req.body.value);
    const readingDate = clean(req.body.reading_date) || new Date().toISOString().slice(0, 10);
    const source = clean(req.body.source) || 'MANUAL';
    let notes = clean(req.body.notes);

    const asset = v2Engine.resolveVehicle(rawAsset);
    if (!asset || reading <= 0) {
      return res.status(400).json({ error: 'Valid vehicle code/ID and reading > 0 are required' });
    }

    const meterType = clean(req.body.meter_type) || v2Engine.inferMeterType(asset, null);

    // Run Meter Guard check
    const check = v2Engine.checkMeterReading({
      assetId: asset.id,
      meterReading: reading,
      issueDate: readingDate,
    });

    const allowOverride = !!(req.body.forceOverride || req.body.ignore_warning || req.body.ignoreMeterWarning);
    if (!check.ok && !allowOverride) {
      return res.status(400).json({
        error: check.warning,
        meterGuardFailed: true,
        previous: check.previous,
      });
    }

    if (check.warning) {
      notes = (notes ? notes + ' | ' : '') + `[WARN: ${check.warning}]`;
    }

    const actorId = req.user ? req.user.id : 1;
    const rawSrc = source.toUpperCase();
    const fmrSource = ['FUEL_ISSUE', 'DAILY_LOG', 'SERVICE', 'MANUAL_ENTRY'].includes(rawSrc)
      ? rawSrc
      : 'MANUAL_ENTRY';

    tx(() => {
      run(`
        INSERT INTO meter_readings (asset_id, reading, meter_type, reading_date, recorded_by, source, notes)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `, asset.id, reading, meterType, readingDate, actorId, rawSrc, notes);

      run(`
        INSERT INTO fuel_meter_readings (id, asset_id, asset_code, meter_reading, meter_type, reading_date, source, recorded_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `, `mr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, asset.id, asset.code || asset.ec_code, reading, meterType, readingDate, fmrSource, actorId);

      require('../lib/asset_meters').syncAssetMeterSnapshot(null, {
        assetId: asset.id,
        value: reading,
        unit: meterType,
        dateStr: readingDate,
      });
    });

    audit.record({
      userId: actorId,
      entity: 'meter_readings',
      entityId: asset.id,
      action: 'record',
      after: { asset_id: asset.id, asset_code: asset.code || asset.ec_code, reading, meter_type: meterType, reading_date: readingDate, source: fmrSource },
    });
    emitter.emit('data_changed', { type: 'meter_reading', asset_id: asset.id, reading });
    res.json({
      ok: true,
      asset_id: asset.id,
      asset_code: asset.code || asset.ec_code,
      reading,
      meter_type: meterType,
      reading_date: readingDate,
      delta: check.delta,
    });
  })
);

// -----------------------------------------------------------------------------
// 2. DAILY CONDITIONS (WORKING / BREAKDOWN / IDLE / MAINTENANCE)
// -----------------------------------------------------------------------------
router.get(
  '/conditions',
  requireAuth,
  fuelScope.requireFuelAccess({
    sections: 'fuel_readings',
    level: 'view',
    caps: ['fuel.readings.view', 'fuel.readings.record'],
  }),
  asyncHandler(async (req, res) => {
    if (clientName === 'postgres') {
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
      return res.json({ date: date || 'ALL', rows });
    }
    const date = clean(req.query.date);
    const statusFilter = clean(req.query.status).toUpperCase();
    const whereClauses = [];
    const params = [];
    if (date) {
      whereClauses.push('substr(c.condition_date, 1, 10) = ?');
      params.push(date);
    }
    if (statusFilter) {
      whereClauses.push('UPPER(c.state) = ?');
      params.push(statusFilter);
    }
    const condSql = whereClauses.length ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const hasLegacyDc = hasTable('daily_conditions');
    const fuelDcSql = `
        SELECT fdc.id AS id,
               fdc.asset_id,
               COALESCE(a.code, a.ec_code, fdc.asset_code) AS asset_code,
               a.registration AS asset_reg,
               a.category AS asset_category,
               substr(fdc.condition_date, 1, 10) AS condition_date,
               fdc.working_status AS state,
               0 AS hours_worked,
               fdc.location AS project_name,
               COALESCE(u.full_name, u.username, 'Site Operator') AS recorded_by_name,
               fdc.breakdown_reason AS reason,
               fdc.breakdown_reason AS notes
          FROM fuel_daily_conditions fdc
          LEFT JOIN assets a ON a.id = fdc.asset_id
          LEFT JOIN users u ON u.id = fdc.recorded_by
    `;
    const unionSql = hasLegacyDc
      ? `
        SELECT CAST(dc.id AS TEXT) AS id,
               dc.asset_id,
               COALESCE(a.code, a.ec_code) AS asset_code,
               a.registration AS asset_reg,
               a.category AS asset_category,
               substr(dc.condition_date, 1, 10) AS condition_date,
               dc.state AS state,
               dc.hours_worked,
               p.name AS project_name,
               COALESCE(u.full_name, u.username) AS recorded_by_name,
               dc.notes AS reason,
               dc.notes
          FROM daily_conditions dc
          JOIN assets a ON a.id = dc.asset_id
          LEFT JOIN projects p ON p.id = dc.project_id
          LEFT JOIN users u ON u.id = dc.recorded_by
        UNION ALL
        ${fuelDcSql}
      `
      : fuelDcSql;

    const rows = all(`
      SELECT * FROM (
        ${unionSql}
      ) c
      ${condSql}
      ORDER BY c.condition_date DESC, c.asset_code ASC
      LIMIT 500
    `, ...params);

    res.json({ date: date || 'ALL', rows });
  })
);

router.post(
  '/conditions',
  requireAuth,
  fuelScope.requireFuelAccess({
    sections: 'fuel_readings',
    level: 'add',
    caps: ['fuel.readings.record'],
  }),
  asyncHandler(async (req, res) => {
    if (clientName === 'postgres') {
      const assetId = toInt(req.body.asset_id);
      const conditionDate = clean(req.body.condition_date) || new Date().toISOString().slice(0, 10);
      const state = clean(req.body.state || req.body.working_status || 'WORKING').toUpperCase();
      const notes = clean(req.body.notes || req.body.breakdown_reason);
      await coreDb().run(
        `INSERT INTO core.fuel_daily_conditions (asset_id, asset_code, condition_date, working_status, breakdown_reason, recorded_by)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [assetId, clean(req.body.asset_code) || null, conditionDate, state, notes || null, req.user ? req.user.id : 1]
      ).catch(() => {});
      return res.status(201).json({ ok: true, asset_id: assetId, condition_date: conditionDate, state });
    }
    const rawAsset = req.body.asset_code || req.body.assetCode || req.body.asset_id;
    const asset = v2Engine.resolveVehicle(rawAsset);
    if (!asset) return res.status(400).json({ error: 'Valid vehicle code or asset_id is required' });

    const conditionDate = clean(req.body.condition_date) || new Date().toISOString().slice(0, 10);
    const state = clean(req.body.state || req.body.working_status || 'WORKING').toUpperCase();
    const hoursWorked = toFloat(req.body.hours_worked) || 0;
    const projectId = toInt(req.body.project_id);
    const notes = clean(req.body.notes || req.body.breakdown_reason);
    const actorId = req.user ? req.user.id : 1;
    const hasLegacyDc = hasTable('daily_conditions');
    const proj = projectId ? get('SELECT name FROM projects WHERE id = ?', projectId) : null;

    tx(() => {
      if (hasLegacyDc) {
        run(`
          INSERT INTO daily_conditions (asset_id, condition_date, project_id, state, hours_worked, recorded_by, notes)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(asset_id, condition_date) DO UPDATE SET
            state = excluded.state,
            hours_worked = excluded.hours_worked,
            project_id = excluded.project_id,
            notes = excluded.notes,
            recorded_by = excluded.recorded_by
        `, asset.id, conditionDate, projectId, state, hoursWorked, actorId, notes);
      }

      run(`
        INSERT OR REPLACE INTO fuel_daily_conditions (id, asset_id, asset_code, condition_date, working_status, breakdown_reason, location, recorded_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `, `fdc-${asset.id}-${conditionDate}`, asset.id, asset.code || asset.ec_code, conditionDate, state, notes || null, proj ? proj.name : null, actorId);
    });

    audit.record({
      userId: actorId,
      entity: 'daily_conditions',
      entityId: asset.id,
      action: 'record',
      after: { asset_id: asset.id, asset_code: asset.code || asset.ec_code, condition_date: conditionDate, state, hours_worked: hoursWorked },
    });
    emitter.emit('data_changed', { type: 'daily_condition', asset_id: asset.id, date: conditionDate });
    res.json({ ok: true, asset_id: asset.id, asset_code: asset.code || asset.ec_code, condition_date: conditionDate, state });
  })
);

module.exports = router;
