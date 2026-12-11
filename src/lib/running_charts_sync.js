'use strict';

const assetMeters = require('./asset_meters');

function hasTable(coreDb, tableName) {
  return Boolean(coreDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName));
}

function getCols(coreDb, tableName) {
  if (!hasTable(coreDb, tableName)) return new Set();
  return new Set(coreDb.prepare(`PRAGMA table_info(${tableName})`).all().map((c) => c.name));
}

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

function hasEntryMeterError(entry) {
  const hasFix =
    (entry.corrected_start_meter !== null && entry.corrected_start_meter !== undefined) ||
    (entry.corrected_end_meter !== null && entry.corrected_end_meter !== undefined) ||
    (entry.corrected_worked_units !== null && entry.corrected_worked_units !== undefined);

  const effStart = hasFix && entry.corrected_start_meter != null ? Number(entry.corrected_start_meter) : entry.start_meter;
  const effEnd = hasFix && entry.corrected_end_meter != null ? Number(entry.corrected_end_meter) : entry.end_meter;
  let worked = hasFix && entry.corrected_worked_units != null ? Number(entry.corrected_worked_units) : entry.worked_units;
  if (worked == null && effStart != null && effEnd != null) {
    worked = round2(effEnd - effStart);
  }

  const unitType = entry.unit_type || 'HOURS';
  const maxDaily = unitType === 'KM' ? 1500 : 24;
  if (worked != null && (worked < 0 || worked > maxDaily)) return true;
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

function formatDocMeter(value, unitType) {
  const unit = unitType === 'KM' ? 'km' : 'h';
  return `${round2(value)}${unit}`;
}

function pickNearestMeterReading(assetEntries, targetDate) {
  if (!assetEntries || !assetEntries.length || !targetDate) return null;
  const exact = assetEntries.find((x) => x.entry_date === targetDate && x.safe_meter != null);
  if (exact) return exact;

  // Prefer nearest prior reading within 7 days; if none, nearest within +2 days
  const tMs = Date.parse(targetDate);
  if (!Number.isFinite(tMs)) return null;
  const dayMs = 86400000;

  let bestPrior = null;
  let bestPriorDiff = Infinity;
  let bestNext = null;
  let bestNextDiff = Infinity;

  for (const x of assetEntries) {
    if (x.safe_meter == null) continue;
    const xMs = Date.parse(x.entry_date);
    if (!Number.isFinite(xMs)) continue;
    const diffDays = (tMs - xMs) / dayMs;
    if (diffDays >= 0 && diffDays <= 7 && diffDays < bestPriorDiff) {
      bestPrior = x;
      bestPriorDiff = diffDays;
    } else if (diffDays < 0 && Math.abs(diffDays) <= 2 && Math.abs(diffDays) < bestNextDiff) {
      bestNext = x;
      bestNextDiff = Math.abs(diffDays);
    }
  }
  return bestPrior || bestNext;
}

function backfillRcFuelMeterFromFuelIssues(coreDb, entries, fiCols) {
  if (!fiCols.size) return 0;
  const findFiMeter = coreDb.prepare(`
    SELECT meter_reading
    FROM fuel_issues
    WHERE asset_id = ?
      AND substr(issue_date, 1, 10) = ?
      AND (project_id = ? OR source_project_id = ? OR target_project_id = ?)
      AND COALESCE(voided, 0) = 0
      AND COALESCE(is_voided, 0) = 0
      AND meter_reading IS NOT NULL
      AND meter_reading > 10
    ORDER BY meter_reading DESC
    LIMIT 1
  `);
  const updRc = coreDb.prepare("UPDATE running_chart_entries SET fuel_issue_meter = ?, updated_at = datetime('now') WHERE id = ?");

  let updated = 0;
  for (const e of entries) {
    if (!e.asset_id || !e.fuel_litres || e.fuel_issue_meter != null) continue;
    const row = findFiMeter.get(e.asset_id, e.entry_date, e.project_id, e.project_id, e.project_id);
    if (row && Number(row.meter_reading) > 10) {
      const mVal = round2(row.meter_reading);
      updRc.run(mVal, e.id);
      e.fuel_issue_meter = mVal;
      updated++;
    }
  }
  return updated;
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

function enrichFuelIssuesFromEntries(coreDb, entries, summaryDriverMap, fiCols, actorId) {
  if (!fiCols.size) {
    return { fuelIssuesUpdated: 0, fuelChartsFilled: 0, fuelMetersFilled: 0, dummyCleared: 0, faultyCleared: 0 };
  }

  const hasRChartCol = fiCols.has('running_chart_no');
  const hasDriverCol = fiCols.has('driver_name');
  const hasMeterTypeCol = fiCols.has('meter_type');
  const hasMeterFaultyCol = fiCols.has('meter_faulty');
  const hasMeterFaultReasonCol = fiCols.has('meter_fault_reason');
  const hasFmr = hasTable(coreDb, 'fuel_meter_readings');
  const hasFuelTanks = hasTable(coreDb, 'fuel_tanks');
  const hasTankRef = fiCols.has('source_tank_id') || fiCols.has('bulk_tank_id');
  const tankJoin = hasFuelTanks && hasTankRef
    ? `LEFT JOIN fuel_tanks ft ON ft.id = ${fiCols.has('source_tank_id') && fiCols.has('bulk_tank_id') ? 'COALESCE(fi.source_tank_id, fi.bulk_tank_id)' : (fiCols.has('source_tank_id') ? 'fi.source_tank_id' : 'fi.bulk_tank_id')}`
    : '';
  const projectMatch = hasFuelTanks && hasTankRef
    ? '(fi.project_id = ? OR fi.source_project_id = ? OR fi.target_project_id = ? OR ft.project_id = ?)'
    : '(fi.project_id = ? OR fi.source_project_id = ? OR fi.target_project_id = ?)';

  const selectFi = coreDb.prepare(`
    SELECT fi.id, fi.asset_id, fi.asset_code, fi.issue_date, fi.meter_reading,
           ${hasMeterTypeCol ? 'fi.meter_type' : "NULL AS meter_type"},
           ${hasRChartCol ? 'fi.running_chart_no' : "NULL AS running_chart_no"},
           ${hasDriverCol ? 'fi.driver_name' : "NULL AS driver_name"},
           ${hasMeterFaultyCol ? 'fi.meter_faulty' : '0 AS meter_faulty'},
           ${hasMeterFaultReasonCol ? 'fi.meter_fault_reason' : 'NULL AS meter_fault_reason'}
    FROM fuel_issues fi
    ${tankJoin}
    WHERE fi.asset_id = ?
      AND substr(fi.issue_date, 1, 10) = ?
      AND ${projectMatch}
      AND COALESCE(fi.voided, 0) = 0
      AND COALESCE(fi.is_voided, 0) = 0
  `);

  const fmrExistsStmt = hasFmr
    ? coreDb.prepare(`
        SELECT 1 FROM fuel_meter_readings
        WHERE asset_id = ? AND substr(reading_date, 1, 10) = ? AND ABS(meter_reading - ?) < 0.1
        LIMIT 1
      `)
    : null;
  const insertFmrStmt = hasFmr
    ? coreDb.prepare(`
        INSERT OR IGNORE INTO fuel_meter_readings (id, asset_id, asset_code, meter_reading, meter_type, reading_date, source, recorded_by)
        VALUES (?, ?, ?, ?, ?, ?, 'FUEL_ISSUE', ?)
      `)
    : null;

  let fuelIssuesUpdated = 0;
  let fuelChartsFilled = 0;
  let fuelMetersFilled = 0;
  let dummyCleared = 0;
  let faultyCleared = 0;

  for (const e of entries) {
    if (!e.asset_id) continue;
    const safeMeter = resolveSafeEntryMeter(e);
    const driver = e.driver_name || summaryDriverMap.get(`${e.import_id}|${e.raw_vehicle_label}`) || null;
    const fiRows = hasFuelTanks && hasTankRef
      ? selectFi.all(e.asset_id, e.entry_date, e.project_id, e.project_id, e.project_id, e.project_id)
      : selectFi.all(e.asset_id, e.entry_date, e.project_id, e.project_id, e.project_id);

    for (const fi of fiRows) {
      const sets = [];
      const params = [];

      if (hasRChartCol && (!fi.running_chart_no || !String(fi.running_chart_no).trim()) && e.r_chart_no) {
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

        if (hasFmr && !fmrExistsStmt.get(fi.asset_id, e.entry_date, safeMeter)) {
          insertFmrStmt.run(
            `fmr-fi-${fi.id}`,
            fi.asset_id,
            fi.asset_code || e.asset_code || e.raw_vehicle_label,
            safeMeter,
            e.unit_type || 'HOURS',
            String(fi.issue_date || e.entry_date).slice(0, 19),
            actorId
          );
        }
      } else if (curMeter !== null && curMeter > 0 && curMeter <= 1) {
        sets.push('meter_reading = NULL');
        dummyCleared++;
      }

      if (hasMeterFaultyCol && Number(fi.meter_faulty || 0) === 1 && hasValidMeter && isOmittedSummaryFaultReason(fi.meter_fault_reason)) {
        sets.push('meter_faulty = 0');
        if (hasMeterFaultReasonCol) {
          sets.push('meter_fault_reason = NULL');
        }
        faultyCleared++;
      }

      if (hasMeterTypeCol && e.unit_type && (!fi.meter_type || fi.meter_type !== e.unit_type)) {
        sets.push('meter_type = ?');
        params.push(e.unit_type);
      }

      if (hasDriverCol && driver && isPlaceholderDriver(fi.driver_name)) {
        sets.push('driver_name = ?');
        params.push(driver);
      }

      if (sets.length) {
        if (fiCols.has('updated_at')) sets.push("updated_at = datetime('now')");
        params.push(fi.id);
        coreDb.prepare(`UPDATE fuel_issues SET ${sets.join(', ')} WHERE id = ?`).run(...params);
        fuelIssuesUpdated++;
      }
    }
  }

  return { fuelIssuesUpdated, fuelChartsFilled, fuelMetersFilled, dummyCleared, faultyCleared };
}

function syncMeterLedgersAndConditions(coreDb, entries, actorId) {
  const hasMr = hasTable(coreDb, 'meter_readings');
  const hasFmr = hasTable(coreDb, 'fuel_meter_readings');
  const hasFdc = hasTable(coreDb, 'fuel_daily_conditions');

  const mrCheckStmt = hasMr
    ? coreDb.prepare(`
        SELECT id FROM meter_readings
        WHERE asset_id = ? AND substr(reading_date, 1, 10) = ? AND ABS(reading - ?) < 0.05
        LIMIT 1
      `)
    : null;
  const mrInsertStmt = hasMr
    ? coreDb.prepare(`
        INSERT INTO meter_readings (asset_id, reading, meter_type, reading_date, recorded_by, source, notes)
        VALUES (?, ?, ?, ?, ?, 'RUNNING_CHART', ?)
      `)
    : null;

  const fmrCheckStmt = hasFmr
    ? coreDb.prepare(`
        SELECT 1 FROM fuel_meter_readings
        WHERE asset_id = ? AND substr(reading_date, 1, 10) = ? AND ABS(meter_reading - ?) < 0.1
        LIMIT 1
      `)
    : null;
  const fmrInsertStmt = hasFmr
    ? coreDb.prepare(`
        INSERT OR IGNORE INTO fuel_meter_readings (id, asset_id, asset_code, meter_reading, meter_type, reading_date, source, recorded_by)
        VALUES (?, ?, ?, ?, ?, ?, 'DAILY_LOG', ?)
      `)
    : null;

  const fdcCheckStmt = hasFdc
    ? coreDb.prepare('SELECT 1 FROM fuel_daily_conditions WHERE asset_id = ? AND substr(condition_date, 1, 10) = ? LIMIT 1')
    : null;
  const fdcInsertStmt = hasFdc
    ? coreDb.prepare(`
        INSERT OR IGNORE INTO fuel_daily_conditions (id, asset_id, asset_code, condition_date, working_status, breakdown_reason, location, recorded_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
    : null;

  let meterReadingsInserted = 0;
  let fuelMeterReadingsInserted = 0;
  let dailyConditionsInserted = 0;

  for (const e of entries) {
    if (!e.asset_id) continue;
    const code = e.asset_code || e.raw_vehicle_label;
    const safeMeter = resolveSafeEntryMeter(e);

    if (safeMeter != null && safeMeter > 1) {
      const note = `${e.project_code || 'Site'} Running Chart${e.r_chart_no ? ` #${e.r_chart_no}` : ''}`;
      if (hasMr && !mrCheckStmt.get(e.asset_id, e.entry_date, safeMeter)) {
        mrInsertStmt.run(e.asset_id, safeMeter, e.unit_type || 'HOURS', e.entry_date, actorId, note);
        meterReadingsInserted++;
      }
      if (hasFmr && !fmrCheckStmt.get(e.asset_id, e.entry_date, safeMeter)) {
        fmrInsertStmt.run(`fmr-rc-${e.asset_id}-${e.entry_date}`, e.asset_id, code, safeMeter, e.unit_type || 'HOURS', e.entry_date, actorId);
        fuelMeterReadingsInserted++;
      }
    }

    if (hasFdc && !fdcCheckStmt.get(e.asset_id, e.entry_date)) {
      const status = e.run_status === 'RUNNING' ? 'WORKING' : 'IDLE';
      const reason = [e.run_status !== 'RUNNING' ? e.run_status : null, e.remarks || null].filter(Boolean).join(' · ') || null;
      const res = fdcInsertStmt.run(
        `fdc-rc-${e.asset_id}-${e.entry_date}`,
        e.asset_id,
        code,
        e.entry_date,
        status,
        reason,
        e.project_name || e.project_code || null,
        actorId
      );
      if (res.changes > 0) dailyConditionsInserted++;
    }
  }

  return { meterReadingsInserted, fuelMeterReadingsInserted, dailyConditionsInserted };
}

function enrichMaintenanceRecordsFromEntries(coreDb, entries, summaryDriverMap) {
  const byAsset = new Map();
  const assetDrivers = new Map();
  const scopePairs = new Set();

  for (const e of entries) {
    if (!e.asset_id) continue;
    scopePairs.add(`${e.asset_id}|${e.year_month}`);
    const drv = e.driver_name || summaryDriverMap.get(`${e.import_id}|${e.raw_vehicle_label}`);
    if (drv && !assetDrivers.has(e.asset_id)) assetDrivers.set(e.asset_id, drv);
    const list = byAsset.get(e.asset_id) || [];
    list.push({ entry_date: e.entry_date, unit_type: e.unit_type, safe_meter: resolveSafeEntryMeter(e) });
    byAsset.set(e.asset_id, list);
  }

  const assetIds = [...byAsset.keys()];
  if (!assetIds.length) return { jobCardsUpdated: 0, jobRequestsUpdated: 0, serviceJobsUpdated: 0 };

  // Also include valid fuel_issues readings as fallback for assets whose chart was blank (e.g. DT-47)
  if (hasTable(coreDb, 'fuel_issues')) {
    const placeholders = assetIds.map(() => '?').join(',');
    const months = [...new Set(entries.map((e) => e.year_month).filter(Boolean))];
    const mPh = months.map(() => '?').join(',');
    const fiFallbackRows = coreDb.prepare(`
      SELECT asset_id, substr(issue_date, 1, 10) AS d, meter_reading, COALESCE(meter_type, 'KM') AS meter_type
      FROM fuel_issues
      WHERE asset_id IN (${placeholders})
        AND substr(issue_date, 1, 7) IN (${mPh})
        AND COALESCE(voided, 0) = 0 AND COALESCE(is_voided, 0) = 0
        AND meter_reading > 10
    `).all(...assetIds, ...months);
    for (const r of fiFallbackRows) {
      const list = byAsset.get(r.asset_id) || [];
      if (!list.some((x) => x.entry_date === r.d && x.safe_meter != null)) {
        list.push({ entry_date: r.d, unit_type: r.meter_type === 'HOURS' ? 'HOURS' : 'KM', safe_meter: round2(r.meter_reading) });
      }
      byAsset.set(r.asset_id, list);
    }
  }

  let jobCardsUpdated = 0;
  let jobRequestsUpdated = 0;
  let serviceJobsUpdated = 0;

  const placeholders = assetIds.map(() => '?').join(',');
  const jcCols = getCols(coreDb, 'job_cards');
  if (jcCols.has('meter_reading')) {
    const hasDrv = jcCols.has('driver_name');
    const jcs = coreDb.prepare(`
      SELECT id, asset_id, substr(COALESCE(reported_at, requested_at, started_at, created_at), 1, 10) AS d,
             meter_reading, ${hasDrv ? 'driver_name' : 'NULL AS driver_name'}
      FROM job_cards
      WHERE asset_id IN (${placeholders})
    `).all(...assetIds);
    for (const jc of jcs) {
      const ym = String(jc.d || '').slice(0, 7);
      if (!scopePairs.has(`${jc.asset_id}|${ym}`)) continue;
      const sets = [];
      const params = [];
      const needsMeter = !jc.meter_reading || ['', '-', '—'].includes(String(jc.meter_reading).trim());
      if (needsMeter) {
        const match = pickNearestMeterReading(byAsset.get(jc.asset_id), jc.d);
        if (match && match.safe_meter != null) {
          sets.push('meter_reading = ?');
          params.push(formatDocMeter(match.safe_meter, match.unit_type));
        }
      }
      const drv = assetDrivers.get(jc.asset_id);
      if (hasDrv && (!jc.driver_name || !String(jc.driver_name).trim()) && drv) {
        sets.push('driver_name = ?');
        params.push(drv);
      }
      if (sets.length) {
        params.push(jc.id);
        coreDb.prepare(`UPDATE job_cards SET ${sets.join(', ')} WHERE id = ?`).run(...params);
        jobCardsUpdated++;
      }
    }
  }

  const jrCols = getCols(coreDb, 'job_requests');
  if (jrCols.has('meter_reading')) {
    const hasDrv = jrCols.has('driver_name');
    const jrs = coreDb.prepare(`
      SELECT id, asset_id, substr(COALESCE(req_date, created_at), 1, 10) AS d,
             meter_reading, ${hasDrv ? 'driver_name' : 'NULL AS driver_name'}
      FROM job_requests
      WHERE asset_id IN (${placeholders})
    `).all(...assetIds);
    for (const jr of jrs) {
      const ym = String(jr.d || '').slice(0, 7);
      if (!scopePairs.has(`${jr.asset_id}|${ym}`)) continue;
      const sets = [];
      const params = [];
      const needsMeter = !jr.meter_reading || ['', '-', '—'].includes(String(jr.meter_reading).trim());
      if (needsMeter) {
        const match = pickNearestMeterReading(byAsset.get(jr.asset_id), jr.d);
        if (match && match.safe_meter != null) {
          sets.push('meter_reading = ?');
          params.push(formatDocMeter(match.safe_meter, match.unit_type));
        }
      }
      const drv = assetDrivers.get(jr.asset_id);
      if (hasDrv && (!jr.driver_name || !String(jr.driver_name).trim()) && drv) {
        sets.push('driver_name = ?');
        params.push(drv);
      }
      if (sets.length) {
        params.push(jr.id);
        coreDb.prepare(`UPDATE job_requests SET ${sets.join(', ')} WHERE id = ?`).run(...params);
        jobRequestsUpdated++;
      }
    }
  }

  const sjCols = getCols(coreDb, 'service_jobs');
  if (sjCols.has('meter_reading')) {
    const hasUnit = sjCols.has('meter_unit');
    const sjs = coreDb.prepare(`
      SELECT id, asset_id, substr(service_date, 1, 10) AS d, meter_reading,
             ${hasUnit ? 'meter_unit' : 'NULL AS meter_unit'}
      FROM service_jobs
      WHERE asset_id IN (${placeholders})
    `).all(...assetIds);
    for (const sj of sjs) {
      const ym = String(sj.d || '').slice(0, 7);
      if (!scopePairs.has(`${sj.asset_id}|${ym}`)) continue;
      const needsMeter = !sj.meter_reading || ['', '-', '—'].includes(String(sj.meter_reading).trim());
      if (!needsMeter) continue;
      const match = pickNearestMeterReading(byAsset.get(sj.asset_id), sj.d);
      if (match && match.safe_meter != null) {
        if (hasUnit) {
          coreDb
            .prepare('UPDATE service_jobs SET meter_reading = ?, meter_unit = ? WHERE id = ?')
            .run(String(match.safe_meter), match.unit_type === 'KM' ? 'KM' : 'HRS', sj.id);
        } else {
          coreDb.prepare('UPDATE service_jobs SET meter_reading = ? WHERE id = ?').run(String(match.safe_meter), sj.id);
        }
        serviceJobsUpdated++;
      }
    }
  }

  return { jobCardsUpdated, jobRequestsUpdated, serviceJobsUpdated };
}

function syncCleanTailAssetMeters(coreDb, entries) {
  const byBlock = new Map();
  for (const e of entries) {
    if (!e.asset_id) continue;
    const key = `${e.import_id}|${e.asset_id}|${e.raw_vehicle_label}`;
    const list = byBlock.get(key) || [];
    list.push(e);
    byBlock.set(key, list);
  }

  let updated = 0;
  for (const rows of byBlock.values()) {
    rows.sort((a, b) => String(a.entry_date).localeCompare(String(b.entry_date)));
    const assetId = rows[0].asset_id;
    const unitType = rows[0].unit_type || 'HOURS';

    let lastErrDate = '';
    for (const r of rows) {
      if (hasEntryMeterError(r) && r.entry_date > lastErrDate) {
        lastErrDate = r.entry_date;
      }
    }
    const cleanTail = rows.filter((r) => !lastErrDate || r.entry_date > lastErrDate);
    const validEnds = cleanTail
      .map((r) => {
        const endVal = r.corrected_end_meter != null ? Number(r.corrected_end_meter) : r.end_meter;
        return endVal != null && Number.isFinite(Number(endVal)) && Number(endVal) > 0
          ? { entry_date: r.entry_date, end_meter: Number(endVal) }
          : null;
      })
      .filter(Boolean);
    if (!validEnds.length) continue;

    const latest = validEnds[validEnds.length - 1];
    const existing = coreDb.prepare('SELECT running_hours, running_km, current_hours FROM assets WHERE id = ?').get(Number(assetId));
    if (!existing) continue;
    const existingFloor = unitType === 'KM'
      ? Math.max(
          Number(existing.running_km) || 0,
          Number(existing.current_hours) || 0,
          existing.running_km == null ? (Number(existing.running_hours) || 0) : 0
        )
      : Math.max(Number(existing.running_hours) || 0, Number(existing.current_hours) || 0);

    if (latest.end_meter > existingFloor) {
      const ok = assetMeters.syncAssetMeterSnapshot(coreDb, {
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

/**
 * Synchronize missing telemetry, running chart numbers, drivers, daily conditions, and
 * job/service meters across WorkshopOne tables from committed running chart entries.
 */
function enrichCrossSystemRecords(coreDb, { importId = null, projectId = null, yearMonth = null, actorId = null, syncCleanTails = false } = {}) {
  if (!hasTable(coreDb, 'running_chart_entries') || !hasTable(coreDb, 'running_chart_imports')) {
    return { skipped: true };
  }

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

  const entries = coreDb.prepare(`
    SELECT e.*, p.code AS project_code, p.name AS project_name,
           a.code AS asset_code, s.driver_name
    FROM running_chart_entries e
    JOIN running_chart_imports i ON i.id = e.import_id
    LEFT JOIN projects p ON p.id = e.project_id
    LEFT JOIN assets a ON a.id = e.asset_id
    LEFT JOIN running_chart_monthly_summaries s
      ON s.import_id = e.import_id
     AND COALESCE(s.asset_id, -1) = COALESCE(e.asset_id, -1)
     AND s.raw_vehicle_label = e.raw_vehicle_label
    WHERE ${where.join(' AND ')}
    ORDER BY e.entry_date ASC, e.id ASC
  `).all(...params);

  const summaryDriverMap = new Map();
  for (const e of entries) {
    if (e.driver_name) summaryDriverMap.set(`${e.import_id}|${e.raw_vehicle_label}`, e.driver_name);
  }

  const fiCols = getCols(coreDb, 'fuel_issues');
  const reverseFilledRcFuelMeters = backfillRcFuelMeterFromFuelIssues(coreDb, entries, fiCols);
  const fuelStats = enrichFuelIssuesFromEntries(coreDb, entries, summaryDriverMap, fiCols, actorId);
  const ledgerStats = syncMeterLedgersAndConditions(coreDb, entries, actorId);
  const maintStats = enrichMaintenanceRecordsFromEntries(coreDb, entries, summaryDriverMap);
  const cleanTailAssetsSynced = syncCleanTails ? syncCleanTailAssetMeters(coreDb, entries) : 0;

  return {
    entries_scanned: entries.length,
    reverse_filled_rc_fuel_meters: reverseFilledRcFuelMeters,
    ...fuelStats,
    ...ledgerStats,
    ...maintStats,
    clean_tail_assets_synced: cleanTailAssetsSynced,
  };
}

module.exports = {
  resolveSafeEntryMeter,
  enrichCrossSystemRecords,
};
