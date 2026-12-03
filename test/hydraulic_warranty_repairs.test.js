'use strict';

/**
 * Integration tests for Hydraulic Hose Shop Warranty Repairs & Rework Workflow:
 *   1. Migration 0021: GL 6500 account + additive warranty/labour-payout columns
 *   2. Material Fault Warranty Repair (PayTechnicianLabour = 1):
 *      - Zero customer GrandTotal / Balance; PaymentStatus = 'Warranty'
 *      - Replacement stock deducted & logged
 *      - GL posts Dr 6500 / Cr 1300 (ZERO AR 1200 / ZERO Sales 4100/4200)
 *      - Payment attempt rejected with 409; reclassify rejected with 400
 *      - Technician labour enters unbilled pool & Labour Bill workflow + PDF badge
 *      - Job Profit reflects honest warranty cost absorption (-OurCost)
 *      - Printable Warranty Repair Note HTML renders no-charge banner & fault info
 *   3. Crimping Fault Warranty Repair (PayTechnicianLabour = 0, Internal Fleet):
 *      - Default unpaid rework: excluded from unbilled labour pool (TechChargePaid = 1)
 *      - W1CostStatus stamped 'SHOP_OVERHEAD' (never double-charges vehicle P&L)
 *      - GL posts Dr 6500 / Cr 1300
 *   4. Validation & Receivables isolation
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-hyd-warranty-'));
const srcHydDb = path.join(__dirname, '..', 'data', 'hydraulic.db');
const srcHydKey = path.join(__dirname, '..', 'data', 'hydraulic_labour_bill.key');
const tmpHydDb = path.join(tmpDir, 'hydraulic.db');
const tmpHydKey = path.join(tmpDir, 'hydraulic_labour_bill.key');

fs.copyFileSync(srcHydDb, tmpHydDb);
if (fs.existsSync(srcHydKey)) fs.copyFileSync(srcHydKey, tmpHydKey);

process.env.NODE_ENV = 'test';
process.env.MULTIDB = '0';
process.env.DB_PATH = path.join(tmpDir, 'wo.db');
process.env.HYDRAULIC_ENABLED = '1';
process.env.HYDRAULIC_DB = tmpHydDb;
process.env.HYDRAULIC_LABOUR_BILL_KEY_PATH = tmpHydKey;
process.env.BACKUP_DIR = path.join(tmpDir, 'backups');
process.env.UPLOAD_DIR = path.join(tmpDir, 'uploads');
process.env.CEYPETCO_SYNC_ENABLED = '0';

const w1Db = require('../src/db');
const auth = require('../src/lib/auth');

w1Db.migrate();
w1Db.run('INSERT OR IGNORE INTO roles (name, label) VALUES (?, ?)', 'admin', 'Administrator');

const app = require('../src/server');
const hydraulic = require('../src/hydraulic');
const hConn = require('../src/hydraulic/db');

let server;
let baseUrl;

function createAdmin(username, password) {
  const hash = auth.hashPassword(password);
  const info = w1Db.run(
    'INSERT INTO users (username, full_name, password_hash, active, must_change_password) VALUES (?, ?, ?, 1, 0)',
    username, username, hash
  );
  const uid = Number(info.lastInsertRowid);
  const role = w1Db.get('SELECT id FROM roles WHERE name = ?', 'admin');
  w1Db.run('INSERT OR IGNORE INTO user_roles (user_id, role_id) VALUES (?, ?)', uid, role.id);
  return uid;
}

async function login(username, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
  return { status: res.status, cookie };
}

test('Hydraulic Warranty Repairs & Rework Workflow', async (t) => {
  await hydraulic.init({ startSchedulers: false, backup: false, log: () => {} });

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  t.after(async () => {
    if (server) await new Promise((r) => server.close(r));
    try { hydraulic.shutdown(); } catch {}
    try { w1Db.rawDb.close(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  createAdmin('w_admin', 'StrongWarrantyPass123!');
  const admin = await login('w_admin', 'StrongWarrantyPass123!');
  assert.strictEqual(admin.status, 200);

  const db = hConn._db;

  // Pick a real stocked inventory item with positive Cost and Qty >= 10
  const stockItem = db.prepare('SELECT InventoryID, ProductName, Unit, Qty, Cost, Price FROM Inventory WHERE Qty >= 10 AND Cost > 0 ORDER BY InventoryID ASC LIMIT 1').get();
  assert.ok(stockItem, 'Expected at least one stocked inventory item with positive Cost');

  // Pick an existing finalized invoice to link as OriginalInvoiceID
  const origInv = db.prepare("SELECT InvoiceID, InvoiceNo, BilledToName FROM Invoices WHERE Status = 'Finalized' ORDER BY InvoiceID DESC LIMIT 1").get();
  assert.ok(origInv, 'Expected an existing finalized invoice');

  await t.test('1. Migration 0021 seeded GL 6500 & additive warranty columns', () => {
    const acc6500 = db.prepare("SELECT Code, Name, Type FROM Accounts WHERE Code = '6500'").get();
    assert.ok(acc6500, 'GL Account 6500 must exist');
    assert.strictEqual(acc6500.Type, 'expense');
    assert.match(acc6500.Name, /Warranty/i);

    const invCols = db.prepare('PRAGMA table_info(Invoices)').all().map((c) => c.name);
    for (const col of ['IsWarranty', 'WarrantyFaultType', 'PayTechnicianLabour', 'OriginalInvoiceID', 'OriginalInvoiceNo', 'WarrantyNotes']) {
      assert.ok(invCols.includes(col), `Invoices missing column ${col}`);
    }
    const itemCols = db.prepare('PRAGMA table_info(InvoiceItems)').all().map((c) => c.name);
    assert.ok(itemCols.includes('LabourPayRate'));
    assert.ok(itemCols.includes('LabourPayAmount'));
  });

  let matWarrantyId;
  let matWarrantyNo;

  await t.test('2. Material Fault Warranty Repair: Rs. 0 to customer, stock deducted, GL 6500 posted, technician labour PAID via Labour Bills', async () => {
    const beforeQty = Number(db.prepare('SELECT Qty FROM Inventory WHERE InventoryID = ?').get(stockItem.InventoryID).Qty);

    const res = await fetch(`${baseUrl}/api/hydraulic/invoices/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        invoiceDate: '2026-12-03',
        isInternal: false,
        isWarranty: true,
        warrantyFaultType: 'MATERIAL_FAULT',
        // Omit payTechnicianLabour -> must default to TRUE for MATERIAL_FAULT
        originalInvoiceId: origInv.InvoiceID,
        warrantyNotes: 'Hose pinhole leak at ferrule — supplier batch defect',
        billedToName: 'Sathkumara',
        items: [
          {
            inventoryId: stockItem.InventoryID,
            description: stockItem.ProductName,
            unit: stockItem.Unit || 'Nos',
            qty: 2,
            rate: stockItem.Price || 1000, // Server must force customer rate to 0!
          },
          {
            inventoryId: null,
            description: 'Crimping charge — 1/2" (2-wire, 2 ends)',
            unit: 'end',
            qty: 2,
            rate: 600, // Customer pays 0, technician gets 2 × 600 = 1,200!
            labourPayRate: 600,
          },
        ],
      }),
    });
    assert.strictEqual(res.status, 200);
    const data = await res.json();
    assert.strictEqual(data.success, true);
    assert.strictEqual(data.totals.grandTotal, 0);
    assert.strictEqual(data.totals.subTotal, 0);
    matWarrantyId = data.invoiceId;
    matWarrantyNo = data.invoiceNo;

    // 2a. Verify DB header & items
    const invRow = db.prepare('SELECT * FROM Invoices WHERE InvoiceID = ?').get(matWarrantyId);
    assert.strictEqual(invRow.IsWarranty, 1);
    assert.strictEqual(invRow.WarrantyFaultType, 'MATERIAL_FAULT');
    assert.strictEqual(invRow.PayTechnicianLabour, 1);
    assert.strictEqual(invRow.OriginalInvoiceID, origInv.InvoiceID);
    assert.strictEqual(invRow.OriginalInvoiceNo, origInv.InvoiceNo);
    assert.strictEqual(invRow.GrandTotal, 0);
    assert.strictEqual(invRow.TechChargePaid, 0);
    assert.strictEqual(invRow.W1CostStatus, 'SHOP_OVERHEAD');

    const lineRows = db.prepare('SELECT * FROM InvoiceItems WHERE InvoiceID = ? ORDER BY InvoiceItemID ASC').all(matWarrantyId);
    assert.strictEqual(lineRows.length, 2);
    assert.strictEqual(lineRows[0].Rate, 0);
    assert.strictEqual(lineRows[0].Amount, 0);
    assert.strictEqual(lineRows[1].Rate, 0);
    assert.strictEqual(lineRows[1].Amount, 0);
    assert.strictEqual(lineRows[1].LabourPayRate, 600);
    assert.strictEqual(lineRows[1].LabourPayAmount, 1200);

    // 2b. Inventory deducted accurately
    const afterQty = Number(db.prepare('SELECT Qty FROM Inventory WHERE InventoryID = ?').get(stockItem.InventoryID).Qty);
    assert.strictEqual(Math.round((beforeQty - afterQty) * 100) / 100, 2);

    // 2c. GL Entry posts Dr 6500 / Cr 1300 ONLY (no 1200 AR, no 4100/4200 Sales)
    const je = db.prepare("SELECT * FROM JournalEntries WHERE SourceType = 'invoice' AND SourceID = ?").get(String(matWarrantyId));
    assert.ok(je, 'JournalEntry must be created for warranty replacement stock');
    const jLines = db.prepare(`
      SELECT a.Code, jl.Debit, jl.Credit
        FROM JournalLines jl JOIN Accounts a ON a.AccountID = jl.AccountID
       WHERE jl.JournalID = ?
    `).all(je.JournalID);
    const expectedCost = Math.round(2 * Number(stockItem.Cost) * 100) / 100;
    const dr6500 = jLines.find((l) => l.Code === '6500');
    const cr1300 = jLines.find((l) => l.Code === '1300');
    assert.ok(dr6500 && dr6500.Debit === expectedCost, 'GL must debit 6500 Warranty Expense');
    assert.ok(cr1300 && cr1300.Credit === expectedCost, 'GL must credit 1300 Inventory');
    assert.ok(!jLines.some((l) => ['1200', '4100', '4200'].includes(l.Code)), 'Warranty must never hit AR or Sales accounts');

    // 2d. Payment recording blocked with 409; reclassify blocked with 400
    const payRes = await fetch(`${baseUrl}/api/hydraulic/invoices/${matWarrantyId}/payments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({ amount: 500, method: 'Cash', date: '2026-12-03' }),
    });
    assert.strictEqual(payRes.status, 409);

    const recRes = await fetch(`${baseUrl}/api/hydraulic/invoices/${matWarrantyId}/reclassify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({ isInternal: true, reason: 'test' }),
    });
    assert.strictEqual(recRes.status, 400);

    // 2e. Enters Unbilled Labour Pool with Rs. 1,200 & can be turned into a Labour Bill
    const unbilledRes = await fetch(`${baseUrl}/api/hydraulic/labour-bills/unbilled`, {
      headers: { Cookie: admin.cookie },
    });
    assert.strictEqual(unbilledRes.status, 200);
    const unbilledData = await unbilledRes.json();
    const wUnbilled = (unbilledData.allItems || []).find((i) => i.InvoiceID === matWarrantyId);
    assert.ok(wUnbilled, 'Material-fault warranty job must enter Unbilled Labour Pool');
    assert.strictEqual(wUnbilled.Crimping, 1200);
    assert.strictEqual(wUnbilled.LineTotal, 1200);
    assert.strictEqual(wUnbilled.IsWarranty, true);
    assert.strictEqual(wUnbilled.WarrantyFaultType, 'MATERIAL_FAULT');

    const createLbRes = await fetch(`${baseUrl}/api/hydraulic/labour-bills/create-selected`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({ invoiceIds: [matWarrantyId], reason: 'Warranty material fault payout' }),
    });
    assert.strictEqual(createLbRes.status, 200);
    const createdLb = await createLbRes.json();
    assert.strictEqual(createdLb.totalAmount, 1200);
    assert.strictEqual(createdLb.jobCount, 1);

    // Labour Bill HTML renders WARRANTY · MATERIAL FAULT badge
    const lbHtmlRes = await fetch(`${baseUrl}/api/hydraulic/labour-bills/${createdLb.billId}/html`, {
      headers: { Cookie: admin.cookie },
    });
    assert.strictEqual(lbHtmlRes.status, 200);
    const lbHtml = await lbHtmlRes.text();
    assert.match(lbHtml, /WARRANTY · MATERIAL FAULT/);
    assert.match(lbHtml, /1,200\.00/);

    // Printable Warranty Repair Note HTML renders cleanly
    const invHtmlRes = await fetch(`${baseUrl}/api/hydraulic/invoices/${matWarrantyId}/html`, {
      headers: { Cookie: admin.cookie },
    });
    assert.strictEqual(invHtmlRes.status, 200);
    const invHtml = await invHtmlRes.text();
    assert.match(invHtml, /WARRANTY REPAIR — NO CHARGE \(Rs\. 0\.00\)/);
    assert.match(invHtml, /WARRANTY <span>REPAIR<\/span> NOTE/);
    assert.match(invHtml, /Material Fault/);
    assert.match(invHtml, /Total Payable \(Warranty\)/);
  });

  await t.test('3. Crimping Fault Warranty Repair (Internal Fleet): Unpaid rework excluded from Labour Bills & Vehicle P&L', async () => {
    const res = await fetch(`${baseUrl}/api/hydraulic/invoices/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        invoiceDate: '2026-12-03',
        isInternal: true,
        isWarranty: true,
        warrantyFaultType: 'CRIMPING_FAULT',
        // Omit payTechnicianLabour -> must default to FALSE (0) for CRIMPING_FAULT
        billedToName: 'HEX-18',
        warrantyNotes: 'Crimp collar slipped under pressure test — rework',
        items: [
          {
            inventoryId: stockItem.InventoryID,
            description: stockItem.ProductName,
            unit: stockItem.Unit || 'Nos',
            qty: 1,
            rate: stockItem.Price || 1000,
          },
          {
            inventoryId: null,
            description: 'Crimping charge — 1/2" (2-wire, 2 ends)',
            unit: 'end',
            qty: 2,
            rate: 600,
            labourPayRate: 600,
          },
        ],
      }),
    });
    assert.strictEqual(res.status, 200);
    const data = await res.json();
    assert.strictEqual(data.totals.grandTotal, 0);

    const invRow = db.prepare('SELECT * FROM Invoices WHERE InvoiceID = ?').get(data.invoiceId);
    assert.strictEqual(invRow.IsWarranty, 1);
    assert.strictEqual(invRow.WarrantyFaultType, 'CRIMPING_FAULT');
    assert.strictEqual(invRow.PayTechnicianLabour, 0);
    assert.strictEqual(invRow.TechChargePaid, 1);
    assert.strictEqual(invRow.W1CostStatus, 'SHOP_OVERHEAD');

    // LabourPayAmount must be 0 on unpaid rework
    const labLine = db.prepare('SELECT LabourPayAmount FROM InvoiceItems WHERE InvoiceID = ? AND InventoryID IS NULL').get(data.invoiceId);
    assert.strictEqual(labLine.LabourPayAmount, 0);

    // Must NOT appear in Unbilled Labour Pool
    const unbilledRes = await fetch(`${baseUrl}/api/hydraulic/labour-bills/unbilled`, {
      headers: { Cookie: admin.cookie },
    });
    const unbilledData = await unbilledRes.json();
    assert.ok(!(unbilledData.allItems || []).some((i) => i.InvoiceID === data.invoiceId), 'Crimping-fault unpaid rework must NOT enter Unbilled Labour Pool');

    // Job Profit Analysis reflects both warranty jobs honestly (negative profit, warranty summary counts)
    const jpRes = await fetch(`${baseUrl}/api/hydraulic/job-profit?from=2026-12-03&to=2026-12-03`, {
      headers: { Cookie: admin.cookie },
    });
    assert.strictEqual(jpRes.status, 200);
    const jpData = await jpRes.json();
    assert.strictEqual(jpData.totals.warranty.count, 2);
    assert.strictEqual(jpData.totals.warranty.materialFaultCount, 1);
    assert.strictEqual(jpData.totals.warranty.workmanshipFaultCount, 1);
    assert.strictEqual(jpData.totals.warranty.payableLabour, 1200);
    assert.strictEqual(jpData.totals.ourBill, 0);
    assert.ok(jpData.totals.profit < 0, 'Warranty-only period must show negative net profit (warranty cost absorption)');
  });

  await t.test('4. Validation & Receivables Isolation', async () => {
    // Missing/invalid fault type rejected with 400
    const badRes = await fetch(`${baseUrl}/api/hydraulic/invoices/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
      body: JSON.stringify({
        invoiceDate: '2026-12-03',
        isWarranty: true,
        warrantyFaultType: 'INVALID_CAUSE',
        billedToName: 'Test Customer',
        items: [{ inventoryId: null, description: 'Crimping charge', unit: 'end', qty: 1, rate: 500 }],
      }),
    });
    assert.strictEqual(badRes.status, 400);

    // Receivables must never list zero-charge warranty invoices
    const recRes = await fetch(`${baseUrl}/api/hydraulic/receivables`, {
      headers: { Cookie: admin.cookie },
    });
    assert.strictEqual(recRes.status, 200);
    const recData = await recRes.json();
    assert.ok(!(recData.invoices || []).some((i) => i.invoiceNo === matWarrantyNo), 'Warranty invoice must never appear in Receivables');
  });
});
