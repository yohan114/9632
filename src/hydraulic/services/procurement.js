'use strict';

/**
 * Procurement: Purchase Order -> Goods Receipt -> Purchase Bill -> Payment (PostgreSQL 16+).
 *
 * Hardened (Phase 2C):
 *  - Single canonical Goods Receipt (GRN) posting engine (also backs `POST /api/inventory/:id/purchase`).
 *  - `SELECT ... FOR UPDATE` on `PurchaseOrders`, `PurchaseOrderItems`, `GoodsReceipts`,
 *    `PurchaseBills`, and ascending `Inventory` rows (`stockLedger.lockInventoryRows`).
 *  - Over-receipt cap on PO lines (`409 OVER_RECEIPT`), cancelled-PO receipt block (`409`),
 *    received-PO cancel block (`409`), duplicate GRN bill block (`409`), and concurrent
 *    supplier-payment overpayment lock (`PurchaseBills FOR UPDATE`).
 *  - Routes every `Inventory` quantity/cost mutation through `stockLedger.recordMovement(..., { tx })`.
 */

const connection = require('../db');
const money = require('../lib/money');
const costing = require('../lib/costing');
const ledgerSvc = require('./ledger');
const stockLedger = require('./stockLedger');
const { ACC } = require('./glPosting');

const GRNI = '2150';
const PPV = '5910';

class ProcurementError extends Error {
  constructor(message, status = 400, code = undefined) {
    super(message);
    this.name = 'ProcurementError';
    this.httpStatus = status;
    if (code) this.code = code;
  }
}

async function withTx(outerTx, fn) {
  return outerTx ? fn(outerTx) : connection.withTransaction(fn);
}

async function nextDocNoAsync(tx, prefix, table, column) {
  if (tx && tx.supportsAdvisoryLock) {
    await tx.query('SELECT pg_advisory_xact_lock(hashtext(?))', [`hyd_seq:${table}`]);
  }
  const year = new Date().getFullYear();
  const rows = await tx.query(
    `SELECT ${column} AS no FROM ${table} WHERE ${column} LIKE ? ORDER BY ${column} DESC LIMIT 1`,
    [`${prefix}/${year}/%`]
  );
  let seq = 1;
  if (rows[0]) {
    const m = /(\d+)$/.exec(String(rows[0].no || ''));
    if (m) seq = Number(m[1]) + 1;
  }
  return `${prefix}/${year}/${String(seq).padStart(4, '0')}`;
}

async function createPurchaseOrderAsync(po, outerTx = null) {
  const items = (po.items || []).filter((i) => money.num(i.qty) > 0);
  if (!items.length) throw new ProcurementError('A purchase order needs at least one line with a quantity');
  const orderDate = String(po.orderDate || new Date().toISOString().slice(0, 10)).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(orderDate)) throw new ProcurementError('A valid order date is required');

  return withTx(outerTx, async (tx) => {
    const poNo = await nextDocNoAsync(tx, 'PO', 'PurchaseOrders', 'PONo');
    const info = await tx.execute(
      `INSERT INTO PurchaseOrders
         (PONo, SupplierID, OrderDate, ExpectedDate, Status, Currency, ExchangeRate, Notes, CreatedAt, UpdatedAt)
       VALUES (?, ?, ?, ?, 'open', ?, ?, ?, NOW(), NOW())`,
      [poNo, po.supplierId || null, orderDate, po.expectedDate || null, po.currency || 'LKR', money.num(po.exchangeRate, 1) || 1, po.notes || null]
    );
    const poId = Number(info.lastInsertRowid);
    for (const i of items) {
      await tx.execute(
        'INSERT INTO PurchaseOrderItems (POID, InventoryID, Description, Qty, UnitPrice, ReceivedQty, BilledQty) VALUES (?, ?, ?, ?, ?, 0, 0)',
        [poId, i.inventoryId || i.itemId || null, i.description || null, money.num(i.qty), money.round2(i.unitPrice ?? i.unitCost)]
      );
    }
    return { poId, poNo };
  });
}

async function cancelPurchaseOrderAsync(poId, outerTx = null) {
  const id = Number(poId);
  if (!Number.isFinite(id) || id <= 0) throw new ProcurementError('Valid purchase order ID is required');
  return withTx(outerTx, async (tx) => {
    const rows = await tx.query('SELECT * FROM PurchaseOrders WHERE POID = ? FOR UPDATE', [id]);
    const po = rows[0];
    if (!po) throw new ProcurementError(`Purchase order ${id} not found`, 404);
    if (po.Status === 'cancelled') {
      throw new ProcurementError(`Purchase order ${po.PONo} is already cancelled`, 409, 'PO_ALREADY_CANCELLED');
    }
    const recRows = await tx.query(
      'SELECT COALESCE(SUM(ReceivedQty), 0) AS received FROM PurchaseOrderItems WHERE POID = ?',
      [id]
    );
    const received = money.num(recRows[0] ? recRows[0].received : 0);
    if (received > 0.0001 || po.Status === 'received') {
      throw new ProcurementError(
        `Purchase order ${po.PONo} already has received goods (${received}) and cannot be cancelled`,
        409,
        'PO_HAS_RECEIPTS'
      );
    }
    await tx.execute("UPDATE PurchaseOrders SET Status = 'cancelled', UpdatedAt = NOW() WHERE POID = ?", [id]);
    return { poId: id, poNo: po.PONo, status: 'cancelled' };
  });
}

async function syncPurchaseOrderStatusAsync(poId, tx = null) {
  if (!poId) return;
  const conn = tx || connection;
  const rows = await conn.query(
    'SELECT COUNT(*) AS c FROM PurchaseOrderItems WHERE POID = ? AND ReceivedQty < Qty',
    [Number(poId)]
  );
  const open = Number((rows[0] && rows[0].c) || 0);
  await conn.execute(
    "UPDATE PurchaseOrders SET Status = ?, UpdatedAt = NOW() WHERE POID = ? AND Status <> 'cancelled'",
    [open > 0 ? 'open' : 'received', Number(poId)]
  );
}

async function receiveGoodsAsync(grn, outerTx = null) {
  const items = (grn.items || []).filter((i) => money.num(i.qty) > 0);
  if (!items.length) throw new ProcurementError('A goods receipt needs at least one line with a quantity');
  const receiptDate = String(grn.receiptDate || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(receiptDate)) throw new ProcurementError('A valid receipt date is required');

  const landedCosts = (grn.landedCosts || []).filter((c) => money.num(c.amount) > 0);
  const allocation = costing.allocateLandedCosts(
    items.map((i) => ({ qty: money.num(i.qty), unitPrice: money.num(i.unitPrice) })),
    landedCosts.map((c) => ({ amount: money.num(c.amount), allocation: c.allocation }))
  );

  return withTx(outerTx, async (tx) => {
    // 1. Lock linked PO header (if any) and block receipts against cancelled POs
    if (grn.poId) {
      const poRows = await tx.query('SELECT POID, PONo, Status FROM PurchaseOrders WHERE POID = ? FOR UPDATE', [Number(grn.poId)]);
      const po = poRows[0];
      if (!po) throw new ProcurementError(`Purchase order ${grn.poId} not found`, 404);
      if (po.Status === 'cancelled') {
        throw new ProcurementError(`Purchase order ${po.PONo} is cancelled and cannot receive goods`, 409, 'PO_CANCELLED');
      }
    }

    // 2. Lock linked PO lines in ascending POItemID order and enforce over-receipt cap
    const poItemIds = [...new Set(items.map((i) => Number(i.poItemId)).filter((n) => Number.isFinite(n) && n > 0))].sort((a, b) => a - b);
    const poItemMap = new Map();
    for (const pid of poItemIds) {
      const rows = await tx.query('SELECT * FROM PurchaseOrderItems WHERE POItemID = ? FOR UPDATE', [pid]);
      if (!rows[0]) throw new ProcurementError(`Purchase order line ${pid} not found`, 404);
      poItemMap.set(pid, rows[0]);
    }
    const incomingByPoLine = new Map();
    for (const i of items) {
      if (!i.poItemId) continue;
      const pid = Number(i.poItemId);
      incomingByPoLine.set(pid, money.round2((incomingByPoLine.get(pid) || 0) + money.num(i.qty)));
    }
    if (!grn.allowOverReceipt) {
      for (const [pid, addQty] of incomingByPoLine.entries()) {
        const line = poItemMap.get(pid);
        const remaining = money.round2(money.num(line.Qty) - money.num(line.ReceivedQty));
        if (addQty > remaining + 0.0001) {
          throw new ProcurementError(
            `Over-receipt on PO line #${pid}: ordered ${money.num(line.Qty)}, already received ${money.num(line.ReceivedQty)}, attempted ${addQty}`,
            409,
            'OVER_RECEIPT'
          );
        }
      }
    }

    // 3. Lock target Inventory rows in ascending InventoryID order (deadlock-free)
    const invIds = items.map((i) => i.inventoryId).filter((x) => x != null && x !== '');
    const lockedInv = await stockLedger.lockInventoryRows(tx, invIds);
    for (const i of items) {
      if (i.inventoryId && !lockedInv.has(Number(i.inventoryId))) {
        throw new ProcurementError(`Inventory item ${i.inventoryId} not found`, 404);
      }
    }

    const grnNo = await nextDocNoAsync(tx, 'GRN', 'GoodsReceipts', 'GRNNo');
    const head = await tx.execute(
      `INSERT INTO GoodsReceipts (GRNNo, POID, SupplierID, ReceiptDate, Status, Notes, CreatedAt)
       VALUES (?, ?, ?, ?, 'posted', ?, NOW())`,
      [grnNo, grn.poId || null, grn.supplierId || null, receiptDate, grn.notes || null]
    );
    const grnId = Number(head.lastInsertRowid);

    const movements = [];
    for (let idx = 0; idx < items.length; idx++) {
      const i = items[idx];
      const alloc = allocation.lines[idx];
      await tx.execute(
        `INSERT INTO GoodsReceiptItems (GRNID, POItemID, InventoryID, Description, Qty, UnitPrice, LandedUnitCost)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [grnId, i.poItemId || null, i.inventoryId || null, i.description || null, money.num(i.qty), money.round2(i.unitPrice), alloc.landedUnitCost]
      );
      if (i.poItemId) {
        await tx.execute(
          'UPDATE PurchaseOrderItems SET ReceivedQty = ReceivedQty + ? WHERE POItemID = ?',
          [money.num(i.qty), Number(i.poItemId)]
        );
      }
      if (i.inventoryId) {
        // Re-read latest qty/cost inside tx (supports duplicate inventoryId across lines in one GRN)
        const curRows = await tx.query('SELECT InventoryID, Qty, Cost FROM Inventory WHERE InventoryID = ?', [Number(i.inventoryId)]);
        const cur = curRows[0];
        const avg = costing.weightedAverage({
          onHandQty: money.num(cur.Qty),
          onHandCost: money.num(cur.Cost),
          receiptQty: money.num(i.qty),
          receiptUnitCost: alloc.landedUnitCost,
        });
        const mv = await stockLedger.recordMovement({
          inventoryId: Number(i.inventoryId),
          type: 'IN',
          qtyChange: money.num(i.qty),
          movementDate: receiptDate,
          notes: `Goods receipt ${grnNo}${grn.notes ? ' — ' + grn.notes : ''}`,
          newCost: avg.unitCost,
          lastPurchasePrice: money.round2(i.unitPrice),
          lastPurchaseDate: receiptDate,
          supplierId: grn.supplierId || undefined,
          tx,
        });
        movements.push({ inventoryId: Number(i.inventoryId), ...mv });

        // Legacy `Purchases` shadow mirror when invoked via `/api/inventory/:id/purchase`
        if (grn.recordLegacyPurchase) {
          await tx.execute(
            `INSERT INTO Purchases (InventoryID, SupplierID, Qty, UnitPrice, PurchaseDate, Notes, CreatedAt)
             VALUES (?, ?, ?, ?, ?, ?, NOW())`,
            [Number(i.inventoryId), grn.supplierId || null, money.num(i.qty), money.round2(i.unitPrice), receiptDate, grn.notes || `GRN ${grnNo}`]
          );
        }
      }
    }

    for (const c of landedCosts) {
      await tx.execute(
        `INSERT INTO LandedCosts (GRNID, CostType, Amount, Allocation, SupplierID, Notes, CreatedAt)
         VALUES (?, ?, ?, ?, ?, ?, NOW())`,
        [grnId, c.costType || 'other', money.round2(c.amount), String(c.allocation || 'value').toLowerCase() === 'qty' ? 'qty' : 'value', c.supplierId || null, c.notes || null]
      );
    }

    const lines = [{ accountCode: ACC.STOCK, debit: allocation.totalLanded, memo: `Goods received ${grnNo}` }];
    if (allocation.totalBase > 0) {
      lines.push({ accountCode: GRNI, credit: allocation.totalBase, memo: `Awaiting supplier invoice — ${grnNo}`, supplierId: grn.supplierId || null });
    }
    if (allocation.totalAllocated > 0) {
      lines.push({ accountCode: ACC.AP, credit: allocation.totalAllocated, memo: `Freight, duty and clearing on ${grnNo}` });
    }
    const posting = await ledgerSvc.postEntryAsync({
      date: receiptDate,
      memo: `Goods receipt ${grnNo}`,
      sourceType: 'grn',
      sourceID: grnId,
      postedBy: grn.postedBy,
      lines,
    }, tx);

    await syncPurchaseOrderStatusAsync(grn.poId, tx);
    return { grnId, grnNo, allocation, posting, movements };
  });
}

async function recordBillAsync(bill, outerTx = null) {
  const items = (bill.items || []).filter((i) => money.num(i.qty) > 0);
  const billDate = String(bill.billDate || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(billDate)) throw new ProcurementError('A valid bill date is required');
  if (!items.length) throw new ProcurementError('A bill needs at least one line with a quantity');

  const subtotal = money.round2(items.reduce((a, i) => a + money.num(i.qty) * money.num(i.unitPrice ?? i.unitCost), 0));
  const tax = money.round2(bill.taxAmount);
  const total = money.round2(subtotal + tax);

  return withTx(outerTx, async (tx) => {
    let grnValue = 0;
    if (bill.grnId) {
      const gRows = await tx.query('SELECT GRNID, GRNNo FROM GoodsReceipts WHERE GRNID = ? FOR UPDATE', [Number(bill.grnId)]);
      if (!gRows[0]) throw new ProcurementError(`Goods receipt ${bill.grnId} not found`, 404);
      if (!bill.allowMultiBill) {
        const dup = await tx.query('SELECT BillID, BillNo FROM PurchaseBills WHERE GRNID = ? LIMIT 1', [Number(bill.grnId)]);
        if (dup[0]) {
          throw new ProcurementError(
            `Goods receipt ${gRows[0].GRNNo} is already billed under ${dup[0].BillNo}`,
            409,
            'DUPLICATE_GRN_BILL'
          );
        }
      }
      const gv = await tx.query('SELECT COALESCE(SUM(Qty * UnitPrice), 0) AS v FROM GoodsReceiptItems WHERE GRNID = ?', [Number(bill.grnId)]);
      grnValue = money.round2(gv[0] ? gv[0].v : 0);
    }

    const billNo = await nextDocNoAsync(tx, 'BILL', 'PurchaseBills', 'BillNo');
    const head = await tx.execute(
      `INSERT INTO PurchaseBills
         (BillNo, SupplierBillNo, SupplierID, GRNID, BillDate, DueDate, Status, Subtotal, TaxAmount, Total, AmountPaid, Notes, CreatedAt)
       VALUES (?, ?, ?, ?, ?, ?, 'posted', ?, ?, ?, 0, ?, NOW())`,
      [billNo, bill.supplierBillNo || null, bill.supplierId || null, bill.grnId || null, billDate, bill.dueDate || null, subtotal, tax, total, bill.notes || null]
    );
    const billId = Number(head.lastInsertRowid);

    for (const i of items) {
      await tx.execute(
        'INSERT INTO PurchaseBillItems (BillID, GRNItemID, InventoryID, Description, Qty, UnitPrice) VALUES (?, ?, ?, ?, ?, ?)',
        [billId, i.grnItemId || null, i.inventoryId || i.itemId || null, i.description || null, money.num(i.qty), money.round2(i.unitPrice ?? i.unitCost)]
      );
      if (i.grnItemId) {
        const grnLine = await tx.query('SELECT POItemID FROM GoodsReceiptItems WHERE GRNItemID = ?', [Number(i.grnItemId)]);
        const poItemId = grnLine[0] && grnLine[0].POItemID ? Number(grnLine[0].POItemID) : null;
        if (poItemId) {
          await tx.query('SELECT POItemID FROM PurchaseOrderItems WHERE POItemID = ? FOR UPDATE', [poItemId]);
          await tx.execute(
            'UPDATE PurchaseOrderItems SET BilledQty = BilledQty + ? WHERE POItemID = ?',
            [money.num(i.qty), poItemId]
          );
        }
      }
    }

    const clearing = bill.grnId ? grnValue : subtotal;
    const variance = money.round2(subtotal - clearing);
    const lines = [];
    if (clearing > 0) lines.push({ accountCode: GRNI, debit: clearing, memo: `Invoice received for ${billNo}`, supplierId: bill.supplierId || null });
    if (variance > 0) lines.push({ accountCode: PPV, debit: variance, memo: 'Billed above the receipt value' });
    if (variance < 0) lines.push({ accountCode: PPV, credit: -variance, memo: 'Billed below the receipt value' });
    if (tax > 0) lines.push({ accountCode: ACC.TAX_PAYABLE, debit: tax, memo: 'Input tax' });
    lines.push({ accountCode: ACC.AP, credit: total, memo: `Owed on ${billNo}`, supplierId: bill.supplierId || null });

    const posting = await ledgerSvc.postEntryAsync({
      date: billDate,
      memo: `Supplier bill ${billNo}${bill.supplierBillNo ? ` (${bill.supplierBillNo})` : ''}`,
      sourceType: 'bill',
      sourceID: billId,
      postedBy: bill.postedBy,
      lines,
    }, tx);

    return { billId, billNo, subtotal, tax, total, variance, posting };
  });
}

async function paySupplierAsync(payment, outerTx = null) {
  const amount = money.round2(payment.amount);
  if (!(amount > 0)) throw new ProcurementError('Payment amount must be greater than zero');
  const paymentDate = String(payment.paymentDate || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(paymentDate)) throw new ProcurementError('A valid payment date is required');

  return withTx(outerTx, async (tx) => {
    let supplierId = payment.supplierId || null;
    let lockedBill = null;
    if (payment.billId) {
      // Lock the supplier bill row FIRST so concurrent payments strictly serialize and cannot overpay
      const billRows = await tx.query('SELECT * FROM PurchaseBills WHERE BillID = ? FOR UPDATE', [Number(payment.billId)]);
      const bill = billRows[0];
      if (!bill) throw new ProcurementError(`Bill ${payment.billId} not found`, 404);
      lockedBill = bill;
      const paidBeforeRows = await tx.query('SELECT COALESCE(SUM(Amount), 0) AS v FROM SupplierPayments WHERE BillID = ?', [Number(payment.billId)]);
      const livePaid = money.round2(paidBeforeRows[0] ? paidBeforeRows[0].v : 0);
      const outstanding = money.round2(money.num(bill.Total) - livePaid);
      if (amount > outstanding + 0.005) {
        throw new ProcurementError(
          `Payment ${money.formatLKR(amount)} exceeds the outstanding ${money.formatLKR(outstanding)} on ${bill.BillNo}`,
          409,
          'OVERPAYMENT'
        );
      }
      supplierId = supplierId || bill.SupplierID;
    }

    const info = await tx.execute(
      `INSERT INTO SupplierPayments (SupplierID, BillID, Amount, PaymentDate, Method, Notes, CreatedAt)
       VALUES (?, ?, ?, ?, ?, ?, NOW())`,
      [supplierId, payment.billId || null, amount, paymentDate, payment.method || 'Cash', payment.notes || null]
    );
    const paymentId = Number(info.lastInsertRowid);

    if (payment.billId) {
      const paidRows = await tx.query('SELECT COALESCE(SUM(Amount), 0) AS v FROM SupplierPayments WHERE BillID = ?', [Number(payment.billId)]);
      const paid = money.round2(paidRows[0] ? paidRows[0].v : 0);
      const total = money.round2(lockedBill ? lockedBill.Total : 0);
      await tx.execute(
        'UPDATE PurchaseBills SET AmountPaid = ?, Status = ? WHERE BillID = ?',
        [paid, paid + 0.005 >= total ? 'paid' : 'posted', Number(payment.billId)]
      );
    }

    const cashAccount = /bank|transfer|cheque|card/i.test(payment.method || '') ? ACC.BANK : ACC.CASH;
    const posting = await ledgerSvc.postEntryAsync({
      date: paymentDate,
      memo: `Paid supplier${payment.billId ? ` against bill ${payment.billId}` : ''}`,
      sourceType: 'supplier-payment',
      sourceID: paymentId,
      postedBy: payment.postedBy,
      lines: [
        { accountCode: ACC.AP, debit: amount, supplierId },
        { accountCode: cashAccount, credit: amount, memo: payment.method || 'Cash' },
      ],
    }, tx);

    return { paymentId, amount, posting };
  });
}

async function payablesAgeingAsync(asAt) {
  const ref = String(asAt || new Date().toISOString().slice(0, 10)).slice(0, 10);
  const bills = await connection.query(`
    SELECT b.BillID, b.BillNo, b.SupplierBillNo, b.BillDate, b.DueDate, b.Total, b.AmountPaid,
           s.Name AS SupplierName, s.SupplierID
      FROM PurchaseBills b
      LEFT JOIN Suppliers s ON s.SupplierID = b.SupplierID
     WHERE ROUND(b.Total - COALESCE(b.AmountPaid, 0), 2) > 0
     ORDER BY COALESCE(b.DueDate, b.BillDate)
  `);
  const rows = bills.map((b) => ({
    ...b,
    Outstanding: money.round2(b.Total - money.num(b.AmountPaid)),
    Due: b.DueDate || b.BillDate,
  }));
  return {
    asAt: ref,
    bills: rows,
    items: rows,
    buckets: costing.ageing(rows.map((r) => ({ date: r.Due, amount: r.Outstanding })), ref),
    total: money.round2(rows.reduce((s, r) => s + r.Outstanding, 0)),
  };
}

async function openReceiptsAsync() {
  return connection.query(`
    SELECT g.GRNID, g.GRNNo, g.ReceiptDate, s.Name AS SupplierName,
           ROUND(COALESCE(SUM(gi.Qty * gi.UnitPrice), 0), 2) AS ReceiptValue,
           (SELECT COUNT(*) FROM PurchaseBills b WHERE b.GRNID = g.GRNID) AS Bills
      FROM GoodsReceipts g
      LEFT JOIN GoodsReceiptItems gi ON gi.GRNID = g.GRNID
      LEFT JOIN Suppliers s ON s.SupplierID = g.SupplierID
     GROUP BY g.GRNID, g.GRNNo, g.ReceiptDate, s.Name
    HAVING (SELECT COUNT(*) FROM PurchaseBills b WHERE b.GRNID = g.GRNID) = 0
     ORDER BY g.ReceiptDate DESC
  `);
}

async function matchReportAsync(poId = null) {
  const rows = await connection.query(`
    SELECT p.PONo, i.POItemID, i.Description, inv.ProductName, i.Qty, i.ReceivedQty, i.BilledQty
      FROM PurchaseOrderItems i
      JOIN PurchaseOrders p ON p.POID = i.POID
      LEFT JOIN Inventory inv ON inv.InventoryID = i.InventoryID
      ${poId ? 'WHERE i.POID = ?' : ''}
     ORDER BY p.PONo, i.POItemID
  `, poId ? [Number(poId)] : []);
  return rows.map((r) => ({
    ...r,
    Description: r.Description || r.ProductName || '',
    match: costing.threeWayMatch(r.Qty, r.ReceivedQty, r.BilledQty),
  }));
}

module.exports = {
  ProcurementError, GRNI, PPV,
  createPurchaseOrderAsync, cancelPurchaseOrderAsync, receiveGoodsAsync, recordBillAsync, paySupplierAsync,
  syncPurchaseOrderStatusAsync, payablesAgeingAsync, openReceiptsAsync, matchReportAsync,
};
