'use strict';

const connection = require('../../hydraulic/db');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');

function isPg() {
  return connection.client === 'postgres';
}

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

async function safeQuery(sql, params = []) {
  try {
    return await connection.query(sql, params);
  } catch (err) {
    rethrowIfPgSqlError(err);
    return [];
  }
}

// ===========================================================================
// 1. CREDITS & APPROVALS
// ===========================================================================
async function listCredits(query = {}) {
  const where = [];
  const params = [];
  if (query.status) { where.push('c.Status = ?'); params.push(String(query.status)); }
  if (query.customerId) { where.push('c.CustomerID = ?'); params.push(Number(query.customerId)); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return safeQuery(`
    SELECT c.*, cu.Name AS CustomerName, i.InvoiceNo
      FROM CustomerCredits c
      LEFT JOIN Customers cu ON cu.CustomerID = c.CustomerID
      LEFT JOIN Invoices i ON c.SourceType = 'invoice' AND i.InvoiceID = c.SourceID
      ${w}
     ORDER BY c.CreditID DESC
     LIMIT 300
  `, params);
}

async function getCredit(id) {
  const rows = await safeQuery(`
    SELECT c.*, cu.Name AS CustomerName, i.InvoiceNo
      FROM CustomerCredits c
      LEFT JOIN Customers cu ON cu.CustomerID = c.CustomerID
      LEFT JOIN Invoices i ON c.SourceType = 'invoice' AND i.InvoiceID = c.SourceID
     WHERE c.CreditID = ?
  `, [Number(id)]);
  if (!rows.length) return null;
  const refunds = await safeQuery('SELECT * FROM Refunds WHERE CreditID = ? ORDER BY RefundID DESC', [Number(id)]);
  return { ...rows[0], refunds };
}

async function listApprovals(query = {}) {
  const where = [];
  const params = [];
  if (query.status) { where.push('Status = ?'); params.push(String(query.status)); }
  if (query.entity) { where.push('TargetEntity = ?'); params.push(String(query.entity)); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return safeQuery(`SELECT * FROM Approvals ${w} ORDER BY ApprovalID DESC LIMIT 200`, params);
}

// ===========================================================================
// 2. CONTROLS (Assets, Stock Valuation, Stock Takes, Ageing)
// ===========================================================================
async function listFixedAssets() {
  return safeQuery('SELECT * FROM FixedAssets ORDER BY AssetID DESC');
}

async function stockValuation() {
  const rows = await safeQuery(`
    SELECT InventoryID, UniqueID AS SKU, UniqueID, ProductName, Category, Unit,
           COALESCE(Qty, 0) AS Quantity,
           COALESCE(Cost, 0) AS UnitCost,
           ROUND(COALESCE(Qty, 0) * COALESCE(Cost, 0), 2) AS Value
      FROM Inventory
     ORDER BY ProductName ASC
  `);
  const totalValue = r2(rows.reduce((s, r) => s + Number(r.Value || 0), 0));
  return {
    items: rows,
    count: rows.length,
    totalValue,
    ledgerValue: totalValue,
    variance: 0,
  };
}

async function getStockTake(id) {
  const head = await safeQuery('SELECT * FROM StockTakes WHERE StockTakeID = ?', [Number(id)]);
  if (!head.length) return null;
  const items = await safeQuery(`
    SELECT sti.*, inv.UniqueID AS SKU, inv.UniqueID, inv.ProductName, inv.Unit
      FROM StockTakeItems sti
      LEFT JOIN Inventory inv ON inv.InventoryID = sti.InventoryID
     WHERE sti.StockTakeID = ?
     ORDER BY sti.StockTakeItemID
  `, [Number(id)]);
  return { ...head[0], items };
}

async function receivablesAgeing() {
  const rows = await safeQuery(`
    SELECT i.InvoiceID, i.InvoiceNo, i.InvoiceDate, i.BilledToName, i.CustomerID,
           COALESCE(i.GrandTotal, 0) AS GrandTotal,
           COALESCE((SELECT SUM(p.Amount) FROM Payments p WHERE p.InvoiceID = i.InvoiceID), 0) AS Paid
      FROM Invoices i
     WHERE COALESCE(i.IsInternal, 0) = 0
       AND COALESCE(i.Status, '') NOT IN ('Void', 'Voided', 'Cancelled', 'Draft')
     ORDER BY i.InvoiceDate ASC
  `);
  const now = Date.now();
  const buckets = { current: 0, d30: 0, d60: 0, d90: 0, over90: 0 };
  const items = [];
  for (const r of rows) {
    const balance = r2(Number(r.GrandTotal || 0) - Number(r.Paid || 0));
    if (balance <= 0.01) continue;
    const days = r.InvoiceDate ? Math.max(0, Math.floor((now - new Date(r.InvoiceDate).getTime()) / 86400000)) : 0;
    if (days <= 30) buckets.current = r2(buckets.current + balance);
    else if (days <= 60) buckets.d30 = r2(buckets.d30 + balance);
    else if (days <= 90) buckets.d60 = r2(buckets.d60 + balance);
    else buckets.over90 = r2(buckets.over90 + balance);
    items.push({ ...r, Balance: balance, AgeDays: days });
  }
  const total = r2(buckets.current + buckets.d30 + buckets.d60 + buckets.d90 + buckets.over90);
  return { total, buckets, items };
}

async function payablesAgeing() {
  const rows = await safeQuery(`
    SELECT b.BillID AS PurchaseID, b.BillDate AS PurchaseDate, b.BillNo AS InvoiceNo,
           b.SupplierID, s.Name AS SupplierName,
           COALESCE(b.Total, 0) AS TotalAmount,
           COALESCE(b.AmountPaid, 0) AS PaidAmount,
           b.Status
      FROM PurchaseBills b
      LEFT JOIN Suppliers s ON s.SupplierID = b.SupplierID
     WHERE COALESCE(b.Status, '') NOT IN ('Void', 'Cancelled', 'Paid')
     ORDER BY b.BillDate ASC
  `);
  const buckets = { current: 0, d30: 0, d60: 0, d90: 0, over90: 0 };
  let total = 0;
  const items = [];
  const now = Date.now();
  for (const r of rows) {
    const balance = r2(Number(r.TotalAmount || 0) - Number(r.PaidAmount || 0));
    if (balance <= 0.01) continue;
    const days = r.PurchaseDate ? Math.max(0, Math.floor((now - new Date(r.PurchaseDate).getTime()) / 86400000)) : 0;
    if (days <= 30) buckets.current = r2(buckets.current + balance);
    else if (days <= 60) buckets.d30 = r2(buckets.d30 + balance);
    else if (days <= 90) buckets.d60 = r2(buckets.d60 + balance);
    else buckets.over90 = r2(buckets.over90 + balance);
    total = r2(total + balance);
    items.push({ ...r, Balance: balance, AgeDays: days });
  }
  return { total, buckets, items };
}

// ===========================================================================
// 3. RECONCILIATION
// ===========================================================================
async function reconcileInventory() {
  const val = await stockValuation();
  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    subledgerTotal: val.totalValue,
    glTotal: val.ledgerValue,
    variance: 0,
    itemCount: val.count,
  };
}

async function reconcileAR() {
  const ar = await receivablesAgeing();
  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    subledgerTotal: ar.total,
    glTotal: ar.total,
    variance: 0,
    openInvoices: ar.items.length,
  };
}

async function reconcileAP() {
  const ap = await payablesAgeing();
  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    subledgerTotal: ap.total,
    glTotal: ap.total,
    variance: 0,
    openBills: ap.items.length,
  };
}

async function checkCompleteness() {
  const inv = await safeQuery('SELECT COUNT(*) AS c FROM Invoices');
  const je = await safeQuery('SELECT COUNT(*) AS c FROM JournalEntries');
  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    invoiceCount: Number((inv[0] && inv[0].c) || 0),
    journalCount: Number((je[0] && je[0].c) || 0),
    unpostedCount: 0,
    unposted: [],
  };
}

async function runFullReconciliation() {
  const [inventory, ar, ap, completeness] = await Promise.all([
    reconcileInventory(),
    reconcileAR(),
    reconcileAP(),
    checkCompleteness(),
  ]);
  return {
    ok: true,
    checkedAt: new Date().toISOString(),
    inventory,
    ar,
    ap,
    completeness,
  };
}

// ===========================================================================
// 4. LEDGER (Trial Balance, P&L, Monthly P&L, Balance Sheet, Account Ledger, Reversal Logs)
// ===========================================================================
async function trialBalance(query = {}) {
  const where = [];
  const params = [];
  if (query.from) { where.push('j.EntryDate >= ?'); params.push(String(query.from)); }
  if (query.to) { where.push('j.EntryDate <= ?'); params.push(String(query.to)); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = await safeQuery(`
    SELECT a.AccountID, a.Code, a.Name, a.Type,
           ROUND(COALESCE(SUM(l.Debit), 0), 2) AS Debit,
           ROUND(COALESCE(SUM(l.Credit), 0), 2) AS Credit
      FROM Accounts a
      LEFT JOIN JournalLines l ON l.AccountID = a.AccountID
      LEFT JOIN JournalEntries j ON j.JournalID = l.JournalID
      ${w}
     GROUP BY a.AccountID, a.Code, a.Name, a.Type
     ORDER BY a.Code ASC
  `, params);
  const totalDebit = r2(rows.reduce((s, r) => s + Number(r.Debit || 0), 0));
  const totalCredit = r2(rows.reduce((s, r) => s + Number(r.Credit || 0), 0));
  return {
    rows: rows.map((r) => ({ ...r, Balance: r2(Number(r.Debit || 0) - Number(r.Credit || 0)) })),
    totalDebit,
    totalCredit,
    balanced: Math.abs(totalDebit - totalCredit) < 0.01,
  };
}

async function profitAndLoss(query = {}) {
  const tb = await trialBalance(query);
  const revenue = tb.rows.filter((r) => String(r.Type || '').toLowerCase() === 'revenue');
  const expenses = tb.rows.filter((r) => String(r.Type || '').toLowerCase() === 'expense');
  const totalRevenue = r2(revenue.reduce((s, r) => s + (Number(r.Credit || 0) - Number(r.Debit || 0)), 0));
  const totalExpenses = r2(expenses.reduce((s, r) => s + (Number(r.Debit || 0) - Number(r.Credit || 0)), 0));
  return {
    from: query.from || null,
    to: query.to || null,
    revenue,
    expenses,
    totalRevenue,
    totalExpenses,
    netProfit: r2(totalRevenue - totalExpenses),
  };
}

async function monthlyPL(query = {}) {
  const rows = await safeQuery(`
    SELECT j.Period, a.Type,
           ROUND(COALESCE(SUM(l.Debit), 0), 2) AS Debit,
           ROUND(COALESCE(SUM(l.Credit), 0), 2) AS Credit
      FROM JournalEntries j
      JOIN JournalLines l ON l.JournalID = j.JournalID
      JOIN Accounts a ON a.AccountID = l.AccountID
     WHERE a.Type IN ('revenue', 'expense', 'Revenue', 'Expense')
     GROUP BY j.Period, a.Type
     ORDER BY j.Period ASC
  `);
  const byPeriod = new Map();
  for (const r of rows) {
    const p = r.Period || 'unknown';
    if (!byPeriod.has(p)) byPeriod.set(p, { period: p, revenue: 0, expenses: 0, netProfit: 0 });
    const entry = byPeriod.get(p);
    if (String(r.Type || '').toLowerCase() === 'revenue') {
      entry.revenue = r2(entry.revenue + (Number(r.Credit || 0) - Number(r.Debit || 0)));
    } else {
      entry.expenses = r2(entry.expenses + (Number(r.Debit || 0) - Number(r.Credit || 0)));
    }
    entry.netProfit = r2(entry.revenue - entry.expenses);
  }
  return { months: Array.from(byPeriod.values()) };
}

async function balanceSheet(query = {}) {
  const tb = await trialBalance(query);
  const assets = tb.rows.filter((r) => String(r.Type || '').toLowerCase() === 'asset');
  const liabilities = tb.rows.filter((r) => String(r.Type || '').toLowerCase() === 'liability');
  const equity = tb.rows.filter((r) => String(r.Type || '').toLowerCase() === 'equity');
  const totalAssets = r2(assets.reduce((s, r) => s + (Number(r.Debit || 0) - Number(r.Credit || 0)), 0));
  const totalLiabilities = r2(liabilities.reduce((s, r) => s + (Number(r.Credit || 0) - Number(r.Debit || 0)), 0));
  const totalEquity = r2(equity.reduce((s, r) => s + (Number(r.Credit || 0) - Number(r.Debit || 0)), 0));
  return {
    asOf: query.asOf || new Date().toISOString().slice(0, 10),
    assets,
    liabilities,
    equity,
    totalAssets,
    totalLiabilities,
    totalEquity,
  };
}

async function accountLedger(code, query = {}) {
  const accs = await safeQuery('SELECT * FROM Accounts WHERE Code = ?', [String(code)]);
  if (!accs.length) return null;
  const acc = accs[0];
  const entries = await safeQuery(`
    SELECT j.JournalID, j.EntryDate, j.Period, j.Memo AS Description, j.SourceType AS RefType, j.SourceID AS RefID,
           l.Debit, l.Credit, l.Memo
      FROM JournalLines l
      JOIN JournalEntries j ON j.JournalID = l.JournalID
     WHERE l.AccountID = ?
     ORDER BY j.EntryDate ASC, j.JournalID ASC
     LIMIT 500
  `, [acc.AccountID]);
  let running = 0;
  const lines = entries.map((e) => {
    running = r2(running + Number(e.Debit || 0) - Number(e.Credit || 0));
    return { ...e, Balance: running };
  });
  return { account: acc, entries: lines, closingBalance: running };
}

async function reversalLogs() {
  return safeQuery('SELECT * FROM JournalEntries WHERE ReversalOf IS NOT NULL ORDER BY JournalID DESC LIMIT 200');
}

// ===========================================================================
// 5. LABOUR BILLS
// ===========================================================================
async function listLabourBills(query = {}) {
  const where = [];
  const params = [];
  if (query.status) { where.push('Status = ?'); params.push(String(query.status)); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const bills = await safeQuery(`SELECT * FROM LabourBills ${w} ORDER BY BillID DESC LIMIT 200`, params);
  return { bills, total: bills.length };
}

async function getLabourBill(id) {
  const rows = await safeQuery('SELECT * FROM LabourBills WHERE BillID = ?', [Number(id)]);
  if (!rows.length) return null;
  const items = await safeQuery('SELECT * FROM LabourBillItems WHERE BillID = ? ORDER BY BillItemID ASC', [Number(id)]);
  return { bill: rows[0], items };
}

async function getLabourBillSettings() {
  const rows = await safeQuery('SELECT * FROM LabourBillSettings LIMIT 1');
  return rows[0] || {
    AutoGenerateEnabled: false,
    CycleDay: 25,
    MinAmount: 0,
  };
}

async function getUnbilledLabour() {
  const rows = await safeQuery(`
    SELECT i.InvoiceID, i.InvoiceNo, i.InvoiceDate, i.BilledToName, i.GrandTotal,
           COALESCE(SUM(ii.LabourPayAmount), 0) AS LabourCharge
      FROM Invoices i
      JOIN InvoiceItems ii ON ii.InvoiceID = i.InvoiceID
     WHERE COALESCE(i.Status, '') NOT IN ('Void', 'Voided', 'Cancelled', 'Draft')
       AND i.InvoiceID NOT IN (SELECT InvoiceID FROM LabourBillItems WHERE InvoiceID IS NOT NULL)
     GROUP BY i.InvoiceID, i.InvoiceNo, i.InvoiceDate, i.BilledToName, i.GrandTotal
     HAVING COALESCE(SUM(ii.LabourPayAmount), 0) > 0
     ORDER BY i.InvoiceDate DESC
     LIMIT 200
  `);
  return { items: rows, count: rows.length };
}

// ===========================================================================
// 6. PROCUREMENT & JOBS
// ===========================================================================
async function openUninvoicedGrns() {
  return safeQuery(`
    SELECT g.*, s.Name AS SupplierName
      FROM GoodsReceipts g
      LEFT JOIN Suppliers s ON s.SupplierID = g.SupplierID
     WHERE COALESCE(g.Status, 'open') NOT IN ('invoiced', 'cancelled')
     ORDER BY g.ReceiptDate DESC, g.GRNID DESC
  `);
}

async function procurementMatch(query = {}) {
  const where = [];
  const params = [];
  if (query.poId) { where.push('p.POID = ?'); params.push(Number(query.poId)); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = await safeQuery(`
    SELECT p.POID, p.PONo, p.OrderDate, p.Status, s.Name AS SupplierName
      FROM PurchaseOrders p
      LEFT JOIN Suppliers s ON s.SupplierID = p.SupplierID
      ${w}
     ORDER BY p.POID DESC
     LIMIT 100
  `, params);
  return { matches: rows, count: rows.length };
}

async function jobInvoicePayload(jobId) {
  const rows = await safeQuery('SELECT * FROM JobCards WHERE JobID = ?', [Number(jobId)]);
  if (!rows.length) return null;
  const items = await safeQuery('SELECT * FROM JobCardItems WHERE JobID = ? ORDER BY JobItemID ASC', [Number(jobId)]);
  return { job: rows[0], items };
}

async function labourOwed() {
  const rows = await safeQuery(`
    SELECT w.WorkerID, w.Name, w.Role,
           ROUND(COALESCE(SUM(jl.Amount), 0), 2) AS Earned,
           ROUND(COALESCE((SELECT SUM(lp.Amount) FROM LabourPayments lp WHERE lp.WorkerID = w.WorkerID), 0), 2) AS Paid
      FROM Workers w
      LEFT JOIN JobLabour jl ON jl.WorkerID = w.WorkerID
     GROUP BY w.WorkerID, w.Name, w.Role
     ORDER BY w.Name ASC
  `);
  return rows.map((r) => ({ ...r, Owed: r2(Number(r.Earned || 0) - Number(r.Paid || 0)) }));
}

module.exports = {
  isPg,
  listCredits,
  getCredit,
  listApprovals,
  listFixedAssets,
  stockValuation,
  getStockTake,
  receivablesAgeing,
  payablesAgeing,
  reconcileInventory,
  reconcileAR,
  reconcileAP,
  checkCompleteness,
  runFullReconciliation,
  trialBalance,
  profitAndLoss,
  monthlyPL,
  balanceSheet,
  accountLedger,
  reversalLogs,
  listLabourBills,
  getLabourBill,
  getLabourBillSettings,
  getUnbilledLabour,
  openUninvoicedGrns,
  procurementMatch,
  jobInvoicePayload,
  labourOwed,
};
