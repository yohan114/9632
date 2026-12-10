'use strict';

const { enrichCrossSystemRecords } = require('../lib/running_charts_sync');

function inferSafeAssetMeterType(row) {
  const t = String(row.type || '').toUpperCase();
  const c = String(row.code || '').toUpperCase();

  if (/(TIPPER|DOUBLE\s*CAB|CREW\s*CAB|SINGLE\s*CAB|VAN|DIESEL\s*BOUSER|DIESEL\s*BOWSER|BOOM\s*TRUCK|PRIME\s*MOVER|LORRY|BUS|MOTOR\s*BICYCLE|CAB\b)/.test(t)) {
    return 'KM';
  }
  if (/(EXCAVATOR|ROLLER|GRADER|BACKHOE|JCB|SKID\s*STEER|BOB\s*CAT|BOBCAT|WHEEL\s*LOADER|CRANE|DOZER|PAVER|COMPACTOR|GENERATOR|FORKLIFT|MIXER)/.test(t)) {
    return 'HOURS';
  }
  if (/^(SR|VR|SL|HEX|ZB|MG|LB|LD|EX|GD|GR|HD|BG|GE|CR)-/.test(c)) {
    return 'HOURS';
  }
  if (/^(DT|DC|SC|HCC|DB|BM|PV|DA[HI])-/.test(c)) {
    return 'KM';
  }
  return null;
}

function round2(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return null;
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

/**
 * Migration 090: Backfill missing meter_type, running_km, current_hours, plate metadata,
 * dummy meter cleanups, and cross-system telemetry / running chart links from committed sheets.
 */
function runMigration(db) {
  const assetCols = new Set(db.prepare('PRAGMA table_info(assets)').all().map((c) => c.name));
  if (!assetCols.size) return { skipped: true };

  return db.transaction(() => {
    let meterTypesUpdated = 0;
    let assetMetaUpdated = 0;
    let runningKmBackfilled = 0;
    let currentHoursAligned = 0;

    if (assetCols.has('meter_type')) {
      // 1. Align meter_type from committed running chart monthly summaries first
      const hasRcs = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='running_chart_monthly_summaries'").get());
      if (hasRcs) {
        const rcUnits = db.prepare(`
          SELECT DISTINCT s.asset_id, CASE WHEN s.sheet_kind = 'HIRE_VEHICLE' THEN 'KM' ELSE 'HOURS' END AS unit
          FROM running_chart_monthly_summaries s
          JOIN running_chart_imports i ON i.id = s.import_id
          WHERE i.status = 'COMMITTED' AND s.asset_id IS NOT NULL
        `).all();
        const updRcMt = db.prepare("UPDATE assets SET meter_type = ?, updated_at = datetime('now') WHERE id = ? AND (meter_type IS NULL OR TRIM(meter_type) = '')");
        for (const r of rcUnits) {
          meterTypesUpdated += updRcMt.run(r.unit, r.asset_id).changes;
        }
      }

      // 2. Unambiguous asset types/codes where meter_type is still NULL
      const missingMtAssets = db.prepare("SELECT id, code, type FROM assets WHERE meter_type IS NULL OR TRIM(meter_type) = ''").all();
      const updMt = db.prepare("UPDATE assets SET meter_type = ?, updated_at = datetime('now') WHERE id = ?");
      for (const a of missingMtAssets) {
        const inferred = inferSafeAssetMeterType(a);
        if (inferred) {
          meterTypesUpdated += updMt.run(inferred, a.id).changes;
        }
      }
    }

    // 3. Complete key Galagedara asset profile gaps (LB-25 merged target, plate-coded vehicles)
    const lb25 = db.prepare("SELECT id, ec_code, type, meter_type FROM assets WHERE code = 'LB-25'").get();
    if (lb25) {
      const resLb = db.prepare(`
        UPDATE assets
           SET ec_code = COALESCE(NULLIF(TRIM(ec_code), ''), 'LB-25'),
               type = COALESCE(NULLIF(TRIM(type), ''), 'Backhoe Loader'),
               meter_type = COALESCE(NULLIF(TRIM(meter_type), ''), 'HOURS'),
               updated_at = datetime('now')
         WHERE id = ?
           AND (ec_code IS NULL OR TRIM(ec_code) = '' OR type IS NULL OR TRIM(type) = '' OR meter_type IS NULL)
      `).run(lb25.id);
      assetMetaUpdated += resLb.changes;
    }

    for (const plateCode of ['DAI-9757', 'DAI-9762', 'DAI-9770', 'LO-4925']) {
      const a = db.prepare('SELECT id, code, registration FROM assets WHERE code = ?').get(plateCode);
      if (a && (!a.registration || !String(a.registration).trim())) {
        const conflict = db.prepare("SELECT 1 FROM assets WHERE UPPER(REPLACE(COALESCE(registration,''),'-','')) = ? AND id != ? LIMIT 1")
          .get(plateCode.replace(/-/g, ''), a.id);
        if (!conflict) {
          assetMetaUpdated += db.prepare("UPDATE assets SET registration = ?, updated_at = datetime('now') WHERE id = ?").run(plateCode, a.id).changes;
        }
      }
    }

    // 4. Backfill running_km for legacy KM vehicles & align current_hours where 0
    if (assetCols.has('running_km') && assetCols.has('meter_type')) {
      const kmRows = db.prepare(`
        SELECT id, running_hours, running_km, current_hours
        FROM assets
        WHERE UPPER(COALESCE(meter_type, '')) = 'KM'
          AND running_km IS NULL
          AND (COALESCE(running_hours, 0) > 0 OR COALESCE(current_hours, 0) > 0)
      `).all();
      const updKm = assetCols.has('current_hours')
        ? db.prepare("UPDATE assets SET running_km = ?, current_hours = ?, updated_at = datetime('now') WHERE id = ?")
        : db.prepare("UPDATE assets SET running_km = ?, updated_at = datetime('now') WHERE id = ?");
      for (const r of kmRows) {
        const best = round2(Math.max(Number(r.running_hours) || 0, Number(r.current_hours) || 0));
        if (best > 0) {
          if (assetCols.has('current_hours')) updKm.run(best, best, r.id);
          else updKm.run(best, r.id);
          runningKmBackfilled++;
        }
      }
    }

    if (assetCols.has('current_hours')) {
      const curRows = db.prepare(`
        SELECT id, meter_type, running_hours, running_km, current_hours
        FROM assets
        WHERE (current_hours IS NULL OR current_hours = 0)
          AND (COALESCE(running_km, 0) > 0 OR COALESCE(running_hours, 0) > 0)
      `).all();
      const updCur = db.prepare("UPDATE assets SET current_hours = ?, updated_at = datetime('now') WHERE id = ?");
      for (const r of curRows) {
        const isKm = String(r.meter_type || '').toUpperCase() === 'KM';
        const val = isKm
          ? round2(Math.max(Number(r.running_km) || 0, Number(r.running_hours) || 0))
          : round2(Number(r.running_hours) || 0);
        if (val > 0) {
          updCur.run(val, r.id);
          currentHoursAligned++;
        }
      }
    }

    // 5. Enrich fuel_issues, meter_readings, fuel_meter_readings, conditions, job_cards,
    // job_requests, service_jobs, and clean post-error tail snapshots from committed charts
    const crossSync = enrichCrossSystemRecords(db, { syncCleanTails: true });

    return {
      meterTypesUpdated,
      assetMetaUpdated,
      runningKmBackfilled,
      currentHoursAligned,
      crossSync,
    };
  })();
}

module.exports = { runMigration };
