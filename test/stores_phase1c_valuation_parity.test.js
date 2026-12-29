'use strict';

/**
 * PR 1C Regression & Parity Suite — Unified Canonical ValuationService (Phase 1C)
 *
 * Covers:
 *  - Offline unit & static checks (always run in `npm run test:unit`):
 *    1. `isCanonicalValuationEnabled()` default `false` + truthy/falsy parsing
 *    2. `normalizeSection()` across all 7 item types & legacy section aliases
 *    3. Static guard: ValuationService is read-only PostgreSQL-only (no SQLite, no legacy tables)
 *       and `.env.example` documents `USE_CANONICAL_VALUATION=false`
 *  - Live PostgreSQL 16 integration tests (CI-gated on `DATABASE_URL`):
 *    1. Seeds multi-store (MAIN + SITE-A), multi-section (part/general, oil, filter, tyre,
 *       battery, tool) canonical stock via ItemMasterService + StockLedgerService, including:
 *       - Same SKU positive in Store A (+10 @ 125.50 = Rs 1,255.00) and negative in Store B
 *         (-3 @ 125.50 = -Rs 376.50 exposure via authorized negative override) — proving zero
 *         silent cross-store offsetting
 *       - Negative filter in Store A (-2 @ 500.00 = -Rs 1,000.00 exposure)
 *       - Low-stock item at/below reorder_point
 *       - Unpriced item (+4 @ Rs 0.00)
 *       - Deliberately conflicting legacy `cw.store_items` & `cw.stock_moves` rows
 *    2. With `USE_CANONICAL_VALUATION=true`, queries ALL 7 HTTP endpoints simultaneously and
 *       proves exact Rs 0.00 spread globally AND per-store, exact matching negative exposure
 *       metadata, and exact frontend / OData v4 JSON contracts:
 *       (1) GET /api/stores/stock/overview
 *       (2) GET /api/stores/stock/:section (all sections)
 *       (3) GET /api/stores/stock/summary
 *       (4) GET /api/store-locations/:id/stock
 *       (5) GET /api/reports/stock-valuation
 *       (6) GET /api/stock-cockpit/overview
 *       (7) GET /api/sap/v1/odata/MaterialMaster
 *    3. Site storekeeper tenancy under `USE_CANONICAL_VALUATION=true` (isolated to own store,
 *       HTTP 403 on unassigned store).
 *    4. With `USE_CANONICAL_VALUATION=false` (default), proves all 7 endpoints cleanly preserve
 *       legacy behavior and omit `valuation_source: 'canonical'`.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const ValuationService = require('../src/services/inventory/ValuationService');

const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

// ===========================================================================
// 1. OFFLINE UNIT & STATIC TESTS (Always run, zero DB required)
// ===========================================================================

test('PR 1C unit: feature flag defaults false, section normalization & static guards', () => {
  // Feature flag defaults strictly to false
  assert.equal(ValuationService.isCanonicalValuationEnabled({}), false);
  assert.equal(ValuationService.isCanonicalValuationEnabled({ USE_CANONICAL_VALUATION: '' }), false);
  assert.equal(ValuationService.isCanonicalValuationEnabled({ USE_CANONICAL_VALUATION: '0' }), false);
  assert.equal(ValuationService.isCanonicalValuationEnabled({ USE_CANONICAL_VALUATION: 'false' }), false);
  assert.equal(ValuationService.isCanonicalValuationEnabled({ USE_CANONICAL_VALUATION: 'FALSE' }), false);
  assert.equal(ValuationService.isCanonicalValuationEnabled({ USE_CANONICAL_VALUATION: 'no' }), false);

  // Explicit truthy opt-ins
  assert.equal(ValuationService.isCanonicalValuationEnabled({ USE_CANONICAL_VALUATION: '1' }), true);
  assert.equal(ValuationService.isCanonicalValuationEnabled({ USE_CANONICAL_VALUATION: 'true' }), true);
  assert.equal(ValuationService.isCanonicalValuationEnabled({ USE_CANONICAL_VALUATION: 'TRUE' }), true);
  assert.equal(ValuationService.isCanonicalValuationEnabled({ USE_CANONICAL_VALUATION: 'yes' }), true);
  assert.equal(ValuationService.isCanonicalValuationEnabled({ USE_CANONICAL_VALUATION: 'on' }), true);

  // Section normalization across all 7 item types & legacy aliases
  assert.equal(ValuationService.normalizeSection('part', 'general'), 'general');
  assert.equal(ValuationService.normalizeSection('general', 'spare'), 'general');
  assert.equal(ValuationService.normalizeSection('oil', 'oil'), 'oil');
  assert.equal(ValuationService.normalizeSection('general', 'lubricants'), 'oil');
  assert.equal(ValuationService.normalizeSection('filter', 'filter'), 'filter');
  assert.equal(ValuationService.normalizeSection('tyre', 'tyre'), 'tyre');
  assert.equal(ValuationService.normalizeSection('battery', 'battery'), 'battery');
  assert.equal(ValuationService.normalizeSection('tool', 'tool'), 'tool');
  assert.equal(ValuationService.normalizeSection('general', 'tools'), 'tool');

  // Static check: ValuationService is read-only, PG-only, and never touches legacy store_items/stock_moves
  const src = fs.readFileSync(path.join(ROOT, 'src/services/inventory/ValuationService.js'), 'utf8');
  assert.doesNotMatch(src, /\b(INSERT\s+INTO|UPDATE\s+core\.|DELETE\s+FROM)\b/i);
  assert.doesNotMatch(src, /better-sqlite3|sqlite_master|PRAGMA/i);
  assert.doesNotMatch(src, /\b(store_items|stock_moves|filter_stock|core\.products)\b/i);
  assert.match(src, /core\.stock_item_balances/);
  assert.match(src, /core\.stock_items/);
  assert.match(src, /core\.store_locations/);

  // .env.example documents USE_CANONICAL_VALUATION=false
  const envExample = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
  assert.match(envExample, /^USE_CANONICAL_VALUATION=false$/m);
});

// ===========================================================================
// 2. LIVE POSTGRESQL 16 7-ENDPOINT PARITY & FALLBACK SUITE
// ===========================================================================

test('PR 1C PostgreSQL integration: Rs 0.00 spread across all 7 endpoints + tenancy + legacy fallback', {
  skip: process.env.DATABASE_URL ? false : 'Set DATABASE_URL to isolated PostgreSQL 16 test DB',
}, async (t) => {
  const express = require('express');
  const { runtimeDb, coreDb, workshopDb, closeRuntimeDb } = require('../src/db/runtime');
  const { migratePostgres } = require('../src/db/postgres_migrate');
  const { errorHandler } = require('../src/lib/http');
  const ItemMasterService = require('../src/services/inventory/ItemMasterService');
  const StockLedgerService = require('../src/services/inventory/StockLedgerService');

  const db = runtimeDb();
  await migratePostgres(db);
  const core = coreDb();
  const ws = await workshopDb(null);
  const tag = `PR1C_${randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()}`;

  // Ensure CW workshop & admin actor exist
  let cwWs = await core.get(`SELECT id FROM core.workshops WHERE LOWER(code) = 'cw' LIMIT 1`);
  if (!cwWs) {
    cwWs = await core.get(
      `INSERT INTO core.workshops (code, name, is_default, active) VALUES ('CW', 'Central Workshop', TRUE, TRUE) RETURNING id`
    );
  }
  const cwWsId = Number(cwWs.id);

  let adminRow = await core.get(`SELECT id, username, full_name FROM core.users ORDER BY id ASC LIMIT 1`);
  if (!adminRow) {
    adminRow = await core.get(
      `INSERT INTO core.users (username, password_hash, full_name, active, workshop_id)
       VALUES (?, 'hash', 'PR1C Admin', TRUE, ?) RETURNING id, username, full_name`,
      [`pr1c_admin_${tag.toLowerCase()}`, cwWsId]
    );
  }

  // Create 2 isolated physical stores via IDENTITY
  const storeARow = await core.get(
    `INSERT INTO core.store_locations (code, name, store_type, workshop_id, active, is_default)
     VALUES (?, ?, 'MAIN_STORE', ?, TRUE, FALSE) RETURNING id, code, name`,
    [`${tag}-MAIN`, `${tag} Main Store`, cwWsId]
  );
  const storeBRow = await core.get(
    `INSERT INTO core.store_locations (code, name, store_type, workshop_id, active, is_default)
     VALUES (?, ?, 'SITE_STORE', ?, TRUE, FALSE) RETURNING id, code, name`,
    [`${tag}-SITE`, `${tag} Site Store B`, cwWsId]
  );
  const storeAId = Number(storeARow.id);
  const storeBId = Number(storeBRow.id);

  // Create a restricted site storekeeper user granted ONLY Store B
  const siteUserRow = await core.get(
    `INSERT INTO core.users (username, password_hash, full_name, active, workshop_id, store_location_id)
     VALUES (?, 'hash', 'PR1C Site Keeper', TRUE, ?, ?) RETURNING id, username, full_name`,
    [`pr1c_site_${tag.toLowerCase()}`, cwWsId, storeBId]
  );
  const siteUserId = Number(siteUserRow.id);
  await core.run(
    `INSERT INTO core.store_location_access
       (user_id, store_location_id, can_view, can_request, can_issue, can_receive, can_dispatch, can_count)
     VALUES (?, ?, TRUE, TRUE, TRUE, TRUE, FALSE, TRUE)`,
    [siteUserId, storeBId]
  );

  const adminActor = {
    id: Number(adminRow.id),
    username: adminRow.username,
    full_name: adminRow.full_name || 'PR1C Admin',
    role: 'admin',
    roles: ['admin'],
    workshop_id: cwWsId,
    activeWorkshopId: cwWsId,
    capabilities: ['*'],
    modules: ['stores', 'reports', 'assets', 'jobs'],
  };

  const siteKeeperActor = {
    id: siteUserId,
    username: siteUserRow.username,
    full_name: siteUserRow.full_name,
    role: 'storekeeper',
    roles: ['storekeeper'],
    workshop_id: cwWsId,
    activeWorkshopId: cwWsId,
    store_location_id: storeBId,
    caps: [
      'stores.view',
      'stores.locations.view',
      'stores.count',
      'stores.items.edit',
    ],
    modules: ['stores'],
  };

  const actors = {
    admin: adminActor,
    siteb: siteKeeperActor,
  };

  // Mount all 5 routers serving the 7 valuation endpoints at exact production paths
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const key = String(req.headers['x-test-actor'] || 'admin');
    req.user = actors[key] || adminActor;
    next();
  });
  app.use('/api/stores', require('../src/routes/storesPostgres'));
  app.use('/api/store-locations', require('../src/routes/store_locations'));
  app.use('/api/reports', require('../src/routes/reports'));
  app.use('/api/stock-cockpit', require('../src/routes/stock_cockpit'));
  app.use('/api/sap/v1/odata', require('../src/routes/sap/odata'));
  app.use(errorHandler);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  async function reqJson(urlPath, actorKey = 'admin') {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      headers: { 'x-test-actor': actorKey },
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
    return { status: res.status, data };
  }

  const createdItemIds = [];
  const legacyStoreItemIds = [];
  const legacyMoveIds = [];
  const prevFlag = process.env.USE_CANONICAL_VALUATION;

  try {
    // Capture any pre-existing canonical baseline on shared test DB (so global parity works even after 1A/1B tests)
    const baselineVal = await ValuationService.getValuationSummary(core, {});

    // Seed 7 canonical items (covering all 7 item_types + multi-store positive/negative split + low stock + unpriced)
    const itemGen = await ItemMasterService.createItem(core, {
      name: `${tag} Hydraulic Seal Kit`,
      item_type: 'part',
      part_number: `${tag}-PRT-01`,
      unit: 'nos',
      default_wac_unit_cost: 125.50,
      min_stock: 5,
      reorder_point: 12, // Store A ends at 10 -> triggers low stock!
      rack: 'R-A1',
    }, adminActor);
    createdItemIds.push(itemGen.id);

    const itemOil = await ItemMasterService.createItem(core, {
      name: `${tag} 15W40 Heavy Engine Oil`,
      item_type: 'oil',
      part_number: `${tag}-OIL-01`,
      unit: 'L',
      default_wac_unit_cost: 800.00,
      rack: 'R-O1',
    }, adminActor);
    createdItemIds.push(itemOil.id);

    const itemFilter = await ItemMasterService.createItem(core, {
      name: `${tag} Fuel Filter Primary`,
      item_type: 'filter',
      part_number: `${tag}-FLT-01`,
      unit: 'nos',
      default_wac_unit_cost: 500.00,
      reorder_point: 4, // Store A ends at -2 -> triggers critical low stock + negative exposure!
      rack: 'R-F1',
    }, adminActor);
    createdItemIds.push(itemFilter.id);

    const itemTyre = await ItemMasterService.createItem(core, {
      name: `${tag} 12.00R20 Mining Tyre`,
      item_type: 'tyre',
      part_number: `${tag}-TYR-01`,
      unit: 'nos',
      default_wac_unit_cost: 45000.00,
      rack: 'R-T1',
    }, adminActor);
    createdItemIds.push(itemTyre.id);

    const itemBattery = await ItemMasterService.createItem(core, {
      name: `${tag} 12V 150Ah Battery`,
      item_type: 'battery',
      part_number: `${tag}-BAT-01`,
      unit: 'nos',
      default_wac_unit_cost: 22500.75,
      rack: 'R-B1',
    }, adminActor);
    createdItemIds.push(itemBattery.id);

    const itemTool = await ItemMasterService.createItem(core, {
      name: `${tag} Torque Wrench 3/4in`,
      item_type: 'tool',
      part_number: `${tag}-TOL-01`,
      unit: 'nos',
      default_wac_unit_cost: 15000.00,
      rack: 'R-W1',
    }, adminActor);
    createdItemIds.push(itemTool.id);

    const itemUnpriced = await ItemMasterService.createItem(core, {
      name: `${tag} Salvaged Bracket Unpriced`,
      item_type: 'general',
      part_number: `${tag}-GEN-02`,
      unit: 'nos',
      default_wac_unit_cost: 0,
      rack: 'R-G9',
    }, adminActor);
    createdItemIds.push(itemUnpriced.id);

    // Post canonical ledger movements inside a transaction via StockLedgerService
    await core.withTransaction(async (tx) => {
      // Store A:
      //  - itemGen: +10 @ 125.50 => +1,255.00 (125,500 cents)
      await StockLedgerService.postMovement(tx, {
        storeLocationId: storeAId,
        stockItemId: itemGen.id,
        txnType: 'GRN_IN',
        qtyDelta: 10,
        unitCost: 125.50,
        idempotencyKey: `${tag}:a:gen`,
        actor: adminActor,
      });

      //  - itemOil: +3.5 @ 800.00 => +2,800.00 (280,000 cents)
      await StockLedgerService.postMovement(tx, {
        storeLocationId: storeAId,
        stockItemId: itemOil.id,
        txnType: 'OPENING_BALANCE',
        qtyDelta: 3.5,
        unitCost: 800.00,
        idempotencyKey: `${tag}:a:oil`,
        actor: adminActor,
      });

      //  - itemFilter: -2 @ 500.00 (authorized negative override) => positive 0, negative exposure -1,000.00
      await StockLedgerService.postMovement(tx, {
        storeLocationId: storeAId,
        stockItemId: itemFilter.id,
        txnType: 'ISSUE_OUT',
        qtyDelta: -2,
        unitCost: 500.00,
        allowNegativeOverride: true,
        overrideReason: 'Emergency breakdown issue pending GRN entry',
        idempotencyKey: `${tag}:a:filter_neg`,
        actor: adminActor,
      });

      //  - itemUnpriced: +4 @ 0.00 => positive 0 (counted as unpriced)
      await StockLedgerService.postMovement(tx, {
        storeLocationId: storeAId,
        stockItemId: itemUnpriced.id,
        txnType: 'OPENING_BALANCE',
        qtyDelta: 4,
        unitCost: 0,
        idempotencyKey: `${tag}:a:unpriced`,
        actor: adminActor,
      });

      // Store B:
      //  - SAME SKU itemGen: -3 @ 125.50 (authorized negative override) => positive 0, negative exposure -376.50
      //    Crucial invariant: MUST NOT offset Store A's +1,255.00!
      await StockLedgerService.postMovement(tx, {
        storeLocationId: storeBId,
        stockItemId: itemGen.id,
        txnType: 'ISSUE_OUT',
        qtyDelta: -3,
        unitCost: 125.50,
        allowNegativeOverride: true,
        overrideReason: 'Site emergency issue before transfer arrival',
        idempotencyKey: `${tag}:b:gen_neg`,
        actor: adminActor,
      });

      //  - itemTyre: +2 @ 45,000.00 => +90,000.00 (9,000,000 cents)
      await StockLedgerService.postMovement(tx, {
        storeLocationId: storeBId,
        stockItemId: itemTyre.id,
        txnType: 'GRN_IN',
        qtyDelta: 2,
        unitCost: 45000.00,
        idempotencyKey: `${tag}:b:tyre`,
        actor: adminActor,
      });

      //  - itemBattery: +1 @ 22,500.75 => +22,500.75 (2,250,075 cents)
      await StockLedgerService.postMovement(tx, {
        storeLocationId: storeBId,
        stockItemId: itemBattery.id,
        txnType: 'GRN_IN',
        qtyDelta: 1,
        unitCost: 22500.75,
        idempotencyKey: `${tag}:b:battery`,
        actor: adminActor,
      });

      //  - itemTool: +2 @ 15,000.00 => +30,000.00 (3,000,000 cents)
      await StockLedgerService.postMovement(tx, {
        storeLocationId: storeBId,
        stockItemId: itemTool.id,
        txnType: 'OPENING_BALANCE',
        qtyDelta: 2,
        unitCost: 15000.00,
        idempotencyKey: `${tag}:b:tool`,
        actor: adminActor,
      });
    });

    // Insert deliberately conflicting legacy rows in cw.store_items & cw.stock_moves (Rs 777,777.00)
    // to prove canonical mode ignores legacy tables and flag=false preserves legacy reads.
    const legSi = await ws.get(
      `INSERT INTO ${ws.schema}.store_items (name, part_number, category, unit, balance, unit_cost, is_general)
       VALUES (?, ?, 'Legacy Only', 'nos', 7, 111111, TRUE) RETURNING id`,
      [`${tag} Legacy Divergent Item`, `${tag}-LEG-01`]
    );
    legacyStoreItemIds.push(Number(legSi.id));

    const legMove = await ws.get(
      `INSERT INTO ${ws.schema}.stock_moves
         (store_id, physical_store_id, section, kind, item_key, item_name, qty, unit_price, txn_date, source_table, source_id, counts)
       VALUES (?, ?, 'general', 'in', ?, ?, 5, 99999, '2026-12-01', 'grn', 999991, 1) RETURNING id`,
      [cwWsId, storeAId, `${tag.toLowerCase()}-legacy-move`, `${tag} Legacy Move Item`]
    );
    legacyMoveIds.push(Number(legMove.id));

    // Exact expected canonical figures for our isolated stores:
    const EXP_STORE_A_VAL = 4055.00;           // 1,255.00 + 2,800.00 + 0 + 0
    const EXP_STORE_A_NEG = -1000.00;          // -2 * 500.00
    const EXP_STORE_A_NEG_CNT = 1;

    const EXP_STORE_B_VAL = 142500.75;         // 90,000.00 + 22,500.75 + 30,000.00
    const EXP_STORE_B_NEG = -376.50;           // -3 * 125.50 (SAME SKU as Store A!)
    const EXP_STORE_B_NEG_CNT = 1;

    const EXP_ADDED_VAL = r2(EXP_STORE_A_VAL + EXP_STORE_B_VAL);     // 146,555.75
    const EXP_ADDED_NEG = r2(EXP_STORE_A_NEG + EXP_STORE_B_NEG);     // -1,376.50
    const EXP_GLOBAL_VAL = r2(baselineVal.total_value + EXP_ADDED_VAL);
    const EXP_GLOBAL_NEG = r2(baselineVal.negative_exposure_value + EXP_ADDED_NEG);
    const EXP_GLOBAL_NEG_CNT = baselineVal.negative_item_count + EXP_STORE_A_NEG_CNT + EXP_STORE_B_NEG_CNT;

    // -----------------------------------------------------------------------
    // A. USE_CANONICAL_VALUATION=true — ALL 7 ENDPOINTS MUST HAVE Rs 0.00 SPREAD
    // -----------------------------------------------------------------------
    await t.test('USE_CANONICAL_VALUATION=true produces Rs 0.00 spread across all 7 endpoints globally & per-store', async () => {
      process.env.USE_CANONICAL_VALUATION = 'true';

      // Fetch all active stores so we can sum Endpoint 4 (/store-locations/:id/stock) across every active store
      const activeStores = await core.all(
        'SELECT id FROM core.store_locations WHERE COALESCE(active, TRUE) = TRUE ORDER BY id'
      );

      const [
        ep1Overview,
        ep3Summary,
        ep5Valuation,
        ep6Cockpit,
        ep7OData,
      ] = await Promise.all([
        reqJson('/api/stores/stock/overview'),
        reqJson('/api/stores/stock/summary'),
        reqJson('/api/reports/stock-valuation'),
        reqJson('/api/stock-cockpit/overview'),
        reqJson('/api/sap/v1/odata/MaterialMaster?$count=true&$top=500'),
      ]);

      assert.equal(ep1Overview.status, 200);
      assert.equal(ep3Summary.status, 200);
      assert.equal(ep5Valuation.status, 200);
      assert.equal(ep6Cockpit.status, 200);
      assert.equal(ep7OData.status, 200);

      // Endpoint 2: query every section via GET /api/stores/stock/:section
      const secResponses = await Promise.all(
        ValuationService.ALL_SECTIONS.map((sec) => reqJson(`/api/stores/stock/${sec}?limit=2000`))
      );
      for (const sr of secResponses) assert.equal(sr.status, 200);

      // Endpoint 4: query every active store via GET /api/store-locations/:id/stock?include_items=1
      const storeLocResponses = await Promise.all(
        activeStores.map((s) => reqJson(`/api/store-locations/${Number(s.id)}/stock?include_items=1`))
      );
      for (const slr of storeLocResponses) assert.equal(slr.status, 200);

      // Compute the headline valuation reported by each of the 7 endpoints
      const v1OverviewTotal = r2(ep1Overview.data.total_value);
      const v1OverviewKindsSum = r2(ep1Overview.data.kinds.reduce((s, k) => s + Number(k.value || 0), 0));
      const v2SectionsSum = r2(secResponses.reduce((s, r) => s + Number(r.data.summary.value || 0), 0));
      const v3SummarySum = r2(ep3Summary.data.reduce((s, r) => s + Number(r.value || 0), 0));
      const v4StoreLocsSum = r2(storeLocResponses.reduce((s, r) => s + Number(r.data.total_value || 0), 0));
      const v5ReportGrand = r2(ep5Valuation.data.grand_total);
      const v5ReportTotal = r2(ep5Valuation.data.total_value);
      const v6CockpitTotal = r2(ep6Cockpit.data.total_valuation);
      const v7ODataMeta = r2(ep7OData.data['@WorkshopOne.valuation'].total_value);
      const v7ODataRowsSum = r2(ep7OData.data.value.reduce((s, r) => s + Number(r.StockValue || 0), 0));

      const allSevenValues = [
        v1OverviewTotal,
        v1OverviewKindsSum,
        v2SectionsSum,
        v3SummarySum,
        v4StoreLocsSum,
        v5ReportGrand,
        v5ReportTotal,
        v6CockpitTotal,
        v7ODataMeta,
      ];
      // When all active items fit in $top=500, row sum also matches exactly
      if (ep7OData.data['@odata.count'] <= 500) {
        allSevenValues.push(v7ODataRowsSum);
      }

      const spread = r2(Math.max(...allSevenValues) - Math.min(...allSevenValues));
      assert.equal(spread, 0, `Expected Rs 0.00 spread across all 7 endpoints, got values=${JSON.stringify(allSevenValues)}`);
      assert.equal(v1OverviewTotal, EXP_GLOBAL_VAL, 'Global canonical valuation must match exact positive integer-cent sum');

      // Verify separate negative exposure warning metadata matches across ALL endpoints (never silently offset!)
      const neg1 = r2(ep1Overview.data.negative_exposure_value);
      const neg2 = r2(secResponses.reduce((s, r) => s + Number(r.data.summary.negative_exposure_value || 0), 0));
      const neg3 = r2(ep3Summary.data.reduce((s, r) => s + Number(r.negative_exposure_value || 0), 0));
      const neg4 = r2(storeLocResponses.reduce((s, r) => s + Number(r.data.negative_exposure_value || 0), 0));
      const neg5 = r2(ep5Valuation.data.negative_exposure_value);
      const neg6 = r2(ep6Cockpit.data.negative_exposure_value);
      const neg7 = r2(ep7OData.data['@WorkshopOne.valuation'].negative_exposure_value);

      for (const nVal of [neg1, neg2, neg3, neg4, neg5, neg6, neg7]) {
        assert.equal(nVal, EXP_GLOBAL_NEG, `Negative exposure mismatch: expected ${EXP_GLOBAL_NEG}, got ${nVal}`);
      }
      assert.equal(ep1Overview.data.negative_item_count, EXP_GLOBAL_NEG_CNT);
      assert.equal(ep5Valuation.data.negative_item_count, EXP_GLOBAL_NEG_CNT);
      assert.equal(ep6Cockpit.data.negative_item_count, EXP_GLOBAL_NEG_CNT);
      assert.equal(ep6Cockpit.data.summary.negative_stock_count, EXP_GLOBAL_NEG_CNT);
      assert.equal(ep7OData.data['@WorkshopOne.valuation'].negative_item_count, EXP_GLOBAL_NEG_CNT);

      // Verify same SKU split across Store A (+10 @ 125.50) and Store B (-3 @ 125.50) does NOT offset!
      const genSectionResp = secResponses[ValuationService.ALL_SECTIONS.indexOf('general')];
      const genItemRow = genSectionResp.data.items.find((it) => it.stock_item_id === itemGen.id);
      assert.ok(genItemRow, 'itemGen must appear in /api/stores/stock/general');
      assert.equal(genItemRow.balance, 7, 'Net qty across Store A (+10) & Store B (-3) is 7');
      assert.equal(genItemRow.value, 1255.00, 'Positive StockValue MUST stay Rs 1,255.00 (never offset by Store B -376.50)');
      assert.equal(genItemRow.negative_exposure_value, -376.50, 'Negative exposure MUST be reported separately as -376.50');
      assert.equal(genItemRow.by_store.length, 2);

      // Verify OData MaterialMaster carries the same non-offset item values + PascalCase fields
      const odataGen = ep7OData.data.value.find((m) => m.MaterialId === itemGen.id);
      assert.ok(odataGen, 'itemGen must appear in OData MaterialMaster');
      assert.equal(odataGen.MaterialNumber, `${tag}-PRT-01`);
      assert.equal(odataGen.BinLocation, 'R-A1');
      assert.equal(odataGen.CurrentStock, 7);
      assert.equal(odataGen.StockValue, 1255.00);
      assert.equal(odataGen.NegativeExposureValue, -376.50);

      // Verify exact frontend JSON contracts on every UI-consumed endpoint
      assert.equal(ep1Overview.data.valuation_source, 'canonical');
      assert.ok(ep1Overview.data.can && typeof ep1Overview.data.can.approve === 'boolean');
      assert.ok(ep1Overview.data.counts && typeof ep1Overview.data.counts.counting === 'number');
      assert.ok(ep1Overview.data.home && ep1Overview.data.home.code);
      assert.ok(Array.isArray(ep1Overview.data.stores));

      assert.equal(ep5Valuation.data.valuation_source, 'canonical');
      assert.ok(Array.isArray(ep5Valuation.data.by_category));
      assert.ok(Array.isArray(ep5Valuation.data.rows));
      assert.ok(ep5Valuation.data.counts && typeof ep5Valuation.data.counts.general === 'number');

      assert.equal(ep6Cockpit.data.valuation_source, 'canonical');
      assert.ok(ep6Cockpit.data.valuation_breakdown && typeof ep6Cockpit.data.valuation_breakdown.filters === 'number');
      assert.ok(ep6Cockpit.data.sku_counts && typeof ep6Cockpit.data.sku_counts.total === 'number');
      assert.ok(Array.isArray(ep6Cockpit.data.reorder_alerts));
      assert.ok(ep6Cockpit.data.reorder_alerts.some((a) => a.stock_item_id === itemGen.id && a.status === 'low'));
      assert.ok(ep6Cockpit.data.reorder_alerts.some((a) => a.stock_item_id === itemFilter.id && a.status === 'critical'));
      assert.ok(ep6Cockpit.data.reorder_summary && ep6Cockpit.data.reorder_summary.total_alerts >= 2);

      // Per-store Rs 0.00 spread across ALL 7 endpoints for Store A AND Store B
      for (const [sid, expVal, expNeg, expNegCnt] of [
        [storeAId, EXP_STORE_A_VAL, EXP_STORE_A_NEG, EXP_STORE_A_NEG_CNT],
        [storeBId, EXP_STORE_B_VAL, EXP_STORE_B_NEG, EXP_STORE_B_NEG_CNT],
      ]) {
        const [sOv, sSum, sLoc, sRep, sCockpit, sOData] = await Promise.all([
          reqJson(`/api/stores/stock/overview?store_id=${sid}`),
          reqJson(`/api/stores/stock/summary?store_id=${sid}`),
          reqJson(`/api/store-locations/${sid}/stock?include_items=1`),
          reqJson(`/api/reports/stock-valuation?store_id=${sid}`),
          reqJson(`/api/stock-cockpit/overview?store_id=${sid}`),
          reqJson(`/api/sap/v1/odata/MaterialMaster?store_id=${sid}&$top=500&$count=true`),
        ]);
        const sSecResps = await Promise.all(
          ValuationService.ALL_SECTIONS.map((sec) => reqJson(`/api/stores/stock/${sec}?store_id=${sid}&limit=2000`))
        );

        const storeVals = [
          r2(sOv.data.total_value),
          r2(sOv.data.kinds.reduce((acc, k) => acc + Number(k.value || 0), 0)),
          r2(sSecResps.reduce((acc, r) => acc + Number(r.data.summary.value || 0), 0)),
          r2(sSum.data.reduce((acc, r) => acc + Number(r.value || 0), 0)),
          r2(sLoc.data.total_value),
          r2(Object.values(sLoc.data.summaries).reduce((acc, x) => acc + Number(x.total_value || 0), 0)),
          r2(sRep.data.grand_total),
          r2(sCockpit.data.total_valuation),
          r2(sOData.data['@WorkshopOne.valuation'].total_value),
        ];
        const storeSpread = r2(Math.max(...storeVals) - Math.min(...storeVals));
        assert.equal(storeSpread, 0, `Store ${sid} must have Rs 0.00 spread across all 7 endpoints: ${JSON.stringify(storeVals)}`);
        assert.equal(storeVals[0], expVal, `Store ${sid} expected valuation ${expVal}`);
        assert.equal(r2(sLoc.data.negative_exposure_value), expNeg, `Store ${sid} expected negative exposure ${expNeg}`);
        assert.equal(sLoc.data.negative_item_count, expNegCnt, `Store ${sid} expected negative count ${expNegCnt}`);

        // Verify store-locations/:id/stock items expose BOTH balance (UI) and qty (legacy contract)
        assert.ok(Array.isArray(sLoc.data.items) && sLoc.data.items.length > 0);
        for (const it of sLoc.data.items) {
          assert.equal(it.balance, it.qty, 'Store location item must expose matching balance and qty fields');
        }
      }

      // Check unpriced item is surfaced cleanly in Store A general section summary
      const storeAGen = await reqJson(`/api/stores/stock/general?store_id=${storeAId}`);
      assert.equal(storeAGen.status, 200);
      assert.equal(storeAGen.data.summary.unpriced, 1, 'Unpriced positive item in Store A must be counted in summary.unpriced');
    });

    // -----------------------------------------------------------------------
    // B. SITE STOREKEEPER TENANCY UNDER USE_CANONICAL_VALUATION=true
    // -----------------------------------------------------------------------
    await t.test('USE_CANONICAL_VALUATION=true enforces storeScope tenancy for site storekeepers', async () => {
      process.env.USE_CANONICAL_VALUATION = 'true';

      // Site keeper assigned strictly to Store B sees ONLY Store B's exact valuation
      const [skOv, skSum, skLoc, skCockpit, skTyre] = await Promise.all([
        reqJson('/api/stores/stock/overview', 'siteb'),
        reqJson('/api/stores/stock/summary', 'siteb'),
        reqJson(`/api/store-locations/${storeBId}/stock?include_items=1`, 'siteb'),
        reqJson('/api/stock-cockpit/overview', 'siteb'),
        reqJson('/api/stores/stock/tyre', 'siteb'),
      ]);

      assert.equal(skOv.status, 200);
      assert.equal(skSum.status, 200);
      assert.equal(skLoc.status, 200);
      assert.equal(skCockpit.status, 200, `skCockpit failed: ${JSON.stringify(skCockpit.data)}`);
      assert.equal(skTyre.status, 200);
      assert.equal(skOv.data.fixed, true);
      assert.equal(Number(skOv.data.store.id), storeBId);
      assert.equal(r2(skOv.data.total_value), EXP_STORE_B_VAL);
      assert.equal(r2(skSum.data.reduce((s, r) => s + Number(r.value || 0), 0)), EXP_STORE_B_VAL);
      assert.equal(r2(skLoc.data.total_value), EXP_STORE_B_VAL);
      assert.equal(r2(skCockpit.data.total_valuation), EXP_STORE_B_VAL, `skCockpit body: ${JSON.stringify(skCockpit.data)}`);
      assert.equal(r2(skTyre.data.summary.value), 90000.00);

      // Querying unassigned Store A must be blocked with HTTP 403 across all store-scoped endpoints
      const [denyOv, denySum, denySec, denyLoc, denyCockpit] = await Promise.all([
        reqJson(`/api/stores/stock/overview?store_id=${storeAId}`, 'siteb'),
        reqJson(`/api/stores/stock/summary?store_id=${storeAId}`, 'siteb'),
        reqJson(`/api/stores/stock/general?store_id=${storeAId}`, 'siteb'),
        reqJson(`/api/store-locations/${storeAId}/stock`, 'siteb'),
        reqJson(`/api/stock-cockpit/overview?store_id=${storeAId}`, 'siteb'),
      ]);
      assert.equal(denyOv.status, 403);
      assert.equal(denySum.status, 403);
      assert.equal(denySec.status, 403);
      assert.equal(denyLoc.status, 403);
      assert.equal(denyCockpit.status, 403);
    });

    // -----------------------------------------------------------------------
    // C. USE_CANONICAL_VALUATION=false (DEFAULT) PRESERVES LEGACY BEHAVIOR
    // -----------------------------------------------------------------------
    await t.test('USE_CANONICAL_VALUATION=false preserves legacy queries across all 7 endpoints', async () => {
      process.env.USE_CANONICAL_VALUATION = 'false';

      const [
        legOv,
        legSec,
        legSum,
        legLoc,
        legRep,
        legCockpit,
        legOData,
      ] = await Promise.all([
        reqJson('/api/stores/stock/overview'),
        reqJson('/api/stores/stock/general'),
        reqJson('/api/stores/stock/summary'),
        reqJson(`/api/store-locations/${storeAId}/stock?include_items=1`),
        reqJson('/api/reports/stock-valuation'),
        reqJson('/api/stock-cockpit/overview'),
        reqJson('/api/sap/v1/odata/MaterialMaster?$count=true&$top=500'),
      ]);

      assert.equal(legOv.status, 200);
      assert.equal(legSec.status, 200);
      assert.equal(legSum.status, 200);
      assert.equal(legLoc.status, 200);
      assert.equal(legRep.status, 200);
      assert.equal(legCockpit.status, 200);
      assert.equal(legOData.status, 200);

      // None of the 7 endpoints should run canonical mode
      assert.equal(legOv.data.valuation_source, undefined);
      assert.equal(legSec.data.valuation_source, undefined);
      assert.equal(legSum.data[0].mode, 'ledger');
      assert.equal(legLoc.data.valuation_source, undefined);
      assert.equal(legRep.data.valuation_source, undefined);
      assert.equal(legCockpit.data.valuation_source, undefined);
      assert.equal(legOData.data['@WorkshopOne.valuation'], undefined);

      // Legacy endpoints reflect the conflicting legacy cw.store_items / cw.stock_moves rows
      assert.ok(legLoc.data.summaries.general.total_value >= 499995, 'Legacy store-locations should read cw.stock_moves');
      assert.ok(legRep.data.general_parts_value >= 777777, 'Legacy reports/stock-valuation should read cw.store_items');
      assert.ok(legCockpit.data.valuation_breakdown.general >= 777777, 'Legacy stock-cockpit should read cw.store_items');
      assert.ok(
        legOData.data.value.some((m) => m.MaterialNumber === `${tag}-LEG-01`),
        'Legacy OData MaterialMaster should read cw.store_items'
      );
    });
  } finally {
    if (prevFlag === undefined) delete process.env.USE_CANONICAL_VALUATION;
    else process.env.USE_CANONICAL_VALUATION = prevFlag;

    await new Promise((resolve) => server.close(resolve));

    // Deactivate test canonical items & stores (immutable ledger prevents DELETE on stock_transactions)
    if (createdItemIds.length) {
      await core.run(
        `UPDATE core.stock_items SET active = FALSE WHERE id IN (${createdItemIds.map(() => '?').join(', ')})`,
        createdItemIds
      ).catch(() => {});
    }
    await core.run('UPDATE core.store_locations SET active = FALSE WHERE id IN (?, ?)', [storeAId, storeBId]).catch(() => {});
    await core.run('DELETE FROM core.store_location_access WHERE user_id = ?', [siteUserId]).catch(() => {});
    await core.run('DELETE FROM core.users WHERE id = ?', [siteUserId]).catch(() => {});
    if (legacyMoveIds.length) {
      await ws.run(
        `DELETE FROM ${ws.schema}.stock_moves WHERE id IN (${legacyMoveIds.map(() => '?').join(', ')})`,
        legacyMoveIds
      ).catch(() => {});
    }
    if (legacyStoreItemIds.length) {
      await ws.run(
        `DELETE FROM ${ws.schema}.store_items WHERE id IN (${legacyStoreItemIds.map(() => '?').join(', ')})`,
        legacyStoreItemIds
      ).catch(() => {});
    }

    await closeRuntimeDb();
  }
});
