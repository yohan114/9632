'use strict';

const ExcelJS = require('exceljs');
const dbModule = require('../db');
const emitter = require('./emitter');
const { parseRunningChartFile, round2, canonLabel } = require('./running_charts_parser');
const { resolveRunningChartLabel } = require('./running_charts_resolver');
const {
  validateParsedWorkbook,
  buildRateLookup,
  evaluateStandardConsumption,
} = require('./running_charts_validator');
const assetMeters = require('./asset_meters');
const { enrichCrossSystemRecords } = require('./running_charts_sync');

function getCoreHandle() {
  if (dbModule.multidb && typeof dbModule.multidb.isMultiDb === 'function' && dbModule.multidb.isMultiDb()) {
    const core = dbModule.multidb.getCoreDb();
    if (core) return core;
  }
  return dbModule.rawDb;
}

function safeJsonParse(raw, fallback) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function recordAudit(coreDb, { userId = null, entity, entityId = null, action, before = null, after = null, reason = null }) {
  try {
    const hasAudit = coreDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'audit_log'").get();
    if (hasAudit) {
      coreDb
        .prepare(
          `INSERT INTO audit_log (user_id, entity, entity_id, action, before_json, after_json, reason)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          userId,
          entity,
          entityId,
          action,
          before == null ? null : JSON.stringify(before),
          after == null ? null : JSON.stringify(after),
          reason || null
        );
    }
  } catch {
    // Non-fatal in minimal test fixtures
  }
  try {
    emitter.notify(entity, action, { id: entityId, actor_id: userId, reason: reason || null });
  } catch {
    // Advisory broadcast
  }
}

function resolveProjectRow(coreDb, projectIdOrCode) {
  if (!projectIdOrCode) return null;
  if (/^\d+$/.test(String(projectIdOrCode).trim())) {
    return coreDb.prepare('SELECT id, code, name, active FROM projects WHERE id = ?').get(Number(projectIdOrCode));
  }
  return coreDb
    .prepare('SELECT id, code, name, active FROM projects WHERE UPPER(code) = UPPER(?) LIMIT 1')
    .get(String(projectIdOrCode).trim());
}

function listProjects() {
  const coreDb = getCoreHandle();
  return coreDb.prepare('SELECT id, code, name, active FROM projects WHERE COALESCE(active, 1) = 1 ORDER BY code, name').all();
}

function listStandardRates() {
  const coreDb = getCoreHandle();
  const hasTbl = coreDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'standard_fuel_rates'").get();
  if (!hasTbl) return [];
  return coreDb
    .prepare('SELECT * FROM standard_fuel_rates WHERE COALESCE(active, 1) = 1 ORDER BY fleet_kind DESC, id ASC')
    .all();
}

function resolveAndValidateParsed(coreDb, parsed, { queueAliases = false } = {}) {
  const unresolvedAssets = [];
  const mergedRedirects = [];
  const resolvedByCanon = new Map();

  const resolveOnce = (label, isTemplate) => {
    const key = canonLabel(label);
    if (resolvedByCanon.has(key)) return resolvedByCanon.get(key);
    const res = resolveRunningChartLabel(coreDb, label, { queueAliases, allowTemplateLookup: !isTemplate });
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
    const res = resolveOnce(b.raw_vehicle_label, b.is_stray_template);
    b.resolved_asset = res;
  }
  for (const s of parsed.monthly_summaries || []) {
    const res = resolveOnce(s.raw_vehicle_label, s.is_stray_template);
    s.resolved_asset = res;
  }

  const dbRates = listStandardRates();
  const validation = validateParsedWorkbook(parsed, dbRates);

  return {
    resolvedByCanon,
    unresolvedAssets,
    mergedRedirects,
    validation,
    dbRates,
  };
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

/**
 * Dry-run parse, resolve aliases (read-only), validate anomalies, check consumption standards,
 * and preview cross-system fuel/lube reconciliation.
 */
async function previewWorkbook({ buffer, filename, projectId, yearMonthOverride = null, sheetKindHint = null }) {
  const coreDb = getCoreHandle();
  const parsed = await parseRunningChartFile({ buffer, filename, sheetKindHint });
  applyYearMonthOverride(parsed, yearMonthOverride);

  const project = projectId ? resolveProjectRow(coreDb, projectId) : resolveProjectRow(coreDb, 'CEP-03F');
  if (projectId && !project) {
    const err = new Error('Project not found');
    err.status = 404;
    throw err;
  }

  const { unresolvedAssets, mergedRedirects, validation, dbRates } = resolveAndValidateParsed(coreDb, parsed, {
    queueAliases: false,
  });

  let existingImport = null;
  if (project && parsed.year_month) {
    existingImport = coreDb
      .prepare(
        `SELECT id, filename, file_sha256, imported_at, status
         FROM running_chart_imports
         WHERE project_id = ? AND year_month = ? AND sheet_kind = ? AND status = 'COMMITTED'
         ORDER BY id DESC LIMIT 1`
      )
      .get(project.id, parsed.year_month, parsed.sheet_kind) || null;
  }

  const reconciliation = project && parsed.year_month
    ? reconcileMonth({ projectId: project.id, yearMonth: parsed.year_month, previewParsed: { parsed, validation } })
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
    worked = round2(effEnd - effStart);
  }

  const unitType = entry.unit_type || 'HOURS';
  const maxDaily = unitType === 'KM' ? 1500 : 24;
  if (worked != null && (worked < 0 || worked > maxDaily)) return true;

  if (hasFix) return false;

  const flags = Array.isArray(entry.flags) ? entry.flags : safeJsonParse(entry.flags_json, []);
  return flags.some((f) => {
    if (f.severity !== 'error') return false;
    if (f.code === 'NEGATIVE_WORKED' || f.code === 'IMPOSSIBLE_DAILY_KM') return true;
    if (f.code === 'IMPOSSIBLE_DAILY_HOURS') {
      return entry.worked_units != null && Number(entry.worked_units) > 24;
    }
    if (f.code === 'METER_OVERLAP') return true;
    return false;
  });
}

function syncAssetBlockMeters(coreDb, assetId, rows, unitType = 'HOURS') {
  if (!assetId || !Array.isArray(rows) || !rows.length) return false;
  if (rows.some((r) => hasEntryMeterError({ ...r, unit_type: r.unit_type || unitType }))) {
    return false;
  }

  const cleanRows = rows
    .map((r) => {
      const endVal = r.corrected_end_meter != null ? Number(r.corrected_end_meter) : r.end_meter;
      return endVal != null && Number.isFinite(Number(endVal)) && Number(endVal) > 0
        ? { entry_date: r.entry_date, end_meter: Number(endVal) }
        : null;
    })
    .filter(Boolean);

  if (!cleanRows.length) return false;
  const latestClean = cleanRows.reduce((best, cur) => (
    cur.entry_date > best.entry_date || (cur.entry_date === best.entry_date && cur.end_meter > best.end_meter)
      ? cur
      : best
  ), cleanRows[0]);

  const existing = coreDb.prepare('SELECT running_hours, running_km, current_hours FROM assets WHERE id = ?').get(Number(assetId));
  if (!existing) return false;
  const existingFloor = unitType === 'KM'
    ? Math.max(
        Number(existing.running_km) || 0,
        Number(existing.current_hours) || 0,
        existing.running_km == null ? (Number(existing.running_hours) || 0) : 0
      )
    : Math.max(Number(existing.running_hours) || 0, Number(existing.current_hours) || 0);
  if (latestClean.end_meter <= existingFloor) {
    return false;
  }

  return assetMeters.syncAssetMeterSnapshot(coreDb, {
    assetId,
    value: latestClean.end_meter,
    unit: unitType === 'KM' ? 'KM' : 'HOURS',
    dateStr: latestClean.entry_date,
  });
}

function updateSafeAssetMeters(coreDb, parsed) {
  let updated = 0;
  for (const b of parsed.blocks || []) {
    if (b.is_stray_template || !b.resolved_asset || !b.resolved_asset.asset_id) continue;
    const ok = syncAssetBlockMeters(coreDb, b.resolved_asset.asset_id, b.entries || [], b.unit_type || parsed.unit_type || 'HOURS');
    if (ok) updated++;
  }
  return updated;
}

/**
 * Commit parsed Running Charts idempotently into the database inside one transaction, superseding any
 * earlier upload for the same (project_id, year_month, sheet_kind) while preserving auditor edits
 * matching by import_key.
 */
async function commitImport({ buffer, filename, projectId, yearMonthOverride = null, sheetKindHint = null, notes = null, userId = null }) {
  const coreDb = getCoreHandle();
  const parsed = await parseRunningChartFile({ buffer, filename, sheetKindHint });
  applyYearMonthOverride(parsed, yearMonthOverride);

  const project = resolveProjectRow(coreDb, projectId);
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

  const existingSameSha = coreDb
    .prepare(
      `SELECT * FROM running_chart_imports
       WHERE project_id = ? AND year_month = ? AND sheet_kind = ? AND file_sha256 = ? AND status = 'COMMITTED'
       ORDER BY id DESC LIMIT 1`
    )
    .get(project.id, parsed.year_month, parsed.sheet_kind, parsed.file_sha256);

  if (existingSameSha) {
    const counts = coreDb
      .prepare('SELECT COUNT(*) c FROM running_chart_entries WHERE import_id = ?')
      .get(existingSameSha.id);
    return {
      idempotent_replay: true,
      import_id: existingSameSha.id,
      project_id: project.id,
      year_month: parsed.year_month,
      sheet_kind: parsed.sheet_kind,
      file_sha256: parsed.file_sha256,
      entries_committed: counts ? counts.c : 0,
    };
  }

  const runCommitTx = coreDb.transaction(() => {
    const { unresolvedAssets, mergedRedirects, validation } = resolveAndValidateParsed(coreDb, parsed, {
      queueAliases: true,
    });

    const priorActive = coreDb
      .prepare(
        `SELECT id, file_sha256 FROM running_chart_imports
         WHERE project_id = ? AND year_month = ? AND sheet_kind = ? AND status = 'COMMITTED'`
      )
      .all(project.id, parsed.year_month, parsed.sheet_kind);

    const savedCorrections = new Map();
    if (priorActive.length > 0) {
      const priorIds = priorActive.map((p) => p.id);
      const placeholders = priorIds.map(() => '?').join(',');
      const editedRows = coreDb
        .prepare(
          `SELECT import_key, corrected_start_meter, corrected_end_meter, corrected_worked_units,
                  corrected_clock_hours, correction_note, corrected_by, corrected_at
           FROM running_chart_entries
           WHERE import_id IN (${placeholders})
             AND (corrected_worked_units IS NOT NULL OR corrected_start_meter IS NOT NULL
                  OR corrected_end_meter IS NOT NULL OR corrected_clock_hours IS NOT NULL)`
        )
        .all(...priorIds);
      for (const er of editedRows) {
        savedCorrections.set(er.import_key, er);
      }
      coreDb
        .prepare(
          `UPDATE running_chart_imports SET status = 'SUPERSEDED'
           WHERE id IN (${placeholders})`
        )
        .run(...priorIds);
    }

    const importMeta = coreDb
      .prepare(
        `INSERT INTO running_chart_imports
           (project_id, year_month, sheet_kind, filename, file_sha256, status, summary_totals_json, notes, imported_by)
         VALUES (?, ?, ?, ?, ?, 'COMMITTED', ?, ?, ?)`
      )
      .run(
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
        userId
      );
    const importId = Number(importMeta.lastInsertRowid);

    const insertEntry = coreDb.prepare(`
      INSERT INTO running_chart_entries (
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
      )
    `);

    let entryCount = 0;
    const seenKeys = new Set();

    for (const block of parsed.blocks || []) {
      const assetId = block.resolved_asset ? block.resolved_asset.asset_id : null;
      for (const e of block.entries || []) {
        let key = makeImportKey(project.id, assetId, block.raw_vehicle_label, e.entry_date, e.r_chart_no, parsed.sheet_kind, e.ref_no);
        if (seenKeys.has(key)) {
          key = `${key}#${entryCount}`;
        }
        seenKeys.add(key);

        const prevCorr = savedCorrections.get(key) || null;
        insertEntry.run(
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
          key
        );
        entryCount++;
      }
    }

    const insertSummary = coreDb.prepare(`
      INSERT INTO running_chart_monthly_summaries (
        import_id, project_id, asset_id, raw_vehicle_label, sheet_vehicle_type, ownership_tag,
        year_month, sheet_kind, working_days, sheet_worked_units, sheet_clock_hours,
        sheet_fuel_litres, sheet_consumption, hire_rate_hour, hire_rate_day, hire_amount,
        fuel_rate, fuel_cost, total_amount, driver_name,
        oil_15w40_l, oil_ds40_l, oil_hydraulic_l, oil_gear_l, adblue_l, oil_diff_l, grease_kg,
        computed_worked_units, coherent_worked_units, computed_clock_hours, computed_fuel_litres,
        variance_notes_json, standard_rate_status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const s of validation.monthly_summaries || []) {
      const assetId = s.resolved_asset ? s.resolved_asset.asset_id : null;
      insertSummary.run(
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
        s.standard_rate_status || 'NO_STANDARD'
      );
    }

    const updatedAssetMeters = updateSafeAssetMeters(coreDb, parsed);
    const crossSync = enrichCrossSystemRecords(coreDb, {
      importId,
      actorId: userId,
      syncCleanTails: false,
    });

    recordAudit(coreDb, {
      userId,
      entity: 'running_chart_import',
      entityId: importId,
      action: priorActive.length ? 'SUPERSEDE_AND_COMMIT' : 'COMMIT',
      before: priorActive.length ? { superseded_import_ids: priorActive.map((p) => p.id) } : null,
      after: {
        import_id: importId,
        project_id: project.id,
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
      project_id: project.id,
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

  return runCommitTx();
}

function listImports({ projectId = null, yearMonth = null } = {}) {
  const coreDb = getCoreHandle();
  const where = ["i.status = 'COMMITTED'"];
  const params = [];
  if (projectId) {
    where.push('i.project_id = ?');
    params.push(Number(projectId));
  }
  if (yearMonth) {
    where.push('i.year_month = ?');
    params.push(yearMonth);
  }
  return coreDb
    .prepare(
      `SELECT i.*, p.code AS project_code, p.name AS project_name,
              u.username AS imported_by_username, u.full_name AS imported_by_name,
              (SELECT COUNT(*) FROM running_chart_entries e WHERE e.import_id = i.id) AS entry_count
       FROM running_chart_imports i
       JOIN projects p ON p.id = i.project_id
       LEFT JOIN users u ON u.id = i.imported_by
       WHERE ${where.join(' AND ')}
       ORDER BY i.year_month DESC, i.id DESC`
    )
    .all(...params)
    .map((r) => ({
      ...r,
      summary_totals: safeJsonParse(r.summary_totals_json, {}),
    }));
}

function computeMeterBoundsMap(coreDb, importIds = []) {
  const bounds = new Map();
  if (!importIds.length) return bounds;
  const placeholders = importIds.map(() => '?').join(',');
  const rows = coreDb
    .prepare(
      `SELECT import_id, raw_vehicle_label,
              COALESCE(corrected_start_meter, start_meter) AS eff_start,
              COALESCE(corrected_end_meter, end_meter) AS eff_end
       FROM running_chart_entries
       WHERE import_id IN (${placeholders})
       ORDER BY entry_date ASC, ref_no ASC, id ASC`
    )
    .all(...importIds);
  for (const r of rows) {
    const key = `${r.import_id}|${r.raw_vehicle_label}`;
    const cur = bounds.get(key) || { opening_start_meter: null, closing_end_meter: null };
    if (cur.opening_start_meter === null && r.eff_start !== null && r.eff_start !== undefined) {
      cur.opening_start_meter = r.eff_start;
    }
    if (r.eff_end !== null && r.eff_end !== undefined) {
      cur.closing_end_meter = r.eff_end;
    }
    bounds.set(key, cur);
  }
  return bounds;
}

function listEntries({ projectId = null, yearMonth = null, assetId = null, vehicle = null, rChartNo = null, anomalyOnly = false, sheetKind = null, sort = null, limit = 500 } = {}) {
  const coreDb = getCoreHandle();
  const where = ["i.status = 'COMMITTED'"];
  const params = [];

  if (projectId) {
    where.push('e.project_id = ?');
    params.push(Number(projectId));
  }
  if (yearMonth) {
    where.push('e.year_month = ?');
    params.push(yearMonth);
  }
  if (assetId) {
    where.push('e.asset_id = ?');
    params.push(Number(assetId));
  }
  if (vehicle) {
    where.push('(UPPER(e.raw_vehicle_label) = UPPER(?) OR UPPER(COALESCE(a.code, \'\')) = UPPER(?))');
    params.push(String(vehicle).trim(), String(vehicle).trim());
  }
  if (rChartNo) {
    where.push('e.r_chart_no LIKE ?');
    params.push(`%${String(rChartNo).trim()}%`);
  }
  if (sheetKind) {
    where.push('i.sheet_kind = ?');
    params.push(sheetKind);
  }
  if (anomalyOnly) {
    where.push('e.flags_json IS NOT NULL');
  }

  const orderSql = sort === 'vehicle_date'
    ? "COALESCE(a.code, e.raw_vehicle_label) ASC, e.entry_date ASC, e.ref_no ASC, e.id ASC"
    : 'e.entry_date DESC, e.raw_vehicle_label ASC, e.ref_no ASC';

  const maxRows = Math.max(1, Math.min(5000, Number(limit) || 500));
  const rows = coreDb
    .prepare(
      `SELECT e.*,
              COALESCE(e.corrected_start_meter, e.start_meter) AS effective_start_meter,
              COALESCE(e.corrected_end_meter, e.end_meter) AS effective_end_meter,
              COALESCE(e.corrected_worked_units, e.worked_units) AS effective_worked_units,
              COALESCE(e.corrected_clock_hours, e.clock_hours) AS effective_clock_hours,
              i.sheet_kind, i.filename,
              a.code AS asset_code,
              TRIM(COALESCE(a.brand, '') || ' ' || COALESCE(a.model_no, '')) AS asset_name,
              a.type AS asset_type,
              a.registration AS asset_registration,
              p.code AS project_code, p.name AS project_name
       FROM running_chart_entries e
       JOIN running_chart_imports i ON i.id = e.import_id
       LEFT JOIN assets a ON a.id = e.asset_id
       LEFT JOIN projects p ON p.id = e.project_id
       WHERE ${where.join(' AND ')}
       ORDER BY ${orderSql}
       LIMIT ?`
    )
    .all(...params, maxRows)
    .map((r) => ({
      ...r,
      flags: safeJsonParse(r.flags_json, []),
      is_corrected: Boolean(
        r.corrected_worked_units !== null ||
          r.corrected_start_meter !== null ||
          r.corrected_end_meter !== null ||
          r.corrected_clock_hours !== null
      ),
    }));

  const summaryWhere = ["i.status = 'COMMITTED'"];
  const sParams = [];
  if (projectId) {
    summaryWhere.push('s.project_id = ?');
    sParams.push(Number(projectId));
  }
  if (yearMonth) {
    summaryWhere.push('s.year_month = ?');
    sParams.push(yearMonth);
  }
  if (assetId) {
    summaryWhere.push('s.asset_id = ?');
    sParams.push(Number(assetId));
  }
  if (sheetKind) {
    summaryWhere.push('s.sheet_kind = ?');
    sParams.push(sheetKind);
  }

  const rawSummaries = coreDb
    .prepare(
      `SELECT s.*, a.code AS asset_code, a.registration AS asset_registration, p.code AS project_code
       FROM running_chart_monthly_summaries s
       JOIN running_chart_imports i ON i.id = s.import_id
       LEFT JOIN assets a ON a.id = s.asset_id
       LEFT JOIN projects p ON p.id = s.project_id
       WHERE ${summaryWhere.join(' AND ')}
       ORDER BY s.sheet_kind ASC, s.raw_vehicle_label ASC`
    )
    .all(...sParams);
  const meterBounds = computeMeterBoundsMap(coreDb, [...new Set(rawSummaries.map((s) => s.import_id))]);
  const summaries = rawSummaries.map((s) => {
    const mb = meterBounds.get(`${s.import_id}|${s.raw_vehicle_label}`) || { opening_start_meter: null, closing_end_meter: null };
    return {
      ...s,
      unit_type: s.sheet_kind === 'HIRE_VEHICLE' ? 'KM' : 'HOURS',
      opening_start_meter: mb.opening_start_meter,
      closing_end_meter: mb.closing_end_meter,
      variance_notes: safeJsonParse(s.variance_notes_json, []),
    };
  });

  const serviceHints = rows.filter((r) => r.service_meter_hint !== null).map((r) => ({
    entry_id: r.id,
    asset_id: r.asset_id,
    asset_code: r.asset_code || r.raw_vehicle_label,
    entry_date: r.entry_date,
    r_chart_no: r.r_chart_no,
    service_meter_hint: r.service_meter_hint,
    remarks: r.remarks,
  }));

  return {
    imports: listImports({ projectId, yearMonth }),
    entries: rows,
    summaries,
    service_hints: serviceHints,
  };
}

/**
 * Evaluate consumption compliance against standard_fuel_rates using both raw imported values,
 * auditor-corrected values, and anomaly-adjusted coherent worked totals.
 */
function getConsumptionAudit({ projectId = null, yearMonth = null, sheetKind = null } = {}) {
  const coreDb = getCoreHandle();
  const rates = listStandardRates();
  const rateLookup = buildRateLookup(rates);

  const where = ["i.status = 'COMMITTED'"];
  const params = [];
  if (projectId) {
    where.push('s.project_id = ?');
    params.push(Number(projectId));
  }
  if (yearMonth) {
    where.push('s.year_month = ?');
    params.push(yearMonth);
  }
  if (sheetKind) {
    where.push('s.sheet_kind = ?');
    params.push(sheetKind);
  }

  const summaries = coreDb
    .prepare(
      `SELECT s.*, a.code AS asset_code, a.registration AS asset_registration, p.code AS project_code
       FROM running_chart_monthly_summaries s
       JOIN running_chart_imports i ON i.id = s.import_id
       LEFT JOIN assets a ON a.id = s.asset_id
       LEFT JOIN projects p ON p.id = s.project_id
       WHERE ${where.join(' AND ')}
       ORDER BY s.sheet_kind ASC, s.raw_vehicle_label ASC`
    )
    .all(...params);

  const meterBounds = computeMeterBoundsMap(coreDb, [...new Set(summaries.map((s) => s.import_id))]);

  const entryAggStmt = coreDb.prepare(`
    SELECT
      SUM(COALESCE(worked_units, 0)) AS raw_worked_sum,
      SUM(COALESCE(corrected_worked_units, worked_units, 0)) AS effective_worked_sum,
      SUM(fuel_litres) AS fuel_sum,
      SUM(CASE WHEN run_status = 'RUNNING' THEN 1 ELSE 0 END) AS running_days,
      SUM(CASE WHEN corrected_worked_units IS NOT NULL OR corrected_start_meter IS NOT NULL OR corrected_end_meter IS NOT NULL THEN 1 ELSE 0 END) AS corrected_rows
    FROM running_chart_entries
    WHERE import_id = ? AND raw_vehicle_label = ?
  `);

  const items = summaries.map((s) => {
    const agg = entryAggStmt.get(s.import_id, s.raw_vehicle_label) || {};
    const mb = meterBounds.get(`${s.import_id}|${s.raw_vehicle_label}`) || { opening_start_meter: null, closing_end_meter: null };
    const fleetKind = s.sheet_kind === 'HIRE_VEHICLE' ? 'VEHICLE' : 'MACHINE';
    const unitType = fleetKind === 'VEHICLE' ? 'KM' : 'HOURS';
    const rawWorked = round2(agg.raw_worked_sum != null ? agg.raw_worked_sum : s.computed_worked_units) || 0;
    const effectiveWorked = round2(agg.effective_worked_sum != null ? agg.effective_worked_sum : rawWorked) || 0;
    const hasManualFixes = Number(agg.corrected_rows || 0) > 0;
    const coherentWorked = hasManualFixes
      ? effectiveWorked
      : (s.coherent_worked_units != null ? s.coherent_worked_units : effectiveWorked);
    const totalFuel = round2(agg.fuel_sum != null ? agg.fuel_sum : s.computed_fuel_litres) || 0;

    const evaluation = evaluateStandardConsumption({
      fleetKind,
      sheetVehicleType: s.sheet_vehicle_type,
      totalFuelLitres: totalFuel,
      workedUnits: rawWorked,
      coherentWorkedUnits: coherentWorked,
      workingDays: s.working_days || agg.running_days || 0,
      rateLookup,
    });

    return {
      summary_id: s.id,
      project_id: s.project_id,
      project_code: s.project_code,
      year_month: s.year_month,
      sheet_kind: s.sheet_kind,
      unit_type: unitType,
      asset_id: s.asset_id,
      asset_code: s.asset_code || s.raw_vehicle_label,
      raw_vehicle_label: s.raw_vehicle_label,
      sheet_vehicle_type: s.sheet_vehicle_type,
      driver_name: s.driver_name,
      working_days: s.working_days,
      opening_start_meter: mb.opening_start_meter,
      closing_end_meter: mb.closing_end_meter,
      raw_worked_units: rawWorked,
      coherent_worked_units: coherentWorked,
      has_manual_corrections: hasManualFixes,
      fuel_litres: totalFuel,
      ...evaluation,
      variance_notes: safeJsonParse(s.variance_notes_json, []),
    };
  });

  const counts = items.reduce((acc, item) => {
    acc[item.status] = (acc[item.status] || 0) + 1;
    return acc;
  }, {});

  return { rates, items, counts };
}

/**
 * Apply an audited correction to one daily running chart entry without mutating raw imported values.
 */
function correctEntry({ entryId, startMeter, endMeter, workedUnits, clockHours, reason, userId, checkProjectAccess }) {
  const coreDb = getCoreHandle();
  const note = String(reason || '').trim();
  if (!note) {
    const err = new Error('Correction reason is required for audit compliance');
    err.status = 400;
    throw err;
  }

  const entry = coreDb
    .prepare(
      `SELECT e.*, i.sheet_kind
       FROM running_chart_entries e
       JOIN running_chart_imports i ON i.id = e.import_id
       WHERE e.id = ?`
    )
    .get(Number(entryId));

  if (!entry) {
    const err = new Error('Running chart entry not found');
    err.status = 404;
    throw err;
  }

  if (typeof checkProjectAccess === 'function') {
    checkProjectAccess(entry.project_id);
  }

  const cStart = startMeter !== undefined && startMeter !== null && startMeter !== '' ? round2(startMeter) : entry.corrected_start_meter;
  const cEnd = endMeter !== undefined && endMeter !== null && endMeter !== '' ? round2(endMeter) : entry.corrected_end_meter;
  let cWorked = workedUnits !== undefined && workedUnits !== null && workedUnits !== '' ? round2(workedUnits) : entry.corrected_worked_units;
  if ((workedUnits === undefined || workedUnits === null || workedUnits === '') && cStart !== null && cEnd !== null) {
    cWorked = round2(cEnd - cStart);
  }
  const cClock = clockHours !== undefined && clockHours !== null && clockHours !== '' ? round2(clockHours) : entry.corrected_clock_hours;

  const before = {
    corrected_start_meter: entry.corrected_start_meter,
    corrected_end_meter: entry.corrected_end_meter,
    corrected_worked_units: entry.corrected_worked_units,
    corrected_clock_hours: entry.corrected_clock_hours,
    correction_note: entry.correction_note,
  };

  coreDb
    .prepare(
      `UPDATE running_chart_entries
       SET corrected_start_meter = ?,
           corrected_end_meter = ?,
           corrected_worked_units = ?,
           corrected_clock_hours = ?,
           correction_note = ?,
           corrected_by = ?,
           corrected_at = datetime('now'),
           updated_at = datetime('now')
       WHERE id = ?`
    )
    .run(cStart, cEnd, cWorked, cClock, note, userId, entry.id);

  const updated = coreDb.prepare('SELECT * FROM running_chart_entries WHERE id = ?').get(entry.id);

  let assetMeterSynced = false;
  if (updated && updated.asset_id) {
    const blockRows = coreDb
      .prepare('SELECT * FROM running_chart_entries WHERE import_id = ? AND raw_vehicle_label = ?')
      .all(updated.import_id, updated.raw_vehicle_label);
    assetMeterSynced = syncAssetBlockMeters(coreDb, updated.asset_id, blockRows, updated.unit_type);
    enrichCrossSystemRecords(coreDb, {
      importId: updated.import_id,
      actorId: userId,
      syncCleanTails: false,
    });
  }

  recordAudit(coreDb, {
    userId,
    entity: 'running_chart_entry',
    entityId: entry.id,
    action: 'CORRECT_ENTRY',
    before,
    after: {
      raw_worked_units: entry.worked_units,
      corrected_start_meter: updated.corrected_start_meter,
      corrected_end_meter: updated.corrected_end_meter,
      corrected_worked_units: updated.corrected_worked_units,
      corrected_clock_hours: updated.corrected_clock_hours,
      correction_note: note,
      asset_meter_synced: assetMeterSynced,
    },
    reason: note,
  });

  return {
    ...updated,
    asset_meter_synced: assetMeterSynced,
    flags: safeJsonParse(updated.flags_json, []),
  };
}

function verifyImport({ importId, notes = null, userId, checkProjectAccess }) {
  const coreDb = getCoreHandle();
  const imp = coreDb.prepare('SELECT * FROM running_chart_imports WHERE id = ?').get(Number(importId));
  if (!imp) {
    const err = new Error('Running chart import batch not found');
    err.status = 404;
    throw err;
  }
  if (typeof checkProjectAccess === 'function') {
    checkProjectAccess(imp.project_id);
  }
  const existingTotals = safeJsonParse(imp.summary_totals_json, {});
  const nextTotals = {
    ...existingTotals,
    verified_by: userId,
    verified_at: new Date().toISOString(),
    verification_note: notes || null,
  };
  coreDb
    .prepare('UPDATE running_chart_imports SET summary_totals_json = ? WHERE id = ?')
    .run(JSON.stringify(nextTotals), imp.id);

  recordAudit(coreDb, {
    userId,
    entity: 'running_chart_import',
    entityId: imp.id,
    action: 'VERIFY_IMPORT',
    before: { verified_at: existingTotals.verified_at || null },
    after: { verified_by: userId, verified_at: nextTotals.verified_at },
    reason: notes || 'Verified monthly running chart batch',
  });

  return { import_id: imp.id, ...nextTotals };
}

/**
 * Cross-check Running Chart fuel & lubricants against fuel_issues, store_ledger, and service_jobs
 * without double-counting into fuel stock or tank balances.
 */
function reconcileMonth({ projectId, yearMonth, previewParsed = null } = {}) {
  const coreDb = getCoreHandle();
  const project = resolveProjectRow(coreDb, projectId);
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
    const entries = coreDb
      .prepare(
        `SELECT e.*, a.code AS asset_code
         FROM running_chart_entries e
         JOIN running_chart_imports i ON i.id = e.import_id
         LEFT JOIN assets a ON a.id = e.asset_id
         WHERE i.status = 'COMMITTED' AND e.project_id = ? AND e.year_month = ?`
      )
      .all(project.id, yearMonth);

    for (const e of entries) {
      const key = e.asset_id ? `A:${e.asset_id}` : `R:${canonLabel(e.raw_vehicle_label)}`;
      const cur = rcFuelByKey.get(key) || {
        key,
        asset_id: e.asset_id,
        asset_code: e.asset_code || e.raw_vehicle_label,
        running_chart_fuel_l: 0,
        fuel_system_l: 0,
      };
      cur.running_chart_fuel_l = round2(cur.running_chart_fuel_l + (e.fuel_litres || 0)) || 0;
      rcFuelByKey.set(key, cur);

      rcLubes.oil_15w40_l = round2(rcLubes.oil_15w40_l + (e.oil_15w40_l || 0)) || 0;
      rcLubes.oil_ds40_l = round2(rcLubes.oil_ds40_l + (e.oil_ds40_l || 0)) || 0;
      rcLubes.oil_hydraulic_l = round2(rcLubes.oil_hydraulic_l + (e.oil_hydraulic_l || 0)) || 0;
      rcLubes.oil_gear_l = round2(rcLubes.oil_gear_l + (e.oil_gear_l || 0)) || 0;
      rcLubes.adblue_l = round2(rcLubes.adblue_l + (e.adblue_l || 0)) || 0;
      rcLubes.oil_diff_l = round2(rcLubes.oil_diff_l + (e.oil_diff_l || 0)) || 0;
      rcLubes.grease_kg = round2(rcLubes.grease_kg + (e.grease_kg || 0)) || 0;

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

  let fuelIssuesInfo = { available: false, latest_date: null, total_l: 0 };
  try {
    const hasFuelIssues = coreDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fuel_issues'").get();
    if (hasFuelIssues) {
      const cols = new Set(coreDb.prepare('PRAGMA table_info(fuel_issues)').all().map((c) => c.name));
      const dateCol = cols.has('issue_date') ? 'issue_date' : (cols.has('date') ? 'date' : null);
      const qtyCol = cols.has('quantity') ? 'quantity' : (cols.has('litres') ? 'litres' : null);
      const voidCond = cols.has('is_voided') ? 'AND COALESCE(f.is_voided, 0) = 0' : '';
      const latestRow = dateCol
        ? coreDb.prepare(`SELECT MAX(${dateCol}) AS d FROM fuel_issues f WHERE 1=1 ${voidCond}`).get()
        : null;
      fuelIssuesInfo.available = true;
      fuelIssuesInfo.latest_date = latestRow ? latestRow.d : null;
      if (dateCol && qtyCol && cols.has('asset_id')) {
        let siteFilter = '';
        let qParams = [`${yearMonth}%`];
        if (cols.has('target_project_id') && cols.has('project_id')) {
          siteFilter = 'AND COALESCE(f.target_project_id, f.project_id) = ?';
          qParams = [`${yearMonth}%`, project.id];
        } else if (cols.has('target_project_id')) {
          siteFilter = 'AND f.target_project_id = ?';
          qParams = [`${yearMonth}%`, project.id];
        } else if (cols.has('project_id')) {
          siteFilter = 'AND f.project_id = ?';
          qParams = [`${yearMonth}%`, project.id];
        }
        const rows = coreDb
          .prepare(
            `SELECT f.asset_id, a.code AS asset_code, SUM(f.${qtyCol}) AS total_qty
             FROM fuel_issues f
             LEFT JOIN assets a ON a.id = f.asset_id
             WHERE f.${dateCol} LIKE ? ${voidCond} ${siteFilter}
             GROUP BY f.asset_id`
          )
          .all(...qParams);
        for (const r of rows) {
          const key = r.asset_id ? `A:${r.asset_id}` : `R:${canonLabel(r.asset_code || 'UNKNOWN')}`;
          const cur = rcFuelByKey.get(key) || {
            key,
            asset_id: r.asset_id,
            asset_code: r.asset_code || 'UNMAPPED',
            running_chart_fuel_l: 0,
            fuel_system_l: 0,
          };
          cur.fuel_system_l = round2((cur.fuel_system_l || 0) + (r.total_qty || 0)) || 0;
          rcFuelByKey.set(key, cur);
          fuelIssuesInfo.total_l = round2(fuelIssuesInfo.total_l + (r.total_qty || 0)) || 0;
        }
      }
    }
  } catch {
    // Non-fatal
  }

  const fuelComparison = Array.from(rcFuelByKey.values())
    .map((item) => ({
      ...item,
      variance_l: round2((item.running_chart_fuel_l || 0) - (item.fuel_system_l || 0)) || 0,
    }))
    .sort((a, b) => Math.abs(b.variance_l) - Math.abs(a.variance_l));

  const storeOilSummary = { available: false, workshop_ids: [], issue_totals_by_product: [] };
  try {
    const wsIds = [];
    const hasStoreLoc = coreDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'store_locations'").get();
    if (hasStoreLoc) {
      const locs = coreDb
        .prepare('SELECT DISTINCT workshop_id FROM store_locations WHERE project_id = ? AND workshop_id IS NOT NULL')
        .all(project.id);
      for (const l of locs) wsIds.push(l.workshop_id);
    }
    if (wsIds.length === 0 && /CEP-03F|GALA/i.test(`${project.code} ${project.name}`)) {
      wsIds.push(2);
    }

    const inspectWs = (targetDb, wsId) => {
      if (!targetDb) return;
      const hasStockLedger = targetDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'stock_ledger'").get();
      if (hasStockLedger) {
        const slCols = new Set(targetDb.prepare('PRAGMA table_info(stock_ledger)').all().map((c) => c.name));
        const hasProducts = Boolean(targetDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'products'").get()) ||
          Boolean(coreDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'products'").get());
        const prodDb = targetDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'products'").get() ? targetDb : coreDb;
        storeOilSummary.available = true;
        storeOilSummary.workshop_ids.push(wsId);

        const qtyCol = slCols.has('qty') ? 'qty' : (slCols.has('qty_delta') ? 'qty_delta' : null);
        const kindCol = slCols.has('kind') ? 'kind' : (slCols.has('txn_type') ? 'txn_type' : null);
        const noteCol = slCols.has('note') ? 'note' : (slCols.has('notes') ? 'notes' : null);
        const voidCond = slCols.has('voided') ? 'AND COALESCE(sl.voided, 0) = 0' : '';
        if (qtyCol && kindCol) {
          const rows = targetDb
            .prepare(
              `SELECT sl.product_id, ${noteCol ? `sl.${noteCol}` : 'NULL'} AS note_txt, ABS(sl.${qtyCol}) AS qty
               FROM stock_ledger sl
               WHERE LOWER(sl.${kindCol}) IN ('issue', 'out')
                 ${voidCond}
                 AND sl.txn_date LIKE ?`
            )
            .all(`${yearMonth}%`);

          const prodStmt = hasProducts ? prodDb.prepare('SELECT id, name, category FROM products WHERE id = ?') : null;
          const byProduct = new Map();
          for (const r of rows) {
            const pRow = prodStmt && r.product_id ? prodStmt.get(r.product_id) : null;
            const cat = String((pRow && pRow.category) || '').toUpperCase();
            const pname = String((pRow && pRow.name) || r.note_txt || 'LUBRICANT').toUpperCase();
            const isLube = /OIL|LUB|GREASE|15W|HYD|GEAR|ADBLUE|DIFF/.test(`${cat} ${pname}`);
            if (!isLube) continue;
            byProduct.set(pname, round2((byProduct.get(pname) || 0) + (r.qty || 0)) || 0);
          }
          for (const [itemName, qty] of byProduct.entries()) {
            storeOilSummary.issue_totals_by_product.push({ workshop_id: wsId, item_name: itemName, qty });
          }
        }
      }
      if (serviceHints.length > 0) {
        const hasSvc = targetDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'service_jobs'").get();
        if (hasSvc) {
          for (const h of serviceHints) {
            if (!h.asset_id) continue;
            const hit = targetDb
              .prepare(
                `SELECT id, service_date, meter_reading, job_no, service_type
                 FROM service_jobs
                 WHERE asset_id = ? AND service_date LIKE ?
                 ORDER BY ABS(julianday(service_date) - julianday(?)) LIMIT 1`
              )
              .get(h.asset_id, `${yearMonth}%`, h.entry_date);
            if (hit) h.matched_service_job = hit;
          }
        }
      }
    };

    if (dbModule.multidb && typeof dbModule.multidb.isMultiDb === 'function' && dbModule.multidb.isMultiDb()) {
      for (const wsId of wsIds) {
        try {
          const wDb = dbModule.multidb.getWorkshopDb(wsId);
          if (wDb) inspectWs(wDb, wsId);
        } catch {
          // Workshop DB may not be provisioned yet
        }
      }
    } else {
      inspectWs(coreDb, 1);
    }
  } catch {
    // Non-fatal
  }

  return {
    metadata: {
      project: { id: project.id, code: project.code, name: project.name },
      year_month: yearMonth,
    },
    fuel_system: fuelIssuesInfo,
    fuel_comparison: fuelComparison,
    lubricants: {
      running_chart_totals: rcLubes,
      store_issues: storeOilSummary,
    },
    service_hints: serviceHints,
  };
}

/**
 * Generate a multi-sheet ExcelJS export workbook for a project / month.
 */
async function buildExportWorkbook({ projectId = null, yearMonth = null } = {}) {
  const audit = getConsumptionAudit({ projectId, yearMonth });
  const data = listEntries({ projectId, yearMonth, sort: 'vehicle_date', limit: 5000 });
  const wb = new ExcelJS.Workbook();

  const wsSum = wb.addWorksheet('Monthly Summary & Audit');
  wsSum.addRow([
    'Project', 'Month', 'Sheet Kind', 'Vehicle / Machine', 'Type', 'Driver / Operator',
    'Working Days', 'Start Meter', 'Day End Meter', 'Working Hours / Distance (Raw)', 'Working Hours / Distance (Coherent)', 'Unit',
    'Fuel (L)', 'Standard Threshold', 'Rule', 'Actual Raw', 'Actual Coherent', 'Compliance Status', 'Variances / Notes',
  ]);
  for (const item of audit.items) {
    wsSum.addRow([
      item.project_code || '',
      item.year_month,
      item.sheet_kind,
      item.asset_code || item.raw_vehicle_label,
      item.sheet_vehicle_type || '',
      item.driver_name || '',
      item.working_days,
      item.opening_start_meter,
      item.closing_end_meter,
      item.raw_worked_units,
      item.coherent_worked_units,
      item.unit_type || '',
      item.fuel_litres,
      item.threshold_value,
      item.unit || '',
      item.actual_rate_raw,
      item.actual_rate_coherent,
      item.status,
      (item.variance_notes || []).join('; '),
    ]);
  }

  const wsDaily = wb.addWorksheet('Daily Running Charts');
  wsDaily.addRow([
    'Project', 'Date', 'Asset', 'Raw Label', 'Ref', 'R Chart No', 'Status',
    'Start Meter', 'Day End Meter', 'Working Hours / Distance (Raw)', 'Working Hours / Distance (Corrected)', 'Unit',
    'Start Time', 'End Time', 'Clock Hours', 'Normalized HH.MM Hrs',
    'Fuel Meter', 'Fuel (L)', '15W40', 'DS40', 'Hydraulic', 'Gear Oil', 'AdBlue', 'Diff Oil', 'Grease',
    'Remarks', 'Flags', 'Correction Note',
  ]);
  for (const e of data.entries) {
    wsDaily.addRow([
      e.project_code || '',
      e.entry_date,
      e.asset_code || e.raw_vehicle_label,
      e.raw_vehicle_label,
      e.ref_no,
      e.r_chart_no || '',
      e.run_status,
      e.effective_start_meter != null ? e.effective_start_meter : e.start_meter,
      e.effective_end_meter != null ? e.effective_end_meter : e.end_meter,
      e.worked_units,
      e.corrected_worked_units,
      e.unit_type,
      e.start_time_raw || '',
      e.end_time_raw || '',
      e.clock_hours,
      e.normalized_clock_hours,
      e.fuel_issue_meter,
      e.fuel_litres,
      e.oil_15w40_l,
      e.oil_ds40_l,
      e.oil_hydraulic_l,
      e.oil_gear_l,
      e.adblue_l,
      e.oil_diff_l,
      e.grease_kg,
      e.remarks || '',
      (e.flags || []).map((f) => `${f.code}: ${f.message}`).join(' | '),
      e.correction_note || '',
    ]);
  }

  const wsRates = wb.addWorksheet('Standard Fuel Rates');
  wsRates.addRow(['Fleet Kind', 'Type Name', 'Operator', 'Threshold', 'Unit', 'Prepared By', 'Decided By']);
  for (const r of audit.rates) {
    wsRates.addRow([r.fleet_kind, r.type_name, r.rule_operator, r.threshold_value, r.unit, r.prepared_by || '', r.decided_by || '']);
  }

  return wb;
}

module.exports = {
  getCoreHandle,
  listProjects,
  listStandardRates,
  previewWorkbook,
  commitImport,
  listImports,
  listEntries,
  getConsumptionAudit,
  correctEntry,
  verifyImport,
  reconcileMonth,
  buildExportWorkbook,
  enrichCrossSystemRecords,
};
