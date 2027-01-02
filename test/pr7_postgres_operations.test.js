'use strict';

/**
 * PR 7: PostgreSQL Operations (Backups, Restore Verify, /api/health, Advisory-Locked Schedulers, Ops Scripts)
 *
 * Covers:
 *  1. `pg_backup.js`: `snapshotPg` (custom dump + SHA-256 + manifest + mirror + status),
 *     `verifyPgBackup` (checksum pass/fail, PGDMP header check, TOC verify, live-URL guard),
 *     `restorePgBackup` (`--yes` safeguard, pre-verify, `--single-transaction`),
 *     `prunePgTiered` (recent + daily + weekly + monthly retention, sidecar cleanup, manual protection).
 *  2. `pg_schedulers.js`: `withPgAdvisoryLock` (same-client lock/unlock & multi-instance skip),
 *     `reconcilePendingAliasesPg`, `syncCeypetcoPricesPg` (manual override preservation),
 *     `runVehicleDocReminderCheckPg` (promotion + Colombo reminders), `runDailyReportSnapshotsPg`.
 *  3. Ops scripts & deployment verification (`deploy/update.sh`, `deploy/workshopone-verify.service`,
 *     `scripts/pg-backup-restore.sh`, `scripts/doctor.js`, `scripts/admin.js`, `src/server.js`).
 *  4. Live PostgreSQL 16 integration block (gated on `DATABASE_URL`): real two-connection
 *     `pg_try_advisory_lock` mutual exclusion + live PG scheduler execution.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const pgBackup = require('../src/lib/pg_backup');
const backupStatus = require('../src/lib/backup_status');
const pgSchedulers = require('../src/lib/pg_schedulers');

function makeTempDir(prefix = 'wo-pr7-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakePgDumpExec() {
  const calls = [];
  const fakeToc = [
    '; Archive created at 2026-12-26',
    '1; 2615 16384 SCHEMA - core postgres',
    '2; 2615 16385 SCHEMA - cw postgres',
    '3; 2615 16386 SCHEMA - hydraulic postgres',
    '100; 0 16400 TABLE DATA core users postgres',
    '101; 0 16401 TABLE DATA hydraulic Invoices postgres',
  ].join('\n');

  const execFileImpl = async (bin, args, opts = {}) => {
    calls.push({ bin, args, opts });
    if (bin === 'pg_dump') {
      const fileArg = args.find((a) => a.startsWith('--file='));
      assert.ok(fileArg, 'pg_dump must receive --file=<path>');
      assert.equal(args.some((a) => /postgres(?:ql)?:\/\//i.test(a)), false, 'pg_dump argv must not contain connection URL/credentials');
      assert.ok(opts && opts.env && opts.env.PGDATABASE, 'pg_dump must receive PGDATABASE via env');
      const outFile = fileArg.slice('--file='.length);
      fs.writeFileSync(outFile, Buffer.concat([Buffer.from('PGDMP\x01\x0e\x00\x04\x08'), Buffer.from('mock-custom-pg-archive-payload')]));
      return { stdout: '', stderr: '' };
    }
    if (bin === 'pg_restore' && args.includes('--list')) {
      return { stdout: fakeToc, stderr: '' };
    }
    if (bin === 'pg_restore') {
      assert.equal(args.some((a) => /postgres(?:ql)?:\/\//i.test(a)), false, 'pg_restore argv must not contain connection URL/credentials');
      assert.ok(opts && opts.env && opts.env.PGDATABASE, 'pg_restore must receive PGDATABASE via env');
      return { stdout: 'restored', stderr: '' };
    }
    throw new Error(`Unexpected binary: ${bin}`);
  };
  return { calls, execFileImpl };
}

// ===========================================================================
// 1. PostgreSQL Backup, Verification, Restore Safeguards & Tiered Retention
// ===========================================================================

test('snapshotPg + verifyPgBackup + restorePgBackup enforce checksums, TOC, mirroring, and --yes guard', async () => {
  const dir = makeTempDir('wo-pr7-bkp-');
  const backupDir = path.join(dir, 'backups');
  const mirrorDir = path.join(dir, 'mirror');
  const { calls, execFileImpl } = makeFakePgDumpExec();

  try {
    // 1a. Snapshot + mirror + manifest + SHA-256 + status file
    const snap = await pgBackup.snapshotPg({
      backupDir,
      mirrorDir,
      databaseUrl: 'postgresql://user:pass@127.0.0.1:5432/workshopone',
      execFileImpl,
    });
    assert.equal(snap.ok, true);
    assert.ok(fs.existsSync(snap.dumpPath));
    assert.ok(fs.existsSync(`${snap.dumpPath}.sha256`));
    assert.ok(fs.existsSync(`${snap.dumpPath}.manifest.json`));
    assert.equal(snap.mirror.ok, true);
    assert.ok(fs.existsSync(path.join(mirrorDir, snap.fileName)));
    assert.ok(fs.existsSync(path.join(mirrorDir, `${snap.fileName}.sha256`)));
    assert.equal(backupStatus.read(backupDir).snapshot.ok, true);

    // 1b. Verify passes valid dump and records verify verdict
    const ver = await pgBackup.verifyPgBackup({
      dumpPath: snap.dumpPath,
      backupDir,
      scratchDatabaseUrl: '',
      execFileImpl,
    });
    assert.equal(ver.ok, true);
    assert.equal(ver.checksumVerified, true);
    assert.equal(ver.hasCoreSchema, true);
    assert.equal(ver.hasUsers, true);
    assert.equal(backupStatus.read(backupDir).verify.ok, true);

    // 1c. Verify refuses scratch rehearsal pointing at live DATABASE_URL
    await assert.rejects(
      () => pgBackup.verifyPgBackup({
        dumpPath: snap.dumpPath,
        backupDir,
        databaseUrl: 'postgresql://u:p@127.0.0.1:5432/live',
        scratchDatabaseUrl: 'postgresql://u:p@127.0.0.1:5432/live',
        execFileImpl,
      }),
      /must not equal live DATABASE_URL/i
    );

    // 1d. Restore refuses without confirmYes (--yes)
    await assert.rejects(
      () => pgBackup.restorePgBackup({
        dumpPath: snap.dumpPath,
        databaseUrl: 'postgresql://u:p@127.0.0.1:5432/target',
        confirmYes: false,
        execFileImpl,
      }),
      /without explicit --yes/i
    );

    // 1e. Restore succeeds with confirmYes: true and passes --single-transaction
    const restored = await pgBackup.restorePgBackup({
      dumpPath: snap.dumpPath,
      databaseUrl: 'postgresql://u:p@127.0.0.1:5432/target',
      confirmYes: true,
      execFileImpl,
    });
    assert.equal(restored.ok, true);
    const restoreCall = calls.find((c) => c.bin === 'pg_restore' && c.args.includes('--single-transaction'));
    assert.ok(restoreCall, 'pg_restore must use --single-transaction');
    assert.ok(restoreCall.args.includes('--dbname=target'), 'pg_restore must pass bare db name in --dbname');
    assert.equal(restoreCall.opts.env.PGPASSWORD, 'p', 'pg_restore must pass password via PGPASSWORD env');

    // 1f. Tampering with dump bytes fails SHA-256 verification and records verify.ok=false
    fs.appendFileSync(snap.dumpPath, 'CORRUPT');
    await assert.rejects(
      () => pgBackup.verifyPgBackup({ dumpPath: snap.dumpPath, backupDir, scratchDatabaseUrl: '', execFileImpl }),
      /SHA-256 checksum mismatch/i
    );
    assert.equal(backupStatus.read(backupDir).verify.ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('prunePgTiered retains recent, daily, weekly, and monthly dumps while protecting manual files', () => {
  const dir = makeTempDir('wo-pr7-prune-');
  try {
    const mk = (name) => {
      const p = path.join(dir, name);
      fs.writeFileSync(p, 'PGDMP-test-payload');
      fs.writeFileSync(`${p}.sha256`, 'abc  ' + name);
      fs.writeFileSync(`${p}.manifest.json`, '{}');
    };
    // 5 dumps on the SAME day (only 2 newest kept by maxKeep=2, plus 1 daily slot already covered)
    mk('workshopone-pg-2026-12-26T05-00-00Z.dump');
    mk('workshopone-pg-2026-12-26T04-00-00Z.dump');
    mk('workshopone-pg-2026-12-26T03-00-00Z.dump');
    mk('workshopone-pg-2026-12-26T02-00-00Z.dump');
    // Older distinct month (kept by monthly tier!)
    mk('workshopone-pg-2026-10-15T01-00-00Z.dump');
    // Manual non-prefix backup (NEVER pruned!)
    mk('pre-cutover-manual.dump');

    const res = pgBackup.prunePgTiered(dir, { maxKeep: 2, keepDaily: 1, keepWeekly: 1, keepMonthly: 2 });
    assert.equal(res.removed, 2);
    assert.ok(fs.existsSync(path.join(dir, 'workshopone-pg-2026-12-26T05-00-00Z.dump')));
    assert.ok(fs.existsSync(path.join(dir, 'workshopone-pg-2026-12-26T04-00-00Z.dump')));
    assert.ok(fs.existsSync(path.join(dir, 'workshopone-pg-2026-10-15T01-00-00Z.dump')), 'monthly tier retained');
    assert.ok(fs.existsSync(path.join(dir, 'pre-cutover-manual.dump')), 'manual dump protected');
    assert.equal(fs.existsSync(path.join(dir, 'workshopone-pg-2026-12-26T02-00-00Z.dump')), false);
    assert.equal(fs.existsSync(path.join(dir, 'workshopone-pg-2026-12-26T02-00-00Z.dump.sha256')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 2. Advisory-Locked Schedulers (No Duplicate Multi-Instance Runs)
// ===========================================================================

test('withPgAdvisoryLock acquires & unlocks on the exact same pooled client and skips when locked', async () => {
  const heldLocks = new Set();
  const clientLog = [];
  let clientSeq = 0;

  const mockAdapter = {
    pool: {
      async connect() {
        const cid = ++clientSeq;
        return {
          async query(sql, params) {
            clientLog.push({ cid, sql, key: params[0] });
            if (sql.includes('pg_try_advisory_lock')) {
              if (heldLocks.has(params[0])) return { rows: [{ locked: false }] };
              heldLocks.add(params[0]);
              return { rows: [{ locked: true }] };
            }
            if (sql.includes('pg_advisory_unlock')) {
              heldLocks.delete(params[0]);
              return { rows: [{ pg_advisory_unlock: true }] };
            }
            return { rows: [] };
          },
          release() {},
        };
      },
    },
  };

  let executions = 0;
  // Simulate concurrent invocation while lock is held
  const p1 = pgSchedulers.withPgAdvisoryLock('pg:test_job', async () => {
    executions++;
    // Second concurrent replica MUST skip
    const r2 = await pgSchedulers.withPgAdvisoryLock('pg:test_job', async () => {
      executions++;
    }, mockAdapter);
    assert.equal(r2.skipped, true);
    assert.equal(r2.reason, 'advisory_lock_held');
    return 'done';
  }, mockAdapter);

  const r1 = await p1;
  assert.equal(r1.skipped, false);
  assert.equal(r1.value, 'done');
  assert.equal(executions, 1);

  // Verify lock & unlock happened on the EXACT same client ID
  const lockOp = clientLog.find((c) => c.sql.includes('pg_try_advisory_lock') && c.cid === 1);
  const unlockOp = clientLog.find((c) => c.sql.includes('pg_advisory_unlock') && c.cid === 1);
  assert.ok(lockOp && unlockOp, 'lock and unlock must execute on the exact same checked-out client');
  assert.equal(heldLocks.size, 0, 'lock must be released after completion');
});

test('reconcilePendingAliasesPg, syncCeypetcoPricesPg, and runVehicleDocReminderCheckPg run asynchronously on PG', async () => {
  // 2a. Alias reconciliation
  const aliasUpdates = [];
  const aliasDb = {
    async all() { return [{ id: 10, raw_norm: 'WPAB1234' }, { id: 11, raw_norm: 'UNKNOWN99' }]; },
    async get(_sql, params) { return params[0] === 'WPAB1234' ? { id: 42 } : null; },
    async run(_sql, params) { aliasUpdates.push(params); return { changes: 1 }; },
  };
  const aliasRes = await pgSchedulers.reconcilePendingAliasesPg(aliasDb);
  assert.equal(aliasRes.checked, 2);
  assert.equal(aliasRes.linked, 1);
  assert.deepEqual(aliasUpdates[0], [42, 10]);

  // 2b. Ceypetco PG sync preserves manual prices and inserts new auto prices
  const fuelInserts = [];
  const fuelSettings = new Map();
  const fuelDb = {
    async withTransaction(fn) { return fn(fuelDb); },
    async get(sql, params) {
      if (sql.includes('WHERE fuel_type = ?')) {
        if (params[0] === 'AUTO_DIESEL') return { id: 5, price_per_litre_cents: 29900, source: 'MANUAL' };
        return null;
      }
      return null;
    },
    async run(sql, params) {
      if (sql.includes('INSERT INTO core.fuel_prices')) fuelInserts.push(params);
      if (sql.includes('INSERT INTO core.settings')) fuelSettings.set(params[0], params[1]);
      return { changes: 1 };
    },
  };
  const payload = {
    data: [
      { product: 'Lanka Auto Diesel', price: '289.00', effectiveDate: '2026-12-26', status: 'active' },
      { product: 'Lanka Petrol 92 Octane', price: '311.00', effectiveDate: '2026-12-26', status: 'active' },
    ],
  };
  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    async json() { return payload; },
    async text() { return JSON.stringify(payload); },
  });
  const ceyRes = await pgSchedulers.syncCeypetcoPricesPg({ db: fuelDb, fetchImpl: fakeFetch, trigger: 'test' });
  assert.equal(ceyRes.skippedManual.length, 1);
  assert.equal(ceyRes.skippedManual[0].code, 'AUTO_DIESEL');
  assert.equal(ceyRes.stored.length, 1);
  assert.equal(ceyRes.stored[0].code, 'PETROL_92');
  assert.equal(fuelInserts.length, 1);
  assert.equal(fuelSettings.get('ceypetco_last_sync_status'), 'ok');

  // 2c. Vehicle documents PG promotion & due reminder logging
  const promotedUpdates = [];
  const loggedReminders = [];
  const docDb = {
    async all(sql) {
      if (sql.includes('v.valid_from IS NOT NULL')) {
        return [{ id: 200, document_id: 50, valid_from: '2026-12-20', current_version_id: 199 }];
      }
      if (sql.includes('core.user_roles')) {
        return [{ id: 1 }];
      }
      if (sql.includes('d.current_version_id')) {
        return [{ document_id: 50, asset_id: 7, version_id: 200, valid_until: '2026-12-30', responsible_user_id: 2 }];
      }
      return [];
    },
    async get() { return { valid_from: '2025-12-20' }; },
    async run(sql, params) {
      if (sql.includes('UPDATE core.vehicle_documents')) promotedUpdates.push(params);
      if (sql.includes('INSERT INTO core.vehicle_doc_reminders')) {
        assert.match(sql, /\(version_id,\s*stage,\s*recipient_id,\s*channel,\s*sent_at\)/i);
        loggedReminders.push(params);
      }
      return { changes: 1 };
    },
  };
  const docRes = await pgSchedulers.runVehicleDocReminderCheckPg(docDb, { today: '2026-12-26' });
  assert.equal(docRes.promoted_count, 1);
  assert.equal(promotedUpdates.length, 1);
  assert.equal(docRes.reminders_logged, 2); // 7_days stage sent to recipient 1 and responsible user 2
  assert.equal(loggedReminders[0][1], '7_days');
});

// ===========================================================================
// 3. Deployment, Health & Ops Script PostgreSQL Readiness Assertions
// ===========================================================================

test('server.js, update.sh, workshopone-verify.service, pg-backup-restore.sh, doctor.js, and admin.js support PG operations', () => {
  const serverSrc = fs.readFileSync(require.resolve('../src/server'), 'utf8');
  assert.match(serverSrc, /startPgSchedulers/);
  assert.match(serverSrc, /buildPgBackupSummary/);
  assert.match(serverSrc, /getSchedulerStatus/);
  assert.match(serverSrc, /SELECT 1 AS ok/);

  const updateSh = fs.readFileSync(path.resolve(__dirname, '../deploy/update.sh'), 'utf8');
  assert.match(updateSh, /DATABASE_URL/);
  assert.match(updateSh, /public\.schema_migrations/);
  assert.match(updateSh, /core\.users/);

  const verifySvc = fs.readFileSync(path.resolve(__dirname, '../deploy/workshopone-verify.service'), 'utf8');
  assert.match(verifySvc, /WorkingDirectory=\/opt\/workshopone-unified\/app/);
  assert.match(verifySvc, /EnvironmentFile=-\/opt\/workshopone-unified\/app\/\.env/);
  assert.match(verifySvc, /scripts\/restore\.js --verify --latest/);

  const pgSh = fs.readFileSync(path.resolve(__dirname, '../scripts/pg-backup-restore.sh'), 'utf8');
  assert.match(pgSh, /sha256sum -c/);
  assert.match(pgSh, /pg_restore --list/);
  assert.match(pgSh, /--single-transaction/);
  assert.match(pgSh, /Refusing destructive restore without --yes/);

  const doctorSrc = fs.readFileSync(path.resolve(__dirname, '../scripts/doctor.js'), 'utf8');
  assert.match(doctorSrc, /runPostgresDoctor/);
  assert.match(doctorSrc, /public\.schema_migrations/);

  const adminSrc = fs.readFileSync(path.resolve(__dirname, '../scripts/admin.js'), 'utf8');
  assert.match(adminSrc, /runPostgresAdmin/);
  assert.match(adminSrc, /UPDATE core\.users SET active = FALSE/);
});

// ===========================================================================
// 4. Live PostgreSQL 16 Integration Test (Gated on DATABASE_URL — Runs in CI)
// ===========================================================================

const hasLivePg = Boolean(process.env.DATABASE_URL && /^postgres(ql)?:\/\//i.test(process.env.DATABASE_URL));

test('PR 7 live PostgreSQL 16: two-connection pg_try_advisory_lock mutual exclusion and PG schedulers', {
  skip: !hasLivePg && 'DATABASE_URL not set — runs on GitHub Actions postgres-16 CI',
}, async () => {
  process.env.DB_CLIENT = 'postgres';
  const { migratePostgres } = require('../src/db/postgres_migrate');
  const { coreDb, closeRuntimeDb } = require('../src/db/runtime');
  const db = coreDb();
  try {
    await migratePostgres(db);

    const lockKey = `pr7-live-lock-${Date.now()}`;
    let innerRan = false;
    let secondSkipped = false;

    const first = await pgSchedulers.withPgAdvisoryLock(lockKey, async () => {
      innerRan = true;
      const second = await pgSchedulers.withPgAdvisoryLock(lockKey, async () => {
        throw new Error('Second connection should NOT acquire advisory lock while first holds it');
      }, db);
      secondSkipped = second.skipped && second.reason === 'advisory_lock_held';
      return 'ok';
    }, db);

    assert.equal(first.skipped, false);
    assert.equal(innerRan, true);
    assert.equal(secondSkipped, true);

    // After release, lock can be acquired again cleanly
    const third = await pgSchedulers.withPgAdvisoryLock(lockKey, async () => 'reacquired', db);
    assert.equal(third.skipped, false);
    assert.equal(third.value, 'reacquired');

    // Run live PG schedulers safely against migrated PG 16
    const aliasRes = await pgSchedulers.reconcilePendingAliasesPg(db);
    assert.ok(typeof aliasRes.checked === 'number');
    const docRes = await pgSchedulers.runVehicleDocReminderCheckPg(db);
    assert.ok(typeof docRes.promoted_count === 'number');
    const snapRes = await pgSchedulers.runDailyReportSnapshotsPg({ core: db });
    assert.ok(snapRes.savedCount >= 2, `Expected >= 2 saved workshop daily snapshots, got ${snapRes.savedCount}`);
    const savedSnap = await db.get(
      "SELECT kind, row_count, payload FROM cw.daily_report_snapshots WHERE report_date = ? AND kind = 'pending_parts' LIMIT 1",
      [snapRes.asOf]
    );
    assert.ok(savedSnap && typeof savedSnap.payload === 'string', 'cw.daily_report_snapshots row must persist payload column');
    const parsedSnap = JSON.parse(savedSnap.payload);
    assert.equal(parsedSnap.as_of, snapRes.asOf);
    // Second invocation must upsert cleanly without unique-constraint error
    const snapRes2 = await pgSchedulers.runDailyReportSnapshotsPg({ asOf: snapRes.asOf, core: db });
    assert.equal(snapRes2.savedCount, snapRes.savedCount);
  } finally {
    await closeRuntimeDb();
  }
});
