'use strict';

// PostgreSQL 16+ Running Chart Excel preview & idempotent import engine.
const { coreDb } = require('../db/runtime');
const emitter = require('./emitter');
const { parseRunningChartFile, round2, canonLabel } = require('./running_charts_parser');
const { resolveRunningChartLabelAsync } = require('./running_charts_resolver');
const { validateParsedWorkbook } = require('./running_charts_validator');
const assetMeters = require('./asset_meters');
const { enrichCrossSystemRecordsAsync } = require('./running_charts_sync');

function safeJsonParse(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

async function recordAuditAsync(db, { userId = null, entity, entityId = null, action, before = null, after = null, reason = null }) {
  try {
    await db.run(
      `INSERT INTO core.audit_log (user_id, entity, entity_id, action, before_json, after_json, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        userId,
        entity,
        entityId,
        action,
        before == null ? null : JSON.stringify(before),
        after == null ? null : JSON.stringify(after),
        reason || null,
      ]
    );
  } catch (_) {}
  try {
    emitter.notify(entity, action, { id: entityId, actor_id: userId, reason: reason || null });
  } catch (_) {}
}

async function resolveProjectRowAsync(db, projectIdOrCode) {
  if (!projectIdOrCode) return null;
  if (/^\d+$/.test(String(projectIdOrCode).trim())) {
    return db.get('SELECT id, code, name, active FROM core.projects WHERE id = ?', [Number(projectIdOrCode)]);
  }
  return db.get('SELECT id, code, name, active FROM core.projects WHERE UPPER(code) = UPPER(?) LIMIT 1', [String(projectIdOrCode).trim()]);
}

async function listStandardRatesAsync(db) {
  try {
    return (await db.all('SELECT * FROM core.standard_fuel_rates WHERE COALESCE(active, TRUE) = TRUE ORDER BY fleet_kind DESC, id ASC')) || [];
  } catch {
    return [];
  }
}

async function resolveAndValidateParsedAsync(db, parsed, { queueAliases = false } = {}) {
  const unresolvedAssets = [];
  const mergedRedirects = [];
  const resolvedByCanon = new Map();

  const resolveOnce = async (label, isTemplate) => {
    const key = canonLabel(label);
    if (resolvedByCanon.has(key)) return resolvedByCanon.get(key);
    const res = await resolveRunningChartLabelAsync(db, label, { queueAliases, allowTemplateLookup: !isTemplate });
    resolvedByCanon.set(key, res);
    if (res.skipped_template) return res;
    if (!res.resolved) {
      unresolvedAssets.push(label);
    } else if (res.redirected_from) {
      mergedRedirects.push({
        raw_label: label,
        from_code: res.redirected_from.code,
        to_asset_id: res.asset_id,
        to_code: res.asset_code,
        reason: res.redirected_from.reason,
      });
    }
    return res;
  };

  for (const b of parsed.blocks || []) {
    b.resolved_asset = await resolveOnce(b.raw_vehicle_label, b.is_stray_template);
  }
  for (const s of parsed.monthly_summaries || []) {
    s.resolved_asset = await resolveOnce(s.raw_vehicle_label, s.is_stray_template);
  }

  const dbRates = await listStandardRatesAsync(db);
  const validation = validateParsedWorkbook(parsed, dbRates);

  return { resolvedByCanon, unresolvedAssets, mergedRedirects, validation, dbRates };
}

function applyYearMonthOverride(parsed, yearMonthOverride) {
  const ym = yearMonthOverride && /^\d{4}-\d{2}$/.test(String(yearMonthOverride).trim())
    ? String(yearMonthOverride).trim()
    : null;
  if (!ym) return;
  parsed.year_month = ym;
  for (const b of parsed.blocks || []) {
    if (!b.year_month) b.year_month = ym;
    for (const e of b.entries || []) {
      if (!e.year_month) e.year_month = b.year_month || ym;
    }
  }
}

async function reconcileMonthAsync(db, { projectId, yearMonth, previewParsed = null } = {}) {
  const project = await resolveProjectRowAsync(db, projectId);
  if (!project || !yearMonth) {
    return { fuel: [], lubricants: {}, service_hints: [], metadata: { project: project || null, year_month: yearMonth } };
  }

  const rcFuelByKey = new Map();
  const rcLubes = { oil_15w40_l: 0, oil_ds40_l: 0, oil_hydraulic_l: 0, oil_gear_l: 0, adblue_l: 0, oil_diff_l: 0, grease_kg: 0 };
  const serviceHints = [];

  if (previewParsed && previewParsed.parsed) {
    for (const block of previewParsed.parsed.blocks || []) {
      const aId = block.resolved_asset ? block.resolved_asset.asset_id : null;
      const key = aId ? `A:${aId}` : `R:${canonLabel(block.raw_vehicle_label)}`;
      const fuel = round2((block.entries || []).reduce((acc, e) => acc + (e.fuel_litres || 0), 0)) || 0;
      const cur = rcFuelByKey.get(key) || {
        key,
        asset_id: aId,
        asset_code: (block.resolved_asset && block.resolved_asset.asset_code) || block.raw_vehicle_label,
        running_chart_fuel_l: 0,
        fuel_system_l: 0,
      };
      cur.running_chart_fuel_l = round2(cur.running_chart_fuel_l + fuel) || 0;
      rcFuelByKey.set(key, cur);

      for (const e of block.entries || []) {
        rcLubes.oil_15w40_l = round2(rcLubes.oil_15w40_l + (e.oil_15w40_l || 0)) || 0;
        rcLubes.oil_ds40_l = round2(rcLubes.oil_ds40_l + (e.oil_ds40_l || 0)) || 0;
        rcLubes.oil_hydraulic_l = round2(rcLubes.oil_hydraulic_l + (e.oil_hydraulic_l || 0)) || 0;
        rcLubes.oil_gear_l = round2(rcLubes.oil_gear_l + (e.oil_gear_l || 0)) || 0;
        rcLubes.adblue_l = round2(rcLubes.adblue_l + (e.adblue_l || 0)) || 0;
        rcLubes.oil_diff_l = round2(rcLubes.oil_diff_l + (e.oil_diff_l || 0)) || 0;
        rcLubes.grease_kg = round2(rcLubes.grease_kg + (e.grease_kg || 0)) || 0;
        if (e.service_meter_hint !== null) {
          serviceHints.push({
            asset_id: aId,
            asset_code: cur.asset_code,
            entry_date: e.entry_date,
            r_chart_no: e.r_chart_no,
            service_meter_hint: e.service_meter_hint,
            remarks: e.remarks,
          });
        }
      }
    }
  } else {
    const entries = (await db.all(
      `SELECT e.*, a.code AS asset_code
         FROM core.running_chart_entries e
         JOIN core.running_chart_imports i ON i.id = e.import_id
         LEFT JOIN core.assets a ON a.id = e.asset_id
        WHERE i.status = 'COMMITTED' AND e.project_id = ? AND e.year_month = ?`,
      [project.id, yearMonth]
    )) || [];

    for (const e of entries) {
      const key = e.asset_id ? `A:${e.asset_id}` : `R:${canonLabel(e.raw_vehicle_label)}`;
      const cur = rcFuelByKey.get(key) || {
        key,
        asset_id: e.asset_id,
        asset_code: e.asset_code || e.raw_vehicle_label,
        running_chart_fuel_l: 0,
        fuel_system_l: 0,
      };
      cur.running_chart_fuel_l = round2(cur.running_chart_fuel_l + (Number(e.fuel_litres) || 0)) || 0;
      rcFuelByKey.set(key, cur);

      rcLubes.oil_15w40_l = round2(rcLubes.oil_15w40_l + (Number(e.oil_15w40_l) || 0)) || 0;
      rcLubes.oil_ds40_l = round2(rcLubes.oil_ds40_l + (Number(e.oil_ds40_l) || 0)) || 0;
      rcLubes.oil_hydraulic_l = round2(rcLubes.oil_hydraulic_l + (Number(e.oil_hydraulic_l) || 0)) || 0;
      rcLubes.oil_gear_l = round2(rcLubes.oil_gear_l + (Number(e.oil_gear_l) || 0)) || 0;
      rcLubes.adblue_l = round2(rcLubes.adblue_l + (Number(e.adblue_l) || 0)) || 0;
      rcLubes.oil_diff_l = round2(rcLubes.oil_diff_l + (Number(e.oil_diff_l) || 0)) || 0;
      rcLubes.grease_kg = round2(rcLubes.grease_kg + (Number(e.grease_kg) || 0)) || 0;

      if (e.service_meter_hint !== null) {
        serviceHints.push({
          entry_id: e.id,
          asset_id: e.asset_id,
          asset_code: cur.asset_code,
          entry_date: e.entry_date,
          r_chart_no: e.r_chart_no,
          service_meter_hint: e.service_meter_hint,
          remarks: e.remarks,
        });
      }
    }
  }

  const fuelIssuesInfo = { available: true, latest_date: null, total_l: 0 };
  const latestRow = await db.get(
    'SELECT MAX(CAST(issue_date AS TEXT)) AS d FROM core.fuel_issues WHERE COALESCE(is_voided, FALSE) = FALSE AND COALESCE(voided, FALSE) = FALSE'
  );
  fuelIssuesInfo.latest_date = latestRow ? latestRow.d : null;
  const rows = (await db.all(
    `SELECT f.asset_id, a.code AS asset_code, COALESCE(SUM(f.litres), 0)::double precision AS total_qty
       FROM core.fuel_issues f
       LEFT JOIN core.assets a ON a.id = f.asset_id
      WHERE substr(CAST(f.issue_date AS TEXT), 1, 7) = ?
        AND COALESCE(f.is_voided, FALSE) = FALSE
        AND COALESCE(f.voided, FALSE) = FALSE
        AND COALESCE(f.target_project_id, f.project_id) = ?
      GROUP BY f.asset_id, a.code`,
    [yearMonth, project.id]
  )) || [];
  for (const r of rows) {
    const key = r.asset_id ? `A:${r.asset_id}` : `R:${canonLabel(r.asset_code || 'UNKNOWN')}`;
    const cur = rcFuelByKey.get(key) || {
      key,
      asset_id: r.asset_id,
      asset_code: r.asset_code || 'UNMAPPED',
      running_chart_fuel_l: 0,
      fuel_system_l: 0,
    };
    cur.fuel_system_l = round2((cur.fuel_system_l || 0) + (Number(r.total_qty) || 0)) || 0;
    rcFuelByKey.set(key, cur);
    fuelIssuesInfo.total_l = round2(fuelIssuesInfo.total_l + (Number(r.total_qty) || 0)) || 0;
  }

  const fuelComparison = Array.from(rcFuelByKey.values())
    .map((item) => ({
      ...item,
      variance_l: round2((item.running_chart_fuel_l || 0) - (item.fuel_system_l || 0)) || 0,
    }))
    .sort((a, b) => Math.abs(b.variance_l) - Math.abs(a.variance_l));

  return {
    fuel: fuelComparison,
    fuel_system_info: fuelIssuesInfo,
    lubricants: { running_chart: rcLubes, store_ledger: { available: false, workshop_ids: [], issue_totals_by_product: [] } },
    service_hints: serviceHints,
    metadata: { project, year_month: yearMonth },
  };
}

/**
 * Dry-run parse, resolve aliases (read-only), validate anomalies, check consumption standards,
 * and preview cross-system fuel reconciliation.
 */
async function previewWorkbook({ buffer, filename, projectId, yearMonthOverride = null, sheetKindHint = null }) {
  const db = coreDb();
  const parsed = await parseRunningChartFile({ buffer, filename, sheetKindHint });
  applyYearMonthOverride(parsed, yearMonthOverride);

  const project = projectId ? await resolveProjectRowAsync(db, projectId) : await resolveProjectRowAsync(db, 'CEP-03F');
  if (projectId && !project) {
    const err = new Error('Project not found');
    err.status = 404;
    throw err;
  }

  const { unresolvedAssets, mergedRedirects, validation, dbRates } = await resolveAndValidateParsedAsync(db, parsed, {
    queueAliases: false,
  });

  let existingImport = null;
  if (project && parsed.year_month) {
    existingImport = await db.get(
      `SELECT id, filename, file_sha256, imported_at, status
         FROM core.running_chart_imports
        WHERE project_id = ? AND year_month = ? AND sheet_kind = ? AND status = 'COMMITTED'
        ORDER BY id DESC LIMIT 1`,
      [project.id, parsed.year_month, parsed.sheet_kind]
    ) || null;
  }

  const reconciliation = project && parsed.year_month
    ? await reconcileMonthAsync(db, { projectId: project.id, yearMonth: parsed.year_month, previewParsed: { parsed, validation } })
    : null;

  return {
    filename: parsed.filename,
    file_sha256: parsed.file_sha256,
    project,
    year_month: parsed.year_month,
    sheet_kind: parsed.sheet_kind,
    unit_type: parsed.unit_type,
    standard_rates_count: dbRates.length || parsed.standard_rates.length,
    blocks: (parsed.blocks || []).map((b) => ({
      raw_vehicle_label: b.raw_vehicle_label,
      sheet_vehicle_type: b.sheet_vehicle_type,
      unit_type: b.unit_type,
      is_stray_template: b.is_stray_template,
      resolved_asset: b.resolved_asset,
      entry_count: b.entries.length,
      entries: b.entries,
    })),
    monthly_summaries: validation.monthly_summaries,
    summary_sheet_totals: parsed.summary_sheet_totals,
    anomalies: validation.anomalies,
    anomaly_counts: validation.anomaly_counts,
    service_hints: validation.service_hints,
    unresolved_assets: unresolvedAssets,
    merged_redirects: mergedRedirects,
    reconciliation,
    existing_import: existingImport,
    same_file_already_committed: Boolean(existingImport && existingImport.file_sha256 === parsed.file_sha256),
  };
}

function makeImportKey(projectId, assetId, rawLabel, entryDate, rChartNo, sheetKind, refNo) {
  const target = assetId ? `A:${assetId}` : `R:${canonLabel(rawLabel)}`;
  return `${projectId}|${target}|${entryDate}|${rChartNo || ''}|${sheetKind}|${refNo || ''}`;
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

async function syncAssetBlockMetersAsync(db, assetId, rows, unitType = 'HOURS') {
  if (!assetId || !Array.isArray(rows) || !rows.length) return false;
  if (rows.some((r) => hasEntryMeterError({ ...r, unit_type: r.unit_type || unitType }))) {
    return false;
  }

  const cleanRows = rows
    .map((r) => {
      const endVal = r.corrected_end_meter != null ? Number(r.corrected_end_meter) : r.end_meter;
      return endVal != null && Number.isFinite(Number(endVal)) && Number(endVal) > 0
        ? { entry_date: String(r.entry_date).slice(0, 10), end_meter: Number(endVal) }
        : null;
    })
    .filter(Boolean);

  if (!cleanRows.length) return false;
  const latestClean = cleanRows.reduce(
    (best, cur) => (cur.entry_date > best.entry_date || (cur.entry_date === best.entry_date && cur.end_meter > best.end_meter) ? cur : best),
    cleanRows[0]
  );

  const existing = await db.get('SELECT running_hours, running_km, current_hours FROM core.assets WHERE id = ?', [Number(assetId)]);
  if (!existing) return false;
  const existingFloor = unitType === 'KM'
    ? Math.max(
        Number(existing.running_km) || 0,
        Number(existing.current_hours) || 0,
        existing.running_km == null ? (Number(existing.running_hours) || 0) : 0
      )
    : Math.max(Number(existing.running_hours) || 0, Number(existing.current_hours) || 0);
  if (latestClean.end_meter <= existingFloor) return false;

  const meterRepo = {
    get: (sql, ...params) => db.get(sql, params),
    all: (sql, ...params) => db.all(sql, params),
    run: (sql, ...params) => db.run(sql, params),
  };
  return assetMeters.syncAssetMeterSnapshotAsync(meterRepo, {
    assetId,
    value: latestClean.end_meter,
    unit: unitType === 'KM' ? 'KM' : 'HOURS',
    dateStr: latestClean.entry_date,
  });
}

async function updateSafeAssetMetersAsync(db, parsed) {
  let updated = 0;
  for (const b of parsed.blocks || []) {
    if (b.is_stray_template || !b.resolved_asset || !b.resolved_asset.asset_id) continue;
    const ok = await syncAssetBlockMetersAsync(db, b.resolved_asset.asset_id, b.entries || [], b.unit_type || parsed.unit_type || 'HOURS');
    if (ok) updated++;
  }
  return updated;
}

/**
 * Commit parsed Running Charts idempotently inside a PostgreSQL transaction, superseding any
 * earlier upload for the same (project_id, year_month, sheet_kind) while preserving auditor edits
 * matching by import_key.
 */
async function commitImport({ buffer, filename, projectId, yearMonthOverride = null, sheetKindHint = null, notes = null, userId = null }) {
  const db = coreDb();
  const parsed = await parseRunningChartFile({ buffer, filename, sheetKindHint });
  applyYearMonthOverride(parsed, yearMonthOverride);

  const project = await resolveProjectRowAsync(db, projectId);
  if (!project) {
    const err = new Error('Valid project_id is required to commit running charts');
    err.status = 400;
    throw err;
  }
  if (!parsed.year_month || !/^\d{4}-\d{2}$/.test(parsed.year_month)) {
    const err = new Error('Could not determine billing month (YYYY-MM) from workbook or request');
    err.status = 400;
    throw err;
  }

  const existingSameSha = await db.get(
    `SELECT * FROM core.running_chart_imports
      WHERE project_id = ? AND year_month = ? AND sheet_kind = ? AND file_sha256 = ? AND status = 'COMMITTED'
      ORDER BY id DESC LIMIT 1`,
    [project.id, parsed.year_month, parsed.sheet_kind, parsed.file_sha256]
  );

  if (existingSameSha) {
    const counts = await db.get('SELECT COUNT(*)::int AS c FROM core.running_chart_entries WHERE import_id = ?', [existingSameSha.id]);
    return {
      idempotent_replay: true,
      import_id: Number(existingSameSha.id),
      project_id: Number(project.id),
      year_month: parsed.year_month,
      sheet_kind: parsed.sheet_kind,
      file_sha256: parsed.file_sha256,
      entries_committed: counts ? Number(counts.c) : 0,
    };
  }

  return db.withTransaction(async (tx) => {
    const { unresolvedAssets, mergedRedirects, validation } = await resolveAndValidateParsedAsync(tx, parsed, {
      queueAliases: true,
    });

    const priorActive = (await tx.all(
      `SELECT id, file_sha256 FROM core.running_chart_imports
        WHERE project_id = ? AND year_month = ? AND sheet_kind = ? AND status = 'COMMITTED'`,
      [project.id, parsed.year_month, parsed.sheet_kind]
    )) || [];

    const savedCorrections = new Map();
    if (priorActive.length > 0) {
      const priorIds = priorActive.map((p) => Number(p.id));
      const placeholders = priorIds.map(() => '?').join(',');
      const editedRows = (await tx.all(
        `SELECT import_key, corrected_start_meter, corrected_end_meter, corrected_worked_units,
                corrected_clock_hours, correction_note, corrected_by, corrected_at
           FROM core.running_chart_entries
          WHERE import_id IN (${placeholders})
            AND (corrected_worked_units IS NOT NULL OR corrected_start_meter IS NOT NULL
                 OR corrected_end_meter IS NOT NULL OR corrected_clock_hours IS NOT NULL)`,
        priorIds
      )) || [];
      for (const er of editedRows) savedCorrections.set(er.import_key, er);
      await tx.run(`UPDATE core.running_chart_imports SET status = 'SUPERSEDED' WHERE id IN (${placeholders})`, priorIds);
    }

    const importMeta = await tx.run(
      `INSERT INTO core.running_chart_imports
         (project_id, year_month, sheet_kind, filename, file_sha256, status, summary_totals_json, notes, imported_by)
       VALUES (?, ?, ?, ?, ?, 'COMMITTED', ?, ?, ?)`,
      [
        project.id,
        parsed.year_month,
        parsed.sheet_kind,
        parsed.filename,
        parsed.file_sha256,
        JSON.stringify({
          summary_sheet_totals: parsed.summary_sheet_totals,
          anomaly_counts: validation.anomaly_counts,
          unresolved_assets: unresolvedAssets,
          merged_redirects: mergedRedirects,
        }),
        notes || null,
        userId,
      ],
      { returning: 'id' }
    );
    const importId = Number(importMeta.lastInsertRowid);

    let entryCount = 0;
    const seenKeys = new Set();

    for (const block of parsed.blocks || []) {
      const assetId = block.resolved_asset ? block.resolved_asset.asset_id : null;
      for (const e of block.entries || []) {
        let key = makeImportKey(project.id, assetId, block.raw_vehicle_label, e.entry_date, e.r_chart_no, parsed.sheet_kind, e.ref_no);
        if (seenKeys.has(key)) key = `${key}#${entryCount}`;
        seenKeys.add(key);

        const prevCorr = savedCorrections.get(key) || null;
        await tx.run(
          `INSERT INTO core.running_chart_entries (
             import_id, project_id, asset_id, raw_vehicle_label, sheet_vehicle_type, ownership_tag,
             year_month, entry_date, ref_no, r_chart_no, run_status,
             start_meter, end_meter, worked_units, unit_type,
             start_time_raw, end_time_raw, clock_hours, normalized_clock_hours,
             fuel_issue_meter, fuel_litres, fuel_rate,
             oil_15w40_l, oil_ds40_l, oil_hydraulic_l, oil_gear_l, adblue_l, oil_diff_l, grease_kg,
             remarks, service_meter_hint, flags_json,
             corrected_start_meter, corrected_end_meter, corrected_worked_units, corrected_clock_hours,
             correction_note, corrected_by, corrected_at, import_key
           ) VALUES (
             ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?, ?,
             ?, ?, ?, ?, ?, ?, ?,
             ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?, ?, ?
           )`,
          [
            importId,
            project.id,
            assetId,
            block.raw_vehicle_label,
            block.sheet_vehicle_type || null,
            block.ownership_tag || null,
            e.year_month || parsed.year_month,
            e.entry_date,
            e.ref_no,
            e.r_chart_no,
            e.run_status || 'RUNNING',
            e.start_meter,
            e.end_meter,
            e.worked_units,
            e.unit_type || parsed.unit_type,
            e.start_time_raw,
            e.end_time_raw,
            e.clock_hours,
            e.normalized_clock_hours,
            e.fuel_issue_meter,
            e.fuel_litres || 0,
            e.fuel_rate || null,
            e.oil_15w40_l || 0,
            e.oil_ds40_l || 0,
            e.oil_hydraulic_l || 0,
            e.oil_gear_l || 0,
            e.adblue_l || 0,
            e.oil_diff_l || 0,
            e.grease_kg || 0,
            e.remarks,
            e.service_meter_hint,
            e.flags && e.flags.length ? JSON.stringify(e.flags) : null,
            prevCorr ? prevCorr.corrected_start_meter : null,
            prevCorr ? prevCorr.corrected_end_meter : null,
            prevCorr ? prevCorr.corrected_worked_units : null,
            prevCorr ? prevCorr.corrected_clock_hours : null,
            prevCorr ? prevCorr.correction_note : null,
            prevCorr ? prevCorr.corrected_by : null,
            prevCorr ? prevCorr.corrected_at : null,
            key,
          ]
        );
        entryCount++;
      }
    }

    for (const s of validation.monthly_summaries || []) {
      const assetId = s.resolved_asset ? s.resolved_asset.asset_id : null;
      await tx.run(
        `INSERT INTO core.running_chart_monthly_summaries (
           import_id, project_id, asset_id, raw_vehicle_label, sheet_vehicle_type, ownership_tag,
           year_month, sheet_kind, working_days, sheet_worked_units, sheet_clock_hours,
           sheet_fuel_litres, sheet_consumption, hire_rate_hour, hire_rate_day, hire_amount,
           fuel_rate, fuel_cost, total_amount, driver_name,
           oil_15w40_l, oil_ds40_l, oil_hydraulic_l, oil_gear_l, adblue_l, oil_diff_l, grease_kg,
           computed_worked_units, coherent_worked_units, computed_clock_hours, computed_fuel_litres,
           variance_notes_json, standard_rate_status
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          importId,
          project.id,
          assetId,
          s.raw_vehicle_label,
          s.sheet_vehicle_type || null,
          parsed.sheet_kind === 'HIRE_VEHICLE' ? 'HIRE' : 'COMPANY',
          parsed.year_month,
          parsed.sheet_kind,
          s.working_days,
          s.sheet_worked_units,
          s.sheet_clock_hours,
          s.sheet_fuel_litres,
          s.sheet_consumption,
          s.hire_rate_hour || null,
          s.hire_rate_day || null,
          s.hire_amount || null,
          s.fuel_rate || null,
          s.fuel_cost || null,
          s.total_amount || null,
          s.driver_name || null,
          s.oil_15w40_l || 0,
          s.oil_ds40_l || 0,
          s.oil_hydraulic_l || 0,
          s.oil_gear_l || 0,
          s.adblue_l || 0,
          s.oil_diff_l || 0,
          s.grease_kg || 0,
          s.computed_worked_units,
          s.coherent_worked_units,
          s.computed_clock_hours,
          s.computed_fuel_litres,
          s.variance_notes && s.variance_notes.length ? JSON.stringify(s.variance_notes) : null,
          s.standard_rate_status || 'NO_STANDARD',
        ]
      );
    }

    const updatedAssetMeters = await updateSafeAssetMetersAsync(tx, parsed);
    const crossSync = await enrichCrossSystemRecordsAsync(tx, {
      importId,
      actorId: userId,
      syncCleanTails: false,
    });

    await recordAuditAsync(tx, {
      userId,
      entity: 'running_chart_import',
      entityId: importId,
      action: priorActive.length ? 'SUPERSEDE_AND_COMMIT' : 'COMMIT',
      before: priorActive.length ? { superseded_import_ids: priorActive.map((p) => Number(p.id)) } : null,
      after: {
        import_id: importId,
        project_id: Number(project.id),
        year_month: parsed.year_month,
        sheet_kind: parsed.sheet_kind,
        file_sha256: parsed.file_sha256,
        entries_committed: entryCount,
        anomaly_counts: validation.anomaly_counts,
        updated_asset_meters: updatedAssetMeters,
        cross_sync: crossSync,
      },
      reason: notes || filename,
    });

    return {
      idempotent_replay: false,
      import_id: importId,
      project_id: Number(project.id),
      project_code: project.code,
      year_month: parsed.year_month,
      sheet_kind: parsed.sheet_kind,
      file_sha256: parsed.file_sha256,
      entries_committed: entryCount,
      summaries_committed: (validation.monthly_summaries || []).length,
      anomaly_counts: validation.anomaly_counts,
      unresolved_assets: unresolvedAssets,
      merged_redirects: mergedRedirects,
      updated_asset_meters: updatedAssetMeters,
      cross_sync: crossSync,
    };
  });
}

module.exports = {
  previewWorkbook,
  commitImport,
  reconcileMonthAsync,
};
