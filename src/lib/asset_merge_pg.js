'use strict';

/**
 * Cross-Schema PostgreSQL Asset Merge Engine
 *
 * Full PostgreSQL parity with `src/lib/asset_merge.js`:
 *  - Discovers ALL foreign-key constraints referencing `core.assets(id)` across every schema
 *    (`core`, `cw`, `mtr`, any dynamic workshop schema, and `hydraulic`) via `pg_constraint`
 *  - Also discovers ALL non-FK asset reference columns (`asset_id`, `current_asset_id`,
 *    `from_asset_id`, `to_asset_id`, `bowser_asset_id`, `W1AssetID`) and syncs denormalized
 *    code/registration columns (`asset_code`, `vehicle_ref`, `vehicle_no`, `asset_reg_no`)
 *  - Deduplicates composite UNIQUE tables (`vehicle_monthly_costs`, `vehicle_documents`,
 *    `vehicle_filter_schedules`, `fleet_monthly_snapshots`, `fleet_rental_rates`,
 *    `vehicle_lubricant_capacities`) per schema before repointing
 *  - Executes atomically inside a single PostgreSQL transaction with full audit trail
 */

const { runtimeDb } = require('../db/runtime');
const authRepo = require('../db/repos/authRepo');
const { readOne } = require('../db/repos/assetsRepo');
const { rethrowIfPgSqlError } = require('../db/repos/pgErrorGuard');
const aliases = require('./aliases');

const VMC_COMPONENTS = ['fuel_cost', 'oil_cost', 'filter_cost', 'battery_cost', 'parts_cost', 'labour_cost', 'total_cost'];

const SPECIAL_UNIQUE_TABLES = new Set([
  'vehicle_monthly_costs',
  'vehicle_documents',
  'vehicle_filter_schedules',
  'fleet_monthly_snapshots',
  'fleet_rental_rates',
  'vehicle_lubricant_capacities',
]);

const EXTRA_REF_META = new Map([
  ['fuel_issues.asset_id', { syncCols: { asset_code: 'code', vehicle_ref: 'code' }, matchNormCol: 'asset_code', category: 'fuel' }],
  ['fuel_requests.asset_id', { syncCols: { asset_code: 'code' }, matchNormCol: 'asset_code', category: 'fuel' }],
  ['fuel_meter_readings.asset_id', { syncCols: { asset_code: 'code' }, matchNormCol: 'asset_code', category: 'fuel' }],
  ['fuel_corrections.asset_id', { syncCols: { asset_code: 'code' }, category: 'fuel' }],
  ['fuel_daily_conditions.asset_id', { syncCols: { asset_code: 'code' }, category: 'fuel' }],
  ['fuel_pm_tasks.asset_id', { category: 'fuel' }],
  ['fuel_tanks.bowser_asset_id', { category: 'fuel' }],
  ['fleet_bills.asset_id', { syncCols: { asset_code: 'code', asset_reg_no: 'registration' }, category: 'billing' }],
  ['fleet_asset_assignments.asset_id', { syncCols: { asset_code: 'code' }, category: 'billing' }],
  ['fleet_vehicle_allocations.asset_id', { syncCols: { vehicle_no: 'code' }, category: 'billing' }],
  ['fleet_rental_rates.asset_id', { category: 'billing' }],
  ['fleet_breakdowns.asset_id', { syncCols: { asset_code: 'code' }, category: 'billing' }],
  ['fleet_financial_events.asset_id', { syncCols: { asset_code: 'code' }, category: 'billing' }],
  ['fleet_monthly_snapshots.asset_id', { syncCols: { asset_code: 'code' }, category: 'costing' }],
  ['fleet_billing_site_overrides.asset_id', { category: 'billing' }],
  ['outsourcing_requests.asset_id', { category: 'workshop' }],
  ['Machines.W1AssetID', { category: 'workshop' }],
]);

const ASSET_REF_COL_NAMES = new Set([
  'asset_id', 'current_asset_id', 'from_asset_id', 'to_asset_id', 'bowser_asset_id', 'W1AssetID',
]);

function bad(msg, status = 400, extra = {}) {
  const e = new Error(msg);
  e.status = status;
  e.extra = extra;
  return e;
}

function qIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

function fqTable(schema, table) {
  return `${qIdent(schema)}.${qIdent(table)}`;
}

function categoryOf(table) {
  if (/^fuel_/i.test(table)) return 'fuel';
  if (/^fleet_/i.test(table) && table.toLowerCase() !== 'fleet_monthly_snapshots') return 'billing';
  if (/^(job_|service_|mrn|issues|mtn|tb_|tyre|batter|filter_stock|general_item|stock_moves|stock_ledger|min_notes|outsourcing|Machines)/i.test(table)) return 'workshop';
  return 'costing_docs';
}

async function schemaIntrospectPg(db) {
  const colRows = await db.all(`
    SELECT table_schema, table_name, column_name
      FROM information_schema.columns
     WHERE table_schema NOT IN ('information_schema', 'public')
       AND table_schema NOT LIKE 'pg_%'
     ORDER BY table_schema, table_name, ordinal_position
  `);

  const tablesBySchema = new Map();
  const colsByFullTable = new Map();
  for (const r of colRows) {
    const s = r.table_schema;
    const t = r.table_name;
    const full = `${s}.${t}`;
    if (!tablesBySchema.has(s)) tablesBySchema.set(s, new Set());
    tablesBySchema.get(s).add(t);
    if (!colsByFullTable.has(full)) colsByFullTable.set(full, new Set());
    colsByFullTable.get(full).add(r.column_name);
  }

  let fkRows = [];
  try {
    fkRows = await db.all(`
      SELECT n.nspname AS table_schema,
             c.relname AS table_name,
             a.attname AS column_name
        FROM pg_constraint con
        JOIN pg_class c ON c.oid = con.conrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = ANY(con.conkey)
       WHERE con.contype = 'f'
         AND con.confrelid = 'core.assets'::regclass
    `);
  } catch (err) {
    rethrowIfPgSqlError(err);
  }

  const seen = new Set();
  const targets = [];
  const addTarget = (schema, table, col) => {
    if (schema === 'core' && table === 'assets') return;
    const full = `${schema}.${table}`;
    const cols = colsByFullTable.get(full);
    if (!cols || !cols.has(col)) return;
    const key = `${full}.${col}`;
    if (seen.has(key)) return;
    seen.add(key);
    const meta = EXTRA_REF_META.get(`${table}.${col}`) || {};
    targets.push({
      schema,
      table,
      col,
      cols,
      syncCols: meta.syncCols || null,
      matchNormCol: meta.matchNormCol || null,
      category: meta.category || categoryOf(table),
    });
  };

  for (const fk of fkRows) {
    addTarget(fk.table_schema, fk.table_name, fk.column_name);
  }

  for (const [full, cols] of colsByFullTable.entries()) {
    const dot = full.indexOf('.');
    const schema = full.slice(0, dot);
    const table = full.slice(dot + 1);
    for (const col of cols) {
      if (ASSET_REF_COL_NAMES.has(col)) {
        addTarget(schema, table, col);
      }
    }
  }

  return { tablesBySchema, colsByFullTable, targets };
}

function unlinkedNormConditionPg(t, fromNorm) {
  if (!t.matchNormCol || !fromNorm || !t.cols.has(t.matchNormCol)) return { sql: '', params: [] };
  return {
    sql: ` OR (${qIdent(t.col)} IS NULL AND UPPER(REPLACE(REPLACE(COALESCE(${qIdent(t.matchNormCol)}, ''), '-', ''), ' ', '')) = ?)`,
    params: [fromNorm],
  };
}

async function inspectMergePairPg(sourceId, targetId, db = runtimeDb()) {
  const sId = Number(sourceId);
  const tId = Number(targetId);
  if (!sId || !tId) throw bad('Both source_id and target_id are required', 400);
  if (sId === tId) throw bad('Source and target asset cannot be the same record', 400);

  const core = db.withSchema('core');
  const source = await readOne(core, 'SELECT * FROM core.assets WHERE id = ?', [sId]);
  if (!source) throw bad(`Source asset #${sId} not found`, 404);
  const target = await readOne(core, 'SELECT * FROM core.assets WHERE id = ?', [tId]);
  if (!target) throw bad(`Target asset #${tId} not found`, 404);

  const intro = await schemaIntrospectPg(db);
  const fromNorm = aliases.normalize(source.code_norm || source.code);

  const countsByTable = {};
  const countsByGroup = { fuel: 0, billing: 0, workshop: 0, costing_docs: 0 };
  let totalAffected = 0;

  for (const t of intro.targets) {
    const extraCond = unlinkedNormConditionPg(t, fromNorm);
    const row = await db.get(
      `SELECT COUNT(*)::int AS c FROM ${fqTable(t.schema, t.table)} WHERE ${qIdent(t.col)} = ?${extraCond.sql}`,
      [sId, ...extraCond.params]
    );
    const c = Number(row?.c || 0);
    if (c > 0) {
      countsByTable[`${t.schema}.${t.table}.${t.col}`] = c;
      const cat = t.category || categoryOf(t.table);
      countsByGroup[cat] = (countsByGroup[cat] || 0) + c;
      totalAffected += c;
    }
  }

  let draftBills = 0;
  let finalBills = 0;
  if (intro.colsByFullTable.has('core.fleet_bills')) {
    const billStats = await db.get(
      `SELECT SUM(CASE WHEN status IN ('FINAL', 'ISSUED', 'PAID') THEN 1 ELSE 0 END)::int AS fin,
              SUM(CASE WHEN status NOT IN ('FINAL', 'ISSUED', 'PAID', 'VOID') THEN 1 ELSE 0 END)::int AS dft
         FROM core.fleet_bills
        WHERE asset_id = ?`,
      [sId]
    );
    draftBills = Number(billStats?.dft || 0);
    finalBills = Number(billStats?.fin || 0);
  }

  let overlappingVmcMonths = 0;
  for (const [schema, tbls] of intro.tablesBySchema.entries()) {
    if (!tbls.has('vehicle_monthly_costs')) continue;
    const vmcTable = fqTable(schema, 'vehicle_monthly_costs');
    const ov = await db.get(
      `SELECT COUNT(*)::int AS c
         FROM ${vmcTable} s
         JOIN ${vmcTable} t ON t.year = s.year AND t.month = s.month
        WHERE s.asset_id = ? AND t.asset_id = ?`,
      [sId, tId]
    );
    overlappingVmcMonths += Number(ov?.c || 0);
  }

  const isRegistered = Number(source.in_register || 0) === 1;
  const warnings = [];
  if (isRegistered) {
    warnings.push({
      code: 'REGISTERED_SOURCE',
      severity: 'HIGH',
      message: `Source asset ${source.code} is marked IN REGISTER (in_register = 1). Confirm explicitly if merging two registered assets.`,
    });
  }
  if (finalBills > 0) {
    warnings.push({
      code: 'FINAL_BILLS_ON_SOURCE',
      severity: 'MEDIUM',
      message: `Source asset ${source.code} has ${finalBills} FINAL/ISSUED/PAID hire bill(s) that will be repointed to ${target.code}.`,
    });
  }
  if (overlappingVmcMonths > 0) {
    warnings.push({
      code: 'OVERLAPPING_MONTHLY_COSTS',
      severity: 'INFO',
      message: `${overlappingVmcMonths} overlapping month(s) in vehicle_monthly_costs will be summed together.`,
    });
  }

  return {
    source,
    target,
    intro,
    fromNorm,
    countsByTable,
    countsByGroup,
    totalAffected,
    draftBills,
    finalBills,
    overlappingVmcMonths,
    warnings,
    requiresRegisteredConfirm: isRegistered,
  };
}

async function previewMergeAsync(sourceId, targetId, db = runtimeDb()) {
  const info = await inspectMergePairPg(sourceId, targetId, db);
  return {
    ok: true,
    source: info.source,
    target: info.target,
    total_records: info.totalAffected,
    counts_by_group: info.countsByGroup,
    counts_by_table: info.countsByTable,
    bills_breakdown: { draft: info.draftBills, final: info.finalBills },
    overlapping_vmc_months: info.overlappingVmcMonths,
    requires_registered_confirm: info.requiresRegisteredConfirm,
    warnings: info.warnings,
  };
}

async function handleVehicleMonthlyCostsPg(tx, schema, fromId, toId) {
  const tbl = fqTable(schema, 'vehicle_monthly_costs');
  let changes = 0;
  const rows = await tx.all(`SELECT * FROM ${tbl} WHERE asset_id = ?`, [fromId]);
  for (const vr of rows) {
    const ex = await tx.get(
      `SELECT id FROM ${tbl} WHERE asset_id = ? AND year = ? AND month = ?`,
      [toId, vr.year, vr.month]
    );
    if (ex) {
      await tx.run(
        `UPDATE ${tbl}
            SET ${VMC_COMPONENTS.map((c) => `${c} = COALESCE(${c}, 0) + ?`).join(', ')},
                updated_at = CURRENT_TIMESTAMP
          WHERE id = ?`,
        [...VMC_COMPONENTS.map((c) => Number(vr[c] || 0)), ex.id]
      );
      await tx.run(`DELETE FROM ${tbl} WHERE id = ?`, [vr.id]);
    } else {
      await tx.run(`UPDATE ${tbl} SET asset_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [toId, vr.id]);
    }
    changes += 1;
  }
  return changes;
}

async function handleVehicleDocumentsPg(tx, schema, fromId, toId, intro) {
  const tbl = fqTable(schema, 'vehicle_documents');
  const hasVersions = intro.colsByFullTable.has(`${schema}.vehicle_doc_versions`);
  const hasTasks = intro.colsByFullTable.has(`${schema}.vehicle_renewal_tasks`);
  let changes = 0;
  const srcDocs = await tx.all(`SELECT * FROM ${tbl} WHERE asset_id = ?`, [fromId]);
  for (const srcDoc of srcDocs) {
    const tgtDoc = await tx.get(
      `SELECT * FROM ${tbl} WHERE asset_id = ? AND doc_type_id = ?`,
      [toId, srcDoc.doc_type_id]
    );
    if (tgtDoc) {
      if (hasVersions) {
        await tx.run(
          `UPDATE ${fqTable(schema, 'vehicle_doc_versions')} SET document_id = ? WHERE document_id = ?`,
          [tgtDoc.id, srcDoc.id]
        );
      }
      if (hasTasks) {
        await tx.run(
          `UPDATE ${fqTable(schema, 'vehicle_renewal_tasks')} SET document_id = ? WHERE document_id = ?`,
          [tgtDoc.id, srcDoc.id]
        );
      }
      if (!tgtDoc.current_version_id && srcDoc.current_version_id) {
        await tx.run(
          `UPDATE ${tbl} SET current_version_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
          [srcDoc.current_version_id, tgtDoc.id]
        );
      }
      await tx.run(`DELETE FROM ${tbl} WHERE id = ?`, [srcDoc.id]);
    } else {
      await tx.run(`UPDATE ${tbl} SET asset_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [toId, srcDoc.id]);
    }
    changes += 1;
  }
  return changes;
}

async function handleFilterSchedulesPg(tx, schema, fromId, toId) {
  const tbl = fqTable(schema, 'vehicle_filter_schedules');
  let changes = 0;
  const rows = await tx.all(`SELECT id, category FROM ${tbl} WHERE asset_id = ?`, [fromId]);
  for (const s of rows) {
    const ex = await tx.get(`SELECT id FROM ${tbl} WHERE asset_id = ? AND category = ?`, [toId, s.category]);
    if (ex) {
      await tx.run(`DELETE FROM ${tbl} WHERE id = ?`, [s.id]);
    } else {
      await tx.run(`UPDATE ${tbl} SET asset_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [toId, s.id]);
    }
    changes += 1;
  }
  return changes;
}

async function handleMonthlySnapshotsPg(tx, schema, fromId, toId, target) {
  const tbl = fqTable(schema, 'fleet_monthly_snapshots');
  let changes = 0;
  const rows = await tx.all(`SELECT id, year, month FROM ${tbl} WHERE asset_id = ?`, [fromId]);
  for (const s of rows) {
    const ex = await tx.get(
      `SELECT id FROM ${tbl} WHERE asset_id = ? AND year = ? AND month = ?`,
      [toId, s.year, s.month]
    );
    if (ex) {
      await tx.run(`DELETE FROM ${tbl} WHERE id = ?`, [s.id]);
    } else {
      await tx.run(
        `UPDATE ${tbl} SET asset_id = ?, asset_code = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [toId, target.code, s.id]
      );
    }
    changes += 1;
  }
  return changes;
}

async function handleSimpleUniqueTablePg(tx, schema, tableName, fromId, toId) {
  const tbl = fqTable(schema, tableName);
  const srcRows = await tx.all(`SELECT id FROM ${tbl} WHERE asset_id = ?`, [fromId]);
  if (!srcRows.length) return 0;
  const tgtHas = await tx.get(`SELECT 1 FROM ${tbl} WHERE asset_id = ? LIMIT 1`, [toId]);
  if (tgtHas) {
    return (await tx.run(`DELETE FROM ${tbl} WHERE asset_id = ?`, [fromId])).changes;
  }
  return (await tx.run(`UPDATE ${tbl} SET asset_id = ?, updated_at = CURRENT_TIMESTAMP WHERE asset_id = ?`, [toId, fromId])).changes;
}

async function executeMergeAsync({
  sourceId,
  targetId,
  user,
  reason = '',
  keepAlias = true,
  confirmRegistered = false,
  db = runtimeDb(),
}) {
  const info = await inspectMergePairPg(sourceId, targetId, db);
  const { source, target, intro, fromNorm } = info;

  if (Number(source.in_register || 0) === 1 && !confirmRegistered) {
    throw bad(
      `Source asset ${source.code} is a registered fleet asset (in_register = 1). Set confirm_registered: true to merge it into ${target.code}.`,
      409,
      { requires_registered_confirm: true }
    );
  }

  const cleanReason = String(reason || '').trim();
  if (cleanReason.length < 3) {
    throw bad('Enter a merge reason (at least 3 characters) for the audit trail.', 400);
  }

  let totalRepointed = 0;

  await db.withTransaction(async (tx) => {
    for (const t of intro.targets) {
      if (SPECIAL_UNIQUE_TABLES.has(t.table)) {
        if (t.table === 'vehicle_monthly_costs') totalRepointed += await handleVehicleMonthlyCostsPg(tx, t.schema, source.id, target.id);
        else if (t.table === 'vehicle_documents') totalRepointed += await handleVehicleDocumentsPg(tx, t.schema, source.id, target.id, intro);
        else if (t.table === 'vehicle_filter_schedules') totalRepointed += await handleFilterSchedulesPg(tx, t.schema, source.id, target.id);
        else if (t.table === 'fleet_monthly_snapshots') totalRepointed += await handleMonthlySnapshotsPg(tx, t.schema, source.id, target.id, target);
        else if (t.table === 'fleet_rental_rates') totalRepointed += await handleSimpleUniqueTablePg(tx, t.schema, 'fleet_rental_rates', source.id, target.id);
        else if (t.table === 'vehicle_lubricant_capacities') totalRepointed += await handleSimpleUniqueTablePg(tx, t.schema, 'vehicle_lubricant_capacities', source.id, target.id);
        continue;
      }

      const sets = [`${qIdent(t.col)} = ?`];
      const setParams = [target.id];
      if (t.syncCols) {
        for (const [textCol, assetField] of Object.entries(t.syncCols)) {
          if (!t.cols.has(textCol)) continue;
          if (assetField === 'code') {
            sets.push(`${qIdent(textCol)} = ?`);
            setParams.push(target.code);
          } else if (assetField === 'registration' && target.registration) {
            sets.push(`${qIdent(textCol)} = ?`);
            setParams.push(target.registration);
          }
        }
      }

      const extraCond = unlinkedNormConditionPg(t, fromNorm);
      const res = await tx.run(
        `UPDATE ${fqTable(t.schema, t.table)} SET ${sets.join(', ')} WHERE ${qIdent(t.col)} = ?${extraCond.sql}`,
        [...setParams, source.id, ...extraCond.params]
      );
      totalRepointed += Number(res.changes || 0);
    }

    // Backfill blank metadata and higher meter readings onto canonical target
    const backfillSets = [];
    const backfillParams = [];
    for (const field of ['registration', 'ec_code', 'brand', 'type', 'model_no', 'chassis_no', 'engine_no', 'meter_type', 'category']) {
      if ((!target[field] || !String(target[field]).trim()) && source[field] && String(source[field]).trim()) {
        backfillSets.push(`${qIdent(field)} = ?`);
        backfillParams.push(source[field]);
      }
    }
    const maxCurHrs = Math.max(Number(target.current_hours || 0), Number(source.current_hours || 0));
    const maxRunHrs = Math.max(Number(target.running_hours || 0), Number(source.running_hours || 0));
    const maxRunKm = Math.max(Number(target.running_km || 0), Number(source.running_km || 0));
    if (maxCurHrs > Number(target.current_hours || 0)) {
      backfillSets.push('current_hours = ?');
      backfillParams.push(maxCurHrs);
    }
    if (maxRunHrs > Number(target.running_hours || 0)) {
      backfillSets.push('running_hours = ?');
      backfillParams.push(maxRunHrs);
    }
    if (maxRunKm > Number(target.running_km || 0)) {
      backfillSets.push('running_km = ?');
      backfillParams.push(maxRunKm);
    }
    if (backfillSets.length) {
      backfillSets.push('updated_at = CURRENT_TIMESTAMP');
      await tx.run(`UPDATE core.assets SET ${backfillSets.join(', ')} WHERE id = ?`, [...backfillParams, target.id]);
    }

    // Preserve legacy spellings as resolved aliases pointing to canonical target
    if (keepAlias !== false && intro.colsByFullTable.has('core.asset_aliases')) {
      for (const rawLabel of [source.code, source.registration, source.ec_code]) {
        const cleanLabel = String(rawLabel || '').trim();
        const rn = aliases.normalize(cleanLabel);
        if (!cleanLabel || !rn || rn === target.code_norm) continue;
        await tx.run(
          `INSERT INTO core.asset_aliases (raw_text, raw_norm, asset_id, resolved, hit_count, source, updated_at)
             VALUES (?, ?, ?, 1, 0, 'manual-merge', CURRENT_TIMESTAMP)
           ON CONFLICT (raw_norm) DO UPDATE SET
             asset_id = EXCLUDED.asset_id,
             resolved = 1,
             source = 'manual-merge',
             updated_at = CURRENT_TIMESTAMP`,
          [cleanLabel, rn, target.id]
        );
      }
    }

    await tx.run('DELETE FROM core.assets WHERE id = ?', [source.id]);
  });

  await authRepo.auditAsync({
    userId: user ? user.id : null,
    entity: 'asset',
    entityId: target.id,
    action: 'merge_duplicate',
    before: { source, target },
    after: {
      source_deleted_id: source.id,
      source_code: source.code,
      target_id: target.id,
      target_code: target.code,
      total_repointed: totalRepointed,
      counts_by_table: info.countsByTable,
      reason: cleanReason,
    },
    reason: cleanReason,
  }, db).catch(() => {});

  const refreshedTarget = await readOne(db.withSchema('core'), 'SELECT * FROM core.assets WHERE id = ?', [target.id]);
  return {
    ok: true,
    source_id: source.id,
    source_code: source.code,
    target_id: target.id,
    target_code: target.code,
    total_repointed: totalRepointed,
    counts_by_group: info.countsByGroup,
    counts_by_table: info.countsByTable,
    target: refreshedTarget,
  };
}

function triageBad(msg, status = 400) {
  const err = new Error(msg);
  err.status = status;
  return err;
}

const triageSummarySql = (assets) => `
    SELECT COUNT(*)::int AS total_assets,
           SUM(CASE WHEN in_register = 1 THEN 1 ELSE 0 END)::int AS registered_count,
           SUM(CASE WHEN in_register = 0 THEN 1 ELSE 0 END)::int AS unregistered_count,
           SUM(CASE WHEN UPPER(COALESCE(ownership, 'OWNED')) = 'HIRED' THEN 1 ELSE 0 END)::int AS hired_count,
           SUM(CASE WHEN in_register = 1 AND status = 'active' AND (meter_type IS NULL OR TRIM(meter_type) = '' OR COALESCE(current_hours, 0) <= 0) THEN 1 ELSE 0 END)::int AS missing_meter_count
      FROM ${assets}
  `;

async function getTriageSummaryAsync(db = require('../db/runtime').coreDb()) {
  const row = await readOne(db, triageSummarySql(db.table('assets')));
  return row || {
    total_assets: 0,
    registered_count: 0,
    unregistered_count: 0,
    hired_count: 0,
    missing_meter_count: 0,
  };
}

const duplicateSql = (assets, fuel, jobs, bills) => `
    SELECT a.id, a.code, a.code_norm, a.registration, a.ec_code, a.brand, a.type, a.category,
           a.in_register, a.ownership, a.status, a.meter_type, a.current_hours,
           COALESCE(fc.cnt, 0)::int AS fuel_count,
           COALESCE(jc.cnt, 0)::int AS job_count,
           COALESCE(bc.cnt, 0)::int AS bill_count
      FROM ${assets} a
      LEFT JOIN (SELECT asset_id, COUNT(*) AS cnt FROM ${fuel} WHERE is_voided = FALSE GROUP BY asset_id) fc ON fc.asset_id = a.id
      LEFT JOIN (SELECT asset_id, COUNT(*) AS cnt FROM ${jobs} GROUP BY asset_id) jc ON jc.asset_id = a.id
      LEFT JOIN (SELECT asset_id, COUNT(*) AS cnt FROM ${bills} GROUP BY asset_id) bc ON bc.asset_id = a.id
     ORDER BY a.in_register DESC, a.id ASC
  `;

function duplicatePairs(assets, limit) {
  const groups = new Map();
  const addKey = (key, a, matchType) => {
    if (!key) return;
    if (!groups.has(key)) groups.set(key, { key, matchType, items: [] });
    const g = groups.get(key);
    if (!g.items.some((x) => x.id === a.id)) g.items.push(a);
  };

  for (const a of assets) {
    const regNorm = aliases.normalize(a.registration);
    if (regNorm && regNorm.length >= 4) {
      addKey(`REG:${regNorm}`, a, 'registration_match');
    }
    const cn = String(a.code_norm || '');
    if (cn.length >= 5 && /\d{4}$/.test(cn)) {
      addKey(`NUM:${cn.slice(-4)}`, a, '4_digit_suffix');
    }
  }

  const pairs = [];
  const seenPairs = new Set();

  for (const grp of groups.values()) {
    if (grp.items.length < 2) continue;
    const sorted = [...grp.items].sort((a, b) =>
      (b.in_register - a.in_register)
      || (b.bill_count - a.bill_count)
      || (b.fuel_count - a.fuel_count)
      || (a.id - b.id)
    );
    const target = sorted[0];
    for (let i = 1; i < sorted.length; i++) {
      const source = sorted[i];
      const pairKey = `${Math.min(source.id, target.id)}:${Math.max(source.id, target.id)}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);

      const hasMixedRegister = target.in_register === 1 && source.in_register === 0;
      const confidence = grp.matchType === 'registration_match'
        ? (hasMixedRegister ? 'HIGH' : 'MEDIUM')
        : (hasMixedRegister ? 'MEDIUM' : 'LOW');

      pairs.push({
        source,
        target,
        match_type: grp.matchType,
        match_key: grp.key,
        confidence,
        score: (confidence === 'HIGH' ? 90 : confidence === 'MEDIUM' ? 70 : 40) + (hasMixedRegister ? 10 : 0),
      });
    }
  }

  pairs.sort((a, b) => b.score - a.score || (b.source.fuel_count + b.source.job_count) - (a.source.fuel_count + a.source.job_count));
  return pairs.slice(0, Math.min(Math.max(Number(limit) || 50, 1), 200));
}

async function findDuplicateCandidatesAsync({ limit = 50 } = {}, user) {
  const { coreDb, workshopDb } = require('../db/runtime');
  const { readAll } = require('../db/repos/assetsRepo');
  const core = coreDb();
  const db = await workshopDb(user);
  const assets = await readAll(db, duplicateSql(core.table('assets'), core.table('fuel_issues'), db.table('job_cards'), core.table('fleet_bills')));
  return duplicatePairs(assets, limit);
}

function triageChanges(patch) {
  const sets = [];
  const params = [];

  if (patch.ownership !== undefined) {
    const own = String(patch.ownership || '').trim().toUpperCase();
    if (!['OWNED', 'HIRED'].includes(own)) throw triageBad('ownership must be OWNED or HIRED', 400);
    sets.push('ownership = ?');
    params.push(own);
  }
  if (patch.in_register !== undefined) {
    sets.push('in_register = ?');
    params.push(Number(patch.in_register) ? 1 : 0);
  }
  if (patch.meter_type !== undefined) {
    const mt = patch.meter_type == null || String(patch.meter_type).trim() === ''
      ? null
      : String(patch.meter_type).trim().toUpperCase();
    if (mt && !['KM', 'HOURS', 'NONE'].includes(mt)) {
      throw triageBad('meter_type must be KM, HOURS, NONE, or blank', 400);
    }
    sets.push('meter_type = ?');
    params.push(mt);
  }
  if (patch.current_hours !== undefined && patch.current_hours !== '' && patch.current_hours !== null) {
    const hrs = Number(patch.current_hours);
    if (!Number.isFinite(hrs) || hrs < 0) throw triageBad('current_hours must be a non-negative number', 400);
    sets.push('current_hours = ?');
    params.push(hrs);
  }
  if (patch.status !== undefined) {
    const st = String(patch.status || '').trim().toLowerCase();
    if (!['active', 'idle', 'under_repair', 'decommissioned'].includes(st)) {
      throw triageBad('status must be active, idle, under_repair, or decommissioned', 400);
    }
    sets.push('status = ?');
    params.push(st);
  }
  return { sets, params };
}

async function triageAssetAsync(id, patch = {}, user = null) {
  const db = require('../db/runtime').coreDb();
  const table = db.table('assets');
  const before = await readOne(db, `SELECT * FROM ${table} WHERE id = ?`, [id]);
  if (!before) throw triageBad('Asset not found', 404);
  const { sets, params } = triageChanges(patch);
  if (!sets.length) return before;
  sets.push(`updated_at = ${db.now()}`);
  await db.run(`UPDATE ${table} SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
  const after = await readOne(db, `SELECT * FROM ${table} WHERE id = ?`, [id]);
  await authRepo.auditAsync({
    userId: user?.id,
    entity: 'asset',
    entityId: id,
    action: 'triage',
    before,
    after,
    reason: patch.reason ? String(patch.reason).trim() : null,
  });
  return after;
}

module.exports = {
  previewMergeAsync,
  executeMergeAsync,
  schemaIntrospectPg,
  getTriageSummaryAsync,
  findDuplicateCandidatesAsync,
  triageAssetAsync,
};
