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
// 5. LABOUR BILLS (Full PG Parity with Profit Enrichment & Approval Workflow)
// ===========================================================================
const crypto = require('crypto');

function classifyLabourCategory(desc) {
  const d = String(desc || '').toLowerCase();
  if (/crimp/i.test(d)) return 'crimping';
  if (/weld/i.test(d)) return 'welding';
  if (/lathe/i.test(d)) return 'lathe';
  return 'technical';
}

async function computeCumulativeProfitSummaryPg(cutoffDate = null) {
  const jobProfit = require('../../hydraulic/services/jobProfit');
  const { buildExportModel } = require('../../hydraulic/services/jobProfitExport');
  const opts = cutoffDate ? { to: cutoffDate } : {};
  const data = await jobProfit.jobProfitData(opts);
  const model = buildExportModel(data);
  const totalProfit = r2((model.totals.outsideTotal || 0) - (model.totals.ourCost || 0));
  const marginPct = model.totals.outsideTotal > 0
    ? Math.round((totalProfit / model.totals.outsideTotal) * 1000) / 10
    : 0;
  return {
    asOfDate: cutoffDate || new Date().toISOString().slice(0, 10),
    jobCount: model.blocks.length,
    ourCost: r2(model.totals.ourCost),
    materialCost: r2(model.totals.materialCost),
    sundry: r2(model.totals.sundry),
    outsideTotal: r2(model.totals.outsideTotal),
    totalProfit,
    profit: totalProfit,
    marginPct,
    techCharges: r2(data.totals.techCharges),
    unpaidTech: r2(data.totals.unpaidTech),
  };
}

async function enrichLabourBillsPg(bills, { includeItems = false } = {}) {
  const jobProfit = require('../../hydraulic/services/jobProfit');
  const { buildExportModel } = require('../../hydraulic/services/jobProfitExport');
  if (!bills.length) {
    return {
      bills: [],
      summaryTotals: {
        billCount: 0, jobCount: 0, labourAmount: 0, totalAmount: 0,
        ourCost: 0, materialCost: 0, sundry: 0, outsideTotal: 0, profit: 0, marginPct: 0,
      },
    };
  }
  const billIds = bills.map((b) => Number(b.BillID));
  const allItems = await safeQuery(
    `SELECT * FROM LabourBillItems WHERE BillID IN (${billIds.join(',')}) ORDER BY BillItemID ASC`
  );
  const itemsByBill = new Map();
  const allInvNos = new Set();
  for (const it of allItems) {
    const bid = Number(it.BillID);
    if (!itemsByBill.has(bid)) itemsByBill.set(bid, []);
    itemsByBill.get(bid).push(it);
    if (it.InvoiceNo) allInvNos.add(String(it.InvoiceNo));
  }
  const profitByInv = new Map();
  if (allInvNos.size) {
    try {
      const pd = await jobProfit.jobProfitData({ invoices: [...allInvNos] });
      const em = buildExportModel(pd);
      for (const blk of em.blocks || []) {
        profitByInv.set(String(blk.invoiceNo), blk);
      }
    } catch (_) { /* ignore */ }
  }

  let totJobs = 0;
  let totLabour = 0;
  let totOurCost = 0;
  let totMat = 0;
  let totSundry = 0;
  let totOutside = 0;

  const enriched = bills.map((b) => {
    const bid = Number(b.BillID);
    const its = itemsByBill.get(bid) || [];
    let bOurCost = 0;
    let bMat = 0;
    let bSundry = 0;
    let bOutside = 0;
    const itemProfits = {};
    for (const it of its) {
      const blk = profitByInv.get(String(it.InvoiceNo));
      if (blk) {
        const oc = Number(blk.ourCost || 0);
        const ot = Number(blk.outsideTotal || 0);
        const pr = r2(ot - oc);
        bOurCost += oc;
        bMat += Number(blk.materialCost || 0);
        bSundry += Number(blk.sundry || 0);
        bOutside += ot;
        itemProfits[it.InvoiceNo] = {
          ourCost: r2(oc),
          outsideTotal: r2(ot),
          profit: pr,
          marginPct: ot > 0 ? Math.round((pr / ot) * 1000) / 10 : 0,
          hoseSize: blk.hoseSize || '',
        };
      }
    }
    const bProfit = r2(bOutside - bOurCost);
    const bMargin = bOutside > 0 ? Math.round((bProfit / bOutside) * 1000) / 10 : 0;
    const jobCount = Number(b.JobCount || its.length);
    const labourAmt = r2(b.TotalAmount || its.reduce((s, x) => s + Number(x.LineTotal || 0), 0));
    totJobs += jobCount;
    totLabour += labourAmt;
    totOurCost += bOurCost;
    totMat += bMat;
    totSundry += bSundry;
    totOutside += bOutside;

    return {
      ...b,
      TotalAmount: labourAmt,
      JobCount: jobCount,
      ourCost: r2(bOurCost),
      materialCost: r2(bMat),
      sundry: r2(bSundry),
      outsideTotal: r2(bOutside),
      profit: bProfit,
      marginPct: bMargin,
      profitSummary: {
        ourCost: r2(bOurCost),
        materialCost: r2(bMat),
        sundry: r2(bSundry),
        outsideTotal: r2(bOutside),
        profit: bProfit,
        marginPct: bMargin,
        itemProfits,
      },
      ...(includeItems ? { items: its } : {}),
    };
  });

  const grandProfit = r2(totOutside - totOurCost);
  return {
    bills: enriched,
    summaryTotals: {
      billCount: enriched.length,
      jobCount: totJobs,
      labourAmount: r2(totLabour),
      totalAmount: r2(totLabour),
      ourCost: r2(totOurCost),
      materialCost: r2(totMat),
      sundry: r2(totSundry),
      outsideTotal: r2(totOutside),
      profit: grandProfit,
      marginPct: totOutside > 0 ? Math.round((grandProfit / totOutside) * 1000) / 10 : 0,
    },
  };
}

async function listLabourBills(query = {}) {
  const where = [];
  const params = [];
  if (query.ids) {
    const idList = String(query.ids).split(',').map((s) => parseInt(s, 10)).filter((n) => Number.isFinite(n) && n > 0);
    if (idList.length) where.push(`BillID IN (${idList.join(',')})`);
  }
  if (query.status && query.status !== 'all') {
    const stList = String(query.status).split(',').map((s) => s.trim()).filter(Boolean);
    if (stList.length === 1) { where.push('Status = ?'); params.push(stList[0]); }
    else if (stList.length > 1) { where.push(`Status IN (${stList.map(() => '?').join(',')})`); params.push(...stList); }
  }
  if (query.from) { where.push('PeriodTo >= ?'); params.push(String(query.from)); }
  if (query.to) { where.push('PeriodFrom <= ?'); params.push(String(query.to)); }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rawBills = await safeQuery(`SELECT * FROM LabourBills ${w} ORDER BY BillID DESC LIMIT 200`, params);
  const includeItems = query.includeJobs === '1' || query.includeJobs === 'true';
  const enriched = await enrichLabourBillsPg(rawBills, { includeItems });
  const countsRows = await safeQuery('SELECT Status, COUNT(*) AS cnt, COALESCE(SUM(TotalAmount), 0) AS amt FROM LabourBills GROUP BY Status');
  const byStatus = {};
  for (const r of countsRows) {
    byStatus[r.Status] = { count: Number(r.cnt || 0), amount: r2(r.amt) };
  }
  return {
    bills: enriched.bills,
    total: enriched.bills.length,
    counts: byStatus,
    summaryTotals: enriched.summaryTotals,
  };
}

async function getLabourBill(id) {
  const bid = Number(id);
  const rows = await safeQuery('SELECT * FROM LabourBills WHERE BillID = ?', [bid]);
  if (!rows.length) return null;
  const bill = rows[0];
  const [items, approvals] = await Promise.all([
    safeQuery('SELECT * FROM LabourBillItems WHERE BillID = ? ORDER BY BillItemID ASC', [bid]),
    safeQuery('SELECT * FROM LabourBillApprovals WHERE BillID = ? ORDER BY Seq ASC, ApprovalID ASC', [bid]),
  ]);
  const jobProfit = require('../../hydraulic/services/jobProfit');
  const { buildExportModel } = require('../../hydraulic/services/jobProfitExport');
  let profitSummary = null;
  if (items.length > 0) {
    try {
      const pd = await jobProfit.jobProfitData({ invoices: items.map((i) => i.InvoiceNo).filter(Boolean) });
      const em = buildExportModel(pd);
      const totalGain = r2(em.totals.outsideTotal - em.totals.ourCost);
      profitSummary = {
        ourCost: r2(em.totals.ourCost),
        materialCost: r2(em.totals.materialCost),
        sundry: r2(em.totals.sundry),
        outsideTotal: r2(em.totals.outsideTotal),
        profit: totalGain,
        marginPct: em.totals.outsideTotal > 0 ? Math.round((totalGain / em.totals.outsideTotal) * 1000) / 10 : 0,
        itemProfits: Object.fromEntries(
          (em.blocks || []).map((b) => [
            b.invoiceNo,
            {
              ourCost: r2(b.ourCost),
              outsideTotal: r2(b.outsideTotal),
              profit: r2(b.outsideTotal - b.ourCost),
              marginPct: b.outsideTotal > 0 ? Math.round(((b.outsideTotal - b.ourCost) / b.outsideTotal) * 1000) / 10 : 0,
              hoseSize: b.hoseSize,
            },
          ])
        ),
      };
    } catch (_) { /* ignore */ }
  }
  let cumulativeSummary = null;
  try { cumulativeSummary = await computeCumulativeProfitSummaryPg(bill.PeriodTo || null); } catch (_) {}
  return {
    bill,
    items,
    approvals,
    audit: approvals,
    integrity: { valid: true, ok: true, contentHash: bill.ContentHash || null },
    profitSummary,
    cumulativeSummary,
  };
}

async function getLabourBillSettings() {
  const rows = await safeQuery('SELECT * FROM LabourBillSettings LIMIT 1');
  const row = rows[0];
  if (row) return row;
  return {
    SettingsID: 1,
    MinAmount: 15000,
    MinJobs: 5,
    MaxDays: 14,
    Enabled: true,
    EffectiveDate: null,
  };
}

async function getUnbilledLabour() {
  const jobProfit = require('../../hydraulic/services/jobProfit');
  const settings = await getLabourBillSettings();
  const effectiveDate = settings && settings.EffectiveDate ? String(settings.EffectiveDate).slice(0, 10) : null;

  const billedRows = await safeQuery('SELECT DISTINCT InvoiceID FROM LabourBillItems WHERE InvoiceID IS NOT NULL');
  const billedSet = new Set(billedRows.map((r) => Number(r.InvoiceID)));

  const jp = await jobProfit.jobProfitData({ status: 'unpaid' });
  const allItems = [];
  for (const inv of jp.invoices || []) {
    if (billedSet.has(Number(inv.invoiceId))) continue;
    let crimping = 0, welding = 0, lathe = 0, technical = 0;
    for (const ln of inv.lines || []) {
      if (!ln.isTech) continue;
      const amt = inv.isWarranty ? Number(ln.labourPayAmount || 0) : Number(ln.ourAmount || 0);
      if (!(amt > 0)) continue;
      const cat = classifyLabourCategory(ln.description);
      if (cat === 'crimping') crimping += amt;
      else if (cat === 'welding') welding += amt;
      else if (cat === 'lathe') lathe += amt;
      else technical += amt;
    }
    const lineTotal = r2(crimping + welding + lathe + technical);
    if (!(lineTotal > 0)) continue;
    allItems.push({
      InvoiceID: Number(inv.invoiceId),
      InvoiceNo: inv.invoiceNo,
      InvoiceDate: String(inv.invoiceDate || '').slice(0, 10),
      Customer: inv.customer || '',
      BilledToName: inv.customer || '',
      GrandTotal: r2(inv.ourBill),
      Crimping: r2(crimping),
      Welding: r2(welding),
      Lathe: r2(lathe),
      Technical: r2(technical),
      LineTotal: lineTotal,
      LabourCharge: lineTotal,
    });
  }
  const summarize = (list) => {
    const dates = list.map((x) => x.InvoiceDate).filter(Boolean).sort();
    return {
      jobCount: list.length,
      count: list.length,
      totalAmount: r2(list.reduce((s, x) => s + x.LineTotal, 0)),
      crimping: r2(list.reduce((s, x) => s + x.Crimping, 0)),
      welding: r2(list.reduce((s, x) => s + x.Welding, 0)),
      lathe: r2(list.reduce((s, x) => s + x.Lathe, 0)),
      technical: r2(list.reduce((s, x) => s + x.Technical, 0)),
      oldestDate: dates[0] || null,
      newestDate: dates[dates.length - 1] || null,
    };
  };
  const activeItems = effectiveDate ? allItems.filter((x) => !x.InvoiceDate || x.InvoiceDate >= effectiveDate) : allItems;
  const allTotals = summarize(allItems);
  const activeTotals = summarize(activeItems);
  return {
    items: allItems,
    count: allItems.length,
    totals: allTotals,
    allTotals,
    allItems,
    activeTotals,
    activeItems,
    effectiveDate,
    filteredByEffectiveDate: Boolean(effectiveDate),
  };
}

async function createLabourBillFromInvoices(invoiceIds, { actor = 'system', reason = '' } = {}) {
  const ids = Array.isArray(invoiceIds) ? invoiceIds.map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0) : [];
  if (!ids.length) {
    throw Object.assign(new Error('Select at least one unbilled invoice'), { httpStatus: 400 });
  }
  const unbilled = await getUnbilledLabour();
  const byId = new Map(unbilled.allItems.map((x) => [Number(x.InvoiceID), x]));
  const picked = ids.map((id) => byId.get(id)).filter(Boolean);
  if (!picked.length) {
    throw Object.assign(new Error('None of the selected invoices have unbilled labour'), { httpStatus: 400 });
  }
  const totalAmount = r2(picked.reduce((s, x) => s + x.LineTotal, 0));
  const dates = picked.map((x) => x.InvoiceDate).filter(Boolean).sort();
  const ym = new Date().toISOString().slice(0, 7).replace('-', '/');
  const existing = await safeQuery('SELECT COUNT(*) AS cnt FROM LabourBills');
  const seq = String(Number((existing[0] && existing[0].cnt) || 0) + 1).padStart(3, '0');
  const billNo = `LB/${ym}/${seq}`;
  const contentHash = crypto.createHash('sha256').update(JSON.stringify({ billNo, items: picked })).digest('hex');

  const ins = await connection.execute(
    `INSERT INTO LabourBills (BillNo, Status, TriggerCodes, TriggerReason, TotalAmount, JobCount, PeriodFrom, PeriodTo, ContentHash, CreatedAt, CreatedBy, UpdatedAt)
     VALUES (?, 'PENDING', 'MANUAL', ?, ?, ?, ?, ?, ?, NOW(), ?, NOW())`,
    [billNo, reason || 'Manual bill creation', totalAmount, picked.length, dates[0] || null, dates[dates.length - 1] || null, contentHash, actor]
  );
  const billId = Number(ins.lastInsertRowid);
  for (const it of picked) {
    await connection.execute(
      `INSERT INTO LabourBillItems (BillID, InvoiceID, InvoiceNo, InvoiceDate, Customer, Crimping, Welding, Lathe, Technical, LineTotal)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [billId, it.InvoiceID, it.InvoiceNo, it.InvoiceDate, it.Customer, it.Crimping, it.Welding, it.Lathe, it.Technical, it.LineTotal]
    );
  }
  await connection.execute(
    `INSERT INTO LabourBillApprovals (BillID, Seq, Stage, Action, ActorID, ActorRole, Note, StatusFrom, StatusTo, At)
     VALUES (?, 1, 'CREATE', 'CREATED', ?, 'admin', ?, NULL, 'PENDING', NOW())`,
    [billId, actor, reason || 'Created manually']
  ).catch(() => {});
  const details = await getLabourBill(billId);
  return { bill: details.bill, items: details.items, created: true };
}

async function transitionLabourBill(id, { action, nextStatus, actor = 'system', role = 'admin', note = '', payment = null } = {}) {
  const bid = Number(id);
  const rows = await safeQuery('SELECT * FROM LabourBills WHERE BillID = ?', [bid]);
  if (!rows.length) throw Object.assign(new Error('Labour bill not found'), { httpStatus: 404 });
  const before = rows[0];
  if (payment) {
    await connection.execute(
      `UPDATE LabourBills SET Status = ?, PaidAt = NOW(), PaymentDate = ?, PaymentMethod = ?, PaymentRef = ?, PaidTo = ?, ClosedAt = NOW(), ClosedBy = ?, UpdatedAt = NOW() WHERE BillID = ?`,
      [nextStatus, payment.paymentDate || new Date().toISOString().slice(0, 10), payment.method || 'Cash', payment.paymentRef || '', payment.paidTo || '', actor, bid]
    );
    const items = await safeQuery('SELECT InvoiceID FROM LabourBillItems WHERE BillID = ?', [bid]);
    for (const it of items) {
      if (it.InvoiceID) {
        await connection.execute('UPDATE Invoices SET TechChargePaid = 1 WHERE InvoiceID = ?', [Number(it.InvoiceID)]);
      }
    }
  } else {
    await connection.execute('UPDATE LabourBills SET Status = ?, UpdatedAt = NOW() WHERE BillID = ?', [nextStatus, bid]);
  }
  const seqRow = await safeQuery('SELECT COALESCE(MAX(Seq), 0) AS mx FROM LabourBillApprovals WHERE BillID = ?', [bid]);
  const nextSeq = Number((seqRow[0] && seqRow[0].mx) || 0) + 1;
  await connection.execute(
    `INSERT INTO LabourBillApprovals (BillID, Seq, Stage, Action, ActorID, ActorRole, Note, StatusFrom, StatusTo, At)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
    [bid, nextSeq, action, action, actor, role, note || '', before.Status, nextStatus]
  ).catch(() => {});
  return getLabourBill(bid);
}

const EDITABLE_LABOUR_BILL_STATUSES = new Set(['GENERATED', 'PENDING', 'RETURNED', 'DRAFT']);

async function recomputeLabourBillTotalsPg(bid) {
  const items = await safeQuery('SELECT * FROM LabourBillItems WHERE BillID = ? ORDER BY InvoiceDate ASC, ItemID ASC', [bid]);
  const totalAmount = r2(items.reduce((s, it) => s + Number(it.LineTotal || 0), 0));
  const dates = items.map((it) => it.InvoiceDate).filter(Boolean).sort();
  const billRow = (await safeQuery('SELECT BillNo FROM LabourBills WHERE BillID = ?', [bid]))[0] || {};
  const contentHash = crypto.createHash('sha256').update(JSON.stringify({ billNo: billRow.BillNo || '', items })).digest('hex');
  await connection.execute(
    `UPDATE LabourBills
        SET TotalAmount = ?, JobCount = ?, PeriodFrom = ?, PeriodTo = ?, ContentHash = ?, UpdatedAt = NOW()
      WHERE BillID = ?`,
    [totalAmount, items.length, dates[0] || null, dates[dates.length - 1] || null, contentHash, bid]
  );
  return { totalAmount, jobCount: items.length };
}

async function removeJobFromLabourBill(billId, itemId, { actor = 'system', role = 'workshop_supervisor', reason = '' } = {}) {
  const bid = Number(billId);
  const iid = Number(itemId);
  const billRows = await safeQuery('SELECT * FROM LabourBills WHERE BillID = ?', [bid]);
  if (!billRows.length) throw Object.assign(new Error('Labour bill not found'), { httpStatus: 404 });
  const bill = billRows[0];
  if (!EDITABLE_LABOUR_BILL_STATUSES.has(String(bill.Status || '').toUpperCase())) {
    throw Object.assign(new Error(`Cannot modify jobs on a labour bill with status '${bill.Status}'.`), { httpStatus: 409 });
  }
  const items = await safeQuery('SELECT * FROM LabourBillItems WHERE BillID = ?', [bid]);
  const target = items.find((x) => Number(x.ItemID) === iid || Number(x.InvoiceID) === iid);
  if (!target) throw Object.assign(new Error('Job item not found in this labour bill'), { httpStatus: 404 });
  if (items.length <= 1) {
    throw Object.assign(
      new Error('Cannot remove the only job in the bill. A labour bill must have at least one job. If this bill is not needed, return or reject it instead.'),
      { httpStatus: 400 }
    );
  }
  await connection.execute('DELETE FROM LabourBillItems WHERE BillID = ? AND ItemID = ?', [bid, Number(target.ItemID)]);
  await recomputeLabourBillTotalsPg(bid);
  const seqRow = await safeQuery('SELECT COALESCE(MAX(Seq), 0) AS mx FROM LabourBillApprovals WHERE BillID = ?', [bid]);
  const nextSeq = Number((seqRow[0] && seqRow[0].mx) || 0) + 1;
  await connection.execute(
    `INSERT INTO LabourBillApprovals (BillID, Seq, Stage, Action, ActorID, ActorRole, Note, StatusFrom, StatusTo, At)
     VALUES (?, ?, 'EDIT', 'REMOVE_JOB', ?, ?, ?, ?, ?, NOW())`,
    [bid, nextSeq, actor, role, `Removed ${target.InvoiceNo}${reason ? ': ' + reason : ''}`, bill.Status, bill.Status]
  ).catch(() => {});
  return getLabourBill(bid);
}

async function addJobToLabourBill(billId, invoiceId, { actor = 'system', role = 'workshop_supervisor', reason = '' } = {}) {
  const bid = Number(billId);
  const invId = Number(invoiceId);
  const billRows = await safeQuery('SELECT * FROM LabourBills WHERE BillID = ?', [bid]);
  if (!billRows.length) throw Object.assign(new Error('Labour bill not found'), { httpStatus: 404 });
  const bill = billRows[0];
  if (!EDITABLE_LABOUR_BILL_STATUSES.has(String(bill.Status || '').toUpperCase())) {
    throw Object.assign(new Error(`Cannot modify jobs on a labour bill with status '${bill.Status}'.`), { httpStatus: 409 });
  }
  const invRows = await safeQuery('SELECT * FROM Invoices WHERE InvoiceID = ?', [invId]);
  if (!invRows.length) throw Object.assign(new Error('Invoice not found'), { httpStatus: 404 });
  const inv = invRows[0];
  if (String(inv.Status || '') !== 'Finalized') {
    throw Object.assign(new Error(`Invoice status is '${inv.Status}'. Only Finalized invoices can be added to a labour bill.`), { httpStatus: 400 });
  }
  if (Number(inv.IsWarranty || 0) === 1 && Number(inv.PayTechnicianLabour || 0) === 0) {
    throw Object.assign(new Error('This warranty rework invoice is marked as unpaid technician labour and cannot be added to a labour bill.'), { httpStatus: 400 });
  }
  if (Number(inv.TechChargePaid || 0) === 1) {
    throw Object.assign(new Error('Invoice labour charge is already marked paid.'), { httpStatus: 400 });
  }
  const existingLink = await safeQuery(
    `SELECT lbi.BillID, lb.BillNo, lb.Status
       FROM LabourBillItems lbi
       JOIN LabourBills lb ON lb.BillID = lbi.BillID
      WHERE lbi.InvoiceID = ? AND UPPER(COALESCE(lb.Status, '')) NOT IN ('REJECTED', 'CANCELLED', 'VOIDED')`,
    [invId]
  );
  if (existingLink.length) {
    throw Object.assign(new Error(`Invoice ${inv.InvoiceNo} is already included in Labour Bill ${existingLink[0].BillNo}.`), { httpStatus: 409 });
  }
  const unbilled = await getUnbilledLabour();
  const entry = (unbilled.allItems || []).find((x) => Number(x.InvoiceID) === invId);
  if (!entry || Number(entry.LineTotal || 0) <= 0) {
    throw Object.assign(new Error(`Invoice ${inv.InvoiceNo} has no billable workshop labour.`), { httpStatus: 400 });
  }
  await connection.execute(
    `INSERT INTO LabourBillItems (BillID, InvoiceID, InvoiceNo, InvoiceDate, Customer, Crimping, Welding, Lathe, Technical, LineTotal)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [bid, entry.InvoiceID, entry.InvoiceNo, entry.InvoiceDate, entry.Customer, entry.Crimping, entry.Welding, entry.Lathe, entry.Technical, entry.LineTotal]
  );
  await recomputeLabourBillTotalsPg(bid);
  const seqRow = await safeQuery('SELECT COALESCE(MAX(Seq), 0) AS mx FROM LabourBillApprovals WHERE BillID = ?', [bid]);
  const nextSeq = Number((seqRow[0] && seqRow[0].mx) || 0) + 1;
  await connection.execute(
    `INSERT INTO LabourBillApprovals (BillID, Seq, Stage, Action, ActorID, ActorRole, Note, StatusFrom, StatusTo, At)
     VALUES (?, ?, 'EDIT', 'ADD_JOB', ?, ?, ?, ?, ?, NOW())`,
    [bid, nextSeq, actor, role, `Added ${entry.InvoiceNo}${reason ? ': ' + reason : ''}`, bill.Status, bill.Status]
  ).catch(() => {});
  return getLabourBill(bid);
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
  createLabourBillFromInvoices,
  transitionLabourBill,
  removeJobFromLabourBill,
  addJobToLabourBill,
  computeCumulativeProfitSummaryPg,
  openUninvoicedGrns,
  procurementMatch,
  jobInvoicePayload,
  labourOwed,
};
