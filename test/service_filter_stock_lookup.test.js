'use strict';

/**
 * Service Filter Stock Lookup & Pre-Cutover Edit Guard Regression Suite
 *
 * Part A (offline unit & static guardrails — always runs in `test:unit`):
 *  1. Packaging & zero-migration invariants (`package.json` scripts, max migration 009, zero SQLite imports).
 *  2. Frontend `public/app.js` service filter dropdown is strictly CSP-clean (zero inline event handlers),
 *     defensively unpacks `{ items, equivalents }`, guards against stale async responses (`reqSeq`),
 *     positions `.f_menu` cleanly against scroll clipping, and forwards `stock_item_id` / `filter_stock_id`.
 *  3. Backend `filtersPostgres.updateService()` snapshots BOTH `prevLineQty` and `prevCanonicalPostedQty`
 *     via `snapshotServiceConsumptionBaseline()` BEFORE calling `reverseServiceConsumption()`.
 *  4. RBAC `filtersGate` allows `GET /stock-search`, `/stock-context`, `/reference`, `/prices/lookup`,
 *     and `/outside-suggestions` for users with `services` OR `filters` view clearance.
 *
 * Part B (live PostgreSQL 16 integration — gated on `DATABASE_URL`):
 *  1. Add Service filter lookup (`GET /api/filters/stock-search`):
 *     - Returns `{ store, rule, items, equivalents }` (object, not raw array).
 *     - Prioritizes in-stock canonical & `filter_stock` items ahead of legacy zero/negative `stock_moves` noise.
 *     - Supports punctuation/case-insensitive `normF` matching (`fc-110`, `FC1104`, `27860911`),
 *       category affinity ranking, `store_items`-only canonical filters, and in-stock cross-reference
 *       `equivalents` when queried filter has 0 stock.
 *     - Allows service-only RBAC user (`services: edit`, `filters: none`) to query `/stock-search`.
 *  2. Post-cutover Add & Edit Service:
 *     - Deducts catalogued `filter_stock` and `store_items`-only filter (via `stock_item_id`) canonically.
 *     - Preserves strict HTTP 409 `Insufficient stock` when a new service requests an out-of-stock filter.
 *     - Credits `takenBy(service_id)` in `/stock-search` on edit and maintains exact balance on edit save.
 *  3. Pre-cutover historical service edited THREE times (reproducing live VPS service #1754):
 *     - Edit #1: Keep pre-cutover 0-stock filter (`C-1121`) + pre-cutover oil (`15W40`), add new in-stock
 *       filter (`FC-1104` qty 1) -> 200 OK, zero 409, zero double-deduction of pre-cutover filter/oil,
 *       exact `-1` deduction of `FC-1104`.
 *     - Edit #2: Change `FC-1104` qty `1 -> 2` while keeping `C-1121` & `15W40` -> proves
 *       `prevCanonicalPostedQty` was snapshotted BEFORE reversal (`FC-1104` reverses `+1` and re-applies `-2`,
 *       net `-2`, NOT misclassified as legacy; `C-1121` & `15W40` stay at 0 net movement).
 *     - Edit #3: Remove `FC-1104` while keeping `C-1121` & `15W40` -> `FC-1104` fully restored to opening
 *       balance while `C-1121` & `15W40` remain untouched.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { randomUUID } = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');

function readText(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

// ===========================================================================
// PART A — Offline Static & Unit Guardrails
// ===========================================================================

test('Service filter lookup static guardrails: scripts, zero new migrations, CSP-clean UI, snapshot-before-reversal, RBAC', () => {
  // 1. Registered in package.json test, test:unit, test:pg
  const pkg = JSON.parse(readText('package.json'));
  for (const scriptName of ['test', 'test:unit', 'test:pg']) {
    assert.match(
      String(pkg.scripts[scriptName] || ''),
      /test\/service_filter_stock_lookup\.test\.js/,
      `package.json scripts.${scriptName} must include test/service_filter_stock_lookup.test.js`
    );
  }

  // 2. Zero new SQL migrations beyond 009
  const migFiles = fs.readdirSync(path.join(ROOT, 'src', 'db', 'pg_migrations'))
    .filter((f) => f.endsWith('.sql'))
    .sort();
  assert.equal(
    migFiles[migFiles.length - 1],
    '009_canonical_costing_constraints.sql',
    `Expected latest migration to remain 009_canonical_costing_constraints.sql, got ${migFiles[migFiles.length - 1]}`
  );

  // 3. Zero SQLite runtime imports in modified backend modules
  for (const rel of [
    'src/db/repos/filtersPostgres.js',
    'src/services/inventory/ServiceConsumptionService.js',
    'src/routes/filters.js',
  ]) {
    const src = readText(rel);
    assert.doesNotMatch(src, /require\(['"]better-sqlite3['"]\)|require\(['"]sqlite3['"]\)/, `${rel} must not import SQLite`);
  }

  // 4. Frontend CSP-clean & defensive contract checks in public/app.js
  const appJs = readText('public/app.js');
  const startIdx = appJs.indexOf('async function renderNewServiceForm(');
  const endIdx = appJs.indexOf('async function serviceDetail(', startIdx);
  assert.ok(startIdx > 0 && endIdx > startIdx, 'renderNewServiceForm block must exist in public/app.js');
  const formSrc = appJs.slice(startIdx, endIdx);

  assert.doesNotMatch(
    formSrc,
    /\bon(click|input|change|focus|blur|keydown|mousedown)\s*=\s*["']/i,
    'renderNewServiceForm must contain zero inline HTML event handlers (CSP script-src self)'
  );
  assert.match(formSrc, /Array\.isArray\(r\s*&&\s*r\.items\)/, 'filter lookup must defensively read r.items');
  assert.match(formSrc, /Array\.isArray\(r\s*&&\s*r\.equivalents\)/, 'filter lookup must defensively read r.equivalents');
  assert.match(formSrc, /reqSeq/, 'filter lookup must guard against stale async responses');
  assert.match(formSrc, /tr\.dataset\.stockItemId/, 'filter selection must track stock_item_id');
  assert.match(formSrc, /tr\.dataset\.filterStockId/, 'filter selection must track filter_stock_id');
  assert.match(formSrc, /positionMenu/, 'filter dropdown must position cleanly without clipping in scroll wrap');

  // 5. Backend snapshot-before-reversal ordering in filtersPostgres.js updateService()
  const filtersPgSrc = readText('src/db/repos/filtersPostgres.js');
  const updIdx = filtersPgSrc.indexOf('async function updateService(');
  const updEndIdx = filtersPgSrc.indexOf('async function saveCategoryRules(', updIdx);
  assert.ok(updIdx > 0 && updEndIdx > updIdx, 'updateService function must exist in filtersPostgres.js');
  const updBlock = filtersPgSrc.slice(updIdx, updEndIdx);
  const snapPos = updBlock.indexOf('ServiceConsumptionService.snapshotServiceConsumptionBaseline(');
  const revPos = updBlock.indexOf('ServiceConsumptionService.reverseServiceConsumption(');
  const applyPos = updBlock.indexOf('ServiceConsumptionService.applyServiceConsumption(');
  assert.ok(snapPos > 0, 'updateService must call snapshotServiceConsumptionBaseline');
  assert.ok(revPos > snapPos, 'snapshotServiceConsumptionBaseline MUST be called BEFORE reverseServiceConsumption');
  assert.ok(applyPos > revPos, 'applyServiceConsumption must run after reverseServiceConsumption with baseline');
  assert.match(updBlock, /applyServiceConsumption\([\s\S]*\{\s*body,\s*baseline\s*\}/, 'updateService must pass baseline to applyServiceConsumption');

  // 6. RBAC filtersGate wiring in src/server.js + requireView unit verification
  const serverSrc = readText('src/server.js');
  assert.match(serverSrc, /requireView\('services',\s*'filters'\)/, 'filtersGate must allow services OR filters view on lookup endpoints');
  assert.match(serverSrc, /'\/stock-search'/, 'SERVICE_FORM_LOOKUP_PATHS must include /stock-search');

  const { requireView } = require('../src/lib/permissions');
  const mw = requireView('services', 'filters');
  const runMw = (user) => {
    let calledNext = false;
    let statusCode = 200;
    let jsonBody = null;
    mw(
      { user, method: 'GET' },
      { status(code) { statusCode = code; return this; }, json(b) { jsonBody = b; return this; } },
      () => { calledNext = true; }
    );
    return { calledNext, statusCode, jsonBody };
  };
  assert.equal(runMw({ roles: [], permissions: { services: 'edit', filters: 'none' } }).calledNext, true, 'services=edit, filters=none must pass');
  assert.equal(runMw({ roles: [], permissions: { services: 'none', filters: 'view' } }).calledNext, true, 'services=none, filters=view must pass');
  assert.equal(runMw({ roles: [], permissions: { services: 'none', filters: 'none' } }).statusCode, 403, 'no access to either must return 403');
});

// ===========================================================================
// PART B — Live PostgreSQL 16 Integration Regression Suite
// ===========================================================================

const hasLivePg = Boolean(process.env.DATABASE_URL && /^postgres(ql)?:\/\//i.test(process.env.DATABASE_URL));

test('Live PostgreSQL 16 regression: Add/Edit Service filter stock lookup & multi-edit pre-cutover guard', {
  skip: !hasLivePg && 'Set DATABASE_URL to disposable PostgreSQL 16 database',
}, async (t) => {
  process.env.DB_CLIENT = 'postgres';
  const express = require('express');
  const { runtimeDb, closeRuntimeDb } = require('../src/db/runtime');
  const { migratePostgres } = require('../src/db/postgres_migrate');
  const { errorHandler } = require('../src/lib/http');
  const { CAP_KEYS } = require('../src/lib/capabilities');
  const { requireModule, requireView } = require('../src/lib/permissions');
  const ItemMasterService = require('../src/services/inventory/ItemMasterService');
  const StockLedgerService = require('../src/services/inventory/StockLedgerService');
  const OilService = require('../src/services/inventory/OilService');
  const { normF } = require('../src/lib/filter_no');

  const db = runtimeDb();
  const marker = randomUUID().slice(0, 8).toUpperCase();
  let server;
  let baseUrl;
  let otherOwnStoreIds = [];

  t.after(async () => {
    try {
      if (otherOwnStoreIds.length) {
        await db.run('UPDATE core.workshops SET own_store = TRUE WHERE id = ANY(?::bigint[])', [otherOwnStoreIds]).catch(() => {});
      }
      if (server) await new Promise((resolve) => server.close(resolve));
    } finally {
      await closeRuntimeDb();
    }
  });

  assert.match((await db.get('SHOW server_version')).server_version, /^16\./);
  await migratePostgres(db);

  const insert = async (sql, ...args) => Number((await db.run(sql, args, { returning: 'id' })).lastInsertRowid);

  // Ensure CW workshop & default store location exist
  let cwWs = await db.get("SELECT id, own_store FROM core.workshops WHERE UPPER(code) = 'CW' LIMIT 1");
  if (!cwWs) {
    const id = await insert("INSERT INTO core.workshops (code, name, is_default, own_store, active) VALUES ('CW', 'Central Workshop', TRUE, TRUE, TRUE)");
    cwWs = { id, own_store: true };
  }
  const otherStores = await db.all('SELECT id FROM core.workshops WHERE id <> ? AND own_store = TRUE', [Number(cwWs.id)]);
  otherOwnStoreIds = otherStores.map((r) => Number(r.id));
  if (otherOwnStoreIds.length) {
    await db.run('UPDATE core.workshops SET own_store = FALSE WHERE id = ANY(?::bigint[])', [otherOwnStoreIds]);
  }

  let cwStoreLocId = await OilService.resolveStoreLocationId(db.withSchema('core'), { legacyStoreId: Number(cwWs.id), schema: 'cw' });
  if (!cwStoreLocId) {
    cwStoreLocId = await insert(
      `INSERT INTO core.store_locations (code, name, store_type, workshop_id, active, is_default)
       VALUES (?, 'Central Main Workshop Stores', 'MAIN_WORKSHOP_STORE', ?, TRUE, TRUE)`,
      `MAIN-WORKSHOP-${marker}`, Number(cwWs.id)
    );
  }
  assert.ok(cwStoreLocId > 0, 'CW store location must exist');

  // Seed users & asset
  const adminId = await insert('INSERT INTO core.users (username, full_name, password_hash) VALUES (?, ?, ?)', `flt_adm_${marker}`, 'Filter Admin', 'not-a-cred');
  const svcOnlyId = await insert('INSERT INTO core.users (username, full_name, password_hash) VALUES (?, ?, ?)', `flt_svc_${marker}`, 'Service Only User', 'not-a-cred');
  const assetCode = `FLT-VEH-${marker}`;
  const assetId = await insert(
    'INSERT INTO core.assets (code, code_norm, registration) VALUES (?, ?, ?)',
    assetCode, assetCode.replace(/[^A-Z0-9]/g, ''), `PA-${marker}`
  );

  const USERS = {
    admin: {
      id: adminId, username: `flt_adm_${marker}`, fullName: 'Filter Admin', full_name: 'Filter Admin',
      roles: ['admin'], role: 'admin', workshop_id: Number(cwWs.id), activeWorkshopId: Number(cwWs.id),
      caps: CAP_KEYS.slice(), isAllSitesMode: true,
    },
    svcOnly: {
      id: svcOnlyId, username: `flt_svc_${marker}`, fullName: 'Service Only User', full_name: 'Service Only User',
      roles: [], role: 'viewer', workshop_id: Number(cwWs.id), activeWorkshopId: Number(cwWs.id),
      caps: [],
      permissions: { services: 'edit', filters: 'none', stores: 'none' },
      isAllSitesMode: false,
    },
  };

  // Mount /api/filters with the exact same filtersGate semantics as src/server.js, plus /api/filter-stock
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = USERS[String(req.headers['x-u'] || 'admin')] || USERS.admin;
    req.activeContext = { activeWorkshopId: Number(cwWs.id), activeProjectId: null, isAllSitesMode: req.user.isAllSitesMode };
    next();
  });

  const requireServicePlanModule = requireModule('service_plan');
  const requireServicesModule = requireModule('services');
  const requireFiltersModule = requireModule('filters');
  const requireServiceFormLookup = requireView('services', 'filters');
  const SERVICE_FORM_LOOKUP_PATHS = new Set(['/reference', '/stock-context', '/stock-search', '/prices/lookup', '/outside-suggestions']);
  const filtersGate = (req, res, next) => {
    if (req.path === '/service-plan' || req.path.startsWith('/service-plan/')) return requireServicePlanModule(req, res, next);
    if (req.path === '/services' || req.path.startsWith('/services/') || req.path.startsWith('/attachments/') || req.path === '/resolve-site') {
      return requireServicesModule(req, res, next);
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && SERVICE_FORM_LOOKUP_PATHS.has(req.path)) {
      return requireServiceFormLookup(req, res, next);
    }
    return requireFiltersModule(req, res, next);
  };
  app.use('/api/filters', filtersGate, require('../src/routes/filters'));
  app.use('/api/filter-stock', requireModule('filters'), require('../src/routes/filter_stock'));
  app.use(errorHandler);

  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  async function req(method, urlPath, { user = 'admin', body } = {}) {
    const headers = { 'x-u': user };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (_) {}
    return { status: res.status, data, text };
  }

  // -------------------------------------------------------------------------
  // Seed Filter & Oil Fixtures
  // -------------------------------------------------------------------------
  const pnFuelInStock = `FC-1104-${marker}`;
  const pnSpacedInStock = `2786 0911 ${marker}`;
  const pnZeroStock = `C-1121-${marker}`;
  const pnEquivInStock = `SO-10006-${marker}`;
  const pnStoreItemOnly = `C-503-${marker}`;

  // 1. In-stock filter #1 (`FC-1104-<marker>`, qty 5, Rs 5169.49) via /api/filter-stock
  const fsFuelRes = await req('POST', '/api/filter-stock', {
    body: { filter_type: 'Primary Fuel Filter', brand: 'Sakura', part_no: pnFuelInStock, qty_in_stock: 5, unit_cost: 5169.49 },
  });
  assert.equal(fsFuelRes.status, 201, fsFuelRes.text);
  const fsFuelRow = await db.get('SELECT id, stock_item_id FROM cw.filter_stock WHERE id = ?', [fsFuelRes.data.id]);
  const fuelStockItemId = Number(fsFuelRow.stock_item_id);
  await db.run(
    `INSERT INTO core.filter_prices (filter_no, filter_no_norm, category, unit_price, uses)
     VALUES (?, ?, 'Primary Fuel Filter', 5169.49, 28) ON CONFLICT (filter_no_norm) DO NOTHING`,
    [pnFuelInStock, normF(pnFuelInStock)]
  );

  // 2. In-stock filter #2 with spaces (`2786 0911 <marker>`, qty 10, Rs 4800)
  const fsSpacedRes = await req('POST', '/api/filter-stock', {
    body: { filter_type: 'Fuel Water Separator', brand: 'Fleetguard', part_no: pnSpacedInStock, qty_in_stock: 10, unit_cost: 4800 },
  });
  assert.equal(fsSpacedRes.status, 201, fsSpacedRes.text);

  // 3. In-stock equivalent filter (`SO-10006-<marker>`, qty 4, Rs 1450)
  const fsEquivRes = await req('POST', '/api/filter-stock', {
    body: { filter_type: 'Engine Oil Filter', brand: 'HIFI', part_no: pnEquivInStock, qty_in_stock: 4, unit_cost: 1450 },
  });
  assert.equal(fsEquivRes.status, 201, fsEquivRes.text);

  // 4. Out-of-stock filter (`C-1121-<marker>`, qty 0 in filter_stock & canonical balance = 0)
  const fsZeroRes = await req('POST', '/api/filter-stock', {
    body: { filter_type: 'Engine Oil Filter', brand: 'Sakura', part_no: pnZeroStock, qty_in_stock: 0, unit_cost: 1350 },
  });
  assert.equal(fsZeroRes.status, 201, fsZeroRes.text);
  const fsZeroRow = await db.get('SELECT id, stock_item_id FROM cw.filter_stock WHERE id = ?', [fsZeroRes.data.id]);
  const zeroStockItemId = Number(fsZeroRow.stock_item_id);
  await db.run(
    `INSERT INTO core.stock_item_balances (stock_item_id, store_id, on_hand_qty, reserved_qty, wac_unit_cost, inventory_value_cents, updated_at)
     VALUES (?, ?, 0, 0, 1350, 0, CURRENT_TIMESTAMP)
     ON CONFLICT (stock_item_id, store_id) DO UPDATE SET on_hand_qty = 0, wac_unit_cost = 1350`,
    [zeroStockItemId, cwStoreLocId]
  );
  await db.run(
    `INSERT INTO core.filter_prices (filter_no, filter_no_norm, category, unit_price, uses)
     VALUES (?, ?, 'Engine Oil Filter', 1350, 27) ON CONFLICT (filter_no_norm) DO NOTHING`,
    [pnZeroStock, normF(pnZeroStock)]
  );

  // Cross-reference catalogue linking zero-stock `C-1121-<marker>` <-> in-stock `SO-10006-<marker>`
  const catId = await insert(
    `INSERT INTO core.filter_catalogue (category, oem_pn, oem_pn_norm, hifi_pn, hifi_pn_norm, uses)
     VALUES ('Engine Oil Filter', ?, ?, ?, ?, 15)`,
    pnZeroStock, normF(pnZeroStock), pnEquivInStock, normF(pnEquivInStock)
  );
  await db.run(
    `INSERT INTO core.filter_xrefs (catalogue_id, brand, part_number, part_number_norm, ref_type, source)
     VALUES (?, 'Sakura', ?, ?, 'cross', 'test'), (?, 'HIFI', ?, ?, 'cross', 'test')`,
    [catId, pnZeroStock, normF(pnZeroStock), catId, pnEquivInStock, normF(pnEquivInStock)]
  );

  // 5. Canonical `store_items`-only filter (NOT in cw.filter_stock, internal SKU `FLT-...`)
  const coreTx = db.withSchema('core');
  const storeOnlyItem = await ItemMasterService.createItem(coreTx, {
    name: `Oil Filter (${pnStoreItemOnly})`,
    item_type: 'filter',
    part_number: `FLT-SI-${marker}`,
    unit: 'nos',
    default_wac_unit_cost: 1950,
    source_table: 'store_items',
  }, USERS.admin);
  await StockLedgerService.postMovement(coreTx, {
    storeLocationId: cwStoreLocId,
    stockItemId: storeOnlyItem.id,
    txnType: 'OPENING_BALANCE',
    qtyDelta: 3,
    unitCost: 1950,
    refType: 'phase1_reconcile',
    refNo: `P1OB-TEST-${marker}`,
    sourceTable: 'stock_item_balances',
    idempotencyKey: `test_si_open:${marker}`,
    actor: USERS.admin,
  });

  // 6. Legacy zero/negative stock_moves noise (alphabetically first: 000-NOISE-01..25)
  for (let i = 1; i <= 25; i++) {
    const tag = String(i).padStart(2, '0');
    await db.run(
      `INSERT INTO cw.stock_moves (section, kind, item_key, item_name, qty, unit_price, txn_date, source_table, source_id, physical_store_id, counts)
       VALUES ('filter', 'out', ?, ?, 1, 0, '2026-08-01', 'service_filters', ?, ?, 1)`,
      [`000NOISE${marker}${tag}`, `000-NOISE-${marker}-${tag}`, 900000 + i, cwStoreLocId]
    );
  }

  // 7. In-stock lubricant (`15W40-T-<marker>`, 50L) for pre-cutover oil double-deduction test
  const oilCode = `15W40-T-${marker}`;
  const oilProdId = await insert(
    `INSERT INTO core.products (code, name, category, unit, stock_qty, unit_price)
     VALUES (?, ?, 'oil', 'L', 50, 1475)`,
    oilCode, `Engine Oil ${oilCode}`
  );
  const oilProdRow = await coreTx.get('SELECT * FROM core.products WHERE id = ?', [oilProdId]);
  const oilStockItem = await OilService.resolveOrProvisionOilStockItem(coreTx, oilProdRow, USERS.admin);
  await StockLedgerService.postMovement(coreTx, {
    storeLocationId: cwStoreLocId,
    stockItemId: oilStockItem.id,
    txnType: 'OPENING_BALANCE',
    qtyDelta: 50,
    unitCost: 1475,
    refType: 'phase1_reconcile',
    refNo: `P1OB-OIL-${marker}`,
    sourceTable: 'stock_item_balances',
    idempotencyKey: `test_oil_open:${marker}`,
    actor: USERS.admin,
  });

  const getBal = async (stockItemId) => {
    const r = await coreTx.get(
      'SELECT COALESCE(on_hand_qty, 0)::double precision AS qty FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?',
      [cwStoreLocId, stockItemId]
    );
    return Number((r && r.qty) || 0);
  };

  // -------------------------------------------------------------------------
  // 1. Add Service filter lookup (`GET /api/filters/stock-search`)
  // -------------------------------------------------------------------------
  await t.test('Add Service stock-search returns {store, rule, items, equivalents}, prioritizes in-stock, matches normF, and finds equivalents', async () => {
    // 1a. Empty query on focus (Fuel Sedimentary) — must show in-stock filters FIRST, not 000-NOISE rows
    const emptyRes = await req('GET', '/api/filters/stock-search?q=&category=Fuel+Sedimentary&limit=20');
    assert.equal(emptyRes.status, 200, emptyRes.text);
    assert.equal(Array.isArray(emptyRes.data), false, 'stock-search must return an object, not a bare Array');
    assert.ok(Array.isArray(emptyRes.data.items), 'response.items must be an array');
    assert.ok(Array.isArray(emptyRes.data.equivalents), 'response.equivalents must be an array');
    assert.ok(emptyRes.data.store && Number(emptyRes.data.store.id) === cwStoreLocId, 'response.store must match resolved store');
    assert.ok(emptyRes.data.items.length >= 4, 'must return all seeded in-stock filters');
    assert.ok(emptyRes.data.items[0].in_stock > 0, 'first item on empty focus must be in stock');
    assert.equal(typeof emptyRes.data.items[0].in_stock, 'number', 'in_stock must be numeric');
    assert.ok(!emptyRes.data.items.some((x) => String(x.filter_no).includes(`000-NOISE-${marker}`)), '0/negative stock_moves noise must not crowd focus list');

    // Fuel category items must rank above oil items among in-stock entries
    const fuelIdx = emptyRes.data.items.findIndex((x) => x.filter_no === pnFuelInStock || x.filter_no === pnSpacedInStock);
    const oilIdx = emptyRes.data.items.findIndex((x) => x.filter_no === pnStoreItemOnly);
    assert.ok(fuelIdx >= 0, 'in-stock fuel filter must appear on focus');
    if (oilIdx >= 0) assert.ok(fuelIdx < oilIdx, 'fuel-category in-stock filter should rank above oil-category filter for Fuel Sedimentary row');

    // 1b. Lowercase + hyphen query (`fc-1104-<marker>`) AND stripped query (`fc1104<marker>`)
    const hypRes = await req('GET', `/api/filters/stock-search?q=${encodeURIComponent(`fc-1104-${marker.toLowerCase()}`)}&category=Fuel+Sedimentary&limit=20`);
    assert.equal(hypRes.status, 200);
    assert.equal(hypRes.data.items[0].filter_no, pnFuelInStock);
    assert.equal(hypRes.data.items[0].in_stock, 5);
    assert.equal(hypRes.data.items[0].unit_price, 5169.49);
    assert.equal(hypRes.data.items[0].stock_item_id, fuelStockItemId);
    assert.equal(hypRes.data.items[0].filter_stock_id, Number(fsFuelRow.id));

    const normRes = await req('GET', `/api/filters/stock-search?q=${encodeURIComponent(`FC1104${marker}`)}&limit=20`);
    assert.equal(normRes.status, 200);
    assert.equal(normRes.data.items[0].filter_no, pnFuelInStock);
    assert.equal(normRes.data.items[0].in_stock, 5);

    // 1c. Space-stripped query against spaced part_no (`2786 0911 <marker>`)
    const spacedRes = await req('GET', `/api/filters/stock-search?q=${encodeURIComponent(`27860911${marker}`)}&limit=20`);
    assert.equal(spacedRes.status, 200);
    assert.equal(spacedRes.data.items[0].filter_no, pnSpacedInStock);
    assert.equal(spacedRes.data.items[0].in_stock, 10);
    assert.equal(spacedRes.data.items[0].unit_price, 4800);

    // 1d. `store_items`-only canonical filter (not in cw.filter_stock)
    const siRes = await req('GET', `/api/filters/stock-search?q=${encodeURIComponent(pnStoreItemOnly)}&category=Engine+Oil+Filter&limit=20`);
    assert.equal(siRes.status, 200);
    assert.equal(siRes.data.items[0].filter_no, pnStoreItemOnly);
    assert.equal(siRes.data.items[0].in_stock, 3);
    assert.equal(siRes.data.items[0].unit_price, 1950);
    assert.equal(siRes.data.items[0].stock_item_id, storeOnlyItem.id);
    assert.equal(siRes.data.items[0].filter_stock_id, null);

    // 1e. Out-of-stock filter returns in-stock cross-reference equivalent
    const eqRes = await req('GET', `/api/filters/stock-search?q=${encodeURIComponent(pnZeroStock)}&category=Engine+Oil+Filter&limit=20`);
    assert.equal(eqRes.status, 200);
    assert.equal(eqRes.data.items[0].filter_no, pnZeroStock);
    assert.equal(eqRes.data.items[0].in_stock, 0);
    assert.ok(eqRes.data.equivalents.length >= 1, 'must return in-stock cross-reference equivalent');
    assert.equal(eqRes.data.equivalents[0].filter_no, pnEquivInStock);
    assert.equal(eqRes.data.equivalents[0].in_stock, 4);

    // 1f. Service-only RBAC user (`services: edit`, `filters: none`) can use lookup & stock-context
    const rbacRes = await req('GET', `/api/filters/stock-search?q=${encodeURIComponent(pnFuelInStock)}&limit=10`, { user: 'svcOnly' });
    assert.equal(rbacRes.status, 200, rbacRes.text);
    assert.equal(rbacRes.data.items[0].filter_no, pnFuelInStock);
    const ctxRes = await req('GET', '/api/filters/stock-context', { user: 'svcOnly' });
    assert.equal(ctxRes.status, 200, ctxRes.text);
    assert.equal(Number(ctxRes.data.store.id), cwStoreLocId);
  });

  // -------------------------------------------------------------------------
  // 2. Post-cutover Add & Edit Service: canonical deduction, strict 409, and takenBy edit credit
  // -------------------------------------------------------------------------
  await t.test('Post-cutover Add & Edit Service deducts canonically, preserves 409 on 0-stock new service, and credits takenBy on edit', async () => {
    // 2a. New service requesting out-of-stock filter still fails strictly with 409
    const zeroFail = await req('POST', '/api/filters/services', {
      body: {
        asset_id: assetId,
        service_date: '2027-01-02',
        performed_by_type: 'INTERNAL_WORKSHOP',
        filters: [{ category: 'Engine Oil Filter', filter_no: pnZeroStock, xe: 'X', qty: 1, price: 1350 }],
      },
    });
    assert.equal(zeroFail.status, 409, `Expected 409 on out-of-stock new service, got ${zeroFail.status}: ${zeroFail.text}`);
    assert.match(String(zeroFail.data && zeroFail.data.error), /Insufficient stock/i);

    // 2b. Create post-cutover service consuming all 3 units of store_items-only filter + 2 of FC-1104
    const createRes = await req('POST', '/api/filters/services', {
      body: {
        asset_id: assetId,
        service_date: '2027-01-02',
        performed_by_type: 'INTERNAL_WORKSHOP',
        filters: [
          { category: 'Engine Oil Filter', filter_no: pnStoreItemOnly, xe: 'X', qty: 3, price: 1950, stock_item_id: storeOnlyItem.id },
          { category: 'Primary Fuel Filter', filter_no: pnFuelInStock, xe: 'X', qty: 2, price: 5169.49, stock_item_id: fuelStockItemId, filter_stock_id: Number(fsFuelRow.id) },
        ],
      },
    });
    assert.equal(createRes.status, 201, createRes.text);
    const postSvcId = Number(createRes.data.id);
    assert.equal(await getBal(storeOnlyItem.id), 0, 'store_items-only filter must deduct 3 -> 0');
    assert.equal(await getBal(fuelStockItemId), 3, 'FC-1104 must deduct 5 -> 3');

    // 2c. Edit Service stock-search credits service's own consumed qty back
    const editSearchSi = await req('GET', `/api/filters/stock-search?service_id=${postSvcId}&q=${encodeURIComponent(pnStoreItemOnly)}&limit=10`);
    assert.equal(editSearchSi.status, 200);
    assert.equal(editSearchSi.data.items[0].in_stock, 3, 'Edit Service stock-search must credit own 3 units of C-503');

    const editSearchFuel = await req('GET', `/api/filters/stock-search?service_id=${postSvcId}&q=${encodeURIComponent(pnFuelInStock)}&limit=10`);
    assert.equal(editSearchFuel.status, 200);
    assert.equal(editSearchFuel.data.items[0].in_stock, 5, 'Edit Service stock-search must credit own 2 units of FC-1104 (3 + 2 = 5)');

    // 2d. Edit post-cutover service: reduce FC-1104 2 -> 1, keep C-503 at 3
    const editRes = await req('PUT', `/api/filters/services/${postSvcId}`, {
      body: {
        asset_id: assetId,
        service_date: '2027-01-02',
        performed_by_type: 'INTERNAL_WORKSHOP',
        filters: [
          { category: 'Engine Oil Filter', filter_no: pnStoreItemOnly, xe: 'X', qty: 3, price: 1950, stock_item_id: storeOnlyItem.id },
          { category: 'Primary Fuel Filter', filter_no: pnFuelInStock, xe: 'X', qty: 1, price: 5169.49, stock_item_id: fuelStockItemId, filter_stock_id: Number(fsFuelRow.id) },
        ],
      },
    });
    assert.equal(editRes.status, 200, editRes.text);
    assert.equal(await getBal(storeOnlyItem.id), 0, 'C-503 stays at 0 after edit');
    assert.equal(await getBal(fuelStockItemId), 4, 'FC-1104 restored from 3 -> 4 after qty 2 -> 1 edit');
  });

  // -------------------------------------------------------------------------
  // 3. Pre-cutover historical service edited TWICE+ (CRITICAL GUARD: snapshot BEFORE reversal)
  // -------------------------------------------------------------------------
  await t.test('Pre-cutover historical service multi-edit preserves 0-stock legacy filter & oil at 0 net movement while reversing/re-applying newly added filters accurately', async () => {
    // Seed a pre-cutover historical service (created_at 2026-10-13, BEFORE phase1_reconcile OPENING_BALANCE)
    // matching live VPS service #1754: C-1121 (0 stock) + 15W40 oil (6L), zero canonical stock_transactions.
    const histSvcId = await insert(
      `INSERT INTO cw.service_jobs
         (asset_id, vehicle_label, service_date, job_no, service_type, performed_by_type,
          workshop_id, physical_store_id, status, created_at, updated_at)
       VALUES (?, ?, '2026-10-13', ?, 'Full Service', 'INTERNAL_WORKSHOP', ?, ?, 'ACTIVE',
               '2026-10-13T10:00:00Z', '2026-10-13T10:00:00Z')`,
      assetId, assetCode, `HIST-SVC-${marker}`, Number(cwWs.id), cwStoreLocId
    );
    const histFilterLineId = await insert(
      `INSERT INTO cw.service_filters
         (service_id, filter_no, filter_no_norm, category, action_type, qty, price, physical_store_id)
       VALUES (?, ?, ?, 'Engine Oil Filter', 'X', 1, 1350, ?)`,
      histSvcId, pnZeroStock, normF(pnZeroStock), cwStoreLocId
    );
    await db.run(
      `INSERT INTO cw.service_oils (service_id, oil_name, oil_type, action_type, qty, price)
       VALUES (?, 'Engine Oil', ?, 'C', 6, 8850)`,
      [histSvcId, oilCode]
    );
    await db.run(
      `INSERT INTO cw.stock_moves (section, kind, item_key, item_name, qty, unit_price, txn_date, source_table, source_id, store_id, physical_store_id, counts)
       VALUES ('filter', 'out', ?, ?, 1, 1350, '2026-10-13', 'service_filters', ?, 1, ?, 1)`,
      [normF(pnZeroStock), pnZeroStock, histFilterLineId, cwStoreLocId]
    );

    const fuelBalBefore = await getBal(fuelStockItemId); // should be 4
    const oilBalBefore = await getBal(oilStockItem.id);  // should be 50
    const zeroBalBefore = await getBal(zeroStockItemId); // should be 0
    assert.equal(fuelBalBefore, 4);
    assert.equal(oilBalBefore, 50);
    assert.equal(zeroBalBefore, 0);

    // Edit-mode lookup on historical service credits own pre-cutover C-1121 qty 1
    const histLookup = await req('GET', `/api/filters/stock-search?service_id=${histSvcId}&q=${encodeURIComponent(pnZeroStock)}&limit=10`);
    assert.equal(histLookup.status, 200);
    assert.equal(histLookup.data.items[0].in_stock, 1, 'Historical service lookup must credit own pre-cutover C-1121 qty 1');

    // EDIT #1: Keep C-1121 (qty 1, 0 stock) + 15W40 (6L), ADD in-stock FC-1104 (qty 1)
    const edit1 = await req('PUT', `/api/filters/services/${histSvcId}`, {
      body: {
        asset_id: assetId,
        service_date: '2026-10-13',
        performed_by_type: 'INTERNAL_WORKSHOP',
        filters: [
          { category: 'Engine Oil Filter', filter_no: pnZeroStock, xe: 'X', qty: 1, price: 1350 },
          { category: 'Primary Fuel Filter', filter_no: pnFuelInStock, xe: 'X', qty: 1, price: 5169.49, stock_item_id: fuelStockItemId, filter_stock_id: Number(fsFuelRow.id) },
        ],
        oils: [
          { oil_name: 'Engine Oil', oil_type: oilCode, cv: 'C', qty: 6, price: 8850 },
        ],
      },
    });
    assert.equal(edit1.status, 200, `Edit #1 of pre-cutover service must NOT 409: ${edit1.text}`);
    assert.equal(await getBal(zeroStockItemId), 0, 'Edit #1: pre-cutover C-1121 must stay at 0 (zero net movement)');
    assert.equal(await getBal(oilStockItem.id), 50, 'Edit #1: pre-cutover 15W40 oil must stay at 50 (no double-deduction)');
    assert.equal(await getBal(fuelStockItemId), 3, 'Edit #1: newly added FC-1104 qty 1 must deduct 4 -> 3');

    // EDIT #2 (CRITICAL SNAPSHOT-BEFORE-REVERSAL TEST):
    // Keep C-1121 (qty 1) + 15W40 (6L), change FC-1104 qty 1 -> 2.
    // If prevCanonicalPostedQty had been read AFTER reversal, FC-1104 would be misclassified as legacy
    // and would only deduct 1 (or 0) instead of reversing +1 and re-applying -2!
    const edit2 = await req('PUT', `/api/filters/services/${histSvcId}`, {
      body: {
        asset_id: assetId,
        service_date: '2026-10-13',
        performed_by_type: 'INTERNAL_WORKSHOP',
        filters: [
          { category: 'Engine Oil Filter', filter_no: pnZeroStock, xe: 'X', qty: 1, price: 1350 },
          { category: 'Primary Fuel Filter', filter_no: pnFuelInStock, xe: 'X', qty: 2, price: 5169.49, stock_item_id: fuelStockItemId, filter_stock_id: Number(fsFuelRow.id) },
        ],
        oils: [
          { oil_name: 'Engine Oil', oil_type: oilCode, cv: 'C', qty: 6, price: 8850 },
        ],
      },
    });
    assert.equal(edit2.status, 200, `Edit #2 must succeed: ${edit2.text}`);
    assert.equal(await getBal(zeroStockItemId), 0, 'Edit #2: pre-cutover C-1121 must remain at 0 net movement');
    assert.equal(await getBal(oilStockItem.id), 50, 'Edit #2: pre-cutover 15W40 oil must remain at 50 (0 net movement)');
    assert.equal(await getBal(fuelStockItemId), 2, 'Edit #2: FC-1104 must reverse +1 (3->4) and re-apply -2 (4->2)');

    // EDIT #3: Remove FC-1104 completely while keeping C-1121 (qty 1) + 15W40 (6L)
    const edit3 = await req('PUT', `/api/filters/services/${histSvcId}`, {
      body: {
        asset_id: assetId,
        service_date: '2026-10-13',
        performed_by_type: 'INTERNAL_WORKSHOP',
        filters: [
          { category: 'Engine Oil Filter', filter_no: pnZeroStock, xe: 'X', qty: 1, price: 1350 },
        ],
        oils: [
          { oil_name: 'Engine Oil', oil_type: oilCode, cv: 'C', qty: 6, price: 8850 },
        ],
      },
    });
    assert.equal(edit3.status, 200, `Edit #3 must succeed: ${edit3.text}`);
    assert.equal(await getBal(zeroStockItemId), 0, 'Edit #3: pre-cutover C-1121 stays 0');
    assert.equal(await getBal(oilStockItem.id), 50, 'Edit #3: pre-cutover 15W40 oil stays 50');
    assert.equal(await getBal(fuelStockItemId), 4, 'Edit #3: removing FC-1104 restores balance cleanly back to 4');
  });
});
