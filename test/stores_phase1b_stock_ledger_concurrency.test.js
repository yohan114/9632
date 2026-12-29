'use strict';

/**
 * PR 1B Regression & Concurrency Stress Suite — StockLedgerService + Stock-Master Route Wiring
 *
 * Covers:
 *  - Offline unit tests for Moving WAC math, negative-balance recovery, integer-cent rounding,
 *    and static SQLite-free guards (always run in `npm run test:unit`)
 *  - Live PostgreSQL 16 integration & concurrency stress tests (run when DATABASE_URL is set):
 *    1. Moving WAC, integer-cent valuation, COST_REVALUATION, negative-balance recovery &
 *       `core.stock_items` rollup parity
 *    2. Negative-stock HTTP 409 gate & `stores.stock.override_negative` + reason enforcement
 *    3. Idempotent replay, atomic `postTransfer` (Rs 0.00 net value delta), single-use
 *       `reverseTransaction` (409 on 2nd reversal), and immutability trigger (`23001`)
 *    4. 20-worker parallel race-condition (issuing 20x1 from stock of 12 -> 12 ok / 8 409) AND
 *       20-worker opposite-direction transfer deadlock stress test (0 deadlocks, exact conservation)
 *    5. HTTP routes `POST /api/stores/stock-master/quick-create` & `POST /api/stores/stock-master/opening-baseline`
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const StockLedgerService = require('../src/services/inventory/StockLedgerService');
const ItemMasterService = require('../src/services/inventory/ItemMasterService');

// ===========================================================================
// 1. OFFLINE UNIT & STATIC TESTS (Always run, zero DB required)
// ===========================================================================

test('PR 1B unit: computeMovingWac math, negative recovery & integer-cent valuation', () => {
  // Opening / GRN from zero
  const m1 = StockLedgerService.computeMovingWac({
    balanceBefore: 0, wacBefore: 0, txnType: 'GRN_IN', qtyDelta: 10, unitCost: 100,
  });
  assert.equal(m1.balanceAfter, 10);
  assert.equal(m1.wacAfter, 100);
  assert.equal(m1.valueDelta, 1000);
  assert.equal(m1.inventoryValueCents, 100000);

  // Second GRN at higher cost blends weighted average: (10*100 + 10*200) / 20 = 150
  const m2 = StockLedgerService.computeMovingWac({
    balanceBefore: 10, wacBefore: 100, txnType: 'GRN_IN', qtyDelta: 10, unitCost: 200,
  });
  assert.equal(m2.balanceAfter, 20);
  assert.equal(m2.wacAfter, 150);
  assert.equal(m2.valueDelta, 2000);
  assert.equal(m2.inventoryValueCents, 300000);

  // Outbound issue values at current WAC and leaves WAC unchanged
  const m3 = StockLedgerService.computeMovingWac({
    balanceBefore: 20, wacBefore: 150, txnType: 'ISSUE_OUT', qtyDelta: -5,
  });
  assert.equal(m3.balanceAfter, 15);
  assert.equal(m3.wacAfter, 150);
  assert.equal(m3.effectiveCost, 150);
  assert.equal(m3.valueDelta, -750);
  assert.equal(m3.inventoryValueCents, 225000);

  // Recovery from negative balance resets WAC cleanly to incoming cost (no negative-denominator poisoning!)
  const mRec = StockLedgerService.computeMovingWac({
    balanceBefore: -2, wacBefore: 150, txnType: 'GRN_IN', qtyDelta: 5, unitCost: 300,
  });
  assert.equal(mRec.balanceAfter, 3);
  assert.equal(mRec.wacAfter, 300, 'Recovering from negative balance must set WAC = incoming unitCost');
  assert.equal(mRec.valueDelta, 1500);
  assert.equal(mRec.inventoryValueCents, 90000);

  // Cost revaluation adjusts WAC and records valueDelta = balance * (newWac - oldWac)
  const mRvl = StockLedgerService.computeMovingWac({
    balanceBefore: 15, wacBefore: 150, txnType: 'COST_REVALUATION', qtyDelta: 0, unitCost: 160,
  });
  assert.equal(mRvl.balanceAfter, 15);
  assert.equal(mRvl.wacAfter, 160);
  assert.equal(mRvl.valueDelta, 150);
  assert.equal(mRvl.inventoryValueCents, 240000);

  // Negative ending balance clamps positive asset valuation cents to 0
  assert.equal(StockLedgerService.computeInventoryValueCents(-4, 250), 0);

  // Static check: StockLedgerService uses deterministic FOR UPDATE locking and zero SQLite syntax
  const src = fs.readFileSync(path.join(ROOT, 'src/services/inventory/StockLedgerService.js'), 'utf8');
  assert.match(src, /FOR\s+UPDATE/i);
  assert.doesNotMatch(src, /better-sqlite3|sqlite_master|PRAGMA/i);
});

// ===========================================================================
// 2. LIVE POSTGRESQL 16 INTEGRATION & 20-WORKER CONCURRENCY STRESS TESTS
// ===========================================================================

test('PR 1B PostgreSQL integration: WAC, guards, transfers, reversals, 20-worker races & stock-master routes', {
  skip: process.env.DATABASE_URL ? false : 'Set DATABASE_URL to isolated PostgreSQL 16 test DB',
}, async (t) => {
  const express = require('express');
  const { runtimeDb, coreDb, closeRuntimeDb } = require('../src/db/runtime');
  const { migratePostgres } = require('../src/db/postgres_migrate');
  const { errorHandler } = require('../src/lib/http');

  const db = runtimeDb();
  await migratePostgres(db);
  const core = coreDb();
  const tag = `PR1B_${randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()}`;

  // Resolve seeded CW workshop & admin user
  let cwWs = await core.get(`SELECT id FROM core.workshops WHERE LOWER(code) = 'cw' LIMIT 1`);
  if (!cwWs) {
    cwWs = await core.get(`INSERT INTO core.workshops (code, name, active) VALUES ('CW', 'Central Workshop', TRUE) RETURNING id`);
  }
  const cwWsId = Number(cwWs.id);

  let adminRow = await core.get(`SELECT id, username, full_name FROM core.users ORDER BY id ASC LIMIT 1`);
  if (!adminRow) {
    adminRow = await core.get(
      `INSERT INTO core.users (username, password_hash, full_name, active, workshop_id)
       VALUES (?, 'hash', 'PR1B Admin', TRUE, ?) RETURNING id, username, full_name`,
      [`pr1b_admin_${tag.toLowerCase()}`, cwWsId]
    );
  }
  const adminActor = {
    id: Number(adminRow.id),
    username: adminRow.username,
    full_name: adminRow.full_name || 'PR1B Admin',
    role: 'admin',
    roles: ['admin'],
    workshop_id: cwWsId,
    activeWorkshopId: cwWsId,
    capabilities: ['*'],
  };
  const standardActor = {
    id: Number(adminRow.id),
    username: 'store_clerk',
    full_name: 'Store Clerk',
    role: 'storekeeper',
    roles: ['storekeeper'],
    workshop_id: cwWsId,
    capabilities: ['stores.issue'],
  };
  const overrideActor = {
    id: Number(adminRow.id),
    username: 'store_mgr',
    full_name: 'Store Manager',
    role: 'manager',
    roles: ['manager'],
    workshop_id: cwWsId,
    capabilities: ['stores.issue', 'stores.stock.override_negative'],
  };

  // Create two dedicated test store locations strictly via IDENTITY sequence (zero PK collisions)
  const storeA = await core.get(
    `INSERT INTO core.store_locations (code, name, store_type, workshop_id, active)
     VALUES (?, ?, 'MAIN_STORE', ?, TRUE) RETURNING id`,
    [`${tag}-ST-A`, `PR1B Store A ${tag}`, cwWsId]
  );
  const storeB = await core.get(
    `INSERT INTO core.store_locations (code, name, store_type, workshop_id, active)
     VALUES (?, ?, 'MAIN_WORKSHOP_STORE', ?, TRUE) RETURNING id`,
    [`${tag}-ST-B`, `PR1B Store B ${tag}`, cwWsId]
  );
  const storeAId = Number(storeA.id);
  const storeBId = Number(storeB.id);

  let server;
  t.after(async () => {
    try {
      if (server) await new Promise((resolve) => server.close(resolve));
    } finally {
      await closeRuntimeDb();
    }
  });

  async function makeTestItem(suffix, extra = {}) {
    return db.withTransaction((tx) => ItemMasterService.createItem(tx, {
      name: `${tag} Item ${suffix}`,
      item_type: extra.item_type || 'part',
      part_number: `${tag}-${suffix}`,
      unit: 'nos',
      default_wac_unit_cost: extra.default_wac_unit_cost || 0,
      store_location_id: storeAId,
    }, adminActor));
  }

  // -------------------------------------------------------------------------
  // 1. MOVING WAC, INTEGER-CENT VALUATION, REVALUATION, NEGATIVE RECOVERY & ROLLUP PARITY
  // -------------------------------------------------------------------------
  await t.test('1. Moving WAC, valuation cents, COST_REVALUATION, negative recovery & stock_items rollup parity', async () => {
    const item = await makeTestItem('WAC1');

    const r1 = await db.withTransaction((tx) => StockLedgerService.postMovement(tx, {
      storeLocationId: storeAId,
      stockItemId: item.id,
      txnType: 'GRN_IN',
      qtyDelta: 10,
      unitCost: 100,
      refType: 'grn',
      refNo: `GRN-${tag}-1`,
      actor: adminActor,
    }));
    assert.equal(r1.replayed, false);
    assert.equal(r1.balance.on_hand_qty, 10);
    assert.equal(r1.balance.wac_unit_cost, 100);
    assert.equal(r1.balance.inventory_value_cents, 100000);

    const r2 = await db.withTransaction((tx) => StockLedgerService.postMovement(tx, {
      storeLocationId: storeAId,
      stockItemId: item.id,
      txnType: 'GRN_IN',
      qtyDelta: 10,
      unitCost: 200,
      refType: 'grn',
      refNo: `GRN-${tag}-2`,
      actor: adminActor,
    }));
    assert.equal(r2.balance.on_hand_qty, 20);
    assert.equal(r2.balance.wac_unit_cost, 150);
    assert.equal(r2.balance.inventory_value_cents, 300000);

    const r3 = await db.withTransaction((tx) => StockLedgerService.postMovement(tx, {
      storeLocationId: storeAId,
      stockItemId: item.id,
      txnType: 'ISSUE_OUT',
      qtyDelta: -5,
      refType: 'issue',
      actor: adminActor,
    }));
    assert.equal(r3.balance.on_hand_qty, 15);
    assert.equal(r3.balance.wac_unit_cost, 150);
    assert.equal(r3.transaction.value_delta, -750);
    assert.equal(r3.balance.inventory_value_cents, 225000);

    const r4 = await db.withTransaction((tx) => StockLedgerService.postMovement(tx, {
      storeLocationId: storeAId,
      stockItemId: item.id,
      txnType: 'COST_REVALUATION',
      qtyDelta: 0,
      unitCost: 160,
      notes: 'Late GRN pricing adjustment',
      actor: adminActor,
    }));
    assert.equal(r4.balance.on_hand_qty, 15);
    assert.equal(r4.balance.wac_unit_cost, 160);
    assert.equal(r4.transaction.value_delta, 150);
    assert.equal(r4.balance.inventory_value_cents, 240000);

    // Force negative balance (-2) via authorized override, then receive +5 @ Rs 300 -> WAC must cleanly reset to 300!
    const rNeg = await db.withTransaction((tx) => StockLedgerService.postMovement(tx, {
      storeLocationId: storeAId,
      stockItemId: item.id,
      txnType: 'ISSUE_OUT',
      qtyDelta: -17,
      allowNegativeOverride: true,
      overrideReason: 'Emergency night breakdown dispatch',
      actor: overrideActor,
    }));
    assert.equal(rNeg.balance.on_hand_qty, -2);
    assert.equal(rNeg.balance.inventory_value_cents, 0);
    assert.equal(rNeg.transaction.allow_negative_override, true);

    const rRec = await db.withTransaction((tx) => StockLedgerService.postMovement(tx, {
      storeLocationId: storeAId,
      stockItemId: item.id,
      txnType: 'GRN_IN',
      qtyDelta: 5,
      unitCost: 300,
      actor: adminActor,
    }));
    assert.equal(rRec.balance.on_hand_qty, 3);
    assert.equal(rRec.balance.wac_unit_cost, 300, 'Recovery from negative balance must set WAC = 300');
    assert.equal(rRec.balance.inventory_value_cents, 90000);

    // core.stock_items rollup must match balance exactly
    const siRow = await core.get(
      `SELECT on_hand_qty::double precision AS q, default_wac_unit_cost::double precision AS wac FROM core.stock_items WHERE id = ?`,
      [item.id]
    );
    assert.equal(Number(siRow.q), 3);
    assert.equal(Number(siRow.wac), 300);
  });

  // -------------------------------------------------------------------------
  // 2. STRICT NEGATIVE-STOCK GATE (409 / 403 / 400 / OVERRIDE)
  // -------------------------------------------------------------------------
  await t.test('2. Negative-stock gate enforces 409, capability 403, and reason length 400', async () => {
    const item = await makeTestItem('NEG1');
    await db.withTransaction((tx) => StockLedgerService.postMovement(tx, {
      storeLocationId: storeAId,
      stockItemId: item.id,
      txnType: 'OPENING_BALANCE',
      qtyDelta: 2,
      unitCost: 500,
      actor: adminActor,
    }));

    // No override flag -> 409
    await assert.rejects(
      () => db.withTransaction((tx) => StockLedgerService.postMovement(tx, {
        storeLocationId: storeAId, stockItemId: item.id, txnType: 'ISSUE_OUT', qtyDelta: -5, actor: standardActor,
      })),
      (err) => err && err.status === 409 && err.data && err.data.available === 2 && err.data.requested === 5
    );

    // Override flag without capability -> 403
    await assert.rejects(
      () => db.withTransaction((tx) => StockLedgerService.postMovement(tx, {
        storeLocationId: storeAId, stockItemId: item.id, txnType: 'ISSUE_OUT', qtyDelta: -5,
        allowNegativeOverride: true, overrideReason: 'Trying without cap', actor: standardActor,
      })),
      (err) => err && err.status === 403
    );

    // Override flag with capability but reason < 5 chars -> 400
    await assert.rejects(
      () => db.withTransaction((tx) => StockLedgerService.postMovement(tx, {
        storeLocationId: storeAId, stockItemId: item.id, txnType: 'ISSUE_OUT', qtyDelta: -5,
        allowNegativeOverride: true, overrideReason: 'bad', actor: overrideActor,
      })),
      (err) => err && err.status === 400
    );

    // Balance must still be untouched at 2
    const bal = await core.get(
      `SELECT on_hand_qty::double precision AS q FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?`,
      [storeAId, item.id]
    );
    assert.equal(Number(bal.q), 2);
  });

  // -------------------------------------------------------------------------
  // 3. IDEMPOTENCY, ATOMIC TRANSFER (Rs 0.00 NET DELTA), SINGLE-USE REVERSAL & IMMUTABILITY
  // -------------------------------------------------------------------------
  await t.test('3. Idempotent replay, atomic transfer (Rs 0.00 delta), single-use reversal & immutability', async () => {
    const item = await makeTestItem('TXR1');
    const idemKey = `pr1b-grn-${tag}`;

    const first = await db.withTransaction((tx) => StockLedgerService.postMovement(tx, {
      storeLocationId: storeAId,
      stockItemId: item.id,
      txnType: 'GRN_IN',
      qtyDelta: 10,
      unitCost: 450,
      idempotencyKey: idemKey,
      actor: adminActor,
    }));
    const replay = await db.withTransaction((tx) => StockLedgerService.postMovement(tx, {
      storeLocationId: storeAId,
      stockItemId: item.id,
      txnType: 'GRN_IN',
      qtyDelta: 10,
      unitCost: 450,
      idempotencyKey: idemKey,
      actor: adminActor,
    }));
    assert.equal(first.replayed, false);
    assert.equal(replay.replayed, true);
    assert.equal(replay.transaction.id, first.transaction.id);
    assert.equal(replay.balance.on_hand_qty, 10, 'Idempotent replay must not double-add stock');

    // Atomic transfer 4 units from Store A -> Store B at Rs 450 WAC -> Rs 0.00 net value delta
    const xfer = await db.withTransaction((tx) => StockLedgerService.postTransfer(tx, {
      fromStoreId: storeAId,
      toStoreId: storeBId,
      stockItemId: item.id,
      qty: 4,
      refNo: `MTN-${tag}-1`,
      idempotencyKey: `pr1b-xfer-${tag}`,
      actor: adminActor,
    }));
    assert.equal(xfer.replayed, false);
    assert.equal(xfer.transferWac, 450);
    assert.equal(xfer.netValueDelta, 0, 'Inter-store transfer net valuation delta must be Rs 0.00');
    assert.equal(xfer.out.balance.on_hand_qty, 6);
    assert.equal(xfer.in.balance.on_hand_qty, 4);
    assert.equal(xfer.in.balance.wac_unit_cost, 450);

    // Replaying the exact same transfer idempotency key returns replayed=true without moving again
    const xferReplay = await db.withTransaction((tx) => StockLedgerService.postTransfer(tx, {
      fromStoreId: storeAId,
      toStoreId: storeBId,
      stockItemId: item.id,
      qty: 4,
      idempotencyKey: `pr1b-xfer-${tag}`,
      actor: adminActor,
    }));
    assert.equal(xferReplay.replayed, true);

    // Issue 2 units from Store B, then reverse ONCE -> 2nd reversal MUST fail with 409!
    const iss = await db.withTransaction((tx) => StockLedgerService.postMovement(tx, {
      storeLocationId: storeBId,
      stockItemId: item.id,
      txnType: 'ISSUE_OUT',
      qtyDelta: -2,
      actor: adminActor,
    }));
    assert.equal(iss.balance.on_hand_qty, 2);

    const rev1 = await db.withTransaction((tx) => StockLedgerService.reverseTransaction(tx, iss.transaction.id, {
      reason: 'Wrong job card issued',
      actor: adminActor,
    }));
    assert.equal(rev1.transaction.txn_type, 'REVERSAL');
    assert.equal(rev1.transaction.reversal_of_txn_id, iss.transaction.id);
    assert.equal(rev1.balance.on_hand_qty, 4);

    await assert.rejects(
      () => db.withTransaction((tx) => StockLedgerService.reverseTransaction(tx, iss.transaction.id, {
        reason: 'Accidental duplicate reversal',
        actor: adminActor,
      })),
      (err) => err && err.status === 409
    );

    // Immutability triggers on core.stock_transactions reject UPDATE & DELETE
    await assert.rejects(
      () => core.run(`UPDATE core.stock_transactions SET qty_delta = 0 WHERE id = ?`, [iss.transaction.id]),
      (err) => err && err.code === '23001'
    );
    await assert.rejects(
      () => core.run(`DELETE FROM core.stock_transactions WHERE id = ?`, [iss.transaction.id]),
      (err) => err && err.code === '23001'
    );
  });

  // -------------------------------------------------------------------------
  // 4. 20-WORKER PARALLEL CONCURRENCY & OPPOSITE-DIRECTION TRANSFER DEADLOCK STRESS TEST
  // -------------------------------------------------------------------------
  await t.test('4. 20-worker parallel issue race (12 ok / 8 409) & 20-worker opposite-direction transfers (0 deadlocks)', async () => {
    // 4a. Race A: 20 concurrent workers issuing 1 unit each from starting stock of 12
    const raceItem = await makeTestItem('RACE20');
    await db.withTransaction((tx) => StockLedgerService.postMovement(tx, {
      storeLocationId: storeAId,
      stockItemId: raceItem.id,
      txnType: 'OPENING_BALANCE',
      qtyDelta: 12,
      unitCost: 250,
      actor: adminActor,
    }));

    const issueWorkers = Array.from({ length: 20 }, (_, idx) =>
      db.withTransaction((tx) => StockLedgerService.postMovement(tx, {
        storeLocationId: storeAId,
        stockItemId: raceItem.id,
        txnType: 'ISSUE_OUT',
        qtyDelta: -1,
        refNo: `RACE-ISS-${idx + 1}`,
        actor: standardActor,
      }))
        .then((res) => ({ ok: true, res }))
        .catch((err) => ({ ok: false, status: err.status, code: err.code, message: err.message }))
    );
    const issueOutcomes = await Promise.all(issueWorkers);
    const succeeded = issueOutcomes.filter((o) => o.ok);
    const blocked409 = issueOutcomes.filter((o) => !o.ok && o.status === 409);
    const otherErrs = issueOutcomes.filter((o) => !o.ok && o.status !== 409);

    assert.deepEqual(otherErrs, [], `Unexpected errors during 20-worker issue race: ${JSON.stringify(otherErrs)}`);
    assert.equal(succeeded.length, 12, 'Exactly 12 concurrent issues must succeed out of stock=12');
    assert.equal(blocked409.length, 8, 'Exactly 8 concurrent issues must be blocked with HTTP 409');

    const finalBal = await core.get(
      `SELECT on_hand_qty::double precision AS q, inventory_value_cents::bigint AS c
         FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?`,
      [storeAId, raceItem.id]
    );
    const sumTxns = await core.get(
      `SELECT COALESCE(SUM(qty_delta), 0)::double precision AS s FROM core.stock_transactions WHERE store_id = ? AND stock_item_id = ?`,
      [storeAId, raceItem.id]
    );
    const itemRollup = await core.get(`SELECT on_hand_qty::double precision AS q FROM core.stock_items WHERE id = ?`, [raceItem.id]);
    assert.equal(Number(finalBal.q), 0, 'Final balance must be exactly 0 (zero negative leak)');
    assert.equal(Number(finalBal.c), 0);
    assert.equal(Number(sumTxns.s), 0, 'Ledger sum must equal balance');
    assert.equal(Number(itemRollup.q), 0, 'stock_items rollup must equal balance');

    // 4b. Race B: 20 concurrent opposite-direction transfers (10 A->B + 10 B->A simultaneously) -> 0 deadlocks!
    const xferItem = await makeTestItem('XFER20');
    await db.withTransaction((tx) => StockLedgerService.postMovementsBatch(tx, [
      { storeLocationId: storeAId, stockItemId: xferItem.id, txnType: 'OPENING_BALANCE', qtyDelta: 50, unitCost: 320, actor: adminActor },
      { storeLocationId: storeBId, stockItemId: xferItem.id, txnType: 'OPENING_BALANCE', qtyDelta: 50, unitCost: 320, actor: adminActor },
    ]));

    const xferWorkers = Array.from({ length: 20 }, (_, idx) => {
      const aToB = idx % 2 === 0;
      return db.withTransaction((tx) => StockLedgerService.postTransfer(tx, {
        fromStoreId: aToB ? storeAId : storeBId,
        toStoreId: aToB ? storeBId : storeAId,
        stockItemId: xferItem.id,
        qty: aToB ? 2 : 1,
        refNo: `RACE-XFER-${idx + 1}`,
        actor: adminActor,
      }));
    });
    const xferResults = await Promise.all(xferWorkers);
    assert.equal(xferResults.length, 20, 'All 20 concurrent opposite-direction transfers must complete with zero deadlocks');
    for (const xr of xferResults) {
      assert.equal(xr.netValueDelta, 0);
    }

    // 10 * 2 = 20 moved A->B, 10 * 1 = 10 moved B->A => Store A = 40, Store B = 60, Total = 100
    const bA = await core.get(`SELECT on_hand_qty::double precision AS q, inventory_value_cents::bigint AS c FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?`, [storeAId, xferItem.id]);
    const bB = await core.get(`SELECT on_hand_qty::double precision AS q, inventory_value_cents::bigint AS c FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?`, [storeBId, xferItem.id]);
    const xItemRow = await core.get(`SELECT on_hand_qty::double precision AS q FROM core.stock_items WHERE id = ?`, [xferItem.id]);
    assert.equal(Number(bA.q), 40);
    assert.equal(Number(bB.q), 60);
    assert.equal(Number(bA.q) + Number(bB.q), 100, 'Total units across both stores must be strictly conserved');
    assert.equal(Number(bA.c) + Number(bB.c), 3200000, 'Total valuation across both stores must remain Rs 32,000.00 (0.00 drift)');
    assert.equal(Number(xItemRow.q), 100);
  });

  // -------------------------------------------------------------------------
  // 5. HTTP ROUTE INTEGRATION (POST /stock-master/quick-create & /opening-baseline)
  // -------------------------------------------------------------------------
  await t.test('5. POST /stock-master/quick-create & /opening-baseline write canonically via ItemMasterService + StockLedgerService', async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { ...adminActor, store_id: storeAId };
      next();
    });
    app.use('/api/stores', require('../src/routes/storesPostgres'));
    app.use(errorHandler);
    server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const baseUrl = `http://127.0.0.1:${server.address().port}`;

    // quick-create with opening_qty = 6 @ Rs 750
    const qcResp = await fetch(`${baseUrl}/api/stores/stock-master/quick-create`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: `${tag} Quick Bearing`,
        section: 'general',
        part_number: `${tag}-QB-01`,
        unit: 'nos',
        opening_qty: 6,
        unit_price: 750,
        store_id: storeAId,
      }),
    });
    assert.equal(qcResp.status, 201);
    const qcJson = await qcResp.json();
    const stockItemId = Number(qcJson.stock_item_id);
    assert.equal(qcJson.on_hand_qty, 6);

    // Alias registered in core.item_aliases + balance & opening transaction recorded canonically
    const aliasRow = await core.get(
      `SELECT id FROM core.item_aliases WHERE stock_item_id = ? AND alias_type = 'part_number' LIMIT 1`,
      [stockItemId]
    );
    assert.ok(aliasRow, 'quick-create must register part_number alias in core.item_aliases');
    const balAfterQc = await core.get(
      `SELECT on_hand_qty::double precision AS q, wac_unit_cost::double precision AS wac, inventory_value_cents::bigint AS c, last_txn_id
         FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?`,
      [storeAId, stockItemId]
    );
    assert.equal(Number(balAfterQc.q), 6);
    assert.equal(Number(balAfterQc.wac), 750);
    assert.equal(Number(balAfterQc.c), 450000);
    assert.ok(balAfterQc.last_txn_id);

    // opening-baseline recount: 6 -> 10 @ Rs 800, then re-baseline down: 10 -> 8 @ Rs 800
    const ob1 = await fetch(`${baseUrl}/api/stores/stock-master/opening-baseline`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        store_id: storeAId,
        baseline_date: '2026-12-25',
        notes: 'Year-end physical count',
        items: [{ stock_item_id: stockItemId, counted_qty: 10, unit_cost: 800 }],
      }),
    });
    assert.equal(ob1.status, 201);
    const ob1Json = await ob1.json();
    assert.equal(ob1Json.count, 1);

    const ob2 = await fetch(`${baseUrl}/api/stores/stock-master/opening-baseline`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        store_id: storeAId,
        baseline_date: '2026-12-26',
        notes: 'Recount correction',
        items: [{ stock_item_id: stockItemId, counted_qty: 8, unit_cost: 800 }],
      }),
    });
    assert.equal(ob2.status, 201);

    const balFinal = await core.get(
      `SELECT on_hand_qty::double precision AS q, wac_unit_cost::double precision AS wac, inventory_value_cents::bigint AS c
         FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?`,
      [storeAId, stockItemId]
    );
    const txnSum = await core.get(
      `SELECT COALESCE(SUM(qty_delta), 0)::double precision AS s, COUNT(*)::int AS cnt
         FROM core.stock_transactions WHERE store_id = ? AND stock_item_id = ?`,
      [storeAId, stockItemId]
    );
    assert.equal(Number(balFinal.q), 8);
    assert.equal(Number(balFinal.wac), 800);
    assert.equal(Number(balFinal.c), 640000);
    assert.equal(Number(txnSum.s), 8, 'SUM(core.stock_transactions.qty_delta) must reconcile to exact counted_qty=8');
    assert.equal(Number(txnSum.cnt), 3, 'Expected 3 immutable ledger rows (quick-create +6, ob1 +4, ob2 -2)');
  });
});
