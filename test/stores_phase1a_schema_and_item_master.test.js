'use strict';

/**
 * PR 1A Regression Suite — Canonical Inventory Schema (Migration 008),
 * ItemMasterService & Audited Dry-Run Reconciliation Tool
 *
 * Covers:
 *  - Offline static & unit contract checks (always run in `npm run test:unit`, zero DB required)
 *  - Live PostgreSQL 16 integration tests (run when DATABASE_URL is set):
 *    1. Migration 008 idempotency, additive schema columns/constraints/indexes on
 *       `core.stock_items`, `core.item_aliases`, `core.stock_item_balances`, `core.stock_transactions`,
 *       immutability triggers preserved, and `workshop_annual_budgets` NUMERIC(18,2) across cw/mtr +
 *       dynamically provisioned workshops via `ensureWorkshopSchema()`
 *    2. `ItemMasterService`: CRUD, deterministic integer-ID & alias resolution, duplicate
 *       part-number 409 guard, edit alias history continuity, and ambiguity preservation
 *    3. `scripts/reconcile_inventory_phase1.js`: strict READ ONLY dry-run determinism,
 *       `--confirm-plan` SHA-256 & `--backup-verified` gates, and atomic apply + zero-drift parity
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const MIG_008_PATH = path.join(ROOT, 'src/db/pg_migrations/008_canonical_inventory_ledger.sql');
const ItemMasterService = require('../src/services/inventory/ItemMasterService');
const reconcile = require('../scripts/reconcile_inventory_phase1');
const { splitSql, listVersionedMigrationFiles } = require('../src/db/postgres_migrate');

// ===========================================================================
// 1. OFFLINE STATIC & UNIT INVARIANTS (Always run, zero DB required)
// ===========================================================================

test('PR 1A static guards: migration 008 is registered, additive, idempotent, and creates no duplicate balance table', () => {
  const migFiles = listVersionedMigrationFiles();
  assert.ok(
    migFiles.some((m) => m.name === '008_canonical_inventory_ledger.sql'),
    '008_canonical_inventory_ledger.sql must be discovered by listVersionedMigrationFiles()'
  );

  const sql = fs.readFileSync(MIG_008_PATH, 'utf8').replace(/\r\n/g, '\n');
  const stmts = splitSql(sql);
  assert.ok(stmts.length >= 15, `Expected >= 15 SQL statements in migration 008, got ${stmts.length}`);

  // Zero destructive table or column drops
  assert.doesNotMatch(sql, /\bDROP\s+TABLE\b/i, 'Migration 008 must be strictly additive (no DROP TABLE)');
  assert.doesNotMatch(sql, /\bDROP\s+COLUMN\b/i, 'Migration 008 must be strictly additive (no DROP COLUMN)');

  // Never create a duplicate second balance table (extend core.stock_item_balances in place)
  assert.doesNotMatch(sql, /CREATE\s+TABLE[\s\S]{0,40}store_item_balances\b/i, 'Must extend existing core.stock_item_balances in place, not create a second balance table');
  assert.match(sql, /ALTER\s+TABLE\s+core\.stock_item_balances\b/i);
  assert.match(sql, /CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+core\.item_aliases\b/i);
  assert.match(sql, /wo_ensure_workshop_008_budget_numeric/);

  // Ensure every constraint name fits PostgreSQL's 63-byte NAMEDATALEN limit
  for (const m of sql.matchAll(/conname\s*=\s*'([^']+)'/gi)) {
    assert.ok(m[1].length <= 63, `Constraint name exceeds 63 bytes: ${m[1]} (${m[1].length})`);
  }

  // Ensure ensureWorkshopSchema calls wo_ensure_workshop_008_budget_numeric
  const migrateSrc = fs.readFileSync(path.join(ROOT, 'src/db/postgres_migrate.js'), 'utf8');
  assert.match(migrateSrc, /wo_ensure_workshop_008_budget_numeric/);
});

test('PR 1A unit: ItemMasterService normalizers & reconcile plan SHA-256 determinism', () => {
  assert.equal(ItemMasterService.normalizePartNumber('  flt-900/a '), 'FLT900A');
  assert.equal(ItemMasterService.normalizePartNumber('---'), '');
  assert.equal(ItemMasterService.normalizeAlias('legacy_name', '  Sand   Paper (400) '), 'sand paper (400)');
  assert.equal(ItemMasterService.normalizeAlias('legacy_store_item_id', '42'), '42');
  assert.equal(ItemMasterService.normalizeAlias('legacy_store_item_id', 'abc'), '');
  assert.equal(ItemMasterService.inferItemType({ section: 'Filters' }), 'filter');
  assert.equal(ItemMasterService.inferItemType({ section: 'Lubricants & Oils' }), 'oil');
  assert.equal(ItemMasterService.inferItemType({ section: 'General Items', isGeneral: false }), 'part');
  assert.equal(ItemMasterService.inferItemType({ section: 'General Items', isGeneral: true }), 'general');
  assert.throws(() => ItemMasterService.inferItemType({ itemType: 'invalid_kind' }), /Invalid item_type/);

  // Plan SHA-256 must ignore volatile generated_at timestamp
  const basePlan = {
    schema_version: 'phase1a-reconcile-v1',
    generated_at: '2026-12-29T01:00:00.000Z',
    divergent_store_item_costs: [{ store_item_id: 79, authoritative_unit_cost: 250 }],
    unlinked_cw_store_items: [],
    unlinked_mtr_store_item_ids: [],
    unregistered_workshop_tools_count: 0,
    ghost_rejected_grn_moves: [],
    balance_wac_updates: [],
    store1_missing_linked_balances: [],
    stock_item_vs_balance_drifts: [],
    negative_balances_for_signoff: [],
  };
  const sha1 = reconcile.computePlanSha256(basePlan);
  const sha2 = reconcile.computePlanSha256({ ...basePlan, generated_at: '2026-12-29T09:59:59.999Z' });
  const sha3 = reconcile.computePlanSha256({
    ...basePlan,
    divergent_store_item_costs: [{ store_item_id: 79, authoritative_unit_cost: 251 }],
  });
  assert.match(sha1, /^[a-f0-9]{64}$/);
  assert.equal(sha1, sha2, 'Plan SHA-256 must be independent of generated_at');
  assert.notEqual(sha1, sha3, 'Plan SHA-256 must change whenever any plan action changes');

  // CLI defaults strictly to dry-run
  assert.deepEqual(reconcile.parseCliArgs([]), {
    dryRun: true,
    apply: false,
    confirmPlan: null,
    backupVerified: false,
    outDir: null,
  });
  assert.deepEqual(
    reconcile.parseCliArgs(['--apply', '--confirm-plan', sha1, '--backup-verified']),
    { dryRun: false, apply: true, confirmPlan: sha1, backupVerified: true, outDir: null }
  );
});

// ===========================================================================
// 2. LIVE POSTGRESQL 16 INTEGRATION SUITE (Runs when DATABASE_URL is set)
// ===========================================================================

test('PR 1A PostgreSQL integration: migration 008, ItemMasterService & audited reconciliation', {
  skip: process.env.DATABASE_URL ? false : 'Set DATABASE_URL to isolated PostgreSQL 16 test DB',
}, async (t) => {
  const { runtimeDb, coreDb, closeRuntimeDb } = require('../src/db/runtime');
  const { migratePostgres, ensureWorkshopSchema } = require('../src/db/postgres_migrate');

  const db = runtimeDb();
  const core = coreDb();
  const cw = db.withSchema('cw');
  const mtr = db.withSchema('mtr');
  const tag = `PR1A_${randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()}`;
  const dynSchema = `pr1a_${randomUUID().replace(/-/g, '').slice(0, 6).toLowerCase()}`;
  const tmpOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-pr1a-reconcile-'));

  const created = {
    stockItemIds: [],
    storeItemIds: [],
    storeLocationIds: [],
    grnIds: [],
    moveIds: [],
  };

  t.after(async () => {
    try {
      fs.rmSync(tmpOutDir, { recursive: true, force: true });
      await db.query(`DROP SCHEMA IF EXISTS "${dynSchema}" CASCADE`).catch(() => {});

      for (const mId of created.moveIds) {
        await cw.run(`DELETE FROM cw.stock_moves WHERE id = ?`, [mId]).catch(() => {});
      }
      for (const gId of created.grnIds) {
        await cw.run(`DELETE FROM cw.stock_moves WHERE source_table = 'phase1_ghost_grn_reversal' AND source_id = ?`, [gId]).catch(() => {});
        await cw.run(`DELETE FROM cw.stock_moves WHERE source_table = 'grn' AND source_id = ?`, [gId]).catch(() => {});
        await cw.run(`DELETE FROM cw.grn WHERE id = ?`, [gId]).catch(() => {});
      }
      // Note: core.stock_transactions is immutable (DELETE trigger); test uses fresh isolated DB or leaves tagged rows.
      // Remove balance rows & aliases for synthetic test stock items only if no stock_transactions reference them.
      for (const id of created.storeItemIds) {
        await mtr.run(`DELETE FROM mtr.store_items WHERE id = ?`, [id]).catch(() => {});
        await cw.run(`DELETE FROM cw.store_items WHERE id = ?`, [id]).catch(() => {});
        await core.run(`DELETE FROM core.store_items WHERE id = ?`, [id]).catch(() => {});
      }
      for (const id of created.stockItemIds) {
        const hasTx = await core.get(`SELECT 1 AS x FROM core.stock_transactions WHERE stock_item_id = ? LIMIT 1`, [id]).catch(() => null);
        if (!hasTx) {
          await core.run(`DELETE FROM core.stock_item_balances WHERE stock_item_id = ?`, [id]).catch(() => {});
          await core.run(`DELETE FROM core.item_aliases WHERE stock_item_id = ?`, [id]).catch(() => {});
          await core.run(`DELETE FROM core.stock_items WHERE id = ?`, [id]).catch(() => {});
        }
      }
      for (const slId of created.storeLocationIds) {
        const hasRef = await core.get(
          `SELECT 1 AS x FROM core.stock_transactions WHERE store_id = ?
           UNION ALL SELECT 1 FROM core.stock_item_balances WHERE store_id = ? LIMIT 1`,
          [slId, slId]
        ).catch(() => null);
        if (!hasRef) {
          await core.run(`DELETE FROM core.store_locations WHERE id = ?`, [slId]).catch(() => {});
        }
      }
    } finally {
      await closeRuntimeDb();
    }
  });

  // -------------------------------------------------------------------------
  // 1. MIGRATION 008 IDEMPOTENCY, SCHEMA EXTENSIONS & DYNAMIC WORKSHOP PARITY
  // -------------------------------------------------------------------------
  await t.test('1. Migration 008 is idempotent, extends core tables in place, preserves immutability & converts budgets', async () => {
    await migratePostgres(db);
    await migratePostgres(db); // second run must be a no-op with zero errors

    const migRow = await core.get(
      `SELECT version FROM public.schema_migrations WHERE version = 'pg-migration:008_canonical_inventory_ledger.sql'`
    );
    assert.ok(migRow, 'Migration 008 must be recorded in public.schema_migrations');

    // Verify new columns on core.stock_items, core.item_aliases, core.stock_item_balances, core.stock_transactions
    const colRows = await core.all(`
      SELECT table_name, column_name, data_type, is_nullable
        FROM information_schema.columns
       WHERE table_schema = 'core'
         AND table_name IN ('stock_items', 'item_aliases', 'stock_item_balances', 'stock_transactions')
    `);
    const hasCol = (tbl, col) => colRows.some((r) => r.table_name === tbl && r.column_name === col);
    for (const c of ['item_type', 'default_wac_unit_cost', 'reorder_point', 'updated_by']) {
      assert.ok(hasCol('stock_items', c), `core.stock_items must have column ${c}`);
    }
    for (const c of ['id', 'stock_item_id', 'alias_type', 'alias_value', 'alias_norm', 'is_primary']) {
      assert.ok(hasCol('item_aliases', c), `core.item_aliases must have column ${c}`);
    }
    for (const c of ['wac_unit_cost', 'inventory_value_cents', 'reorder_point', 'min_stock', 'last_txn_id']) {
      assert.ok(hasCol('stock_item_balances', c), `core.stock_item_balances must have column ${c}`);
    }
    for (const c of ['workshop_id', 'value_delta', 'wac_before', 'wac_after', 'source_table', 'source_id', 'idempotency_key', 'reversal_of_txn_id', 'allow_negative_override', 'override_reason']) {
      assert.ok(hasCol('stock_transactions', c), `core.stock_transactions must have column ${c}`);
    }

    // Confirm no duplicate core.store_item_balances table exists
    const dupTable = await core.get(
      `SELECT 1 AS x FROM information_schema.tables WHERE table_schema = 'core' AND table_name = 'store_item_balances'`
    );
    assert.equal(dupTable, undefined, 'core.store_item_balances must NOT exist (extended core.stock_item_balances in place)');

    // Confirm part_number is nullable on core.stock_transactions
    const pnCol = colRows.find((r) => r.table_name === 'stock_transactions' && r.column_name === 'part_number');
    assert.equal(pnCol.is_nullable, 'YES', 'core.stock_transactions.part_number must be nullable');

    // Confirm existing immutability triggers remain intact on core.stock_transactions
    const trigRows = await core.all(`
      SELECT trigger_name FROM information_schema.triggers
       WHERE event_object_schema = 'core' AND event_object_table = 'stock_transactions'
         AND trigger_name IN ('trg_stock_transactions_no_update', 'trg_stock_transactions_no_delete')
    `);
    assert.equal(trigRows.length, 2, 'Both append-only triggers must remain attached to core.stock_transactions');

    // Confirm all 4 budget columns in cw & mtr are numeric(18,2)
    const budgetCols = await core.all(`
      SELECT table_schema, column_name, data_type, numeric_precision, numeric_scale
        FROM information_schema.columns
       WHERE table_schema IN ('cw', 'mtr')
         AND table_name = 'workshop_annual_budgets'
         AND column_name IN ('total_workshop_budget', 'total_fuel_budget')
       ORDER BY table_schema, column_name
    `);
    assert.equal(budgetCols.length, 4);
    for (const bc of budgetCols) {
      assert.equal(bc.data_type, 'numeric', `${bc.table_schema}.${bc.column_name} must be numeric`);
      assert.equal(Number(bc.numeric_precision), 18);
      assert.equal(Number(bc.numeric_scale), 2);
    }

    // Confirm dynamically provisioned workshops via ensureWorkshopSchema also get NUMERIC(18,2)
    await ensureWorkshopSchema(db, dynSchema);
    const dynCols = await core.all(`
      SELECT column_name, data_type, numeric_precision, numeric_scale
        FROM information_schema.columns
       WHERE table_schema = ? AND table_name = 'workshop_annual_budgets'
         AND column_name IN ('total_workshop_budget', 'total_fuel_budget')
    `, [dynSchema]);
    assert.equal(dynCols.length, 2);
    for (const bc of dynCols) {
      assert.equal(bc.data_type, 'numeric');
      assert.equal(Number(bc.numeric_precision), 18);
      assert.equal(Number(bc.numeric_scale), 2);
    }
  });

  // -------------------------------------------------------------------------
  // 2. ItemMasterService CRUD, ALIAS RESOLUTION & AMBIGUITY SAFETY
  // -------------------------------------------------------------------------
  await t.test('2. ItemMasterService CRUD, deterministic alias lookup, 409 guards & ambiguity preservation', async () => {
    // Ensure store location exists
    let storeLoc = await core.get(`SELECT id FROM core.store_locations WHERE active IS TRUE ORDER BY id ASC LIMIT 1`);
    if (!storeLoc) {
      const ins = await core.get(
        `INSERT INTO core.store_locations (code, name, store_type, active, is_default)
         VALUES (?, ?, 'MAIN_WORKSHOP_STORE', TRUE, TRUE) RETURNING id`,
        [`LOC-${tag}`, `Test Store ${tag}`]
      );
      storeLoc = { id: Number(ins.id) };
      created.storeLocationIds.push(storeLoc.id);
    }
    const storeId = Number(storeLoc.id);

    const item1 = await db.withTransaction((tx) => ItemMasterService.createItem(tx, {
      name: `${tag} Hydraulic Filter`,
      item_type: 'filter',
      part_number: `${tag}-FLT-01`,
      oem_part_numbers: `OEM-${tag}-1, SHARED-${tag}`,
      barcode: `BC${tag}01`,
      unit: 'nos',
      min_stock: 5,
      reorder_point: 8,
      default_wac_unit_cost: 4200,
      store_location_id: storeId,
    }));
    created.stockItemIds.push(item1.id);

    assert.equal(item1.item_type, 'filter');
    assert.equal(item1.section, 'filter');
    assert.equal(item1.default_wac_unit_cost, 4200);
    assert.equal(item1.balances.length, 1);
    assert.equal(item1.balances[0].on_hand_qty, 0);
    assert.equal(item1.balances[0].reorder_point, 8);

    // Duplicate part_number_norm must reject with 409
    await assert.rejects(
      () => db.withTransaction((tx) => ItemMasterService.createItem(tx, {
        name: `${tag} Duplicate PN`,
        item_type: 'filter',
        part_number: `${tag.toLowerCase()} flt 01`,
      })),
      (err) => err && err.status === 409
    );

    // Resolve by PK, barcode, partNumber, OEM, and name
    const byPk = await ItemMasterService.resolveItem(core, { stockItemId: item1.id });
    assert.equal(byPk.item.id, item1.id);
    assert.equal(byPk.matchedBy, 'stock_item_id');

    const byBc = await ItemMasterService.resolveItem(core, { barcode: `bc-${tag}-01` });
    assert.equal(byBc.item.id, item1.id);
    assert.equal(byBc.matchedBy, 'barcode');

    const byOem = await ItemMasterService.resolveItem(core, { partNumber: `OEM-${tag}-1` });
    assert.equal(byOem.item.id, item1.id);
    assert.equal(byOem.matchedBy, 'oem_part_number');

    // Update part number & name -> old values remain resolvable via core.item_aliases
    const updated = await db.withTransaction((tx) => ItemMasterService.updateItem(tx, item1.id, {
      name: `${tag} Hydraulic Filter V2`,
      part_number: `${tag}-FLT-01B`,
      reorder_point: 12,
    }));
    assert.equal(updated.part_number, `${tag}-FLT-01B`);
    assert.equal(updated.reorder_point, 12);

    const byOldPn = await ItemMasterService.resolveItem(core, { partNumber: `${tag}-FLT-01` });
    assert.equal(byOldPn.item.id, item1.id, 'Old part number must remain resolvable as OEM alias after edit');
    const byOldName = await ItemMasterService.resolveItem(core, { name: `${tag} Hydraulic Filter` });
    assert.equal(byOldName.item.id, item1.id, 'Old name must remain resolvable as legacy_name alias after edit');

    // Create a second item sharing the SAME OEM token (`SHARED-${tag}`) -> resolveItem MUST report ambiguity
    const item2 = await db.withTransaction((tx) => ItemMasterService.createItem(tx, {
      name: `${tag} Secondary Filter`,
      item_type: 'filter',
      part_number: `${tag}-FLT-02`,
      oem_part_numbers: `SHARED-${tag}`,
    }));
    created.stockItemIds.push(item2.id);

    const ambiguous = await ItemMasterService.resolveItem(core, { partNumber: `SHARED-${tag}` });
    assert.equal(ambiguous.item, null, 'Ambiguous OEM lookup must NOT silently pick one item');
    assert.equal(ambiguous.ambiguous, true);
    assert.equal(ambiguous.candidates.length, 2);

    // Search across aliases finds both items cleanly
    const found = await ItemMasterService.searchItems(core, { q: `SHARED-${tag}`, storeLocationId: storeId });
    assert.equal(found.length, 2);
    assert.ok(found.every((r) => r.store_balance && r.store_balance.store_location_id === storeId));
  });

  // -------------------------------------------------------------------------
  // 3. scripts/reconcile_inventory_phase1.js DRY-RUN & CONFIRM-PLAN GATE
  // -------------------------------------------------------------------------
  await t.test('3. reconcile_inventory_phase1 dry-run (READ ONLY), confirm-plan gate & atomic apply', async () => {
    // Resolve or create MAIN_STORE and MAIN_WORKSHOP_STORE strictly via identity sequence (no hardcoded IDs!)
    let mainStore = await core.get(`SELECT id FROM core.store_locations WHERE store_type = 'MAIN_STORE' AND active IS TRUE ORDER BY id ASC LIMIT 1`);
    if (!mainStore) {
      mainStore = await core.get(
        `INSERT INTO core.store_locations (code, name, store_type, active, is_default)
         VALUES (?, ?, 'MAIN_STORE', TRUE, FALSE) RETURNING id`,
        [`MAIN-${tag}`, `Main Store ${tag}`]
      );
      created.storeLocationIds.push(Number(mainStore.id));
    }
    let wsStore = await core.get(`SELECT id FROM core.store_locations WHERE store_type = 'MAIN_WORKSHOP_STORE' AND active IS TRUE ORDER BY id ASC LIMIT 1`);
    if (!wsStore) {
      wsStore = await core.get(
        `INSERT INTO core.store_locations (code, name, store_type, active, is_default)
         VALUES (?, ?, 'MAIN_WORKSHOP_STORE', TRUE, TRUE) RETURNING id`,
        [`WS-${tag}`, `Workshop Store ${tag}`]
      );
      created.storeLocationIds.push(Number(wsStore.id));
    }
    const mainStoreId = Number(mainStore.id);
    const wsStoreId = Number(wsStore.id);

    // Seed synthetic Scenario A: divergent store_items unit_cost (core=100, mtr=100, cw=250) + balance drift
    const maxSi = await core.get(`
      SELECT GREATEST(
        COALESCE((SELECT MAX(id) FROM core.store_items), 0),
        COALESCE((SELECT MAX(id) FROM cw.store_items), 0),
        COALESCE((SELECT MAX(source_id) FROM core.stock_items WHERE source_table = 'store_items'), 0),
        90000
      )::bigint AS m
    `);
    const siDivId = Number(maxSi.m) + 11;
    const siUnlinkedId = Number(maxSi.m) + 12;
    created.storeItemIds.push(siDivId, siUnlinkedId);

    // Linked stock item for siDivId with balance = 10 at store 2, stale stock_items.on_hand_qty = 4 (drift!) and wac = 0
    const linkedStock = await db.withTransaction((tx) => ItemMasterService.createItem(tx, {
      name: `${tag} Divergent Widget`,
      item_type: 'general',
      part_number: `${tag}-DIV-01`,
      source_table: 'store_items',
      source_id: siDivId,
      legacy_store_item_id: siDivId,
    }));
    created.stockItemIds.push(linkedStock.id);

    await core.run(
      `INSERT INTO core.store_items (id, item_no, name, category, unit, is_general, unit_cost, balance, stock_item_id)
       VALUES (?, ?, ?, 'General Items', 'nos', TRUE, 100.00, 10, ?)`,
      [siDivId, `${tag}-I1`, `${tag} Divergent Widget`, linkedStock.id]
    );
    await cw.run(
      `INSERT INTO cw.store_items (id, item_no, name, category, unit, is_general, unit_cost, balance, stock_item_id)
       VALUES (?, ?, ?, 'General Items', 'nos', TRUE, 250.00, 10, ?)`,
      [siDivId, `${tag}-I1`, `${tag} Divergent Widget`, linkedStock.id]
    );
    await mtr.run(
      `INSERT INTO mtr.store_items (id, item_no, name, category, unit, is_general, unit_cost, balance, stock_item_id)
       VALUES (?, ?, ?, 'General Items', 'nos', TRUE, 100.00, 0, NULL)`,
      [siDivId, `${tag}-I1`, `${tag} Divergent Widget`]
    );

    // Balance row at workshop store with on_hand_qty=10, wac_unit_cost=0, plus stale stock_items.on_hand_qty=4 (drift)
    await core.run(
      `INSERT INTO core.stock_item_balances (stock_item_id, store_id, on_hand_qty, reserved_qty, wac_unit_cost, inventory_value_cents)
       VALUES (?, ?, 10, 0, 0, 0)`,
      [linkedStock.id, wsStoreId]
    );
    await core.run(`UPDATE core.stock_items SET on_hand_qty = 4 WHERE id = ?`, [linkedStock.id]);

    // Main Store move for siDivId (+3 qty) with no mainStoreId row in core.stock_item_balances yet
    const s1Move = await cw.get(
      `INSERT INTO cw.stock_moves (section, kind, item_key, item_name, qty, unit_price, txn_date, store_item_id, source_table, source_id, counts, store_id, physical_store_id)
       VALUES ('general', 'in', ?, ?, 3, 250.00, '2026-12-20', ?, 'grn', 990001, 1, 1, ?) RETURNING id`,
      [`${tag}DIVWIDGET`, `${tag} Divergent Widget`, siDivId, mainStoreId]
    );
    created.moveIds.push(Number(s1Move.id));

    // Seed synthetic Scenario B: unlinked cw.store_items row (no stock_item_id)
    await core.run(
      `INSERT INTO core.store_items (id, item_no, name, category, unit, is_general, unit_cost, balance, stock_item_id)
       VALUES (?, ?, ?, 'Filters', 'nos', FALSE, 1800.00, 0, NULL)`,
      [siUnlinkedId, `${tag}-I2`, `${tag} Unlinked Filter`]
    );
    await cw.run(
      `INSERT INTO cw.store_items (id, item_no, name, category, unit, is_general, unit_cost, balance, stock_item_id)
       VALUES (?, ?, ?, 'Filters', 'nos', FALSE, 1800.00, 0, NULL)`,
      [siUnlinkedId, `${tag}-I2`, `${tag} Unlinked Filter`]
    );
    await mtr.run(
      `INSERT INTO mtr.store_items (id, item_no, name, category, unit, is_general, unit_cost, balance, stock_item_id)
       VALUES (?, ?, ?, 'Filters', 'nos', FALSE, 1800.00, 0, NULL)`,
      [siUnlinkedId, `${tag}-I2`, `${tag} Unlinked Filter`]
    );

    // Seed synthetic Scenario C: rejected GRN with live stock_move (grn#8305-shaped)
    const ghostGrn = await cw.get(
      `INSERT INTO cw.grn (grn_no, status, description, qty, unit_price, physical_store_id, store_id)
       VALUES (?, 'rejected', ?, 20, 150.00, ?, 1) RETURNING id`,
      [`GRN-${tag}-GHOST`, `${tag} Ghost Cotton`, wsStoreId]
    );
    const ghostGrnId = Number(ghostGrn.id);
    created.grnIds.push(ghostGrnId);
    await cw.run(
      `INSERT INTO cw.stock_moves (section, kind, item_key, item_name, qty, unit_price, txn_date, source_table, source_id, counts, store_id, physical_store_id)
       VALUES ('general', 'in', ?, ?, 20, 150.00, '2026-12-18', 'grn', ?, 1, 1, ?)`,
      [`${tag}GHOSTCOTTON`, `${tag} Ghost Cotton`, ghostGrnId, wsStoreId]
    );

    // 3a. Dry-run executes strictly READ ONLY and produces deterministic plan_sha256
    const plan1 = await reconcile.buildReconciliationPlan(db);
    const plan2 = await reconcile.buildReconciliationPlan(db);
    assert.equal(plan1.plan_sha256, plan2.plan_sha256, 'Consecutive read-only dry-runs must yield identical plan_sha256');
    assert.ok(plan1.divergent_store_item_costs.some((r) => r.store_item_id === siDivId && r.authoritative_unit_cost === 250));
    assert.ok(plan1.unlinked_cw_store_items.some((r) => r.store_item_id === siUnlinkedId));
    assert.ok(plan1.unlinked_mtr_store_item_ids.includes(siDivId));
    assert.ok(plan1.ghost_rejected_grn_moves.some((r) => r.grn_id === ghostGrnId && r.move_qty === 20));
    assert.ok(plan1.store1_missing_linked_balances.some((r) => r.stock_item_id === linkedStock.id && r.on_hand_qty === 3));
    assert.ok(plan1.stock_item_vs_balance_drifts.some((r) => r.stock_item_id === linkedStock.id));

    const artifacts = reconcile.writePlanArtifacts(plan1, tmpOutDir);
    assert.ok(fs.existsSync(artifacts.jsonPath));
    assert.ok(fs.existsSync(artifacts.csvPath));

    // 3b. Gated apply MUST refuse without --backup-verified or with wrong SHA-256 (zero mutations!)
    await assert.rejects(
      () => reconcile.applyReconciliationPlan(db, { confirmPlanSha256: plan1.plan_sha256, backupVerified: false }),
      (err) => err && err.code === 'BACKUP_NOT_VERIFIED'
    );
    await assert.rejects(
      () => reconcile.applyReconciliationPlan(db, { confirmPlanSha256: '0'.repeat(64), backupVerified: true }),
      (err) => err && err.code === 'PLAN_HASH_MISMATCH'
    );
    // Verify DB is still completely untouched after refused apply
    const coreStillOld = await core.get(`SELECT unit_cost::double precision AS c FROM core.store_items WHERE id = ?`, [siDivId]);
    assert.equal(Number(coreStillOld.c), 100);

    // 3c. Apply with exact SHA-256 + backupVerified succeeds atomically
    const applied = await reconcile.applyReconciliationPlan(db, {
      confirmPlanSha256: plan1.plan_sha256,
      backupVerified: true,
    });
    assert.ok(applied.synced_store_item_costs >= 1);
    assert.ok(applied.linked_cw_store_items >= 1);
    assert.ok(applied.ghost_grn_moves_reversed >= 1);
    assert.ok(applied.store1_balances_seeded >= 1);
    assert.ok(applied.opening_txns_posted >= 2);

    // Track newly auto-created stock_item for siUnlinkedId
    const linkedUnl = await cw.get(`SELECT stock_item_id FROM cw.store_items WHERE id = ?`, [siUnlinkedId]);
    assert.ok(linkedUnl && linkedUnl.stock_item_id, 'Unlinked cw.store_items row must now have stock_item_id');
    created.stockItemIds.push(Number(linkedUnl.stock_item_id));

    // Verify authoritative costs synced across core & mtr
    const coreAfter = await core.get(`SELECT unit_cost::double precision AS c FROM core.store_items WHERE id = ?`, [siDivId]);
    const mtrAfter = await mtr.get(`SELECT unit_cost::double precision AS c, stock_item_id FROM mtr.store_items WHERE id = ?`, [siDivId]);
    assert.equal(Number(coreAfter.c), 250);
    assert.equal(Number(mtrAfter.c), 250);
    assert.equal(Number(mtrAfter.stock_item_id), linkedStock.id);

    // Verify Main Store & Workshop Store balances + WAC + cents + stock_items rollup (= 10 + 3 = 13)
    const bal1 = await core.get(`SELECT on_hand_qty::double precision AS q, wac_unit_cost::double precision AS wac, inventory_value_cents::bigint AS c, last_txn_id FROM core.stock_item_balances WHERE stock_item_id = ? AND store_id = ?`, [linkedStock.id, mainStoreId]);
    const bal2 = await core.get(`SELECT on_hand_qty::double precision AS q, wac_unit_cost::double precision AS wac, inventory_value_cents::bigint AS c, last_txn_id FROM core.stock_item_balances WHERE stock_item_id = ? AND store_id = ?`, [linkedStock.id, wsStoreId]);
    const stAfter = await core.get(`SELECT on_hand_qty::double precision AS q, default_wac_unit_cost::double precision AS wac FROM core.stock_items WHERE id = ?`, [linkedStock.id]);
    assert.equal(Number(bal1.q), 3);
    assert.equal(Number(bal1.wac), 250);
    assert.equal(Number(bal1.c), 75000);
    assert.ok(bal1.last_txn_id);
    assert.equal(Number(bal2.q), 10);
    assert.equal(Number(bal2.wac), 250);
    assert.equal(Number(bal2.c), 250000);
    assert.ok(bal2.last_txn_id);
    assert.equal(Number(stAfter.q), 13, 'core.stock_items.on_hand_qty must equal SUM(balances) = 10 + 3 = 13');
    assert.equal(Number(stAfter.wac), 250);

    // Verify ghost rejected GRN net stock_moves qty is now 0 (20 + -20 = 0)
    const ghostNet = await cw.get(
      `SELECT COALESCE(SUM(CASE WHEN kind IN ('in','opening','adjust') THEN qty ELSE -qty END), 0)::double precision AS net
         FROM cw.stock_moves WHERE item_key = ? AND COALESCE(counts, 1) = 1`,
      [`${tag}GHOSTCOTTON`]
    );
    assert.equal(Number(ghostNet.net), 0, 'Ghost rejected GRN stock_move must be offset to net 0');

    // Verify immutability trigger rejects UPDATE and DELETE on posted core.stock_transactions
    await assert.rejects(
      () => core.run(`UPDATE core.stock_transactions SET qty_delta = 999 WHERE id = ?`, [bal2.last_txn_id]),
      (err) => err && err.code === '23001'
    );
    await assert.rejects(
      () => core.run(`DELETE FROM core.stock_transactions WHERE id = ?`, [bal2.last_txn_id]),
      (err) => err && err.code === '23001'
    );

    // 3d. Re-running dry-run after apply reports ZERO remaining action items for all seeded anomalies
    const planAfter = await reconcile.buildReconciliationPlan(db);
    assert.equal(planAfter.divergent_store_item_costs.filter((r) => r.store_item_id === siDivId).length, 0);
    assert.equal(planAfter.unlinked_cw_store_items.filter((r) => r.store_item_id === siUnlinkedId).length, 0);
    assert.equal(planAfter.ghost_rejected_grn_moves.filter((r) => r.grn_id === ghostGrnId).length, 0);
    assert.equal(planAfter.store1_missing_linked_balances.filter((r) => r.stock_item_id === linkedStock.id).length, 0);
    assert.equal(planAfter.stock_item_vs_balance_drifts.length, 0);
  });
});
