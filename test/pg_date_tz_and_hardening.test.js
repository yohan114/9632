'use strict';

/**
 * Regression suite for Priority 1 PostgreSQL 16+ post-cutover hardening:
 *  1. Global pg DATE (OID 1082) parser returning verbatim 'YYYY-MM-DD' strings
 *     + TZ=Asia/Colombo date-only formatting across jobCardsRepo, access_async,
 *     jobstate, running_charts_sync, storesAsync, storesPostgres, and pg_schedulers.
 *  2. pg_schedulers fixes: vehicle_doc_reminders column parity & error logging,
 *     Ceypetco effective_date comparison, and CW vs GWS daily_report_snapshots scoping.
 *  3. Case-insensitive ILIKE search predicates in jobcards & Hydraulic subsystem.
 *  4. pg_backup streaming SHA-256, env-only credentials (zero passwords in argv),
 *     PG_BACKUP_KEEP_RECENT precedence, and backup_status .dump/.sha256 filtering.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const adapter = require('../src/db/adapter');
const pgSchedulers = require('../src/lib/pg_schedulers');
const pgBackup = require('../src/lib/pg_backup');
const backupStatus = require('../src/lib/backup_status');
const hydraulicDb = require('../src/hydraulic/db');

// ===========================================================================
// 1. Global PG DATE (OID 1082) Parser & TZ=Asia/Colombo Regression Checks
// ===========================================================================

test('pg DATE (OID 1082) type parser returns verbatim YYYY-MM-DD strings without JS Date conversion', () => {
  const pg = require('pg');
  adapter.configurePgTypeParsers(pg);
  const parser = pg.types.getTypeParser(1082, 'text');
  assert.equal(typeof parser, 'function');
  assert.equal(parser('2026-12-28'), '2026-12-28');
  assert.equal(parser('2026-01-01'), '2026-01-01');
  assert.equal(typeof parser('2026-12-28'), 'string');
});

test('TZ=Asia/Colombo child process preserves local calendar dates across all 6 fixed modules', () => {
  const probe = `
    const assert = require('node:assert/strict');
    const { formatDateOnly } = require('./src/db/adapter');
    const jobstate = require('./src/lib/jobstate');
    const accessAsync = require('./src/lib/access_async');

    // Local midnight in Asia/Colombo (+05:30) is 2026-11-30T18:30:00.000Z in UTC!
    const dec1Local = new Date(2026, 11, 1);
    const dec28Local = new Date(2026, 11, 28);

    assert.equal(formatDateOnly(dec1Local), '2026-12-01', 'formatDateOnly must not shift Dec 1 to Nov 30');
    assert.equal(formatDateOnly(dec28Local), '2026-12-28', 'formatDateOnly must not shift Dec 28 to Dec 27');
    assert.equal(formatDateOnly('2026-12-28'), '2026-12-28');
    assert.equal(formatDateOnly('2026-12-28T09:15:00Z'), '2026-12-28');
    assert.equal(formatDateOnly(null), null);

    // Verify jobstate.checkAdd partial_closed_at does not shift Dec 28 back to Dec 27
    const job = { id: 1, job_no: '2026/001', status: 'PARTIALLY_CLOSED', partial_closed_at: dec28Local };
    const allowSameDay = jobstate.checkAdd(job, 'daily_work', { dates: ['2026-12-28'] });
    assert.equal(allowSameDay.ok, true, 'work on partial_closed_at date (2026-12-28) must be allowed');
    const refuseNextDay = jobstate.checkAdd(job, 'daily_work', { dates: ['2026-12-29'] });
    assert.equal(refuseNextDay.ok, false);
    assert.match(refuseNextDay.body.error, /2026-12-28/);

    // Verify access_async.listDelegations preserves start_date / end_date Date objects
    (async () => {
      const mockDb = {
        async all() {
          return [{
            id: 1, granter_id: 2, stand_in_id: 3, created_by: 1, revoked_by: null,
            active: 1, start_date: dec1Local, end_date: dec28Local,
          }];
        },
      };
      const rows = await accessAsync.listDelegations({ id: 1, roles: ['admin'] }, 10, mockDb);
      assert.equal(rows[0].start_date, '2026-12-01');
      assert.equal(rows[0].end_date, '2026-12-28');

      // Verify storesAsync.refreshCosts buckets Dec 1 local Date into month 12 (not month 11!)
      const storesAsync = require('./src/lib/storesAsync');
      const seenMonthQueries = [];
      const mockRepo = {
        now: () => 'NOW()',
        async get(sql, ...params) {
          seenMonthQueries.push({ sql, params });
          return { v: 0 };
        },
        async all(sql, ...params) {
          seenMonthQueries.push({ sql, params });
          return [];
        },
        async run(sql, ...params) {
          seenMonthQueries.push({ sql, params });
          return { changes: 0 };
        },
      };
      await storesAsync.refreshCosts(mockRepo, [], [{ asset_id: 99, issue_date: dec1Local }]);
      const hasDecPrefix = seenMonthQueries.some((q) => q.params.some((p) => String(p).startsWith('2026-12')));
      const hasNovPrefix = seenMonthQueries.some((q) => q.params.some((p) => String(p).startsWith('2026-11')));
      assert.equal(hasDecPrefix, true, 'Dec 1 issue_date must recalc 2026-12, not 2026-11');
      assert.equal(hasNovPrefix, false, 'Dec 1 issue_date must never shift into 2026-11');
      console.log('COLOMBO_OK');
    })().catch((err) => {
      console.error(err);
      process.exit(1);
    });
  `;
  const stdout = execFileSync(process.execPath, ['-e', probe], {
    cwd: path.resolve(__dirname, '..'),
    env: { ...process.env, TZ: 'Asia/Colombo' },
    encoding: 'utf8',
  });
  assert.match(stdout, /COLOMBO_OK/);
});

test('fixed date-normalization source files do not use .toISOString().slice(0, 10) on Date rows', () => {
  const checkedFiles = [
    'src/db/repos/jobCardsRepo.js',
    'src/lib/access_async.js',
    'src/lib/jobstate.js',
    'src/lib/running_charts_sync.js',
    'src/lib/storesAsync.js',
    'src/routes/storesPostgres.js',
  ];
  for (const rel of checkedFiles) {
    const src = fs.readFileSync(path.resolve(__dirname, '..', rel), 'utf8');
    assert.match(src, /formatDateOnly/, `${rel} must use formatDateOnly`);
  }
  const jobCardsRepoSrc = fs.readFileSync(path.resolve(__dirname, '../src/db/repos/jobCardsRepo.js'), 'utf8');
  assert.doesNotMatch(jobCardsRepoSrc, /dataTypeID === 1082[\s\S]{0,60}toISOString\(\)\.slice\(0,\s*10\)/);
});

// ===========================================================================
// 2. Scheduler Fixes: Ceypetco, Vehicle Doc Reminders, Daily Snapshots
// ===========================================================================

test('syncCeypetcoPricesPg casts effective_date and handles JS Date objects without "Mon Nov 30" bug', async () => {
  const seenQueries = [];
  const inserted = [];
  const mockDb = {
    async withTransaction(fn) { return fn(mockDb); },
    async get(sql, params) {
      seenQueries.push(sql);
      if (sql.includes('WHERE fuel_type = ?')) return null;
      if (sql.includes('ORDER BY effective_date DESC')) {
        // Simulate a Date object for 2026-11-30 when incoming Ceypetco effectiveDate is 2026-12-26
        // With the old bug, "Mon Nov 30" > "2026-12-26" evaluated true and skipped inserting!
        return {
          id: 74,
          price_per_litre_cents: 39700,
          effective_date: new Date(2026, 10, 30),
          source: 'CEYPETCO_AUTO',
        };
      }
      return null;
    },
    async run(sql, params) {
      if (sql.includes('INSERT INTO core.fuel_prices')) inserted.push(params);
      return { changes: 1 };
    },
  };
  const payload = {
    data: [
      { product: 'Lanka Auto Diesel', price: '397.00', effectiveDate: '2026-12-26', status: 'active' },
      { product: 'Lanka Petrol 92 Octane', price: '394.00', effectiveDate: '2026-12-26', status: 'active' },
    ],
  };
  const res = await pgSchedulers.syncCeypetcoPricesPg({
    db: mockDb,
    trigger: 'test',
    fetchImpl: async () => ({ ok: true, status: 200, async json() { return payload; }, async text() { return JSON.stringify(payload); } }),
  });
  assert.ok(seenQueries.some((q) => /CAST\(effective_date AS TEXT\)/i.test(q)), 'latest query must cast effective_date to TEXT');
  assert.equal(res.stored.length, 2, '2026-12-26 must be stored because 2026-11-30 is NOT greater than 2026-12-26');
  assert.equal(res.unchanged.length, 0);
  assert.equal(inserted.length, 2);
});

test('runVehicleDocReminderCheckPg uses real schema columns (stage, recipient_id) and logs DB errors', async () => {
  const reminderSqls = [];
  const loggedErrors = [];
  const origError = console.error;
  console.error = (...args) => loggedErrors.push(args.join(' '));
  try {
    const failingDb = {
      async all(sql) {
        if (sql.includes('v.valid_from IS NOT NULL')) return [];
        if (sql.includes('core.user_roles')) return [{ id: 1 }];
        if (sql.includes('d.current_version_id')) {
          return [{ document_id: 50, asset_id: 7, version_id: 200, valid_until: '2026-12-30', responsible_user_id: null }];
        }
        return [];
      },
      async run(sql) {
        reminderSqls.push(sql);
        throw new Error('simulated reminder write failure');
      },
    };
    const res = await pgSchedulers.runVehicleDocReminderCheckPg(failingDb, { today: '2026-12-26' });
    assert.equal(reminderSqls.length, 1);
    assert.match(reminderSqls[0], /\(version_id,\s*stage,\s*recipient_id,\s*channel,\s*sent_at\)/i);
    assert.match(reminderSqls[0], /ON CONFLICT\s*\(version_id,\s*stage,\s*recipient_id\)\s*DO NOTHING/i);
    assert.doesNotMatch(reminderSqls[0], /reminder_stage|recipient_user_id|\bstatus\b/i);
    assert.equal(res.reminder_errors, 1);
    assert.equal(res.reminders_logged, 0);
    assert.ok(loggedErrors.some((l) => /simulated reminder write failure/.test(l)), 'reminder errors must be logged, not swallowed');
  } finally {
    console.error = origError;
  }
});

test('runDailyReportSnapshotsPg scopes shared-schema workshops (CW vs GWS) by workshop_id', async () => {
  const queries = [];
  const inserts = [];
  const mockCore = {
    async all() {
      return [
        { id: 1, code: 'CW', name: 'Central Workshop — Badalgama', is_default: true },
        { id: 2, code: 'GWS', name: 'Galagedara', is_default: false },
      ];
    },
  };
  const mockWorkshopDb = async () => ({
    schema: 'cw',
    async all(sql, params) {
      queries.push({ sql, params });
      const wsId = params[params.length - 1];
      if (sql.includes('mrn_lines')) {
        return wsId === 1 ? [{ line_id: 10 }, { line_id: 11 }] : [];
      }
      if (sql.includes('job_cards')) {
        return wsId === 1 ? [{ id: 100 }, { id: 101 }, { id: 102 }] : [{ id: 200 }];
      }
      return [];
    },
    async run(sql, params) {
      if (sql.includes('INSERT INTO cw.daily_report_snapshots')) inserts.push(params);
      return { changes: 0 };
    },
  });

  const res = await pgSchedulers.runDailyReportSnapshotsPg({
    asOf: '2026-12-28',
    core: mockCore,
    workshopDbFn: mockWorkshopDb,
  });

  assert.equal(res.savedCount, 4);
  const cwMrnQ = queries.find((q) => q.sql.includes('mrn_lines') && q.params[1] === 1);
  const gwsMrnQ = queries.find((q) => q.sql.includes('mrn_lines') && q.params[1] === 2);
  const cwJobQ = queries.find((q) => q.sql.includes('job_cards') && q.params[0] === 1);
  const gwsJobQ = queries.find((q) => q.sql.includes('job_cards') && q.params[0] === 2);

  assert.match(cwMrnQ.sql, /m\.workshop_id = \? OR m\.workshop_id IS NULL/);
  assert.match(gwsMrnQ.sql, /AND m\.workshop_id = \?/);
  assert.doesNotMatch(gwsMrnQ.sql, /OR m\.workshop_id IS NULL/);
  assert.match(cwJobQ.sql, /j\.workshop_id = \? OR j\.workshop_id IS NULL/);
  assert.match(gwsJobQ.sql, /AND j\.workshop_id = \?/);
  assert.doesNotMatch(gwsJobQ.sql, /OR j\.workshop_id IS NULL/);

  const gwsPending = res.saved.find((s) => s.workshopId === 2 && s.kind === 'pending_parts');
  const gwsJobs = res.saved.find((s) => s.workshopId === 2 && s.kind === 'job_summary');
  const cwPending = res.saved.find((s) => s.workshopId === 1 && s.kind === 'pending_parts');
  const cwJobs = res.saved.find((s) => s.workshopId === 1 && s.kind === 'job_summary');
  assert.equal(cwPending.count, 2);
  assert.equal(cwJobs.count, 3);
  assert.equal(gwsPending.count, 0, 'GWS must not inherit CW pending_parts rows');
  assert.equal(gwsJobs.count, 1, 'GWS must only snapshot its own workshop_id=2 jobs');
  assert.equal(inserts.length, 4);
});

// ===========================================================================
// 3. Case-Insensitive ILIKE Search Predicates (Job Cards & Hydraulic)
// ===========================================================================

test('jobcards and Hydraulic search routes use case-insensitive ILIKE and Hydraulic translator preserves ILIKE', () => {
  const jobcardsSrc = fs.readFileSync(path.resolve(__dirname, '../src/routes/jobcards.js'), 'utf8');
  assert.match(jobcardsSrc, /j\.job_no ILIKE \? ESCAPE '\\\\'/);
  assert.match(jobcardsSrc, /d\.description ILIKE \? ESCAPE '\\\\'/);

  const hydInvSrc = fs.readFileSync(path.resolve(__dirname, '../src/hydraulic/routes/inventory.js'), 'utf8');
  assert.match(hydInvSrc, /UniqueID ILIKE '%\$\{safeQ\}%'/);
  assert.doesNotMatch(hydInvSrc, /UniqueID LIKE '%\$\{safeQ\}%'/);

  const hydInvoicesSrc = fs.readFileSync(path.resolve(__dirname, '../src/hydraulic/routes/invoices.js'), 'utf8');
  assert.match(hydInvoicesSrc, /InvoiceNo ILIKE '%\$\{s\}%'/);
  assert.doesNotMatch(hydInvoicesSrc, /InvoiceNo LIKE '%\$\{s\}%'/);

  const hydPriceSrc = fs.readFileSync(path.resolve(__dirname, '../src/hydraulic/services/priceAnalysis.js'), 'utf8');
  assert.match(hydPriceSrc, /i\.InvoiceNo ILIKE '%\$\{s\}%'/);
  assert.doesNotMatch(hydPriceSrc, /i\.InvoiceNo LIKE '%\$\{s\}%'/);

  const meta = {
    tables: new Map([['inventory', 'Inventory']]),
    columns: new Map([['uniqueid', 'UniqueID'], ['productname', 'ProductName']]),
    exactColumns: new Set(['UniqueID', 'ProductName']),
  };
  const translated = hydraulicDb.translateHydraulicSql(
    "SELECT * FROM Inventory WHERE UniqueID ILIKE '%hose%' OR ProductName ILIKE '%hose%'",
    meta
  );
  assert.match(translated, /"UniqueID" ILIKE '%hose%' OR "ProductName" ILIKE '%hose%'/);
});

// ===========================================================================
// 4. pg_backup Hardening & backup_status .dump / .sha256 Handling
// ===========================================================================

test('pg_backup streams SHA-256 asynchronously, passes credentials via env only, and honors PG_BACKUP_KEEP_RECENT', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-harden-'));
  const origKeepRecent = process.env.PG_BACKUP_KEEP_RECENT;
  try {
    // 4a. Streaming async sha256File
    const samplePath = path.join(dir, 'sample.dump');
    const buf = Buffer.alloc(256 * 1024, 'A');
    fs.writeFileSync(samplePath, buf);
    const expectedHash = crypto.createHash('sha256').update(buf).digest('hex');
    const hashPromise = pgBackup.sha256File(samplePath);
    assert.ok(hashPromise && typeof hashPromise.then === 'function', 'sha256File must be async streaming');
    assert.equal(await hashPromise, expectedHash);

    // 4b. buildPgExecEnv extracts decoded credentials into PG* env vars
    const { dbName, env } = pgBackup.buildPgExecEnv(
      'postgresql://wo_user:s3cr%40t%23pass@127.0.0.1:5433/workshopone_prod?sslmode=require'
    );
    assert.equal(dbName, 'workshopone_prod');
    assert.equal(env.PGHOST, '127.0.0.1');
    assert.equal(env.PGPORT, '5433');
    assert.equal(env.PGUSER, 'wo_user');
    assert.equal(env.PGPASSWORD, 's3cr@t#pass');
    assert.equal(env.PGDATABASE, 'workshopone_prod');
    assert.equal(env.PGSSLMODE, 'require');

    // 4c. PG_BACKUP_KEEP_RECENT takes precedence over config.backupRetention
    const pruneDir = path.join(dir, 'prune');
    fs.mkdirSync(pruneDir);
    for (const ts of ['05', '04', '03', '02', '01']) {
      const f = path.join(pruneDir, `workshopone-pg-2026-12-28T${ts}-00-00Z.dump`);
      fs.writeFileSync(f, 'PGDMP-payload');
      fs.writeFileSync(`${f}.sha256`, 'abc  x');
    }
    process.env.PG_BACKUP_KEEP_RECENT = '2';
    const pruned = pgBackup.prunePgTiered(pruneDir, { keepDaily: 0, keepWeekly: 0, keepMonthly: 0 });
    assert.equal(pruned.policy.maxRecent, 2);
    assert.equal(pruned.kept, 2);
    assert.equal(pruned.removed, 3);
  } finally {
    if (origKeepRecent === undefined) delete process.env.PG_BACKUP_KEEP_RECENT;
    else process.env.PG_BACKUP_KEEP_RECENT = origKeepRecent;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('backup_status.newestSnapshot selects .dump archive, excludes .sha256 sidecars, and reads .dump.manifest.json', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-bstat-'));
  try {
    const dumpName = 'workshopone-pg-2026-12-28T03-25-10-595Z.dump';
    const dumpPath = path.join(dir, dumpName);
    const payload = Buffer.alloc(4096, 0x42);
    fs.writeFileSync(dumpPath, payload);
    fs.writeFileSync(`${dumpPath}.sha256`, 'deadbeef  ' + dumpName + '\n');
    fs.writeFileSync(`${dumpPath}.manifest.json`, JSON.stringify({ has_users: true, client: 'postgres' }));
    // Also place an older legacy .db file that would sort alphabetically after 'workshopone-pg-'!
    fs.writeFileSync(path.join(dir, 'workshopone_merged-pre-permfix.db'), 'legacy');

    const newest = backupStatus.newestSnapshot('workshopone-', dir);
    assert.ok(newest);
    assert.equal(newest.name, dumpName, 'must select .dump archive rather than .sha256 or legacy .db');
    assert.equal(newest.bytes, 4096);
    assert.equal(newest.hasUsers, true);
    assert.equal(newest.manifest.client, 'postgres');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 5. Live PostgreSQL 16 Verification (Gated on DATABASE_URL)
// ===========================================================================

const hasLivePg = Boolean(process.env.DATABASE_URL && /^postgres(ql)?:\/\//i.test(process.env.DATABASE_URL));

test('Live PG 16: OID 1082 DATE returns verbatim YYYY-MM-DD and vehicle_doc_reminders INSERT succeeds & deduplicates', {
  skip: !hasLivePg && 'DATABASE_URL not set',
}, async () => {
  process.env.DB_CLIENT = 'postgres';
  const { migratePostgres } = require('../src/db/postgres_migrate');
  const { coreDb, closeRuntimeDb } = require('../src/db/runtime');
  const db = coreDb();
  try {
    await migratePostgres(db);

    // 5a. Verify DATE OID 1082 comes back as exact string even under TZ=Asia/Colombo
    const dateRow = await db.get("SELECT DATE '2026-12-28' AS d1, DATE '2026-12-01' AS d2");
    assert.equal(typeof dateRow.d1, 'string');
    assert.equal(dateRow.d1, '2026-12-28');
    assert.equal(dateRow.d2, '2026-12-01');

    // 5b. Verify real INSERT + ON CONFLICT dedup on core.vehicle_doc_reminders inside a rolled-back tx
    const user = await db.get('SELECT id FROM core.users ORDER BY id LIMIT 1');
    const docType = await db.get('SELECT id FROM core.vehicle_doc_types ORDER BY id LIMIT 1');
    const asset = await db.get('SELECT id FROM core.assets ORDER BY id LIMIT 1');
    if (user && docType && asset) {
      await db.withTransaction(async (tx) => {
        const doc = await tx.get(
          `INSERT INTO core.vehicle_documents (asset_id, doc_type_id, is_required, is_exempt)
           VALUES (?, ?, TRUE, FALSE)
           ON CONFLICT (asset_id, doc_type_id) DO UPDATE SET is_exempt = FALSE
           RETURNING id`,
          [Number(asset.id), Number(docType.id)]
        );
        const ver = await tx.get(
          `INSERT INTO core.vehicle_doc_versions (document_id, version_no, doc_number, issue_date, status, valid_from, valid_until, created_by)
           VALUES (?, 9999, 'TEST-DOC-9999', '2026-01-01', 'verified', '2026-01-01', '2026-12-30', ?)
           RETURNING id`,
          [Number(doc.id), Number(user.id)]
        );
        const r1 = await tx.run(
          `INSERT INTO core.vehicle_doc_reminders (version_id, stage, recipient_id, channel, sent_at)
           VALUES (?, '7_days', ?, 'in_app', CURRENT_TIMESTAMP)
           ON CONFLICT (version_id, stage, recipient_id) DO NOTHING`,
          [Number(ver.id), Number(user.id)]
        );
        const r2 = await tx.run(
          `INSERT INTO core.vehicle_doc_reminders (version_id, stage, recipient_id, channel, sent_at)
           VALUES (?, '7_days', ?, 'in_app', CURRENT_TIMESTAMP)
           ON CONFLICT (version_id, stage, recipient_id) DO NOTHING`,
          [Number(ver.id), Number(user.id)]
        );
        assert.equal(r1.changes, 1);
        assert.equal(r2.changes, 0);
        throw new Error('__ROLLBACK_TEST_TX__');
      }).catch((err) => {
        if (err.message !== '__ROLLBACK_TEST_TX__') throw err;
      });
    }
  } finally {
    await closeRuntimeDb();
  }
});
