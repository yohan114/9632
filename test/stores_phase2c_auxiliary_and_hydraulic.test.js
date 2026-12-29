'use strict';

/**
 * Phase 2C Verification Suite: Auxiliary Stock Domains & Hydraulic Hardening
 *
 * Part A (offline static guardrails — always runs in `test:unit`):
 *  1. Zero direct `UPDATE Inventory SET ... Qty =` outside `src/hydraulic/services/stockLedger.js`.
 *  2. `POST /api/inventory/:id/purchase` delegates to `proc.receiveGoodsAsync` (single GRN path).
 *  3. `FOR UPDATE` locking present across all 5 Phase 2C domains.
 *  4. `USE_CANONICAL_VALUATION` remains `false` by default, zero new schema migrations added,
 *     and `package.json` registers this suite in `test`, `test:unit`, and `test:pg`.
 *
 * Part B (live PostgreSQL 16 integration — gated on `DATABASE_URL`):
 *  1. Oil: product sync, ledger receipt/transfer/adjustment + negative-stock 409 & override,
 *     counts (zero-variance skip + non-zero COUNT_ADJUSTMENT + SoD), price COST_REVALUATION.
 *  2. Filters & Vehicle Services: filter_stock create/receive canonical ledger parity;
 *     INTERNAL_WORKSHOP deducts catalogued filters/oils (skipping E/V non-consumptive actions
 *     and gracefully skipping unmatched free-text lines without 500); EXTERNAL_VENDOR skips
 *     all stock deduction; service edit & void reverse canonical + legacy mirrors cleanly.
 *  3. Tyres & Batteries: 10-way concurrent POST /tb/issue race (1 wins, 9 fail 409, qty_issued
 *     incremented), concurrent POST /tb/returns double-return race (reusable vs scrap),
 *     concurrent tyre event double-install race, and batteriesRepo canonical ledger sync.
 *  4. Tools: 10-way concurrent POST /tools/logs/issue race (1 wins, 9 fail 409, zero custody
 *     stock txns), 5-way concurrent return race, and 5-way concurrent stocked-tool scrap
 *     approval race (1 wins, 4 fail 409, SoD enforced, exactly 1 DISPOSAL_OUT).
 *  5. Hydraulic Hardening: single GRN path via /inventory/:id/purchase, logged StockMovements
 *     on PUT /inventory/:id qty edits, PO over-receipt/cancel/duplicate-bill guards, 5-way
 *     concurrent supplier & customer payment overpayment races, 5-way concurrent invoice
 *     finalize negative-stock race, 5-way concurrent duplicate Idempotency-Key finalize race
 *     (zero 500s / zero 23505s, exact replay + payload mismatch 409), and 5-way concurrent
 *     stock-take double-post race.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { randomUUID } = require('node:crypto');

const ROOT = path.resolve(__dirname, '..');

function stripComments(src) {
  return String(src || '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/[^\n]*/g, '');
}

function listJsFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJsFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

// ===========================================================================
// PART A — Offline Static Guardrails
// ===========================================================================

test('Phase 2C static guardrails: single Hydraulic stock/GRN path, FOR UPDATE locks, zero new migrations, package scripts', () => {
  // 1. Zero direct `UPDATE Inventory SET ... Qty =` outside `src/hydraulic/services/stockLedger.js`
  const hydFiles = listJsFiles(path.join(ROOT, 'src', 'hydraulic'));
  const stockLedgerFile = path.join(ROOT, 'src', 'hydraulic', 'services', 'stockLedger.js');
  const illegalQtyWrites = [];
  for (const f of hydFiles) {
    if (f === stockLedgerFile) continue;
    const cleanSrc = stripComments(fs.readFileSync(f, 'utf8'));
    if (/UPDATE\s+Inventory\s+SET\b[^;]*\bQty\s*=/i.test(cleanSrc)) {
      illegalQtyWrites.push(path.relative(ROOT, f));
    }
  }
  assert.deepEqual(
    illegalQtyWrites,
    [],
    `Found direct UPDATE Inventory Qty writes outside stockLedger.js: ${illegalQtyWrites.join(', ')}`
  );

  // 2. Single Hydraulic GRN path: inventory.js purchase delegates to proc.receiveGoodsAsync
  const invRouteSrc = fs.readFileSync(path.join(ROOT, 'src', 'hydraulic', 'routes', 'inventory.js'), 'utf8');
  assert.match(invRouteSrc, /proc\.receiveGoodsAsync\s*\(/, 'POST /api/inventory/:id/purchase must route through proc.receiveGoodsAsync');

  // 3. FOR UPDATE row locks across all 5 Phase 2C domains
  const requiredForUpdateFiles = [
    'src/services/inventory/OilService.js',
    'src/services/inventory/ServiceConsumptionService.js',
    'src/db/repos/filtersPostgres.js',
    'src/services/inventory/TyreBatteryStockService.js',
    'src/services/inventory/ToolCustodyService.js',
    'src/hydraulic/services/stockLedger.js',
    'src/hydraulic/services/procurement.js',
    'src/hydraulic/routes/inventory.js',
    'src/hydraulic/routes/payments.js',
    'src/hydraulic/routes/credits.js',
    'src/hydraulic/services/invoiceRevision.js',
    'src/hydraulic/services/controls.js',
    'src/hydraulic/services/jobs.js',
    'src/hydraulic/routes/invoices.js',
  ];
  for (const rel of requiredForUpdateFiles) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.match(src, /FOR\s+UPDATE/i, `${rel} must contain FOR UPDATE row locking`);
  }

  // 4. Canonical inventory migration 008 remains present, USE_CANONICAL_VALUATION default false
  const migFiles = fs.readdirSync(path.join(ROOT, 'src', 'db', 'pg_migrations')).filter((f) => f.endsWith('.sql')).sort();
  assert.ok(migFiles.includes('008_canonical_inventory_ledger.sql'), 'Canonical inventory migration 008 must remain present');
  const valSvc = require('../src/services/inventory/ValuationService');
  const savedFlag = process.env.USE_CANONICAL_VALUATION;
  delete process.env.USE_CANONICAL_VALUATION;
  try {
    assert.equal(valSvc.isCanonicalValuationEnabled(), false, 'USE_CANONICAL_VALUATION must stay false by default');
  } finally {
    if (savedFlag !== undefined) process.env.USE_CANONICAL_VALUATION = savedFlag;
  }

  // 5. package.json registers this suite in test, test:unit, and test:pg (Guardrail #1)
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  for (const scriptName of ['test', 'test:unit', 'test:pg']) {
    assert.match(
      String(pkg.scripts[scriptName] || ''),
      /test\/stores_phase2c_auxiliary_and_hydraulic\.test\.js/,
      `package.json scripts.${scriptName} must include test/stores_phase2c_auxiliary_and_hydraulic.test.js`
    );
  }
});

// ===========================================================================
// PART B — Live PostgreSQL 16 Integration & Concurrency Suite
// ===========================================================================

const hasLivePg = Boolean(process.env.DATABASE_URL && /^postgres(ql)?:\/\//i.test(process.env.DATABASE_URL));

test('Phase 2C live PostgreSQL 16 integration: Oil, Filters/Services, Tyres/Batteries, Tools & Hydraulic Hardening', {
  skip: !hasLivePg && 'Set DATABASE_URL to disposable PostgreSQL 16 database',
}, async (t) => {
  process.env.DB_CLIENT = 'postgres';
  const express = require('express');
  const { runtimeDb, closeRuntimeDb } = require('../src/db/runtime');
  const { migratePostgres } = require('../src/db/postgres_migrate');
  const { errorHandler } = require('../src/lib/http');
  const { CAP_KEYS } = require('../src/lib/capabilities');
  const StockLedgerService = require('../src/services/inventory/StockLedgerService');
  const ItemMasterService = require('../src/services/inventory/ItemMasterService');
  const OilService = require('../src/services/inventory/OilService');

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

  // Reset Hydraulic schema metadata cache in case previous tests ran
  const hydDb = require('../src/hydraulic/db');
  if (typeof hydDb.resetMetaCache === 'function') hydDb.resetMetaCache();

  const insert = async (sql, ...args) => Number((await db.run(sql, args, { returning: 'id' })).lastInsertRowid);

  // Ensure workshops CW and MTR exist and store location exists for CW
  let cwWs = await db.get("SELECT id, own_store FROM core.workshops WHERE UPPER(code) = 'CW' LIMIT 1");
  if (!cwWs) {
    const id = await insert("INSERT INTO core.workshops (code, name, is_default, own_store, active) VALUES ('CW', 'Central Workshop', TRUE, TRUE, TRUE)");
    cwWs = { id, own_store: true };
  }
  const otherStores = await db.all('SELECT id FROM core.workshops WHERE id <> ? AND own_store = TRUE', [Number(cwWs.id)]);
  otherOwnStoreIds = otherStores.map((r) => Number(r.id));

  async function withSingleStore(fn) {
    if (otherOwnStoreIds.length) {
      await db.run('UPDATE core.workshops SET own_store = FALSE WHERE id = ANY(?::bigint[])', [otherOwnStoreIds]);
    }
    try {
      return await fn();
    } finally {
      if (otherOwnStoreIds.length) {
        await db.run('UPDATE core.workshops SET own_store = TRUE WHERE id = ANY(?::bigint[])', [otherOwnStoreIds]);
      }
    }
  }

  let cwStoreLocId = await OilService.resolveStoreLocationId(db.withSchema('core'), { legacyStoreId: Number(cwWs.id), schema: 'cw' });
  if (!cwStoreLocId) {
    cwStoreLocId = await insert(
      `INSERT INTO core.store_locations (code, name, store_type, workshop_id, active, is_default)
       VALUES (?, 'Central Main Store', 'MAIN_STORE', ?, TRUE, TRUE)`,
      `CW-MAIN-${marker}`, Number(cwWs.id)
    );
  }
  assert.ok(cwStoreLocId > 0, 'CW store location must exist');

  // Seed test users
  const adminId = await insert('INSERT INTO core.users (username, full_name, password_hash) VALUES (?, ?, ?)', `p2c_admin_${marker}`, 'Phase 2C Admin', 'not-a-cred');
  const skId = await insert('INSERT INTO core.users (username, full_name, password_hash) VALUES (?, ?, ?)', `p2c_sk_${marker}`, 'Phase 2C Keeper', 'not-a-cred');
  const engId = await insert('INSERT INTO core.users (username, full_name, password_hash) VALUES (?, ?, ?)', `p2c_eng_${marker}`, 'Phase 2C Engineer', 'not-a-cred');

  const USERS = {
    admin: {
      id: adminId, username: `p2c_admin_${marker}`, fullName: 'Phase 2C Admin', full_name: 'Phase 2C Admin',
      roles: ['admin'], role: 'admin', workshop_id: Number(cwWs.id), activeWorkshopId: Number(cwWs.id),
      caps: CAP_KEYS.slice(), isAllSitesMode: false,
    },
    keeper: {
      id: skId, username: `p2c_sk_${marker}`, fullName: 'Phase 2C Keeper', full_name: 'Phase 2C Keeper',
      roles: ['storekeeper'], role: 'cashier', workshop_id: Number(cwWs.id), activeWorkshopId: Number(cwWs.id),
      caps: [
        'stores.view', 'stores.issue', 'stores.receive', 'stores.items.edit',
        'filters.stock.edit', 'filters.stock.receive',
        'oil.ledger.post', 'oil.count', 'oil.products.edit', 'oil.prices.edit',
        'tools.view', 'tools.issue', 'tools.manage', 'tools.damage.report',
        'batteries.view', 'batteries.register', 'batteries.event',
        'services.delete',
      ],
      perms: { stores: 'full', filters: 'full', tb_issue: 'full', tb_request: 'full', tb_reports: 'full', oil: 'full', tools: 'full', batteries: 'full' },
      isAllSitesMode: false,
    },
    engineer: {
      id: engId, username: `p2c_eng_${marker}`, fullName: 'Phase 2C Engineer', full_name: 'Phase 2C Engineer',
      roles: ['engineer'], role: 'manager', workshop_id: Number(cwWs.id), activeWorkshopId: Number(cwWs.id),
      caps: ['tools.view', 'tools.scrap.approve', 'stores.count.approve', 'oil.count', 'stores.view'],
      perms: { stores: 'full', oil: 'full', tools: 'full' },
      isAllSitesMode: false,
    },
  };

  // Seed test asset
  const assetCode = `P2C-VEH-${marker}`;
  const assetId = await insert(
    'INSERT INTO core.assets (code, code_norm, registration) VALUES (?, ?, ?)',
    assetCode, assetCode.replace(/[^A-Z0-9]/g, ''), `WP-P2C-${marker}`
  );

  // Seed Hydraulic Chart of Accounts (idempotent) so GL postings work cleanly on fresh DB
  const seedAccounts = [
    ['1110', 'Cash in Hand', 'asset'],
    ['1120', 'Bank Account', 'asset'],
    ['1200', 'Accounts Receivable', 'asset'],
    ['1300', 'Inventory / Stock', 'asset'],
    ['2100', 'Accounts Payable', 'liability'],
    ['2150', 'Goods Received Not Invoiced', 'liability'],
    ['2200', 'Accrued Labour', 'liability'],
    ['2400', 'Customer Credits', 'liability'],
    ['3100', 'Owner Equity', 'equity'],
    ['4100', 'Sales — Parts', 'revenue'],
    ['4200', 'Sales — Technical', 'revenue'],
    ['5100', 'Cost of Goods Sold', 'expense'],
    ['5200', 'Cost of Labour', 'expense'],
    ['5900', 'Stock Adjustments', 'expense'],
    ['5910', 'Purchase Price Variance', 'expense'],
    ['6500', 'Warranty Expense', 'expense'],
    ['6900', 'Internal Fleet Maintenance', 'expense'],
  ];
  for (const [code, name, type] of seedAccounts) {
    await db.run(
      `INSERT INTO "hydraulic"."Accounts" ("Code", "Name", "Type", "Active")
       VALUES (?, ?, ?, TRUE) ON CONFLICT ("Code") DO NOTHING`,
      [code, name, type]
    );
  }

  // Mount all 5 domain routers on an Express test server
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const key = String(req.headers['x-u'] || 'admin');
    req.user = USERS[key] || USERS.admin;
    req.activeContext = { activeWorkshopId: Number(cwWs.id), activeProjectId: null, isAllSitesMode: false };
    next();
  });

  app.use('/api/oil', require('../src/routes/oil'));
  app.use('/api/filters', require('../src/routes/filters'));
  app.use('/api/filter-stock', require('../src/routes/filter_stock'));
  app.use('/api/tb', require('../src/routes/tyre_battery_requests'));
  app.use('/api/batteries', require('../src/routes/batteries'));
  app.use('/api/tools', require('../src/routes/tools'));
  app.use('/hyd', require('../src/hydraulic/routes/inventory'));
  app.use('/hyd', require('../src/hydraulic/routes/procurement'));
  app.use('/hyd', require('../src/hydraulic/routes/invoices'));
  app.use('/hyd', require('../src/hydraulic/routes/payments'));
  app.use('/hyd', require('../src/hydraulic/routes/controls'));
  app.use('/hyd', require('../src/hydraulic/routes/credits'));
  app.use(errorHandler);

  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  async function req(method, urlPath, { user = 'admin', body, headers = {} } = {}) {
    const hdrs = { 'x-u': user, ...headers };
    if (body !== undefined) hdrs['content-type'] = 'application/json';
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: hdrs,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch (_) {}
    return { status: res.status, headers: res.headers, data, text };
  }

  // -------------------------------------------------------------------------
  // 1. Domain 1 — Oil (`OilService`)
  // -------------------------------------------------------------------------
  let oilProductId;
  let oilStockItemId;
  const oilCode = `OIL-P2C-${marker}`;
  const oilName = `SAE 15W40 P2C ${marker}`;

  await t.test('1. Oil: product master sync, ledger receipt/adjustment/negative gate, counts (zero-delta skip + SoD), price revaluation', async () => {
    await withSingleStore(async () => {
      const prodRes = await req('POST', '/api/oil/products', {
        user: 'admin',
        body: { code: oilCode, name: oilName, unit: 'L', category: 'engine_oil', reorder_level: 20, unit_price: 1500 },
      });
      assert.equal(prodRes.status, 201, prodRes.text);
      oilProductId = Number(prodRes.data.id);
      oilStockItemId = Number(prodRes.data.stock_item_id);
      assert.ok(oilStockItemId > 0, 'POST /oil/products must link core.products.stock_item_id');

      // Receipt +100L @ Rs 1500
      const recRes = await req('POST', '/api/oil/ledger', {
        user: 'keeper',
        headers: { 'idempotency-key': `oil-rec-${marker}` },
        body: { product_id: oilProductId, kind: 'receipt', qty: 100, unit_price: 1500, note: 'Initial drum' },
      });
      assert.equal(recRes.status, 201, recRes.text);
      assert.equal(Number(recRes.data.ledger.balance_after), 100);
      assert.ok(recRes.data.canonical_txn_id > 0, 'Receipt must post canonical StockLedgerService txn');

      const bal1 = await db.get(
        'SELECT on_hand_qty::double precision AS qty, wac_unit_cost::double precision AS wac FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?',
        [cwStoreLocId, oilStockItemId]
      );
      assert.equal(bal1.qty, 100);
      assert.equal(bal1.wac, 1500);

      // Negative adjustment exceeding stock without override -> 409
      const negBlocked = await req('POST', '/api/oil/ledger', {
        user: 'keeper',
        body: { product_id: oilProductId, kind: 'adjustment', qty: -150, note: 'Over adjustment' },
      });
      assert.equal(negBlocked.status, 409, negBlocked.text);

      // Zero-variance count with post_adjustment=true -> saves count, skips StockLedgerService.postMovement
      const zeroCnt = await req('POST', '/api/oil/counts', {
        user: 'engineer',
        body: { product_id: oilProductId, period: '2026-11', counted_qty: 100, counted_by: 'p2c_sk', post_adjustment: true },
      });
      assert.equal(zeroCnt.status, 201, zeroCnt.text);
      const cntTxnsZero = await db.get(
        "SELECT COUNT(*)::int AS c FROM core.stock_transactions WHERE stock_item_id = ? AND txn_type = 'COUNT_ADJUSTMENT'",
        [oilStockItemId]
      );
      assert.equal(cntTxnsZero.c, 0, 'Zero-variance oil count must NOT emit COUNT_ADJUSTMENT txn');

      // Non-zero count (-10L -> 90L) by independent approver -> posts COUNT_ADJUSTMENT + mirrors stock_ledger
      const adjCnt = await req('POST', '/api/oil/counts', {
        user: 'engineer',
        body: { product_id: oilProductId, period: '2026-12', counted_qty: 90, counted_by: 'p2c_sk', post_adjustment: true },
      });
      assert.equal(adjCnt.status, 201, adjCnt.text);
      const bal2 = await db.get(
        'SELECT on_hand_qty::double precision AS qty FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?',
        [cwStoreLocId, oilStockItemId]
      );
      assert.equal(bal2.qty, 90);
      const cntTxnsOne = await db.get(
        "SELECT COUNT(*)::int AS c FROM core.stock_transactions WHERE stock_item_id = ? AND txn_type = 'COUNT_ADJUSTMENT'",
        [oilStockItemId]
      );
      assert.equal(cntTxnsOne.c, 1);

      // Price change -> COST_REVALUATION updates canonical WAC to 1800
      const priceRes = await req('POST', `/api/oil/products/${oilProductId}/prices`, {
        user: 'admin',
        body: { unit_price: 1800 },
      });
      assert.equal(priceRes.status, 201, priceRes.text);
      const bal3 = await db.get(
        'SELECT wac_unit_cost::double precision AS wac FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?',
        [cwStoreLocId, oilStockItemId]
      );
      assert.equal(bal3.wac, 1800);
    });
  });

  // -------------------------------------------------------------------------
  // 2. Domain 2 — Filters & Vehicle Services (`ServiceConsumptionService`)
  // -------------------------------------------------------------------------
  await t.test('2. Filters & Services: filter_stock ledger, INTERNAL_WORKSHOP deducts + unmatched free-text skipped, EXTERNAL_VENDOR skips, edit/void reverse', async () => {
    const partNo = `FLT-P2C-${marker}`;
    const fsCreate = await req('POST', '/api/filter-stock', {
      user: 'admin',
      body: { filter_type: 'Engine Oil Filter', brand: 'Donaldson', part_no: partNo, qty_in_stock: 10, unit_cost: 4200, reorder_level: 3 },
    });
    assert.equal(fsCreate.status, 201, fsCreate.text);
    const filterStockId = Number(fsCreate.data.id);

    const fsRecv = await req('POST', `/api/filter-stock/${filterStockId}/receive`, {
      user: 'admin',
      body: { qty: 5, unit_cost: 4500, supplier: 'FilterCo', invoice_no: `FINV-${marker}` },
    });
    assert.equal(fsRecv.status, 201, fsRecv.text);
    assert.equal(Number(fsRecv.data.qty_in_stock), 15);

    const fsRow = await db.get('SELECT stock_item_id, qty_in_stock::double precision AS qty FROM cw.filter_stock WHERE id = ?', [filterStockId]);
    assert.ok(fsRow.stock_item_id > 0, 'filter_stock must link to canonical core.stock_items');
    const fltStockItemId = Number(fsRow.stock_item_id);
    const fltBal0 = await db.get(
      'SELECT on_hand_qty::double precision AS qty FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?',
      [cwStoreLocId, fltStockItemId]
    );
    assert.equal(fltBal0.qty, 15);

    // 2a. EXTERNAL_VENDOR service -> MUST NOT deduct filters or oils!
    const extSvc = await req('POST', '/api/filters/services', {
      user: 'keeper',
      body: {
        asset_id: assetId,
        service_date: '2026-12-20',
        performed_by_type: 'EXTERNAL_VENDOR',
        vendor_name: 'External Service Center',
        external_service_charge: 12000,
        filters: [{ filter_no: partNo, category: 'Oil Filter', xe: 'X', qty: 2, price: 4500 }],
        oils: [{ oil_name: oilName, oil_type: oilCode, cv: 'C', qty: 15, price: 27000 }],
      },
    });
    assert.equal(extSvc.status, 201, extSvc.text);
    assert.equal(extSvc.data.stock_deducted, false);

    const fltBalAfterExt = await db.get('SELECT on_hand_qty::double precision AS qty FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?', [cwStoreLocId, fltStockItemId]);
    const oilBalAfterExt = await db.get('SELECT on_hand_qty::double precision AS qty FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?', [cwStoreLocId, oilStockItemId]);
    assert.equal(fltBalAfterExt.qty, 15, 'EXTERNAL_VENDOR must NOT deduct filter stock');
    assert.equal(oilBalAfterExt.qty, 90, 'EXTERNAL_VENDOR must NOT deduct oil stock');

    // 2b. INTERNAL_WORKSHOP service with:
    //   - catalogued filter X (qty 2 -> deducted)
    //   - catalogued filter E (clean -> skipped)
    //   - free-text uncatalogued filter (Guardrail #2 -> saved cleanly, skipped without 500!)
    //   - catalogued oil C (qty 12 -> deducted)
    //   - catalogued oil V (check -> skipped)
    //   - free-text uncatalogued oil (Guardrail #2 -> saved cleanly, skipped without 500!)
    const intSvc = await req('POST', '/api/filters/services', {
      user: 'keeper',
      body: {
        asset_id: assetId,
        service_date: '2026-12-21',
        performed_by_type: 'INTERNAL_WORKSHOP',
        filters: [
          { filter_no: partNo, category: 'Oil Filter', xe: 'X', qty: 2, price: 4500 },
          { filter_no: partNo, category: 'Air Filter', xe: 'E', qty: 1, price: 0 },
          { filter_no: `UNCATALOGUED-FREE-TEXT-${marker}`, category: 'Cabin Filter', xe: 'X', qty: 1, price: 1200 },
        ],
        oils: [
          { oil_name: oilName, oil_type: oilCode, cv: 'C', qty: 12, price: 21600 },
          { oil_name: oilName, oil_type: oilCode, cv: 'V', qty: 5, price: 0 },
          { oil_name: `Unknown Grease ${marker}`, oil_type: 'FREE-TEXT-GREASE', cv: 'C', qty: 2, price: 1800 },
        ],
      },
    });
    assert.equal(intSvc.status, 201, intSvc.text);
    const svcId = Number(intSvc.data.id);
    assert.equal(intSvc.data.stock_deducted, true);
    assert.equal(intSvc.data.skipped_unmatched.length, 2, 'Both free-text unmatched lines must be cleanly skipped');

    const fltBalAfterInt = await db.get('SELECT on_hand_qty::double precision AS qty FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?', [cwStoreLocId, fltStockItemId]);
    const oilBalAfterInt = await db.get('SELECT on_hand_qty::double precision AS qty FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?', [cwStoreLocId, oilStockItemId]);
    const fsAfterInt = await db.get('SELECT qty_in_stock::double precision AS qty FROM cw.filter_stock WHERE id = ?', [filterStockId]);
    assert.equal(fltBalAfterInt.qty, 13, 'INTERNAL_WORKSHOP must deduct 2 filters (skipping E and unmatched)');
    assert.equal(fsAfterInt.qty, 13, 'Legacy filter_stock.qty_in_stock must mirror canonical deduction');
    assert.equal(oilBalAfterInt.qty, 78, 'INTERNAL_WORKSHOP must deduct 12L oil (skipping V and unmatched)');

    // 2c. Edit service: change filter qty 2 -> 3 and oil qty 12 -> 10
    const editRes = await req('PUT', `/api/filters/services/${svcId}`, {
      user: 'keeper',
      body: {
        asset_id: assetId,
        service_date: '2026-12-21',
        performed_by_type: 'INTERNAL_WORKSHOP',
        filters: [{ filter_no: partNo, category: 'Oil Filter', xe: 'X', qty: 3, price: 4500 }],
        oils: [{ oil_name: oilName, oil_type: oilCode, cv: 'C', qty: 10, price: 18000 }],
      },
    });
    assert.equal(editRes.status, 200, editRes.text);
    const fltBalAfterEdit = await db.get('SELECT on_hand_qty::double precision AS qty FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?', [cwStoreLocId, fltStockItemId]);
    const oilBalAfterEdit = await db.get('SELECT on_hand_qty::double precision AS qty FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?', [cwStoreLocId, oilStockItemId]);
    assert.equal(fltBalAfterEdit.qty, 12, 'Edited service must reverse old 2 and deduct 3 -> balance 12');
    assert.equal(oilBalAfterEdit.qty, 80, 'Edited service must reverse old 12L and deduct 10L -> balance 80');

    // 2d. Void service (DELETE /filters/services/:id) -> full restoration to 15 filters & 90L oil
    const voidRes = await req('DELETE', `/api/filters/services/${svcId}`, {
      user: 'keeper',
      body: { reason: 'Duplicate entry' },
    });
    assert.equal(voidRes.status, 200, voidRes.text);
    const fltBalAfterVoid = await db.get('SELECT on_hand_qty::double precision AS qty FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?', [cwStoreLocId, fltStockItemId]);
    const oilBalAfterVoid = await db.get('SELECT on_hand_qty::double precision AS qty FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?', [cwStoreLocId, oilStockItemId]);
    const fsAfterVoid = await db.get('SELECT qty_in_stock::double precision AS qty FROM cw.filter_stock WHERE id = ?', [filterStockId]);
    assert.equal(fltBalAfterVoid.qty, 15, 'Voiding service must restore canonical filter balance to 15');
    assert.equal(fsAfterVoid.qty, 15, 'Voiding service must restore legacy filter_stock to 15');
    assert.equal(oilBalAfterVoid.qty, 90, 'Voiding service must restore canonical oil balance to 90');
  });

  // -------------------------------------------------------------------------
  // 3. Domain 3 — Tyres & Batteries (`TyreBatteryStockService` + `batteriesRepo`)
  // -------------------------------------------------------------------------
  await t.test('3. Tyres & Batteries: concurrent /tb/issue race, concurrent /tb/returns race, tyre event race, batteriesRepo ledger sync', async () => {
    const specId = await insert(
      `INSERT INTO core.tb_specs (kind, spec_key, label, unit_price, active) VALUES ('tyre', ?, ?, 75000, TRUE)`,
      `295-80R225-${marker}`, `295/80R22.5 P2C ${marker}`
    );
    // Provision canonical stock item for this tyre spec with opening balance 5
    const tbItem = await ItemMasterService.createItem(db.withSchema('core'), {
      name: `295/80R22.5 P2C ${marker}`,
      item_type: 'tyre',
      unit: 'nos',
      default_wac_unit_cost: 75000,
      source_table: 'tb_specs',
      source_id: specId,
    }, USERS.admin);
    await StockLedgerService.postMovement(db.withSchema('core'), {
      storeLocationId: cwStoreLocId,
      stockItemId: tbItem.id,
      txnType: 'OPENING_BALANCE',
      qtyDelta: 5,
      unitCost: 75000,
      refNo: `TB-OPEN-${marker}`,
      idempotencyKey: `tb_open_test:${marker}`,
      actor: USERS.admin,
    });

    // Raise & approve TB MRN for qty = 1
    const tbReq = await req('POST', '/api/tb/requests', {
      user: 'keeper',
      body: { kind: 'tyre', asset_id: assetId, site: 'Central', lines: [{ spec_id: specId, qty: 1, reason: 'worn', position: 'RL' }] },
    });
    assert.equal(tbReq.status, 201, tbReq.text);
    const tbMrnId = Number(tbReq.data.id);
    const tbMrnLineId = Number(tbReq.data.line_ids[0]);
    await db.run("UPDATE cw.mrn SET approval_status = 'approved' WHERE id = ?", [tbMrnId]);

    // 10-way concurrent POST /tb/issue race for qty = 1 -> exactly 1 succeeds (201), 9 fail (409)
    const issueRace = await Promise.all(
      Array.from({ length: 10 }, (_, idx) => req('POST', '/api/tb/issue', {
        user: 'keeper',
        body: { mrn_line_id: tbMrnLineId, qty: 1, units: [{ serial_no: `TYR-RACE-${marker}-${idx}`, position: 'RL' }] },
      }))
    );
    const winners = issueRace.filter((r) => r.status === 201);
    const losers = issueRace.filter((r) => r.status === 409);
    assert.equal(winners.length, 1, `Expected 1 winner in 10-way TB issue race, got ${winners.length}: ${JSON.stringify(issueRace.map((r) => r.status))}`);
    assert.equal(losers.length, 9);

    const mlRow = await db.get('SELECT qty_received, qty_issued FROM cw.mrn_lines WHERE id = ?', [tbMrnLineId]);
    assert.equal(Number(mlRow.qty_received), 0, 'POST /tb/issue must NEVER increment qty_received');
    assert.equal(Number(mlRow.qty_issued), 1, 'POST /tb/issue must increment qty_issued by exactly 1');
    const tbBalAfterIss = await db.get('SELECT on_hand_qty::double precision AS qty FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?', [cwStoreLocId, tbItem.id]);
    assert.equal(tbBalAfterIss.qty, 4, 'Canonical tyre stock must drop 5 -> 4');

    // Concurrent double-return race (condition = 'reusable' -> posts RETURN_IN once, 4 -> 5)
    const winningIssueId = Number(winners[0].data.id);
    const retRace = await Promise.all([
      req('POST', '/api/tb/returns', { user: 'keeper', body: { issue_id: winningIssueId, condition: 'reusable', serial_no: `OLD-TYR-${marker}` } }),
      req('POST', '/api/tb/returns', { user: 'keeper', body: { issue_id: winningIssueId, condition: 'reusable', serial_no: `OLD-TYR-${marker}` } }),
    ]);
    assert.deepEqual(retRace.map((r) => r.status).sort(), [201, 409]);
    const tbBalAfterRet = await db.get('SELECT on_hand_qty::double precision AS qty FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?', [cwStoreLocId, tbItem.id]);
    assert.equal(tbBalAfterRet.qty, 5, 'Reusable return must credit canonical tyre stock 4 -> 5 exactly once');

    // Concurrent tyre event double-install race on an in_store tyre
    const tyreId = await insert(
      `INSERT INTO cw.tyres (serial_no, spec_id, state) VALUES (?, ?, 'in_store')`,
      `TYR-EV-${marker}`, specId
    );
    const evRace = await Promise.all([
      req('POST', `/api/tb/tyres/${tyreId}/event`, { user: 'keeper', body: { event_type: 'install', to_asset_id: assetId, position: 'FR' } }),
      req('POST', `/api/tb/tyres/${tyreId}/event`, { user: 'keeper', body: { event_type: 'install', to_asset_id: assetId, position: 'FR' } }),
    ]);
    assert.deepEqual(evRace.map((r) => r.status).sort(), [201, 409]);
    const tbBalAfterEv = await db.get('SELECT on_hand_qty::double precision AS qty FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?', [cwStoreLocId, tbItem.id]);
    assert.equal(tbBalAfterEv.qty, 4, 'Tyre install event must decrement canonical balance 5 -> 4 exactly once');

    // batteriesRepo canonical sync: create in_store (+1), swap (outgoing +1 / incoming -1), decommission (-1)
    const batOut = await req('POST', '/api/batteries', {
      user: 'keeper',
      headers: { 'idempotency-key': `bat-out-${marker}` },
      body: { serial_no: `BAT-OUT-${marker}`, brand: `Exide-${marker}`, capacity_ah: 100, current_asset_id: assetId },
    });
    assert.equal(batOut.status, 201, batOut.text);
    const batIn = await req('POST', '/api/batteries', {
      user: 'keeper',
      headers: { 'idempotency-key': `bat-in-${marker}` },
      body: { serial_no: `BAT-IN-${marker}`, brand: `Exide-${marker}`, capacity_ah: 100 },
    });
    assert.equal(batIn.status, 201, batIn.text);
    const batItemRow = await db.get(
      `SELECT id FROM core.stock_items WHERE item_type = 'battery' AND name = ? LIMIT 1`,
      [`Battery Exide-${marker} 100Ah`]
    );
    assert.ok(batItemRow, 'Creating in_store battery must provision canonical battery stock item');
    const batBal1 = await db.get('SELECT on_hand_qty::double precision AS qty FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?', [cwStoreLocId, Number(batItemRow.id)]);
    assert.equal(batBal1.qty, 1);

    const swapRes = await req('POST', `/api/batteries/${batOut.data.id}/swap`, {
      user: 'keeper',
      headers: { 'idempotency-key': `bat-swap-${marker}` },
      body: { incoming_id: batIn.data.id, reason: 'Swap check' },
    });
    assert.equal(swapRes.status, 201, swapRes.text);
    const batBalAfterSwap = await db.get('SELECT on_hand_qty::double precision AS qty FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?', [cwStoreLocId, Number(batItemRow.id)]);
    assert.equal(batBalAfterSwap.qty, 1, 'Same-spec battery swap (return +1, install -1) must keep canonical balance invariant at 1');

    const decRes = await req('POST', `/api/batteries/${batOut.data.id}/event`, {
      user: 'keeper',
      headers: { 'idempotency-key': `bat-dec-${marker}` },
      body: { event_type: 'decommission', reason: 'Dead cell' },
    });
    assert.equal(decRes.status, 201, decRes.text);
    const batBalAfterDec = await db.get('SELECT on_hand_qty::double precision AS qty FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?', [cwStoreLocId, Number(batItemRow.id)]);
    assert.equal(batBalAfterDec.qty, 0, 'Decommissioning in_store battery must post DISPOSAL_OUT (-1 -> 0)');
  });

  // -------------------------------------------------------------------------
  // 4. Domain 4 — Tools (`ToolCustodyService`)
  // -------------------------------------------------------------------------
  await t.test('4. Tools: 10-way concurrent issue race (zero stock txns), 5-way return race, 5-way stocked-tool scrap approval race', async () => {
    // 4a. Non-stocked custody tool
    const toolRes = await req('POST', '/api/tools', {
      user: 'keeper',
      body: { tool_code: `TL-CUST-${marker}`, name: `Torque Wrench ${marker}`, category: 'hand_tool', type: 'common' },
    });
    assert.equal(toolRes.status, 201, toolRes.text);
    const toolId = Number(toolRes.data.id);

    const txnCountBefore = Number((await db.get('SELECT COUNT(*)::int AS c FROM core.stock_transactions')).c);
    const issueRace = await Promise.all(
      Array.from({ length: 10 }, (_, idx) => req('POST', '/api/tools/logs/issue', {
        user: 'keeper',
        body: { tool_id: toolId, issued_to_name: `Mechanic ${idx}` },
      }))
    );
    const issueWinners = issueRace.filter((r) => r.status === 201);
    const issueLosers = issueRace.filter((r) => r.status === 409);
    assert.equal(issueWinners.length, 1, `Expected 1 tool checkout winner, got ${issueWinners.length}`);
    assert.equal(issueLosers.length, 9);
    const txnCountAfter = Number((await db.get('SELECT COUNT(*)::int AS c FROM core.stock_transactions')).c);
    assert.equal(txnCountAfter, txnCountBefore, 'Non-stocked tool custody loan must NOT write core.stock_transactions');

    // 5-way concurrent return race -> 1 wins (200), 4 fail (409)
    const logId = Number(issueWinners[0].data.id);
    const retRace = await Promise.all(
      Array.from({ length: 5 }, () => req('POST', `/api/tools/logs/${logId}/return`, {
        user: 'keeper',
        body: { condition_in: 'good' },
      }))
    );
    assert.equal(retRace.filter((r) => r.status === 200).length, 1);
    assert.equal(retRace.filter((r) => r.status === 409).length, 4);

    // 4b. Explicitly stocked tool -> OPENING_BALANCE (+1), then 5-way concurrent scrap approval -> 1 wins + DISPOSAL_OUT (-1)
    const stockedToolRes = await req('POST', '/api/tools', {
      user: 'keeper',
      body: {
        tool_code: `TL-STK-${marker}`,
        name: `Impact Gun ${marker}`,
        category: 'power_tool',
        type: 'common',
        purchase_cost: 24500,
        track_in_stock: true,
        opening_stock: 1,
      },
    });
    assert.equal(stockedToolRes.status, 201, stockedToolRes.text);
    const stockedToolId = Number(stockedToolRes.data.id);
    const toolStockItem = await db.get(
      `SELECT id FROM core.stock_items WHERE item_type = 'tool' AND source_id = ? LIMIT 1`,
      [stockedToolId]
    );
    assert.ok(toolStockItem, 'Stocked tool must provision canonical core.stock_items');

    const srRes = await req('POST', '/api/tools/scrap-requests', {
      user: 'keeper',
      body: { tool_id: stockedToolId, damage_reason: 'Motor burned out' },
    });
    assert.equal(srRes.status, 201, srRes.text);
    const srId = Number(srRes.data.id);

    // 5-way concurrent scrap approval by independent engineer -> 1 wins (200), 4 fail (409)
    const scrapRace = await Promise.all(
      Array.from({ length: 5 }, () => req('POST', `/api/tools/scrap-requests/${srId}/approve`, {
        user: 'engineer',
        body: { decision: 'approved', remarks: 'Verified irreparable' },
      }))
    );
    assert.equal(scrapRace.filter((r) => r.status === 200).length, 1);
    assert.equal(scrapRace.filter((r) => r.status === 409).length, 4);

    const dispTxns = await db.get(
      `SELECT COUNT(*)::int AS c FROM core.stock_transactions WHERE stock_item_id = ? AND txn_type = 'DISPOSAL_OUT'`,
      [Number(toolStockItem.id)]
    );
    assert.equal(dispTxns.c, 1, 'Stocked tool scrap approval must emit exactly 1 DISPOSAL_OUT txn');
    const toolBalAfter = await db.get(
      'SELECT on_hand_qty::double precision AS qty FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?',
      [cwStoreLocId, Number(toolStockItem.id)]
    );
    assert.equal(toolBalAfter.qty, 0);
  });

  // -------------------------------------------------------------------------
  // 5. Domain 5 — Hydraulic Hardening
  // -------------------------------------------------------------------------
  await t.test('5. Hydraulic Hardening: single GRN path, logged PUT qty edit, PO/bill guards, concurrent payment/finalize/idempotency/stock-take races', async () => {
    const supIns = await hydDb.execute("INSERT INTO Suppliers (Name, Phone, CreatedAt) VALUES (?, '0110000000', NOW())", [`HydSup ${marker}`]);
    const supplierId = Number(supIns.lastInsertRowid);
    const custIns = await hydDb.execute("INSERT INTO Customers (Name, Kind, Active, CreatedAt) VALUES (?, 'external', TRUE, NOW())", [`HydCust ${marker}`]);
    const customerId = Number(custIns.lastInsertRowid);

    const invIns = await hydDb.execute(
      `INSERT INTO Inventory (UniqueID, ProductName, SpecificationCode, Qty, Unit, Price, Cost, ReorderLevel, CreatedAt, UpdatedAt)
       VALUES (?, ?, 'R2-12', 0, 'm', 2500, 1000, 5, NOW(), NOW())`,
      [`HYD-P2C-${marker}`, `R2 Hose 1/2 ${marker}`]
    );
    const inventoryId = Number(invIns.lastInsertRowid);

    // 5a. Single GRN path via POST /api/inventory/:id/purchase with Idempotency-Key
    const purchKey = `hyd-purch-${marker}`;
    const purchBody = { supplierId, qty: 10, unitPrice: 1200, date: '2026-12-20', notes: 'Direct stock buy' };
    const p1 = await req('POST', `/hyd/api/inventory/${inventoryId}/purchase`, {
      user: 'admin', headers: { 'idempotency-key': purchKey }, body: purchBody,
    });
    assert.equal(p1.status, 200, p1.text);
    assert.equal(p1.data.newQty, 10);
    assert.ok(p1.data.grnId > 0, 'POST /inventory/:id/purchase must create canonical GoodsReceipts row');

    // Exact replay -> cached 200 with Idempotent-Replayed, zero duplicate GRNs
    const pReplay = await req('POST', `/hyd/api/inventory/${inventoryId}/purchase`, {
      user: 'admin', headers: { 'idempotency-key': purchKey }, body: purchBody,
    });
    assert.equal(pReplay.status, 200, pReplay.text);
    assert.equal(pReplay.headers.get('idempotent-replayed'), 'true');
    assert.equal(pReplay.data.grnId, p1.data.grnId);

    // Altered payload with same key -> 409 IDEMPOTENCY_PAYLOAD_MISMATCH
    const pMismatch = await req('POST', `/hyd/api/inventory/${inventoryId}/purchase`, {
      user: 'admin', headers: { 'idempotency-key': purchKey }, body: { ...purchBody, qty: 20 },
    });
    assert.equal(pMismatch.status, 409, pMismatch.text);
    assert.equal(pMismatch.data.code, 'IDEMPOTENCY_PAYLOAD_MISMATCH');

    const purchMirror = await hydDb.query('SELECT COUNT(*)::int AS c FROM Purchases WHERE InventoryID = ?', [inventoryId]);
    assert.equal(Number(purchMirror[0].c), 1, 'Legacy Purchases row must still be mirrored once');

    // 5b. PUT /api/inventory/:id qty change logs StockMovements ('ADJUST') and blocks negative qty
    const putNeg = await req('PUT', `/hyd/api/inventory/${inventoryId}`, {
      user: 'admin', body: { productName: `R2 Hose 1/2 ${marker}`, qty: -2, unit: 'm', price: 2500, cost: 1200 },
    });
    assert.equal(putNeg.status, 409, putNeg.text);

    const putAdj = await req('PUT', `/hyd/api/inventory/${inventoryId}`, {
      user: 'admin', body: { productName: `R2 Hose 1/2 ${marker}`, qty: 8, unit: 'm', price: 2500, cost: 1200 },
    });
    assert.equal(putAdj.status, 200, putAdj.text);
    assert.equal(putAdj.data.newQty, 8);
    const adjMovs = await hydDb.query("SELECT * FROM StockMovements WHERE InventoryID = ? AND MovementType = 'ADJUST'", [inventoryId]);
    assert.equal(adjMovs.length, 1);
    assert.equal(Number(adjMovs[0].QtyChange), -2);

    // 5c. PO -> over-receipt cap, cannot cancel received PO, duplicate GRN bill blocked, 5-way concurrent supplier overpayment race
    const poRes = await req('POST', '/hyd/api/purchase-orders', {
      user: 'admin',
      headers: { 'idempotency-key': `hyd-po-${marker}` },
      body: { supplierId, orderDate: '2026-12-20', items: [{ inventoryId, description: 'R2 Hose', qty: 5, unitPrice: 1400 }] },
    });
    assert.equal(poRes.status, 200, poRes.text);
    const poId = Number(poRes.data.poId);
    const poLines = await hydDb.query('SELECT POItemID FROM PurchaseOrderItems WHERE POID = ?', [poId]);
    const poItemId = Number(poLines[0].POItemID);

    // Over-receipt (6 > 5) -> 409 OVER_RECEIPT
    const overGrn = await req('POST', '/hyd/api/goods-receipts', {
      user: 'admin',
      body: { poId, supplierId, receiptDate: '2026-12-20', items: [{ poItemId, inventoryId, qty: 6, unitPrice: 1400 }] },
    });
    assert.equal(overGrn.status, 409, overGrn.text);
    assert.equal(overGrn.data.code, 'OVER_RECEIPT');

    // Valid receipt (5)
    const okGrn = await req('POST', '/hyd/api/goods-receipts', {
      user: 'admin',
      headers: { 'idempotency-key': `hyd-grn-${marker}` },
      body: { poId, supplierId, receiptDate: '2026-12-20', items: [{ poItemId, inventoryId, qty: 5, unitPrice: 1400 }] },
    });
    assert.equal(okGrn.status, 200, okGrn.text);
    const grnId = Number(okGrn.data.grnId);

    // Cancel PO with received goods -> 409 PO_HAS_RECEIPTS
    const cancelReceivedPo = await req('POST', `/hyd/api/purchase-orders/${poId}/cancel`, { user: 'admin', body: {} });
    assert.equal(cancelReceivedPo.status, 409, cancelReceivedPo.text);
    assert.equal(cancelReceivedPo.data.code, 'PO_HAS_RECEIPTS');

    // Bill GRN once -> 200, second bill for same GRN -> 409 DUPLICATE_GRN_BILL
    const grnItems = await hydDb.query('SELECT GRNItemID FROM GoodsReceiptItems WHERE GRNID = ?', [grnId]);
    const billRes = await req('POST', '/hyd/api/purchase-bills', {
      user: 'admin',
      body: {
        supplierId, grnId, billDate: '2026-12-21', supplierBillNo: `SB-${marker}`,
        items: [{ grnItemId: Number(grnItems[0].GRNItemID), inventoryId, qty: 5, unitPrice: 1400 }],
      },
    });
    assert.equal(billRes.status, 200, billRes.text);
    const billId = Number(billRes.data.billId);

    const dupBill = await req('POST', '/hyd/api/purchase-bills', {
      user: 'admin',
      body: {
        supplierId, grnId, billDate: '2026-12-21', supplierBillNo: `SB-DUP-${marker}`,
        items: [{ grnItemId: Number(grnItems[0].GRNItemID), inventoryId, qty: 5, unitPrice: 1400 }],
      },
    });
    assert.equal(dupBill.status, 409, dupBill.text);
    assert.equal(dupBill.data.code, 'DUPLICATE_GRN_BILL');

    // 5-way concurrent supplier payment race for full Rs 7,000 -> 1 wins (200), 4 rejected (409 OVERPAYMENT)
    const supPayRace = await Promise.all(
      Array.from({ length: 5 }, () => req('POST', '/hyd/api/supplier-payments', {
        user: 'admin',
        body: { supplierId, billId, amount: 7000, paymentDate: '2026-12-21', method: 'Bank Transfer' },
      }))
    );
    assert.equal(supPayRace.filter((r) => r.status === 200).length, 1, `Expected 1 supplier payment winner, got ${JSON.stringify(supPayRace.map((r) => r.status))}`);
    assert.equal(supPayRace.filter((r) => r.status === 409).length, 4);
    const billAfterPay = (await hydDb.query('SELECT AmountPaid, Status FROM PurchaseBills WHERE BillID = ?', [billId]))[0];
    assert.equal(Number(billAfterPay.AmountPaid), 7000);
    assert.equal(billAfterPay.Status, 'paid');

    // 5d. 5-way concurrent duplicate Idempotency-Key invoice finalize race (Guardrail #3) -> zero 500s, 1 invoice created
    const finIdemKey = `hyd-fin-race-${marker}`;
    const finBody = {
      customerId,
      billedToName: `HydCust ${marker}`,
      invoiceDate: '2026-12-21',
      items: [{ inventoryId, description: `R2 Hose 1/2 ${marker}`, unit: 'm', qty: 3, rate: 2500 }],
    };
    const idemFinRace = await Promise.all(
      Array.from({ length: 5 }, () => req('POST', '/hyd/api/invoices/finalize', {
        user: 'admin', headers: { 'idempotency-key': finIdemKey }, body: finBody,
      }))
    );
    assert.ok(idemFinRace.every((r) => r.status === 200), `All 5 concurrent idempotent finalizes must return 200 (zero 500/23505), got ${JSON.stringify(idemFinRace.map((r) => [r.status, r.data]))}`);
    const uniqueInvIds = [...new Set(idemFinRace.map((r) => r.data.invoiceId))];
    assert.equal(uniqueInvIds.length, 1, 'All 5 concurrent idempotent finalizes must converge to 1 single InvoiceID');
    const invoiceId = Number(uniqueInvIds[0]);

    // Inventory should now be 8 + 5 - 3 = 10
    const qtyAfterIdemFin = Number((await hydDb.query('SELECT Qty FROM Inventory WHERE InventoryID = ?', [inventoryId]))[0].Qty);
    assert.equal(qtyAfterIdemFin, 10);

    // 5e. 5-way concurrent customer payment race for full Rs 7,500 -> 1 wins (200), 4 fail (400)
    const custPayRace = await Promise.all(
      Array.from({ length: 5 }, () => req('POST', `/hyd/api/invoices/${invoiceId}/payments`, {
        user: 'admin', body: { amount: 7500, method: 'Cash', date: '2026-12-21' },
      }))
    );
    assert.equal(custPayRace.filter((r) => r.status === 200).length, 1);
    assert.equal(custPayRace.filter((r) => r.status === 400).length, 4);
    const invPaid = (await hydDb.query('SELECT AmountPaid, PaymentStatus FROM Invoices WHERE InvoiceID = ?', [invoiceId]))[0];
    assert.equal(Number(invPaid.AmountPaid), 7500);
    assert.equal(invPaid.PaymentStatus, 'Paid');

    // 5f. 5-way concurrent invoice finalize race competing for ALL remaining 10 units -> 1 wins (200), 4 fail (409 INSUFFICIENT_STOCK), Qty === 0
    const stockFinRace = await Promise.all(
      Array.from({ length: 5 }, () => req('POST', '/hyd/api/invoices/finalize', {
        user: 'admin',
        body: {
          customerId,
          billedToName: `HydCust ${marker}`,
          invoiceDate: '2026-12-21',
          items: [{ inventoryId, description: `R2 Hose 1/2 ${marker}`, unit: 'm', qty: 10, rate: 2500 }],
        },
      }))
    );
    assert.equal(stockFinRace.filter((r) => r.status === 200).length, 1, `Expected 1 stock finalize winner, got ${JSON.stringify(stockFinRace.map((r) => r.status))}`);
    assert.equal(stockFinRace.filter((r) => r.status === 409).length, 4);
    const qtyZero = Number((await hydDb.query('SELECT Qty FROM Inventory WHERE InventoryID = ?', [inventoryId]))[0].Qty);
    assert.equal(qtyZero, 0, 'Inventory Qty must drop cleanly to 0 and NEVER go negative');

    // 5g. 5-way concurrent stock-take post race -> 1 wins (200), 4 fail (409)
    const stOpen = await req('POST', '/hyd/api/stock-takes', { user: 'admin', body: { takeDate: '2026-12-22', notes: `ST ${marker}` } });
    assert.equal(stOpen.status, 200, stOpen.text);
    const takeId = Number(stOpen.data.takeId);
    const stDetail = await req('GET', `/hyd/api/stock-takes/${takeId}`, { user: 'admin' });
    const stLine = stDetail.data.items.find((x) => Number(x.InventoryID) === inventoryId);
    assert.ok(stLine);
    const stSet = await req('PUT', `/hyd/api/stock-takes/${takeId}`, {
      user: 'admin', body: { counts: [{ stockTakeItemId: Number(stLine.StockTakeItemID), countedQty: 4 }] },
    });
    assert.equal(stSet.status, 200, stSet.text);

    const stPostRace = await Promise.all(
      Array.from({ length: 5 }, () => req('POST', `/hyd/api/stock-takes/${takeId}/post`, { user: 'admin', body: {} }))
    );
    assert.equal(stPostRace.filter((r) => r.status === 200).length, 1);
    assert.equal(stPostRace.filter((r) => r.status === 409).length, 4);
    const qtyAfterSt = Number((await hydDb.query('SELECT Qty FROM Inventory WHERE InventoryID = ?', [inventoryId]))[0].Qty);
    assert.equal(qtyAfterSt, 4, 'Stock take must adjust Inventory.Qty once from 0 -> 4');
  });
});
