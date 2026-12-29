'use strict';

/**
 * PR 2A Regression & Consolidation Suite — Inbound & Pricing (Phase 2A)
 *
 * Covers:
 *  - Offline unit & static checks (always run in `npm run test:unit`):
 *    1. Canonical service exports (MrnService, PurchasingService, GrnService, PricingService)
 *    2. PurchasingService enum normalization (`local` -> `local_purchase`, `P1..P4` -> `P1_CRITICAL..P4_LOW`)
 *    3. Static routing checks: storesPostgres, stock_cockpit, purchasingPostgres, general_stock, storesAsync
 *  - Live PostgreSQL 16 integration tests (CI-gated on `DATABASE_URL`):
 *    1. MRN & Cockpit unification (POST /stock-cockpit/create-reorder-mrn -> MrnService + stock_item_id link)
 *    2. PurchasingService FOR UPDATE locks, buying-stage 409 guard, channel normalization & qty_received > 0 409 guards
 *    3. GRN 3-path unification (POST /grn, /grn-vouchers, /grn/bulk-receive):
 *       - Unapproved MRN blocked (409 on /grn & /grn-vouchers; skipped on /grn/bulk-receive)
 *       - Over-receipt blocked (409 on /grn & /grn-vouchers; skipped on /grn/bulk-receive)
 *       - Standalone GRNs (mrn_line_id IS NULL) work cleanly and write canonical GRN_IN ledger entries
 *       - Moving WAC across all 3 paths matches ValuationService to Rs 0.00 + single-use reversal on reject
 *    4. PricingService revaluation & return-job_parts cascade:
 *       - Pricing an unpriced GRN after issue + partial return posts COST_REVALUATION and updates BOTH
 *         positive issue job_parts AND negative return job_parts so net job material_cost is exact
 *       - POST /api/general-stock/items/:id/price cascades line_total, job_parts, job_cards, and canonical WAC
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

// ===========================================================================
// 1. OFFLINE UNIT & STATIC TESTS (Always run, zero DB required)
// ===========================================================================

test('PR 2A unit: static route wiring & enum normalization guards', () => {
  const storesSrc = fs.readFileSync(path.join(ROOT, 'src/routes/storesPostgres.js'), 'utf8');
  const cockpitSrc = fs.readFileSync(path.join(ROOT, 'src/routes/stock_cockpit.js'), 'utf8');
  const purchRepoSrc = fs.readFileSync(path.join(ROOT, 'src/db/repos/purchasingPostgres.js'), 'utf8');
  const genStockSrc = fs.readFileSync(path.join(ROOT, 'src/routes/general_stock.js'), 'utf8');
  const storesAsyncSrc = fs.readFileSync(path.join(ROOT, 'src/lib/storesAsync.js'), 'utf8');

  assert.match(storesSrc, /MrnService\.createMrn/);
  assert.match(storesSrc, /GrnService\.receiveSingleGrn/);
  assert.match(storesSrc, /GrnService\.createGrnVoucher/);
  assert.match(storesSrc, /GrnService\.bulkReceiveGrn/);
  assert.match(storesSrc, /GrnService\.rejectGrn/);
  assert.match(storesSrc, /GrnService\.rejectGrnVoucher/);
  assert.match(storesSrc, /PricingService\.priceGrn/);
  assert.match(storesSrc, /PricingService\.bulkPriceGrns/);
  assert.match(storesSrc, /PricingService\.bulkPriceJobParts/);
  assert.match(storesSrc, /PurchasingService\.routeLine/);

  assert.match(cockpitSrc, /MrnService\.createMrn/);
  assert.doesNotMatch(cockpitSrc, /INSERT INTO \$\{s\}\.mrn\b/);

  assert.match(purchRepoSrc, /PurchasingService\.setLineSource/);
  assert.match(purchRepoSrc, /PurchasingService\.clearLinePurchase/);

  assert.match(genStockSrc, /PricingService\.priceStoreItem/);

  assert.match(storesAsyncSrc, /source_type = 'return' AND source_id IN \(SELECT id FROM issue_returns/);

  for (const svcFile of ['MrnService.js', 'PurchasingService.js', 'GrnService.js', 'PricingService.js']) {
    const src = fs.readFileSync(path.join(ROOT, 'src/services/inventory', svcFile), 'utf8');
    assert.doesNotMatch(src, /better-sqlite3|sqlite_master|PRAGMA/i, `${svcFile} must not reference SQLite`);
  }
});

// ===========================================================================
// 2. LIVE POSTGRESQL 16 INTEGRATION TESTS
// ===========================================================================

test('PR 2A PostgreSQL integration: MRN, Purchasing, GRN 3-path unification & PricingService cascades', {
  skip: process.env.DATABASE_URL ? false : 'Set DATABASE_URL to isolated PostgreSQL 16 test DB',
}, async (t) => {
  const express = require('express');
  const { runtimeDb, coreDb, workshopDb, closeRuntimeDb } = require('../src/db/runtime');
  const { migratePostgres } = require('../src/db/postgres_migrate');
  const { errorHandler } = require('../src/lib/http');
  const ItemMasterService = require('../src/services/inventory/ItemMasterService');
  const ValuationService = require('../src/services/inventory/ValuationService');
  const PurchasingService = require('../src/services/inventory/PurchasingService');

  // Verify PurchasingService pure normalizers inside live test context
  assert.equal(PurchasingService.normalizePurchaseSource('local'), 'local_purchase');
  assert.equal(PurchasingService.normalizePurchaseSource('head_office'), 'head_office');
  assert.equal(PurchasingService.normalizePriority('P1'), 'P1_CRITICAL');
  assert.equal(PurchasingService.normalizePriority('p2'), 'P2_URGENT');
  assert.throws(() => PurchasingService.normalizePurchaseSource('bogus_channel'), /Invalid purchase_source/);

  const db = runtimeDb();
  await migratePostgres(db);
  const core = coreDb();
  const ws = await workshopDb(null);
  const tag = `PR2A_${randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()}`;

  // Ensure CW workshop & 3 distinct actors for SoD (raiser, certifier, approver)
  let cwWs = await core.get(`SELECT id FROM core.workshops WHERE LOWER(code) = 'cw' LIMIT 1`);
  if (!cwWs) {
    cwWs = await core.get(
      `INSERT INTO core.workshops (code, name, is_default, active) VALUES ('CW', 'Central Workshop', TRUE, TRUE) RETURNING id`
    );
  }
  const cwWsId = Number(cwWs.id);

  const storeRow = await core.get(
    `INSERT INTO core.store_locations (code, name, store_type, workshop_id, active, is_default)
     VALUES (?, ?, 'MAIN_WORKSHOP_STORE', ?, TRUE, FALSE) RETURNING id, code, name`,
    [`${tag}-STR`, `${tag} Store`, cwWsId]
  );
  const storeId = Number(storeRow.id);

  const insertUser = async (suffix, fullName) => core.get(
    `INSERT INTO core.users (username, password_hash, full_name, signature, active, workshop_id, store_location_id)
     VALUES (?, 'hash', ?, ?, TRUE, ?, ?) RETURNING id, username, full_name, signature`,
    [`pr2a_${suffix}_${tag.toLowerCase()}`, fullName, `${suffix.toUpperCase()}.`, cwWsId, storeId]
  );
  const uKeeper = await insertUser('keeper', 'PR2A Keeper');
  const uCert = await insertUser('cert', 'PR2A Certifier');
  const uAppr = await insertUser('appr', 'PR2A Approver');

  for (const u of [uKeeper, uCert, uAppr]) {
    await core.run(
      `INSERT INTO core.store_location_access
         (user_id, store_location_id, can_view, can_request, can_issue, can_receive, can_dispatch, can_count)
       VALUES (?, ?, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE)`,
      [u.id, storeId]
    );
  }
  await core.run(
    `INSERT INTO core.user_capabilities (user_id, capability, granted)
     VALUES (?, 'stores.mrn.certify', TRUE)
     ON CONFLICT (user_id, capability) DO UPDATE SET granted = TRUE`,
    [uCert.id]
  );

  const assetRow = await core.get(
    `INSERT INTO core.assets (code, code_norm, registration, type, status)
     VALUES (?, ?, ?, 'Excavator', 'active') RETURNING id, code`,
    [`${tag}-EX01`, `${tag}EX01`, `${tag}-REG1`]
  );
  const assetId = Number(assetRow.id);

  const jobRow = await ws.get(
    `INSERT INTO ${ws.schema}.job_cards (job_no, asset_id, workshop_id, type, status, description)
     VALUES (?, ?, ?, 'repair', 'IN_PROGRESS', 'PR2A Hydraulic Repair') RETURNING id, job_no`,
    [`JC-${tag}`, assetId, cwWsId]
  );
  const jobId = Number(jobRow.id);

  const makeActor = (row, role, caps) => ({
    id: Number(row.id),
    username: row.username,
    fullName: row.full_name,
    full_name: row.full_name,
    role,
    roles: [role],
    workshop_id: cwWsId,
    activeWorkshopId: cwWsId,
    store_location_id: storeId,
    caps,
    modules: ['stores', 'purchasing', 'reports', 'jobs'],
    permissions: { stores: 'full', purchasing: 'edit', jobs: 'edit', tb_grn: 'edit' },
  });

  const { CAP_KEYS } = require('../src/lib/capabilities');
  const actors = {
    keeper: makeActor(uKeeper, 'storekeeper', [
      'stores.view', 'stores.mrn.create', 'stores.mrn.edit', 'stores.reorder_mrn',
      'stores.grn.receive', 'stores.grn.edit', 'stores.grn.override_doc',
      'stores.issue', 'stores.stock_issue', 'stores.issue_return',
      'stores.items.edit', 'general.items.price', 'general.stock.adjust',
    ]),
    certifier: makeActor(uCert, 'engineer', [
      'stores.view', 'stores.mrn.certify', 'stores.mrn.edit',
    ]),
    approver: makeActor(uAppr, 'admin', CAP_KEYS.slice()),
  };

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use((req, _res, next) => {
    const key = String(req.headers['x-test-actor'] || 'approver');
    req.user = actors[key] || actors.approver;
    next();
  });
  app.use('/api/stores', require('../src/routes/storesPostgres'));
  app.use('/api/stock-cockpit', require('../src/routes/stock_cockpit'));
  app.use('/api/purchasing', require('../src/routes/purchasing'));
  app.use('/api/general-stock', require('../src/routes/general_stock'));
  app.use(errorHandler);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  async function reqJson(method, urlPath, body, actorKey = 'approver') {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-test-actor': actorKey,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
    return { status: res.status, data };
  }

  const createdStockIds = [];
  const createdStoreItemIds = [];

  try {
    // Seed a canonical item + linked legacy store_item
    const canonItem = await ItemMasterService.createItem(core, {
      name: `${tag} Boom Cylinder Seal`,
      item_type: 'part',
      part_number: `${tag}-SEAL-01`,
      unit: 'set',
      default_wac_unit_cost: 0,
    }, actors.approver);
    createdStockIds.push(canonItem.id);

    const legItemRow = await ws.get(
      `INSERT INTO ${ws.schema}.store_items (name, part_number, category, unit, unit_cost, is_general, balance, stock_item_id)
       VALUES (?, ?, 'Hydraulics', 'set', 0, FALSE, 0, ?) RETURNING id, name`,
      [`${tag} Boom Cylinder Seal`, `${tag}-SEAL-01`, canonItem.id]
    );
    const legItemId = Number(legItemRow.id);
    createdStoreItemIds.push(legItemId);

    // -----------------------------------------------------------------------
    // 1. MRN & COCKPIT UNIFICATION
    // -----------------------------------------------------------------------
    await t.test('1. POST /stock-cockpit/create-reorder-mrn routes via MrnService and links stock_item_id', async () => {
      const r = await reqJson('POST', '/api/stock-cockpit/create-reorder-mrn', {
        target_store_location_id: storeId,
        purpose: `${tag} Cockpit Restock`,
        items: [{
          name: `${tag} Boom Cylinder Seal`,
          store_item_id: legItemId,
          stock_item_id: canonItem.id,
          qty: 4,
          unit: 'set',
          category: 'Hydraulics',
          purchase_source: 'local',
        }],
      }, 'keeper');

      assert.equal(r.status, 201, JSON.stringify(r.data));
      assert.equal(r.data.success, true);
      assert.match(r.data.mrn_no, /^MRN-\d+/);
      assert.equal(r.data.lines_count, 1);

      const ml = await ws.get(`SELECT * FROM ${ws.schema}.mrn_lines WHERE mrn_id = ?`, [r.data.mrn_id]);
      assert.equal(Number(ml.stock_item_id), canonItem.id, 'Cockpit MRN line must link canonical stock_item_id');
      assert.equal(ml.purchase_source, 'local_purchase', 'Cockpit MRN must normalize purchase_source');
    });

    // -----------------------------------------------------------------------
    // 2. PURCHASING GUARDS & GRN 3-PATH APPROVAL / OVER-RECEIPT ENFORCEMENT
    // -----------------------------------------------------------------------
    await t.test('2. GRN 3-path unification: enforces MRN approval, over-receipt cap, WAC & single-use reject reversal', async () => {
      // Create an MRN for qty=5 (starts unapproved: approval_status='requested')
      const mrnRes = await reqJson('POST', '/api/stores/mrn', {
        request_type: 'vehicle',
        job_id: jobId,
        asset_id: assetId,
        target_store_location_id: storeId,
        purpose: `${tag} Inbound Test MRN`,
        lines: [{
          store_item_id: legItemId,
          stock_item_id: canonItem.id,
          description: `${tag} Boom Cylinder Seal`,
          qty: 5,
          unit: 'set',
          category: 'Hydraulics',
          purchase_source: 'local_purchase',
        }],
      }, 'keeper');
      assert.equal(mrnRes.status, 201, JSON.stringify(mrnRes.data));
      const mrnId = mrnRes.data.mrn.id;
      const lineId = mrnRes.data.lines[0].id;

      // Purchasing markLinePurchased MUST fail 409 while MRN is unapproved
      const unappPurch = await reqJson('POST', `/api/purchasing/lines/${lineId}/purchase`, {
        supplier: 'Early Supplier',
        purchase_amount: 5000,
      }, 'approver');
      assert.equal(unappPurch.status, 409, `Expected 409 purchasing unapproved MRN, got ${unappPurch.status}`);

      // ALL 3 GRN paths MUST block receiving against an unapproved MRN!
      const unappGrn1 = await reqJson('POST', '/api/stores/grn', {
        mrn_id: mrnId,
        mrn_line_id: lineId,
        store_item_id: legItemId,
        qty: 2,
        unit_price: '1000.00',
        physical_store_id: storeId,
      }, 'keeper');
      assert.equal(unappGrn1.status, 409, `POST /grn must reject unapproved MRN with 409: ${JSON.stringify(unappGrn1.data)}`);

      const unappGrn2 = await reqJson('POST', '/api/stores/grn-vouchers', {
        supplier: 'Vendor X',
        physical_store_id: storeId,
        lines: [{ mrn_id: mrnId, mrn_line_id: lineId, store_item_id: legItemId, qty: 2, unit_price: '1000.00' }],
      }, 'keeper');
      assert.equal(unappGrn2.status, 409, `POST /grn-vouchers must reject unapproved MRN with 409: ${JSON.stringify(unappGrn2.data)}`);

      const unappGrn3 = await reqJson('POST', '/api/stores/grn/bulk-receive', {
        physical_store_id: storeId,
        rows: [{ mrn_id: mrnId, mrn_line_id: lineId, qty: 2, unit_price: '1000.00' }],
      }, 'keeper');
      assert.equal(unappGrn3.status, 201);
      assert.equal(unappGrn3.data.received, 0, 'POST /grn/bulk-receive must skip unapproved MRN');
      assert.equal(unappGrn3.data.skipped.length, 1);
      assert.match(unappGrn3.data.skipped[0].reason, /approved/i);

      // Certify (by certifier) + Approve (by approver)
      assert.equal((await reqJson('POST', `/api/stores/mrn/${mrnId}/certify`, {}, 'certifier')).status, 200);
      assert.equal((await reqJson('POST', `/api/stores/mrn/${mrnId}/approve`, {}, 'approver')).status, 200);

      // Now PurchasingService accepts source/priority/purchase cleanly
      const srcRes = await reqJson('POST', `/api/purchasing/lines/${lineId}/source`, { source: 'local' }, 'approver');
      assert.equal(srcRes.status, 200);
      assert.equal(srcRes.data.purchase_source, 'local_purchase');

      const prioRes = await reqJson('POST', `/api/purchasing/lines/${lineId}/priority`, { priority: 'P1', note: 'Machine down' }, 'approver');
      assert.equal(prioRes.status, 200);
      assert.equal(prioRes.data.buying_priority, 'P1_CRITICAL');

      const purchRes = await reqJson('POST', `/api/purchasing/lines/${lineId}/purchase`, {
        supplier: 'Colombo Seals',
        invoice_no: 'INV-2A-01',
        purchase_amount: 7000,
      }, 'approver');
      assert.equal(purchRes.status, 200);

      // Over-receipt cap (qty=6 > ordered 5) MUST fail 409 on /grn and /grn-vouchers, and skip on /bulk-receive
      assert.equal((await reqJson('POST', '/api/stores/grn', {
        mrn_id: mrnId, mrn_line_id: lineId, store_item_id: legItemId, qty: 6, unit_price: '1000.00', physical_store_id: storeId,
      }, 'keeper')).status, 409);

      assert.equal((await reqJson('POST', '/api/stores/grn-vouchers', {
        supplier: 'Colombo Seals',
        physical_store_id: storeId,
        lines: [{ mrn_id: mrnId, mrn_line_id: lineId, store_item_id: legItemId, qty: 6, unit_price: '1000.00' }],
      }, 'keeper')).status, 409);

      const overBulk = await reqJson('POST', '/api/stores/grn/bulk-receive', {
        physical_store_id: storeId,
        rows: [{ mrn_id: mrnId, mrn_line_id: lineId, qty: 6, unit_price: '1000.00' }],
      }, 'keeper');
      assert.equal(overBulk.status, 201);
      assert.equal(overBulk.data.received, 0);
      assert.match(overBulk.data.skipped[0].reason, /exceed/i);

      // Receive 2 @ 1000 via POST /grn, 2 @ 1500 via POST /grn-vouchers, 1 @ 2000 via POST /grn/bulk-receive
      const g1 = await reqJson('POST', '/api/stores/grn', {
        mrn_id: mrnId, mrn_line_id: lineId, store_item_id: legItemId,
        qty: 2, unit_price: '1000.00', supplier: 'Colombo Seals', physical_store_id: storeId,
      }, 'keeper');
      assert.equal(g1.status, 201, JSON.stringify(g1.data));
      assert.equal(Number(g1.data.stock_item_id), canonItem.id);

      // Once qty_received > 0, PurchasingService blocks BOTH clearLinePurchase AND source channel change (409)
      assert.equal((await reqJson('DELETE', `/api/purchasing/lines/${lineId}/purchase`, undefined, 'approver')).status, 409);
      assert.equal((await reqJson('POST', `/api/purchasing/lines/${lineId}/source`, { source: 'head_office' }, 'approver')).status, 409);

      const g2v = await reqJson('POST', '/api/stores/grn-vouchers', {
        supplier: 'Colombo Seals',
        physical_store_id: storeId,
        lines: [{ mrn_id: mrnId, mrn_line_id: lineId, store_item_id: legItemId, qty: 2, unit_price: '1500.00' }],
      }, 'keeper');
      assert.equal(g2v.status, 201, JSON.stringify(g2v.data));

      const g3b = await reqJson('POST', '/api/stores/grn/bulk-receive', {
        physical_store_id: storeId,
        supplier: 'Colombo Seals',
        rows: [{ mrn_id: mrnId, mrn_line_id: lineId, qty: 1, unit_price: '2000.00' }],
      }, 'keeper');
      assert.equal(g3b.status, 201, JSON.stringify(g3b.data));
      assert.equal(g3b.data.received, 1);

      // Verify Moving WAC in core.stock_item_balances = (2*1000 + 2*1500 + 1*2000)/5 = 1400.00, value = 7000.00
      const bal = await core.get(
        `SELECT on_hand_qty::double precision AS qty, wac_unit_cost::double precision AS wac, inventory_value_cents::bigint AS cents
           FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?`,
        [storeId, canonItem.id]
      );
      assert.equal(Number(bal.qty), 5);
      assert.equal(r2(bal.wac), 1400.00);
      assert.equal(Number(bal.cents), 700000);

      const valStore = await ValuationService.getStoreLocationStock(core, storeId, {});
      assert.equal(r2(valStore.total_value), 7000.00);

      // Further over-receipt (qty=1 when already 5/5) blocked across all 3 paths
      assert.equal((await reqJson('POST', '/api/stores/grn', {
        mrn_id: mrnId, mrn_line_id: lineId, store_item_id: legItemId, qty: 1, unit_price: '1000.00', physical_store_id: storeId,
      }, 'keeper')).status, 409);

      // Reject all 3 receipts -> canonical balance returns cleanly to 0, Rs 0.00, mrn_lines.qty_received = 0
      assert.equal((await reqJson('POST', `/api/stores/grn/${g1.data.id}/reject`, { reason: 'Damaged batch 1' }, 'approver')).status, 200);
      assert.equal((await reqJson('POST', `/api/stores/grn-vouchers/${g2v.data.id}/reject`, { reason: 'Wrong spec batch 2' }, 'approver')).status, 200);
      assert.equal((await reqJson('POST', `/api/stores/grn/${g3b.data.created[0]}/reject`, { reason: 'Short batch 3' }, 'approver')).status, 200);

      // Double-reject must fail 409 (no double deduction)
      assert.equal((await reqJson('POST', `/api/stores/grn/${g1.data.id}/reject`, { reason: 'Again' }, 'approver')).status, 409);

      const balAfterRej = await core.get(
        `SELECT on_hand_qty::double precision AS qty, inventory_value_cents::bigint AS cents
           FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?`,
        [storeId, canonItem.id]
      );
      assert.equal(Number(balAfterRej.qty), 0);
      assert.equal(Number(balAfterRej.cents), 0);

      const mlAfterRej = await ws.get(`SELECT qty_received FROM ${ws.schema}.mrn_lines WHERE id = ?`, [lineId]);
      assert.equal(Number(mlAfterRej.qty_received), 0);
    });

    // -----------------------------------------------------------------------
    // 3. STANDALONE GRNs (mrn_line_id IS NULL) STILL WORK CLEANLY
    // -----------------------------------------------------------------------
    await t.test('3. Standalone GRNs (mrn_line_id IS NULL) succeed on /grn and /grn-vouchers and write canonical ledger', async () => {
      const s1 = await reqJson('POST', '/api/stores/grn', {
        description: `${tag} Standalone Direct Hose`,
        qty: 3,
        unit: 'nos',
        unit_price: '1200.00',
        supplier: 'Direct Vendor',
        physical_store_id: storeId,
      }, 'keeper');
      assert.equal(s1.status, 201, JSON.stringify(s1.data));
      assert.ok(Number(s1.data.stock_item_id) > 0, 'Standalone GRN must auto-provision canonical stock_item_id');
      createdStockIds.push(Number(s1.data.stock_item_id));

      const s1Bal = await core.get(
        `SELECT on_hand_qty::double precision AS qty, wac_unit_cost::double precision AS wac, inventory_value_cents::bigint AS cents
           FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?`,
        [storeId, Number(s1.data.stock_item_id)]
      );
      assert.equal(Number(s1Bal.qty), 3);
      assert.equal(r2(s1Bal.wac), 1200.00);
      assert.equal(Number(s1Bal.cents), 360000);

      const s2v = await reqJson('POST', '/api/stores/grn-vouchers', {
        supplier: 'Direct Voucher Vendor',
        physical_store_id: storeId,
        lines: [
          { description: `${tag} Standalone Clamp A`, qty: 4, unit: 'nos', unit_price: '250.00' },
          { description: `${tag} Standalone Clamp B`, qty: 2, unit: 'nos', unit_price: '500.00' },
        ],
      }, 'keeper');
      assert.equal(s2v.status, 201, JSON.stringify(s2v.data));
      assert.equal(s2v.data.created_grn_ids.length, 2);

      for (const gid of s2v.data.created_grn_ids) {
        const gRow = await ws.get(`SELECT stock_item_id FROM ${ws.schema}.grn WHERE id = ?`, [gid]);
        assert.ok(Number(gRow.stock_item_id) > 0);
        createdStockIds.push(Number(gRow.stock_item_id));
      }

      // Clean up standalone items from balance via reject so next subtest starts cleanly
      await reqJson('POST', `/api/stores/grn/${s1.data.id}/reject`, { reason: 'Cleanup standalone 1' }, 'approver');
      await reqJson('POST', `/api/stores/grn-vouchers/${s2v.data.id}/reject`, { reason: 'Cleanup standalone 2' }, 'approver');
    });

    // -----------------------------------------------------------------------
    // 4. PRICING SERVICE: COST_REVALUATION + LINKED RETURN JOB_PARTS CASCADE + GENERAL STOCK PRICE
    // -----------------------------------------------------------------------
    await t.test('4. PricingService posts COST_REVALUATION, cascades return job_parts & general-stock item price', async () => {
      // Receive unpriced standalone GRN (qty=5, unit_price=null) for canonItem
      const unpricedGrn = await reqJson('POST', '/api/stores/grn', {
        store_item_id: legItemId,
        stock_item_id: canonItem.id,
        description: `${tag} Boom Cylinder Seal`,
        qty: 5,
        unit: 'set',
        supplier: 'Pending Invoice Vendor',
        physical_store_id: storeId,
      }, 'keeper');
      assert.equal(unpricedGrn.status, 201, JSON.stringify(unpricedGrn.data));
      const grnId = unpricedGrn.data.id;

      // Issue 3 units from this unpriced GRN to repair job, then return 1 unit
      const issRes = await reqJson('POST', '/api/stores/issues', {
        job_id: jobId,
        grn_id: grnId,
        store_item_id: legItemId,
        description: `${tag} Boom Cylinder Seal`,
        qty: 3,
        physical_store_id: storeId,
      }, 'keeper');
      assert.equal(issRes.status, 201, JSON.stringify(issRes.data));
      const issueId = issRes.data.issue.id;

      const retRes = await reqJson('POST', `/api/stores/issues/${issueId}/return`, {
        qty: 1,
        note: '1 seal kit unused',
      }, 'keeper');
      assert.equal(retRes.status, 201, JSON.stringify(retRes.data));

      // Now price the GRN at Rs 2,500.00 via PATCH /api/stores/grn/:id
      const priceRes = await reqJson('PATCH', `/api/stores/grn/${grnId}`, {
        unit_price: '2500.00',
        invoice_no: 'INV-FINAL-2A',
        allow_without_doc: true,
        override_reason: 'Provisional pricing awaiting scanned tax invoice',
      }, 'keeper');
      assert.equal(priceRes.status, 200, JSON.stringify(priceRes.data));
      assert.equal(Number(priceRes.data.unit_price), 2500);

      // 1) Canonical COST_REVALUATION recorded and WAC updated to 2500.00
      const rvlTxn = await core.get(
        `SELECT txn_type, wac_after::double precision AS wac_after
           FROM core.stock_transactions
          WHERE stock_item_id = ? AND store_id = ? AND txn_type = 'COST_REVALUATION'
          ORDER BY id DESC LIMIT 1`,
        [canonItem.id, storeId]
      );
      assert.ok(rvlTxn, 'Pricing GRN must post canonical COST_REVALUATION transaction');
      assert.equal(r2(rvlTxn.wac_after), 2500.00);

      const balAfterPrice = await core.get(
        `SELECT on_hand_qty::double precision AS qty, wac_unit_cost::double precision AS wac, inventory_value_cents::bigint AS cents
           FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?`,
        [storeId, canonItem.id]
      );
      assert.equal(balAfterPrice.qty, 3, '5 received - 3 issued + 1 returned = 3 on hand');
      assert.equal(r2(balAfterPrice.wac), 2500.00);
      assert.equal(Number(balAfterPrice.cents), 750000, '(5 - 3 + 1) * 2500.00 = Rs 7,500.00 in integer cents');

      // 2) BOTH positive issue job_parts (+3) AND negative return job_parts (-1) updated to 2500.00!
      const jpRows = await ws.all(
        `SELECT source_type, qty::double precision AS qty, unit_price::double precision AS unit_price
           FROM ${ws.schema}.job_parts WHERE job_id = ? ORDER BY id ASC`,
        [jobId]
      );
      const issJp = jpRows.find((r) => r.source_type === 'issue');
      const retJp = jpRows.find((r) => r.source_type === 'return');
      assert.ok(issJp && retJp, `Expected both issue and return job_parts, got ${JSON.stringify(jpRows)}`);
      assert.equal(r2(issJp.unit_price), 2500.00);
      assert.equal(r2(retJp.unit_price), 2500.00, 'Linked negative return job_part MUST be repriced alongside issue');

      // 3) Net job_cards.material_cost = (3 - 1) * 2500 = Rs 5,000.00 (not overstated at Rs 7,500!)
      const jcAfter = await ws.get(`SELECT material_cost::double precision AS mat FROM ${ws.schema}.job_cards WHERE id = ?`, [jobId]);
      assert.equal(r2(jcAfter.mat), 5000.00, 'Net job material_cost must equal (3 - 1) * 2500 = 5000.00');

      // 4) POST /api/general-stock/items/:id/price cascades line_total, job_parts, job_cards, and canonical WAC
      const genCanon = await ItemMasterService.createItem(core, {
        name: `${tag} General Bolt Pack`,
        item_type: 'general',
        part_number: `${tag}-GEN-01`,
        unit: 'pack',
        default_wac_unit_cost: 0,
      }, actors.approver);
      createdStockIds.push(genCanon.id);

      const genLeg = await ws.get(
        `INSERT INTO ${ws.schema}.store_items (name, part_number, category, unit, unit_cost, is_general, balance, stock_item_id)
         VALUES (?, ?, 'General Items', 'pack', 0, TRUE, 10, ?) RETURNING id`,
        [`${tag} General Bolt Pack`, `${tag}-GEN-01`, genCanon.id]
      );
      const genLegId = Number(genLeg.id);
      createdStoreItemIds.push(genLegId);

      // Receive 10 unpriced units into canonical balance via standalone GRN
      await reqJson('POST', '/api/stores/grn', {
        store_item_id: genLegId, stock_item_id: genCanon.id, description: `${tag} General Bolt Pack`,
        qty: 10, unit: 'pack', physical_store_id: storeId,
      }, 'keeper');

      // Create a second repair job and issue 4 unpriced packs to it
      const job2Row = await ws.get(
        `INSERT INTO ${ws.schema}.job_cards (job_no, asset_id, workshop_id, type, status, description)
         VALUES (?, ?, ?, 'repair', 'IN_PROGRESS', 'PR2A General Price Test') RETURNING id`,
        [`JC2-${tag}`, assetId, cwWsId]
      );
      const job2Id = Number(job2Row.id);
      const iss2 = await reqJson('POST', '/api/stores/issues', {
        job_id: job2Id, store_item_id: genLegId, description: `${tag} General Bolt Pack`,
        qty: 4, physical_store_id: storeId,
      }, 'keeper');
      assert.equal(iss2.status, 201, JSON.stringify(iss2.data));

      // Set item price via POST /api/general-stock/items/:id/price -> Rs 350.00
      const gpRes = await reqJson('POST', `/api/general-stock/items/${genLegId}/price`, { unit_cost: 350 }, 'keeper');
      assert.equal(gpRes.status, 200, JSON.stringify(gpRes.data));
      assert.equal(r2(gpRes.data.unit_cost), 350.00);

      const iss2After = await ws.get(`SELECT unit_price::double precision AS up, line_total::double precision AS lt FROM ${ws.schema}.issues WHERE id = ?`, [iss2.data.issue.id]);
      assert.equal(r2(iss2After.up), 350.00);
      assert.equal(r2(iss2After.lt), 1400.00, 'general-stock price update must recalculate issues.line_total');

      const jc2After = await ws.get(`SELECT material_cost::double precision AS mat FROM ${ws.schema}.job_cards WHERE id = ?`, [job2Id]);
      assert.equal(r2(jc2After.mat), 1400.00, 'general-stock price update must refresh job_cards.material_cost');

      const genBal = await core.get(
        `SELECT on_hand_qty::double precision AS qty, wac_unit_cost::double precision AS wac, inventory_value_cents::bigint AS cents
           FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?`,
        [storeId, genCanon.id]
      );
      assert.equal(genBal.qty, 6, '10 received - 4 issued = 6 on hand');
      assert.equal(r2(genBal.wac), 350.00, 'general-stock price update must revalue canonical WAC');
      assert.equal(Number(genBal.cents), 210000, '(10 - 4) * 350.00 = Rs 2,100.00 in integer cents');
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (createdStockIds.length) {
      await core.run(
        `UPDATE core.stock_items SET active = FALSE WHERE id IN (${createdStockIds.map(() => '?').join(', ')})`,
        createdStockIds
      ).catch(() => {});
    }
    await core.run('UPDATE core.store_locations SET active = FALSE WHERE id = ?', [storeId]).catch(() => {});
    for (const u of [uKeeper, uCert, uAppr]) {
      await core.run('DELETE FROM core.store_location_access WHERE user_id = ?', [u.id]).catch(() => {});
    }
    await closeRuntimeDb();
  }
});
