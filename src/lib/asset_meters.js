'use strict';

const dbModule = require('../db');

function resolveCoreDb(explicitCoreDb = null) {
  if (explicitCoreDb) return explicitCoreDb;
  if (dbModule.multidb && typeof dbModule.multidb.isMultiDb === 'function' && dbModule.multidb.isMultiDb()) {
    const core = dbModule.multidb.getCoreDb();
    if (core) return core;
  }
  return dbModule.rawDb;
}

function normNum(val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  const cleaned = String(val).replace(/,/g, '').trim();
  const m = cleaned.match(/^([+-]?\d+(?:\.\d+)?)/);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

function inferMeterUnit(assetRow, rawText = '') {
  const s = String(rawText || '').toLowerCase();
  if (/\bkm\b|kilometr/.test(s)) return 'KM';
  if (/\bhrs?\b|\bhours?\b/.test(s)) return 'HOURS';

  const type = String((assetRow && assetRow.type) || '').toUpperCase();
  const cls = String((assetRow && assetRow.asset_class) || '').toLowerCase();
  const code = String((assetRow && assetRow.code) || '').toUpperCase();

  if (/(EXCAVATOR|LOADER|LODER|GRADER|ROLLER|JCB|BOB\s*CAT|BOBCAT|GENERATOR|CRANE|CREAN|DOZER|PAVER|COMPACTOR|FORKLIFT|MIXER|MIXTURE)/.test(type)) {
    return 'HOURS';
  }
  if (/^(SR|VR|SL|HEX|ZB|MG|ZA|LB|LD|EX|GD|GR|HD|BG)-/.test(code)) {
    return 'HOURS';
  }
  if (
    /(TIPPER|CAB|VAN|BOWSER|BOUSER|BED|TRUCK|LORRY|PRIME\s*MOVER|TRAILER|PICKUP|BUS)/.test(type) ||
    cls === 'vehicle'
  ) {
    return 'KM';
  }
  if (assetRow && assetRow.meter_type && /^(KM|HOURS|HR|HRS)$/i.test(String(assetRow.meter_type).trim())) {
    return /^KM$/i.test(String(assetRow.meter_type).trim()) ? 'KM' : 'HOURS';
  }
  return 'HOURS';
}

function parseMeterReadingText(rawText, assetRow = null) {
  if (rawText === null || rawText === undefined) return null;
  const s = String(rawText).trim();
  if (!s) return null;
  const value = normNum(s);
  if (value === null || value <= 0 || value > 10000000) return null;
  return {
    value: Math.round((value + Number.EPSILON) * 100) / 100,
    unit: inferMeterUnit(assetRow, s),
  };
}

function getAssetMeterCols(coreDb) {
  try {
    return new Set(coreDb.prepare('PRAGMA table_info(assets)').all().map((c) => c.name));
  } catch {
    return new Set();
  }
}

/**
 * Safely sync an asset's meter snapshot (running_hours for HOURS, running_km for KM, and
 * current_hours unified snapshot) on the active SQLite handle. Monotonically advances unless force === true.
 */
function syncAssetMeterSnapshot(coreDb, { assetId, value, unit = null, dateStr = null, force = false } = {}) {
  const targetDb = resolveCoreDb(coreDb);
  if (!targetDb || !assetId) return false;
  const numVal = normNum(value);
  if (numVal === null || numVal <= 0 || numVal > 10000000) return false;

  const cols = getAssetMeterCols(targetDb);
  const row = targetDb.prepare('SELECT * FROM assets WHERE id = ?').get(Number(assetId));
  if (!row) return false;

  const effUnit = unit === 'KM' || unit === 'HOURS' ? unit : inferMeterUnit(row);
  const roundedVal = Math.round((numVal + Number.EPSILON) * 100) / 100;
  const sets = [];
  const params = [];

  const primaryCol = effUnit === 'KM' ? 'running_km' : 'running_hours';
  if (cols.has(primaryCol)) {
    const curPrimary = row[primaryCol] != null ? Number(row[primaryCol]) : null;
    if (force || curPrimary === null || !Number.isFinite(curPrimary) || roundedVal > curPrimary) {
      sets.push(`${primaryCol} = ?`);
      params.push(roundedVal);
    }
  }

  if (cols.has('current_hours')) {
    const curUnified = row.current_hours != null ? Number(row.current_hours) : null;
    if (force || curUnified === null || !Number.isFinite(curUnified) || roundedVal > curUnified) {
      sets.push('current_hours = ?');
      params.push(roundedVal);
    }
  }

  if (sets.length === 0) return false;

  if (cols.has('meter_updated_at')) {
    if (dateStr) {
      sets.push('meter_updated_at = ?');
      params.push(String(dateStr).slice(0, 19));
    } else {
      sets.push("meter_updated_at = datetime('now')");
    }
  }
  if (cols.has('updated_at')) {
    sets.push("updated_at = datetime('now')");
  }
  params.push(row.id);
  targetDb.prepare(`UPDATE assets SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  return true;
}

/**
 * Recompute an asset's meter snapshot from the latest valid (non-voided) meter
 * records across fuel_issues, meter_readings, and fuel_meter_readings.
 * Used when a fuel issue meter reading is corrected downward or voided so the
 * asset register does not stay stuck at a stale/higher reading.
 */
function recomputeAssetMeterSnapshot(coreDb, { assetId, unit = null, staleValue = null } = {}) {
  const targetDb = resolveCoreDb(coreDb);
  if (!targetDb || !assetId) return false;

  const cols = getAssetMeterCols(targetDb);
  const row = targetDb.prepare('SELECT * FROM assets WHERE id = ?').get(Number(assetId));
  if (!row) return false;

  const hasTable = (tbl) =>
    Boolean(targetDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tbl));

  const candidates = [];

  if (hasTable('fuel_issues')) {
    try {
      const fiCols = new Set(targetDb.prepare('PRAGMA table_info(fuel_issues)').all().map((c) => c.name));
      const voidConds = [];
      if (fiCols.has('is_voided')) voidConds.push('COALESCE(is_voided, 0) = 0');
      if (fiCols.has('voided')) voidConds.push('COALESCE(voided, 0) = 0');
      const voidSql = voidConds.length ? `AND ${voidConds.join(' AND ')}` : '';
      const fiRow = targetDb.prepare(`
        SELECT meter_reading AS value, issue_date AS dt
          FROM fuel_issues
         WHERE asset_id = ? ${voidSql}
           AND meter_reading IS NOT NULL AND meter_reading > 0
         ORDER BY substr(issue_date, 1, 10) DESC, issue_date DESC, meter_reading DESC
         LIMIT 1
      `).get(row.id);
      if (fiRow && Number(fiRow.value) > 0) {
        candidates.push({ value: Number(fiRow.value), dt: fiRow.dt || null, day: String(fiRow.dt || '').slice(0, 10) });
      }
    } catch (_) {}
  }

  if (hasTable('meter_readings')) {
    try {
      const mrRow = targetDb.prepare(`
        SELECT reading AS value, reading_date AS dt
          FROM meter_readings
         WHERE asset_id = ? AND reading IS NOT NULL AND reading > 0
         ORDER BY substr(reading_date, 1, 10) DESC, id DESC
         LIMIT 1
      `).get(row.id);
      if (mrRow && Number(mrRow.value) > 0) {
        candidates.push({ value: Number(mrRow.value), dt: mrRow.dt || null, day: String(mrRow.dt || '').slice(0, 10) });
      }
    } catch (_) {}
  }

  if (hasTable('fuel_meter_readings')) {
    try {
      const fmrRow = targetDb.prepare(`
        SELECT meter_reading AS value, reading_date AS dt
          FROM fuel_meter_readings
         WHERE asset_id = ? AND meter_reading IS NOT NULL AND meter_reading > 0
         ORDER BY substr(reading_date, 1, 10) DESC, reading_date DESC, meter_reading DESC
         LIMIT 1
      `).get(row.id);
      if (fmrRow && Number(fmrRow.value) > 0) {
        candidates.push({ value: Number(fmrRow.value), dt: fmrRow.dt || null, day: String(fmrRow.dt || '').slice(0, 10) });
      }
    } catch (_) {}
  }

  const effUnit = unit === 'KM' || unit === 'HOURS' ? unit : inferMeterUnit(row);
  const primaryCol = effUnit === 'KM' ? 'running_km' : 'running_hours';
  const secondaryCol = effUnit === 'KM' ? 'running_hours' : 'running_km';
  const staleNum = normNum(staleValue);

  const sets = [];
  const params = [];

  if (candidates.length > 0) {
    candidates.sort((a, b) => {
      if (a.day !== b.day) return b.day.localeCompare(a.day);
      return b.value - a.value;
    });
    const best = candidates[0];
    const roundedVal = Math.round((best.value + Number.EPSILON) * 100) / 100;

    if (cols.has(primaryCol)) {
      sets.push(`${primaryCol} = ?`);
      params.push(roundedVal);
    }
    if (cols.has('current_hours')) {
      sets.push('current_hours = ?');
      params.push(roundedVal);
    }
    if (
      staleNum != null &&
      cols.has(secondaryCol) &&
      row[secondaryCol] != null &&
      Math.abs(Number(row[secondaryCol]) - staleNum) < 0.05 &&
      Math.abs(roundedVal - staleNum) >= 0.05
    ) {
      sets.push(`${secondaryCol} = NULL`);
    }
    if (cols.has('meter_updated_at') && best.dt) {
      sets.push('meter_updated_at = ?');
      params.push(String(best.dt).slice(0, 19));
    }
  } else if (staleNum != null) {
    // No remaining valid meter readings; only clear columns that still hold the stale/voided value
    if (cols.has(primaryCol) && row[primaryCol] != null && Math.abs(Number(row[primaryCol]) - staleNum) < 0.05) {
      sets.push(`${primaryCol} = NULL`);
    }
    if (cols.has(secondaryCol) && row[secondaryCol] != null && Math.abs(Number(row[secondaryCol]) - staleNum) < 0.05) {
      sets.push(`${secondaryCol} = NULL`);
    }
    if (cols.has('current_hours') && row.current_hours != null && Math.abs(Number(row.current_hours) - staleNum) < 0.05) {
      sets.push('current_hours = 0');
    }
  }

  if (sets.length === 0) return false;
  if (cols.has('updated_at')) {
    sets.push("updated_at = datetime('now')");
  }
  params.push(row.id);
  targetDb.prepare(`UPDATE assets SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  return true;
}

/**
 * Parse a free-text meter reading (e.g. from Service Job or Job Request) and sync to assets.
 */
function syncFromText(coreDb, { assetId, meterText, dateStr = null } = {}) {
  const targetDb = resolveCoreDb(coreDb);
  if (!targetDb || !assetId || !meterText) return false;
  const cols = getAssetMeterCols(targetDb);
  if (!cols.has('id')) return false;
  const assetRow = targetDb.prepare('SELECT * FROM assets WHERE id = ?').get(Number(assetId));
  if (!assetRow) return false;
  const parsed = parseMeterReadingText(meterText, assetRow);
  if (!parsed) return false;
  return syncAssetMeterSnapshot(targetDb, {
    assetId: assetRow.id,
    value: parsed.value,
    unit: parsed.unit,
    dateStr,
  });
}

module.exports = {
  resolveCoreDb,
  inferMeterUnit,
  parseMeterReadingText,
  syncAssetMeterSnapshot,
  recomputeAssetMeterSnapshot,
  syncFromText,
};
