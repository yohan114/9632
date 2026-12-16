'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

test('scope.wsSql emits PostgreSQL-safe TRUE and FALSE when clientName is postgres', (t) => {
  const root = path.resolve(__dirname, '..');
  const scopePath = require.resolve(path.join(root, 'src/lib/scope.js'));
  const adapterPath = require.resolve(path.join(root, 'src/db/adapter.js'));

  const saved = new Map();
  for (const p of [scopePath, adapterPath]) {
    saved.set(p, require.cache[p]);
    delete require.cache[p];
  }
  t.after(() => {
    for (const [p, entry] of saved.entries()) {
      if (entry) require.cache[p] = entry;
      else delete require.cache[p];
    }
  });

  require.cache[adapterPath] = { id: adapterPath, filename: adapterPath, loaded: true, exports: { clientName: 'postgres' } };
  const scope = require(scopePath);

  const sql = scope.wsSql('j.workshop_id', 1);
  assert.match(sql, /is_default = TRUE/);
  assert.doesNotMatch(sql, /is_default = 1/);

  const emptySql = scope.wsSql('j.workshop_id', []);
  assert.equal(emptySql, ' AND FALSE');
});

test('storesPostgres router registers all core SK Issue, MIN, GRN Voucher, Received, Transfer, and MRN routes', () => {
  const router = require('../src/routes/storesPostgres');
  const registered = new Set();
  for (const layer of router.stack) {
    if (!layer.route) continue;
    for (const m of Object.keys(layer.route.methods)) {
      registered.add(`${m.toUpperCase()} ${layer.route.path}`);
    }
  }

  const requiredRoutes = [
    // Phase 1: SK Issue & Ongoing Job MIN
    'GET /stock-items/search',
    'GET /issue-categories',
    'GET /issues/kpis',
    'POST /stock-issue',
    'GET /min',
    'GET /min/:id',
    'POST /min',
    'POST /min/:id/approve',
    'POST /min/:id/receive',
    'POST /min/:id/reject',
    'POST /min/:id/sign',
    // Phase 2: GRN Vouchers & Add Received
    'GET /grn-vouchers',
    'GET /grn-vouchers/:id',
    'POST /grn-vouchers',
    'POST /grn-vouchers/:id/approve',
    'POST /grn-vouchers/:id/reject',
    'POST /grn-vouchers/:id/sign',
    'POST /grn/:id/approve',
    'POST /grn/:id/reject',
    'GET /received',
    'POST /grn/bulk-receive',
    'POST /grn/bulk-price',
    'POST /job-parts/bulk-price',
    'POST /items/:id/txn',
    'POST /stock-master/quick-create',
    // Phase 3: Transfers (MTN) & MRN Line actions
    'PATCH /mtn/:id',
    'POST /mtn/:id/lines',
    'PATCH /mtn/line/:id',
    'DELETE /mtn/line/:id',
    'POST /mtn/:id/sign',
    'POST /rebalance/create-mtn',
    'POST /rebalance/apply-rop',
    'POST /mrn/line/:id/map-stock',
    'PATCH /mrn/line/:id/route',
    'POST /mrn/line/:id/cancel',
    'POST /mrn-lines/:id/cancel',
    'POST /mrn/:id/site-authority-review',
  ];

  for (const r of requiredRoutes) {
    assert.ok(registered.has(r), `Expected storesPostgres to register ${r}`);
  }
});
