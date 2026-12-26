'use strict';

// ===========================================================================
// Asset Meter Snapshot & Parsing Helpers (PostgreSQL 16+ async).
// ===========================================================================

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

async function syncAssetMeterSnapshotAsync(repo, { assetId, value, unit, dateStr, force = false }) {
  const reading = normNum(value);
  if (!assetId || reading === null || reading <= 0 || reading > 10000000) return false;
  const asset = await repo.get('SELECT * FROM core.assets WHERE id = ? FOR UPDATE', assetId);
  if (!asset) return false;
  const primary = (unit || inferMeterUnit(asset)) === 'KM' ? 'running_km' : 'running_hours';
  const rounded = Math.round((reading + Number.EPSILON) * 100) / 100;
  const columns = [primary, 'current_hours'].filter((column) => force || asset[column] == null || rounded > Number(asset[column]));
  if (!columns.length) return false;
  await repo.run(
    `UPDATE core.assets
        SET ${columns.map((column) => `${column} = ?`).join(', ')},
            meter_updated_at = ${dateStr ? '?' : 'NOW()'},
            updated_at = NOW()
      WHERE id = ?`,
    ...columns.map(() => rounded),
    ...(dateStr ? [String(dateStr).slice(0, 19)] : []),
    assetId
  );
  return true;
}

async function recomputeAssetMeterSnapshotAsync(repo, { assetId, unit, staleValue }) {
  const asset = await repo.get('SELECT * FROM core.assets WHERE id = ? FOR UPDATE', assetId);
  if (!asset) return false;
  const candidates = await repo.all(
    `SELECT value, dt FROM (
       SELECT meter_reading AS value, CAST(issue_date AS TEXT) AS dt FROM core.fuel_issues
         WHERE asset_id = ? AND COALESCE(is_voided, FALSE) = FALSE AND COALESCE(voided, FALSE) = FALSE
       UNION ALL SELECT reading, CAST(reading_date AS TEXT) FROM core.meter_readings WHERE asset_id = ?
       UNION ALL SELECT meter_reading, CAST(reading_date AS TEXT) FROM core.fuel_meter_readings WHERE asset_id = ?
     ) readings WHERE value > 0 ORDER BY substr(dt, 1, 10) DESC, value DESC LIMIT 1`,
    assetId, assetId, assetId
  );
  const best = candidates[0];
  const primary = (unit || inferMeterUnit(asset)) === 'KM' ? 'running_km' : 'running_hours';
  const secondary = primary === 'running_km' ? 'running_hours' : 'running_km';
  const stale = normNum(staleValue);
  const holdsStale = (column) => stale != null && asset[column] != null && Math.abs(Number(asset[column]) - stale) < 0.05;
  if (best) await syncAssetMeterSnapshotAsync(repo, { assetId, value: best.value, unit, dateStr: best.dt, force: true });
  const clear = [];
  if (!best && holdsStale(primary)) clear.push(`${primary} = NULL`);
  if (holdsStale(secondary) && (!best || Math.abs(Number(best.value) - stale) >= 0.05)) clear.push(`${secondary} = NULL`);
  if (!best && holdsStale('current_hours')) clear.push('current_hours = 0');
  if (clear.length) await repo.run(`UPDATE core.assets SET ${clear.join(', ')}, updated_at = NOW() WHERE id = ?`, assetId);
  return !!best || clear.length > 0;
}

module.exports = {
  normNum,
  inferMeterUnit,
  parseMeterReadingText,
  syncAssetMeterSnapshotAsync,
  recomputeAssetMeterSnapshotAsync,
};
