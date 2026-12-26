'use strict';

/**
 * PR 9: Full PostgreSQL 16+ Conversion Audit & Regression Suite
 *
 * Offline invariants (always run, no database required):
 *   1. Zero SQLite runtime imports, handles, or SQLite dialect SQL across all active src/ modules.
 *   2. src/db/adapter.js no longer exposes or invokes SQLite translateDialect().
 *   3. src/db/postgres_schema.sql scopes every pg_constraint check with conrelid,
 *      006_pr9_schema_constraints_and_parity.sql parses cleanly, and zero `workshops.separate` typos remain.
 *   4. Legacy SQLite schemas, src/migrate/, src/import/, and obsolete SQLite scripts are deleted,
 *      while offline cutover tooling (migrate-sqlite-to-pg, verify-pg-cutover, split_database,
 *      deploy/pg-cutover.sh) and fail-fast shims remain intact and loadable.
 *   5. Ported/extracted PR 9 runtime modules load cleanly with zero SQLite dependencies.
 *
 * Live PostgreSQL 16+ regressions (gated on DATABASE_URL):
 *   6. Migration 006 idempotency, cw/mtr UNIQUE & FK constraint restoration, workshop_annual_budgets,
 *      and dynamic workshop provisioning via ensureWorkshopSchema().
 *   7. Runtime bug fixes: workshops_separate setting normalization, idempotent saveDailySnapshotPg &
 *      saveWorkshopBudgetPlanPg upserts, vehicleDocumentsPostgres.getAssetComplianceMap,
 *      core.vehicle_hiring_revenue lookup, and async PG running_charts.previewWorkbook.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const xlsx = require('xlsx');

const ROOT = path.resolve(__dirname, '..');
const isPgLive = /^postgres(ql)?:\/\//i.test(process.env.DATABASE_URL || '');

function walkJs(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJs(full, out);
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

function resolveLocalRequire(fromFile, spec) {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(fromFile), spec);
  for (const candidate of [base, `${base}.js`, path.join(base, 'index.js')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return path.relative(ROOT, candidate).replace(/\\/g, '/');
    }
  }
  return null;
}

// ===========================================================================
// 1. Offline Static Invariants
// ===========================================================================

test('PR 9 static audit: all active src/ modules contain zero SQLite runtime imports, handles, or dialect SQL', () => {
  const SHIMS = new Set(['src/db/index.js', 'src/db/multidb.js']);
  const files = walkJs(path.join(ROOT, 'src')).filter(
    (f) => !SHIMS.has(path.relative(ROOT, f).replace(/\\/g, '/'))
  );
  assert.ok(files.length >= 200, `Expected >= 200 active JS files under src/, got ${files.length}`);

  const forbiddenPatterns = [
    { name: 'better-sqlite3 require', re: /require\s*\(\s*['"]better-sqlite3['"]\s*\)/ },
    { name: 'sqlite_master SQL', re: /\bsqlite_master\b/i },
    { name: 'SQLite PRAGMA SQL', re: /\bPRAGMA\s+[a-z_]+/i },
    { name: "SQLite datetime('now')", re: /\bdatetime\s*\(\s*['"]now['"]\s*\)/i },
    { name: 'SQLite INSERT OR IGNORE/REPLACE', re: /\bINSERT\s+OR\s+(?:IGNORE|REPLACE)\b/i },
    { name: 'SQLite julianday()', re: /\bjulianday\s*\(/i },
    { name: 'raw _db handle access', re: /\b_db\./ },
    { name: 'sqlite client branch', re: /client\s*[!=]==?\s*['"]sqlite['"]/ },
  ];

  const violations = [];
  for (const full of files) {
    const rel = path.relative(ROOT, full).replace(/\\/g, '/');
    const text = fs.readFileSync(full, 'utf8');

    for (const { name, re } of forbiddenPatterns) {
      // Allow sqlite_master / PRAGMA introspection strictly inside postgres_migrate.js's offline ddlFromSqlite helper
      if (rel === 'src/db/postgres_migrate.js' && (name === 'sqlite_master SQL' || name === 'SQLite PRAGMA SQL')) {
        continue;
      }
      if (re.test(text)) {
        violations.push(`${rel}: forbidden ${name}`);
      }
    }

    const reqRe = /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    let m;
    while ((m = reqRe.exec(text))) {
      const target = resolveLocalRequire(full, m[1]);
      if (target && SHIMS.has(target)) {
        violations.push(`${rel}: imports retired SQLite shim ${target} via "${m[1]}"`);
      }
    }
  }

  assert.deepEqual(violations, [], `Found SQLite runtime leftovers:\n${violations.join('\n')}`);
});

test('PR 9 static audit: src/db/adapter.js removes translateDialect and enforces PostgreSQL-only execution', () => {
  const adapterMod = require('../src/db/adapter');
  const adapterSrc = fs.readFileSync(path.join(ROOT, 'src/db/adapter.js'), 'utf8');
  assert.equal(adapterMod.clientName, 'postgres');
  assert.equal(typeof adapterMod.translatePlaceholders, 'function');
  assert.equal(typeof adapterMod.translateDialect, 'undefined', 'translateDialect must not be exported');
  assert.doesNotMatch(adapterSrc, /\bfunction\s+translateDialect\b/, 'translateDialect function must be removed');
});

test('PR 9 static audit: postgres_schema.sql scopes every pg_constraint guard with conrelid and migration 006 is valid', () => {
  const schemaSql = fs.readFileSync(path.join(ROOT, 'src/db/postgres_schema.sql'), 'utf8');
  const unscopedGuards = [];
  const overlongConnames = [];
  const unsafeConstraintGuards = [];
  const lines = schemaSql.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (/FROM\s+pg_constraint\s+WHERE\s+conname\s*=/i.test(lines[i]) && !/conrelid/i.test(lines[i])) {
      unscopedGuards.push(`line ${i + 1}: ${lines[i].trim()}`);
    }
    const m = lines[i].match(/WHERE\s+conname\s*=\s*'([^']+)'/i);
    if (m && m[1].length > 63) {
      overlongConnames.push(`line ${i + 1} (${m[1].length} bytes): ${m[1]}`);
    }
    if (/ADD CONSTRAINT "[^"]+" UNIQUE /i.test(lines[i]) && !/EXCEPTION WHEN unique_violation/i.test(lines[i])) {
      unsafeConstraintGuards.push(`line ${i + 1}: unguarded UNIQUE`);
    }
    if (/ADD CONSTRAINT "[^"]+" FOREIGN KEY /i.test(lines[i]) && !/NOT VALID/i.test(lines[i])) {
      unsafeConstraintGuards.push(`line ${i + 1}: unguarded FOREIGN KEY (missing NOT VALID)`);
    }
  }
  assert.deepEqual(unscopedGuards, [], `Found unscoped pg_constraint guards in postgres_schema.sql:\n${unscopedGuards.join('\n')}`);
  assert.deepEqual(overlongConnames, [], `Found >63-byte conname guards (PostgreSQL NAMEDATALEN truncation bug):\n${overlongConnames.join('\n')}`);
  assert.deepEqual(unsafeConstraintGuards, [], `Found production-unsafe constraint guards in postgres_schema.sql:\n${unsafeConstraintGuards.join('\n')}`);

  // Enforce Phase C deduplication invariant: zero baseline table overlap between core and cw/mtr, and cw === mtr
  const baselineBySchema = { core: new Set(), cw: new Set(), mtr: new Set() };
  for (const m of schemaSql.matchAll(/CREATE TABLE IF NOT EXISTS\s+"(core|cw|mtr)"\."([^"]+)"/g)) {
    baselineBySchema[m[1]].add(m[2]);
  }
  const coreCwOverlap = [...baselineBySchema.core].filter((t) => baselineBySchema.cw.has(t));
  const coreMtrOverlap = [...baselineBySchema.core].filter((t) => baselineBySchema.mtr.has(t));
  assert.deepEqual(coreCwOverlap, [], `Unexpected core/cw baseline table overlap: ${coreCwOverlap.join(', ')}`);
  assert.deepEqual(coreMtrOverlap, [], `Unexpected core/mtr baseline table overlap: ${coreMtrOverlap.join(', ')}`);
  assert.deepEqual([...baselineBySchema.cw].sort(), [...baselineBySchema.mtr].sort(), 'cw and mtr baseline tables must be identical');

  const { splitSql, listVersionedMigrationFiles } = require('../src/db/postgres_migrate');
  const migFiles = listVersionedMigrationFiles();
  assert.ok(
    migFiles.some((m) => m.name === '006_pr9_schema_constraints_and_parity.sql'),
    '006 migration must be registered'
  );
  assert.ok(
    migFiles.some((m) => m.name === '007_pr10_performance_indexes.sql'),
    '007 performance indexes migration must be registered'
  );
  const mig007 = fs.readFileSync(
    path.join(ROOT, 'src/db/pg_migrations/007_pr10_performance_indexes.sql'),
    'utf8'
  ).replace(/\r\n/g, '\n');
  assert.ok(splitSql(mig007).length >= 7, '007 migration must split into >= 7 SQL statements');
  assert.match(mig007, /wo_ensure_workshop_pr10_indexes/);

  const mig006 = fs.readFileSync(
    path.join(ROOT, 'src/db/pg_migrations/006_pr9_schema_constraints_and_parity.sql'),
    'utf8'
  ).replace(/\r\n/g, '\n');
  const stmts = splitSql(mig006);
  assert.ok(stmts.length >= 5, `Expected >= 5 statements in 006 migration, got ${stmts.length}`);
  assert.match(mig006, /wo_ensure_unique_constraint/);
  assert.match(mig006, /wo_ensure_fk_constraint/);
  assert.match(mig006, /wo_ensure_workshop_pr9_parity/);
  assert.match(mig006, /workshop_annual_budgets/);
  assert.match(mig006, /daily_report_snapshots/);
  assert.match(mig006, /workshops_separate/);

  // Ensure workshops.separate typo is completely eradicated from src/**/*.js
  const typoHits = [];
  for (const full of walkJs(path.join(ROOT, 'src'))) {
    const text = fs.readFileSync(full, 'utf8');
    if (text.includes('workshops.separate')) {
      typoHits.push(path.relative(ROOT, full).replace(/\\/g, '/'));
    }
  }
  assert.deepEqual(typoHits, [], `Found workshops.separate typo in: ${typoHits.join(', ')}`);

  // Ensure workshopBudgetPostgres no longer executes runtime CREATE TABLE DDL
  const budgetSrc = fs.readFileSync(path.join(ROOT, 'src/db/repos/workshopBudgetPostgres.js'), 'utf8');
  assert.doesNotMatch(budgetSrc, /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS/i);
});

test('PR 9 static audit: legacy SQLite schemas/migrations/scripts removed while cutover tooling & shims remain intact', () => {
  const mustBeRemoved = [
    'src/db/schema.sql',
    'src/db/core_schema.sql',
    'src/db/ws_schema.sql',
    'src/db/fuel_schema.sql',
    'src/db/migrations/unique_part_numbers.js',
    'src/migrate',
    'src/import',
    'scripts/generate-pg-schema.js',
    'deploy/vps-cutover.sh',
    'test/hydraulic/helpers/appHarness.js',
  ];
  for (const rel of mustBeRemoved) {
    assert.equal(fs.existsSync(path.join(ROOT, rel)), false, `${rel} must be deleted`);
  }

  const mustBePreserved = [
    'scripts/migrate-sqlite-to-pg.js',
    'scripts/verify-pg-cutover.js',
    'scripts/split_database.js',
    'deploy/pg-cutover.sh',
    'docs/POSTGRES_CUTOVER_RUNBOOK.md',
    'src/db/index.js',
    'src/db/multidb.js',
  ];
  for (const rel of mustBePreserved) {
    assert.equal(fs.existsSync(path.join(ROOT, rel)), true, `${rel} must be preserved`);
  }

  // Verify migrate-sqlite-to-pg.js still works standalone after inlining pgType/isBooleanColumn
  const migrator = require('../scripts/migrate-sqlite-to-pg');
  assert.equal(typeof migrator.pgType, 'function');
  assert.equal(typeof migrator.isBooleanColumn, 'function');
  assert.equal(typeof migrator.createTableSql, 'function');
  assert.equal(migrator.pgType('INTEGER'), 'BIGINT');
  assert.equal(migrator.pgType('REAL'), 'NUMERIC(18,6)');
  assert.equal(migrator.isBooleanColumn('active', { type: 'INTEGER' }), true);
  assert.equal(migrator.isBooleanColumn('created_by', { type: 'INTEGER' }), false);
});

test('PR 9 static audit: ported PostgreSQL modules load cleanly offline', () => {
  const modules = [
    '../src/lib/running_charts',
    '../src/lib/running_charts_resolver',
    '../src/lib/running_charts_sync',
    '../src/lib/billing/date_intervals',
    '../src/lib/fuel/v2_helpers',
    '../src/lib/fuel/async_operations',
    '../src/lib/fuel/async_transport',
    '../src/lib/idempotency',
    '../src/lib/asset_merge_pg',
    '../src/db/repos/vehicleDocumentsPostgres',
    '../src/db/repos/reportsExtrasPostgres',
    '../src/db/repos/batchB2Postgres',
  ];
  for (const modPath of modules) {
    const loaded = require(modPath);
    assert.ok(loaded && typeof loaded === 'object', `${modPath} must export an object`);
  }

  const rc = require('../src/lib/running_charts');
  assert.equal(typeof rc.previewWorkbook, 'function');
  assert.equal(typeof rc.commitImport, 'function');
  assert.equal(typeof rc.reconcileMonthAsync, 'function');

  const vd = require('../src/db/repos/vehicleDocumentsPostgres');
  assert.equal(typeof vd.getAssetComplianceMap, 'function');
  assert.equal(typeof vd.getVehicleDocumentsAsync, 'function');
  assert.equal(typeof vd.evaluateErlChecklistAsync, 'function');
});

// ===========================================================================
// 2. Live PostgreSQL 16+ Regression Tests
// ===========================================================================

test('PR 9 live PostgreSQL 16: migration 006 restores workshop UNIQUE/FK constraints, workshop_annual_budgets, and dynamic workshop parity', {
  skip: isPgLive ? false : 'Set DATABASE_URL to disposable PostgreSQL 16',
}, async (t) => {
  const { runtimeDb, coreDb, closeRuntimeDb } = require('../src/db/runtime');
  const { migratePostgres, ensureWorkshopSchema } = require('../src/db/postgres_migrate');

  t.after(async () => {
    try {
      await runtimeDb().query('DROP SCHEMA IF EXISTS pr9_test_ws CASCADE');
    } catch (_) {}
    await closeRuntimeDb();
  });

  const db = runtimeDb();
  const first = await migratePostgres(db);
  const second = await migratePostgres(db);
  assert.equal(first.version, second.version);

  // Verify cw & mtr have workshop_annual_budgets + restored UNIQUE & FK constraints
  for (const schema of ['cw', 'mtr']) {
    const budgetTable = await db.get(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = ? AND table_name = 'workshop_annual_budgets'`,
      [schema]
    );
    assert.ok(budgetTable, `${schema}.workshop_annual_budgets must exist`);

    const constraints = await db.all(
      `SELECT c.contype, COUNT(*)::int AS cnt
         FROM pg_constraint c
         JOIN pg_class r ON r.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = r.relnamespace
        WHERE n.nspname = ? AND c.contype IN ('u', 'f')
        GROUP BY c.contype`,
      [schema]
    );
    const byType = Object.fromEntries(constraints.map((r) => [r.contype, Number(r.cnt)]));
    assert.ok((byType.u || 0) >= 5, `${schema} must have restored UNIQUE constraints (got ${byType.u || 0})`);
    assert.ok((byType.f || 0) >= 10, `${schema} must have restored FOREIGN KEY constraints (got ${byType.f || 0})`);

    const snapUq = await db.get(
      `SELECT c.conname
         FROM pg_constraint c
         JOIN pg_class r ON r.oid = c.conrelid
         JOIN pg_namespace n ON n.oid = r.relnamespace
        WHERE n.nspname = ? AND r.relname = 'daily_report_snapshots' AND c.contype = 'u'`,
      [schema]
    );
    assert.ok(snapUq, `${schema}.daily_report_snapshots must have a UNIQUE constraint for ON CONFLICT upserts`);
  }

  // Dynamic workshop provisioning must also receive PR 9 parity constraints & workshop_annual_budgets
  await ensureWorkshopSchema(db, 'pr9_test_ws');
  const dynBudget = await db.get(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'pr9_test_ws' AND table_name = 'workshop_annual_budgets'`
  );
  assert.ok(dynBudget, 'ensureWorkshopSchema must provision workshop_annual_budgets');
  const dynSnapUq = await db.get(
    `SELECT c.conname
       FROM pg_constraint c
       JOIN pg_class r ON r.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = r.relnamespace
      WHERE n.nspname = 'pr9_test_ws' AND r.relname = 'daily_report_snapshots' AND c.contype = 'u'`
  );
  assert.ok(dynSnapUq, 'ensureWorkshopSchema must attach daily_report_snapshots UNIQUE constraint');

  // Verify PR 10 performance indexes exist across core, cw, mtr, and dynamically provisioned workshop schemas
  const coreIdxRows = await db.all(
    `SELECT indexname FROM pg_indexes
      WHERE schemaname = 'core'
        AND indexname IN (
          'idx_asset_aliases_pending_queue',
          'idx_fleet_rental_rates_asset_updated',
          'idx_fleet_rental_rates_category',
          'idx_meter_readings_asset_date_id',
          'idx_vdocs_missing_required'
        )`
  );
  assert.equal(coreIdxRows.length, 5, 'all 5 core PR 10 performance indexes must exist');

  for (const wsSchema of ['cw', 'mtr', 'pr9_test_ws']) {
    const wsIdxRows = await db.all(
      `SELECT indexname FROM pg_indexes
        WHERE schemaname = ?
          AND indexname IN (
            'idx_tbi_mrn_line_id',
            'idx_tbi_issue_date',
            'idx_tbi_project_id',
            'idx_tbi_job_id',
            'idx_tbi_source_request'
          )`,
      [wsSchema]
    );
    assert.equal(wsIdxRows.length, 5, `${wsSchema} must have all 5 PR 10 workshop performance indexes`);
  }

  // Verify core.settings workshops.separate typo normalization (re-applying migration 006 idempotently)
  await coreDb().run("INSERT INTO core.settings (key, value) VALUES ('workshops.separate', '1') ON CONFLICT (key) DO UPDATE SET value = '1'");
  await db.run("DELETE FROM public.schema_migrations WHERE version = 'pg-migration:006_pr9_schema_constraints_and_parity.sql'");
  await migratePostgres(db);
  const oldKey = await coreDb().get("SELECT value FROM core.settings WHERE key = 'workshops.separate'");
  const newKey = await coreDb().get("SELECT value FROM core.settings WHERE key = 'workshops_separate'");
  assert.equal(oldKey, undefined, 'workshops.separate typo key must be migrated away');
  assert.ok(newKey, 'workshops_separate canonical key must exist after migration 006');
});

test('PR 9 live PostgreSQL 16: daily snapshots, annual budgets, vehicle compliance map, hiring revenue, and running charts run pure PG', {
  skip: isPgLive ? false : 'Set DATABASE_URL to disposable PostgreSQL 16',
}, async (t) => {
  const { runtimeDb, coreDb, closeRuntimeDb } = require('../src/db/runtime');
  const { migratePostgres } = require('../src/db/postgres_migrate');
  const { seedPostgres } = require('../src/db/seed');
  const reportsExtras = require('../src/db/repos/reportsExtrasPostgres');
  const vehicleDocs = require('../src/db/repos/vehicleDocumentsPostgres');
  const runningCharts = require('../src/lib/running_charts');

  t.after(async () => {
    await closeRuntimeDb();
  });

  await migratePostgres(runtimeDb());
  await seedPostgres();

  let cwWorkshop = await coreDb().get("SELECT id FROM core.workshops WHERE UPPER(code) = 'CW' AND COALESCE(active, TRUE) = TRUE ORDER BY id LIMIT 1");
  if (!cwWorkshop) {
    const ins = await coreDb().run(
      "INSERT INTO core.workshops (code, name, is_default, active) VALUES ('CW', 'Central Workshop', TRUE, TRUE)",
      [],
      { returning: 'id' }
    );
    cwWorkshop = { id: Number(ins.lastInsertRowid) };
  }
  const wsId = Number(cwWorkshop.id);

  const admin = await coreDb().get('SELECT id, username FROM core.users WHERE username = ?', ['admin']);
  const adminReq = {
    user: { id: admin ? Number(admin.id) : 1, username: 'admin', role: 'admin', roles: ['admin'], workshop_id: wsId, activeWorkshopId: wsId },
    query: {},
    body: { date: '2026-12-26', workshop_id: wsId },
  };

  // 1. Idempotent saveDailySnapshotPg upsert (requires restored UNIQUE constraint on cw.daily_report_snapshots)
  const snap1 = await reportsExtras.saveDailySnapshotPg(adminReq, 'ongoing_jobs');
  const snap2 = await reportsExtras.saveDailySnapshotPg(adminReq, 'ongoing_jobs');
  assert.equal(snap1.ok, true);
  assert.equal(snap2.ok, true);

  // 2. Idempotent saveWorkshopBudgetPlanPg upsert into versioned cw.workshop_annual_budgets
  const b1 = await reportsExtras.saveWorkshopBudgetPlanPg(adminReq, { base_year: 2026, target_year: 2027, notes: 'PR 9 test pass 1' });
  const b2 = await reportsExtras.saveWorkshopBudgetPlanPg(adminReq, { base_year: 2026, target_year: 2027, notes: 'PR 9 test pass 2' });
  assert.equal(b1.ok, true);
  assert.equal(b2.ok, true);
  assert.equal(b2.budget_year, 2027);

  // 3. vehicleDocumentsPostgres.getAssetComplianceMap
  const comp = await vehicleDocs.getAssetComplianceMap({ assetIds: [1], today: '2026-12-26' });
  assert.equal(comp.as_of, '2026-12-26');
  assert.equal(typeof comp.by_asset_id, 'object');

  // 4. Canonical core.vehicle_hiring_revenue query
  const hireRev = await coreDb().get('SELECT COUNT(*)::int AS c FROM core.vehicle_hiring_revenue');
  assert.equal(typeof Number(hireRev.c), 'number');

  // 5. Async PostgreSQL running_charts.previewWorkbook with an in-memory workbook buffer
  const wb = xlsx.utils.book_new();
  xlsx.utils.book_append_sheet(wb, xlsx.utils.aoa_to_sheet([
    ['DAILY RUNNING CHART - DEC 2026'],
    ['Date', 'Start', 'End', 'Fuel'],
  ]), 'Sheet1');
  const buf = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const preview = await runningCharts.previewWorkbook({
    buffer: buf,
    filename: 'pr9_probe.xlsx',
    projectId: null,
    yearMonthOverride: '2026-12',
  });
  assert.ok(preview && typeof preview === 'object');
  assert.equal(preview.filename, 'pr9_probe.xlsx');
  assert.equal(preview.year_month, '2026-12');
  assert.ok(typeof preview.file_sha256 === 'string' && preview.file_sha256.length === 64);
});
