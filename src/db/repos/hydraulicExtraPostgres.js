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
  const controls = require('../../hydraulic/services/controls');
  return controls.stockValuationAsync();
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
           COALESCE((SELECT SUM(p.Amount) FROM Payments p WHERE p.InvoiceID = i.InvoiceID AND p.VoidedAt IS NULL), 0) AS Paid
      FROM Invoices i
     WHERE COALESCE(i.IsInternal, 0) = 0
       AND COALESCE(i.IsWarranty, 0) = 0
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
// 3. RECONCILIATION (Real GL vs Subledger checks — zero fake zero-variance stubs)
// ===========================================================================
async function reconcileInventory() {
  const reconciliation = require('../../hydraulic/services/reconciliation');
  return reconciliation.reconcileInventoryAsync();
}

async function reconcileAR() {
  const reconciliation = require('../../hydraulic/services/reconciliation');
  return reconciliation.reconcileAccountsReceivableAsync();
}

async function reconcileAP() {
  const reconciliation = require('../../hydraulic/services/reconciliation');
  return reconciliation.reconcileAccountsPayableAsync();
}

async function checkCompleteness() {
  const reconciliation = require('../../hydraulic/services/reconciliation');
  return reconciliation.checkCompletenessAsync();
}

async function runFullReconciliation() {
  const reconciliation = require('../../hydraulic/services/reconciliation');
  return reconciliation.runFullReconciliationAsync();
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
  const cleanCutoff = (cutoffDate && /^\d{4}-\d{2}-\d{2}/.test(String(cutoffDate).trim()))
    ? String(cutoffDate).trim().slice(0, 10)
    : null;

  const whereClause = cleanCutoff ? 'WHERE LEFT(CAST(i.InvoiceDate AS TEXT), 10) <= ?' : '';
  const params = cleanCutoff ? [cleanCutoff] : [];
  const invRows = await safeQuery(`
    SELECT i.InvoiceID,
           i.InvoiceNo,
           LEFT(CAST(i.InvoiceDate AS TEXT), 10) AS InvDate,
           UPPER(COALESCE(i.Status, '')) AS StatusUpper,
           COALESCE(i.TechChargePaid, 0) AS TechChargePaid,
           COALESCE(i.IsWarranty, 0) AS IsWarranty,
           UPPER(COALESCE(i.WarrantyFaultType, '')) AS WarrantyFaultType,
           CASE WHEN EXISTS (
             SELECT 1 FROM LabourBillItems lbi WHERE lbi.InvoiceID = i.InvoiceID
           ) THEN 1 ELSE 0 END AS InLabourBill
      FROM Invoices i
      ${whereClause}
     ORDER BY LEFT(CAST(i.InvoiceDate AS TEXT), 10) ASC, i.InvoiceID ASC
  `, params);

  const totalInvoicesIssued = invRows.length;
  let finalizedJobs = 0;
  let cancelledInvoices = 0;
  let revisedInvoices = 0;
  let otherNonFinalized = 0;
  let inLabourBillsCount = 0;
  let priorPaidCount = 0;
  let unbilledFinalizedCount = 0;
  let warrantyJobsCount = 0;
  let warrantyMaterialFaultCount = 0;
  let warrantyWorkmanshipFaultCount = 0;

  const finalizedInvoiceNos = [];
  const inBillsIdSet = new Set();
  const warrantyIdSet = new Set();
  let firstFinalDate = null;
  let lastFinalDate = null;
  let firstFinalNo = null;
  let lastFinalNo = null;

  for (const r of invRows) {
    const statusU = String(r.StatusUpper || r.statusupper || '').toUpperCase();
    const invDate = r.InvDate || r.invdate || null;
    const invId = Number(r.InvoiceID);
    const isWarr = Number(r.IsWarranty || 0) === 1;
    const fault = String(r.WarrantyFaultType || '').toUpperCase();
    const inBill = Number(r.InLabourBill || r.inlabourbill || 0) === 1;
    const techPaid = Number(r.TechChargePaid || 0) === 1;

    if (statusU === 'FINALIZED') {
      finalizedJobs += 1;
      finalizedInvoiceNos.push(r.InvoiceNo);
      if (!firstFinalDate) {
        firstFinalDate = invDate;
        firstFinalNo = r.InvoiceNo;
      }
      lastFinalDate = invDate;
      lastFinalNo = r.InvoiceNo;

      if (isWarr) {
        warrantyJobsCount += 1;
        warrantyIdSet.add(invId);
        if (fault === 'MATERIAL_FAULT') warrantyMaterialFaultCount += 1;
        else if (fault === 'CRIMPING_FAULT' || fault === 'WELDING_LATHE_FAULT') warrantyWorkmanshipFaultCount += 1;
      }

      if (inBill) {
        inLabourBillsCount += 1;
        inBillsIdSet.add(invId);
      } else if (techPaid) {
        priorPaidCount += 1;
      } else {
        unbilledFinalizedCount += 1;
      }
    } else if (statusU === 'CANCELLED') {
      cancelledInvoices += 1;
    } else if (statusU === 'REVISED') {
      revisedInvoices += 1;
    } else {
      otherNonFinalized += 1;
    }
  }

  const firstInvoiceDate = firstFinalDate || (invRows[0] ? (invRows[0].InvDate || invRows[0].invdate) : null);
  const lastInvoiceDate = lastFinalDate || (invRows.length ? (invRows[invRows.length - 1].InvDate || invRows[invRows.length - 1].invdate) : null);
  const firstInvoiceNo = firstFinalNo || (invRows[0] ? invRows[0].InvoiceNo : null);
  const lastInvoiceNo = lastFinalNo || (invRows.length ? invRows[invRows.length - 1].InvoiceNo : null);

  let ourCost = 0;
  let materialCost = 0;
  let sundry = 0;
  let outsideTotal = 0;
  let sourcingProfit = 0;
  let sourcingMarginPct = 0;
  let netBilledRevenue = 0;
  let directStockCost = 0;
  let billedGrossProfit = 0;
  let billedMarginPct = 0;
  let totalLabourCharges = 0;
  let labourBillsTotal = 0;
  let priorPaidLabour = 0;
  let unbilledLabour = 0;
  let warrantyTotalCost = 0;
  let warrantyPayableLabour = 0;

  if (finalizedInvoiceNos.length > 0) {
    try {
      const profitData = await jobProfit.jobProfitData({ invoices: finalizedInvoiceNos });
      const exportModel = buildExportModel(profitData);

      ourCost = r2(exportModel.totals.ourCost || 0);
      materialCost = r2(exportModel.totals.materialCost || 0);
      sundry = r2(exportModel.totals.sundry || 0);
      outsideTotal = r2(exportModel.totals.outsideTotal || 0);
      sourcingProfit = r2(outsideTotal - ourCost);
      sourcingMarginPct = outsideTotal > 0 ? Math.round((sourcingProfit / outsideTotal) * 1000) / 10 : 0;

      netBilledRevenue = r2(exportModel.totals.invoiceTotal || (profitData.totals && profitData.totals.ourPrice) || 0);
      directStockCost = r2((profitData.totals && profitData.totals.ourCost) || 0);
      billedGrossProfit = r2(
        profitData.totals && profitData.totals.grossProfit != null
          ? profitData.totals.grossProfit
          : (netBilledRevenue - directStockCost)
      );
      billedMarginPct = netBilledRevenue > 0 ? Math.round((billedGrossProfit / netBilledRevenue) * 1000) / 10 : 0;

      totalLabourCharges = r2((profitData.totals && profitData.totals.techCharges) || exportModel.totals.techCharges || 0);
      for (const blk of (exportModel.blocks || [])) {
        if (blk && blk.isWarranty) {
          warrantyTotalCost = r2(warrantyTotalCost + Number(blk.ourCost || 0));
        }
      }
      for (const inv of (profitData.invoices || [])) {
        const tc = Number(inv.techCharges || 0);
        const iid = Number(inv.invoiceId);
        if (warrantyIdSet.has(iid)) warrantyPayableLabour = r2(warrantyPayableLabour + tc);
        if (inBillsIdSet.has(iid)) labourBillsTotal = r2(labourBillsTotal + tc);
        else if (inv.techPaid) priorPaidLabour = r2(priorPaidLabour + tc);
        else unbilledLabour = r2(unbilledLabour + tc);
      }
    } catch (err) {
      console.warn('[hydraulicExtraPostgres] Failed to compute cumulative profit summary:', err.message);
    }
  }

  return {
    cutoffDate: cleanCutoff,
    asOfDate: cleanCutoff || new Date().toISOString().slice(0, 10),
    firstInvoiceDate,
    lastInvoiceDate,
    firstInvoiceNo,
    lastInvoiceNo,
    totalInvoicesIssued,
    finalizedJobs,
    jobCount: finalizedJobs,
    cancelledInvoices,
    revisedInvoices,
    otherNonFinalized,
    inLabourBillsCount,
    priorPaidCount,
    unbilledFinalizedCount,
    warrantyJobsCount,
    warrantyMaterialFaultCount,
    warrantyWorkmanshipFaultCount,
    warrantyTotalCost,
    warrantyPayableLabour,
    ourCost,
    materialCost,
    sundry,
    outsideTotal,
    sourcingProfit,
    sourcingMarginPct,
    totalProfit: sourcingProfit,
    profit: sourcingProfit,
    marginPct: sourcingMarginPct,
    netBilledRevenue,
    directStockCost,
    billedGrossProfit,
    billedMarginPct,
    totalLabourCharges,
    techCharges: totalLabourCharges,
    labourBillsTotal,
    priorPaidLabour,
    unbilledLabour,
    unpaidTech: unbilledLabour,
  };
}

async function enrichLabourBillsPg(bills, { includeItems = false } = {}) {
  const jobProfit = require('../../hydraulic/services/jobProfit');
  const { buildExportModel } = require('../../hydraulic/services/jobProfitExport');
  if (!bills.length) {
    return {
      bills: [],
      summaryTotals: {
        billCount: 0, jobCount: 0, totalJobs: 0, analyzedJobs: 0,
        labourAmount: 0, totalAmount: 0, totalLabour: 0,
        crimpingTotal: 0, weldingTotal: 0, latheTotal: 0, weldingLatheTotal: 0, techTotal: 0,
        ourCost: 0, materialCost: 0, sundry: 0, sundryCost: 0, outsideTotal: 0,
        profit: 0, totalProfit: 0, marginPct: 0,
      },
    };
  }
  const billIds = bills.map((b) => Number(b.BillID));
  const allItems = await safeQuery(`
    SELECT lbi.*,
           COALESCE(i.IsInternal, 0) AS IsInternal,
           COALESCE(i.IsWarranty, 0) AS IsWarranty,
           i.WarrantyFaultType
      FROM LabourBillItems lbi
      LEFT JOIN Invoices i ON i.InvoiceID = lbi.InvoiceID
     WHERE lbi.BillID IN (${billIds.join(',')})
     ORDER BY lbi.InvoiceDate ASC, lbi.BillItemID ASC
  `);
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
  let totAnalyzedJobs = 0;
  let totLabour = 0;
  let totCrimping = 0;
  let totWelding = 0;
  let totLathe = 0;
  let totTech = 0;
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
    let bCrimping = 0;
    let bWelding = 0;
    let bLathe = 0;
    let bTech = 0;
    let bAnalyzed = 0;
    const itemProfits = {};
    const mappedItems = [];

    for (const it of its) {
      bCrimping += Number(it.Crimping || 0);
      bWelding += Number(it.Welding || 0);
      bLathe += Number(it.Lathe || 0);
      bTech += Number(it.Technical || 0);

      const blk = profitByInv.get(String(it.InvoiceNo));
      let iOurCost = 0;
      let iOutside = 0;
      let iProfit = 0;
      let iMargin = 0;
      let iHoseSize = '';
      if (blk) {
        bAnalyzed += 1;
        iOurCost = r2(blk.ourCost || 0);
        iOutside = r2(blk.outsideTotal || 0);
        iProfit = r2(iOutside - iOurCost);
        iMargin = iOutside > 0 ? Math.round((iProfit / iOutside) * 1000) / 10 : 0;
        iHoseSize = blk.hoseSize || '';
        bOurCost += iOurCost;
        bMat += Number(blk.materialCost || 0);
        bSundry += Number(blk.sundry || 0);
        bOutside += iOutside;
        itemProfits[it.InvoiceNo] = {
          ourCost: iOurCost,
          outsideTotal: iOutside,
          profit: iProfit,
          marginPct: iMargin,
          hoseSize: iHoseSize,
        };
      }
      if (includeItems) {
        mappedItems.push({
          ...it,
          IsInternal: Number(it.IsInternal || 0) === 1,
          IsWarranty: Number(it.IsWarranty || 0) === 1,
          OurCost: iOurCost,
          OutsideTotal: iOutside,
          SourcingProfit: iProfit,
          GrossMarginPct: iMargin,
          HoseSize: iHoseSize,
        });
      }
    }

    bCrimping = r2(bCrimping);
    bWelding = r2(bWelding);
    bLathe = r2(bLathe);
    bTech = r2(bTech);
    bOurCost = r2(bOurCost);
    bMat = r2(bMat);
    bSundry = r2(bSundry);
    bOutside = r2(bOutside);
    const bProfit = r2(bOutside - bOurCost);
    const bMargin = bOutside > 0 ? Math.round((bProfit / bOutside) * 1000) / 10 : 0;
    const jobCount = Number(b.JobCount || its.length);
    const labourAmt = r2(b.TotalAmount || its.reduce((s, x) => s + Number(x.LineTotal || 0), 0));

    totJobs += jobCount;
    totAnalyzedJobs += bAnalyzed;
    totLabour = r2(totLabour + labourAmt);
    totCrimping = r2(totCrimping + bCrimping);
    totWelding = r2(totWelding + bWelding);
    totLathe = r2(totLathe + bLathe);
    totTech = r2(totTech + bTech);
    totOurCost = r2(totOurCost + bOurCost);
    totMat = r2(totMat + bMat);
    totSundry = r2(totSundry + bSundry);
    totOutside = r2(totOutside + bOutside);

    return {
      ...b,
      TotalAmount: labourAmt,
      JobCount: jobCount,
      CrimpingTotal: bCrimping,
      WeldingTotal: bWelding,
      LatheTotal: bLathe,
      TechTotal: bTech,
      OurCost: bOurCost,
      MaterialCost: bMat,
      SundryCost: bSundry,
      OutsideTotal: bOutside,
      SourcingProfit: bProfit,
      GrossMarginPct: bMargin,
      AnalyzedJobCount: bAnalyzed,
      ourCost: bOurCost,
      materialCost: bMat,
      sundry: bSundry,
      outsideTotal: bOutside,
      profit: bProfit,
      marginPct: bMargin,
      profitSummary: {
        ourCost: bOurCost,
        materialCost: bMat,
        sundry: bSundry,
        outsideTotal: bOutside,
        profit: bProfit,
        marginPct: bMargin,
        itemProfits,
      },
      ...(includeItems ? { Items: mappedItems, items: mappedItems } : {}),
    };
  });

  const grandProfit = r2(totOutside - totOurCost);
  const grandMargin = totOutside > 0 ? Math.round((grandProfit / totOutside) * 1000) / 10 : 0;
  return {
    bills: enriched,
    summaryTotals: {
      billCount: enriched.length,
      jobCount: totJobs,
      totalJobs: totJobs,
      analyzedJobs: totAnalyzedJobs,
      labourAmount: totLabour,
      totalAmount: totLabour,
      totalLabour: totLabour,
      crimpingTotal: totCrimping,
      weldingTotal: totWelding,
      latheTotal: totLathe,
      weldingLatheTotal: r2(totWelding + totLathe),
      techTotal: totTech,
      ourCost: totOurCost,
      materialCost: totMat,
      sundry: totSundry,
      sundryCost: totSundry,
      outsideTotal: totOutside,
      profit: grandProfit,
      totalProfit: grandProfit,
      marginPct: grandMargin,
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
  const integrity = await verifyLabourBillIntegrityPg(bid);
  return {
    bill,
    items,
    approvals,
    audit: approvals,
    integrity: { ...integrity, ok: Boolean(integrity.valid), contentHash: bill.ContentHash || null },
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

const VALID_LABOUR_BILL_STATUSES = new Set(['GENERATED', 'CERTIFIED', 'OM_APPROVED', 'HO_APPROVED', 'RETURNED', 'CLOSED']);
const GENESIS_PREV_HASH = '0'.repeat(64);

function normalizeLabourBillStatus(status) {
  const s = String(status || '').trim().toUpperCase();
  if (s === 'PENDING' || s === 'DRAFT') return 'GENERATED';
  if (s === 'REJECTED') return 'RETURNED';
  if (s === 'PAID') return 'CLOSED';
  if (!VALID_LABOUR_BILL_STATUSES.has(s)) {
    throw Object.assign(new Error(`Invalid labour bill status: '${status}'`), { httpStatus: 400 });
  }
  return s;
}

function computeLabourBillContentHash(items, totals) {
  const sorted = [...(items || [])].sort((a, b) => Number(a.InvoiceID) - Number(b.InvoiceID));
  const canon = JSON.stringify({
    items: sorted.map((i) => ({
      invId: Number(i.InvoiceID),
      invNo: i.InvoiceNo,
      crimp: r2(i.Crimping || 0),
      weld: r2(i.Welding || 0),
      lathe: r2(i.Lathe || 0),
      tech: r2(i.Technical || 0),
      tot: r2(i.LineTotal || 0),
    })),
    total: r2(totals && totals.totalAmount != null ? totals.totalAmount : sorted.reduce((s, x) => s + Number(x.LineTotal || 0), 0)),
    count: totals && totals.jobCount != null ? Number(totals.jobCount) : sorted.length,
  });
  return crypto.createHash('sha256').update(canon, 'utf8').digest('hex');
}

function computeApprovalRecordHash(prevHash, seq, stage, action, actorId, actorRole, statusFrom, statusTo, at, signedHash, note) {
  const payload = `${prevHash}:${seq}:${stage}:${action}:${actorId}:${actorRole || ''}:${statusFrom || ''}:${statusTo || ''}:${at}:${signedHash}:${note || ''}`;
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

function nextLabourBillNoFromExisting(existingBillNos, nowDate = new Date()) {
  const ym = nowDate.toISOString().slice(0, 7).replace('-', '/');
  const prefix = `LB/${ym}/`;
  let maxSeq = 0;
  for (const raw of (existingBillNos || [])) {
    const s = String(raw || '');
    if (!s.startsWith(prefix)) continue;
    const n = parseInt(s.slice(prefix.length), 10);
    if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
  }
  return `${prefix}${String(maxSeq + 1).padStart(3, '0')}`;
}

function atCandidatesForHash(atVal) {
  if (atVal instanceof Date && !Number.isNaN(atVal.getTime())) {
    const iso = atVal.toISOString();
    return [iso, iso.slice(0, 19).replace('T', ' ')];
  }
  const str = String(atVal || '');
  const out = [str];
  if (str.includes('T') && str.length >= 19) {
    out.push(str.slice(0, 19).replace('T', ' '));
  }
  return out;
}

/**
 * Cryptographically verify a Labour Bill on PostgreSQL:
 *  1. Recomputes SHA-256 ContentHash over itemized LabourBillItems & totals.
 *  2. Walks LabourBillApprovals in Seq order, verifying PrevHash linkage & RecordHash.
 *  3. If Status === 'CLOSED', decrypts AES-256-GCM SealedBlob and verifies SealHash.
 */
async function verifyLabourBillIntegrityPg(billId, tx = null) {
  const conn = tx || connection;
  const bid = Number(billId);
  const billRows = await conn.query('SELECT * FROM LabourBills WHERE BillID = ?', [bid]);
  const bill = billRows[0];
  if (!bill) return { valid: false, error: 'Bill not found' };

  const items = await conn.query(
    'SELECT * FROM LabourBillItems WHERE BillID = ? ORDER BY InvoiceDate ASC, InvoiceID ASC',
    [bid]
  );
  const approvals = await conn.query(
    'SELECT * FROM LabourBillApprovals WHERE BillID = ? ORDER BY Seq ASC, ApprovalID ASC',
    [bid]
  );

  // 1. Content hash check
  const currentContentHash = computeLabourBillContentHash(items, {
    totalAmount: Number(bill.TotalAmount || 0),
    jobCount: Number(bill.JobCount || 0),
  });
  if (currentContentHash !== bill.ContentHash) {
    return {
      valid: false,
      error: 'Content hash mismatch: bill items or totals have been modified outside system controls.',
    };
  }

  // 2. Hash-chain verification over LabourBillApprovals
  let prev = GENESIS_PREV_HASH;
  for (let i = 0; i < approvals.length; i++) {
    const a = approvals[i];
    const seq = Number(a.Seq);
    if (seq !== i + 1) {
      return { valid: false, error: `Chain sequence gap at index ${i + 1}: found Seq ${seq}.` };
    }
    if (a.PrevHash !== prev) {
      return { valid: false, error: `Chain broken at sequence ${seq}: PrevHash does not match previous record.` };
    }
    const candidates = atCandidatesForHash(a.At);
    const matched = candidates.some((atStr) => {
      const expected = computeApprovalRecordHash(
        a.PrevHash, seq, a.Stage, a.Action, a.ActorID, a.ActorRole,
        a.StatusFrom, a.StatusTo, atStr, a.SignedHash, a.Note
      );
      return a.RecordHash === expected;
    });
    if (!matched) {
      return { valid: false, error: `Tampering detected at sequence ${seq}: RecordHash invalid.` };
    }
    prev = a.RecordHash;
  }

  // 3. Sealed AES-256-GCM verification for CLOSED bills
  if (bill.Status === 'CLOSED') {
    if (!bill.SealedBlob || !bill.SealIV || !bill.SealTag || !bill.SealHash) {
      return { valid: false, error: 'Closed bill is missing required cryptographic seal fields.' };
    }
    try {
      const { decryptSealedPayload } = require('../../hydraulic/services/labourBills');
      const payload = decryptSealedPayload(bill.SealedBlob, bill.SealIV, bill.SealTag);
      const actualHash = crypto.createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
      if (actualHash !== bill.SealHash) {
        return { valid: false, error: 'Sealed encrypted payload hash mismatch.' };
      }
    } catch (err) {
      return { valid: false, error: `Failed to decrypt sealed payload: ${err.message}` };
    }
  }

  return {
    valid: true,
    chainLength: approvals.length,
    lastRecordHash: prev,
    status: bill.Status,
  };
}

/**
 * Open and decrypt a CLOSED & AES-256-GCM sealed Labour Bill on PostgreSQL,
 * verifying SealHash and logging access to hydraulic.SecurityAuditLog.
 */
async function openSealedLabourBillPg(billId, { actor = 'unknown', role = 'unknown', ip = 'internal' } = {}) {
  const bid = Number(billId);
  const rows = await connection.query('SELECT * FROM LabourBills WHERE BillID = ?', [bid]);
  const bill = rows[0];
  if (!bill) throw Object.assign(new Error('Labour bill not found'), { httpStatus: 404, code: 'NOT_FOUND' });
  if (bill.Status !== 'CLOSED' || !bill.SealedBlob || !bill.SealIV || !bill.SealTag) {
    throw Object.assign(new Error('This bill has not been sealed and closed yet.'), { httpStatus: 400, code: 'BILL_NOT_SEALED' });
  }

  const { decryptSealedPayload } = require('../../hydraulic/services/labourBills');
  const decrypted = decryptSealedPayload(bill.SealedBlob, bill.SealIV, bill.SealTag);
  const actualHash = crypto.createHash('sha256').update(JSON.stringify(decrypted), 'utf8').digest('hex');
  if (bill.SealHash && actualHash !== bill.SealHash) {
    throw Object.assign(new Error('Sealed encrypted payload hash mismatch.'), {
      httpStatus: 409,
      code: 'INTEGRITY_VERIFICATION_FAILED',
    });
  }

  try {
    await connection.execute(
      `INSERT INTO SecurityAuditLog
         (At, ActorID, ActorRole, Action, Resource, IPAddress, RowCount, Details)
       VALUES (NOW(), ?, ?, 'DECRYPT_SEALED_BILL', ?, ?, 1, ?)`,
      [actor || 'unknown', role || 'unknown', `LabourBills:${bill.BillNo}`, ip || 'internal', `Decrypted sealed archive for closed bill ${bill.BillNo}`]
    );
  } catch (_) {}

  return {
    billNo: bill.BillNo,
    sealHash: bill.SealHash || actualHash,
    payload: decrypted,
    verified: true,
    sealed: true,
  };
}

async function evaluateLabourBillTriggersPg({ actor = 'system', force = false, reason = '' } = {}) {
  const settings = await getLabourBillSettings();
  const enabled = settings.Enabled !== false && settings.Enabled !== 0;
  if (!enabled && !force) {
    return { triggered: false, reason: 'Labour bill automatic generation is disabled in settings.' };
  }
  const unbilled = await getUnbilledLabour();
  const items = unbilled.activeItems || [];
  const totals = unbilled.activeTotals || { totalAmount: 0, jobCount: 0, oldestDate: null };
  if (!items.length) {
    return { triggered: false, reason: 'No unbilled workshop labour found.' };
  }

  let daysSinceOldest = 0;
  if (totals.oldestDate) {
    const oldestMs = new Date(totals.oldestDate).getTime();
    if (!Number.isNaN(oldestMs)) {
      daysSinceOldest = Math.floor(Math.max(0, Date.now() - oldestMs) / 86400000);
    }
  }
  const minAmount = Number(settings.MinAmount || 15000);
  const minJobs = Number(settings.MinJobs || 10);
  const maxDays = Number(settings.MaxDays || 15);

  const activeTriggers = [];
  if (totals.totalAmount >= minAmount) {
    activeTriggers.push(`Amount (Rs. ${totals.totalAmount.toLocaleString()} >= Rs. ${minAmount.toLocaleString()})`);
  }
  if (totals.jobCount >= minJobs) {
    activeTriggers.push(`Job Count (${totals.jobCount} >= ${minJobs} jobs)`);
  }
  if (daysSinceOldest >= maxDays) {
    activeTriggers.push(`Aging (${daysSinceOldest} days >= ${maxDays} days limit from ${totals.oldestDate})`);
  }

  if (activeTriggers.length === 0 && !force) {
    return {
      triggered: false,
      current: { ...totals, daysSinceOldest },
      settings: { minAmount, minJobs, maxDays },
      reason: `Thresholds not met: Rs. ${totals.totalAmount} / ${minAmount}, ${totals.jobCount} / ${minJobs} jobs, ${daysSinceOldest} / ${maxDays} days.`,
    };
  }

  const triggerReason = force
    ? (reason || 'Manually generated by authorized administrator.')
    : `Auto-generated: ${activeTriggers.join(' · ')}`;
  const created = await createLabourBillFromInvoices(items.map((i) => i.InvoiceID), { actor, reason: triggerReason });
  try {
    await connection.execute(
      `UPDATE LabourBillSettings SET LastCheckedAt = TO_CHAR(NOW(), 'YYYY-MM-DD HH24:MI:SS') WHERE SettingsID = 1`
    );
  } catch (_) {}

  return {
    triggered: true,
    billId: created.bill && created.bill.BillID,
    billNo: created.bill && created.bill.BillNo,
    totalAmount: created.bill && created.bill.TotalAmount,
    jobCount: created.bill && created.bill.JobCount,
    triggerReason,
    bill: created.bill,
    items: created.items,
  };
}

async function appendLabourBillApprovalPg({ billId, stage, action, actor, role, note, statusFrom, statusTo, signedHash, prevRow = null, tx = null }) {
  const conn = tx || connection;
  let prev = prevRow;
  if (!prev) {
    const prevRows = await conn.query(
      'SELECT Seq, RecordHash FROM LabourBillApprovals WHERE BillID = ? ORDER BY Seq DESC, ApprovalID DESC LIMIT 1',
      [billId]
    );
    prev = prevRows[0] || null;
  }
  const nextSeq = Number((prev && prev.Seq) || 0) + 1;
  const prevHash = (prev && prev.RecordHash) || GENESIS_PREV_HASH;
  const atIso = new Date().toISOString();
  const sHash = signedHash || GENESIS_PREV_HASH;
  const recordHash = computeApprovalRecordHash(
    prevHash, nextSeq, stage, action, actor, role || '', statusFrom || 'NONE', statusTo || '', atIso, sHash, note || ''
  );
  await conn.execute(
    `INSERT INTO LabourBillApprovals
       (BillID, Seq, Stage, Action, ActorID, ActorRole, Note, StatusFrom, StatusTo, SignedHash, PrevHash, RecordHash, At)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [billId, nextSeq, stage, action, actor, role || '', note || '', statusFrom || null, statusTo || null, sHash, prevHash, recordHash, atIso]
  );
  return { seq: nextSeq, recordHash, atIso };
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
  const existingRows = await safeQuery('SELECT BillNo FROM LabourBills WHERE BillNo LIKE ?', [`LB/${ym}/%`]);
  const billNo = nextLabourBillNoFromExisting(existingRows.map((r) => r.BillNo));
  const contentHash = computeLabourBillContentHash(picked, { totalAmount, jobCount: picked.length });
  const triggerReason = reason || 'Manual bill creation';
  const atIso = new Date().toISOString();
  const recordHash = computeApprovalRecordHash(
    GENESIS_PREV_HASH, 1, 'SYSTEM', 'GENERATE', actor, 'system', 'NONE', 'GENERATED', atIso, contentHash, triggerReason
  );

  let billId;
  const insertBillWork = async (tx) => {
    const ins = await tx.execute(
      `INSERT INTO LabourBills (BillNo, Status, TriggerCodes, TriggerReason, TotalAmount, JobCount, PeriodFrom, PeriodTo, ContentHash, CreatedAt, CreatedBy, UpdatedAt)
       VALUES (?, 'GENERATED', 'MANUAL', ?, ?, ?, ?, ?, ?, NOW(), ?, NOW())`,
      [billNo, triggerReason, totalAmount, picked.length, dates[0] || null, dates[dates.length - 1] || null, contentHash, actor]
    );
    const newBillId = Number(ins.lastInsertRowid);
    for (const it of picked) {
      await tx.execute(
        `INSERT INTO LabourBillItems (BillID, InvoiceID, InvoiceNo, InvoiceDate, Customer, Crimping, Welding, Lathe, Technical, LineTotal)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [newBillId, it.InvoiceID, it.InvoiceNo, it.InvoiceDate, it.Customer, it.Crimping, it.Welding, it.Lathe, it.Technical, it.LineTotal]
      );
    }
    await tx.execute(
      `INSERT INTO LabourBillApprovals
         (BillID, Seq, Stage, Action, ActorID, ActorRole, Note, StatusFrom, StatusTo, SignedHash, PrevHash, RecordHash, At)
       VALUES (?, 1, 'SYSTEM', 'GENERATE', ?, 'system', ?, 'NONE', 'GENERATED', ?, ?, ?, ?)`,
      [newBillId, actor, triggerReason, contentHash, GENESIS_PREV_HASH, recordHash, atIso]
    );
    return newBillId;
  };
  if (typeof connection.withTransaction === 'function') {
    billId = await connection.withTransaction(insertBillWork);
  } else {
    billId = await insertBillWork(connection);
  }
  const details = await getLabourBill(billId);
  return { bill: details.bill, items: details.items, created: true };
}

async function transitionLabourBill(id, { stage = null, action, nextStatus, actor = 'system', role = 'admin', note = '', payment = null } = {}) {
  const bid = Number(id);
  const targetStatus = normalizeLabourBillStatus(nextStatus);

  // Canonicalize action & stage names to match services/labourBills.js
  let canonAction = String(action || targetStatus).toUpperCase();
  let canonStage = stage ? String(stage).toUpperCase() : null;
  if (targetStatus === 'CERTIFIED') {
    canonAction = 'CERTIFY';
    canonStage = canonStage || 'WORKSHOP';
  } else if (targetStatus === 'OM_APPROVED') {
    canonAction = 'APPROVE_OM';
    canonStage = 'OPERATIONS';
  } else if (targetStatus === 'HO_APPROVED') {
    canonAction = 'APPROVE_HO';
    canonStage = 'HEAD_OFFICE';
  } else if (targetStatus === 'RETURNED') {
    canonAction = 'REJECT';
    canonStage = canonStage || String(role || 'REVIEW').toUpperCase();
  } else if (targetStatus === 'CLOSED') {
    canonAction = 'PAY_AND_CLOSE';
    canonStage = 'WORKSHOP_ACCOUNTS';
  }

  if (targetStatus === 'RETURNED' && (!note || !String(note).trim())) {
    throw Object.assign(
      new Error('A detailed reason is mandatory when rejecting or returning a labour bill.'),
      { httpStatus: 400, code: 'REASON_REQUIRED' }
    );
  }

  const runWork = async (tx) => {
    const rows = await tx.query('SELECT * FROM LabourBills WHERE BillID = ?', [bid]);
    if (!rows.length) throw Object.assign(new Error('Labour bill not found'), { httpStatus: 404, code: 'NOT_FOUND' });
    const before = rows[0];

    // 1. State-machine validation
    if (targetStatus === 'CERTIFIED' && before.Status !== 'GENERATED' && before.Status !== 'RETURNED') {
      throw Object.assign(
        new Error(`Bill cannot be certified from status '${before.Status}'. Expected GENERATED or RETURNED.`),
        { httpStatus: 400, code: 'INVALID_STATUS_TRANSITION' }
      );
    }
    if (targetStatus === 'OM_APPROVED' && before.Status !== 'CERTIFIED') {
      throw Object.assign(
        new Error(`Bill cannot be approved by OM from status '${before.Status}'. Expected CERTIFIED.`),
        { httpStatus: 400, code: 'INVALID_STATUS_TRANSITION' }
      );
    }
    if (targetStatus === 'HO_APPROVED' && before.Status !== 'OM_APPROVED') {
      throw Object.assign(
        new Error(`Bill cannot be approved by HO from status '${before.Status}'. Expected OM_APPROVED.`),
        { httpStatus: 400, code: 'INVALID_STATUS_TRANSITION' }
      );
    }
    if (targetStatus === 'RETURNED' && before.Status !== 'CERTIFIED' && before.Status !== 'OM_APPROVED') {
      throw Object.assign(
        new Error(`Bill cannot be rejected from status '${before.Status}'.`),
        { httpStatus: 400, code: 'INVALID_STATUS_TRANSITION' }
      );
    }
    if (targetStatus === 'CLOSED' && before.Status !== 'HO_APPROVED') {
      throw Object.assign(
        new Error(`Bill cannot be paid from status '${before.Status}'. Expected HO_APPROVED.`),
        { httpStatus: 400, code: 'INVALID_STATUS_TRANSITION' }
      );
    }

    // 2. Cryptographic integrity check BEFORE every approval / rejection / closure (INT-03)
    const integrity = await verifyLabourBillIntegrityPg(bid, tx);
    if (!integrity.valid) {
      throw Object.assign(
        new Error(`Integrity verification failed for Labour Bill ${bid}: ${integrity.error}`),
        { httpStatus: 409, code: 'INTEGRITY_VERIFICATION_FAILED' }
      );
    }

    // 3. Segregation of Duties across consecutive stages (AUTH-02)
    if (targetStatus === 'OM_APPROVED') {
      const certRows = await tx.query(
        "SELECT ActorID FROM LabourBillApprovals WHERE BillID = ? AND Action = 'CERTIFY' ORDER BY Seq DESC LIMIT 1",
        [bid]
      );
      if (certRows[0] && certRows[0].ActorID === actor) {
        throw Object.assign(
          new Error('Segregation of duties violation: You cannot approve a bill you certified.'),
          { httpStatus: 403, code: 'SELF_APPROVAL_PROHIBITED' }
        );
      }
    } else if (targetStatus === 'HO_APPROVED') {
      const prevActors = await tx.query(
        "SELECT ActorID FROM LabourBillApprovals WHERE BillID = ? AND Action IN ('CERTIFY', 'APPROVE_OM', 'APPROVE')",
        [bid]
      );
      if (prevActors.some((a) => a.ActorID === actor)) {
        throw Object.assign(
          new Error('Segregation of duties violation: You cannot grant final HO approval for a bill you certified or approved at OM stage.'),
          { httpStatus: 403, code: 'SELF_APPROVAL_PROHIBITED' }
        );
      }
    } else if (targetStatus === 'CLOSED') {
      const hoRows = await tx.query(
        "SELECT ActorID FROM LabourBillApprovals WHERE BillID = ? AND Action IN ('APPROVE_HO', 'APPROVE') AND StatusTo = 'HO_APPROVED' ORDER BY Seq DESC LIMIT 1",
        [bid]
      );
      if (hoRows[0] && hoRows[0].ActorID === actor) {
        throw Object.assign(
          new Error('Segregation of duties violation: You cannot execute settlement and close a bill for which you granted Head Office approval.'),
          { httpStatus: 403, code: 'SELF_APPROVAL_PROHIBITED' }
        );
      }
    }

    // 4. Execute transition
    if (targetStatus === 'CLOSED') {
      const payBody = payment || {};
      const payDate = String(payBody.paymentDate || new Date().toISOString()).slice(0, 10);
      const payMethod = payBody.method || 'Cash';
      const payRef = payBody.paymentRef || before.BillNo;
      const payee = payBody.paidTo || 'Workshop Crew';
      const payPeriod = payDate.slice(0, 7);
      const noteText = `LABOUR_BILL#${before.BillNo} · Paid to ${payee} (${payRef})`;
      const totalAmt = r2(before.TotalAmount);

      // 4a. Insert LabourPayments record
      const lpIns = await tx.execute(
        `INSERT INTO LabourPayments (WorkerID, Amount, PayPeriod, PaymentDate, Method, Notes, CreatedAt)
         VALUES (NULL, ?, ?, ?, ?, ?, NOW())`,
        [totalAmt, payPeriod, payDate, payMethod, noteText]
      );
      const labourPaymentId = Number(lpIns.lastInsertRowid);

      // 4b. Post balanced General Ledger settlement: Dr 2200 Accrued Labour / Cr 1110 Cash or 1120 Bank
      const ledgerSvc = require('../../hydraulic/services/ledger');
      const { ACC } = require('../../hydraulic/services/glPosting');
      const cashAccount = /bank|transfer|cheque|card/i.test(payMethod) ? ACC.BANK : ACC.CASH;
      await ledgerSvc.postEntryAsync({
        date: payDate,
        memo: `Settlement of workshop labour bill ${before.BillNo}`,
        sourceType: 'labour-bill',
        sourceID: bid,
        postedBy: actor,
        lines: [
          { accountCode: '2200', debit: totalAmt, memo: `Clearing accrued liability for ${before.BillNo}` },
          { accountCode: cashAccount, credit: totalAmt, memo: `Payment via ${payMethod}` },
        ],
      }, tx);

      // 4c. Mark all invoices in the bill as TechChargePaid = 1
      const items = await tx.query('SELECT * FROM LabourBillItems WHERE BillID = ? ORDER BY InvoiceDate ASC, InvoiceID ASC', [bid]);
      for (const it of items) {
        if (it.InvoiceID) {
          await tx.execute('UPDATE Invoices SET TechChargePaid = 1 WHERE InvoiceID = ?', [Number(it.InvoiceID)]);
        }
      }

      // 4d. Append PAY_AND_CLOSE to hash chain BEFORE sealing and locking
      const payNote = `Paid ${totalAmt} via ${payMethod}. Ref: ${payRef}. Notes: ${note || payBody.notes || 'none'}`;
      await appendLabourBillApprovalPg({
        billId: bid,
        stage: canonStage,
        action: canonAction,
        actor,
        role,
        note: payNote,
        statusFrom: 'HO_APPROVED',
        statusTo: 'CLOSED',
        signedHash: before.ContentHash || GENESIS_PREV_HASH,
        tx,
      });

      // 4e. Build full archive payload & encrypt with AES-256-GCM
      const fullApprovals = await tx.query('SELECT * FROM LabourBillApprovals WHERE BillID = ? ORDER BY Seq ASC, ApprovalID ASC', [bid]);
      const nowIso = new Date().toISOString();
      const sealPayload = {
        bill: { ...before, Status: 'CLOSED', PaidAt: payDate, PaymentDate: payDate, PaymentMethod: payMethod, PaymentRef: payRef, PaidTo: payee, LabourPaymentID: labourPaymentId, ClosedAt: nowIso, ClosedBy: actor },
        items,
        approvals: fullApprovals,
        payment: {
          labourPaymentId,
          paymentDate: payDate,
          method: payMethod,
          ref: payRef,
          paidTo: payee,
        },
        sealedAt: nowIso,
        sealedBy: actor,
      };
      const { encryptSealedPayload } = require('../../hydraulic/services/labourBills');
      const encrypted = encryptSealedPayload(sealPayload);

      // 4f. Finalize & lock LabourBills row with sealed cryptographic data
      await tx.execute(
        `UPDATE LabourBills
            SET Status = 'CLOSED',
                PaidAt = ?,
                PaymentDate = ?,
                PaymentMethod = ?,
                PaymentRef = ?,
                PaidTo = ?,
                LabourPaymentID = ?,
                ClosedAt = ?,
                ClosedBy = ?,
                SealedBlob = ?,
                SealIV = ?,
                SealTag = ?,
                SealHash = ?,
                UpdatedAt = NOW()
          WHERE BillID = ?`,
        [
          payDate, payDate, payMethod, payRef, payee, labourPaymentId, nowIso, actor,
          encrypted.sealedBlob, encrypted.iv, encrypted.tag, encrypted.contentHash, bid,
        ]
      );
      return;
    }

    // Standard non-closing transition (CERTIFY / APPROVE_OM / APPROVE_HO / REJECT)
    await tx.execute('UPDATE LabourBills SET Status = ?, UpdatedAt = NOW() WHERE BillID = ?', [targetStatus, bid]);
    await appendLabourBillApprovalPg({
      billId: bid,
      stage: canonStage,
      action: canonAction,
      actor,
      role,
      note: targetStatus === 'RETURNED' ? String(note).trim() : (note || ''),
      statusFrom: before.Status,
      statusTo: targetStatus,
      signedHash: before.ContentHash || GENESIS_PREV_HASH,
      tx,
    });
  };

  if (typeof connection.withTransaction === 'function') {
    await connection.withTransaction(runWork);
  } else {
    await runWork(connection);
  }
  return getLabourBill(bid);
}

const EDITABLE_LABOUR_BILL_STATUSES = new Set(['GENERATED', 'PENDING', 'RETURNED', 'DRAFT']);

async function recomputeLabourBillTotalsPg(bid) {
  const items = await safeQuery('SELECT * FROM LabourBillItems WHERE BillID = ? ORDER BY InvoiceDate ASC, BillItemID ASC', [bid]);
  const totalAmount = r2(items.reduce((s, it) => s + Number(it.LineTotal || 0), 0));
  const dates = items.map((it) => it.InvoiceDate).filter(Boolean).sort();
  const contentHash = computeLabourBillContentHash(items, { totalAmount, jobCount: items.length });
  await connection.execute(
    `UPDATE LabourBills
        SET TotalAmount = ?, JobCount = ?, PeriodFrom = ?, PeriodTo = ?, ContentHash = ?, UpdatedAt = NOW()
      WHERE BillID = ?`,
    [totalAmount, items.length, dates[0] || null, dates[dates.length - 1] || null, contentHash, bid]
  );
  return { totalAmount, jobCount: items.length, contentHash };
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
  const target = items.find((x) => Number(x.BillItemID) === iid || Number(x.InvoiceID) === iid);
  if (!target) throw Object.assign(new Error('Job item not found in this labour bill'), { httpStatus: 404 });
  if (items.length <= 1) {
    throw Object.assign(
      new Error('Cannot remove the only job in the bill. A labour bill must have at least one job. If this bill is not needed, return or reject it instead.'),
      { httpStatus: 400 }
    );
  }
  await connection.execute('DELETE FROM LabourBillItems WHERE BillID = ? AND BillItemID = ?', [bid, Number(target.BillItemID)]);
  const recomputed = await recomputeLabourBillTotalsPg(bid);
  await appendLabourBillApprovalPg({
    billId: bid,
    stage: 'WORKSHOP',
    action: 'REMOVE_JOB',
    actor,
    role,
    note: `Removed ${target.InvoiceNo}${reason ? ': ' + reason : ''}`,
    statusFrom: bill.Status,
    statusTo: bill.Status,
    signedHash: recomputed.contentHash || bill.ContentHash || GENESIS_PREV_HASH,
  });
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
  const recomputed = await recomputeLabourBillTotalsPg(bid);
  await appendLabourBillApprovalPg({
    billId: bid,
    stage: 'WORKSHOP',
    action: 'ADD_JOB',
    actor,
    role,
    note: `Added ${entry.InvoiceNo}${reason ? ': ' + reason : ''}`,
    statusFrom: bill.Status,
    statusTo: bill.Status,
    signedHash: recomputed.contentHash || bill.ContentHash || GENESIS_PREV_HASH,
  });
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
  verifyLabourBillIntegrityPg,
  openSealedLabourBillPg,
  evaluateLabourBillTriggersPg,
  removeJobFromLabourBill,
  addJobToLabourBill,
  normalizeLabourBillStatus,
  nextLabourBillNoFromExisting,
  computeLabourBillContentHash,
  computeApprovalRecordHash,
  computeCumulativeProfitSummaryPg,
  openUninvoicedGrns,
  procurementMatch,
  jobInvoicePayload,
  labourOwed,
};
