'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');

const {
  translatePlaceholders,
  validateSchema,
  normalizeSchemaCode,
  createPgTxAdapter,
  extractReturnedId,
} = require('../src/db/adapter');
const { splitSql, listVersionedMigrationFiles } = require('../src/db/postgres_migrate');
const { resolveWorkshopSchema, invalidateSchemaCache } = require('../src/db/runtime');

test('translatePlaceholders handles SQL-standard quotes, trailing backslashes, dollar quotes, and comments', () => {
  // Trailing backslash inside standard SQL literal must NOT swallow closing quote
  assert.equal(
    translatePlaceholders("SELECT * FROM files WHERE dir = 'C:\\backups\\' AND name = ? AND active = ?"),
    "SELECT * FROM files WHERE dir = 'C:\\backups\\' AND name = $1 AND active = $2"
  );

  // Doubled single quotes '' inside literal containing ?
  assert.equal(
    translatePlaceholders("SELECT 'O''Brien?' AS who, ? AS a, 'it''s?' AS b, ? AS c"),
    "SELECT 'O''Brien?' AS who, $1 AS a, 'it''s?' AS b, $2 AS c"
  );

  // PostgreSQL E'...' escape string literal
  assert.equal(
    translatePlaceholders("SELECT E'don\\'t touch ?' AS esc, ? AS param"),
    "SELECT E'don\\'t touch ?' AS esc, $1 AS param"
  );

  // Double-quoted identifier containing ?
  assert.equal(
    translatePlaceholders('SELECT "why?" FROM t WHERE id = ?'),
    'SELECT "why?" FROM t WHERE id = $1'
  );

  // Dollar-quoted blocks (anonymous $$ and tagged $fn$)
  assert.equal(
    translatePlaceholders('DO $$ BEGIN PERFORM \'?\'; END $$; SELECT $tag$keep ?$tag$, ? AS v'),
    'DO $$ BEGIN PERFORM \'?\'; END $$; SELECT $tag$keep ?$tag$, $1 AS v'
  );

  // Single-line and nested block comments containing ?
  assert.equal(
    translatePlaceholders('SELECT ? -- is this ok?\n/* outer /* ? */ ? */ , ? AS second'),
    'SELECT $1 -- is this ok?\n/* outer /* ? */ ? */ , $2 AS second'
  );
});

test('validateSchema and normalizeSchemaCode allow dynamic workshop schemas and reject system/unsafe identifiers', () => {
  for (const ok of ['core', 'cw', 'mtr', 'hydraulic', 'public', 'gws', 'cep3', 'cep_03']) {
    assert.equal(validateSchema(ok), ok);
  }
  assert.equal(normalizeSchemaCode('CW'), 'cw');
  assert.equal(normalizeSchemaCode('CEP-03'), 'cep_03');
  assert.equal(normalizeSchemaCode('  GWS '), 'gws');

  for (const bad of ['pg_catalog', 'pg_toast', 'pg_temp', 'pg_internal', 'information_schema', 'cw; DROP TABLE users', '123ws', '']) {
    assert.throws(() => validateSchema(bad), /Unsupported database schema/);
    assert.equal(normalizeSchemaCode(bad), null);
  }
});

test('createPgTxAdapter supports custom RETURNING columns and nested SAVEPOINT rollback/release', async () => {
  const executed = [];
  const fakeClient = {
    async query(sql, params) {
      executed.push({ sql, params });
      if (/INSERT INTO hydraulic\."LabourBills"/i.test(sql)) {
        return { rows: [{ BillID: 42 }], rowCount: 1, command: 'INSERT' };
      }
      if (/FAIL_INNER/.test(sql)) {
        throw new Error('inner_failure');
      }
      return { rows: [], rowCount: 1, command: 'UPDATE' };
    },
  };

  const tx = createPgTxAdapter(fakeClient);
  const res = await tx.run(
    'INSERT INTO hydraulic."LabourBills" ("BillNo") VALUES (?)',
    ['LB/2026/12/001'],
    { returning: '"BillID"' }
  );
  assert.equal(res.lastInsertRowid, 42);
  assert.equal(extractReturnedId({ InvoiceID: 99 }, 'InvoiceID'), 99);
  assert.equal(extractReturnedId({ id: 7 }, 'id'), 7);

  // Inner failure rolls back ONLY to savepoint without corrupting outer tx
  await assert.rejects(
    tx.withTransaction(async (inner) => {
      await inner.query('FAIL_INNER');
    }),
    /inner_failure/
  );
  assert.ok(executed.some((e) => e.sql === 'SAVEPOINT wo_sp_1'));
  assert.ok(executed.some((e) => e.sql === 'ROLLBACK TO SAVEPOINT wo_sp_1'));
  assert.ok(executed.some((e) => e.sql === 'RELEASE SAVEPOINT wo_sp_1'));

  // Inner success releases savepoint cleanly
  const out = await tx.withTransaction(async (inner) => {
    await inner.query('SELECT ?', [1]);
    return 'ok';
  });
  assert.equal(out, 'ok');
  assert.ok(executed.some((e) => e.sql === 'SAVEPOINT wo_sp_2'));
  assert.ok(executed.some((e) => e.sql === 'RELEASE SAVEPOINT wo_sp_2'));
});

test('resolveWorkshopSchema dynamically routes provisioned schemas, safely falls back for shared workshops, and rejects inactive/unknown with 403', async () => {
  const workshops = new Map([
    [1, { id: 1, code: 'CW', active: true, is_default: true }],
    [2, { id: 2, code: 'GWS', active: true, is_default: false }],
    [3, { id: 3, code: 'MTR', active: true, is_default: false }],
    [4, { id: 4, code: 'CEP3', active: true, is_default: false }],
    [5, { id: 5, code: 'OLD', active: false, is_default: false }],
    [6, { id: 6, code: 'DIS', active: true, is_default: false }],
  ]);
  const workshopDbs = new Map([
    [4, { db_file: 'workshops/MTR.db', state: 'live' }],
    [6, { db_file: 'workshops/DIS.db', state: 'disabled' }],
  ]);
  let provisioned = ['cw', 'mtr'];

  const makeFakeDb = () => {
    const db = {
      client: 'postgres',
      async all(sql) {
        if (/information_schema\.tables/i.test(sql)) {
          return provisioned.map((table_schema) => ({ table_schema }));
        }
        return [];
      },
      async get(sql, params = []) {
        if (/FROM core\.workshops WHERE is_default/i.test(sql)) {
          return workshops.get(1);
        }
        if (/FROM core\.workshops WHERE id =/i.test(sql)) {
          return workshops.get(Number(params[0]));
        }
        if (/FROM core\.workshop_databases WHERE workshop_id =/i.test(sql)) {
          return workshopDbs.get(Number(params[0]));
        }
        return undefined;
      },
      withSchema() { return db; },
    };
    return db;
  };

  const fakeDb = makeFakeDb();
  invalidateSchemaCache();

  // Default / CW / MTR route directly
  assert.equal(await resolveWorkshopSchema(null, fakeDb), 'cw');
  assert.equal(await resolveWorkshopSchema({ workshop_id: 1 }, fakeDb), 'cw');
  assert.equal(await resolveWorkshopSchema({ activeWorkshopId: 3 }, fakeDb), 'mtr');

  // Active GWS without dedicated schema falls back to default cw (never 403)
  assert.equal(await resolveWorkshopSchema({ workshop_id: 2 }, fakeDb), 'cw');

  // Active CEP3 mapped via workshop_databases to MTR.db routes to mtr
  assert.equal(await resolveWorkshopSchema({ workshop_id: 4 }, fakeDb), 'mtr');

  // Newly provisioned GWS schema is picked up dynamically via refresh-on-miss
  provisioned = ['cw', 'gws', 'mtr'];
  assert.equal(await resolveWorkshopSchema({ workshop_id: 2 }, fakeDb), 'gws');

  // Inactive, disabled, or nonexistent workshop returns 403
  await assert.rejects(resolveWorkshopSchema({ workshop_id: 5 }, fakeDb), (err) => err.status === 403);
  await assert.rejects(resolveWorkshopSchema({ workshop_id: 6 }, fakeDb), (err) => err.status === 403);
  await assert.rejects(resolveWorkshopSchema({ workshop_id: 999 }, fakeDb), (err) => err.status === 403);

  invalidateSchemaCache();
});

test('postgres_migrate.js does not require better-sqlite3 at load time and parses 001_pr2 migration cleanly', () => {
  const src = fs.readFileSync(require.resolve('../src/db/postgres_migrate'), 'utf8');
  assert.doesNotMatch(src, /^const\s+Database\s*=\s*require\(['"]better-sqlite3['"]\)/m);

  // Verify splitSql handles apostrophes in comments + PL/pgSQL dollar-quoted blocks
  const stmts = splitSql("-- don't break on apostrophe;\nCREATE FUNCTION f() RETURNS VOID AS $$ BEGIN PERFORM 'x;y'; END; $$ LANGUAGE plpgsql;\n/* nested /* ; */ comment */\nSELECT 1;");
  assert.equal(stmts.length, 2);
  assert.match(stmts[0], /CREATE FUNCTION f\(\)/);
  assert.match(stmts[1], /SELECT 1/);

  const files = listVersionedMigrationFiles();
  assert.ok(files.some((f) => f.name === '001_pr2_parity_types_and_triggers.sql'), '001_pr2 migration must be discovered');
  const mig001 = files.find((f) => f.name === '001_pr2_parity_types_and_triggers.sql');
  const parsed = splitSql(fs.readFileSync(mig001.filePath, 'utf8').replace(/\r\n/g, '\n'));
  assert.ok(parsed.length >= 15, `Expected >= 15 statements in 001_pr2 migration, got ${parsed.length}`);
  assert.ok(parsed.some((s) => /wo_attach_workshop_triggers/.test(s)));
  assert.ok(parsed.some((s) => /wo_hyd_lb_closed_locked/.test(s)));
  assert.ok(parsed.some((s) => /wo_block_stock_transactions_update/.test(s)));
});

test('fluidsRepo, storesRepo, and jobCardsRepo qualify canonical company-wide tables to core.*', async (t) => {
  const root = path.resolve(__dirname, '..');
  const runtimePath = require.resolve(path.join(root, 'src/db/runtime.js'));
  const adapterPath = require.resolve(path.join(root, 'src/db/adapter.js'));
  const fluidsPath = require.resolve(path.join(root, 'src/db/repos/fluidsRepo.js'));
  const storesPath = require.resolve(path.join(root, 'src/db/repos/storesRepo.js'));
  const jobsPath = require.resolve(path.join(root, 'src/db/repos/jobCardsRepo.js'));

  const saved = new Map();
  for (const p of [runtimePath, adapterPath, fluidsPath, storesPath, jobsPath]) {
    saved.set(p, require.cache[p]);
    delete require.cache[p];
  }
  t.after(() => {
    for (const [p, entry] of saved.entries()) {
      if (entry) require.cache[p] = entry;
      else delete require.cache[p];
    }
  });

  const capturedSql = [];
  const makeStubDb = (schema) => ({
    client: 'postgres',
    schema,
    now: () => 'NOW()',
    table(s, name) { return name ? `"${s}"."${name}"` : `"${schema}"."${s}"`; },
    withSchema(s) { return makeStubDb(s); },
    async query(sql) { capturedSql.push(sql); return { rows: [], fields: [], rowCount: 0 }; },
    async get(sql) { capturedSql.push(sql); return undefined; },
    async all(sql) { capturedSql.push(sql); return []; },
    async run(sql) { capturedSql.push(sql); return { changes: 0, lastInsertRowid: null }; },
  });

  require.cache[adapterPath] = { id: adapterPath, filename: adapterPath, loaded: true, exports: { clientName: 'postgres' } };
  require.cache[runtimePath] = {
    id: runtimePath,
    filename: runtimePath,
    loaded: true,
    exports: { workshopDb: async () => makeStubDb('cw'), coreDb: () => makeStubDb('core') },
  };

  const fluids = require(fluidsPath).handlers('fuel');
  const fuelRepo = await fluids.forUser({ id: 1, workshop_id: 1 });
  await fuelRepo.all('SELECT * FROM fuel_issues JOIN fuel_tanks ON fuel_tanks.id = fuel_issues.source_tank_id');
  await fuelRepo.get("SELECT value FROM settings WHERE key = 'fuel.budget_warn_pct'");
  await fuelRepo.all('SELECT * FROM meter_readings');
  await fuelRepo.all('SELECT * FROM stock_ledger');

  assert.match(capturedSql[0], /FROM "core"\."fuel_issues" JOIN "core"\."fuel_tanks"/);
  assert.match(capturedSql[1], /FROM "core"\."settings"/);
  assert.match(capturedSql[2], /FROM "core"\."meter_readings"/);
  assert.match(capturedSql[3], /FROM "cw"\."stock_ledger"/);

  const stores = require(storesPath);
  const storeRepo = await stores.forUser({ id: 1, workshop_id: 1 });
  await storeRepo.get("SELECT value FROM settings WHERE key = 'stock.block_negative_issue'");
  await storeRepo.all('SELECT * FROM grn');
  assert.match(capturedSql[4], /FROM "core"\."settings"/);
  assert.match(capturedSql[5], /FROM "cw"\."grn"/);

  const jobCards = require(jobsPath);
  const jobRepo = await jobCards.forUser({ id: 1, workshop_id: 1 });
  await jobRepo.get("SELECT value FROM settings WHERE key = 'attendance_enabled'");
  await jobRepo.all('SELECT * FROM dual_auth_requests');
  await jobRepo.all('SELECT * FROM job_cards');
  assert.match(capturedSql[6], /FROM "core"\."settings"/);
  assert.match(capturedSql[7], /FROM "core"\."dual_auth_requests"/);
  assert.match(capturedSql[8], /FROM "cw"\."job_cards"/);
});

test('lifecycle.install awaits async onStop promise before exiting on stop signal', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-life-async-'));
  try {
    const lib = path.join(__dirname, '..', 'src', 'lib', 'lifecycle.js').replace(/\\/g, '/');
    const logFile = path.join(tmp, 'async.log').replace(/\\/g, '/');
    const marker = path.join(tmp, 'cleaned.txt').replace(/\\/g, '/');
    const script = `
      const fs = require('fs');
      require('${lib}').install({
        file: '${logFile}',
        onStop: () => new Promise((resolve) => setTimeout(() => {
          fs.writeFileSync('${marker}', 'closed-cleanly');
          resolve();
        }, 60))
      });
      setTimeout(() => process.emit('SIGTERM'), 10);
      setInterval(() => {}, 1000);
    `;
    const r = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', timeout: 15000 });
    assert.equal(r.status, 0);
    assert.equal(fs.existsSync(marker), true, 'async onStop must complete before process.exit(0)');
    assert.equal(fs.readFileSync(marker, 'utf8'), 'closed-cleanly');
    assert.match(fs.readFileSync(logFile, 'utf8'), /STOPPED — asked to stop/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Live PostgreSQL 16 PR 2 verification: savepoints, triggers, cancelled_by BIGINT, and dynamic schema provisioning', {
  skip: process.env.DATABASE_URL ? false : 'Set DATABASE_URL to disposable PostgreSQL 16',
}, async (t) => {
  process.env.DB_CLIENT = 'postgres';
  const { runtimeDb, closeRuntimeDb } = require('../src/db/runtime');
  const { migratePostgres, ensureWorkshopSchema } = require('../src/db/postgres_migrate');
  const db = runtimeDb();
  const dynSchema = `pr2_${randomUUID().replace(/-/g, '').slice(0, 8)}`;

  t.after(async () => {
    try { await db.query(`DROP SCHEMA IF EXISTS "${dynSchema}" CASCADE`); } catch (_) {}
    await closeRuntimeDb();
  });

  await migratePostgres(db);

  // 1. Nested SAVEPOINT rolls back failed inner write while preserving outer tx
  await db.withTransaction(async (tx) => {
    await tx.query('CREATE TEMP TABLE pr2_sp_probe (id INT PRIMARY KEY) ON COMMIT DROP');
    await tx.query('INSERT INTO pr2_sp_probe (id) VALUES (?)', [1]);
    await assert.rejects(
      tx.withTransaction(async (inner) => {
        await inner.query('INSERT INTO pr2_sp_probe (id) VALUES (?)', [2]);
        throw new Error('rollback_savepoint');
      }),
      /rollback_savepoint/
    );
    const rows = await tx.all('SELECT id FROM pr2_sp_probe ORDER BY id');
    assert.deepEqual(rows, [{ id: 1 }]);
  });

  // 2. outsourcing_requests.cancelled_by is BIGINT on canonical core.outsourcing_requests
  const colTypes = await db.all(
    `SELECT table_schema, data_type
       FROM information_schema.columns
      WHERE table_name = 'outsourcing_requests'
        AND column_name = 'cancelled_by'
        AND table_schema IN ('core', 'cw', 'mtr')
      ORDER BY table_schema`
  );
  assert.deepEqual(colTypes, [
    { table_schema: 'core', data_type: 'bigint' },
  ]);

  // 3. stock_transactions immutability triggers block UPDATE & DELETE on canonical core.stock_transactions
  await db.withTransaction(async (tx) => {
    const tag = randomUUID().slice(0, 8);
    await tx.query(
      `SELECT setval(pg_get_serial_sequence('core.stock_items', 'id'), GREATEST(COALESCE(MAX(id), 1), 1), COUNT(*) > 0) FROM core.stock_items`
    );
    const stockItem = await tx.run(
      `INSERT INTO core.stock_items (code, section, name, item_key, source_table, part_number)
       VALUES (?, 'general', 'PR2 Probe Item', ?, 'pr2_probe', 'PR2-PROBE')`,
      [`PR2-SI-${tag}`, `pr2:${tag}`],
      { returning: 'id' }
    );
    const storeLoc = await tx.run(
      `INSERT INTO core.store_locations (code, name, store_type, active)
       VALUES (?, 'PR2 Probe Store', 'MAIN_WORKSHOP_STORE', TRUE)`,
      [`PR2-LOC-${tag}`],
      { returning: 'id' }
    );
    const ins = await tx.run(
      `INSERT INTO core.stock_transactions
         (txn_no, stock_item_id, part_number, store_id, txn_type, qty_delta, balance_before, balance_after)
       VALUES (?, ?, 'PR2-PROBE', ?, 'ADJUSTMENT', 1, 0, 1)`,
      [`PR2-TXN-${tag}`, stockItem.lastInsertRowid, storeLoc.lastInsertRowid],
      { returning: 'id' }
    );
    await assert.rejects(
      tx.withTransaction(async (inner) => {
        await inner.run('UPDATE core.stock_transactions SET qty_delta = 2 WHERE id = ?', [ins.lastInsertRowid]);
      }),
      /stock_transactions is immutable/
    );
    await assert.rejects(
      tx.withTransaction(async (inner) => {
        await inner.run('DELETE FROM core.stock_transactions WHERE id = ?', [ins.lastInsertRowid]);
      }),
      /stock_transactions is immutable/
    );
    throw Object.assign(new Error('__cleanup_tx__'), { cleanup: true });
  }).catch((err) => { if (!err?.cleanup) throw err; });

  // 4. Hydraulic LabourBills immutability triggers block DELETE and CLOSED UPDATE
  await db.withTransaction(async (tx) => {
    const billNo = `PR2-LB-${randomUUID().slice(0, 8)}`;
    const ins = await tx.run(
      `INSERT INTO hydraulic."LabourBills"
         ("BillNo", "Status", "TriggerCodes", "TriggerReason", "TotalAmount", "JobCount", "ContentHash")
       VALUES (?, 'CLOSED', 'AMOUNT', 'PR2 Trigger Probe', 15000, 1, ?)`,
      [billNo, '0'.repeat(64)],
      { returning: '"BillID"' }
    );
    assert.ok(ins.lastInsertRowid);
    await assert.rejects(
      tx.withTransaction(async (inner) => {
        await inner.run('UPDATE hydraulic."LabourBills" SET "TotalAmount" = 999 WHERE "BillID" = ?', [ins.lastInsertRowid]);
      }),
      /closed labour bill is sealed/i
    );
    await assert.rejects(
      tx.withTransaction(async (inner) => {
        await inner.run('DELETE FROM hydraulic."LabourBills" WHERE "BillID" = ?', [ins.lastInsertRowid]);
      }),
      /never be deleted/i
    );
    throw Object.assign(new Error('__cleanup_tx__'), { cleanup: true });
  }).catch((err) => { if (!err?.cleanup) throw err; });

  // 5. Dynamic workshop schema provisioning clones cw tables + workshop triggers cleanly
  const prov = await ensureWorkshopSchema(db, dynSchema);
  assert.equal(prov.schema, dynSchema);
  const trgs = await db.all(
    `SELECT trigger_name FROM information_schema.triggers
      WHERE event_object_schema = ? AND trigger_name IN ('trg_mrn_target_store', 'trg_grn_phys_store')
      ORDER BY trigger_name`,
    [dynSchema]
  );
  assert.equal(trgs.length, 2);
});
