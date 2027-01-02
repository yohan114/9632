'use strict';

/**
 * Domain Reconciliation & Completeness Engine (PostgreSQL 16+).
 *
 * Verifies General Ledger control accounts against domain subledgers:
 *   1. Inventory stock valuation vs GL Account 1300.
 *   2. Accounts Receivable vs unpaid customer invoice balances (GL Account 1200).
 *   3. Accounts Payable vs open supplier bills (GL Account 2100).
 *   4. Completeness check: detects orphaned invoices or payments missing journal entries (T31).
 */

const money = require('../lib/money');

async function getAccountBalanceAsync(code, conn = null) {
  const c = conn || require('../db');
  const rows = await c.query(`
    SELECT a.Type,
           ROUND(COALESCE(SUM(l.Debit), 0), 2) AS totalDebit,
           ROUND(COALESCE(SUM(l.Credit), 0), 2) AS totalCredit
      FROM Accounts a
      LEFT JOIN JournalLines l ON l.AccountID = a.AccountID
     WHERE a.Code = ?
     GROUP BY a.AccountID, a.Type
  `, [String(code)]);
  const row = rows[0];
  if (!row) return 0;
  const debit = money.num(row.totalDebit ?? row.totaldebit);
  const credit = money.num(row.totalCredit ?? row.totalcredit);
  const firstDigit = String(code).charAt(0);
  if (firstDigit === '1' || firstDigit === '5' || firstDigit === '6') {
    return money.round2(debit - credit);
  }
  return money.round2(credit - debit);
}

async function reconcileInventoryAsync(conn = null) {
  const c = conn || require('../db');
  const [rows, negativeRows, glBalance] = await Promise.all([
    c.query(`
      SELECT ROUND(COALESCE(SUM(Qty * COALESCE(Cost, 0)), 0), 2) AS stockValuation,
             COALESCE(SUM(CASE WHEN Qty <> 0 THEN 1 ELSE 0 END), 0) AS itemCount,
             COALESCE(SUM(CASE WHEN Qty < 0 THEN 1 ELSE 0 END), 0) AS negativeItemCount,
             ROUND(COALESCE(SUM(CASE WHEN Qty < 0 THEN Qty * COALESCE(Cost, 0) ELSE 0 END), 0), 2) AS negativeValuation
        FROM Inventory
    `),
    c.query(`
      SELECT InventoryID, UniqueID, ProductName, Qty, COALESCE(Cost, 0) AS Cost,
             ROUND(Qty * COALESCE(Cost, 0), 2) AS Valuation
        FROM Inventory
       WHERE Qty < 0
       ORDER BY Qty ASC, InventoryID ASC
    `),
    getAccountBalanceAsync('1300', c),
  ]);
  const r = rows[0] || {};
  const stockValuation = money.round2(r.stockValuation ?? r.stockvaluation ?? 0);
  const negativeItemCount = Number(r.negativeItemCount ?? r.negativeitemcount ?? 0);
  const negativeValuation = money.round2(r.negativeValuation ?? r.negativevaluation ?? 0);
  const difference = money.round2(stockValuation - glBalance);
  const isReconciled = Math.abs(difference) < 0.01;
  return {
    ok: isReconciled,
    checkedAt: new Date().toISOString(),
    accountCode: '1300',
    accountName: 'Inventory / Stock',
    subledgerValuation: stockValuation,
    subledgerTotal: stockValuation,
    glBalance,
    glTotal: glBalance,
    difference,
    variance: difference,
    isReconciled,
    itemCount: Number(r.itemCount ?? r.itemcount ?? 0),
    hasNegativeStock: negativeItemCount > 0,
    negativeItemCount,
    negativeValuation,
    negativeItems: Array.isArray(negativeRows) ? negativeRows : [],
  };
}

async function reconcileAccountsReceivableAsync(conn = null) {
  const c = conn || require('../db');
  const [rows, glBalance] = await Promise.all([
    c.query(`
      SELECT ROUND(COALESCE(SUM(GrandTotal - COALESCE(AmountPaid, 0)), 0), 2) AS arBalance,
             COUNT(*) AS openInvoices
        FROM Invoices
       WHERE Status = 'Finalized'
         AND COALESCE(IsInternal, 0) = 0
         AND COALESCE(IsWarranty, 0) = 0
         AND ROUND(GrandTotal - COALESCE(AmountPaid, 0), 2) > 0
    `),
    getAccountBalanceAsync('1200', c),
  ]);
  const r = rows[0] || {};
  const arBalance = money.round2(r.arBalance ?? r.arbalance ?? 0);
  const difference = money.round2(arBalance - glBalance);
  const isReconciled = Math.abs(difference) < 0.01;
  return {
    ok: isReconciled,
    checkedAt: new Date().toISOString(),
    accountCode: '1200',
    accountName: 'Accounts Receivable',
    subledgerBalance: arBalance,
    subledgerTotal: arBalance,
    glBalance,
    glTotal: glBalance,
    difference,
    variance: difference,
    isReconciled,
    openInvoices: Number(r.openInvoices ?? r.openinvoices ?? 0),
  };
}

async function reconcileAccountsPayableAsync(conn = null) {
  const c = conn || require('../db');
  let apBalance = 0;
  let openBills = 0;
  try {
    const rows = await c.query(`
      SELECT ROUND(COALESCE(SUM(Total - COALESCE(AmountPaid, 0)), 0), 2) AS apBalance,
             COUNT(*) AS openBills
        FROM PurchaseBills
       WHERE LOWER(COALESCE(Status, '')) NOT IN ('paid', 'cancelled', 'void', 'voided')
         AND ROUND(Total - COALESCE(AmountPaid, 0), 2) > 0
    `);
    if (rows[0]) {
      apBalance = money.round2(rows[0].apBalance ?? rows[0].apbalance ?? 0);
      openBills = Number(rows[0].openBills ?? rows[0].openbills ?? 0);
    }
  } catch (_) {}

  const glBalance = await getAccountBalanceAsync('2100', c);
  const difference = money.round2(apBalance - glBalance);
  const isReconciled = Math.abs(difference) < 0.01;
  return {
    ok: isReconciled,
    checkedAt: new Date().toISOString(),
    accountCode: '2100',
    accountName: 'Accounts Payable',
    subledgerBalance: apBalance,
    subledgerTotal: apBalance,
    glBalance,
    glTotal: glBalance,
    difference,
    variance: difference,
    isReconciled,
    openBills,
  };
}

async function checkCompletenessAsync(conn = null) {
  const c = conn || require('../db');
  const [orphanedInvoices, orphanedPayments, counts] = await Promise.all([
    c.query(`
      SELECT i.InvoiceID, i.InvoiceNo, i.GrandTotal, i.InvoiceDate, i.IsInternal
        FROM Invoices i
       WHERE i.Status = 'Finalized'
         AND NOT EXISTS (
           SELECT 1 FROM JournalEntries je
            WHERE je.SourceType = 'invoice'
              AND je.SourceID = CAST(i.InvoiceID AS TEXT)
              AND je.ReversalOf IS NULL
              AND je.JournalID NOT IN (SELECT ReversalOf FROM JournalEntries WHERE ReversalOf IS NOT NULL)
         )
       ORDER BY i.InvoiceID ASC
    `),
    c.query(`
      SELECT p.PaymentID, p.InvoiceID, p.Amount, p.PaymentDate, p.Method
        FROM Payments p
        JOIN Invoices i ON i.InvoiceID = p.InvoiceID
       WHERE COALESCE(i.IsInternal, 0) = 0
         AND COALESCE(i.IsWarranty, 0) = 0
         AND p.VoidedAt IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM JournalEntries je
            WHERE je.SourceType = 'payment'
              AND je.SourceID = CAST(p.PaymentID AS TEXT)
              AND je.ReversalOf IS NULL
              AND je.JournalID NOT IN (SELECT ReversalOf FROM JournalEntries WHERE ReversalOf IS NOT NULL)
         )
       ORDER BY p.PaymentID ASC
    `),
    c.query(`
      SELECT (SELECT COUNT(*) FROM Invoices) AS invoiceCount,
             (SELECT COUNT(*) FROM JournalEntries) AS journalCount
    `).catch(() => [{ invoiceCount: 0, journalCount: 0 }]),
  ]);

  const unpostedCount = orphanedInvoices.length + orphanedPayments.length;
  const isComplete = unpostedCount === 0;
  return {
    ok: isComplete,
    checkedAt: new Date().toISOString(),
    orphanedInvoices,
    orphanedPayments,
    unpostedCount,
    unposted: [...orphanedInvoices, ...orphanedPayments],
    invoiceCount: Number((counts[0] && (counts[0].invoiceCount ?? counts[0].invoicecount)) || 0),
    journalCount: Number((counts[0] && (counts[0].journalCount ?? counts[0].journalcount)) || 0),
    isComplete,
  };
}

async function runFullReconciliationAsync(conn = null) {
  const c = conn || require('../db');
  const [inventory, accountsReceivable, accountsPayable, completeness] = await Promise.all([
    reconcileInventoryAsync(c),
    reconcileAccountsReceivableAsync(c),
    reconcileAccountsPayableAsync(c),
    checkCompletenessAsync(c),
  ]);
  const isBalanced = inventory.isReconciled && accountsReceivable.isReconciled && accountsPayable.isReconciled && completeness.isComplete;
  return {
    ok: isBalanced,
    isBalanced,
    checkedAt: new Date().toISOString(),
    timestamp: new Date().toISOString(),
    inventory,
    accountsReceivable,
    ar: accountsReceivable,
    accountsPayable,
    ap: accountsPayable,
    completeness,
  };
}

module.exports = {
  getAccountBalanceAsync,
  reconcileInventoryAsync,
  reconcileAccountsReceivableAsync,
  reconcileAccountsPayableAsync,
  checkCompletenessAsync,
  runFullReconciliationAsync,
};
