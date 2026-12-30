'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');

function cleanEnv(overrides = {}) {
  const env = { ...process.env };
  // Set empty strings so src/config.js's loadDotEnv() (`!(key in process.env)`)
  // does not bleed a developer's local .env DATABASE_URL into fail-fast tests.
  env.DATABASE_URL = '';
  env.DB_CLIENT = '';
  env.DB_PATH = '';
  env.HYDRAULIC_DB = '';
  env.HYDRAULIC_DB_PATH = '';
  env.MULTIDB = '';
  return { ...env, ...overrides };
}

test('package.json isolates better-sqlite3 out of production dependencies and requires pg', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(pkg.dependencies && pkg.dependencies.pg, 'pg must be in production dependencies');
  assert.equal(
    Object.prototype.hasOwnProperty.call(pkg.dependencies || {}, 'better-sqlite3'),
    false,
    'better-sqlite3 must NOT be in production dependencies'
  );
  assert.ok(
    pkg.devDependencies && pkg.devDependencies['better-sqlite3'],
    'better-sqlite3 should stay isolated in devDependencies for offline historical import tooling & fixtures'
  );
  assert.ok(Array.isArray(pkg.keywords) && pkg.keywords.includes('postgresql'));
  assert.equal(pkg.keywords.includes('sqlite'), false);
});

test('production runtime modules and operational CLIs contain zero better-sqlite3 imports', () => {
  const productionFiles = [
    'src/config.js',
    'src/server.js',
    'src/db/adapter.js',
    'src/db/index.js',
    'src/db/runtime.js',
    'src/db/multidb.js',
    'src/db/migrate.js',
    'src/db/postgres_migrate.js',
    'src/db/seed.js',
    'src/db/repos/hydraulicRepo.js',
    'src/hydraulic/db.js',
    'src/hydraulic/index.js',
    'src/lib/security_audit_pg.js',
    'src/lib/pg_backup.js',
    'src/lib/pg_schedulers.js',
    'src/routes/access.js',
    'src/routes/assets.js',
    'scripts/backup.js',
    'scripts/restore.js',
    'scripts/doctor.js',
    'scripts/admin.js',
  ];

  for (const rel of productionFiles) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.doesNotMatch(
      src,
      /require\s*\(\s*['"]better-sqlite3['"]\s*\)/,
      `${rel} must not require('better-sqlite3')`
    );
  }
});

test('config.assertPostgresConfig enforces mandatory PostgreSQL DATABASE_URL and rejects sqlite', () => {
  const config = require('../src/config');
  assert.equal(config.dbClient, 'postgres');

  assert.throws(
    () => config.assertPostgresConfig({}),
    /DATABASE_URL is required/i
  );
  assert.throws(
    () => config.assertPostgresConfig({ DB_CLIENT: 'sqlite', DATABASE_URL: 'postgresql://u:p@localhost:5432/db' }),
    /PostgreSQL 16\+ only.*DB_CLIENT="sqlite"/i
  );
  assert.throws(
    () => config.assertPostgresConfig({ DATABASE_URL: 'sqlite://./data/test.db' }),
    /Invalid DATABASE_URL/i
  );
  assert.equal(
    config.assertPostgresConfig({ DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/workshopone' }),
    'postgresql://u:p@127.0.0.1:5432/workshopone'
  );
  assert.equal(
    config.assertPostgresConfig({ DB_CLIENT: 'postgres', DATABASE_URL: 'postgres://u:p@127.0.0.1:5432/workshopone' }),
    'postgres://u:p@127.0.0.1:5432/workshopone'
  );
});

test('retired SQLite shims (src/db/index.js & src/db/multidb.js) fail cleanly with PostgreSQL-only errors', () => {
  const dbIndex = require('../src/db/index');
  const multidb = require('../src/db/multidb');
  const adapter = require('../src/db/adapter');

  assert.equal(adapter.clientName, 'postgres');
  assert.equal(dbIndex.db, null);
  assert.equal(dbIndex.rawDb, null);
  assert.equal(multidb.isMultiDb(), false);
  assert.deepEqual(multidb.listWorkshopDatabases(), []);

  for (const fn of ['get', 'all', 'run', 'tx']) {
    assert.throws(() => dbIndex[fn]('SELECT 1'), /PostgreSQL 16\+ only/i);
  }
  assert.throws(() => multidb.getWorkshopDb(1), /Legacy SQLite multidb\.getWorkshopDb\(\) has been removed/i);
  assert.throws(() => multidb.createWorkshopDatabase({}, {}), /Legacy SQLite multidb\.createWorkshopDatabase\(\) has been removed/i);

  // multidbMiddleware remains a harmless no-op passthrough if any legacy test mounts it
  let called = false;
  multidb.multidbMiddleware({}, {}, () => { called = true; });
  assert.equal(called, true);
});

test('server and operational CLIs fail fast when DATABASE_URL is missing or DB_CLIENT=sqlite', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-pr8-failfast-'));
  try {
    // 1. src/server.js without DATABASE_URL fails fast and opens no SQLite files
    const noUrl = spawnSync(process.execPath, [path.join(ROOT, 'src/server.js')], {
      cwd: tmp,
      env: cleanEnv(),
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.notEqual(noUrl.status, 0, 'server.js must exit non-zero when DATABASE_URL is unset');
    assert.match(noUrl.stderr + noUrl.stdout, /DATABASE_URL is required/i);
    assert.equal(fs.readdirSync(tmp).length, 0, 'fail-fast boot must not create any local SQLite files');

    // 2. src/server.js with DB_CLIENT=sqlite fails fast even if DATABASE_URL is set
    const sqliteClient = spawnSync(process.execPath, [path.join(ROOT, 'src/server.js')], {
      cwd: tmp,
      env: cleanEnv({ DB_CLIENT: 'sqlite', DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/w' }),
      encoding: 'utf8',
      timeout: 10000,
    });
    assert.notEqual(sqliteClient.status, 0, 'server.js must exit non-zero when DB_CLIENT=sqlite');
    assert.match(sqliteClient.stderr + sqliteClient.stdout, /PostgreSQL 16\+ only/i);

    // 3. Operational scripts fail fast without DATABASE_URL
    for (const rel of ['src/db/migrate.js', 'scripts/backup.js', 'scripts/restore.js', 'scripts/doctor.js', 'scripts/admin.js']) {
      const res = spawnSync(process.execPath, [path.join(ROOT, rel)], {
        cwd: tmp,
        env: cleanEnv(),
        encoding: 'utf8',
        timeout: 10000,
      });
      assert.notEqual(res.status, 0, `${rel} must fail fast without DATABASE_URL`);
      assert.match(res.stderr + res.stdout, /DATABASE_URL is required/i, `${rel} must explain DATABASE_URL requirement`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('deployment templates, .env.example, and update.sh are PostgreSQL-only', () => {
  const envEx = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
  assert.match(envEx, /^DATABASE_URL=postgresql:\/\//m);
  assert.doesNotMatch(envEx, /^DB_CLIENT=sqlite/m);
  assert.doesNotMatch(envEx, /^DB_PATH=/m);
  assert.doesNotMatch(envEx, /^HYDRAULIC_DB_PATH=/m);

  const updateSh = fs.readFileSync(path.join(ROOT, 'deploy/update.sh'), 'utf8');
  assert.match(updateSh, /DATABASE_URL/);
  assert.doesNotMatch(updateSh, /PRAGMA integrity_check/i);
  assert.doesNotMatch(updateSh, /better-sqlite3/i);

  for (const svc of ['deploy/workshopone.service', 'deploy/workshopone-unified.service']) {
    const unit = fs.readFileSync(path.join(ROOT, svc), 'utf8');
    assert.match(unit, /After=.*postgresql\.service/);
    assert.match(unit, /Environment=DB_CLIENT=postgres/);
    assert.doesNotMatch(unit, /better-sqlite3/i);
  }

  // Verify 005_pr8_runtime_column_parity.sql parses cleanly via splitSql
  const { splitSql } = require('../src/db/postgres_migrate');
  const mig005 = fs.readFileSync(path.join(ROOT, 'src/db/pg_migrations/005_pr8_runtime_column_parity.sql'), 'utf8').replace(/\r\n/g, '\n');
  const stmts = splitSql(mig005);
  assert.ok(stmts.length >= 7, `Expected >= 7 statements in 005 migration, got ${stmts.length}`);
  assert.ok(stmts.some((s) => /wo_ensure_workshop_pr8_parity/.test(s)));
  assert.ok(stmts.some((s) => /fuel_tank_transfers.*mrn_no/.test(s)));
});

test('ops scripts (offsite-pull.ps1, stage-rehearse.sh, pg-cutover.sh) and runbooks are PostgreSQL 16+ ready', () => {
  const offsitePs1 = fs.readFileSync(path.join(ROOT, 'deploy/offsite-pull.ps1'), 'utf8');
  assert.match(offsitePs1, /workshopone-pg-\*\.dump/);
  assert.match(offsitePs1, /PGDMP/);
  assert.match(offsitePs1, /\.sha256/);
  assert.match(offsitePs1, /\.manifest\.json/);
  assert.doesNotMatch(offsitePs1, /workshopone-\*\.db/);

  const stageSh = fs.readFileSync(path.join(ROOT, 'deploy/stage-rehearse.sh'), 'utf8');
  assert.match(stageSh, /pg_dump --format=custom/);
  assert.match(stageSh, /pg_restore/);
  assert.match(stageSh, /assert_distinct_pg_urls/);
  assert.match(stageSh, /DB_CLIENT=postgres/);
  assert.doesNotMatch(stageSh, /sqlite3/);
  assert.doesNotMatch(stageSh, /MULTIDB=0/);

  const cutoverSh = fs.readFileSync(path.join(ROOT, 'deploy/pg-cutover.sh'), 'utf8');
  assert.match(cutoverSh, /server_version_num/);
  assert.match(cutoverSh, /160000/);
  assert.match(cutoverSh, /migrate-sqlite-to-pg\.js/);
  assert.match(cutoverSh, /verify-pg-cutover\.js/);
  assert.match(cutoverSh, /reconcile_hydraulic_payments_pg\.js/);
  assert.match(cutoverSh, /npm ci --omit=dev|\$NPM_CMD ci --omit=dev/);
  assert.match(cutoverSh, /pre-postgres-only-migration-20261223/);
  assert.match(cutoverSh, /workshopone-verify\.timer/);

  const runbook = fs.readFileSync(path.join(ROOT, 'deploy/RUNBOOK.md'), 'utf8');
  assert.match(runbook, /PostgreSQL 16\+/);
  assert.match(runbook, /workshopone-pg-\*\.dump/);
  assert.match(runbook, /PG_VERIFY_DATABASE_URL/);
  assert.doesNotMatch(runbook, /data\/workshopone\.db/);

  const deployDoc = fs.readFileSync(path.join(ROOT, 'deploy/DEPLOY.md'), 'utf8');
  assert.match(deployDoc, /DATABASE_URL=postgresql:\/\//);
  assert.match(deployDoc, /PG_VERIFY_DATABASE_URL/);
  assert.match(deployDoc, /npm ci --omit=dev/);
  assert.doesNotMatch(deployDoc, /^DB_PATH=/m);

  const eco = fs.readFileSync(path.join(ROOT, 'ecosystem.config.js'), 'utf8');
  assert.match(eco, /DB_CLIENT:\s*'postgres'/);
  assert.doesNotMatch(eco, /SQLite/i);

  const hydDash = fs.readFileSync(path.join(ROOT, 'hydraulic-frontend/src/pages/DashboardPage.tsx'), 'utf8');
  assert.match(hydDash, /PostgreSQL 16\+/);
  assert.doesNotMatch(hydDash, /SQLite WAL/i);

  // Phase 4 decommissioned the duplicate React AdminPage.tsx in favor of canonical Access Control.
  assert.equal(fs.existsSync(path.join(ROOT, 'hydraulic-frontend/src/pages/AdminPage.tsx')), false);

  const accessJs = fs.readFileSync(path.join(ROOT, 'public/modules/access_control.js'), 'utf8');
  assert.match(accessJs, /PostgreSQL Backup, Restore Verify/i);
  assert.doesNotMatch(accessJs, /online SQLite snapshot|PRAGMA integrity_check/i);
});

test('Live PostgreSQL 16 PR 8 lock-in: pool telemetry, idempotent seed, and live /api/health', {
  skip: /^postgres(ql)?:\/\//i.test(process.env.DATABASE_URL || '') ? false : 'Set DATABASE_URL to disposable PostgreSQL 16',
}, async (t) => {
  const { runtimeDb, coreDb, closeRuntimeDb } = require('../src/db/runtime');
  const { migratePostgres } = require('../src/db/postgres_migrate');
  const { seedPostgres } = require('../src/db/seed');

  t.after(async () => {
    await closeRuntimeDb();
  });

  const db = runtimeDb();
  assert.equal(db.client, 'postgres');
  assert.ok(db.pool, 'PostgreSQL adapter must expose live pg.Pool for advisory locks and /api/health');
  assert.ok(coreDb().pool, 'scoped coreDb() must preserve live pg.Pool reference');

  await migratePostgres(db);
  await seedPostgres();

  const admin = await coreDb().get('SELECT id, username FROM core.users WHERE username = ?', ['admin']);
  assert.ok(admin && admin.username === 'admin', 'seedPostgres must ensure starter admin account exists');
});
