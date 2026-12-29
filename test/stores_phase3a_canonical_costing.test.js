'use strict';

/**
 * PR 3A Test Suite — Unified Multi-Workshop CanonicalCostingService, Migration 009,
 * and Audited Phase 3 Reconciliation CLI (PostgreSQL 16+).
 *
 * Covers:
 *  - Offline unit & static guards (always run in `npm run test:unit`, zero DB required):
 *    1. Feature flag `USE_CANONICAL_COSTING` defaults strictly to `false` + truthy/falsy parsing
 *    2. Valid year/month guards (`2000..2100`), TZ-safe `extractYearMonth`, `historicalTotal`
 *       (Decision #4: preserve `recorded_cost > 0`, refresh live when `recorded_cost = 0`)
 *    3. Exact 11-bucket `sumVmcBuckets` integer-cent math & multi-workshop fuel ownership
 *    4. Reconciliation CLI arg parser & deterministic `plan_sha256` (sensitive to `--include-fuzzy-grn-prices`)
 *    5. Static guards: PG-only (no SQLite), migration 009 strictly additive (zero DROP TABLE/COLUMN),
 *       `.env.example` documents `USE_CANONICAL_COSTING=false`
 *  - Live PostgreSQL 16 integration suite (CI-gated on `DATABASE_URL`):
 *    1. Migration 009 idempotency, additive columns, constraints/indexes across `cw`, `mtr`, and dynamic schema
 *    2. Concurrent `syncJobCost` race safety (`Promise.all` x 8 parallel workers -> strictly 1 `job_costs` row),
 *       `UNIQUE (job_id)` rejection of raw duplicate inserts (`23505`), voided issue/oil exclusion,
 *       field km + approved fabrication overhead -> `other_cost`
 *    3. Full 11-bucket `vehicle_monthly_costs` accuracy with ZERO `service_filters` double-counting
 *       between `filter_cost` and `service_cost`, plus multi-workshop (`cw` + `mtr`) rollup without
 *       fuel double-counting
 *    4. End-to-end `scripts/reconcile_costing_phase3.js` dry-run -> CSV/JSON artifacts -> security gates
 *       (`BACKUP_NOT_VERIFIED`, `INVALID_CONFIRM_PLAN`, `PLAN_HASH_MISMATCH`) -> `--apply` ->
 *       lossless `core.job_costs_dedupe_archive` -> `UNIQUE (job_id)` re-enforcement ->
 *       deterministic-only backfill (fuzzy GRN exported only, voided excluded) ->
 *       historical `recorded_cost > 0` preserved vs `= 0` refreshed -> pre-2000 date quarantine ->
 *       post-apply zero-drift idempotency
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const CanonicalCostingService = require('../src/services/costing/CanonicalCostingService');
const reconcilePhase3 = require('../scripts/reconcile_costing_phase3');

const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

// ===========================================================================
// 1. OFFLINE UNIT & STATIC GUARDS (Always run, zero DB required)
// ===========================================================================

test('PR 3A unit: feature flag defaults false, date/year guards, historicalTotal & 11-bucket VMC math', () => {
  // Feature flag defaults strictly to false
  assert.equal(CanonicalCostingService.isCanonicalCostingEnabled({}), false);
  assert.equal(CanonicalCostingService.isCanonicalCostingEnabled({ USE_CANONICAL_COSTING: '' }), false);
  assert.equal(CanonicalCostingService.isCanonicalCostingEnabled({ USE_CANONICAL_COSTING: '0' }), false);
  assert.equal(CanonicalCostingService.isCanonicalCostingEnabled({ USE_CANONICAL_COSTING: 'false' }), false);
  assert.equal(CanonicalCostingService.isCanonicalCostingEnabled({ USE_CANONICAL_COSTING: 'FALSE' }), false);
  assert.equal(CanonicalCostingService.isCanonicalCostingEnabled({ USE_CANONICAL_COSTING: 'no' }), false);

  // Explicit truthy opt-ins
  assert.equal(CanonicalCostingService.isCanonicalCostingEnabled({ USE_CANONICAL_COSTING: '1' }), true);
  assert.equal(CanonicalCostingService.isCanonicalCostingEnabled({ USE_CANONICAL_COSTING: 'true' }), true);
  assert.equal(CanonicalCostingService.isCanonicalCostingEnabled({ USE_CANONICAL_COSTING: 'TRUE' }), true);
  assert.equal(CanonicalCostingService.isCanonicalCostingEnabled({ USE_CANONICAL_COSTING: 'yes' }), true);
  assert.equal(CanonicalCostingService.isCanonicalCostingEnabled({ USE_CANONICAL_COSTING: 'on' }), true);

  // Corrupted date quarantine guard (year < 2000 || year > 2100)
  assert.equal(CanonicalCostingService.isValidCostYear(1), false);
  assert.equal(CanonicalCostingService.isValidCostYear(9), false);
  assert.equal(CanonicalCostingService.isValidCostYear(15), false);
  assert.equal(CanonicalCostingService.isValidCostYear(1999), false);
  assert.equal(CanonicalCostingService.isValidCostYear(2000), true);
  assert.equal(CanonicalCostingService.isValidCostYear(2026), true);
  assert.equal(CanonicalCostingService.isValidCostYear(2100), true);
  assert.equal(CanonicalCostingService.isValidCostYear(2101), false);

  const badYm = CanonicalCostingService.extractYearMonth('0009-11-28');
  assert.equal(badYm.year, 9);
  assert.equal(badYm.month, 11);
  assert.equal(badYm.valid, false);

  const localDec1 = new Date(2026, 11, 1);
  const okYm = CanonicalCostingService.extractYearMonth(localDec1);
  assert.deepEqual(okYm, { year: 2026, month: 12, ym: '2026-12', valid: true });

  // Decision #4: Historical total policy
  assert.equal(CanonicalCostingService.historicalTotal({ is_historical: false, recorded_cost: 99999 }, 12345.67), 12345.67);
  assert.equal(CanonicalCostingService.historicalTotal({ is_historical: true, recorded_cost: 95000, total_cost: 5000 }, 12000), 95000);
  assert.equal(CanonicalCostingService.historicalTotal({ is_historical: true, recorded_cost: 0, total_cost: 5000 }, 18500.5), 18500.5);
  assert.equal(CanonicalCostingService.historicalTotal({ is_historical: true, recorded_cost: null, total_cost: 5000 }, 18500.5), 18500.5);
  assert.equal(CanonicalCostingService.historicalTotal({ is_historical: true, recorded_cost: 0, total_cost: 5000 }, 0), 5000);

  // Multi-workshop fuel ownership & schema validation
  assert.equal(CanonicalCostingService.defaultIncludeFuelForSchema('cw'), true);
  assert.equal(CanonicalCostingService.defaultIncludeFuelForSchema('mtr'), false);
  assert.equal(CanonicalCostingService.defaultIncludeFuelForSchema('gws'), false);
  assert.throws(() => CanonicalCostingService.assertWorkshopSchema('core'), /Invalid workshop schema/);
  assert.throws(() => CanonicalCostingService.assertWorkshopSchema('public'), /Invalid workshop schema/);
  assert.throws(() => CanonicalCostingService.assertWorkshopSchema('hydraulic'), /Invalid workshop schema/);

  // Exact 11-bucket cent-level VMC math
  assert.equal(CanonicalCostingService.VMC_BUCKETS.length, 11);
  const total = CanonicalCostingService.sumVmcBuckets({
    fuel_cost: 100.1,
    oil_cost: 20.2,
    filter_cost: 5.05,
    battery_cost: 50.0,
    parts_cost: 30.33,
    labour_cost: 15.12,
    service_cost: 40.4,
    tyre_cost: 60.6,
    external_cost: 10.1,
    general_cost: 2.05,
    other_cost: 1.05,
  });
  assert.equal(total, 335);

  // CLI arg parser & deterministic plan_sha256
  const defArgs = reconcilePhase3.parseCliArgs([]);
  assert.equal(defArgs.dryRun, true);
  assert.equal(defArgs.apply, false);
  assert.equal(defArgs.includeFuzzyGrnPrices, false);
  assert.equal(defArgs.schemas, 'all');

  const applyArgs = reconcilePhase3.parseCliArgs([
    '--apply', '--confirm-plan', 'a'.repeat(64), '--backup-verified',
    '--include-fuzzy-grn-prices', '--schemas', 'cw,mtr', '--out', './tmp',
  ]);
  assert.equal(applyArgs.apply, true);
  assert.equal(applyArgs.dryRun, false);
  assert.equal(applyArgs.backupVerified, true);
  assert.equal(applyArgs.includeFuzzyGrnPrices, true);
  assert.deepEqual(applyArgs.schemas, ['cw', 'mtr']);
  assert.equal(applyArgs.outDir, './tmp');

  const samplePlan = {
    schema_version: 'phase3a-costing-reconcile-v1',
    generated_at: '2026-12-29T00:00:00.000Z',
    include_fuzzy_grn_prices: false,
    schemas: ['cw'],
    by_schema: {
      cw: {
        missing_unique_constraint: false,
        duplicate_job_costs: [],
        stale_non_closed_snapshots: [],
        missing_job_parts: [],
        deterministic_price_backfills: [],
        fuzzy_grn_price_review: [],
        job_sync_targets: [],
        vmc_updates: [],
        quarantined_dates: [],
      },
    },
  };
  const h1 = reconcilePhase3.computePlanSha256(samplePlan);
  const h2 = reconcilePhase3.computePlanSha256({ ...samplePlan, generated_at: '2099-01-01T00:00:00.000Z' });
  const h3 = reconcilePhase3.computePlanSha256({ ...samplePlan, include_fuzzy_grn_prices: true });
  assert.match(h1, /^[a-f0-9]{64}$/);
  assert.equal(h1, h2, 'plan_sha256 must ignore volatile generated_at timestamp');
  assert.notEqual(h1, h3, 'plan_sha256 must change when include_fuzzy_grn_prices flips');
});

test('PR 3A static guards: PG-only service & CLI, strictly additive migration 009, .env.example flag', () => {
  const svcSrc = fs.readFileSync(path.join(ROOT, 'src/services/costing/CanonicalCostingService.js'), 'utf8');
  const cliSrc = fs.readFileSync(path.join(ROOT, 'scripts/reconcile_costing_phase3.js'), 'utf8');
  const migSql = fs.readFileSync(path.join(ROOT, 'src/db/pg_migrations/009_canonical_costing_constraints.sql'), 'utf8');
  const envEx = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');

  for (const [label, src] of [['CanonicalCostingService.js', svcSrc], ['reconcile_costing_phase3.js', cliSrc]]) {
    assert.doesNotMatch(src, /better-sqlite3|sqlite_master|PRAGMA/i, `${label} must be PostgreSQL 16+ only`);
  }
  assert.match(svcSrc, /ON CONFLICT \(job_id\) DO UPDATE/i, 'CanonicalCostingService must upsert job_costs atomically');
  assert.match(svcSrc, /FOR UPDATE/i, 'CanonicalCostingService must lock job_cards FOR UPDATE');
  assert.match(cliSrc, /SET TRANSACTION READ ONLY/i, 'reconcile_costing_phase3 dry-run must use READ ONLY tx');
  assert.match(cliSrc, /SET TRANSACTION ISOLATION LEVEL SERIALIZABLE/i, 'reconcile_costing_phase3 apply must use SERIALIZABLE tx');

  // Strictly additive migration 009 (zero destructive drops)
  assert.doesNotMatch(migSql, /\bDROP\s+TABLE\b/i, 'Migration 009 must never DROP TABLE');
  assert.doesNotMatch(migSql, /\bDROP\s+COLUMN\b/i, 'Migration 009 must never DROP COLUMN');
  assert.match(migSql, /CREATE TABLE IF NOT EXISTS core\.job_costs_dedupe_archive/i);
  assert.match(migSql, /wo_ensure_workshop_009_costing/i);
  assert.match(migSql, /uq_job_costs_job_id/i);
  assert.match(migSql, /uq_job_parts_issue_source/i);

  assert.match(envEx, /^USE_CANONICAL_COSTING=false$/m);

  // package.json registers this suite in test, test:unit, and test:pg
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  for (const scriptName of ['test', 'test:unit', 'test:pg']) {
    assert.match(
      String(pkg.scripts[scriptName] || ''),
      /test\/stores_phase3a_canonical_costing\.test\.js/,
      `package.json scripts.${scriptName} must include test/stores_phase3a_canonical_costing.test.js`
    );
  }
});

// ===========================================================================
// 2. LIVE POSTGRESQL 16 INTEGRATION & CONCURRENCY SUITE
// ===========================================================================

test('PR 3A PostgreSQL 16 integration: migration 009, concurrent syncJobCost, 11-bucket VMC, and reconcile CLI', {
  skip: process.env.DATABASE_URL ? false : 'Set DATABASE_URL to isolated PostgreSQL 16 test DB',
}, async (t) => {
  const { createAdapter } = require('../src/db/adapter');
  const { migratePostgres, ensureWorkshopSchema } = require('../src/db/postgres_migrate');
  const { invalidateSchemaCache } = require('../src/db/runtime');

  const db = createAdapter();
  const tag = randomUUID().slice(0, 8).toUpperCase();
  const dynSchema = `p3a_${tag.toLowerCase()}`;

  const created = {
    assets: [],
    cwJobs: [],
    mtrJobs: [],
    cwServices: [],
    cwFilters: [],
    cwStoreItems: [],
    stockItems: [],
    fuelIds: [],
    cwProducts: [],
  };

  async function ensureWorkshopId(code) {
    const row = await db.get(`SELECT id::bigint AS id FROM core.workshops WHERE LOWER(code) = LOWER(?) LIMIT 1`, [code]);
    if (row) return Number(row.id);
    const ins = await db.run(
      `INSERT INTO core.workshops (code, name, active, is_default) VALUES (?, ?, TRUE, FALSE)`,
      [code.toUpperCase(), `Workshop ${code.toUpperCase()}`],
      { returning: 'id' }
    );
    return Number(ins.lastInsertRowid);
  }

  async function makeAsset(suffix) {
    const code = `P3A-${tag}-${suffix}`;
    const codeNorm = code.toLowerCase().replace(/[^a-z0-9]/g, '');
    const ins = await db.run(
      `INSERT INTO core.assets (code, code_norm, registration, category, status) VALUES (?, ?, ?, 'Truck', 'active')`,
      [code, codeNorm, code],
      { returning: 'id' }
    );
    const id = Number(ins.lastInsertRowid);
    created.assets.push(id);
    return id;
  }

  async function ensureMainStoreId() {
    const row = await db.get(`SELECT id::bigint AS id FROM core.store_locations WHERE active IS TRUE ORDER BY id ASC LIMIT 1`);
    if (row) return Number(row.id);
    const wsId = await ensureWorkshopId('CW');
    const ins = await db.run(
      `INSERT INTO core.store_locations (code, name, store_type, workshop_id, active, is_default)
       VALUES (?, 'Phase3A Store', 'MAIN_WORKSHOP_STORE', ?, TRUE, TRUE)`,
      [`P3A-ST-${tag}`, wsId],
      { returning: 'id' }
    );
    return Number(ins.lastInsertRowid);
  }

  try {
    // -----------------------------------------------------------------------
    // 1. Migration 009 idempotency + ensureWorkshopSchema parity
    // -----------------------------------------------------------------------
    await t.test('1. Migration 009 additive columns, constraints & dynamic workshop provisioning', async () => {
      await migratePostgres(db);
      await migratePostgres(db);

      // Verify core.job_costs_dedupe_archive exists
      const archTbl = await db.get(
        `SELECT table_name FROM information_schema.tables
          WHERE table_schema = 'core' AND table_name = 'job_costs_dedupe_archive'`
      );
      assert.ok(archTbl, 'core.job_costs_dedupe_archive must exist');

      for (const schema of ['cw', 'mtr']) {
        const jcCols = (await db.all(
          `SELECT column_name FROM information_schema.columns
            WHERE table_schema = ? AND table_name = 'job_costs'
              AND column_name IN ('other_cost', 'updated_at', 'formula_version')
            ORDER BY column_name`,
          [schema]
        )).map((r) => r.column_name);
        assert.deepEqual(jcCols, ['formula_version', 'other_cost', 'updated_at'], `${schema}.job_costs additive columns`);

        const vmcCols = (await db.all(
          `SELECT column_name FROM information_schema.columns
            WHERE table_schema = ? AND table_name = 'vehicle_monthly_costs'
              AND column_name IN ('service_cost', 'tyre_cost', 'external_cost', 'general_cost', 'other_cost')
            ORDER BY column_name`,
          [schema]
        )).map((r) => r.column_name);
        assert.deepEqual(
          vmcCols,
          ['external_cost', 'general_cost', 'other_cost', 'service_cost', 'tyre_cost'],
          `${schema}.vehicle_monthly_costs additive buckets`
        );

        const uqJc = await db.get(
          `SELECT conname FROM pg_constraint c
             JOIN pg_class cl ON cl.oid = c.conrelid
             JOIN pg_namespace n ON n.oid = cl.relnamespace
            WHERE n.nspname = ? AND cl.relname = 'job_costs' AND c.contype = 'u'`,
          [schema]
        );
        assert.ok(uqJc, `${schema}.job_costs must have UNIQUE (job_id) constraint`);

        const uqJp = await db.get(
          `SELECT indexname FROM pg_indexes
            WHERE schemaname = ? AND tablename = 'job_parts' AND indexname = 'uq_job_parts_issue_source'`,
          [schema]
        );
        assert.ok(uqJp, `${schema}.job_parts must have partial unique index uq_job_parts_issue_source`);
      }

      // Dynamic workshop provisioning invokes wo_ensure_workshop_009_costing
      await ensureWorkshopSchema(db, dynSchema);
      const dynUq = await db.get(
        `SELECT conname FROM pg_constraint c
           JOIN pg_class cl ON cl.oid = c.conrelid
           JOIN pg_namespace n ON n.oid = cl.relnamespace
          WHERE n.nspname = ? AND cl.relname = 'job_costs' AND c.contype = 'u'`,
        [dynSchema]
      );
      assert.ok(dynUq, `Dynamic schema ${dynSchema}.job_costs must inherit UNIQUE (job_id)`);
      await db.query(`DROP SCHEMA IF EXISTS "${dynSchema}" CASCADE`);
      invalidateSchemaCache();
    });

    const cwWsId = await ensureWorkshopId('CW');
    const mtrWsId = await ensureWorkshopId('MTR');
    const storeId = await ensureMainStoreId();

    // -----------------------------------------------------------------------
    // 2. Concurrent syncJobCost (8 parallel workers) + voided exclusions + fab/field other_cost
    // -----------------------------------------------------------------------
    await t.test('2. Concurrent syncJobCost race safety (8 parallel workers), voided exclusions & fabrication/field other_cost', async () => {
      const assetId = await makeAsset('CONC');
      const mechName = `P3A-MECH-${tag}`;
      await db.run(
        `INSERT INTO cw.labour_rates (mechanic, rate, effective_from) VALUES (?, 600, '2020-01-01')`,
        [mechName]
      );
      const prodIns = await db.run(
        `INSERT INTO core.products (name, unit, unit_price) VALUES (?, 'L', 900)`,
        [`P3A-OIL-${tag}`],
        { returning: 'id' }
      );
      const productId = Number(prodIns.lastInsertRowid);
      created.cwProducts.push(productId);

      // Repair job (CLOSED, field = TRUE, 50km @ LKR 40 = 2,000 field_cost)
      const jIns = await db.run(
        `INSERT INTO cw.job_cards
           (job_no, type, status, asset_id, workshop_id, description, requested_at, completed_at, closed_at,
            field, field_km, field_km_rate)
         VALUES (?, 'repair', 'CLOSED', ?, ?, 'P3A Concurrent Sync', '2029-04-10T04:00:00Z', '2029-04-12T06:00:00Z', '2029-04-12T08:00:00Z',
                 TRUE, 50, 40)`,
        [`P3A-${tag}-CONC`, assetId, cwWsId],
        { returning: 'id' }
      );
      const jobId = Number(jIns.lastInsertRowid);
      created.cwJobs.push(jobId);

      // Daily work: 5h @ 600 = 3,000
      await db.run(
        `INSERT INTO cw.job_daily_work (job_id, work_date, mechanic, description, hours, is_external)
         VALUES (?, '2029-04-11', ?, 'Overhaul', 5, FALSE)`,
        [jobId, mechName]
      );

      // Active issue + job_part: 2 @ 2,500 = 5,000
      const issActive = await db.run(
        `INSERT INTO cw.issues (job_id, asset_id, description, category, qty, unit_price, issue_date, voided)
         VALUES (?, ?, 'Piston Ring Set', 'Spares', 2, 2500, '2029-04-11', FALSE)`,
        [jobId, assetId],
        { returning: 'id' }
      );
      await db.run(
        `INSERT INTO cw.job_parts (job_id, source_type, source_id, description, qty, unit_price)
         VALUES (?, 'issue', ?, 'Piston Ring Set', 2, 2500)`,
        [jobId, Number(issActive.lastInsertRowid)]
      );

      // VOIDED issue + job_part: 1 @ 7,777 -> MUST be excluded!
      const issVoided = await db.run(
        `INSERT INTO cw.issues (job_id, asset_id, description, category, qty, unit_price, issue_date, voided)
         VALUES (?, ?, 'Voided Bearing', 'Spares', 1, 7777, '2029-04-11', TRUE)`,
        [jobId, assetId],
        { returning: 'id' }
      );
      await db.run(
        `INSERT INTO cw.job_parts (job_id, source_type, source_id, description, qty, unit_price)
         VALUES (?, 'issue', ?, 'Voided Bearing', 1, 7777)`,
        [jobId, Number(issVoided.lastInsertRowid)]
      );

      // Active oil (2L @ 900 = 1,800) + VOIDED oil (5L @ 900 = 4,500 -> MUST be excluded!)
      await db.run(
        `INSERT INTO cw.stock_ledger (product_id, kind, qty, balance_after, unit_price, asset_id, job_id, txn_date, voided)
         VALUES (?, 'issue', -2, 10, 900, ?, ?, '2029-04-11', FALSE)`,
        [productId, assetId, jobId]
      );
      await db.run(
        `INSERT INTO cw.stock_ledger (product_id, kind, qty, balance_after, unit_price, asset_id, job_id, txn_date, voided)
         VALUES (?, 'issue', -5, 5, 900, ?, ?, '2029-04-11', TRUE)`,
        [productId, assetId, jobId]
      );

      // Fire 8 concurrent syncJobCost calls in parallel
      const results = await Promise.all(
        Array.from({ length: 8 }, () => CanonicalCostingService.syncJobCost(db, 'cw', jobId))
      );
      for (const res of results) {
        assert.equal(res.labour_cost, 3000);
        assert.equal(res.material_cost, 5000, 'Voided issue job_part must be excluded');
        assert.equal(res.oil_cost, 1800, 'Voided stock_ledger oil must be excluded');
        assert.equal(res.other_cost, 2000, 'Field cost must reconcile into other_cost');
        assert.equal(res.total_cost, 11800);
      }

      // Strictly 1 snapshot row & UNIQUE (job_id) blocks raw duplicate inserts
      const snapRows = await db.all(`SELECT * FROM cw.job_costs WHERE job_id = ?`, [jobId]);
      assert.equal(snapRows.length, 1, '8 concurrent syncJobCost calls must produce strictly 1 job_costs row');
      assert.equal(r2(snapRows[0].other_cost), 2000);
      assert.equal(r2(snapRows[0].total_cost), 11800);
      assert.equal(snapRows[0].formula_version, CanonicalCostingService.FORMULA_VERSION);

      await assert.rejects(
        db.run(`INSERT INTO cw.job_costs (job_id, total_cost) VALUES (?, 999)`, [jobId]),
        (err) => err && err.code === '23505',
        'UNIQUE (job_id) must reject duplicate job_costs insert'
      );

      // Approved fabrication job overhead & adjustments -> other_cost
      const fabIns = await db.run(
        `INSERT INTO cw.job_cards (job_no, type, status, asset_id, workshop_id, description, requested_at)
         VALUES (?, 'fabrication', 'CLOSED', ?, ?, 'P3A Fab Boom', '2029-04-15T06:00:00Z')`,
        [`P3A-${tag}-FAB`, assetId, cwWsId],
        { returning: 'id' }
      );
      const fabJobId = Number(fabIns.lastInsertRowid);
      created.cwJobs.push(fabJobId);
      await db.run(
        `INSERT INTO cw.job_parts (job_id, source_type, description, qty, unit_price)
         VALUES (?, 'external', 'Steel Plate', 1, 10000)`,
        [fabJobId]
      );
      const sheetIns = await db.run(
        `INSERT INTO cw.fabrication_costing_sheets (job_id, overhead_percentage, status)
         VALUES (?, 10, 'approved')`,
        [fabJobId],
        { returning: 'id' }
      );
      await db.run(
        `INSERT INTO cw.fabrication_costing_adjustments (sheet_id, job_id, kind, description, amount, reason)
         VALUES (?, ?, 'other', 'Welding gas', 2000, 'Approved consumable')`,
        [Number(sheetIns.lastInsertRowid), fabJobId]
      );
      // Base = 10,000, adj = 2,000 -> subtotal 12,000 -> 10% overhead = 1,200 -> fabExtra = 3,200 -> total = 13,200
      const fabSynced = await CanonicalCostingService.syncJobCost(db, 'cw', fabJobId);
      assert.equal(fabSynced.material_cost, 10000);
      assert.equal(fabSynced.fabrication_extra, 3200);
      assert.equal(fabSynced.other_cost, 3200);
      assert.equal(fabSynced.total_cost, 13200);
    });

    // -----------------------------------------------------------------------
    // 3. Full 11-bucket VMC accuracy (zero service_filters double-count) + multi-workshop rollup
    // -----------------------------------------------------------------------
    await t.test('3. 11-bucket VMC zero double-counting (service_filters vs filter_cost) + cw/mtr multi-workshop rollup', async () => {
      const assetId = await makeAsset('VMC11');
      const mechName = `P3A-VMC-MECH-${tag}`;
      await db.run(`INSERT INTO cw.labour_rates (mechanic, rate, effective_from) VALUES (?, 500, '2020-01-01')`, [mechName]);
      await db.run(`INSERT INTO mtr.labour_rates (mechanic, rate, effective_from) VALUES (?, 750, '2020-01-01')`, [mechName]);

      // 3a. Shared core.fuel_issues (+50,000 and -2,500 adjustment = 47,500 net)
      const f1 = `p3a-fuel-pos-${tag}`;
      const f2 = `p3a-fuel-neg-${tag}`;
      created.fuelIds.push(f1, f2);
      await db.run(
        `INSERT INTO core.fuel_issues
           (id, asset_id, asset_code, vehicle_ref, fuel_type, litres, fuel_price_cents, total_cost_cents, issue_date, is_voided)
         VALUES (?, ?, ?, ?, 'AUTO_DIESEL', 100, 50000, 5000000, '2029-05-05', FALSE)`,
        [f1, assetId, `P3A-${tag}-VMC11`, `P3A-${tag}-VMC11`]
      );
      await db.run(
        `INSERT INTO core.fuel_issues
           (id, asset_id, asset_code, vehicle_ref, fuel_type, litres, fuel_price_cents, total_cost_cents, issue_date, is_voided)
         VALUES (?, ?, ?, ?, 'AUTO_DIESEL', -5, 50000, -250000, '2029-05-06', FALSE)`,
        [f2, assetId, `P3A-${tag}-VMC11`, `P3A-${tag}-VMC11`]
      );

      // 3b. CW repair job: labour (12h @ 500 = 6,000), field_cost (30km @ 50 = 1,500 -> other_cost),
      //     manual external job_part (3,500 -> external_cost)
      const cwJobIns = await db.run(
        `INSERT INTO cw.job_cards
           (job_no, type, status, asset_id, workshop_id, description, requested_at, completed_at, closed_at,
            field, field_km, field_km_rate)
         VALUES (?, 'repair', 'CLOSED', ?, ?, 'P3A VMC CW Job', '2029-05-10T04:00:00Z', '2029-05-11T04:00:00Z', '2029-05-11T06:00:00Z',
                 TRUE, 30, 50)`,
        [`P3A-${tag}-VMC-CW`, assetId, cwWsId],
        { returning: 'id' }
      );
      const cwJobId = Number(cwJobIns.lastInsertRowid);
      created.cwJobs.push(cwJobId);
      await db.run(
        `INSERT INTO cw.job_daily_work (job_id, work_date, mechanic, description, hours, is_external)
         VALUES (?, '2029-05-10', ?, 'Brake rebuild', 12, FALSE)`,
        [cwJobId, mechName]
      );
      await db.run(
        `INSERT INTO cw.job_parts (job_id, source_type, description, qty, unit_price, created_at)
         VALUES (?, 'external', 'Machining outside', 1, 3500, '2029-05-10T06:00:00Z')`,
        [cwJobId]
      );

      // 3c. CW issues (parts): 12,000 issued - 2,000 returned = 10,000 net; plus voided 9,999 (excluded!)
      const pIss = await db.run(
        `INSERT INTO cw.issues (job_id, asset_id, description, category, qty, unit_price, issue_date, voided)
         VALUES (?, ?, 'Brake Pads', 'Spares', 6, 2000, '2029-05-10', FALSE)`,
        [cwJobId, assetId],
        { returning: 'id' }
      );
      await db.run(
        `INSERT INTO cw.issue_returns (issue_id, qty, return_date, note) VALUES (?, 1, '2029-05-11', 'Unused')`,
        [Number(pIss.lastInsertRowid)]
      );
      await db.run(
        `INSERT INTO cw.issues (job_id, asset_id, description, category, qty, unit_price, issue_date, voided)
         VALUES (?, ?, 'Voided Pad', 'Spares', 1, 9999, '2029-05-10', TRUE)`,
        [cwJobId, assetId]
      );

      // 3d. CW oil: 4,500 non-service + 1,800 service oil (excluded from oil_cost!)
      const oilProd = await db.run(
        `INSERT INTO core.products (name, unit, unit_price) VALUES (?, 'L', 900)`,
        [`P3A-VMC-OIL-${tag}`],
        { returning: 'id' }
      );
      const oilProdId = Number(oilProd.lastInsertRowid);
      created.cwProducts.push(oilProdId);
      await db.run(
        `INSERT INTO cw.stock_ledger (product_id, kind, qty, balance_after, unit_price, asset_id, txn_date, voided, consumer_type)
         VALUES (?, 'issue', -5, 50, 900, ?, '2029-05-12', FALSE, 'vehicle')`,
        [oilProdId, assetId]
      );
      await db.run(
        `INSERT INTO cw.stock_ledger (product_id, kind, qty, balance_after, unit_price, asset_id, txn_date, voided, consumer_type)
         VALUES (?, 'issue', -2, 48, 900, ?, '2029-05-12', FALSE, 'service')`,
        [oilProdId, assetId]
      );

      // 3e. Service job (15,000) + [SVC#id] filter_stock_ledger mirror (3,200 -> MUST NOT double-count in filter_cost!)
      //     + standalone non-service filter_stock_ledger issue (1,250 -> MUST appear in filter_cost!)
      const svcIns = await db.run(
        `INSERT INTO cw.service_jobs (asset_id, service_date, job_no, parts_subtotal, labour_charge, sundry_amount, grand_total, status)
         VALUES (?, '2029-05-14', ?, 12000, 2400, 600, 15000, 'ACTIVE')`,
        [assetId, `SVC-${tag}`],
        { returning: 'id' }
      );
      const svcId = Number(svcIns.lastInsertRowid);
      created.cwServices.push(svcId);

      const fsIns = await db.run(
        `INSERT INTO cw.filter_stock (filter_type, part_no, qty_in_stock, unit_cost)
         VALUES ('oil_filter', ?, 20, 1250)`,
        [`FLT-${tag}`],
        { returning: 'id' }
      );
      const filterId = Number(fsIns.lastInsertRowid);
      created.cwFilters.push(filterId);

      // Service filter mirror (tagged [SVC#...]) — MUST NOT be added to filter_cost!
      await db.run(
        `INSERT INTO cw.filter_stock_ledger (filter_id, kind, qty, balance_after, asset_id, unit_price, note, txn_date)
         VALUES (?, 'issue', -1, 19, ?, 3200, ?, '2029-05-14')`,
        [filterId, assetId, `[SVC#${svcId}] SVC-${tag}`]
      );
      // Standalone non-service filter issue — MUST appear in filter_cost!
      await db.run(
        `INSERT INTO cw.filter_stock_ledger (filter_id, kind, qty, balance_after, asset_id, unit_price, note, txn_date)
         VALUES (?, 'issue', -1, 18, ?, 1250, 'Direct cab filter replacement', '2029-05-15')`,
        [filterId, assetId]
      );

      // 3f. Tyre (42,000) & Battery (28,000)
      await db.run(
        `INSERT INTO cw.tyre_battery_issues (kind, issue_date, asset_id, qty, unit_price, row_hash)
         VALUES ('battery', '2029-05-16', ?, 1, 28000, ?)`,
        [assetId, `bat-${tag}`]
      );
      await db.run(
        `INSERT INTO cw.tyre_battery_issues (kind, issue_date, asset_id, qty, unit_price, row_hash)
         VALUES ('tyre', '2029-05-16', ?, 2, 21000, ?)`,
        [assetId, `tyre-${tag}`]
      );

      // 3g. Standalone general item txn (750)
      const siIns = await db.run(
        `INSERT INTO cw.store_items (name, unit, is_general, unit_cost)
         VALUES (?, 'nos', TRUE, 750)`,
        [`Cotton Waste ${tag}`],
        { returning: 'id' }
      );
      const siId = Number(siIns.lastInsertRowid);
      created.cwStoreItems.push(siId);
      await db.run(
        `INSERT INTO cw.general_item_txns (store_item_id, txn_type, qty, balance_after, asset_id, unit_price, txn_date)
         VALUES (?, 'issue', -1, 10, ?, 750, '2029-05-17')`,
        [siId, assetId]
      );

      // 3h. Secondary workshop (mtr) repair job on the SAME asset in 2029-05: 4h @ 750 = 3,000
      const mtrJobIns = await db.run(
        `INSERT INTO mtr.job_cards (job_no, type, status, asset_id, workshop_id, description, requested_at, closed_at)
         VALUES (?, 'repair', 'CLOSED', ?, ?, 'P3A MTR Repair', '2029-05-18T04:00:00Z', '2029-05-18T08:00:00Z')`,
        [`P3A-${tag}-VMC-MTR`, assetId, mtrWsId],
        { returning: 'id' }
      );
      const mtrJobId = Number(mtrJobIns.lastInsertRowid);
      created.mtrJobs.push(mtrJobId);
      await db.run(
        `INSERT INTO mtr.job_daily_work (job_id, work_date, mechanic, description, hours, is_external)
         VALUES (?, '2029-05-18', ?, 'MTR weld', 4, FALSE)`,
        [mtrJobId, mechName]
      );

      // Sync both jobs & rebuild VMC for cw and mtr
      await CanonicalCostingService.syncJobCost(db, 'cw', cwJobId);
      await CanonicalCostingService.syncJobCost(db, 'mtr', mtrJobId);
      const cwVmc = await CanonicalCostingService.recalcVehicleMonth(db, 'cw', assetId, 2029, 5);
      const mtrVmc = await CanonicalCostingService.recalcVehicleMonth(db, 'mtr', assetId, 2029, 5);

      assert.equal(cwVmc.fuel_cost, 47500);
      assert.equal(cwVmc.oil_cost, 4500);
      assert.equal(cwVmc.filter_cost, 1250, 'service_filters [SVC#...] mirror MUST NOT be double-counted in filter_cost');
      assert.equal(cwVmc.battery_cost, 28000);
      assert.equal(cwVmc.parts_cost, 10000);
      assert.equal(cwVmc.labour_cost, 6000);
      assert.equal(cwVmc.service_cost, 15000);
      assert.equal(cwVmc.tyre_cost, 42000);
      assert.equal(cwVmc.external_cost, 3500);
      assert.equal(cwVmc.general_cost, 750);
      assert.equal(cwVmc.other_cost, 1500);
      assert.equal(cwVmc.total_cost, 160000, 'All 11 VMC buckets must sum cleanly to total_cost to the cent');
      assert.equal(cwVmc.total_cost, CanonicalCostingService.sumVmcBuckets(cwVmc));

      assert.equal(mtrVmc.fuel_cost, 0, 'Secondary schema mtr must NOT duplicate shared core.fuel_issues');
      assert.equal(mtrVmc.labour_cost, 3000);
      assert.equal(mtrVmc.total_cost, 3000);

      // Multi-workshop merged rollup across cw + mtr (fuel counted ONCE, labour = 6000 + 3000 = 9000)
      const fleet = await CanonicalCostingService.getFleetPeriodCosts(db, {
        schemas: ['cw', 'mtr'],
        fromYm: '2029-05',
        toYm: '2029-05',
        assetId,
      });
      assert.equal(fleet.totals.fuel_cost, 47500, 'Merged multi-workshop fuel_cost must count core.fuel_issues ONCE');
      assert.equal(fleet.totals.labour_cost, 9000);
      assert.equal(fleet.totals.filter_cost, 1250);
      assert.equal(fleet.totals.service_cost, 15000);
      assert.equal(fleet.totals.total_cost, 163000);

      // Corrupted pre-2000 date guard in recalcVehicleMonth
      const skipped = await CanonicalCostingService.recalcVehicleMonth(db, 'cw', assetId, 9, 11);
      assert.equal(skipped.skipped, true);
      assert.equal(skipped.reason, 'invalid_year_month');
    });

    // -----------------------------------------------------------------------
    // 4. End-to-End reconcile_costing_phase3.js dry-run, gates, apply & zero-drift parity
    // -----------------------------------------------------------------------
    await t.test('4. reconcile_costing_phase3.js dry-run, security gates, lossless dedupe, deterministic backfill & zero-drift parity', async () => {
      const assetId = await makeAsset('REC');
      const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-p3a-rec-'));

      // Temporarily drop uq_job_costs_job_id on cw to simulate pre-reconcile live production duplicates
      await db.query(`ALTER TABLE cw.job_costs DROP CONSTRAINT IF EXISTS uq_job_costs_job_id`);

      try {
        // 4a. CLOSED job with 3 duplicate job_costs rows (spread = 5,000)
        const dupJobIns = await db.run(
          `INSERT INTO cw.job_cards (job_no, type, status, asset_id, workshop_id, description, requested_at, closed_at, total_cost)
           VALUES (?, 'repair', 'CLOSED', ?, ?, 'P3A Dup Snap Job', '2029-06-05T04:00:00Z', '2029-06-06T04:00:00Z', 10000)`,
          [`P3A-${tag}-DUP`, assetId, cwWsId],
          { returning: 'id' }
        );
        const dupJobId = Number(dupJobIns.lastInsertRowid);
        created.cwJobs.push(dupJobId);
        await db.run(
          `INSERT INTO cw.job_parts (job_id, source_type, description, qty, unit_price) VALUES (?, 'external', 'Pump Assy', 1, 10000)`,
          [dupJobId]
        );
        await db.run(`INSERT INTO cw.job_costs (job_id, material_cost, total_cost) VALUES (?, 5000, 5000)`, [dupJobId]);
        await db.run(`INSERT INTO cw.job_costs (job_id, material_cost, total_cost) VALUES (?, 8000, 8000)`, [dupJobId]);
        await db.run(`INSERT INTO cw.job_costs (job_id, material_cost, total_cost) VALUES (?, 10000, 10000)`, [dupJobId]);

        // 4b. Non-closed job with stale job_costs row
        const openStaleIns = await db.run(
          `INSERT INTO cw.job_cards (job_no, type, status, asset_id, workshop_id, description, requested_at)
           VALUES (?, 'repair', 'IN_PROGRESS', ?, ?, 'P3A Stale Open Snap', '2029-06-07T04:00:00Z')`,
          [`P3A-${tag}-STALE`, assetId, cwWsId],
          { returning: 'id' }
        );
        const openStaleJobId = Number(openStaleIns.lastInsertRowid);
        created.cwJobs.push(openStaleJobId);
        await db.run(`INSERT INTO cw.job_costs (job_id, total_cost) VALUES (?, 1234)`, [openStaleJobId]);

        // 4c. Active job-linked issue missing job_parts (LKR 8,500) + zero-cost backfill tests
        const bfJobIns = await db.run(
          `INSERT INTO cw.job_cards (job_no, type, status, asset_id, workshop_id, description, requested_at, closed_at)
           VALUES (?, 'repair', 'CLOSED', ?, ?, 'P3A Backfill Job', '2029-06-10T04:00:00Z', '2029-06-11T04:00:00Z')`,
          [`P3A-${tag}-BF`, assetId, cwWsId],
          { returning: 'id' }
        );
        const bfJobId = Number(bfJobIns.lastInsertRowid);
        created.cwJobs.push(bfJobId);

        // Missing job_parts row for priced active issue (8,500)
        const orphanIssIns = await db.run(
          `INSERT INTO cw.issues (job_id, asset_id, description, category, qty, unit_price, issue_date, voided)
           VALUES (?, ?, 'Alternator Repair Kit', 'Spares', 1, 8500, '2029-06-10', FALSE)`,
          [bfJobId, assetId],
          { returning: 'id' }
        );
        const orphanIssId = Number(orphanIssIns.lastInsertRowid);

        // Deterministic match A: direct mrn_line_id -> GRN (unit_price = 2,200 x 2 = 4,400)
        const mrnIns = await db.run(
          `INSERT INTO cw.mrn (mrn_no, req_date, job_id, status) VALUES (?, '2029-06-09', ?, 'open')`,
          [`MRN-P3A-${tag}`, bfJobId],
          { returning: 'id' }
        );
        const mrnId = Number(mrnIns.lastInsertRowid);
        const mlIns = await db.run(
          `INSERT INTO cw.mrn_lines (mrn_id, description, qty) VALUES (?, ?, 2)`,
          [mrnId, `Direct MRN Bearing ${tag}`],
          { returning: 'id' }
        );
        const mrnLineId = Number(mlIns.lastInsertRowid);
        await db.run(
          `INSERT INTO cw.grn (grn_no, mrn_id, mrn_line_id, description, qty, unit_price, status)
           VALUES (?, ?, ?, ?, 2, 2200, 'approved')`,
          [`GRN-P3A-D-${tag}`, mrnId, mrnLineId, `Direct MRN Bearing ${tag}`]
        );
        const jpDirectIns = await db.run(
          `INSERT INTO cw.job_parts (job_id, source_type, mrn_line_id, description, qty, unit_price)
           VALUES (?, 'grn', ?, ?, 2, 0)`,
          [bfJobId, mrnLineId, `Direct MRN Bearing ${tag}`],
          { returning: 'id' }
        );
        const jpDirectId = Number(jpDirectIns.lastInsertRowid);

        // Deterministic match B: canonical WAC via core.stock_item_balances (wac = 1,750 x 2 = 3,500)
        const stIns = await db.run(
          `INSERT INTO core.stock_items (code, item_key, name, section, item_type, source_table, default_wac_unit_cost, active)
           VALUES (?, ?, ?, 'general', 'part', 'store_items', 1750, TRUE)`,
          [`P3A-SI-${tag}`, `general:p3a-wac-seal-${tag.toLowerCase()}`, `Canonical WAC Seal ${tag}`],
          { returning: 'id' }
        );
        const stockItemId = Number(stIns.lastInsertRowid);
        created.stockItems.push(stockItemId);
        await db.run(
          `INSERT INTO core.stock_item_balances (stock_item_id, store_id, on_hand_qty, wac_unit_cost, inventory_value_cents)
           VALUES (?, ?, 10, 1750, 1750000)`,
          [stockItemId, storeId]
        );
        const wacIssIns = await db.run(
          `INSERT INTO cw.issues (job_id, asset_id, stock_item_id, description, category, qty, unit_price, issue_date, voided)
           VALUES (?, ?, ?, ?, 'Spares', 2, 0, '2029-06-10', FALSE)`,
          [bfJobId, assetId, stockItemId, `Canonical WAC Seal ${tag}`],
          { returning: 'id' }
        );
        const wacIssId = Number(wacIssIns.lastInsertRowid);
        const jpWacIns = await db.run(
          `INSERT INTO cw.job_parts (job_id, source_type, source_id, description, qty, unit_price)
           VALUES (?, 'issue', ?, ?, 2, 0)`,
          [bfJobId, wacIssId, `Canonical WAC Seal ${tag}`],
          { returning: 'id' }
        );
        const jpWacId = Number(jpWacIns.lastInsertRowid);

        // Fuzzy description-only GRN match C (4,400 -> MUST NOT be auto-applied by default, MUST appear in CSV!)
        const fuzzyDesc = `Fuzzy Unlinked Belt ${tag}`;
        await db.run(
          `INSERT INTO cw.grn (grn_no, description, qty, unit_price, status) VALUES (?, ?, 1, 4400, 'approved')`,
          [`GRN-P3A-F-${tag}`, fuzzyDesc]
        );
        const jpFuzzyIns = await db.run(
          `INSERT INTO cw.job_parts (job_id, source_type, description, qty, unit_price) VALUES (?, 'external', ?, 1, 0)`,
          [bfJobId, fuzzyDesc],
          { returning: 'id' }
        );
        const jpFuzzyId = Number(jpFuzzyIns.lastInsertRowid);

        // Voided issue D matching canonical WAC -> MUST be strictly excluded!
        const voidIssIns = await db.run(
          `INSERT INTO cw.issues (job_id, asset_id, stock_item_id, description, category, qty, unit_price, issue_date, voided)
           VALUES (?, ?, ?, ?, 'Spares', 1, 0, '2029-06-10', TRUE)`,
          [bfJobId, assetId, stockItemId, `Voided WAC Seal ${tag}`],
          { returning: 'id' }
        );
        const voidIssId = Number(voidIssIns.lastInsertRowid);
        const jpVoidIns = await db.run(
          `INSERT INTO cw.job_parts (job_id, source_type, source_id, description, qty, unit_price)
           VALUES (?, 'issue', ?, ?, 1, 0)`,
          [bfJobId, voidIssId, `Voided WAC Seal ${tag}`],
          { returning: 'id' }
        );
        const jpVoidId = Number(jpVoidIns.lastInsertRowid);

        // 4d. Historical CLOSED jobs without snapshots (Decision #4):
        //     Hist 1: recorded_cost = 95,000 (> 0) with live parts 12,000 -> MUST preserve 95,000!
        const hist1Ins = await db.run(
          `INSERT INTO cw.job_cards
             (job_no, type, status, is_historical, recorded_cost, asset_id, workshop_id, description, requested_at, closed_at, total_cost)
           VALUES (?, 'repair', 'CLOSED', TRUE, 95000, ?, ?, 'Hist Recorded>0', '2029-06-12T04:00:00Z', '2029-06-12T08:00:00Z', 95000)`,
          [`P3A-${tag}-HIST1`, assetId, cwWsId],
          { returning: 'id' }
        );
        const hist1Id = Number(hist1Ins.lastInsertRowid);
        created.cwJobs.push(hist1Id);
        await db.run(
          `INSERT INTO cw.job_parts (job_id, source_type, description, qty, unit_price) VALUES (?, 'external', 'Hist Part', 1, 12000)`,
          [hist1Id]
        );

        //     Hist 2: recorded_cost = 0 with live parts 18,500 (stale job_cards.total_cost = 5,000) -> MUST refresh to 18,500!
        const hist2Ins = await db.run(
          `INSERT INTO cw.job_cards
             (job_no, type, status, is_historical, recorded_cost, asset_id, workshop_id, description, requested_at, closed_at, material_cost, total_cost)
           VALUES (?, 'repair', 'CLOSED', TRUE, 0, ?, ?, 'Hist Recorded=0', '2029-06-13T04:00:00Z', '2029-06-13T08:00:00Z', 5000, 5000)`,
          [`P3A-${tag}-HIST2`, assetId, cwWsId],
          { returning: 'id' }
        );
        const hist2Id = Number(hist2Ins.lastInsertRowid);
        created.cwJobs.push(hist2Id);
        await db.run(
          `INSERT INTO cw.job_parts (job_id, source_type, description, qty, unit_price) VALUES (?, 'external', 'Hist Late Part', 1, 18500)`,
          [hist2Id]
        );

        // 4e. Corrupted pre-2000 date (0009-11-28) -> MUST be quarantined, NEVER creating year=9 VMC row!
        await db.run(
          `INSERT INTO cw.issues (asset_id, description, category, qty, unit_price, issue_date, voided)
           VALUES (?, ?, 'Spares', 1, 9500, '0009-11-28', FALSE)`,
          [assetId, `Corrupt Date Part ${tag}`]
        );

        // --- DRY RUN ---
        const plan1 = await reconcilePhase3.buildReconciliationPlan(db, { schemas: ['cw', 'mtr'] });
        const plan2 = await reconcilePhase3.buildReconciliationPlan(db, { schemas: ['cw', 'mtr'] });
        assert.equal(plan1.plan_sha256, plan2.plan_sha256, 'Dry-run plan_sha256 must be deterministic');
        assert.equal(plan1.by_schema.cw.missing_unique_constraint, true);
        assert.ok(plan1.by_schema.cw.duplicate_job_costs.some((d) => d.job_id === dupJobId && d.archive_ids.length === 2));
        assert.ok(plan1.by_schema.cw.stale_non_closed_snapshots.some((s) => s.job_id === openStaleJobId));
        assert.ok(plan1.by_schema.cw.missing_job_parts.some((m) => m.issue_id === orphanIssId));
        assert.ok(plan1.by_schema.cw.deterministic_price_backfills.some((b) => b.row_id === jpDirectId && b.price_source === 'direct_mrn_line_grn'));
        assert.ok(plan1.by_schema.cw.deterministic_price_backfills.some((b) => b.row_id === jpWacId && b.price_source === 'canonical_wac'));
        assert.ok(
          !plan1.by_schema.cw.deterministic_price_backfills.some((b) => b.row_id === jpFuzzyId || b.row_id === jpVoidId),
          'Fuzzy GRN and voided issue must NOT appear in deterministic_price_backfills'
        );
        assert.ok(
          plan1.by_schema.cw.fuzzy_grn_price_review.some((f) => f.row_id === jpFuzzyId && f.will_apply === false),
          'Fuzzy GRN match must appear in review list with will_apply=false'
        );
        assert.ok(
          !plan1.by_schema.cw.fuzzy_grn_price_review.some((f) => f.row_id === jpVoidId),
          'Voided issue must NOT appear in fuzzy review list'
        );
        assert.ok(plan1.by_schema.cw.quarantined_dates.some((q) => q.asset_id === assetId && q.year === 9));

        // Artifact generation (JSON + 7 CSVs)
        const files = reconcilePhase3.writePlanArtifacts(plan1, tmpOut);
        assert.ok(fs.existsSync(files.jsonPath));
        assert.ok(fs.existsSync(files.fuzzyGrnReviewCsvPath));
        assert.ok(fs.existsSync(files.quarantinedDatesCsvPath));
        assert.match(fs.readFileSync(files.fuzzyGrnReviewCsvPath, 'utf8'), new RegExp(fuzzyDesc));
        assert.match(fs.readFileSync(files.quarantinedDatesCsvPath, 'utf8'), /0009-11-28/);

        // --- SECURITY GATES ---
        await assert.rejects(
          reconcilePhase3.applyReconciliationPlan(db, { confirmPlanSha256: plan1.plan_sha256, backupVerified: false, schemas: ['cw', 'mtr'] }),
          (err) => err && err.code === 'BACKUP_NOT_VERIFIED'
        );
        await assert.rejects(
          reconcilePhase3.applyReconciliationPlan(db, { confirmPlanSha256: 'not-a-hash', backupVerified: true, schemas: ['cw', 'mtr'] }),
          (err) => err && err.code === 'INVALID_CONFIRM_PLAN'
        );
        await assert.rejects(
          reconcilePhase3.applyReconciliationPlan(db, { confirmPlanSha256: '0'.repeat(64), backupVerified: true, schemas: ['cw', 'mtr'] }),
          (err) => err && err.code === 'PLAN_HASH_MISMATCH'
        );

        // --- GATED APPLY (default deterministic-only) ---
        const applyRes = await reconcilePhase3.applyReconciliationPlan(db, {
          confirmPlanSha256: plan1.plan_sha256,
          backupVerified: true,
          schemas: ['cw', 'mtr'],
        });
        assert.equal(applyRes.by_schema.cw.unique_constraint_enforced, true);
        assert.ok(applyRes.by_schema.cw.archived_duplicate_job_costs >= 2);
        assert.ok(applyRes.by_schema.cw.archived_stale_non_closed_snapshots >= 1);
        assert.ok(applyRes.by_schema.cw.inserted_missing_job_parts >= 1);
        assert.ok(applyRes.by_schema.cw.backfilled_deterministic_prices >= 2);
        assert.equal(applyRes.by_schema.cw.backfilled_fuzzy_grn_prices, 0, 'Fuzzy GRN prices must NOT be applied without opt-in flag');

        // Verify archival preservation in core.job_costs_dedupe_archive
        const archDupes = await db.all(
          `SELECT * FROM core.job_costs_dedupe_archive WHERE workshop_schema = 'cw' AND job_id = ? AND archive_reason = 'duplicate_dedupe'`,
          [dupJobId]
        );
        assert.equal(archDupes.length, 2, 'Superseded duplicate rows must be archived losslessly');

        const archStale = await db.all(
          `SELECT * FROM core.job_costs_dedupe_archive WHERE workshop_schema = 'cw' AND job_id = ? AND archive_reason = 'non_closed_stale'`,
          [openStaleJobId]
        );
        assert.equal(archStale.length, 1, 'Stale non-closed snapshot must be archived losslessly');

        // Verify backfill results: deterministic applied, fuzzy untouched, voided untouched
        const jpDirectAfter = await db.get(`SELECT unit_price::double precision AS up FROM cw.job_parts WHERE id = ?`, [jpDirectId]);
        const jpWacAfter = await db.get(`SELECT unit_price::double precision AS up FROM cw.job_parts WHERE id = ?`, [jpWacId]);
        const issWacAfter = await db.get(`SELECT unit_price::double precision AS up FROM cw.issues WHERE id = ?`, [wacIssId]);
        const jpFuzzyAfter = await db.get(`SELECT unit_price::double precision AS up FROM cw.job_parts WHERE id = ?`, [jpFuzzyId]);
        const jpVoidAfter = await db.get(`SELECT unit_price::double precision AS up FROM cw.job_parts WHERE id = ?`, [jpVoidId]);
        assert.equal(r2(jpDirectAfter.up), 2200);
        assert.equal(r2(jpWacAfter.up), 1750);
        assert.equal(r2(issWacAfter.up), 1750, 'Linked issues.unit_price must sync with job_parts');
        assert.equal(r2(jpFuzzyAfter.up), 0, 'Fuzzy GRN row must remain 0 without --include-fuzzy-grn-prices');
        assert.equal(r2(jpVoidAfter.up), 0, 'Voided issue job_part must remain 0');

        // Verify backfill job total = 8,500 (orphan issue) + 4,400 (direct GRN) + 3,500 (canonical WAC) = 16,400
        const bfJobAfter = await db.get(`SELECT material_cost::double precision AS m, total_cost::double precision AS t FROM cw.job_cards WHERE id = ?`, [bfJobId]);
        assert.equal(r2(bfJobAfter.m), 16400);
        assert.equal(r2(bfJobAfter.t), 16400);

        // Verify historical Decision #4: Hist 1 preserved 95,000; Hist 2 refreshed to 18,500; both snapshotted
        const h1After = await db.get(`SELECT material_cost::double precision AS m, other_cost::double precision AS o, total_cost::double precision AS t FROM cw.job_cards WHERE id = ?`, [hist1Id]);
        const h1Snap = await db.get(`SELECT other_cost::double precision AS o, total_cost::double precision AS t FROM cw.job_costs WHERE job_id = ?`, [hist1Id]);
        assert.equal(r2(h1After.m), 12000);
        assert.equal(r2(h1After.o), 83000);
        assert.equal(r2(h1After.t), 95000, 'Historical job with recorded_cost > 0 must preserve recorded_cost');
        assert.equal(r2(h1Snap.o), 83000);
        assert.equal(r2(h1Snap.t), 95000);

        const h2After = await db.get(`SELECT material_cost::double precision AS m, total_cost::double precision AS t FROM cw.job_cards WHERE id = ?`, [hist2Id]);
        const h2Snap = await db.get(`SELECT total_cost::double precision AS t FROM cw.job_costs WHERE job_id = ?`, [hist2Id]);
        assert.equal(r2(h2After.m), 18500);
        assert.equal(r2(h2After.t), 18500, 'Historical job with recorded_cost = 0 must refresh live sum');
        assert.equal(r2(h2Snap.t), 18500);

        // Verify zero phantom year < 2000 VMC rows created
        const badVmc = await db.get(`SELECT COUNT(*)::int AS cnt FROM cw.vehicle_monthly_costs WHERE asset_id = ? AND year < 2000`, [assetId]);
        assert.equal(badVmc.cnt, 0, 'Corrupted pre-2000 date must never create a phantom VMC row');

        // --- POST-APPLY IDEMPOTENCY CHECK ---
        const postPlan = await reconcilePhase3.buildReconciliationPlan(db, { schemas: ['cw', 'mtr'] });
        const cwPost = postPlan.by_schema.cw.summary;
        assert.equal(cwPost.missing_unique_constraint, false);
        assert.equal(cwPost.duplicate_job_costs_jobs, 0);
        assert.equal(cwPost.stale_non_closed_snapshots, 0);
        assert.equal(cwPost.missing_job_parts, 0);
        assert.equal(cwPost.deterministic_price_backfills, 0);
        assert.equal(cwPost.job_sync_targets, 0);
        assert.equal(cwPost.vmc_updates, 0);
        assert.ok(cwPost.fuzzy_grn_price_review >= 1, 'Unapplied fuzzy review item remains surfaced');
        assert.ok(cwPost.quarantined_dates >= 1, 'Corrupted date remains quarantined');
      } finally {
        await db.query(`SELECT public.wo_ensure_workshop_009_costing('cw')`).catch(() => {});
        fs.rmSync(tmpOut, { recursive: true, force: true });
      }
    });
  } finally {
    // Clean up isolated test fixtures
    try { await db.query(`DROP SCHEMA IF EXISTS "${dynSchema}" CASCADE`); } catch (_) {}
    for (const id of created.cwJobs) {
      await db.run(`DELETE FROM core.job_costs_dedupe_archive WHERE workshop_schema = 'cw' AND job_id = ?`, [id]).catch(() => {});
      await db.run(`DELETE FROM cw.issues WHERE job_id = ?`, [id]).catch(() => {});
      await db.run(`DELETE FROM cw.grn WHERE mrn_id IN (SELECT id FROM cw.mrn WHERE job_id = ?)`, [id]).catch(() => {});
      await db.run(`DELETE FROM cw.mrn_lines WHERE mrn_id IN (SELECT id FROM cw.mrn WHERE job_id = ?)`, [id]).catch(() => {});
      await db.run(`DELETE FROM cw.mrn WHERE job_id = ?`, [id]).catch(() => {});
      await db.run(`DELETE FROM cw.stock_ledger WHERE job_id = ?`, [id]).catch(() => {});
      await db.run(`DELETE FROM cw.job_cards WHERE id = ?`, [id]).catch(() => {});
    }
    for (const id of created.mtrJobs) {
      await db.run(`DELETE FROM mtr.job_cards WHERE id = ?`, [id]).catch(() => {});
    }
    for (const id of created.cwServices) {
      await db.run(`DELETE FROM cw.service_jobs WHERE id = ?`, [id]).catch(() => {});
    }
    for (const id of created.cwFilters) {
      await db.run(`DELETE FROM cw.filter_stock_ledger WHERE filter_id = ?`, [id]).catch(() => {});
      await db.run(`DELETE FROM cw.filter_stock WHERE id = ?`, [id]).catch(() => {});
    }
    for (const id of created.cwStoreItems) {
      await db.run(`DELETE FROM cw.general_item_txns WHERE store_item_id = ?`, [id]).catch(() => {});
      await db.run(`DELETE FROM cw.store_items WHERE id = ?`, [id]).catch(() => {});
    }
    for (const id of created.stockItems) {
      await db.run(`DELETE FROM core.stock_item_balances WHERE stock_item_id = ?`, [id]).catch(() => {});
      await db.run(`DELETE FROM core.stock_items WHERE id = ?`, [id]).catch(() => {});
    }
    for (const fid of created.fuelIds) {
      await db.run(`DELETE FROM core.fuel_issues WHERE id = ?`, [fid]).catch(() => {});
    }
    for (const aid of created.assets) {
      await db.run(`DELETE FROM cw.issues WHERE asset_id = ?`, [aid]).catch(() => {});
      await db.run(`DELETE FROM cw.stock_ledger WHERE asset_id = ?`, [aid]).catch(() => {});
      await db.run(`DELETE FROM cw.tyre_battery_issues WHERE asset_id = ?`, [aid]).catch(() => {});
      await db.run(`DELETE FROM cw.vehicle_monthly_costs WHERE asset_id = ?`, [aid]).catch(() => {});
      await db.run(`DELETE FROM mtr.vehicle_monthly_costs WHERE asset_id = ?`, [aid]).catch(() => {});
      await db.run(`DELETE FROM core.assets WHERE id = ?`, [aid]).catch(() => {});
    }
    for (const pid of created.cwProducts) {
      await db.run(`DELETE FROM core.products WHERE id = ?`, [pid]).catch(() => {});
    }
    await db.run(`DELETE FROM cw.grn WHERE grn_no LIKE ?`, [`GRN-P3A-%-${tag}`]).catch(() => {});
    await db.run(`DELETE FROM cw.labour_rates WHERE mechanic LIKE ?`, [`P3A-%${tag}%`]).catch(() => {});
    await db.run(`DELETE FROM mtr.labour_rates WHERE mechanic LIKE ?`, [`P3A-%${tag}%`]).catch(() => {});
    invalidateSchemaCache();
    await db.close();
  }
});
