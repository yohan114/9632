'use strict';

/**
 * PR 5D Disaster Recovery Backups, Off-Site Sync & Scheduler Hygiene Suite
 * (`fix/dr-backups-and-scheduler-hygiene`)
 *
 * Part A (Offline Unit & Static Guardrails — zero DB required, runs in `test:unit` & `npm test`):
 *   1. Static & packaging guardrails: package.json registration, zero new SQL migrations beyond 009,
 *      `public/app.js` intact, zero SQLite runtime imports, `deploy/workshopone-verify.service` unified
 *      paths, `deploy/workshopone-verify.timer` weekly alignment, `deploy/workshopone-offsite-sync.*`
 *      templates, and `scripts/offsite-rclone-sync.sh` syntax/safety hygiene.
 *   2. Offline unit: `security_audit_pg.buildPgBackupSummary()` and `backup_status.summary()` honor
 *      the 8-day (192h) verify window aligned with weekly `workshopone-verify.timer` (5-day verify = OK,
 *      9-day verify = overdue, custom `verifyMaxAgeHours` respected).
 *   3. Offline unit: `pg_schedulers.startPgSchedulers()` decouples `pg:daily_reports` from
 *      `backupIntervalMinutes` (enabled even when `backupIntervalMinutes=0`; independently toggleable).
 *   4. Offline integration (when `bash` is available): `bash -n scripts/offsite-rclone-sync.sh` +
 *      `--dry-run` execution with mocked `RCLONE_BIN` validating PGDMP header, SHA-256 verification,
 *      encrypted-only key filtering, and non-zero exit when `RCLONE_REMOTE` is missing.
 *
 * Part B (Live PostgreSQL 16 Integration — gated on `DATABASE_URL`):
 *   5. Live PostgreSQL `startPgSchedulers` runs `pg:daily_reports` under real `pg_try_advisory_lock`
 *      with `backupIntervalMinutes=0`, persists `daily_report_snapshots`, and `getSecurityPosturePg()`
 *      marks `pg_backup_verified` OK for a 5-day-old verified dump.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function findBashBin() {
  const candidates = process.platform === 'win32'
    ? ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe', 'bash']
    : ['bash'];
  for (const bin of candidates) {
    const res = spawnSync(bin, ['--version'], { stdio: 'ignore' });
    if (res && res.status === 0) return bin;
  }
  return null;
}

// ===========================================================================
// Part A: Offline Unit & Static Guardrails (Zero DB)
// ===========================================================================

test('PR 5D static guardrails: scripts, zero migrations, unified verify unit, timer alignment, and offsite rclone templates', () => {
  const pkg = JSON.parse(readText('package.json'));
  for (const scriptName of ['test', 'test:unit', 'test:pg']) {
    assert.match(
      String(pkg.scripts[scriptName] || ''),
      /test\/dr_backups_and_schedulers_phase5d\.test\.js/,
      `package.json scripts.${scriptName} must register test/dr_backups_and_schedulers_phase5d.test.js`
    );
  }

  // Zero new SQL migrations beyond 009
  const migFiles = fs.readdirSync(path.join(ROOT, 'src', 'db', 'pg_migrations'))
    .filter((f) => f.endsWith('.sql'))
    .sort();
  assert.equal(migFiles[migFiles.length - 1], '009_canonical_costing_constraints.sql');

  // Never delete public/app.js
  assert.ok(fs.existsSync(path.join(ROOT, 'public', 'app.js')), 'public/app.js must remain intact');

  // Zero SQLite runtime imports in modified backend modules
  for (const rel of [
    'src/config.js',
    'src/lib/backup_status.js',
    'src/lib/security_audit_pg.js',
    'src/lib/pg_schedulers.js',
  ]) {
    const src = readText(rel);
    assert.doesNotMatch(src, /better-sqlite3|sqlite3/i, `${rel} must not import SQLite`);
  }

  // 1. deploy/workshopone-verify.service points cleanly to /opt/workshopone-unified/app (zero stale /opt/workshopone/app)
  const verifySvc = readText('deploy/workshopone-verify.service');
  assert.doesNotMatch(verifySvc, /\/opt\/workshopone\/app\b/, 'workshopone-verify.service must not contain stale /opt/workshopone/app paths');
  assert.match(verifySvc, /After=workshopone-unified\.service postgresql\.service/);
  assert.match(verifySvc, /WorkingDirectory=\/opt\/workshopone-unified\/app/);
  assert.match(verifySvc, /EnvironmentFile=-\/opt\/workshopone-unified\/app\/\.env/);
  assert.match(verifySvc, /ExecStart=\/usr\/bin\/node \/opt\/workshopone-unified\/app\/scripts\/restore\.js --verify --latest/);

  // 2. deploy/workshopone-verify.timer documents 192h (8-day) alignment
  const verifyTimer = readText('deploy/workshopone-verify.timer');
  assert.match(verifyTimer, /OnCalendar=Sun \*-\*-\* 02:30:00/);
  assert.match(verifyTimer, /Persistent=true/);
  assert.match(verifyTimer, /BACKUP_VERIFY_MAX_AGE_HOURS=192/);

  // 3. security_audit_pg.js no longer uses hardcoded 48h window
  const secPgSrc = readText('src/lib/security_audit_pg.js');
  assert.doesNotMatch(secPgSrc, /48\s*\*\s*60\s*\*\s*60\s*\*\s*1000/, 'security_audit_pg.js must not hardcode 48h verify window');
  assert.match(secPgSrc, /DEFAULT_VERIFY_MAX_AGE_HOURS\s*=\s*8\s*\*\s*24/);

  // 4. Off-site rclone DR script & systemd templates
  const syncSh = readText('scripts/offsite-rclone-sync.sh');
  assert.equal(syncSh.includes('\r'), false, 'scripts/offsite-rclone-sync.sh must use LF line endings');
  assert.match(syncSh, /^#!\/usr\/bin\/env bash/);
  assert.match(syncSh, /set -Eeuo pipefail/);
  assert.match(syncSh, /--dry-run/);
  assert.match(syncSh, /PGDMP/);
  assert.match(syncSh, /sha256sum -c/);
  assert.match(syncSh, /--exclude '\.env'/);
  assert.match(syncSh, /--exclude '\*\.key'/);
  assert.match(syncSh, /--include '\*\.age'/);

  const syncSvc = readText('deploy/workshopone-offsite-sync.service');
  assert.match(syncSvc, /WorkingDirectory=\/opt\/workshopone-unified\/app/);
  assert.match(syncSvc, /EnvironmentFile=-\/opt\/workshopone-unified\/app\/\.env/);
  assert.match(syncSvc, /scripts\/offsite-rclone-sync\.sh/);

  const syncTimer = readText('deploy/workshopone-offsite-sync.timer');
  assert.match(syncTimer, /OnCalendar=/);
  assert.match(syncTimer, /Persistent=true/);
});

test('PR 5D unit: security_audit_pg & backup_status align verify window with weekly 8-day (192h) cadence', () => {
  const secPg = require('../src/lib/security_audit_pg');
  const backupStatus = require('../src/lib/backup_status');

  assert.equal(secPg.DEFAULT_VERIFY_MAX_AGE_HOURS, 192);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-p5d-verify-'));
  try {
    const dumpName = 'workshopone-pg-2026-12-30T02-30-00Z.dump';
    const dumpPath = path.join(tmpDir, dumpName);
    fs.writeFileSync(dumpPath, Buffer.concat([Buffer.from('PGDMP\x01\x0e'), Buffer.from('verified-pg-dump')]));
    fs.writeFileSync(`${dumpPath}.manifest.json`, JSON.stringify({ has_users: true, verified_toc: true }));

    const now = Date.now();
    const fiveDaysAgo = new Date(now - 5 * 24 * 60 * 60 * 1000).toISOString();
    fs.writeFileSync(
      path.join(tmpDir, 'backup-status.json'),
      JSON.stringify({
        snapshot: { ok: true, client: 'postgres', file: dumpName, hasUsers: true, at: new Date(now - 30 * 60 * 1000).toISOString() },
        verify: { ok: true, client: 'postgres', snapshot: dumpName, at: fiveDaysAgo },
      }, null, 2)
    );

    // 5 days old (120h) MUST pass under default 8-day (192h) weekly verify window!
    const sum5d = secPg.buildPgBackupSummary(tmpDir, { nowMs: now });
    assert.equal(sum5d.verify_max_age_hours, 192);
    assert.equal(sum5d.verify_overdue, false, '5-day-old passing verify must NOT be flagged overdue under weekly timer');
    assert.equal(sum5d.ok, true);

    const bStatus5d = backupStatus.summary(tmpDir);
    assert.equal(bStatus5d.verify_overdue, false);
    assert.equal(bStatus5d.verify_max_age_hours, 192);
    assert.equal(bStatus5d.ok, true);

    // Tighter daily override (36h) catches a 5-day-old verify as overdue
    const sumDaily = secPg.buildPgBackupSummary(tmpDir, { nowMs: now, verifyMaxAgeHours: 36 });
    assert.equal(sumDaily.verify_max_age_hours, 36);
    assert.equal(sumDaily.verify_overdue, true);
    assert.equal(sumDaily.ok, false);

    // 9 days old (216h > 192h) IS overdue under default weekly window
    const nineDaysAgo = new Date(now - 9 * 24 * 60 * 60 * 1000).toISOString();
    fs.writeFileSync(
      path.join(tmpDir, 'backup-status.json'),
      JSON.stringify({
        snapshot: { ok: true, client: 'postgres', file: dumpName, hasUsers: true, at: new Date(now - 30 * 60 * 1000).toISOString() },
        verify: { ok: true, client: 'postgres', snapshot: dumpName, at: nineDaysAgo },
      }, null, 2)
    );
    const sum9d = secPg.buildPgBackupSummary(tmpDir, { nowMs: now });
    assert.equal(sum9d.verify_overdue, true, '9-day-old verify must be flagged overdue');
    assert.equal(sum9d.ok, false);

    const bStatus9d = backupStatus.summary(tmpDir);
    assert.equal(bStatus9d.verify_overdue, true);
    assert.equal(bStatus9d.ok, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('PR 5D unit: pg:daily_reports scheduler is decoupled from backupIntervalMinutes', () => {
  const pgSchedulers = require('../src/lib/pg_schedulers');
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  try {
    // Case 1: BACKUP_INTERVAL_MINUTES=0 -> pg:backup disabled, pg:daily_reports still ENABLED on its own schedule!
    const h1 = pgSchedulers.startPgSchedulers({
      backupIntervalMinutes: 0,
      dailyReportsIntervalMinutes: 45,
      allowInTest: true,
      runDailyReportsOnStart: false,
    });
    try {
      const st1 = h1.status();
      assert.equal(st1['pg:backup'].enabled, false);
      assert.equal(st1['pg:daily_reports'].enabled, true);
      assert.equal(st1['pg:daily_reports'].intervalMs, 45 * 60 * 1000);
    } finally {
      h1.stop();
    }

    // Case 2: BACKUP_INTERVAL_MINUTES=30, DAILY_REPORTS_INTERVAL_MINUTES=0 -> pg:backup enabled, pg:daily_reports disabled
    const h2 = pgSchedulers.startPgSchedulers({
      backupIntervalMinutes: 30,
      dailyReportsIntervalMinutes: 0,
      allowInTest: true,
      runDailyReportsOnStart: false,
    });
    try {
      const st2 = h2.status();
      assert.equal(st2['pg:backup'].enabled, true);
      assert.equal(st2['pg:backup'].intervalMs, 30 * 60 * 1000);
      assert.equal(st2['pg:daily_reports'].enabled, false);
    } finally {
      h2.stop();
    }
  } finally {
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
  }
});

test('PR 5D shell guardrail: offsite-rclone-sync.sh passes bash -n and executes --dry-run cleanly with mocked rclone', (t) => {
  const bashBin = findBashBin();
  if (!bashBin) {
    t.skip('bash is not available in PATH');
    return;
  }

  const scriptPath = path.join(ROOT, 'scripts', 'offsite-rclone-sync.sh');
  // 1. Strict bash syntax check
  execFileSync(bashBin, ['-n', scriptPath], { encoding: 'utf8' });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-p5d-rclone-'));
  try {
    const bkpDir = path.join(tmp, 'backups');
    const upDir = path.join(tmp, 'uploads');
    const keyDir = path.join(tmp, 'keys');
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(bkpDir, { recursive: true });
    fs.mkdirSync(upDir, { recursive: true });
    fs.mkdirSync(keyDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    const dumpName = 'workshopone-pg-2027-01-02T03-00-00Z.dump';
    const dumpPath = path.join(bkpDir, dumpName);
    const payload = Buffer.concat([Buffer.from('PGDMP\x01\x0e'), Buffer.from('dr-test-archive-bytes-1234567890')]);
    fs.writeFileSync(dumpPath, payload);
    const sha = crypto.createHash('sha256').update(payload).digest('hex');
    fs.writeFileSync(`${dumpPath}.sha256`, `${sha}  ${dumpName}\n`, 'utf8');
    fs.writeFileSync(`${dumpPath}.manifest.json`, JSON.stringify({ file: dumpName, sha256: sha }), 'utf8');
    fs.writeFileSync(path.join(bkpDir, 'backup-status.json'), JSON.stringify({ verify: { ok: true } }), 'utf8');
    fs.writeFileSync(path.join(upDir, 'sample.txt'), 'upload');
    fs.writeFileSync(path.join(keyDir, 'keys.tar.age'), 'encrypted-key-bundle');

    const logFile = path.join(tmp, 'rclone-calls.log');
    const fakeRclone = path.join(binDir, 'fake-rclone.sh');
    fs.writeFileSync(fakeRclone, '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "$FAKE_RCLONE_LOG"\n', 'utf8');
    try { fs.chmodSync(fakeRclone, 0o755); } catch (_) {}

    const toPosix = (p) => (process.platform === 'win32'
      ? '/' + p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => d.toLowerCase())
      : p);

    // 2. Missing RCLONE_REMOTE must fail with non-zero exit
    const noRemote = spawnSync(bashBin, [toPosix(scriptPath), '--dry-run'], {
      env: {
        ...process.env,
        ENV_FILE: toPosix(path.join(tmp, 'nonexistent.env')),
        RCLONE_REMOTE: '',
        RCLONE_BIN: toPosix(fakeRclone),
        BACKUP_DIR: toPosix(bkpDir),
      },
      encoding: 'utf8',
    });
    assert.notEqual(noRemote.status, 0, 'offsite-rclone-sync.sh must fail when RCLONE_REMOTE is empty');

    // 3. Valid --dry-run runs cleanly and records postgres, uploads, and encrypted keys transfers with --dry-run
    const okRun = spawnSync(bashBin, [toPosix(scriptPath), '--dry-run'], {
      env: {
        ...process.env,
        ENV_FILE: toPosix(path.join(tmp, 'nonexistent.env')),
        RCLONE_REMOTE: 'b2:workshopone-dr/prod',
        RCLONE_BIN: toPosix(fakeRclone),
        BACKUP_DIR: toPosix(bkpDir),
        UPLOAD_DIR: toPosix(upDir),
        KEY_BACKUP_DIR: toPosix(keyDir),
        FAKE_RCLONE_LOG: toPosix(logFile),
      },
      encoding: 'utf8',
    });
    assert.equal(okRun.status, 0, `offsite-rclone-sync.sh --dry-run failed: ${okRun.stderr}\n${okRun.stdout}`);

    const lines = fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/);
    assert.equal(lines.length, 3, `Expected 3 rclone copy calls (postgres, uploads, keys), got: ${JSON.stringify(lines)}`);
    assert.match(lines[0], /b2:workshopone-dr\/prod\/postgres/);
    assert.match(lines[0], /--dry-run/);
    assert.match(lines[0], new RegExp(dumpName.replace(/\./g, '\\.')));
    assert.match(lines[1], /b2:workshopone-dr\/prod\/uploads/);
    assert.match(lines[1], /--dry-run/);
    assert.match(lines[2], /b2:workshopone-dr\/prod\/keys/);
    assert.match(lines[2], /--include \*\.age/);
    assert.match(lines[2], /--exclude \.env/);
    assert.match(lines[2], /--exclude \*\.key/);
    assert.match(lines[2], /--dry-run/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ===========================================================================
// Part B: Live PostgreSQL 16 Integration (Gated on DATABASE_URL)
// ===========================================================================

const hasLivePg = Boolean(process.env.DATABASE_URL && /^postgres(ql)?:\/\//i.test(process.env.DATABASE_URL));

test('PR 5D live PostgreSQL 16: decoupled pg:daily_reports runs under advisory lock with backupIntervalMinutes=0 and security posture honors 8-day verify window', {
  skip: !hasLivePg && 'DATABASE_URL is not set',
}, async (t) => {
  process.env.DB_CLIENT = 'postgres';
  const { migratePostgres } = require('../src/db/postgres_migrate');
  const { coreDb, closeRuntimeDb } = require('../src/db/runtime');
  const pgSchedulers = require('../src/lib/pg_schedulers');
  const secPg = require('../src/lib/security_audit_pg');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-p5d-pg-'));
  let handle = null;
  let createdWorkshopId = null;
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';

  const db = coreDb();
  t.after(async () => {
    try {
      if (handle) handle.stop();
      if (createdWorkshopId) {
        await db.run('DELETE FROM cw.daily_report_snapshots WHERE workshop_id = ?', [createdWorkshopId]).catch(() => {});
        await db.run('DELETE FROM core.workshops WHERE id = ?', [createdWorkshopId]).catch(() => {});
      }
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } finally {
      await closeRuntimeDb().catch(() => {});
    }
  });

  await migratePostgres(db);

  // Ensure at least one active CW workshop exists on a clean-room migrated DB
  const existingWs = await db.get('SELECT id FROM core.workshops WHERE active IS TRUE ORDER BY id LIMIT 1');
  if (!existingWs) {
    const ins = await db.run(
      "INSERT INTO core.workshops (code, name, is_default, own_store, active) VALUES ('CW', 'Central Workshop', TRUE, TRUE, TRUE)",
      [],
      { returning: 'id' }
    );
    createdWorkshopId = Number(ins.lastInsertRowid);
  }

  // 1. Start schedulers with BACKUP_INTERVAL_MINUTES=0 and verify pg:daily_reports runs independently under real PG advisory lock
  handle = pgSchedulers.startPgSchedulers({
    backupIntervalMinutes: 0,
    dailyReportsIntervalMinutes: 60,
    allowInTest: true,
    runDailyReportsOnStart: false,
    adapter: db,
  });
  const stBefore = handle.status();
  assert.equal(stBefore['pg:backup'].enabled, false);
  assert.equal(stBefore['pg:daily_reports'].enabled, true);

  const runRes = await handle.runJob('pg:daily_reports', () => pgSchedulers.runDailyReportSnapshotsPg({ core: db }));
  assert.equal(runRes.skipped, false);
  assert.ok(runRes.value && runRes.value.savedCount >= 2, `Expected >= 2 daily report snapshots, got ${JSON.stringify(runRes)}`);
  assert.equal(handle.status()['pg:daily_reports'].lastOk, true);

  // 2. Security posture check against live PG with a 5-day-old passing verify passes `pg_backup_verified`
  const dumpName = 'workshopone-pg-2027-01-01T00-00-00Z.dump';
  const dumpPath = path.join(tmpDir, dumpName);
  fs.writeFileSync(dumpPath, Buffer.concat([Buffer.from('PGDMP\x01\x0e'), Buffer.from('live-pg-check')]));
  fs.writeFileSync(`${dumpPath}.manifest.json`, JSON.stringify({ has_users: true }));
  fs.writeFileSync(
    path.join(tmpDir, 'backup-status.json'),
    JSON.stringify({
      snapshot: { ok: true, client: 'postgres', file: dumpName, hasUsers: true, at: new Date().toISOString() },
      verify: { ok: true, client: 'postgres', snapshot: dumpName, at: new Date(Date.now() - 5 * 24 * 60 * 60 * 1000).toISOString() },
    })
  );

  const posture = await secPg.getSecurityPosturePg(null, db, { backupDir: tmpDir });
  const bkpCheck = posture.checks.find((c) => c.id === 'pg_backup_verified');
  assert.ok(bkpCheck, 'Security posture must include pg_backup_verified check');
  assert.equal(bkpCheck.ok, true, `Expected pg_backup_verified ok=true for 5-day-old verified dump: ${JSON.stringify(posture.backup)}`);
  assert.equal(posture.backup.verify_overdue, false);
  assert.equal(posture.backup.verify_max_age_hours, 192);
});
