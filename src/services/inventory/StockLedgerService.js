'use strict';

/**
 * Canonical Stock Ledger Service (PostgreSQL 16+ — Phase 1B).
 *
 * Single atomic movement engine — the ONLY writer to `core.stock_transactions`,
 * `core.stock_item_balances`, and `core.stock_items.on_hand_qty` rollups.
 *
 * Guarantees:
 *  - Deterministic ascending `(store_id, stock_item_id)` `SELECT ... FOR UPDATE` locking
 *    (deadlock-free across concurrent issues, batches, and opposite-direction transfers).
 *  - Moving Weighted Average Cost (WAC) with integer-cent valuation (`inventory_value_cents`)
 *    and safe recovery from `<= 0` balance (zero negative-denominator poisoning).
 *  - Strict negative-stock gate (HTTP 409 unless `allowNegativeOverride` + admin or
 *    `stores.stock.override_negative` + reason >= 5 chars).
 *  - Idempotent replay via `uq_stock_txns_idempotency`.
 *  - Atomic `postTransfer()` with `Rs 0.00` net valuation delta.
 *  - Single-use `reverseTransaction()` backed by `uq_stock_txns_single_reversal`.
 */

const { randomBytes } = require('node:crypto');
const { hasCap } = require('../../lib/auth');
const { isAdmin } = require('../../lib/access_rules');

const VALID_TXN_TYPES = Object.freeze([
  'OPENING_BALANCE',
  'GRN_IN',
  'ISSUE_OUT',
  'RETURN_IN',
  'ADJUSTMENT',
  'COUNT_ADJUSTMENT',
  'TRANSFER_IN',
  'TRANSFER_OUT',
  'DISPOSAL_OUT',
  'REVERSAL',
  'COST_REVALUATION',
]);

const TXN_PREFIX = Object.freeze({
  OPENING_BALANCE: 'OB',
  GRN_IN: 'GRN',
  ISSUE_OUT: 'ISS',
  RETURN_IN: 'RET',
  ADJUSTMENT: 'ADJ',
  COUNT_ADJUSTMENT: 'CNT',
  TRANSFER_IN: 'TIN',
  TRANSFER_OUT: 'TOT',
  DISPOSAL_OUT: 'DSP',
  REVERSAL: 'REV',
  COST_REVALUATION: 'RVL',
});

function httpError(status, message, data = null) {
  const err = new Error(message);
  err.status = status;
  if (data != null) err.data = data;
  return err;
}

function clean(value) {
  if (value == null) return null;
  const s = String(value).trim();
  return s.length ? s : null;
}

function posInt(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function r2(v) {
  return Math.round((Number(v) || 0) * 100) / 100;
}

function r4(v) {
  return Math.round((Number(v) || 0) * 10000) / 10000;
}

function computeInventoryValueCents(balanceAfter, wacAfter) {
  const bal = Number(balanceAfter) || 0;
  const wac = Number(wacAfter) || 0;
  if (!(bal > 0) || !(wac > 0)) return 0;
  return Math.round(bal * wac * 100);
}

/**
 * Pure Moving Weighted Average Cost (WAC) & valuation delta calculation.
 */
function computeMovingWac({ balanceBefore, wacBefore, txnType, qtyDelta, unitCost }) {
  const balBefore = r4(balanceBefore);
  const prevWac = Math.max(0, r4(wacBefore));
  const delta = r4(qtyDelta);
  const balAfter = r4(balBefore + delta);
  const hasExplicitCost = unitCost !== undefined && unitCost !== null && unitCost !== '' && Number.isFinite(Number(unitCost));
  const explicitCost = hasExplicitCost ? r4(Number(unitCost)) : null;

  if (hasExplicitCost && explicitCost < 0) {
    throw httpError(400, 'unitCost must be non-negative');
  }

  let effectiveCost = prevWac;
  let wacAfter = prevWac;
  let valueDelta = 0;

  if (txnType === 'COST_REVALUATION') {
    if (!hasExplicitCost) {
      throw httpError(400, 'COST_REVALUATION requires an explicit non-negative unitCost');
    }
    effectiveCost = explicitCost;
    wacAfter = explicitCost;
    valueDelta = balBefore > 0 ? r2(balBefore * (wacAfter - prevWac)) : 0;
  } else if (txnType === 'REVERSAL') {
    effectiveCost = hasExplicitCost ? explicitCost : prevWac;
    if (delta > 0) {
      if (balBefore > 0 && balAfter > 0) {
        wacAfter = r4(((balBefore * prevWac) + (delta * effectiveCost)) / balAfter);
      } else if (balAfter > 0) {
        wacAfter = effectiveCost > 0 ? effectiveCost : prevWac;
      } else {
        wacAfter = prevWac;
      }
    } else if (delta < 0) {
      if (balAfter > 0) {
        const remVal = (balBefore * prevWac) + (delta * effectiveCost);
        wacAfter = remVal >= 0 ? r4(remVal / balAfter) : prevWac;
      } else if (Math.abs(balAfter) <= 0.0001) {
        wacAfter = prevWac;
      } else {
        wacAfter = prevWac;
      }
    }
    valueDelta = r2(delta * effectiveCost);
  } else if (delta > 0) {
    // Inbound movement: GRN_IN, OPENING_BALANCE, TRANSFER_IN, RETURN_IN, positive ADJUSTMENT/COUNT_ADJUSTMENT
    effectiveCost = hasExplicitCost ? explicitCost : prevWac;
    if (balBefore > 0 && balAfter > 0) {
      if (effectiveCost > 0 || prevWac > 0) {
        wacAfter = r4(((balBefore * prevWac) + (delta * effectiveCost)) / balAfter);
      } else {
        wacAfter = 0;
      }
    } else {
      // Recovering from zero or negative balance: reset WAC to incoming cost (no negative-denominator poisoning)
      wacAfter = effectiveCost > 0 ? effectiveCost : prevWac;
    }
    valueDelta = r2(delta * effectiveCost);
  } else if (delta < 0) {
    // Outbound movement: ISSUE_OUT, TRANSFER_OUT, DISPOSAL_OUT, negative ADJUSTMENT/COUNT_ADJUSTMENT
    if (txnType === 'OPENING_BALANCE' && hasExplicitCost) {
      effectiveCost = explicitCost;
      wacAfter = explicitCost;
    } else {
      effectiveCost = prevWac;
      wacAfter = prevWac;
    }
    valueDelta = r2(delta * effectiveCost);
  }

  const inventoryValueCents = computeInventoryValueCents(balAfter, wacAfter);
  return {
    balanceBefore: balBefore,
    balanceAfter: balAfter,
    wacBefore: prevWac,
    wacAfter,
    effectiveCost,
    valueDelta,
    inventoryValueCents,
  };
}

function makeTxnNo(txnType, storeId, stockItemId) {
  const prefix = TXN_PREFIX[txnType] || 'TXN';
  const datePart = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const rand = randomBytes(4).toString('hex').toUpperCase();
  return `${prefix}-${datePart}-S${storeId}-I${stockItemId}-${rand}`;
}

function formatBalanceRow(row) {
  if (!row) return null;
  return {
    stock_item_id: Number(row.stock_item_id),
    store_id: Number(row.store_id),
    store_location_id: Number(row.store_id),
    on_hand_qty: Number(row.on_hand_qty || 0),
    reserved_qty: Number(row.reserved_qty || 0),
    wac_unit_cost: Number(row.wac_unit_cost || 0),
    inventory_value_cents: Number(row.inventory_value_cents || 0),
    min_stock: Number(row.min_stock || 0),
    reorder_point: Number(row.reorder_point || 0),
    baseline_date: row.baseline_date || null,
    last_txn_id: row.last_txn_id != null ? Number(row.last_txn_id) : null,
    updated_at: row.updated_at || null,
  };
}

function formatTxnRow(row) {
  if (!row) return null;
  return {
    ...row,
    id: Number(row.id),
    stock_item_id: Number(row.stock_item_id),
    store_id: Number(row.store_id),
    store_location_id: Number(row.store_id),
    workshop_id: row.workshop_id != null ? Number(row.workshop_id) : null,
    qty_delta: Number(row.qty_delta || 0),
    balance_before: Number(row.balance_before || 0),
    balance_after: Number(row.balance_after || 0),
    unit_cost: row.unit_cost != null ? Number(row.unit_cost) : null,
    total_value: row.total_value != null ? Number(row.total_value) : null,
    value_delta: Number(row.value_delta || 0),
    wac_before: Number(row.wac_before || 0),
    wac_after: Number(row.wac_after || 0),
    ref_id: row.ref_id != null ? Number(row.ref_id) : null,
    source_id: row.source_id != null ? Number(row.source_id) : null,
    job_id: row.job_id != null ? Number(row.job_id) : null,
    asset_id: row.asset_id != null ? Number(row.asset_id) : null,
    reversal_of_txn_id: row.reversal_of_txn_id != null ? Number(row.reversal_of_txn_id) : null,
    created_by: row.created_by != null ? Number(row.created_by) : null,
    allow_negative_override: Boolean(row.allow_negative_override),
  };
}

/**
 * Acquire row-level `FOR UPDATE` locks on `core.stock_item_balances` in deterministic
 * ascending `(store_id, stock_item_id)` order to prevent deadlocks across concurrent
 * multi-line documents and opposite-direction transfers.
 */
async function lockBalanceKeys(tx, pairs) {
  const uniq = new Map();
  for (const p of pairs || []) {
    const storeId = posInt(p.storeId ?? p.storeLocationId ?? p.store_id);
    const stockItemId = posInt(p.stockItemId ?? p.stock_item_id);
    if (!storeId || !stockItemId) {
      throw httpError(400, 'Both storeLocationId and stockItemId must be positive integers');
    }
    uniq.set(`${storeId}:${stockItemId}`, { storeId, stockItemId });
  }
  const sorted = [...uniq.values()].sort((a, b) => (a.storeId - b.storeId) || (a.stockItemId - b.stockItemId));
  const locked = new Map();

  for (const { storeId, stockItemId } of sorted) {
    await tx.run(
      `INSERT INTO core.stock_item_balances
         (stock_item_id, store_id, on_hand_qty, reserved_qty, wac_unit_cost, inventory_value_cents, updated_at)
       VALUES (?, ?, 0, 0, 0, 0, CURRENT_TIMESTAMP)
       ON CONFLICT (stock_item_id, store_id) DO NOTHING`,
      [stockItemId, storeId]
    );
    const row = await tx.get(
      `SELECT stock_item_id, store_id,
              on_hand_qty::double precision AS on_hand_qty,
              reserved_qty::double precision AS reserved_qty,
              wac_unit_cost::double precision AS wac_unit_cost,
              inventory_value_cents::bigint AS inventory_value_cents,
              min_stock::double precision AS min_stock,
              reorder_point::double precision AS reorder_point,
              baseline_date, last_txn_id, updated_at
         FROM core.stock_item_balances
        WHERE store_id = ? AND stock_item_id = ?
        FOR UPDATE`,
      [storeId, stockItemId]
    );
    if (!row) {
      throw httpError(404, `Unable to lock balance row for store=${storeId}, stock_item_id=${stockItemId}`);
    }
    locked.set(`${storeId}:${stockItemId}`, formatBalanceRow(row));
  }
  return locked;
}

async function syncStockItemRollup(tx, stockItemId, { baselineDate = null, updateUnitPrice = false } = {}) {
  const agg = await tx.get(
    `SELECT COALESCE(SUM(on_hand_qty), 0)::double precision AS total_qty,
            COALESCE(SUM(CASE WHEN on_hand_qty > 0 THEN inventory_value_cents ELSE 0 END), 0)::bigint AS pos_val_cents,
            COALESCE(SUM(CASE WHEN on_hand_qty > 0 THEN on_hand_qty ELSE 0 END), 0)::double precision AS pos_qty,
            COALESCE(MAX(wac_unit_cost), 0)::double precision AS max_wac
       FROM core.stock_item_balances
      WHERE stock_item_id = ?`,
    [stockItemId]
  );
  const totalQty = r4(agg ? agg.total_qty : 0);
  const posQty = Number(agg ? agg.pos_qty : 0);
  const posValCents = Number(agg ? agg.pos_val_cents : 0);
  const blendedWac = posQty > 0 ? r4((posValCents / 100) / posQty) : r4(agg ? agg.max_wac : 0);

  if (updateUnitPrice && blendedWac > 0) {
    await tx.run(
      `UPDATE core.stock_items
          SET on_hand_qty = ?,
              default_wac_unit_cost = ?,
              unit_price = ?,
              baseline_at = COALESCE(?, baseline_at),
              updated_at = CURRENT_TIMESTAMP
        WHERE id = ?`,
      [totalQty, blendedWac, r2(blendedWac), baselineDate, stockItemId]
    );
  } else {
    await tx.run(
      `UPDATE core.stock_items
          SET on_hand_qty = ?,
              default_wac_unit_cost = CASE WHEN CAST(? AS NUMERIC) > 0 THEN CAST(? AS NUMERIC) ELSE default_wac_unit_cost END,
              baseline_at = COALESCE(?, baseline_at),
              updated_at = CURRENT_TIMESTAMP
        WHERE id = ?`,
      [totalQty, blendedWac, blendedWac, baselineDate, stockItemId]
    );
  }
}

function actorCanOverrideNegative(actor) {
  if (!actor) return false;
  if (isAdmin(actor)) return true;
  if (hasCap(actor, 'stores.stock.override_negative')) return true;
  if (Array.isArray(actor.capabilities) && (actor.capabilities.includes('*') || actor.capabilities.includes('stores.stock.override_negative'))) {
    return true;
  }
  return false;
}

/**
 * Internal movement execution assuming caller already holds lock (or acquires it here).
 */
async function executeMovementLocked(tx, input, lockedBalances, { skipRollupSync = false } = {}) {
  const storeId = posInt(input.storeLocationId ?? input.store_location_id ?? input.store_id);
  const stockItemId = posInt(input.stockItemId ?? input.stock_item_id);
  const txnType = String(input.txnType ?? input.txn_type ?? '').trim().toUpperCase();
  if (!storeId) throw httpError(400, 'Valid storeLocationId is required');
  if (!stockItemId) throw httpError(400, 'Valid stockItemId is required');
  if (!VALID_TXN_TYPES.includes(txnType)) {
    throw httpError(400, `Invalid txnType "${txnType}". Allowed: ${VALID_TXN_TYPES.join(', ')}`);
  }

  const rawDelta = Number(input.qtyDelta ?? input.qty_delta);
  if (!Number.isFinite(rawDelta)) throw httpError(400, 'qtyDelta must be a finite number');
  if (txnType === 'COST_REVALUATION') {
    if (Math.abs(rawDelta) > 0.0001) throw httpError(400, 'COST_REVALUATION must have qtyDelta = 0');
  } else if (Math.abs(rawDelta) <= 0.00001) {
    throw httpError(400, 'qtyDelta must be non-zero');
  }

  const idempotencyKey = clean(input.idempotencyKey ?? input.idempotency_key);
  if (idempotencyKey) {
    const prev = await tx.get(
      `SELECT * FROM core.stock_transactions WHERE idempotency_key = ? LIMIT 1`,
      [idempotencyKey]
    );
    if (prev) {
      const balRow = await tx.get(
        `SELECT stock_item_id, store_id,
                on_hand_qty::double precision AS on_hand_qty,
                reserved_qty::double precision AS reserved_qty,
                wac_unit_cost::double precision AS wac_unit_cost,
                inventory_value_cents::bigint AS inventory_value_cents,
                min_stock::double precision AS min_stock,
                reorder_point::double precision AS reorder_point,
                baseline_date, last_txn_id, updated_at
           FROM core.stock_item_balances
          WHERE store_id = ? AND stock_item_id = ?`,
        [Number(prev.store_id), Number(prev.stock_item_id)]
      );
      return {
        replayed: true,
        transaction: formatTxnRow(prev),
        balance: formatBalanceRow(balRow),
      };
    }
  }

  const key = `${storeId}:${stockItemId}`;
  let currentBal = lockedBalances ? lockedBalances.get(key) : null;
  if (!currentBal) {
    const map = await lockBalanceKeys(tx, [{ storeId, stockItemId }]);
    currentBal = map.get(key);
    if (lockedBalances) lockedBalances.set(key, currentBal);
  }

  // Validate stock item & store location metadata
  const stockRow = await tx.get(
    `SELECT id, part_number, default_wac_unit_cost::double precision AS default_wac_unit_cost,
            unit_price::double precision AS unit_price
       FROM core.stock_items WHERE id = ?`,
    [stockItemId]
  );
  if (!stockRow) throw httpError(404, `Stock item #${stockItemId} not found`);

  const locRow = await tx.get(`SELECT id, name, workshop_id FROM core.store_locations WHERE id = ?`, [storeId]);
  if (!locRow) throw httpError(404, `Store location #${storeId} not found`);

  const balBefore = Number(currentBal.on_hand_qty || 0);
  const projectedAfter = r4(balBefore + rawDelta);
  const allowOverrideReq = Boolean(input.allowNegativeOverride ?? input.allow_negative_override);
  const overrideReason = clean(input.overrideReason ?? input.override_reason);
  const actor = input.actor || null;
  let usedNegativeOverride = false;

  // Strict negative-stock gate
  if (rawDelta < 0 && projectedAfter < -0.0001) {
    if (!allowOverrideReq) {
      throw httpError(
        409,
        `Insufficient stock in ${locRow.name || `store #${storeId}`}: available ${balBefore}, requested ${Math.abs(rawDelta)}`,
        {
          available: balBefore,
          requested: Math.abs(rawDelta),
          storeLocationId: storeId,
          stockItemId,
          can_override: actorCanOverrideNegative(actor),
        }
      );
    }
    if (!actorCanOverrideNegative(actor)) {
      throw httpError(403, 'Negative stock override requires stores.stock.override_negative capability');
    }
    if (!overrideReason || overrideReason.length < 5) {
      throw httpError(400, 'Override reason (at least 5 characters) is required for negative stock override');
    }
    usedNegativeOverride = true;
  }

  // Fallback WAC from item default if balance WAC is still 0 on an existing pre-Phase-1 balance
  const seedWac = Number(currentBal.wac_unit_cost || 0) > 0
    ? Number(currentBal.wac_unit_cost)
    : Number(stockRow.default_wac_unit_cost || stockRow.unit_price || 0);

  const calc = computeMovingWac({
    balanceBefore: balBefore,
    wacBefore: seedWac,
    txnType,
    qtyDelta: rawDelta,
    unitCost: input.unitCost ?? input.unit_cost,
  });

  const workshopId = posInt(input.workshopId ?? input.workshop_id ?? locRow.workshop_id);
  const txnNo = clean(input.txnNo ?? input.txn_no) || makeTxnNo(txnType, storeId, stockItemId);
  const createdBy = posInt(input.createdBy ?? input.created_by ?? (actor && (actor.id || actor.userId)));
  const createdByName = clean(input.createdByName ?? input.created_by_name ?? (actor && (actor.full_name || actor.fullName || actor.username)));
  const baselineDate = clean(input.baselineDate ?? input.baseline_date);

  const insertedTxn = await tx.get(
    `INSERT INTO core.stock_transactions
       (txn_no, stock_item_id, part_number, store_id, workshop_id, txn_type,
        qty_delta, balance_before, balance_after, unit_cost, total_value,
        value_delta, wac_before, wac_after,
        ref_type, ref_id, ref_no, source_table, source_id,
        job_id, asset_id, recipient_name, notes,
        idempotency_key, reversal_of_txn_id,
        allow_negative_override, override_reason,
        created_by, created_by_name)
     VALUES (?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?,
             ?, ?,
             ?, ?,
             ?, ?)
     RETURNING *`,
    [
      txnNo,
      stockItemId,
      stockRow.part_number || null,
      storeId,
      workshopId,
      txnType,
      r4(rawDelta),
      calc.balanceBefore,
      calc.balanceAfter,
      calc.effectiveCost,
      r2(Math.abs(calc.valueDelta)),
      calc.valueDelta,
      calc.wacBefore,
      calc.wacAfter,
      clean(input.refType ?? input.ref_type),
      posInt(input.refId ?? input.ref_id),
      clean(input.refNo ?? input.ref_no),
      clean(input.sourceTable ?? input.source_table),
      posInt(input.sourceId ?? input.source_id),
      posInt(input.jobId ?? input.job_id),
      posInt(input.assetId ?? input.asset_id),
      clean(input.recipientName ?? input.recipient_name),
      clean(input.notes ?? input.note),
      idempotencyKey,
      posInt(input.reversalOfTxnId ?? input.reversal_of_txn_id),
      usedNegativeOverride,
      usedNegativeOverride ? overrideReason : null,
      createdBy,
      createdByName,
    ]
  );

  const txnId = Number(insertedTxn.id);
  const updatedBalRow = await tx.get(
    `UPDATE core.stock_item_balances
        SET on_hand_qty = ?,
            wac_unit_cost = ?,
            inventory_value_cents = ?,
            baseline_date = COALESCE(?::date, baseline_date),
            last_txn_id = ?,
            updated_at = CURRENT_TIMESTAMP
      WHERE store_id = ? AND stock_item_id = ?
      RETURNING stock_item_id, store_id,
                on_hand_qty::double precision AS on_hand_qty,
                reserved_qty::double precision AS reserved_qty,
                wac_unit_cost::double precision AS wac_unit_cost,
                inventory_value_cents::bigint AS inventory_value_cents,
                min_stock::double precision AS min_stock,
                reorder_point::double precision AS reorder_point,
                baseline_date, last_txn_id, updated_at`,
    [
      calc.balanceAfter,
      calc.wacAfter,
      calc.inventoryValueCents,
      baselineDate,
      txnId,
      storeId,
      stockItemId,
    ]
  );

  const updatedBalance = formatBalanceRow(updatedBalRow);
  if (lockedBalances) lockedBalances.set(key, updatedBalance);

  if (!skipRollupSync) {
    await syncStockItemRollup(tx, stockItemId, {
      baselineDate: txnType === 'OPENING_BALANCE' ? baselineDate : null,
      updateUnitPrice: txnType === 'OPENING_BALANCE' || txnType === 'GRN_IN' || txnType === 'COST_REVALUATION',
    });
  }

  return {
    replayed: false,
    transaction: formatTxnRow(insertedTxn),
    balance: updatedBalance,
  };
}

async function postMovement(tx, input) {
  return executeMovementLocked(tx, input, null, { skipRollupSync: false });
}

/**
 * Post multiple movements atomically inside `tx`, pre-locking all `(store_id, stock_item_id)`
 * balance rows in deterministic ascending order and syncing `core.stock_items` rollups in
 * ascending `stock_item_id` order at the end (mathematically deadlock-free).
 */
async function postMovementsBatch(tx, inputs = []) {
  if (!Array.isArray(inputs) || !inputs.length) return [];
  const pairs = inputs.map((it) => ({
    storeId: posInt(it.storeLocationId ?? it.store_location_id ?? it.store_id),
    stockItemId: posInt(it.stockItemId ?? it.stock_item_id),
  }));
  const locked = await lockBalanceKeys(tx, pairs);

  const results = [];
  const touchedItems = new Map();
  for (const input of inputs) {
    const res = await executeMovementLocked(tx, input, locked, { skipRollupSync: true });
    results.push(res);
    if (!res.replayed) {
      const sid = Number(res.transaction.stock_item_id);
      const t = res.transaction.txn_type;
      const cur = touchedItems.get(sid) || { baselineDate: null, updateUnitPrice: false };
      if (t === 'OPENING_BALANCE' && (input.baselineDate || input.baseline_date)) {
        cur.baselineDate = clean(input.baselineDate || input.baseline_date);
      }
      if (t === 'OPENING_BALANCE' || t === 'GRN_IN' || t === 'COST_REVALUATION') {
        cur.updateUnitPrice = true;
      }
      touchedItems.set(sid, cur);
    }
  }

  for (const stockItemId of [...touchedItems.keys()].sort((a, b) => a - b)) {
    await syncStockItemRollup(tx, stockItemId, touchedItems.get(stockItemId));
  }
  return results;
}

/**
 * Atomic inter-store transfer (`TRANSFER_OUT` at source WAC + `TRANSFER_IN` at identical WAC).
 * Guarantees `out.value_delta + in.value_delta === 0.00` and zero deadlocks under concurrent
 * opposite-direction transfers via deterministic `(store_id, stock_item_id)` ascending locking.
 */
async function postTransfer(tx, input = {}) {
  const fromStoreId = posInt(input.fromStoreId ?? input.from_store_id ?? input.fromStoreLocationId);
  const toStoreId = posInt(input.toStoreId ?? input.to_store_id ?? input.toStoreLocationId);
  const stockItemId = posInt(input.stockItemId ?? input.stock_item_id);
  const qty = Number(input.qty);

  if (!fromStoreId || !toStoreId || !stockItemId) {
    throw httpError(400, 'fromStoreId, toStoreId, and stockItemId must be positive integers');
  }
  if (fromStoreId === toStoreId) {
    throw httpError(400, 'Source and destination store locations must be different');
  }
  if (!Number.isFinite(qty) || qty <= 0) {
    throw httpError(400, 'Transfer qty must be positive');
  }

  const baseIdem = clean(input.idempotencyKey ?? input.idempotency_key);
  const outIdem = baseIdem ? `${baseIdem}:out` : null;
  const inIdem = baseIdem ? `${baseIdem}:in` : null;

  // Lock both stores in strictly ascending store_id order BEFORE reading WAC or writing
  const locked = await lockBalanceKeys(tx, [
    { storeId: fromStoreId, stockItemId },
    { storeId: toStoreId, stockItemId },
  ]);

  const outRes = await executeMovementLocked(tx, {
    storeLocationId: fromStoreId,
    stockItemId,
    txnType: 'TRANSFER_OUT',
    qtyDelta: -Math.abs(qty),
    refType: input.refType ?? 'mtn',
    refId: input.refId ?? input.mtnId ?? null,
    refNo: input.refNo ?? input.mtnNo ?? null,
    sourceTable: input.sourceTable ?? 'mtn_lines',
    sourceId: input.sourceId ?? null,
    notes: clean(input.notes) || `Transfer out to store #${toStoreId}`,
    idempotencyKey: outIdem,
    allowNegativeOverride: input.allowNegativeOverride,
    overrideReason: input.overrideReason,
    actor: input.actor,
  }, locked, { skipRollupSync: true });

  const transferWac = Number(outRes.transaction.unit_cost || 0);

  const inRes = await executeMovementLocked(tx, {
    storeLocationId: toStoreId,
    stockItemId,
    txnType: 'TRANSFER_IN',
    qtyDelta: Math.abs(qty),
    unitCost: transferWac,
    refType: input.refType ?? 'mtn',
    refId: input.refId ?? input.mtnId ?? null,
    refNo: input.refNo ?? input.mtnNo ?? null,
    sourceTable: input.sourceTable ?? 'mtn_lines',
    sourceId: input.sourceId ?? null,
    notes: clean(input.notes) || `Transfer in from store #${fromStoreId}`,
    idempotencyKey: inIdem,
    actor: input.actor,
  }, locked, { skipRollupSync: true });

  if (!outRes.replayed || !inRes.replayed) {
    await syncStockItemRollup(tx, stockItemId);
  }

  return {
    replayed: Boolean(outRes.replayed && inRes.replayed),
    transferWac,
    netValueDelta: r2(outRes.transaction.value_delta + inRes.transaction.value_delta),
    out: outRes,
    in: inRes,
  };
}

/**
 * Single-use transaction reversal backed by `uq_stock_txns_single_reversal`.
 */
async function reverseTransaction(tx, txnId, options = {}) {
  const id = posInt(txnId);
  if (!id) throw httpError(400, 'Valid txnId is required');
  const reason = clean(options.reason);
  if (!reason || reason.length < 3) {
    throw httpError(400, 'Reversal reason (at least 3 characters) is required');
  }

  const orig = await tx.get(`SELECT * FROM core.stock_transactions WHERE id = ?`, [id]);
  if (!orig) throw httpError(404, `Stock transaction #${id} not found`);
  if (orig.txn_type === 'REVERSAL') {
    throw httpError(409, `Transaction #${id} is already a REVERSAL and cannot be reversed again`);
  }

  // Check idempotency before single-reversal conflict check so retries return replayed result
  const idempotencyKey = clean(options.idempotencyKey ?? options.idempotency_key);
  if (idempotencyKey) {
    const existingByIdem = await tx.get(
      `SELECT * FROM core.stock_transactions WHERE idempotency_key = ? LIMIT 1`,
      [idempotencyKey]
    );
    if (existingByIdem) {
      const bal = await tx.get(
        `SELECT * FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?`,
        [Number(existingByIdem.store_id), Number(existingByIdem.stock_item_id)]
      );
      return { replayed: true, transaction: formatTxnRow(existingByIdem), balance: formatBalanceRow(bal) };
    }
  }

  const alreadyReversed = await tx.get(
    `SELECT id, txn_no FROM core.stock_transactions WHERE reversal_of_txn_id = ? LIMIT 1`,
    [id]
  );
  if (alreadyReversed) {
    throw httpError(
      409,
      `Transaction #${id} was already reversed by transaction #${alreadyReversed.id} (${alreadyReversed.txn_no})`,
      { reversal_txn_id: Number(alreadyReversed.id) }
    );
  }

  const revDelta = r4(-Number(orig.qty_delta || 0));
  if (Math.abs(revDelta) <= 0.00001) {
    throw httpError(409, `Transaction #${id} has zero qty_delta (${orig.txn_type}) and cannot be quantity-reversed`);
  }

  try {
    return await postMovement(tx, {
      storeLocationId: Number(orig.store_id),
      workshopId: orig.workshop_id != null ? Number(orig.workshop_id) : null,
      stockItemId: Number(orig.stock_item_id),
      txnType: 'REVERSAL',
      qtyDelta: revDelta,
      unitCost: orig.unit_cost != null ? Number(orig.unit_cost) : Number(orig.wac_before || 0),
      refType: orig.ref_type || 'reversal',
      refId: orig.ref_id != null ? Number(orig.ref_id) : id,
      refNo: orig.txn_no,
      sourceTable: options.sourceTable ?? orig.source_table ?? 'stock_transactions',
      sourceId: options.sourceId ?? orig.source_id ?? id,
      jobId: orig.job_id != null ? Number(orig.job_id) : null,
      assetId: orig.asset_id != null ? Number(orig.asset_id) : null,
      notes: `Reversal of ${orig.txn_no}: ${reason}`,
      idempotencyKey,
      reversalOfTxnId: id,
      allowNegativeOverride: Boolean(options.allowNegativeOverride),
      overrideReason: options.overrideReason || reason,
      actor: options.actor,
    });
  } catch (err) {
    if (err && err.code === '23505' && /uq_stock_txns_single_reversal/i.test(String(err.constraint || err.message))) {
      throw httpError(409, `Transaction #${id} was already reversed concurrently`);
    }
    throw err;
  }
}

/**
 * Set or re-baseline physical opening stock for `(storeLocationId, stockItemId)` atomically.
 * Computes delta against the locked balance so repeated baselines never double-count.
 */
async function setBaselineBalance(tx, input = {}) {
  const storeId = posInt(input.storeLocationId ?? input.store_location_id ?? input.store_id);
  const stockItemId = posInt(input.stockItemId ?? input.stock_item_id);
  const countedQty = Number(input.countedQty ?? input.counted_qty ?? input.qty);
  if (!storeId || !stockItemId) throw httpError(400, 'Valid storeLocationId and stockItemId are required');
  if (!Number.isFinite(countedQty) || countedQty < 0) {
    throw httpError(400, 'countedQty must be a non-negative number');
  }

  const baselineDate = clean(input.baselineDate ?? input.baseline_date) || new Date().toISOString().slice(0, 10);
  const rawPrice = input.unitCost ?? input.unit_cost ?? input.unitPrice ?? input.unit_price;
  const hasPrice = rawPrice !== undefined && rawPrice !== null && rawPrice !== '' && Number.isFinite(Number(rawPrice));
  const unitCost = hasPrice ? r4(Number(rawPrice)) : null;

  const locked = await lockBalanceKeys(tx, [{ storeId, stockItemId }]);
  const current = locked.get(`${storeId}:${stockItemId}`);
  const prevQty = Number(current.on_hand_qty || 0);
  const prevWac = Number(current.wac_unit_cost || 0);
  const qtyDelta = r4(countedQty - prevQty);

  if (Math.abs(qtyDelta) > 0.0001) {
    return executeMovementLocked(tx, {
      storeLocationId: storeId,
      workshopId: input.workshopId ?? input.workshop_id,
      stockItemId,
      txnType: 'OPENING_BALANCE',
      qtyDelta,
      unitCost: hasPrice ? unitCost : prevWac,
      baselineDate,
      refType: input.refType ?? 'opening_baseline',
      refId: input.refId ?? stockItemId,
      refNo: input.refNo ?? null,
      sourceTable: input.sourceTable ?? 'opening_baseline',
      sourceId: input.sourceId ?? stockItemId,
      notes: clean(input.notes) || 'Opening Stock Baseline',
      idempotencyKey: input.idempotencyKey ?? input.idempotency_key,
      actor: input.actor,
    }, locked, { skipRollupSync: false });
  }

  if (hasPrice && Math.abs(unitCost - prevWac) > 0.0001) {
    return executeMovementLocked(tx, {
      storeLocationId: storeId,
      workshopId: input.workshopId ?? input.workshop_id,
      stockItemId,
      txnType: 'COST_REVALUATION',
      qtyDelta: 0,
      unitCost,
      baselineDate,
      refType: input.refType ?? 'opening_baseline',
      refId: input.refId ?? stockItemId,
      refNo: input.refNo ?? null,
      sourceTable: input.sourceTable ?? 'opening_baseline',
      sourceId: input.sourceId ?? stockItemId,
      notes: clean(input.notes) || 'Opening Stock Cost Baseline',
      idempotencyKey: input.idempotencyKey ?? input.idempotency_key,
      actor: input.actor,
    }, locked, { skipRollupSync: false });
  }

  // Exact same qty and cost: record baseline_date cleanly without creating a zero-delta transaction
  const updated = await tx.get(
    `UPDATE core.stock_item_balances
        SET baseline_date = ?::date, updated_at = CURRENT_TIMESTAMP
      WHERE store_id = ? AND stock_item_id = ?
      RETURNING stock_item_id, store_id,
                on_hand_qty::double precision AS on_hand_qty,
                reserved_qty::double precision AS reserved_qty,
                wac_unit_cost::double precision AS wac_unit_cost,
                inventory_value_cents::bigint AS inventory_value_cents,
                min_stock::double precision AS min_stock,
                reorder_point::double precision AS reorder_point,
                baseline_date, last_txn_id, updated_at`,
    [baselineDate, storeId, stockItemId]
  );
  await syncStockItemRollup(tx, stockItemId, { baselineDate });
  return { replayed: false, noop: true, transaction: null, balance: formatBalanceRow(updated) };
}

module.exports = {
  VALID_TXN_TYPES,
  computeInventoryValueCents,
  computeMovingWac,
  lockBalanceKeys,
  postMovement,
  postMovementsBatch,
  postTransfer,
  reverseTransaction,
  setBaselineBalance,
};
