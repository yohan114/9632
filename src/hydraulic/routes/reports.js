'use strict';
const express = require('express');
const xlsx = require('xlsx');
const connection = require('../db');
const money = require('../lib/money');
const sql = require('../lib/sql');
const billing = require('../services/billing');
const finance = require('../lib/finance');
const billComparisonSvc = require('../services/priceAnalysis');
const router = express.Router();

router.get('/api/dashboard', async (req, res) => {
    try {
        // Sales-by-month and receivables are both derived from ONE finalized-
        // invoice scan; the recent lists are small TOP-N reads.
        // Internal fleet jobs (IsInternal = 1) and Warranty Repairs (IsWarranty = 1) are
        // internal/warranty workshop costs, not outside sales/receivables.
        const finalizedSql = `SELECT FinalizedAt, GrandTotal, AmountPaid FROM Invoices WHERE Status = 'Finalized' AND COALESCE(IsInternal, 0) = 0 AND COALESCE(IsWarranty, 0) = 0`;
        // Low stock is now per-item: Qty at/below that item's ReorderLevel (default 5).
        const lowStockSql = `SELECT InventoryID, UniqueID, ProductName, SpecificationCode, Qty, Unit, COALESCE(ReorderLevel, 5) AS ReorderLevel
                             FROM Inventory WHERE Qty <= COALESCE(ReorderLevel, 5)
                             ORDER BY (COALESCE(ReorderLevel, 5) - Qty) DESC, Qty ASC`;
        const warrantyStatsSql = `
            SELECT
              COUNT(*) AS totalCount,
              SUM(CASE WHEN UPPER(COALESCE(i.WarrantyFaultType, '')) = 'MATERIAL_FAULT' THEN 1 ELSE 0 END) AS materialFaultCount,
              SUM(CASE WHEN UPPER(COALESCE(i.WarrantyFaultType, '')) IN ('CRIMPING_FAULT', 'WELDING_LATHE_FAULT') THEN 1 ELSE 0 END) AS workmanshipFaultCount,
              ROUND(COALESCE((
                SELECT SUM(COALESCE(ii.UnitCostAtBilling, 0) * COALESCE(ii.Qty, 0))
                FROM InvoiceItems ii JOIN Invoices wi ON wi.InvoiceID = ii.InvoiceID
                WHERE wi.Status = 'Finalized' AND COALESCE(wi.IsWarranty, 0) = 1
              ), 0), 2) AS materialCost,
              ROUND(COALESCE((
                SELECT SUM(CASE WHEN COALESCE(wi.PayTechnicianLabour, 0) = 1 THEN COALESCE(ii.LabourPayAmount, 0) ELSE 0 END)
                FROM InvoiceItems ii JOIN Invoices wi ON wi.InvoiceID = ii.InvoiceID
                WHERE wi.Status = 'Finalized' AND COALESCE(wi.IsWarranty, 0) = 1
              ), 0), 2) AS payableLabour
            FROM Invoices i
            WHERE i.Status = 'Finalized' AND COALESCE(i.IsWarranty, 0) = 1
        `;
        const [invItems, invQty, lowStockItems, recentInvoices, movements, finalized, wStatsRows] = await Promise.all([
            connection.query('SELECT COUNT(*) AS total_items FROM Inventory'),
            connection.query('SELECT SUM(Qty) AS totalQty FROM Inventory'),
            connection.query(lowStockSql).catch(() => connection.query('SELECT InventoryID, ProductName, Qty, Unit, 5 AS ReorderLevel FROM Inventory WHERE Qty <= 5')),
            connection.query("SELECT * FROM Invoices WHERE Status = 'Finalized' ORDER BY FinalizedAt DESC LIMIT 5"),
            connection.query('SELECT StockMovements.*, Inventory.ProductName FROM StockMovements LEFT JOIN Inventory ON StockMovements.InventoryID = Inventory.InventoryID ORDER BY MovementDate DESC LIMIT 5'),
            connection.query(finalizedSql).catch(() => connection.query(`SELECT FinalizedAt, GrandTotal, AmountPaid FROM Invoices WHERE Status = 'Finalized' AND COALESCE(IsInternal, 0) = 0`)),
            connection.query(warrantyStatsSql).catch(() => []),
        ]);

        const salesByMonth = {};
        let outstandingTotal = 0;
        let outstandingCount = 0;
        finalized.forEach((inv) => {
            const date = new Date(inv.FinalizedAt);
            if (!isNaN(date)) {
                const month = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
                salesByMonth[month] = (salesByMonth[month] || 0) + money.num(inv.GrandTotal);
            }
            const bal = money.round2(money.num(inv.GrandTotal) - money.num(inv.AmountPaid));
            if (bal > 0) { outstandingTotal += bal; outstandingCount++; }
        });
        outstandingTotal = money.round2(outstandingTotal);
        const wRow = (wStatsRows && wStatsRows[0]) || {};

        res.json({
            stats: {
                totalInventory: invItems[0]?.total_items ?? invItems[0]?.total ?? 0,
                totalQty: invQty[0]?.totalQty || 0,
                lowStock: lowStockItems.length,
                outstandingTotal,
                outstandingCount,
                warrantyCount: Number(wRow.totalCount || 0),
                warrantyMaterialFaultCount: Number(wRow.materialFaultCount || 0),
                warrantyWorkmanshipFaultCount: Number(wRow.workmanshipFaultCount || 0),
                warrantyMaterialCost: money.round2(wRow.materialCost || 0),
                warrantyPayableLabour: money.round2(wRow.payableLabour || 0),
            },
            lowStockItems,
            recentInvoices,
            movements,
            salesByMonth,
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});


router.get('/api/receivables', async (req, res) => {
    try {
        const data = await connection.query(
            `SELECT InvoiceID, InvoiceNo, InvoiceDate, BilledToName, GrandTotal, AmountPaid, FinalizedAt
             FROM Invoices WHERE Status = 'Finalized' AND COALESCE(IsInternal, 0) = 0 AND COALESCE(IsWarranty, 0) = 0 ORDER BY InvoiceDate ASC`
        );
        const rows = [];
        let outstandingTotal = 0;
        for (const inv of data) {
            const pay = billing.paymentStatus(inv.GrandTotal, inv.AmountPaid);
            if (pay.balance <= 0) continue;
            outstandingTotal += pay.balance;
            rows.push({
                invoiceId: inv.InvoiceID,
                invoiceNo: inv.InvoiceNo,
                invoiceDate: inv.InvoiceDate,
                billedToName: inv.BilledToName,
                grandTotal: money.round2(inv.GrandTotal),
                amountPaid: pay.amountPaid,
                balance: pay.balance,
                status: pay.status,
            });
        }
        res.json({ outstandingTotal: money.round2(outstandingTotal), count: rows.length, invoices: rows });
    } catch (err) {
        res.status(500).json({ error: 'Could not load receivables. Run "npm run migrate" first. ' + err.message });
    }
});



// Price analysis: per-item our-price-vs-market-price with margins, plus a
// monthly trend — the consolidated, always-current replacement for the loose
// per-invoice comparison spreadsheets.
//
// Aggregated over finalized invoices; cost/market/list price come from the
// current Inventory row (same basis as the invoice-profit report). "Savings vs
// market" is what the customer saved by buying from us instead of at the market
// mid rate (positive = we undercut the market).
async function priceAnalysis() {
    const itemRows = await connection.query(`
        SELECT ii.InventoryID, i.UniqueID, i.ProductName, i.SpecificationCode, i.Unit,
               i.Cost AS UnitCost, i.MarketMid AS UnitMarket, i.Price AS ListPrice,
               SUM(ii.Qty) AS QtySold, SUM(ii.Qty * ii.Rate) AS OurRevenue
        FROM ((InvoiceItems ii INNER JOIN Invoices inv ON ii.InvoiceID = inv.InvoiceID)
              INNER JOIN Inventory i ON ii.InventoryID = i.InventoryID)
        WHERE inv.Status = 'Finalized' AND COALESCE(inv.IsInternal, 0) = 0 AND COALESCE(inv.IsWarranty, 0) = 0
        GROUP BY ii.InventoryID, i.UniqueID, i.ProductName, i.SpecificationCode, i.Unit, i.Cost, i.MarketMid, i.Price
    `);

    const items = itemRows.map((r) => {
        const qty = money.num(r.QtySold);
        const ourRevenue = money.round2(r.OurRevenue);
        const unitCost = money.num(r.UnitCost);
        const unitMarket = money.num(r.UnitMarket);
        const totalCost = money.round2(qty * unitCost);
        const marketRevenue = money.round2(qty * unitMarket);
        const grossProfit = money.round2(ourRevenue - totalCost);
        const avgOurRate = qty > 0 ? money.round2(ourRevenue / qty) : 0;
        return {
            inventoryId: r.InventoryID,
            uniqueId: r.UniqueID,
            productName: r.ProductName,
            specCode: r.SpecificationCode,
            unit: r.Unit,
            qtySold: qty,
            avgOurRate,
            listPrice: money.round2(r.ListPrice),
            marketMid: money.round2(unitMarket),
            unitCost: money.round2(unitCost),
            ourRevenue,
            marketRevenue,
            totalCost,
            grossProfit,
            marginPct: ourRevenue > 0 ? money.round2((grossProfit / ourRevenue) * 100) : 0,
            savingsVsMarket: money.round2(marketRevenue - ourRevenue),
        };
    }).sort((a, b) => b.ourRevenue - a.ourRevenue);

    const monthRows = await connection.query(`
        SELECT substr(inv.InvoiceDate, 1, 7) AS Month,
               SUM(ii.Qty * ii.Rate) AS OurRevenue,
               SUM(ii.Qty * COALESCE(i.Cost, 0)) AS MaterialCost,
               SUM(ii.Qty * COALESCE(i.MarketMid, 0)) AS MarketRevenue
        FROM ((InvoiceItems ii INNER JOIN Invoices inv ON ii.InvoiceID = inv.InvoiceID)
              LEFT JOIN Inventory i ON ii.InventoryID = i.InventoryID)
        WHERE inv.Status = 'Finalized' AND COALESCE(inv.IsInternal, 0) = 0 AND COALESCE(inv.IsWarranty, 0) = 0
        GROUP BY substr(inv.InvoiceDate, 1, 7)
        ORDER BY "Month" ASC
    `);

    const monthly = monthRows
        .filter((m) => m.Month)
        .map((m) => {
            const ourRevenue = money.round2(m.OurRevenue);
            const materialCost = money.round2(m.MaterialCost);
            const marketRevenue = money.round2(m.MarketRevenue);
            const grossProfit = money.round2(ourRevenue - materialCost);
            return {
                month: m.Month,
                ourRevenue,
                materialCost,
                marketRevenue,
                grossProfit,
                marginPct: ourRevenue > 0 ? money.round2((grossProfit / ourRevenue) * 100) : 0,
                savingsVsMarket: money.round2(marketRevenue - ourRevenue),
            };
        });

    const totals = items.reduce(
        (a, r) => ({
            qtySold: a.qtySold + r.qtySold,
            ourRevenue: a.ourRevenue + r.ourRevenue,
            marketRevenue: a.marketRevenue + r.marketRevenue,
            totalCost: a.totalCost + r.totalCost,
            grossProfit: a.grossProfit + r.grossProfit,
            savingsVsMarket: a.savingsVsMarket + r.savingsVsMarket,
        }),
        { qtySold: 0, ourRevenue: 0, marketRevenue: 0, totalCost: 0, grossProfit: 0, savingsVsMarket: 0 }
    );
    for (const k of Object.keys(totals)) totals[k] = money.round2(totals[k]);
    totals.marginPct = totals.ourRevenue > 0 ? money.round2((totals.grossProfit / totals.ourRevenue) * 100) : 0;

    return { items, monthly, totals };
}


router.get('/api/reports/price-analysis', async (req, res) => {
    try {
        res.json(await priceAnalysis());
    } catch (err) {
        res.status(500).json({ error: 'Could not compute price analysis. Ensure the database is migrated. ' + err.message });
    }
});


router.get('/api/reports/price-analysis/export', async (req, res) => {
    try {
        const { items } = await priceAnalysis();
        const excelData = items.map((r) => ({
            'Unique ID': r.uniqueId || '',
            'Product': r.productName || '',
            'Spec Code': r.specCode || '',
            'Unit': r.unit || '',
            'Qty Sold': r.qtySold,
            'Avg Our Rate': r.avgOurRate,
            'List Price': r.listPrice,
            'Market Mid': r.marketMid,
            'Unit Cost': r.unitCost,
            'Our Revenue': r.ourRevenue,
            'Market Revenue': r.marketRevenue,
            'Gross Profit': r.grossProfit,
            'Margin %': r.marginPct,
            'Customer Savings vs Market': r.savingsVsMarket,
        }));
        const ws = xlsx.utils.json_to_sheet(excelData);
        const maxLens = {};
        excelData.forEach((row) => Object.keys(row).forEach((key) => {
            maxLens[key] = Math.max(maxLens[key] || key.length, String(row[key] == null ? '' : row[key]).length);
        }));
        ws['!cols'] = Object.keys(maxLens).map((key) => ({ wch: maxLens[key] + 3 }));
        const wb = xlsx.utils.book_new();
        xlsx.utils.book_append_sheet(wb, ws, 'Price Analysis');
        const buffer = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
        res.setHeader('Content-Disposition', 'attachment; filename="Price_Analysis.xlsx"');
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.send(buffer);
    } catch (err) {
        console.error(err);
        res.status(500).send('Error generating export');
    }
});


// Cost vs Our Bill vs Market Bill — per-line, from billing-time snapshots.
function billComparisonOpts(q) {
    return {
        from: q.from || null,
        to: q.to || null,
        flag: q.flag || 'all',
        search: q.search || '',
        lowMarginThreshold: q.lowMargin != null && q.lowMargin !== '' ? Number(q.lowMargin) : undefined,
    };
}

router.get('/api/reports/bill-comparison', async (req, res) => {
    try {
        res.json(await billComparisonSvc.billComparison(billComparisonOpts(req.query)));
    } catch (err) {
        res.status(500).json({ error: 'Could not build bill comparison. Ensure the database is migrated. ' + err.message });
    }
});

const BILL_EXPORT_COLUMNS = [
    ['Invoice No', 'invoiceNo'], ['Date', 'invoiceDate'], ['Customer', 'customer'],
    ['Product', 'description'], ['Unique ID', 'uniqueId'], ['Unit', 'unit'], ['Qty', 'qty'],
    ['Our Cost (unit)', 'unitCost'], ['Our Bill (unit)', 'ourBillRate'],
    ['Suggested 80% (unit)', 'suggestedBillRate'], ['Market Bill (unit)', 'marketBillRate'],
    ['Our Bill', 'ourBill'], ['Cost', 'cost'], ['Suggested 80% Total', 'suggestedBill'], ['Market Bill Total', 'marketBill'],
    ['Profit', 'profit'], ['Margin %', 'marginPercent'], ['Gap vs Market', 'marketGap'],
    ['Rule Applied', 'ruleLabel'], ['Status', 'statusLabel'], ['Pricing Source', 'pricingSource'],
];

router.get('/api/reports/bill-comparison/export', async (req, res) => {
    try {
        const { rows } = await billComparisonSvc.billComparison(billComparisonOpts(req.query));
        const format = String(req.query.format || 'xlsx').toLowerCase();

        if (format === 'csv') {
            const esc = (v) => {
                const s = v == null ? '' : String(v);
                return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
            };
            const header = BILL_EXPORT_COLUMNS.map(([label]) => esc(label)).join(',');
            const body = rows.map((r) => BILL_EXPORT_COLUMNS.map(([, key]) => esc(r[key])).join(',')).join('\n');
            res.setHeader('Content-Disposition', 'attachment; filename="Bill_Comparison.csv"');
            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            return res.send('﻿' + header + '\n' + body); // BOM so Excel reads UTF-8
        }

        const excelData = rows.map((r) => {
            const o = {};
            BILL_EXPORT_COLUMNS.forEach(([label, key]) => { o[label] = r[key]; });
            return o;
        });
        const ws = xlsx.utils.json_to_sheet(excelData, { header: BILL_EXPORT_COLUMNS.map(([label]) => label) });
        const maxLens = {};
        excelData.forEach((row) => Object.keys(row).forEach((k) => {
            maxLens[k] = Math.max(maxLens[k] || k.length, String(row[k] == null ? '' : row[k]).length);
        }));
        ws['!cols'] = Object.keys(maxLens).map((k) => ({ wch: maxLens[k] + 3 }));
        const wb = xlsx.utils.book_new();
        xlsx.utils.book_append_sheet(wb, ws, 'Bill Comparison');
        const buffer = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
        res.setHeader('Content-Disposition', 'attachment; filename="Bill_Comparison.xlsx"');
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.send(buffer);
    } catch (err) {
        console.error(err);
        res.status(500).send('Error generating export');
    }
});


router.get('/api/movements', async (req, res) => {
    try {
        const data = await connection.query(`
            SELECT StockMovements.*, Inventory.UniqueID, Inventory.SpecificationCode, Inventory.ProductName, Invoices.InvoiceNo
            FROM (StockMovements
            LEFT JOIN Inventory ON StockMovements.InventoryID = Inventory.InventoryID)
            LEFT JOIN Invoices ON StockMovements.InvoiceID = Invoices.InvoiceID
            ORDER BY StockMovements.MovementID DESC
        `);
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


router.get('/api/movements/export', async (req, res) => {
    try {
        const sqlStr = `
            SELECT StockMovements.MovementDate, Invoices.InvoiceNo, Inventory.UniqueID, Inventory.SpecificationCode, Inventory.ProductName, StockMovements.MovementType, StockMovements.QtyChange, StockMovements.PreviousQty, StockMovements.NewQty, StockMovements.Notes
            FROM (StockMovements
            LEFT JOIN Inventory ON StockMovements.InventoryID = Inventory.InventoryID)
            LEFT JOIN Invoices ON StockMovements.InvoiceID = Invoices.InvoiceID
            ORDER BY StockMovements.MovementID DESC
        `;
        const data = await connection.query(sqlStr);

        const excelData = data.map((row) => ({
            'Date': row.MovementDate ? new Date(row.MovementDate).toLocaleDateString() : '',
            'Invoice Number': row.InvoiceNo || 'N/A',
            'Unique ID': row.UniqueID || 'N/A',
            'Spec Code': row.SpecificationCode || 'N/A',
            'Product Name': row.ProductName || 'N/A',
            'Movement Type': row.MovementType,
            'Quantity Change': row.QtyChange,
            'Previous Quantity': row.PreviousQty,
            'New Quantity': row.NewQty,
            'Notes': row.Notes || '',
        }));

        const ws = xlsx.utils.json_to_sheet(excelData);

        const maxLens = {};
        excelData.forEach((row) => {
            Object.keys(row).forEach((key) => {
                const len = String(row[key] || '').length;
                maxLens[key] = Math.max(maxLens[key] || key.length, len);
            });
        });
        ws['!cols'] = Object.keys(maxLens).map((key) => ({ wch: maxLens[key] + 4 }));

        const wb = xlsx.utils.book_new();
        xlsx.utils.book_append_sheet(wb, ws, 'Stock Movements');
        const buffer = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
        res.setHeader('Content-Disposition', 'attachment; filename="Stock_Movements_Export.xlsx"');
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.send(buffer);
    } catch (err) {
        console.error(err);
        res.status(500).send('Error generating export');
    }
});


module.exports = router;
