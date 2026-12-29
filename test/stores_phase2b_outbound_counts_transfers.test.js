'use strict';

/**
 * PR 2B Regression & Integration Test Suite — Outbound Issues, Returns, Counts, Disposals & Transfers
 *
 * Proves:
 *  0. Static guards: zero raw `UPDATE core.stock_items SET on_hand_qty =` outside StockLedgerService,
 *     and all PR 2B routes/repos delegate to the 5 canonical services.
 *  1. All 5 outbound issue paths (/issues, /stock-issue, /min, /items/:id/txn, /general-stock/items/:id/adjust)
 *     post canonical ISSUE_OUT via StockLedgerService, enforce uniform negative-stock 409 + override
 *     capability/reason/fabrication guards, and POST /min/:id/reject uses single-use reverseTransaction().
 *  2. POST /issues/:id/return serializes concurrent double-return races via FOR UPDATE, posts RETURN_IN
 *     at original issue cost, writes negative job_parts, and recomputes job card material_cost.
 *  3. All 4 count/reconciliation paths (/stock/:section/count, /counts/:id/approve, /store-locations/:id/quick-adjust,
 *     /stock-cockpit/reconcile-negative) enforce noSelf(), post canonical COUNT_ADJUSTMENT, skip postMovement()
 *     when delta === 0, sync reorder_point to core.stock_item_balances, and /disposals/:id/approve posts DISPOSAL_OUT.
 *  4. MTN strict state machine (FOR UPDATE), Rs 0.00 full-transfer valuation invariance, short-delivery &
 *     zero-received skip (logging delivery_discrepancies), and cross-workshop cw -> mtr paired TRANSFER_OUT/TRANSFER_IN.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const express = require('express');

// ===========================================================================
// 0. Offline Static & Unit Guards (always run even without DATABASE_URL)
// ===========================================================================
test('PR 2B unit: zero raw on_hand_qty updates outside StockLedgerService & canonical route wiring', () => {
  const srcRoot = path.join(__dirname, '..', 'src');
  const walk = (dir, out = []) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, out);
      else if (ent.name.endsWith('.js')) out.push(full);
    }
    return out;
  };
  const offenders = [];
  for (const file of walk(srcRoot)) {
    if (path.basename(file) === 'StockLedgerService.js') continue;
    const raw = fs.readFileSync(file, 'utf8');
    const codeOnly = raw.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
    if (/UPDATE\s+core\.stock_items\s+SET[\s\S]{0,120}\bon_hand_qty\s*=/i.test(codeOnly)) {
      offenders.push(path.relative(srcRoot, file));
    }
  }
  assert.deepEqual(offenders, [], `Raw core.stock_items.on_hand_qty UPDATE found outside StockLedgerService: ${offenders.join(', ')}`);

  const storesSrc = fs.readFileSync(path.join(srcRoot, 'routes', 'storesPostgres.js'), 'utf8');
  assert.match(storesSrc, /IssueService\.createDirectIssue/);
  assert.match(storesSrc, /IssueService\.createStockIssue/);
  assert.match(storesSrc, /IssueService\.createMin/);
  assert.match(storesSrc, /IssueService\.rejectMin/);
  assert.match(storesSrc, /IssueService\.recordItemTxn/);
  assert.match(storesSrc, /ReturnService\.returnIssue/);
  assert.match(storesSrc, /StockCountService\.applyReorderPoints/);
  assert.match(storesSrc, /TransferService\.dispatchMtn/);
  assert.match(storesSrc, /TransferService\.receiveMtn/);
  assert.match(storesSrc, /TransferService\.acceptMtn/);

  const extrasSrc = fs.readFileSync(path.join(srcRoot, 'routes', 'storesPostgresExtras.js'), 'utf8');
  assert.match(extrasSrc, /StockCountService\.quickCount/);
  assert.match(extrasSrc, /StockCountService\.approveCountSession/);
  assert.match(extrasSrc, /StockCountService\.setReorderLevel/);
  assert.match(extrasSrc, /DisposalService\.approveDisposal/);

  const genSrc = fs.readFileSync(path.join(srcRoot, 'routes', 'general_stock.js'), 'utf8');
  assert.match(genSrc, /IssueService\.adjustGeneralItem/);

  const locSrc = fs.readFileSync(path.join(srcRoot, 'db', 'repos', 'storeLocationsPostgres.js'), 'utf8');
  assert.match(locSrc, /StockCountService\.quickAdjustStoreLocation/);

  const ocSrc = fs.readFileSync(path.join(srcRoot, 'db', 'repos', 'outsourcingCockpitPostgres.js'), 'utf8');
  assert.match(ocSrc, /StockCountService\.reconcileNegativeItems/);

  const IssueService = require('../src/services/inventory/IssueService');
  assert.throws(
    () => IssueService.parseNegativeOverride({ body: { allow_negative_override: true, override_reason: 'Emergency' }, user: { roles: ['admin'], caps: [] } }, { isFab: true }),
    (err) => err.status === 403
  );
  assert.throws(
    () => IssueService.parseNegativeOverride({ body: { allow_negative_override: true, override_reason: 'Valid reason' }, user: { roles: ['storekeeper'], caps: ['stores.issue'] } }, { isFab: false }),
    (err) => err.status === 403
  );
  assert.throws(
    () => IssueService.parseNegativeOverride({ body: { allow_negative_override: true, override_reason: 'ok' }, user: { roles: ['manager'], caps: ['stores.stock.override_negative'] } }, { isFab: false }),
    (err) => err.status === 400
  );
  const parsed = IssueService.parseNegativeOverride(
    { body: { allow_negative_override: true, override_reason: 'Gatehouse invoice delayed' }, user: { roles: ['manager'], caps: ['stores.stock.override_negative'] } },
    { isFab: false }
  );
  assert.equal(parsed.allowNegativeOverride, true);
  assert.equal(parsed.overrideReason, 'Gatehouse invoice delayed');
});

// ===========================================================================
// 1. Live PostgreSQL 16 Integration Suite
// ===========================================================================
test('PR 2B PostgreSQL integration: 5 issue paths, concurrent returns, counts/disposals & MTN transfers', {
  skip: !process.env.DATABASE_URL ? 'Set DATABASE_URL to run live PostgreSQL 16 PR 2B tests' : false,
}, async (t) => {
  const { runtimeDb, coreDb, workshopDb, closeRuntimeDb } = require('../src/db/runtime');
  const { migratePostgres } = require('../src/db/postgres_migrate');
  const { errorHandler } = require('../src/lib/http');
  const { CAP_KEYS } = require('../src/lib/capabilities');

  const db = runtimeDb();
  await migratePostgres(db);
  const core = coreDb();
  const cw = await workshopDb(null);
  const tag = `PR2B_${randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()}`;

  // Ensure CW and MTR workshops exist
  let cwWs = await core.get(`SELECT id FROM core.workshops WHERE LOWER(code) = 'cw' LIMIT 1`);
  if (!cwWs) {
    cwWs = await core.get(`INSERT INTO core.workshops (code, name, is_default, active) VALUES ('CW', 'Central Workshop', TRUE, TRUE) RETURNING id`);
  }
  let mtrWs = await core.get(`SELECT id FROM core.workshops WHERE LOWER(code) = 'mtr' LIMIT 1`);
  if (!mtrWs) {
    mtrWs = await core.get(`INSERT INTO core.workshops (code, name, is_default, active) VALUES ('MTR', 'Matara Workshop', FALSE, TRUE) RETURNING id`);
  }
  const cwWsId = Number(cwWs.id);
  const mtrWsId = Number(mtrWs.id);

  // Create 3 isolated physical stores: storeA (CW origin), storeB (CW dest), storeMtr (MTR dest)
  const storeA = await core.get(
    `INSERT INTO core.store_locations (code, name, store_type, workshop_id, active, is_default)
     VALUES (?, ?, 'MAIN_WORKSHOP_STORE', ?, TRUE, FALSE) RETURNING id, code, name`,
    [`${tag}-A`, `${tag} Store A`, cwWsId]
  );
  const storeB = await core.get(
    `INSERT INTO core.store_locations (code, name, store_type, workshop_id, active, is_default)
     VALUES (?, ?, 'SITE_STORE', ?, TRUE, FALSE) RETURNING id, code, name`,
    [`${tag}-B`, `${tag} Store B`, cwWsId]
  );
  const storeMtr = await core.get(
    `INSERT INTO core.store_locations (code, name, store_type, workshop_id, active, is_default)
     VALUES (?, ?, 'SITE_WORKSHOP_STORE', ?, TRUE, FALSE) RETURNING id, code, name`,
    [`${tag}-MTR`, `${tag} MTR Store`, mtrWsId]
  );
  const storeAId = Number(storeA.id);
  const storeBId = Number(storeB.id);
  const storeMtrId = Number(storeMtr.id);

  // Create 4 distinct actors: keeper (CW storeA), receiverB (CW storeB), approver (CW manager w/ override), mtrKeeper (MTR store)
  const insertUser = async (suffix, fullName, wsId, stId) => core.get(
    `INSERT INTO core.users (username, password_hash, full_name, signature, active, workshop_id, store_location_id)
     VALUES (?, 'hash', ?, ?, TRUE, ?, ?) RETURNING id, username, full_name, signature`,
    [`pr2b_${suffix}_${tag.toLowerCase()}`, fullName, `${suffix.toUpperCase()}.`, wsId, stId]
  );
  const uKeeper = await insertUser('keeper', 'PR2B Keeper', cwWsId, storeAId);
  const uRecvB = await insertUser('recvb', 'PR2B Receiver B', cwWsId, storeBId);
  const uMgr = await insertUser('mgr', 'PR2B Manager', cwWsId, storeAId);
  const uMtr = await insertUser('mtr', 'PR2B MTR Keeper', mtrWsId, storeMtrId);

  const grantStore = async (uid, sid) => core.run(
    `INSERT INTO core.store_location_access
       (user_id, store_location_id, can_view, can_request, can_issue, can_receive, can_dispatch, can_count)
     VALUES (?, ?, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE)`,
    [uid, sid]
  );
  await grantStore(uKeeper.id, storeAId);
  await grantStore(uRecvB.id, storeBId);
  await grantStore(uMgr.id, storeAId);
  await grantStore(uMgr.id, storeBId);
  await grantStore(uMgr.id, storeMtrId);
  await grantStore(uMtr.id, storeMtrId);

  // Give uMgr DB capabilities so signer() succeeds in live PG
  for (const cap of [
    'stores.min.approve', 'stores.min.reject', 'stores.mtn.approve', 'stores.mtn.reject',
    'stores.count.approve', 'stores.disposal.approve', 'stores.stock.override_negative',
  ]) {
    await core.run(
      `INSERT INTO core.user_capabilities (user_id, capability, granted)
       VALUES (?, ?, TRUE)
       ON CONFLICT (user_id, capability) DO UPDATE SET granted = TRUE`,
      [uMgr.id, cap]
    );
  }
  await core.run(
    `INSERT INTO core.user_capabilities (user_id, capability, granted)
     VALUES (?, 'stores.count.approve', TRUE)
     ON CONFLICT (user_id, capability) DO UPDATE SET granted = TRUE`,
    [uKeeper.id]
  );

  // Ensure asset + repair job + fabrication job in CW
  const asset = await core.get(
    `INSERT INTO core.assets (code, code_norm, registration, type, status)
     VALUES (?, ?, ?, 'Loader', 'active') RETURNING id, code`,
    [`${tag}-LD01`, `${tag}LD01`, `${tag}-RG01`]
  );
  const assetId = Number(asset.id);
  const repairJob = await cw.get(
    `INSERT INTO ${cw.schema}.job_cards (job_no, asset_id, workshop_id, type, status, description)
     VALUES (?, ?, ?, 'repair', 'IN_PROGRESS', 'PR2B Repair Job') RETURNING id, job_no`,
    [`JCR-${tag}`, assetId, cwWsId]
  );
  const fabJob = await cw.get(
    `INSERT INTO ${cw.schema}.job_cards (job_no, asset_id, workshop_id, type, status, description, issue_store_location_id)
     VALUES (?, ?, ?, 'fabrication', 'IN_PROGRESS', 'PR2B Fab Job', ?) RETURNING id, job_no`,
    [`JCF-${tag}`, assetId, cwWsId, storeAId]
  );
  const repairJobId = Number(repairJob.id);
  const fabJobId = Number(fabJob.id);

  const makeActor = (row, role, wsId, stId, caps) => ({
    id: Number(row.id),
    username: row.username,
    fullName: row.full_name,
    full_name: row.full_name,
    role,
    roles: [role],
    workshop_id: wsId,
    activeWorkshopId: wsId,
    store_location_id: stId,
    activeStoreId: stId,
    activeContext: { activeStoreExplicit: true },
    caps,
    modules: ['stores', 'jobs', 'reports'],
    permissions: { stores: 'full', jobs: 'edit' },
  });

  const actors = {
    keeper: makeActor(uKeeper, 'storekeeper', cwWsId, storeAId, [
      'stores.view', 'stores.items.edit', 'stores.items.txn', 'stores.issue', 'stores.stock_issue',
      'stores.issue_return', 'stores.stock.count', 'stores.count.approve', 'stores.stock.levels',
      'stores.disposal.edit', 'stores.mtn.edit', 'general.items.edit', 'general.stock.adjust',
      'stores.locations.view',
    ]),
    recvb: makeActor(uRecvB, 'storekeeper', cwWsId, storeBId, [
      'stores.view', 'stores.mtn.edit', 'stores.locations.view',
    ]),
    mgr: makeActor(uMgr, 'operational_manager', cwWsId, storeAId, CAP_KEYS.filter((c) => c !== '*')),
    mtr: makeActor(uMtr, 'storekeeper', mtrWsId, storeMtrId, [
      'stores.view', 'stores.items.edit', 'stores.mtn.edit', 'stores.locations.view',
    ]),
  };

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use((req, _res, next) => {
    const key = String(req.headers['x-test-actor'] || 'mgr');
    req.user = actors[key] || actors.mgr;
    next();
  });
  app.use('/api/stores', require('../src/routes/storesPostgres'));
  app.use('/api/general-stock', require('../src/routes/general_stock'));
  app.use('/api/store-locations', require('../src/routes/store_locations'));
  app.use('/api/stock-cockpit', require('../src/routes/stock_cockpit'));
  app.use(errorHandler);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  async function reqJson(method, urlPath, body, actorKey = 'mgr') {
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

  try {
    // -----------------------------------------------------------------------
    // 1. ALL 5 OUTBOUND ISSUE PATHS + NEGATIVE GUARD + MIN REJECTION REVERSAL
    // -----------------------------------------------------------------------
    await t.test('1. All 5 outbound paths write ISSUE_OUT canonically, enforce negative guards & reverse MIN reject', async () => {
      // Create item via POST /stores/items with opening balance = 20 @ Rs 500
      const created = await reqJson('POST', '/api/stores/items', {
        name: `${tag} Hydraulic Filter`,
        part_number: `${tag}-HF01`,
        category: 'General',
        unit: 'nos',
        unit_cost: '500.00',
        balance: 20,
        is_general: true,
        physical_store_id: storeAId,
      }, 'keeper');
      assert.equal(created.status, 201, JSON.stringify(created.data));
      const storeItemId = Number(created.data.id);

      const siRow = await cw.get(`SELECT stock_item_id FROM ${cw.schema}.store_items WHERE id = ?`, [storeItemId]);
      const stockItemId = Number(siRow.stock_item_id);
      assert.ok(stockItemId > 0, 'POST /stores/items must link canonical core.stock_items.id');

      const getBal = async (stId = storeAId) => {
        const r = await core.get(
          `SELECT on_hand_qty::double precision AS qty, wac_unit_cost::double precision AS wac,
                  inventory_value_cents::bigint AS val_cents, reorder_point::double precision AS rop
             FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?`,
          [stId, stockItemId]
        );
        return r || { qty: 0, wac: 0, val_cents: 0, rop: 0 };
      };
      assert.equal((await getBal()).qty, 20);
      assert.equal((await getBal()).wac, 500);

      // Path 1: POST /api/stores/issues (-2 -> 18)
      const p1 = await reqJson('POST', '/api/stores/issues', {
        job_id: repairJobId,
        store_item_id: storeItemId,
        description: `${tag} Hydraulic Filter`,
        qty: 2,
        unit_price: '500.00',
        physical_store_id: storeAId,
      }, 'keeper');
      assert.equal(p1.status, 201, JSON.stringify(p1.data));

      // Path 2: POST /api/stores/stock-issue (-3 -> 15)
      const p2 = await reqJson('POST', '/api/stores/stock-issue', {
        job_id: repairJobId,
        received_by: 'Mech A',
        physical_store_id: storeAId,
        lines: [{ store_item_id: storeItemId, description: `${tag} Hydraulic Filter`, qty: 3, unit_price: '500.00' }],
      }, 'keeper');
      assert.equal(p2.status, 201, JSON.stringify(p2.data));

      // Path 3: POST /api/stores/min (-2 -> 13)
      const p3 = await reqJson('POST', '/api/stores/min', {
        job_id: repairJobId,
        purpose: `${tag} MIN test`,
        physical_store_id: storeAId,
        items: [{ store_item_id: storeItemId, description: `${tag} Hydraulic Filter`, qty: 2, unit_price: '500.00' }],
      }, 'keeper');
      assert.equal(p3.status, 201, JSON.stringify(p3.data));
      const minId = p3.data.id;

      // Path 4: POST /api/stores/items/:id/txn (-1 -> 12)
      const p4 = await reqJson('POST', `/api/stores/items/${storeItemId}/txn`, {
        txn_type: 'issue',
        qty: 1,
        physical_store_id: storeAId,
        ref: 'TXN-OUT-1',
      }, 'keeper');
      assert.equal(p4.status, 201, JSON.stringify(p4.data));

      // Path 5: POST /api/general-stock/items/:id/adjust (-2 -> 10)
      const p5 = await reqJson('POST', `/api/general-stock/items/${storeItemId}/adjust`, {
        txn_type: 'issue',
        qty: 2,
        job_id: repairJobId,
        physical_store_id: storeAId,
        reason: 'Rack issue to job',
      }, 'keeper');
      assert.equal(p5.status, 201, JSON.stringify(p5.data));

      // Verify all 5 paths wrote ISSUE_OUT canonically and balance === 10
      const issTxns = await core.all(
        `SELECT txn_type, qty_delta::double precision AS qty_delta
           FROM core.stock_transactions
          WHERE stock_item_id = ? AND store_id = ? AND txn_type = 'ISSUE_OUT'
          ORDER BY id ASC`,
        [stockItemId, storeAId]
      );
      assert.equal(issTxns.length, 5, 'All 5 outbound paths must post ISSUE_OUT to core.stock_transactions');
      assert.deepEqual(issTxns.map((x) => x.qty_delta), [-2, -3, -2, -1, -2]);
      assert.equal((await getBal()).qty, 10);

      const masterRow = await core.get('SELECT on_hand_qty::double precision AS q FROM core.stock_items WHERE id = ?', [stockItemId]);
      assert.equal(masterRow.q, 10, 'core.stock_items.on_hand_qty rollup must equal 10');

      // Uniform negative-stock 409 across all 5 paths when requesting qty=50 > 10
      assert.equal((await reqJson('POST', '/api/stores/issues', {
        job_id: repairJobId, store_item_id: storeItemId, description: `${tag} Hydraulic Filter`, qty: 50, physical_store_id: storeAId,
      }, 'keeper')).status, 409);
      assert.equal((await reqJson('POST', '/api/stores/stock-issue', {
        job_id: repairJobId, physical_store_id: storeAId, lines: [{ store_item_id: storeItemId, qty: 50 }],
      }, 'keeper')).status, 409);
      assert.equal((await reqJson('POST', '/api/stores/min', {
        job_id: repairJobId, physical_store_id: storeAId, items: [{ store_item_id: storeItemId, qty: 50 }],
      }, 'keeper')).status, 409);
      assert.equal((await reqJson('POST', `/api/stores/items/${storeItemId}/txn`, {
        txn_type: 'issue', qty: 50, physical_store_id: storeAId,
      }, 'keeper')).status, 409);
      assert.equal((await reqJson('POST', `/api/general-stock/items/${storeItemId}/adjust`, {
        txn_type: 'issue', qty: 50, physical_store_id: storeAId,
      }, 'keeper')).status, 409);

      // Fabrication override forbidden (403), missing cap forbidden (403), short reason (400)
      assert.equal((await reqJson('POST', '/api/stores/min', {
        job_id: fabJobId, physical_store_id: storeAId, allow_negative_override: true, override_reason: 'Fab override denied',
        items: [{ store_item_id: storeItemId, qty: 50 }],
      }, 'mgr')).status, 403);
      assert.equal((await reqJson('POST', `/api/general-stock/items/${storeItemId}/adjust`, {
        txn_type: 'issue', qty: 50, physical_store_id: storeAId, allow_negative_override: true, override_reason: 'Keeper lacks cap',
      }, 'keeper')).status, 403);
      assert.equal((await reqJson('POST', `/api/general-stock/items/${storeItemId}/adjust`, {
        txn_type: 'issue', qty: 50, physical_store_id: storeAId, allow_negative_override: true, override_reason: 'tiny',
      }, 'mgr')).status, 400);

      // MIN rejection reverses via StockLedgerService.reverseTransaction() (+2 -> 12) and blocks concurrent/duplicate reject (409)
      const rejPair = await Promise.all([
        reqJson('POST', `/api/stores/min/${minId}/reject`, { reason: 'Wrong job card issued' }, 'mgr'),
        reqJson('POST', `/api/stores/min/${minId}/reject`, { reason: 'Duplicate concurrent reject' }, 'mgr'),
      ]);
      const statuses = rejPair.map((r) => r.status).sort((a, b) => a - b);
      assert.deepEqual(statuses, [200, 409], `Concurrent MIN reject must serialize to [200, 409], got ${JSON.stringify(rejPair)}`);
      assert.equal((await getBal()).qty, 12);

      const revTxns = await core.all(
        `SELECT txn_type, qty_delta::double precision AS qty_delta, reversal_of_txn_id
           FROM core.stock_transactions
          WHERE stock_item_id = ? AND txn_type = 'REVERSAL'`,
        [stockItemId]
      );
      assert.equal(revTxns.length, 1);
      assert.equal(revTxns[0].qty_delta, 2);
      assert.ok(Number(revTxns[0].reversal_of_txn_id) > 0);
    });

    // -----------------------------------------------------------------------
    // 2. CONCURRENT DOUBLE-RETURN RACE (FOR UPDATE) + RETURN COSTING
    // -----------------------------------------------------------------------
    await t.test('2. POST /issues/:id/return blocks concurrent double-return race, posts RETURN_IN & updates job cost', async () => {
      const retJob = await cw.get(
        `INSERT INTO ${cw.schema}.job_cards (job_no, asset_id, workshop_id, type, status, description)
         VALUES (?, ?, ?, 'repair', 'IN_PROGRESS', 'PR2B Return Cost Job') RETURNING id`,
        [`JCRET-${tag}`, assetId, cwWsId]
      );
      const retJobId = Number(retJob.id);

      const it = await reqJson('POST', '/api/stores/items', {
        name: `${tag} Return Valve`,
        part_number: `${tag}-RV01`,
        category: 'General',
        unit: 'nos',
        unit_cost: '500.00',
        balance: 10,
        is_general: true,
        physical_store_id: storeAId,
      }, 'keeper');
      assert.equal(it.status, 201);
      const itemId = Number(it.data.id);
      const stockItemId = Number((await cw.get(`SELECT stock_item_id FROM ${cw.schema}.store_items WHERE id = ?`, [itemId])).stock_item_id);

      // Issue 4 @ Rs 500 -> material_cost = 2000, balance = 6
      const iss = await reqJson('POST', '/api/stores/issues', {
        job_id: retJobId,
        store_item_id: itemId,
        description: `${tag} Return Valve`,
        qty: 4,
        unit_price: '500.00',
        physical_store_id: storeAId,
      }, 'keeper');
      assert.equal(iss.status, 201, JSON.stringify(iss.data));
      const issueId = Number(iss.data.issue.id);

      const jcBefore = await cw.get(`SELECT material_cost::double precision AS mc FROM ${cw.schema}.job_cards WHERE id = ?`, [retJobId]);
      assert.equal(jcBefore.mc, 2000);

      // Fire 2 concurrent returns each for qty=3 (3+3=6 > 4 issued!) -> FOR UPDATE allows 1, rejects 1
      const [r1, r2] = await Promise.all([
        reqJson('POST', `/api/stores/issues/${issueId}/return`, { qty: 3, note: 'Return A' }, 'keeper'),
        reqJson('POST', `/api/stores/issues/${issueId}/return`, { qty: 3, note: 'Return B' }, 'keeper'),
      ]);
      const pairStatuses = [r1.status, r2.status].sort((a, b) => a - b);
      assert.deepEqual(pairStatuses, [201, 400], `Concurrent double-return must produce [201, 400], got [${r1.status}, ${r2.status}]`);

      const balAfter = await core.get(
        `SELECT on_hand_qty::double precision AS qty, wac_unit_cost::double precision AS wac
           FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?`,
        [storeAId, stockItemId]
      );
      assert.equal(balAfter.qty, 9, 'Balance must be 6 + 3 = 9 (single return only)');
      assert.equal(balAfter.wac, 500);

      const retTxns = await core.all(
        `SELECT qty_delta::double precision AS qty_delta, unit_cost::double precision AS unit_cost
           FROM core.stock_transactions WHERE stock_item_id = ? AND txn_type = 'RETURN_IN'`,
        [stockItemId]
      );
      assert.equal(retTxns.length, 1);
      assert.equal(retTxns[0].qty_delta, 3);
      assert.equal(retTxns[0].unit_cost, 500);

      const jcAfter = await cw.get(`SELECT material_cost::double precision AS mc FROM ${cw.schema}.job_cards WHERE id = ?`, [retJobId]);
      assert.equal(jcAfter.mc, 500, 'Job card material_cost must drop from 2000 to 500 (1 net unit)');
    });

    // -----------------------------------------------------------------------
    // 3. COUNTS (4 PATHS + ZERO-DELTA SKIP + ROP SYNC) & DISPOSAL_OUT
    // -----------------------------------------------------------------------
    await t.test('3. Counts (all 4 paths, zero-delta skip, noSelf), reorder_point sync & disposal DISPOSAL_OUT', async () => {
      const it = await reqJson('POST', '/api/stores/items', {
        name: `${tag} Count Gasket`,
        part_number: `${tag}-CG01`,
        category: 'General',
        unit: 'nos',
        unit_cost: '400.00',
        balance: 10,
        is_general: true,
        physical_store_id: storeAId,
      }, 'keeper');
      assert.equal(it.status, 201);
      const itemId = Number(it.data.id);
      const stockItemId = Number((await cw.get(`SELECT stock_item_id FROM ${cw.schema}.store_items WHERE id = ?`, [itemId])).stock_item_id);
      const itemKey = `${tag}COUNTGASKET`.replace(/[^A-Z0-9]/g, '');

      const getBal = async () => core.get(
        `SELECT on_hand_qty::double precision AS qty, reorder_point::double precision AS rop
           FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?`,
        [storeAId, stockItemId]
      );

      // 3a. Quick count by keeper (non-admin) with delta === 0 -> creates 'submitted' session; self-approve blocked (403)
      const qcZero = await reqJson('POST', '/api/stores/stock/general/count', {
        store_id: cwWsId,
        physical_store_id: storeAId,
        item_key: itemKey,
        item_name: `${tag} Count Gasket`,
        store_item_id: itemId,
        stock_item_id: stockItemId,
        counted: 10,
      }, 'keeper');
      assert.equal(qcZero.status, 201, JSON.stringify(qcZero.data));
      assert.equal(qcZero.data.status, 'submitted');
      const zeroSid = qcZero.data.id;

      // Self-approve blocked (403)
      assert.equal((await reqJson('POST', `/api/stores/counts/${zeroSid}/approve`, {}, 'keeper')).status, 403);

      // Independent approve by mgr on zero-delta session -> saves store_counts, skips postMovement() (0 COUNT_ADJUSTMENT txns)
      const [appZ1, appZ2] = await Promise.all([
        reqJson('POST', `/api/stores/counts/${zeroSid}/approve`, { physical_store_id: storeAId }, 'mgr'),
        reqJson('POST', `/api/stores/counts/${zeroSid}/approve`, { physical_store_id: storeAId }, 'mgr'),
      ]);
      assert.deepEqual([appZ1.status, appZ2.status].sort((a, b) => a - b), [200, 409], 'Concurrent count approval must serialize to [200, 409]');
      const zeroAdjTxns = await core.all(
        `SELECT id FROM core.stock_transactions WHERE stock_item_id = ? AND txn_type = 'COUNT_ADJUSTMENT'`,
        [stockItemId]
      );
      assert.equal(zeroAdjTxns.length, 0, 'Zero-delta stock count must skip StockLedgerService.postMovement()');

      // 3b. Quick count with non-zero delta (10 -> 14, +4) submitted by keeper, approved by mgr
      const qcPlus = await reqJson('POST', '/api/stores/stock/general/count', {
        store_id: cwWsId,
        physical_store_id: storeAId,
        item_key: itemKey,
        item_name: `${tag} Count Gasket`,
        store_item_id: itemId,
        stock_item_id: stockItemId,
        counted: 14,
      }, 'keeper');
      assert.equal(qcPlus.status, 201);
      assert.equal((await reqJson('POST', `/api/stores/counts/${qcPlus.data.id}/approve`, { physical_store_id: storeAId }, 'mgr')).status, 200);
      assert.equal((await getBal()).qty, 14);

      // 3c. Store-location quick-adjust: self-approval 403, independent mgr adjusts 14 -> 12 & sets reorder_level = 6
      assert.equal((await reqJson('POST', `/api/store-locations/${storeAId}/quick-adjust`, {
        section: 'general', item_key: itemKey, item_name: `${tag} Count Gasket`, store_item_id: itemId, counted_qty: 12,
      }, 'mgr')).status, 403);
      const qaOk = await reqJson('POST', `/api/store-locations/${storeAId}/quick-adjust`, {
        section: 'general',
        item_key: itemKey,
        item_name: `${tag} Count Gasket`,
        store_item_id: itemId,
        stock_item_id: stockItemId,
        counted_qty: 12,
        counted_by_user_id: uKeeper.id,
        reorder_level: 6,
      }, 'mgr');
      assert.equal(qaOk.status, 200, JSON.stringify(qaOk.data));
      assert.equal((await getBal()).qty, 12);
      assert.equal((await getBal()).rop, 6, 'quick-adjust must sync reorder_point to core.stock_item_balances');

      // 3d. Reorder level endpoints: PUT /stock/general/level & POST /rebalance/apply-rop sync core.stock_item_balances
      assert.equal((await reqJson('PUT', '/api/stores/stock/general/level', {
        store_id: cwWsId, physical_store_id: storeAId, item_key: itemKey, store_item_id: itemId, stock_item_id: stockItemId, level: 9,
      }, 'keeper')).status, 200);
      assert.equal((await getBal()).rop, 9);

      assert.equal((await reqJson('POST', '/api/stores/rebalance/apply-rop', {
        physical_store_id: storeAId,
        items: [{ store_item_id: itemId, stock_item_id: stockItemId, min_stock: 11 }],
      }, 'keeper')).status, 200);
      assert.equal((await getBal()).rop, 11);

      // 3e. Negative stock override (-15 -> -3) followed by POST /stock-cockpit/reconcile-negative back to 5
      assert.equal((await reqJson('POST', `/api/general-stock/items/${itemId}/adjust`, {
        txn_type: 'issue', qty: 15, physical_store_id: storeAId, allow_negative_override: true, override_reason: 'Unrecorded GRN emergency',
      }, 'mgr')).status, 201);
      assert.equal((await getBal()).qty, -3);

      const negRec = await reqJson('POST', '/api/stock-cockpit/reconcile-negative', {
        items: [{
          target_type: 'general_item',
          id: itemId,
          stock_item_id: stockItemId,
          store_id: cwWsId,
          physical_store_id: storeAId,
          counted_qty: 5,
          reason: 'Physical shelf recount found 5 units',
        }],
      }, 'mgr');
      assert.equal(negRec.status, 200, JSON.stringify(negRec.data));
      assert.equal((await getBal()).qty, 5, 'reconcile-negative must recover canonical balance to 5');

      // 3f. Disposal note approval: creator blocked (403), independent mgr posts DISPOSAL_OUT (5 -> 3), duplicate approve 409
      const dsp = await reqJson('POST', '/api/stores/disposals', {
        store_id: cwWsId,
        buyer: 'Scrap Metals Ltd',
        amount: 200,
        lines: [{ kind: 'part', description: `${tag} Count Gasket`, qty: 2, unit: 'nos' }],
      }, 'keeper');
      assert.equal(dsp.status, 201, JSON.stringify(dsp.data));
      const dspId = dsp.data.id;

      assert.equal((await reqJson('POST', `/api/stores/disposals/${dspId}/approve`, { physical_store_id: storeAId }, 'keeper')).status, 403);
      const [d1, d2] = await Promise.all([
        reqJson('POST', `/api/stores/disposals/${dspId}/approve`, { physical_store_id: storeAId }, 'mgr'),
        reqJson('POST', `/api/stores/disposals/${dspId}/approve`, { physical_store_id: storeAId }, 'mgr'),
      ]);
      assert.deepEqual([d1.status, d2.status].sort((a, b) => a - b), [200, 409]);
      assert.equal((await getBal()).qty, 3, 'Disposal approval must deduct 2 via DISPOSAL_OUT (5 -> 3)');

      const dispTxns = await core.all(
        `SELECT qty_delta::double precision AS qty_delta FROM core.stock_transactions WHERE stock_item_id = ? AND txn_type = 'DISPOSAL_OUT'`,
        [stockItemId]
      );
      assert.equal(dispTxns.length, 1);
      assert.equal(dispTxns[0].qty_delta, -2);
    });

    // -----------------------------------------------------------------------
    // 4. MTN STATE MACHINE, Rs 0.00 INVARIANCE, SHORT DELIVERY & CW -> MTR
    // -----------------------------------------------------------------------
    await t.test('4. MTN state machine, Rs 0.00 transfer invariance, short-delivery/zero-recv & cross-workshop cw->mtr', async () => {
      // Seed 2 items at storeA @ Rs 750.00
      const it1 = await reqJson('POST', '/api/stores/items', {
        name: `${tag} Transfer Bearing`,
        part_number: `${tag}-TB01`,
        category: 'General',
        unit: 'nos',
        unit_cost: '750.00',
        balance: 30,
        is_general: true,
        physical_store_id: storeAId,
      }, 'keeper');
      assert.equal(it1.status, 201);
      const item1Id = Number(it1.data.id);
      const stock1Id = Number((await cw.get(`SELECT stock_item_id FROM ${cw.schema}.store_items WHERE id = ?`, [item1Id])).stock_item_id);

      const it2 = await reqJson('POST', '/api/stores/items', {
        name: `${tag} Transfer Pin`,
        part_number: `${tag}-TP02`,
        category: 'General',
        unit: 'nos',
        unit_cost: '750.00',
        balance: 10,
        is_general: true,
        physical_store_id: storeAId,
      }, 'keeper');
      assert.equal(it2.status, 201);
      const item2Id = Number(it2.data.id);
      const stock2Id = Number((await cw.get(`SELECT stock_item_id FROM ${cw.schema}.store_items WHERE id = ?`, [item2Id])).stock_item_id);

      const sumValuationCents = async (sid) => {
        const r = await core.get(
          `SELECT COALESCE(SUM(inventory_value_cents), 0)::bigint AS total_cents
             FROM core.stock_item_balances WHERE stock_item_id = ?`,
          [sid]
        );
        return Number(r?.total_cents || 0);
      };
      const balAt = async (stId, sid) => {
        const r = await core.get(
          `SELECT on_hand_qty::double precision AS qty, wac_unit_cost::double precision AS wac,
                  inventory_value_cents::bigint AS val_cents
             FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?`,
          [stId, sid]
        );
        return r || { qty: 0, wac: 0, val_cents: 0 };
      };

      const valBefore = await sumValuationCents(stock1Id); // 30 * 750 * 100 = 2,250,000 cents

      // 4a. Strict state machine on draft & rejected MTNs
      const mtnDraft = await reqJson('POST', '/api/stores/mtn', {
        from_store_location_id: storeAId,
        to_store_location_id: storeBId,
        lines: [{ store_item_id: item1Id, description: `${tag} Transfer Bearing`, qty: 10 }],
      }, 'keeper');
      assert.equal(mtnDraft.status, 201, JSON.stringify(mtnDraft.data));
      const mtn1Id = mtnDraft.data.id;

      // Draft MTN blocks dispatch, receive, accept (409) & self-approve (403)
      assert.equal((await reqJson('POST', `/api/stores/mtn/${mtn1Id}/dispatch`, {}, 'keeper')).status, 409);
      assert.equal((await reqJson('POST', `/api/stores/mtn/${mtn1Id}/receive`, {}, 'recvb')).status, 409);
      assert.equal((await reqJson('POST', `/api/stores/mtn/${mtn1Id}/accept`, {}, 'recvb')).status, 409);
      assert.equal((await reqJson('POST', `/api/stores/mtn/${mtn1Id}/approve`, {}, 'keeper')).status, 403);

      // Rejected MTN blocks approve, dispatch, receive, accept (409)
      const mtnRej = await reqJson('POST', '/api/stores/mtn', {
        from_store_location_id: storeAId,
        to_store_location_id: storeBId,
        lines: [{ store_item_id: item1Id, description: `${tag} Transfer Bearing`, qty: 2 }],
      }, 'keeper');
      assert.equal(mtnRej.status, 201);
      assert.equal((await reqJson('POST', `/api/stores/mtn/${mtnRej.data.id}/reject`, { reason: 'No longer needed' }, 'mgr')).status, 200);
      assert.equal((await reqJson('POST', `/api/stores/mtn/${mtnRej.data.id}/approve`, {}, 'mgr')).status, 409);
      assert.equal((await reqJson('POST', `/api/stores/mtn/${mtnRej.data.id}/dispatch`, {}, 'keeper')).status, 409);
      assert.equal((await reqJson('POST', `/api/stores/mtn/${mtnRej.data.id}/receive`, {}, 'recvb')).status, 409);
      assert.equal((await reqJson('POST', `/api/stores/mtn/${mtnRej.data.id}/accept`, {}, 'recvb')).status, 409);

      // 4b. Full-receipt transfer: approve -> block receive/accept before dispatch -> dispatch -> block reject -> receive -> accept
      assert.equal((await reqJson('POST', `/api/stores/mtn/${mtn1Id}/approve`, {}, 'mgr')).status, 200);
      assert.equal((await reqJson('POST', `/api/stores/mtn/${mtn1Id}/receive`, {}, 'recvb')).status, 409);
      assert.equal((await reqJson('POST', `/api/stores/mtn/${mtn1Id}/accept`, {}, 'recvb')).status, 409);

      assert.equal((await reqJson('POST', `/api/stores/mtn/${mtn1Id}/dispatch`, { driver_name: 'Driver 1' }, 'keeper')).status, 200);
      assert.equal((await reqJson('POST', `/api/stores/mtn/${mtn1Id}/reject`, { reason: 'Too late' }, 'mgr')).status, 409);
      assert.equal((await balAt(storeAId, stock1Id)).qty, 20);

      assert.equal((await reqJson('POST', `/api/stores/mtn/${mtn1Id}/receive`, { received_by: 'Driver 1' }, 'recvb')).status, 200);
      assert.equal((await balAt(storeBId, stock1Id)).qty, 10);
      assert.equal((await balAt(storeBId, stock1Id)).wac, 750);
      assert.equal(await sumValuationCents(stock1Id), valBefore, 'Full-receipt transfer must have Rs 0.00 net valuation distortion');

      // Subsequent /accept must NOT double-credit storeB
      assert.equal((await reqJson('POST', `/api/stores/mtn/${mtn1Id}/accept`, { accepted_by: 'Keeper B' }, 'recvb')).status, 200);
      assert.equal((await balAt(storeBId, stock1Id)).qty, 10, 'Accept after receive must not double-credit');
      assert.equal((await reqJson('POST', `/api/stores/mtn/${mtn1Id}/accept`, {}, 'recvb')).status, 409, 'Duplicate accept must return 409');

      // 4c. Short-delivery + zero-received line (line 1: 10 dispatched, 7 received; line 2: 4 dispatched, 0 received)
      const mtnShort = await reqJson('POST', '/api/stores/mtn', {
        from_store_location_id: storeAId,
        to_store_location_id: storeBId,
        lines: [
          { store_item_id: item1Id, description: `${tag} Transfer Bearing`, qty: 10 },
          { store_item_id: item2Id, description: `${tag} Transfer Pin`, qty: 4 },
        ],
      }, 'keeper');
      assert.equal(mtnShort.status, 201);
      const mtnShortId = mtnShort.data.id;
      const sl1 = mtnShort.data.lines[0].id;
      const sl2 = mtnShort.data.lines[1].id;

      assert.equal((await reqJson('POST', `/api/stores/mtn/${mtnShortId}/approve`, {}, 'mgr')).status, 200);
      assert.equal((await reqJson('POST', `/api/stores/mtn/${mtnShortId}/dispatch`, {}, 'keeper')).status, 200);
      assert.equal((await balAt(storeAId, stock1Id)).qty, 10);
      assert.equal((await balAt(storeAId, stock2Id)).qty, 6);

      // Over-receipt (> dispatched) blocked with 400
      assert.equal((await reqJson('POST', `/api/stores/mtn/${mtnShortId}/receive`, {
        lines: [{ mtn_line_id: sl1, received_qty: 12 }],
      }, 'recvb')).status, 400);

      // Receive line 1 = 7 (short 3) and line 2 = 0 (short 4 -> must skip postMovement!)
      const recShort = await reqJson('POST', `/api/stores/mtn/${mtnShortId}/receive`, {
        lines: [
          { mtn_line_id: sl1, received_qty: 7, discrepancy_reason: '3 bearings damaged in transit' },
          { mtn_line_id: sl2, received_qty: 0, discrepancy_reason: 'Entire pin box missing from truck' },
        ],
      }, 'recvb');
      assert.equal(recShort.status, 200, JSON.stringify(recShort.data));
      assert.equal(recShort.data.discrepancies.length, 2);

      // Line 1 credited ONLY 7 (10 + 7 = 17 @ Rs 750)
      assert.equal((await balAt(storeBId, stock1Id)).qty, 17);
      // Line 2 (received_qty === 0) skipped postMovement completely (0 TRANSFER_IN txns, storeB qty === 0)
      assert.equal((await balAt(storeBId, stock2Id)).qty, 0);
      const zeroInTxns = await core.all(
        `SELECT id FROM core.stock_transactions WHERE stock_item_id = ? AND store_id = ? AND txn_type = 'TRANSFER_IN'`,
        [stock2Id, storeBId]
      );
      assert.equal(zeroInTxns.length, 0, 'Zero-received short-delivery MTN line must skip StockLedgerService.postMovement()');

      const discRows = await cw.all(`SELECT * FROM ${cw.schema}.delivery_discrepancies WHERE mtn_id = ? ORDER BY id ASC`, [mtnShortId]);
      assert.equal(discRows.length, 2);
      assert.equal(Number(discRows[0].qty_short), 3);
      assert.equal(Number(discRows[1].qty_short), 4);

      const accShort = await reqJson('POST', `/api/stores/mtn/${mtnShortId}/accept`, {}, 'recvb');
      assert.equal(accShort.status, 200);
      assert.equal((await balAt(storeBId, stock1Id)).qty, 17, 'Accept after short receive must not double-credit');

      // 4d. Cross-workshop CW -> MTR transfer (Guardrail 3: paired TRANSFER_OUT stock_item_id & wac_before)
      const valBeforeMtr = await sumValuationCents(stock1Id);
      const mtnCross = await reqJson('POST', '/api/stores/mtn', {
        from_store_location_id: storeAId,
        to_store_location_id: storeMtrId,
        lines: [{ store_item_id: item1Id, description: `${tag} Transfer Bearing`, qty: 5 }],
      }, 'keeper');
      assert.equal(mtnCross.status, 201, JSON.stringify(mtnCross.data));
      const mtnCrossId = mtnCross.data.id;
      const crossNo = mtnCross.data.mtn_no;

      assert.equal((await reqJson('POST', `/api/stores/mtn/${mtnCrossId}/approve`, {}, 'mgr')).status, 200);
      assert.equal((await reqJson('POST', `/api/stores/mtn/${mtnCrossId}/dispatch`, { driver_name: 'Matara Van' }, 'keeper')).status, 200);
      assert.equal((await balAt(storeAId, stock1Id)).qty, 5);

      // Look up mirrored MTN in mtr schema (`MTN-xxxx/CW`) and receive/accept as MTR storekeeper
      const mtrList = await reqJson('GET', '/api/stores/mtn', undefined, 'mtr');
      assert.equal(mtrList.status, 200);
      const incoming = mtrList.data.find((r) => r.mtn_no === `${crossNo}/CW`);
      assert.ok(incoming, `Expected mirrored MTN ${crossNo}/CW in mtr workshop`);

      const mtrAcc = await reqJson('POST', `/api/stores/mtn/${incoming.id}/accept`, { accepted_by: 'MTR Keeper' }, 'mtr');
      assert.equal(mtrAcc.status, 200, JSON.stringify(mtrAcc.data));

      const mtrBal = await balAt(storeMtrId, stock1Id);
      assert.equal(mtrBal.qty, 5, 'MTR destination store_id must be credited 5 on the exact paired global stock_item_id');
      assert.equal(mtrBal.wac, 750, 'MTR destination store_id must inherit exact dispatched wac_before (750)');
      assert.equal(await sumValuationCents(stock1Id), valBeforeMtr, 'Cross-workshop CW -> MTR full transfer must have Rs 0.00 net valuation change');
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await closeRuntimeDb();
  }
});
