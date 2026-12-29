'use strict';

/**
 * Stock ledger — the SINGLE place that mutates `Inventory.Qty` and writes a
 * `StockMovements` audit row (IN / OUT / ADJUST) in the Hydraulic subsystem.
 *
 * Guarantees:
 *  - Parameterized `SELECT ... FROM Inventory WHERE InventoryID = ? FOR UPDATE`
 *    inside the caller's PG transaction (or its own transaction if `tx` is omitted).
 *  - Deterministic ascending `InventoryID` row locking via `lockInventoryRows()`
 *    to prevent deadlocks on multi-line GRNs, invoices, revisions, and stock takes.
 *  - Negative-stock guard: rejects outbound reductions below zero with HTTP 409
 *    (`code: 'INSUFFICIENT_STOCK'`) unless `allowNegative: true` is explicitly passed.
 *  - Supports atomic WAC/cost/last-purchase updates alongside quantity changes.
 */

const connection = require('../db');
const money = require('../lib/money');

/**
 * Lock a set of Hydraulic `Inventory` rows in ascending `InventoryID` order inside `tx`
 * so concurrent multi-line mutations never deadlock.
 */
async function lockInventoryRows(tx, inventoryIds) {
  const unique = [...new Set(
    (Array.isArray(inventoryIds) ? inventoryIds : [])
      .map((x) => Number(x))
      .filter((n) => Number.isFinite(n) && n > 0)
  )].sort((a, b) => a - b);

  const locked = new Map();
  for (const id of unique) {
    const rows = await tx.query(
      'SELECT InventoryID, ProductName, Qty, Cost FROM Inventory WHERE InventoryID = ? FOR UPDATE',
      [id]
    );
    if (rows && rows[0]) {
      locked.set(id, rows[0]);
    }
  }
  return locked;
}

async function recordMovementLocked(tx, {
  inventoryId,
  invoiceId = null,
  type,
  qtyChange,
  notes = '',
  movementDate = null,
  allowNegative = false,
  newCost = undefined,
  lastPurchasePrice = undefined,
  lastPurchaseDate = undefined,
  supplierId = undefined,
}) {
  const invId = Number(inventoryId);
  if (!Number.isFinite(invId) || invId <= 0) {
    const e = new Error('Valid inventoryId is required');
    e.httpStatus = 400;
    throw e;
  }

  const inv = await tx.query(
    'SELECT InventoryID, ProductName, Qty, Cost FROM Inventory WHERE InventoryID = ? FOR UPDATE',
    [invId]
  );
  if (!inv || inv.length === 0) return null;

  const previousQty = money.num(inv[0].Qty);
  const change = money.round2(money.num(qtyChange));
  const newQty = money.round2(previousQty + change);

  if (change < 0 && newQty < -0.0001 && !allowNegative) {
    const label = inv[0].ProductName || `Item #${invId}`;
    const e = new Error(`Insufficient stock for ${label}: available ${previousQty}, requested ${Math.abs(change)}`);
    e.httpStatus = 409;
    e.code = 'INSUFFICIENT_STOCK';
    throw e;
  }

  const sets = ['Qty = ?'];
  const params = [newQty];
  if (newCost !== undefined && newCost !== null && Number.isFinite(Number(newCost))) {
    sets.push('Cost = ?');
    params.push(money.round2(newCost));
  }
  if (lastPurchasePrice !== undefined && lastPurchasePrice !== null && Number.isFinite(Number(lastPurchasePrice))) {
    sets.push('LastPurchasePrice = ?');
    params.push(money.round2(lastPurchasePrice));
  }
  if (lastPurchaseDate !== undefined && lastPurchaseDate !== null && String(lastPurchaseDate).trim() !== '') {
    sets.push('LastPurchaseDate = ?');
    params.push(String(lastPurchaseDate).slice(0, 10));
  }
  if (supplierId !== undefined && supplierId !== null && supplierId !== '') {
    sets.push('SupplierID = ?');
    params.push(Number(supplierId));
  }
  sets.push('UpdatedAt = NOW()');
  params.push(invId);

  await tx.execute(`UPDATE Inventory SET ${sets.join(', ')} WHERE InventoryID = ?`, params);

  const invFk = invoiceId == null ? null : Number(invoiceId);
  const cleanDate = movementDate && /^\d{4}-\d{2}-\d{2}/.test(String(movementDate))
    ? String(movementDate).slice(0, 10)
    : null;
  if (cleanDate) {
    await tx.execute(
      `INSERT INTO StockMovements
         (InventoryID, InvoiceID, MovementType, QtyChange, PreviousQty, NewQty, MovementDate, Notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [invId, invFk, String(type || 'ADJUST'), change, previousQty, newQty, cleanDate, String(notes || '')]
    );
  } else {
    await tx.execute(
      `INSERT INTO StockMovements
         (InventoryID, InvoiceID, MovementType, QtyChange, PreviousQty, NewQty, MovementDate, Notes)
       VALUES (?, ?, ?, ?, ?, ?, NOW(), ?)`,
      [invId, invFk, String(type || 'ADJUST'), change, previousQty, newQty, String(notes || '')]
    );
  }

  return {
    previousQty,
    newQty,
    cost: newCost !== undefined && newCost !== null ? money.round2(newCost) : money.num(inv[0].Cost),
  };
}

async function recordMovement(opts) {
  if (opts && opts.tx) {
    return recordMovementLocked(opts.tx, opts);
  }
  return connection.withTransaction((tx) => recordMovementLocked(tx, opts));
}

module.exports = { lockInventoryRows, recordMovement };
