'use strict';
const express = require('express');
const xlsx = require('xlsx');
const multer = require('multer');
const fs = require('fs');
const path = require('path');
const connection = require('../db');
const money = require('../lib/money');
const sql = require('../lib/sql');
const ledger = require('../services/stockLedger');
const proc = require('../services/procurement');
const { runIdempotentTxAsync } = require('../lib/idempotency');
const { invoiceMutex } = require('../lib/mutex');
const { requireRole, roleOf } = require('../lib/requireRole');
const { loadRateCard, getCostComparison, rateCardSet } = require('../services/ratecard');
const pricingEngine = require('../services/pricingEngine');

const adminOnly = requireRole('admin');

// SupplierID is nullable, so it needs NULL rather than sql.n()'s throw-on-blank.
function supplierRef(v) { return v == null || v === '' ? 'NULL' : sql.n(v); }

const config = require('../../config');
// Only admins (or WorkshopOne users holding hydraulic.pricing.manage) may set cost/price/market fields.
function canEditPricing(req) {
    if (req.user && req.user._w1Bridged && typeof req.user._w1HasCap === 'function') {
        return req.user._w1HasCap('hydraulic.pricing.manage');
    }
    return roleOf(req) === 'admin';
}
const UPLOAD_DIR = path.join(config.uploadDir, 'hydraulic_tmp');
try { fs.mkdirSync(UPLOAD_DIR, { recursive: true }); } catch (_) {}
const upload = multer({ dest: UPLOAD_DIR, limits: { fileSize: 10 * 1024 * 1024 } });
const router = express.Router();

router.get('/api/inventory', async (req, res) => {
    try {
        const data = await connection.query(
            `SELECT Inventory.*, Suppliers.Name AS SupplierName
             FROM Inventory LEFT JOIN Suppliers ON Inventory.SupplierID = Suppliers.SupplierID
             ORDER BY Inventory.InventoryID DESC`
        );
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


// Items at or below their per-item reorder threshold (defaults to 5 when unset).
router.get('/api/inventory/low-stock', async (req, res) => {
    try {
        const data = await connection.query(
            `SELECT Inventory.InventoryID, Inventory.UniqueID, Inventory.ProductName, Inventory.SpecificationCode,
                    Inventory.Qty, Inventory.Unit, COALESCE(Inventory.ReorderLevel, 5) AS ReorderLevel,
                    Suppliers.Name AS SupplierName
             FROM Inventory LEFT JOIN Suppliers ON Inventory.SupplierID = Suppliers.SupplierID
             WHERE Inventory.Qty <= COALESCE(Inventory.ReorderLevel, 5)
             ORDER BY (COALESCE(Inventory.ReorderLevel, 5) - Inventory.Qty) DESC, Inventory.Qty ASC`
        );
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


router.get('/api/inventory/search', async (req, res) => {
    try {
        const { q } = req.query;
        let sqlStr;
        if (!q || !String(q).trim()) {
            sqlStr = 'SELECT * FROM Inventory ORDER BY ProductName ASC LIMIT 50';
        } else {
            const safeQ = sql.esc(String(q).trim());
            sqlStr = `SELECT * FROM Inventory WHERE UniqueID ILIKE '%${safeQ}%' OR ProductName ILIKE '%${safeQ}%' OR SpecificationCode ILIKE '%${safeQ}%' OR Unit ILIKE '%${safeQ}%' ORDER BY ProductName ASC LIMIT 100`;
        }
        const data = await connection.query(sqlStr);
        // Attach the suggested 70%-of-market-mid unit bill (floored at cost) so the
        // invoice picker can default the rate to it. Never below cost.
        const withSuggested = data.map((r) => {
            // Priority-1 market: outside-company benchmark, else datasheet MarketMid.
            const grade = String(r.ProductName || '').trim().split(/\s+/)[0];
            const mk = pricingEngine.resolveMarket({ specCode: r.SpecificationCode, hoseGrade: grade, hoseSize: r.Size, fallbackMarket: r.MarketMid });
            const s = pricingEngine.suggestFromCostMarket(r.Cost, mk.marketPrice, { ferrule: pricingEngine.isFerrule(r.SpecificationCode) });
            return { ...r, MarketPrice: mk.marketPrice, MarketSource: mk.marketSource, SuggestedBill: s.suggestedUnit, SuggestedFloored: s.floored, PricingRuleApplied: s.rule };
        });
        res.json(withSuggested);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


router.post('/api/inventory', async (req, res) => {
    try {
        const { uniqueId, productName, specificationCode, size, description, length, qty, unit, price, cost, supplierId, reorderLevel } = req.body;
        if (!uniqueId || !productName) return res.status(400).json({ error: 'UniqueID and ProductName are required' });
        const check = await connection.query(`SELECT UniqueID FROM Inventory WHERE UniqueID = ${sql.q(uniqueId)}`);
        if (check.length > 0) return res.status(400).json({ error: 'UniqueID already exists' });

        // Non-admins cannot set pricing; those fields default to 0.
        const priceVal = canEditPricing(req) ? sql.n(price, 0) : 0;
        const costVal = canEditPricing(req) ? sql.n(cost, 0) : 0;
        const sqlStr = `INSERT INTO Inventory (UniqueID, ProductName, SpecificationCode, [Size], Description, [Length], Qty, Unit, Price, Cost, SupplierID, ReorderLevel, CreatedAt, UpdatedAt)
            VALUES (${sql.q(uniqueId)}, ${sql.q(productName)}, ${sql.q(specificationCode)}, ${sql.q(size)}, ${sql.q(description)}, ${sql.n(length, 0)}, ${sql.n(qty, 0)}, ${sql.q(unit)}, ${priceVal}, ${costVal}, ${supplierRef(supplierId)}, ${sql.n(reorderLevel, 5)}, Now(), Now())`;

        await connection.execute(sqlStr);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


router.put('/api/inventory/:id', async (req, res) => {
    try {
        const id = sql.n(req.params.id);
        const { productName, specificationCode, size, description, length, qty, unit, price, cost, supplierId, reorderLevel, notes } = req.body || {};

        // A cashier may edit the product but not its pricing: keep stored Cost/Price untouched.
        const allowPricing = canEditPricing(req);
        const hasQty = qty !== undefined && qty !== null && String(qty).trim() !== '';

        const result = await connection.withTransaction(async (tx) => {
            const rows = await tx.query('SELECT InventoryID, Qty, Price, Cost FROM Inventory WHERE InventoryID = ? FOR UPDATE', [id]);
            if (!rows || rows.length === 0) {
                const e = new Error('Inventory item not found');
                e.httpStatus = 404;
                throw e;
            }
            const prevQty = money.num(rows[0].Qty);

            const sets = [
                'ProductName = ?',
                'SpecificationCode = ?',
                '[Size] = ?',
                'Description = ?',
                '[Length] = ?',
                'Unit = ?',
                'SupplierID = ?',
                'ReorderLevel = ?',
                'UpdatedAt = NOW()',
            ];
            const params = [
                productName ?? null,
                specificationCode ?? null,
                size ?? null,
                description ?? null,
                money.num(length),
                unit ?? null,
                supplierId == null || supplierId === '' ? null : Number(supplierId),
                reorderLevel == null || reorderLevel === '' ? 5 : money.num(reorderLevel),
            ];
            if (allowPricing) {
                sets.push('Price = ?', 'Cost = ?');
                params.push(money.round2(money.num(price)), money.round2(money.num(cost)));
            }
            params.push(id);
            await tx.execute(`UPDATE Inventory SET ${sets.join(', ')} WHERE InventoryID = ?`, params);

            let movement = null;
            if (hasQty) {
                const targetQty = money.round2(money.num(qty));
                const delta = money.round2(targetQty - prevQty);
                if (Math.abs(delta) > 0.0001) {
                    movement = await ledger.recordMovement({
                        inventoryId: id,
                        type: 'ADJUST',
                        qtyChange: delta,
                        notes: notes ? String(notes).slice(0, 200) : 'Inventory manual edit',
                        allowNegative: false,
                        tx,
                    });
                }
            }
            return { movement };
        });

        res.json({ success: true, newQty: result.movement ? result.movement.newQty : undefined });
    } catch (err) {
        res.status(err.httpStatus || 500).json({ error: err.message, code: err.code });
    }
});


router.delete('/api/inventory/:id', adminOnly, async (req, res) => {
    try {
        const id = sql.n(req.params.id);
        const check = await connection.query(`SELECT InvoiceItemID FROM InvoiceItems WHERE InventoryID = ${id}`);
        if (check.length > 0) return res.status(400).json({ error: 'Cannot delete: item is used in invoice history' });

        await connection.execute(`DELETE FROM Inventory WHERE InventoryID = ${id}`);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


// Record a stock purchase through the single canonical Hydraulic GRN path
// (`proc.receiveGoodsAsync`), ensuring `GoodsReceipts`, `StockMovements`, GL 1300/2150,
// WAC cost updates, and legacy `Purchases` history stay atomically aligned.
// Price-only logs (`qty === 0`) update supplier/last-purchase metadata under `FOR UPDATE`.
router.post('/api/inventory/:id/purchase', adminOnly, async (req, res) => {
    try {
        const id = sql.n(req.params.id);
        const b = req.body || {};
        const unitPrice = money.round2(money.num(b.unitPrice));
        const qty = money.round2(money.num(b.qty));
        if (!(unitPrice > 0)) return res.status(400).json({ error: 'A positive unit price is required' });
        if (qty < 0) return res.status(400).json({ error: 'Purchase quantity cannot be negative' });

        const receiptDate = (b.date && /^\d{4}-\d{2}-\d{2}/.test(String(b.date)))
            ? String(b.date).slice(0, 10)
            : new Date().toISOString().slice(0, 10);
        const actor = (req.user && (req.user.username || req.user.sub)) || null;
        const key = req.headers['idempotency-key'] || b.idempotencyKey || null;

        const out = await invoiceMutex.runExclusive(() => runIdempotentTxAsync({
            key,
            actorId: actor || 'admin',
            operation: 'inventory_purchase',
            reqBody: { inventoryId: id, ...b },
            workFn: async (tx) => {
                const invRows = await tx.query(
                    'SELECT InventoryID, ProductName, Qty, Cost FROM Inventory WHERE InventoryID = ? FOR UPDATE',
                    [id]
                );
                if (!invRows || invRows.length === 0) {
                    const e = new Error('Inventory item not found');
                    e.httpStatus = 404;
                    throw e;
                }
                const inv = invRows[0];

                if (qty > 0) {
                    const grn = await proc.receiveGoodsAsync({
                        supplierId: b.supplierId != null && b.supplierId !== '' ? Number(b.supplierId) : null,
                        receiptDate,
                        notes: b.notes || null,
                        postedBy: actor,
                        recordLegacyPurchase: true,
                        items: [{
                            inventoryId: id,
                            description: inv.ProductName || `Item #${id}`,
                            qty,
                            unitPrice,
                        }],
                    }, tx);
                    const mv = grn.movements && grn.movements[0];
                    return {
                        success: true,
                        newQty: mv ? mv.newQty : undefined,
                        grnId: grn.grnId,
                        grnNo: grn.grnNo,
                        posting: grn.posting,
                    };
                }

                // Price-only purchase log (qty === 0): update last purchase metadata & log Purchases row
                const sets = ['LastPurchasePrice = ?', 'LastPurchaseDate = ?', 'UpdatedAt = NOW()'];
                const params = [unitPrice, receiptDate];
                if (b.supplierId != null && b.supplierId !== '') {
                    sets.push('SupplierID = ?');
                    params.push(Number(b.supplierId));
                }
                if (b.updateCost) {
                    sets.push('Cost = ?');
                    params.push(unitPrice);
                }
                params.push(id);
                await tx.execute(`UPDATE Inventory SET ${sets.join(', ')} WHERE InventoryID = ?`, params);
                await tx.execute(
                    `INSERT INTO Purchases (InventoryID, SupplierID, Qty, UnitPrice, PurchaseDate, Notes, CreatedAt)
                     VALUES (?, ?, 0, ?, ?, ?, NOW())`,
                    [id, b.supplierId != null && b.supplierId !== '' ? Number(b.supplierId) : null, unitPrice, receiptDate, b.notes || null]
                );
                return { success: true, newQty: money.num(inv.Qty) };
            },
        }));

        if (out.replayed) res.setHeader('Idempotent-Replayed', 'true');
        res.status(out.status).json(out.body);
    } catch (err) {
        res.status(err.httpStatus || 500).json({ error: err.message, code: err.code });
    }
});


router.get('/api/ratecard', async (req, res) => {
    try {
        const rows = await loadRateCard();
        // Savings vs the Mid outside band, and our margin — for the Rate Card view.
        const withSavings = rows.map((r) => ({
            ...r,
            savingsPerUnit: money.round2(r.outsideMid - r.ourPrice),
            savingsPct: r.outsideMid > 0 ? money.round2(((r.outsideMid - r.ourPrice) / r.outsideMid) * 100) : 0,
            marginPct: r.ourPrice > 0 ? money.round2(((r.ourPrice - r.ourCost) / r.ourPrice) * 100) : 0,
        }));
        res.json(withSavings);
    } catch (err) {
        res.status(500).json({ error: 'Could not load rate card. Run "npm run migrate" first. ' + err.message });
    }
});

// Crimping rates from the Rate Card, by hose size — feeds the invoice
// "Add Crimping" picker (charge = per-end rate × number of ends). Read-only, so
// any role may fetch it while billing.
router.get('/api/ratecard/crimping', async (req, res) => {
    try {
        const rows = await connection.query(
            "SELECT RateID, Label, SizeCode, SizeInch, Unit, OurCost, OurPrice FROM RateCard WHERE Category = 'crimping' ORDER BY SizeInch"
        );
        res.json(rows.map((r) => ({
            rateId: r.RateID,
            label: r.Label,
            sizeCode: r.SizeCode,
            sizeInch: r.SizeInch,
            unit: r.Unit || 'end',
            ourCost: money.round2(r.OurCost),
            ourPrice: money.round2(r.OurPrice),
        })));
    } catch (err) {
        res.status(500).json({ error: 'Could not load crimping rates. Run "npm run migrate" first. ' + err.message });
    }
});

// Column list + value tuple shared by Rate Card insert/update.

router.post('/api/ratecard', adminOnly, async (req, res) => {
    try {
        const b = req.body || {};
        if (!String(b.label || '').trim()) return res.status(400).json({ error: 'Label is required' });
        await connection.execute(
            `INSERT INTO RateCard (Category, Spec, SizeCode, SizeInch, Label, Unit, OurCost, OurPrice, OutsideLow, OutsideMid, OutsideHigh, OutsidePrice, UpdatedAt)
             VALUES (${sql.q(b.category || 'hose')}, ${sql.q(b.spec)}, ${sql.q(b.sizeCode)}, ${sql.n(b.sizeInch, 0)}, ${sql.q(b.label)}, ${sql.q(b.unit || 'm')}, ${sql.n(b.ourCost, 0)}, ${sql.n(b.ourPrice, 0)}, ${sql.n(b.outsideLow, 0)}, ${sql.n(b.outsideMid, 0)}, ${sql.n(b.outsideHigh, 0)}, ${sql.n(b.outsideMid, 0)}, Now())`
        );
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


router.put('/api/ratecard/:id', adminOnly, async (req, res) => {
    try {
        const id = sql.n(req.params.id);
        await connection.execute(`UPDATE RateCard SET ${rateCardSet(req.body || {})} WHERE RateID = ${id}`);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


router.delete('/api/ratecard/:id', adminOnly, async (req, res) => {
    try {
        await connection.execute(`DELETE FROM RateCard WHERE RateID = ${sql.n(req.params.id)}`);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


router.get('/api/inventory/export', async (req, res) => {
    try {
        const data = await connection.query('SELECT * FROM Inventory ORDER BY InventoryID ASC');
        const ws = xlsx.utils.json_to_sheet(data);
        const wb = xlsx.utils.book_new();
        xlsx.utils.book_append_sheet(wb, ws, 'Inventory');
        const buffer = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
        res.setHeader('Content-Disposition', 'attachment; filename="Inventory_Export.xlsx"');
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.send(buffer);
    } catch (err) {
        res.status(500).send('Error generating export');
    }
});


router.post('/api/inventory/import', upload.single('file'), async (req, res) => {
    if (!req.file) return res.status(400).send('No file uploaded');

    const allowPricing = canEditPricing(req);

    try {
        const workbook = xlsx.readFile(req.file.path);
        const sheetName = workbook.SheetNames[0];
        const sheet = workbook.Sheets[sheetName];
        const data = xlsx.utils.sheet_to_json(sheet);

        if (!allowPricing) {
            const hasPricingColumns = data.some((row) =>
                (row.Price !== undefined && row.Price !== null && String(row.Price).trim() !== '') ||
                (row.Cost !== undefined && row.Cost !== null && String(row.Cost).trim() !== '') ||
                (row.MarketMid !== undefined && row.MarketMid !== null && String(row.MarketMid).trim() !== '')
            );
            if (hasPricingColumns) {
                return res.status(403).json({
                    error: 'Permission denied: only administrators or users with hydraulic.pricing.manage may import Cost, Price, or MarketMid values.',
                });
            }
        }

        const runImport = async (tx) => {
            let processed = 0;
            const hasTx = typeof connection.withTransaction === 'function';

            for (const row of data) {
                if (!row.ProductName && !row.UniqueID) continue;

                let uniqueId = row.UniqueID;
                if (!uniqueId && row.ProductName) {
                    uniqueId = row.ProductName.toUpperCase().replace(/[^A-Z0-9]/g, '-');
                }

                const length = money.num(row.Length);
                const qty = money.num(row.Qty);
                const price = allowPricing ? money.num(row.Price) : 0;
                const cost = allowPricing ? money.num(row.Cost) : 0;
                const hasMarketMid = allowPricing && row.MarketMid != null && row.MarketMid !== '';
                const marketMid = hasMarketMid ? money.num(row.MarketMid) : 0;

                const existing = await tx.query(
                    `SELECT InventoryID, Qty FROM Inventory WHERE UniqueID = ${sql.q(uniqueId)}${hasTx ? ' FOR UPDATE' : ''}`
                );
                if (existing.length > 0) {
                    const priceClause = allowPricing
                        ? `, Price = ${price}, Cost = ${cost}${hasMarketMid ? `, MarketMid = ${marketMid}` : ''}`
                        : '';
                    await tx.execute(`UPDATE Inventory SET
                        ProductName = ${sql.q(row.ProductName)}, SpecificationCode = ${sql.q(row.SpecificationCode)}, [Size] = ${sql.q(row.Size)}, Description = ${sql.q(row.Description)},
                        [Length] = ${length}, Unit = ${sql.q(row.Unit || 'Nos')}${priceClause}, UpdatedAt = Now()
                        WHERE UniqueID = ${sql.q(uniqueId)}`);
                    if (hasTx && row.Qty !== undefined && row.Qty !== null && String(row.Qty).trim() !== '' && existing[0].Qty !== undefined) {
                        const delta = money.round2(qty - money.num(existing[0].Qty));
                        if (Math.abs(delta) > 0.0001) {
                            await ledger.recordMovement({
                                inventoryId: Number(existing[0].InventoryID),
                                type: 'ADJUST',
                                qtyChange: delta,
                                notes: 'Inventory Excel import',
                                allowNegative: false,
                                tx,
                            });
                        }
                    }
                } else {
                    const ins = await tx.execute(`INSERT INTO Inventory (UniqueID, ProductName, SpecificationCode, [Size], Description, [Length], Qty, Unit, Price, Cost, MarketMid, CreatedAt, UpdatedAt)
                        VALUES (${sql.q(uniqueId)}, ${sql.q(row.ProductName)}, ${sql.q(row.SpecificationCode)}, ${sql.q(row.Size)}, ${sql.q(row.Description)}, ${length}, 0, ${sql.q(row.Unit || 'Nos')}, ${price}, ${cost}, ${hasMarketMid ? marketMid : 0}, Now(), Now())`);
                    if (hasTx && qty > 0 && ins && Number(ins.lastInsertRowid) > 0) {
                        await ledger.recordMovement({
                            inventoryId: Number(ins.lastInsertRowid),
                            type: 'IN',
                            qtyChange: qty,
                            notes: 'Inventory Excel import (opening)',
                            tx,
                        });
                    }
                }
                processed++;
            }
            return processed;
        };

        const processed = typeof connection.withTransaction === 'function'
            ? await connection.withTransaction(runImport)
            : await runImport(connection);

        res.json({ success: true, processed });
    } catch (err) {
        res.status(500).send(err.message);
    } finally {
        if (req.file && fs.existsSync(req.file.path)) {
            try { fs.unlinkSync(req.file.path); } catch (_) {}
        }
    }
});


router.get('/api/costs/compare', async (req, res) => {
    try {
        const data = await getCostComparison();
        res.json(data);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: err.message });
    }
});


router.get('/api/costs/export', async (req, res) => {
    try {
        const data = await getCostComparison();

        const excelData = data.map((row) => ({
            'Category': row.category,
            'Specification': row.name,
            'Unit': row.unit,
            'Our Cost': row.ourCost,
            'Our Price': row.ourPrice,
            'Outside Low': row.outsideLow,
            'Outside Mid': row.outsideMid,
            'Outside High': row.outsideHigh,
            'Savings vs Mid (%)': row.savingsPct + '%',
            'Our Margin (%)': row.marginPct + '%',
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
        xlsx.utils.book_append_sheet(wb, ws, 'Cost Comparison');
        const buffer = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
        res.setHeader('Content-Disposition', 'attachment; filename="Cost_Comparison.xlsx"');
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.send(buffer);
    } catch (err) {
        console.error(err);
        res.status(500).send('Error generating export');
    }
});


module.exports = router;
