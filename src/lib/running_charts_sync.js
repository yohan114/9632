'use strict';

// PostgreSQL 16+ async cross-system synchronization for committed Running Chart entries.
const assetMeters = require('./asset_meters');
const { formatDateOnly } = require('../db/adapter');

function safeJsonParse(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function round2(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return null;
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

function d10(v) {
  if (!v) return '';
  return formatDateOnly(v) || '';
}

function hasEntryMeterError(entry) {
  const hasFix =
    (entry.corrected_start_meter !== null && entry.corrected_start_meter !== undefined) ||
    (entry.corrected_end_meter !== null && entry.corrected_end_meter !== undefined) ||
    (entry.corrected_worked_units !== null && entry.corrected_worked_units !== undefined);

  const effStart = hasFix && entry.corrected_start_meter != null ? Number(entry.corrected_start_meter) : entry.start_meter;
  const effEnd = hasFix && entry.corrected_end_meter != null ? Number(entry.corrected_end_meter) : entry.end_meter;
  let worked = hasFix && entry.corrected_worked_units != null ? Number(entry.corrected_worked_units) : entry.worked_units;
  if (worked == null && effStart != null && effEnd != null) {
    worked = round2(Number(effEnd) - Number(effStart));
  }

  const unitType = entry.unit_type || 'HOURS';
  const maxDaily = unitType === 'KM' ? 1500 : 24;
  if (worked != null && (Number(worked) < 0 || Number(worked) > maxDaily)) return true;
  if (hasFix) return false;

  const flags = Array.isArray(entry.flags) ? entry.flags : safeJsonParse(entry.flags_json, []);
  return flags.some((f) => {
    if (f.severity !== 'error') return false;
    if (f.code === 'NEGATIVE_WORKED' || f.code === 'IMPOSSIBLE_DAILY_KM' || f.code === 'METER_OVERLAP') return true;
    if (f.code === 'IMPOSSIBLE_DAILY_HOURS') {
      return entry.worked_units != null && Number(entry.worked_units) > 24;
    }
    return false;
  });
}

function resolveSafeEntryMeter(entry) {
  const flags = Array.isArray(entry.flags) ? entry.flags : safeJsonParse(entry.flags_json, []);
  const fuelMeterBad = flags.some((f) => f.code === 'FUEL_METER_OUT_OF_RANGE');
  const fuelMeter = !fuelMeterBad && entry.fuel_issue_meter != null ? Number(entry.fuel_issue_meter) : null;
  if (fuelMeter != null && Number.isFinite(fuelMeter) && fuelMeter > 1) {
    return round2(fuelMeter);
  }
  if (hasEntryMeterError(entry)) return null;

  const effEnd = entry.corrected_end_meter != null ? Number(entry.corrected_end_meter) : (entry.end_meter != null ? Number(entry.end_meter) : null);
  if (effEnd != null && Number.isFinite(effEnd) && effEnd > 1) return round2(effEnd);

  const effStart = entry.corrected_start_meter != null ? Number(entry.corrected_start_meter) : (entry.start_meter != null ? Number(entry.start_meter) : null);
  if (effStart != null && Number.isFinite(effStart) && effStart > 1) return round2(effStart);
  return null;
}

function isPlaceholderDriver(driverName) {
  const s = String(driverName || '').trim().toLowerCase();
  if (!s) return true;
  return s.includes('galagedara') || s.startsWith('cep-03');
}

function isOmittedSummaryFaultReason(reason) {
  const s = String(reason || '').trim().toLowerCase();
  if (!s) return true;
  return (
    s.includes('monthly summary workbook') ||
    s.includes('daily meter reading omitted') ||
    s.includes('meter reading omitted') ||
    s.includes('omitted')
  );
}

function makeMeterRepo(db) {
  return {
    get: (sql, ...params) => db.get(sql, params),
    all: (sql, ...params) => db.all(sql, params),
    run: (sql, ...params) => db.run(sql, params),
  };
}

async function backfillRcFuelMeterFromFuelIssuesAsync(db, entries) {
  let updated = 0;
  for (const e of entries) {
    if (!e.asset_id || !Number(e.fuel_litres) || e.fuel_issue_meter != null) continue;
    const entryDay = d10(e.entry_date);
    const row = await db.get(
      `SELECT meter_reading
         FROM core.fuel_issues
        WHERE asset_id = ?
          AND substr(CAST(issue_date AS TEXT), 1, 10) = ?
          AND (project_id = ? OR source_project_id = ? OR target_project_id = ?)
          AND COALESCE(voided, FALSE) = FALSE
          AND COALESCE(is_voided, FALSE) = FALSE
          AND meter_reading IS NOT NULL
          AND meter_reading > 10
        ORDER BY meter_reading DESC
        LIMIT 1`,
      [e.asset_id, entryDay, e.project_id, e.project_id, e.project_id]
    );
    if (row && Number(row.meter_reading) > 10) {
      const mVal = round2(row.meter_reading);
      await db.run('UPDATE core.running_chart_entries SET fuel_issue_meter = ?, updated_at = NOW() WHERE id = ?', [mVal, e.id]);
      e.fuel_issue_meter = mVal;
      updated++;
    }
  }
  return updated;
}

async function enrichFuelIssuesFromEntriesAsync(db, entries, summaryDriverMap, actorId) {
  let fuelIssuesUpdated = 0;
  let fuelChartsFilled = 0;
  let fuelMetersFilled = 0;
  let dummyCleared = 0;
  let faultyCleared = 0;

  for (const e of entries) {
    if (!e.asset_id) continue;
    const entryDay = d10(e.entry_date);
    const safeMeter = resolveSafeEntryMeter(e);
    const driver = e.driver_name || summaryDriverMap.get(`${e.import_id}|${e.raw_vehicle_label}`) || null;
    const fiRows = (await db.all(
      `SELECT fi.id, fi.asset_id, fi.asset_code, fi.issue_date, fi.meter_reading,
              fi.meter_type, fi.running_chart_no, fi.driver_name,
              fi.meter_faulty, fi.meter_fault_reason
         FROM core.fuel_issues fi
         LEFT JOIN core.fuel_tanks ft ON ft.id = COALESCE(fi.source_tank_id, fi.bulk_tank_id)
        WHERE fi.asset_id = ?
          AND substr(CAST(fi.issue_date AS TEXT), 1, 10) = ?
          AND (fi.project_id = ? OR fi.source_project_id = ? OR fi.target_project_id = ? OR ft.project_id = ?)
          AND COALESCE(fi.voided, FALSE) = FALSE
          AND COALESCE(fi.is_voided, FALSE) = FALSE`,
      [e.asset_id, entryDay, e.project_id, e.project_id, e.project_id, e.project_id]
    )) || [];

    for (const fi of fiRows) {
      const sets = [];
      const params = [];

      if ((!fi.running_chart_no || !String(fi.running_chart_no).trim()) && e.r_chart_no) {
        sets.push('running_chart_no = ?');
        params.push(String(e.r_chart_no).trim());
        fuelChartsFilled++;
      }

      const curMeter = fi.meter_reading != null ? Number(fi.meter_reading) : null;
      let hasValidMeter = curMeter !== null && curMeter > 1;
      if ((curMeter === null || curMeter <= 1) && safeMeter != null && safeMeter > 1) {
        sets.push('meter_reading = ?');
        params.push(safeMeter);
        fuelMetersFilled++;
        hasValidMeter = true;
        if (curMeter !== null && curMeter <= 1) dummyCleared++;

        const fmrHit = await db.get(
          `SELECT 1 FROM core.fuel_meter_readings
            WHERE asset_id = ? AND substr(CAST(reading_date AS TEXT), 1, 10) = ? AND ABS(meter_reading - ?) < 0.1
            LIMIT 1`,
          [fi.asset_id, entryDay, safeMeter]
        );
        if (!fmrHit) {
          await db.run(
            `INSERT INTO core.fuel_meter_readings (id, asset_id, asset_code, meter_reading, meter_type, reading_date, source, recorded_by)
             VALUES (?, ?, ?, ?, ?, ?, 'FUEL_ISSUE', ?)
             ON CONFLICT (id) DO NOTHING`,
            [
              `fmr-fi-${fi.id}`,
              fi.asset_id,
              fi.asset_code || e.asset_code || e.raw_vehicle_label,
              safeMeter,
              e.unit_type || 'HOURS',
              d10(fi.issue_date) || entryDay,
              actorId,
            ]
          );
        }
      } else if (curMeter !== null && curMeter > 0 && curMeter <= 1) {
        sets.push('meter_reading = NULL');
        dummyCleared++;
      }

      if (Number(fi.meter_faulty || 0) === 1 && hasValidMeter && isOmittedSummaryFaultReason(fi.meter_fault_reason)) {
        sets.push('meter_faulty = 0');
        sets.push('meter_fault_reason = NULL');
        faultyCleared++;
      }

      if (e.unit_type && (!fi.meter_type || fi.meter_type !== e.unit_type)) {
        sets.push('meter_type = ?');
        params.push(e.unit_type);
      }

      if (driver && isPlaceholderDriver(fi.driver_name)) {
        sets.push('driver_name = ?');
        params.push(driver);
      }

      if (sets.length) {
        sets.push('updated_at = NOW()');
        params.push(fi.id);
        await db.run(`UPDATE core.fuel_issues SET ${sets.join(', ')} WHERE id = ?`, params);
        fuelIssuesUpdated++;
      }
    }
  }

  return { fuelIssuesUpdated, fuelChartsFilled, fuelMetersFilled, dummyCleared, faultyCleared };
}

async function syncMeterLedgersAndConditionsAsync(db, entries, actorId) {
  let meterReadingsInserted = 0;
  let fuelMeterReadingsInserted = 0;
  let dailyConditionsInserted = 0;

  for (const e of entries) {
    if (!e.asset_id) continue;
    const entryDay = d10(e.entry_date);
    const code = e.asset_code || e.raw_vehicle_label;
    const safeMeter = resolveSafeEntryMeter(e);

    if (safeMeter != null && safeMeter > 1) {
      const note = `${e.project_code || 'Site'} Running Chart${e.r_chart_no ? ` #${e.r_chart_no}` : ''}`;
      const mrHit = await db.get(
        `SELECT id FROM core.meter_readings
          WHERE asset_id = ? AND substr(CAST(reading_date AS TEXT), 1, 10) = ? AND ABS(reading - ?) < 0.05
          LIMIT 1`,
        [e.asset_id, entryDay, safeMeter]
      );
      if (!mrHit) {
        await db.run(
          `INSERT INTO core.meter_readings (asset_id, reading, meter_type, reading_date, recorded_by, source, notes)
           VALUES (?, ?, ?, ?, ?, 'RUNNING_CHART', ?)`,
          [e.asset_id, safeMeter, e.unit_type || 'HOURS', entryDay, actorId, note]
        );
        meterReadingsInserted++;
      }

      const fmrHit = await db.get(
        `SELECT 1 FROM core.fuel_meter_readings
          WHERE asset_id = ? AND substr(CAST(reading_date AS TEXT), 1, 10) = ? AND ABS(meter_reading - ?) < 0.1
          LIMIT 1`,
        [e.asset_id, entryDay, safeMeter]
      );
      if (!fmrHit) {
        await db.run(
          `INSERT INTO core.fuel_meter_readings (id, asset_id, asset_code, meter_reading, meter_type, reading_date, source, recorded_by)
           VALUES (?, ?, ?, ?, ?, ?, 'DAILY_LOG', ?)
           ON CONFLICT (id) DO NOTHING`,
          [`fmr-rc-${e.asset_id}-${entryDay}`, e.asset_id, code, safeMeter, e.unit_type || 'HOURS', entryDay, actorId]
        );
        fuelMeterReadingsInserted++;
      }
    }

    const fdcHit = await db.get(
      'SELECT 1 FROM core.fuel_daily_conditions WHERE asset_id = ? AND substr(CAST(condition_date AS TEXT), 1, 10) = ? LIMIT 1',
      [e.asset_id, entryDay]
    );
    if (!fdcHit) {
      const status = e.run_status === 'RUNNING' ? 'WORKING' : 'IDLE';
      const reason = [e.run_status !== 'RUNNING' ? e.run_status : null, e.remarks || null].filter(Boolean).join(' · ') || null;
      const res = await db.run(
        `INSERT INTO core.fuel_daily_conditions (id, asset_id, asset_code, condition_date, working_status, breakdown_reason, location, recorded_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
        [`fdc-rc-${e.asset_id}-${entryDay}`, e.asset_id, code, entryDay, status, reason, e.project_name || e.project_code || null, actorId]
      );
      if (res.changes > 0) dailyConditionsInserted++;
    }
  }

  return { meterReadingsInserted, fuelMeterReadingsInserted, dailyConditionsInserted };
}

async function syncCleanTailAssetMetersAsync(db, entries) {
  const byBlock = new Map();
  for (const e of entries) {
    if (!e.asset_id) continue;
    const key = `${e.import_id}|${e.asset_id}|${e.raw_vehicle_label}`;
    const list = byBlock.get(key) || [];
    list.push(e);
    byBlock.set(key, list);
  }

  const meterRepo = makeMeterRepo(db);
  let updated = 0;
  for (const rows of byBlock.values()) {
    rows.sort((a, b) => d10(a.entry_date).localeCompare(d10(b.entry_date)));
    const assetId = rows[0].asset_id;
    const unitType = rows[0].unit_type || 'HOURS';

    let lastErrDate = '';
    for (const r of rows) {
      const ed = d10(r.entry_date);
      if (hasEntryMeterError(r) && ed > lastErrDate) lastErrDate = ed;
    }
    const cleanTail = rows.filter((r) => !lastErrDate || d10(r.entry_date) > lastErrDate);
    const validEnds = cleanTail
      .map((r) => {
        const endVal = r.corrected_end_meter != null ? Number(r.corrected_end_meter) : r.end_meter;
        return endVal != null && Number.isFinite(Number(endVal)) && Number(endVal) > 0
          ? { entry_date: d10(r.entry_date), end_meter: Number(endVal) }
          : null;
      })
      .filter(Boolean);
    if (!validEnds.length) continue;

    const latest = validEnds[validEnds.length - 1];
    const existing = await db.get('SELECT running_hours, running_km, current_hours FROM core.assets WHERE id = ?', [Number(assetId)]);
    if (!existing) continue;
    const existingFloor = unitType === 'KM'
      ? Math.max(
          Number(existing.running_km) || 0,
          Number(existing.current_hours) || 0,
          existing.running_km == null ? (Number(existing.running_hours) || 0) : 0
        )
      : Math.max(Number(existing.running_hours) || 0, Number(existing.current_hours) || 0);

    if (latest.end_meter > existingFloor) {
      const ok = await assetMeters.syncAssetMeterSnapshotAsync(meterRepo, {
        assetId,
        value: latest.end_meter,
        unit: unitType === 'KM' ? 'KM' : 'HOURS',
        dateStr: latest.entry_date,
      });
      if (ok) updated++;
    }
  }
  return updated;
}

async function enrichCrossSystemRecordsAsync(db, { importId = null, projectId = null, yearMonth = null, actorId = null, syncCleanTails = false } = {}) {
  const where = ["i.status = 'COMMITTED'"];
  const params = [];
  if (importId != null) {
    where.push('e.import_id = ?');
    params.push(Number(importId));
  }
  if (projectId != null) {
    where.push('e.project_id = ?');
    params.push(Number(projectId));
  }
  if (yearMonth) {
    where.push('e.year_month = ?');
    params.push(yearMonth);
  }

  const entries = (await db.all(
    `SELECT e.*, p.code AS project_code, p.name AS project_name,
            a.code AS asset_code, s.driver_name
       FROM core.running_chart_entries e
       JOIN core.running_chart_imports i ON i.id = e.import_id
       LEFT JOIN core.projects p ON p.id = e.project_id
       LEFT JOIN core.assets a ON a.id = e.asset_id
       LEFT JOIN core.running_chart_monthly_summaries s
         ON s.import_id = e.import_id
        AND COALESCE(s.asset_id, -1) = COALESCE(e.asset_id, -1)
        AND s.raw_vehicle_label = e.raw_vehicle_label
      WHERE ${where.join(' AND ')}
      ORDER BY e.entry_date ASC, e.id ASC`,
    params
  )) || [];

  const summaryDriverMap = new Map();
  for (const e of entries) {
    if (e.driver_name) summaryDriverMap.set(`${e.import_id}|${e.raw_vehicle_label}`, e.driver_name);
  }

  const reverseFilledRcFuelMeters = await backfillRcFuelMeterFromFuelIssuesAsync(db, entries);
  const fuelStats = await enrichFuelIssuesFromEntriesAsync(db, entries, summaryDriverMap, actorId);
  const ledgerStats = await syncMeterLedgersAndConditionsAsync(db, entries, actorId);
  const cleanTailAssetsSynced = syncCleanTails ? await syncCleanTailAssetMetersAsync(db, entries) : 0;

  return {
    entries_scanned: entries.length,
    reverse_filled_rc_fuel_meters: reverseFilledRcFuelMeters,
    ...fuelStats,
    ...ledgerStats,
    clean_tail_assets_synced: cleanTailAssetsSynced,
  };
}

module.exports = {
  resolveSafeEntryMeter,
  enrichCrossSystemRecordsAsync,
};
