'use strict';

/**
 * PR 5C Hydraulic GL, AR, Credits, Reconciliation & Frontend Integrity Suite
 * (`fix/hydraulic-gl-and-ar-integrity`)
 *
 * Part A (Offline Unit & Static Guardrails — zero DB required, runs in `test:unit` & `npm test`):
 *   1. Static & packaging guardrails: package.json registration (`test`, `test:unit`, `test:pg`),
 *      zero new SQL migrations beyond 009, `public/app.js` intact, zero SQLite runtime imports,
 *      canonical restock wiring in `InventoryPage.tsx` + built `public/hydraulic/hyd-module.js`,
 *      `JobProfitPage.tsx` Colombo date range hygiene, `reconciliation.js` negative-stock coverage,
 *      `ledger.js` advisory lock + `FOR UPDATE`, `payments.js` cross-customer guard, and `credits.js`
 *      4-eyes + `ExpiresAt` checks.
 *   2. Offline unit: `hydraulic-frontend/src/utils/format.ts` (`getColomboMonthRange` & `formatDate`)
 *      preserves exact `Asia/Colombo` (`UTC+05:30`) calendar boundaries across UTC midnight and leap years.
 *   3. Offline unit: `reconcileInventoryAsync` includes negative-qty stock items in subledger valuation
 *      and exposes `negativeItemCount`, `negativeValuation`, `hasNegativeStock`, and `negativeItems`.
 *   4. Offline unit: `nextEntryNoAsync` acquires `pg_advisory_xact_lock(hashtext(?))` before reading
 *      `JournalEntries` and increments sequence numbers deterministically.
 *
 * Part B (Live PostgreSQL 16 Integration — gated on `DATABASE_URL`):
 *   5. Canonical Hydraulic restock (`POST /api/inventory/:id/purchase`) with `Idempotency-Key` replay.
 *   6. AR payment allocation & cross-customer reallocation rejection (`409 CROSS_CUSTOMER_PAYMENT` /
 *      `409 CROSS_CUSTOMER_REALLOCATION`) plus valid same-customer reallocation.
 *   7. Concurrent GL `postEntryAsync` / `nextEntryNoAsync` (8 parallel postings -> 8 unique sequential
 *      `EntryNo`s) and concurrent `reverseEntryAsync` race (5 parallel calls -> 1 succeeds, 4 fail `409`).
 *   8. Credit note dual-control & `ExpiresAt` enforcement: direct `/refund` without approval blocked (`409`),
 *      case-variant self-approval blocked (`403`), expired approval blocked on approve (`409`) and execute
 *      (`409`), and valid 4-eyes flow succeeds + replay blocked (`409`).
 *   9. Live PostgreSQL `reconcileInventoryAsync` surfaces negative-qty stock in valuation and variance.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');
const express = require('express');
const ts = require('typescript');

const ROOT = path.join(__dirname, '..');
const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function loadTranspiledTsModule(relPath) {
  const source = readText(relPath);
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020,
      esModuleInterop: true,
    },
    fileName: relPath,
  });
  const mod = { exports: {} };
  const fn = new vm.Script(`(function(exports, require, module) {\n${transpiled.outputText}\n})`, {
    filename: relPath,
  }).runInThisContext();
  fn(mod.exports, require, mod);
  return mod.exports;
}

// ===========================================================================
// Part A: Offline Unit & Static Guardrails (Zero DB)
// ===========================================================================

test('PR 5C static guardrails: scripts, zero migrations, canonical restock, GL/AR/credits/reconciliation & date hygiene', () => {
  const pkg = JSON.parse(readText('package.json'));
  for (const scriptName of ['test', 'test:unit', 'test:pg']) {
    assert.match(
      String(pkg.scripts[scriptName] || ''),
      /test\/hydraulic_phase5c_gl_and_ar\.test\.js/,
      `package.json scripts.${scriptName} must register test/hydraulic_phase5c_gl_and_ar.test.js`
    );
  }

  // Zero new SQL migrations beyond 009
  const migFiles = fs.readdirSync(path.join(ROOT, 'src', 'db', 'pg_migrations'))
    .filter((f) => f.endsWith('.sql'))
    .sort();
  assert.equal(migFiles[migFiles.length - 1], '009_canonical_costing_constraints.sql');

  // Never delete public/app.js
  assert.ok(fs.existsSync(path.join(ROOT, 'public', 'app.js')), 'public/app.js must remain intact');

  // Zero SQLite runtime imports in modified Hydraulic backend modules
  for (const rel of [
    'src/hydraulic/routes/payments.js',
    'src/hydraulic/services/ledger.js',
    'src/hydraulic/routes/credits.js',
    'src/hydraulic/services/reconciliation.js',
  ]) {
    const src = readText(rel);
    assert.doesNotMatch(src, /better-sqlite3|sqlite3/i, `${rel} must not import SQLite`);
  }

  // 1. Canonical Hydraulic restock wiring in InventoryPage.tsx & rebuilt hyd-module.js
  const invPage = readText('hydraulic-frontend/src/pages/InventoryPage.tsx');
  assert.match(invPage, /import\s*\{[^}]*\bapiMutate\b[^}]*\}\s*from\s*['"]\.\.\/api\/client['"]/);
  const restockStart = invPage.indexOf('const handleSubmitRestock');
  const restockEnd = invPage.indexOf('// Statistics', restockStart);
  assert.ok(restockStart > 0 && restockEnd > restockStart, 'Could not locate handleSubmitRestock in InventoryPage.tsx');
  const restockBlock = invPage.slice(restockStart, restockEnd);
  assert.match(restockBlock, /apiMutate[\s\S]*\/inventory\/\$\{purchaseItem\.InventoryID\}\/purchase/);
  assert.doesNotMatch(restockBlock, /method:\s*['"]PUT['"]/, 'handleSubmitRestock must not use legacy direct PUT qty overwrite');

  const builtBundle = readText('public/hydraulic/hyd-module.js');
  assert.doesNotThrow(() => new vm.Script(builtBundle, { filename: 'public/hydraulic/hyd-module.js' }));
  assert.match(builtBundle, /\/purchase/, 'Built public/hydraulic/hyd-module.js must include canonical /purchase restock call');

  // 2. AR cross-customer guard in payments.js
  const paySrc = readText('src/hydraulic/routes/payments.js');
  assert.match(paySrc, /CROSS_CUSTOMER_REALLOCATION/);
  assert.match(paySrc, /CROSS_CUSTOMER_PAYMENT/);
  assert.match(paySrc, /function sameInvoiceCustomer/);

  // 3. GL sequencing advisory lock & reversal FOR UPDATE + 409 in ledger.js
  const ledgerSrc = readText('src/hydraulic/services/ledger.js');
  assert.match(ledgerSrc, /pg_advisory_xact_lock\s*\(\s*hashtext\s*\(\s*\?\s*\)\s*\)/);
  assert.match(ledgerSrc, /FROM JournalEntries WHERE JournalID = \? FOR UPDATE/);
  assert.match(ledgerSrc, /ALREADY_REVERSED/);

  // 4. Credit dual-control & ExpiresAt enforcement in credits.js
  const creditsSrc = readText('src/hydraulic/routes/credits.js');
  assert.match(creditsSrc, /DUAL_CONTROL_REQUIRED/);
  assert.match(creditsSrc, /SELF_APPROVAL_PROHIBITED/);
  assert.match(creditsSrc, /APPROVAL_EXPIRED/);
  assert.match(creditsSrc, /isExpiredAt\s*\(/);

  // 5. Reconciliation negative-stock blind spot removed
  const reconSrc = readText('src/hydraulic/services/reconciliation.js');
  assert.doesNotMatch(reconSrc, /FROM\s+Inventory\s+WHERE\s+Qty\s*>\s*0/i, 'reconciliation.js must not filter out Qty < 0 items');
  assert.match(reconSrc, /negativeItemCount/);
  assert.match(reconSrc, /negativeItems/);

  // 6. JobProfitPage.tsx Asia/Colombo date hygiene (zero .toISOString().slice(0, 10))
  const jpSrc = readText('hydraulic-frontend/src/pages/JobProfitPage.tsx');
  assert.doesNotMatch(jpSrc, /\.toISOString\(\)\.slice\(0,\s*10\)/, 'JobProfitPage.tsx must not use UTC toISOString().slice(0, 10)');
  assert.match(jpSrc, /getColomboMonthRange\s*\(/);
});

test('PR 5C unit: JobProfitPage / format.ts Asia/Colombo month range & date display avoid UTC shift', () => {
  const fmt = loadTranspiledTsModule('hydraulic-frontend/src/utils/format.ts');

  // 2026-11-30T19:00:00Z is 2026-12-01 00:30 Asia/Colombo -> December, NOT November!
  const dec1Colombo = new Date('2026-11-30T19:00:00.000Z');
  assert.deepEqual(fmt.getColomboMonthRange(dec1Colombo), {
    from: '2026-12-01',
    to: '2026-12-31',
  });
  assert.equal(fmt.getColomboToday(dec1Colombo), '2026-12-01');

  // 2026-12-31T18:30:00Z is 2027-01-01 00:00 Asia/Colombo -> January 2027!
  const jan1Colombo = new Date('2026-12-31T18:30:00.000Z');
  assert.deepEqual(fmt.getColomboMonthRange(jan1Colombo), {
    from: '2027-01-01',
    to: '2027-01-31',
  });

  // Leap year February
  assert.deepEqual(fmt.getColomboMonthRange(new Date('2024-02-15T12:00:00.000Z')), {
    from: '2024-02-01',
    to: '2024-02-29',
  });

  // Bare YYYY-MM-DD and late-UTC timestamp both format cleanly without backward shift
  assert.equal(fmt.formatDate('2026-12-01'), '01 Dec 2026');
  assert.equal(fmt.formatDate('2026-11-30T19:00:00.000Z'), '01 Dec 2026');
});

test('PR 5C unit: reconcileInventoryAsync surfaces negative-stock valuation & variance (no WHERE Qty > 0 blind spot)', async () => {
  const recon = require('../src/hydraulic/services/reconciliation');
  const mockConn = {
    async query(sql) {
      const s = String(sql);
      if (/negativeItemCount/i.test(s)) {
        // +10,000 positive item + (-3,500) negative item = 6,500 net subledger
        return [{ stockValuation: 6500, itemCount: 2, negativeItemCount: 1, negativeValuation: -3500 }];
      }
      if (/WHERE\s+Qty\s*<\s*0/i.test(s)) {
        return [{ InventoryID: 99, UniqueID: 'NEG-01', ProductName: 'Negative Hose', Qty: -3.5, Cost: 1000, Valuation: -3500 }];
      }
      if (/FROM\s+Accounts/i.test(s)) {
        // GL 1300 still shows 10,000 -> variance must be -3,500!
        return [{ Type: 'asset', totalDebit: 10000, totalCredit: 0 }];
      }
      return [];
    },
  };

  const out = await recon.reconcileInventoryAsync(mockConn);
  assert.equal(out.subledgerValuation, 6500);
  assert.equal(out.glBalance, 10000);
  assert.equal(out.variance, -3500);
  assert.equal(out.isReconciled, false);
  assert.equal(out.hasNegativeStock, true);
  assert.equal(out.negativeItemCount, 1);
  assert.equal(out.negativeValuation, -3500);
  assert.equal(out.negativeItems.length, 1);
  assert.equal(out.negativeItems[0].UniqueID, 'NEG-01');
});

test('PR 5C unit: nextEntryNoAsync acquires period advisory lock before scanning JournalEntries', async () => {
  const ledgerSvc = require('../src/hydraulic/services/ledger');
  const calls = [];
  const mockTx = {
    supportsAdvisoryLock: true,
    async query(sql, params) {
      calls.push({ sql: String(sql), params });
      if (/pg_advisory_xact_lock/i.test(sql)) return [{ pg_advisory_xact_lock: '' }];
      return [{ EntryNo: 'JV/2026-12/0001' }, { EntryNo: 'JV/2026-12/0003' }];
    },
  };

  const nextNo = await ledgerSvc.nextEntryNoAsync(mockTx, '2026-12');
  assert.equal(nextNo, 'JV/2026-12/0004');
  assert.equal(calls.length, 2);
  assert.match(calls[0].sql, /pg_advisory_xact_lock\s*\(\s*hashtext\s*\(\s*\?\s*\)\s*\)/);
  assert.deepEqual(calls[0].params, ['hydraulic:journal_entry_no:2026-12']);
  assert.match(calls[1].sql, /SELECT EntryNo FROM JournalEntries WHERE Period = \?/);
});

// ===========================================================================
// Part B: Live PostgreSQL 16 Integration (Gated on DATABASE_URL)
// ===========================================================================

const hasLivePg = Boolean(process.env.DATABASE_URL && /^postgres(ql)?:\/\//i.test(process.env.DATABASE_URL));

test('PR 5C live PostgreSQL 16 integration: canonical restock, AR cross-customer block, concurrent GL sequence & reversal races, credits 4-eyes/expiry, and negative-stock reconciliation', {
  skip: !hasLivePg && 'DATABASE_URL is not set',
}, async (t) => {
  process.env.DB_CLIENT = 'postgres';
  const { migratePostgres } = require('../src/db/postgres_migrate');
  const { runtimeDb, closeRuntimeDb } = require('../src/db/runtime');
  const hConn = require('../src/hydraulic/db');
  const ledgerSvc = require('../src/hydraulic/services/ledger');
  const glPosting = require('../src/hydraulic/services/glPosting');
  const recon = require('../src/hydraulic/services/reconciliation');

  const marker = randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase();
  const created = {
    journalIds: [],
    customerIds: [],
    supplierIds: [],
    inventoryIds: [],
    invoiceIds: [],
    paymentIds: [],
    creditIds: [],
    approvalIds: [],
    refundIds: [],
    grnIds: [],
    idemKeys: [],
    periods: [],
  };
  let server = null;

  t.after(async () => {
    try {
      if (server) await new Promise((resolve) => server.close(resolve));
      const db = runtimeDb();
      // Collect any reversal journals or journals created for our test entities
      if (created.invoiceIds.length) {
        const invStrs = created.invoiceIds.map(String);
        const jRows = await hConn.query(
          `SELECT JournalID FROM JournalEntries WHERE (SourceType IN ('invoice', 'invoice:reversal') AND SourceID IN (${invStrs.map(() => '?').join(',')}))`,
          invStrs
        );
        for (const r of jRows) created.journalIds.push(Number(r.JournalID));
      }
      if (created.paymentIds.length) {
        const pStrs = created.paymentIds.map(String);
        const jRows = await hConn.query(
          `SELECT JournalID FROM JournalEntries WHERE (SourceType IN ('payment', 'payment:reversal') AND SourceID IN (${pStrs.map(() => '?').join(',')}))`,
          pStrs
        );
        for (const r of jRows) created.journalIds.push(Number(r.JournalID));
      }
      if (created.refundIds.length) {
        const rStrs = created.refundIds.map(String);
        const jRows = await hConn.query(
          `SELECT JournalID FROM JournalEntries WHERE (SourceType IN ('refund', 'refund:reversal') AND SourceID IN (${rStrs.map(() => '?').join(',')}))`,
          rStrs
        );
        for (const r of jRows) created.journalIds.push(Number(r.JournalID));
      }
      if (created.grnIds.length) {
        const gStrs = created.grnIds.map(String);
        const jRows = await hConn.query(
          `SELECT JournalID FROM JournalEntries WHERE (SourceType IN ('grn', 'grn:reversal', 'purchase') AND SourceID IN (${gStrs.map(() => '?').join(',')}))`,
          gStrs
        );
        for (const r of jRows) created.journalIds.push(Number(r.JournalID));
      }
      if (created.periods.length) {
        for (const p of created.periods) {
          const jRows = await hConn.query('SELECT JournalID FROM JournalEntries WHERE Period = ?', [p]);
          for (const r of jRows) created.journalIds.push(Number(r.JournalID));
        }
      }
      if (created.idemKeys.length) {
        const ph = created.idemKeys.map(() => '?').join(',');
        await hConn.execute(`DELETE FROM IdempotencyKeys WHERE IdempotencyKey IN (${ph})`, created.idemKeys);
      }
      if (created.creditIds.length) {
        const cStrs = created.creditIds.map(String);
        const phC = created.creditIds.map(() => '?').join(',');
        await hConn.execute(`DELETE FROM BusinessAuditLog WHERE EntityType = 'CustomerCredits' AND EntityID IN (${phC})`, cStrs);
        await hConn.execute(`DELETE FROM Refunds WHERE CreditID IN (${phC})`, created.creditIds);
        await hConn.execute(`DELETE FROM Approvals WHERE TargetEntity = 'CustomerCredits' AND TargetID IN (${phC})`, cStrs);
        await hConn.execute(`DELETE FROM CustomerCredits WHERE CreditID IN (${phC})`, created.creditIds);
      }
      if (created.journalIds.length) {
        const origIds = [...new Set(created.journalIds)];
        const revRows = await hConn.query(
          `SELECT JournalID FROM JournalEntries WHERE ReversalOf IN (${origIds.map(() => '?').join(',')})`,
          origIds
        );
        for (const r of revRows) origIds.push(Number(r.JournalID));
        const allJids = [...new Set(origIds)];
        const ph = allJids.map(() => '?').join(',');
        await hConn.execute(`DELETE FROM audit_reversal_log WHERE OriginalJournalID IN (${ph}) OR ReversalJournalID IN (${ph})`, [...allJids, ...allJids]);
        await hConn.execute(`DELETE FROM JournalLines WHERE JournalID IN (${ph})`, allJids);
        await hConn.execute(`DELETE FROM JournalEntries WHERE ReversalOf IN (${ph})`, allJids);
        await hConn.execute(`DELETE FROM JournalEntries WHERE JournalID IN (${ph})`, allJids);
      }
      if (created.paymentIds.length) {
        const phP = created.paymentIds.map(() => '?').join(',');
        await hConn.execute(`DELETE FROM BusinessAuditLog WHERE EntityType = 'Payments' AND EntityID IN (${phP})`, created.paymentIds.map(String));
        await hConn.execute(`DELETE FROM ReceiptAllocations WHERE PaymentID IN (${phP})`, created.paymentIds);
        await hConn.execute(`DELETE FROM Payments WHERE PaymentID IN (${phP})`, created.paymentIds);
      }
      if (created.invoiceIds.length) {
        const phI = created.invoiceIds.map(() => '?').join(',');
        await hConn.execute(`DELETE FROM InvoiceItems WHERE InvoiceID IN (${phI})`, created.invoiceIds);
        await hConn.execute(`DELETE FROM Invoices WHERE InvoiceID IN (${phI})`, created.invoiceIds);
      }
      if (created.grnIds.length) {
        const phG = created.grnIds.map(() => '?').join(',');
        await hConn.execute(`DELETE FROM GoodsReceiptItems WHERE GRNID IN (${phG})`, created.grnIds);
        await hConn.execute(`DELETE FROM GoodsReceipts WHERE GRNID IN (${phG})`, created.grnIds);
      }
      if (created.inventoryIds.length) {
        const phInv = created.inventoryIds.map(() => '?').join(',');
        await hConn.execute(`DELETE FROM StockMovements WHERE InventoryID IN (${phInv})`, created.inventoryIds);
        await hConn.execute(`DELETE FROM Purchases WHERE InventoryID IN (${phInv})`, created.inventoryIds);
        await hConn.execute(`DELETE FROM Inventory WHERE InventoryID IN (${phInv})`, created.inventoryIds);
      }
      if (created.customerIds.length) {
        const phCu = created.customerIds.map(() => '?').join(',');
        await hConn.execute(`DELETE FROM Customers WHERE CustomerID IN (${phCu})`, created.customerIds);
      }
      if (created.supplierIds.length) {
        const phSu = created.supplierIds.map(() => '?').join(',');
        await hConn.execute(`DELETE FROM Suppliers WHERE SupplierID IN (${phSu})`, created.supplierIds);
      }
      void db;
    } finally {
      await closeRuntimeDb().catch(() => {});
    }
  });

  await migratePostgres();
  if (typeof hConn.resetMetaCache === 'function') hConn.resetMetaCache();
  assert.equal(hConn.client, 'postgres');

  // Ensure Chart of Accounts rows exist (idempotent)
  const seedAccounts = [
    ['1110', 'Cash in Hand', 'asset'],
    ['1120', 'Bank Account', 'asset'],
    ['1200', 'Accounts Receivable', 'asset'],
    ['1300', 'Inventory / Stock', 'asset'],
    ['2100', 'Accounts Payable', 'liability'],
    ['2150', 'GRN Accrued Liability', 'liability'],
    ['2200', 'Accrued Labour', 'liability'],
    ['2400', 'Customer Credits', 'liability'],
    ['3100', 'Owner Equity', 'equity'],
    ['4100', 'Sales — Parts', 'revenue'],
    ['4200', 'Sales — Technical', 'revenue'],
    ['5100', 'Cost of Goods Sold', 'expense'],
  ];
  for (const [code, name, type] of seedAccounts) {
    await runtimeDb().run(
      `INSERT INTO "hydraulic"."Accounts" ("Code", "Name", "Type", "Active")
       VALUES (?, ?, ?, TRUE)
       ON CONFLICT ("Code") DO NOTHING`,
      [code, name, type]
    );
  }

  // Mount real Hydraulic routes over an isolated Express test server
  let currentUser = { sub: 'admin', username: 'admin', role: 'admin' };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = currentUser; next(); });
  app.use('/', require('../src/hydraulic/routes/inventory'));
  app.use('/', require('../src/hydraulic/routes/payments'));
  app.use('/', require('../src/hydraulic/routes/credits'));

  server = http.createServer(app);
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const reqJson = async (method, urlPath, { body, headers = {} } = {}) => {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = text;
    try { data = JSON.parse(text); } catch (_) {}
    return { status: res.status, headers: res.headers, body: data };
  };

  // -------------------------------------------------------------------------
  // 1. Canonical Hydraulic Restock (`POST /api/inventory/:id/purchase`) + Idempotency
  // -------------------------------------------------------------------------
  const supRes = await hConn.execute('INSERT INTO Suppliers (Name, Active) VALUES (?, TRUE)', [`P5C Supplier ${marker}`]);
  const supplierId = Number(supRes.lastInsertRowid);
  created.supplierIds.push(supplierId);

  const invRes = await hConn.execute(
    `INSERT INTO Inventory (UniqueID, ProductName, Qty, Unit, Cost, Price, SupplierID, CreatedAt, UpdatedAt)
     VALUES (?, ?, 10, 'm', 1000, 1800, ?, NOW(), NOW())`,
    [`P5C-HOSE-${marker}`, `P5C Hydraulic Hose ${marker}`, supplierId]
  );
  const inventoryId = Number(invRes.lastInsertRowid);
  created.inventoryIds.push(inventoryId);

  const restockKey = `p5c-restock-${marker}`;
  created.idemKeys.push(restockKey);
  const restock1 = await reqJson('POST', `/api/inventory/${inventoryId}/purchase`, {
    headers: { 'Idempotency-Key': restockKey },
    body: { qty: 5, unitPrice: 1200, supplierId, notes: 'Canonical PR 5C restock' },
  });
  assert.equal(restock1.status, 200, JSON.stringify(restock1.body));
  assert.equal(restock1.body.success, true);
  assert.equal(restock1.body.newQty, 15);
  assert.ok(restock1.body.grnId > 0);
  created.grnIds.push(Number(restock1.body.grnId));
  if (restock1.body.posting && restock1.body.posting.journalId) {
    created.journalIds.push(Number(restock1.body.posting.journalId));
  }

  // Idempotent replay with same key -> does NOT double-increment stock!
  const restockReplay = await reqJson('POST', `/api/inventory/${inventoryId}/purchase`, {
    headers: { 'Idempotency-Key': restockKey },
    body: { qty: 5, unitPrice: 1200, supplierId, notes: 'Canonical PR 5C restock' },
  });
  assert.equal(restockReplay.status, 200);
  assert.equal(restockReplay.headers.get('idempotent-replayed'), 'true');
  assert.equal(restockReplay.body.grnId, restock1.body.grnId);
  const invAfter = await hConn.query('SELECT Qty FROM Inventory WHERE InventoryID = ?', [inventoryId]);
  assert.equal(Number(invAfter[0].Qty), 15);

  // -------------------------------------------------------------------------
  // 2. AR Payment Cross-Customer Allocation & Reallocation Integrity
  // -------------------------------------------------------------------------
  const custARes = await hConn.execute("INSERT INTO Customers (Name, Kind, Active) VALUES (?, 'external', TRUE)", [`P5C Cust A ${marker}`]);
  const custBRes = await hConn.execute("INSERT INTO Customers (Name, Kind, Active) VALUES (?, 'external', TRUE)", [`P5C Cust B ${marker}`]);
  const custAId = Number(custARes.lastInsertRowid);
  const custBId = Number(custBRes.lastInsertRowid);
  created.customerIds.push(custAId, custBId);

  const makeFinalizedInv = async (no, custId, custName, total) => {
    const r = await hConn.execute(
      `INSERT INTO Invoices (InvoiceNo, InvoiceDate, BilledToName, SubTotal, GrandTotal, Status, IsInternal, IsWarranty, CustomerID, AmountPaid, PaymentStatus)
       VALUES (?, '2026-12-20', ?, ?, ?, 'Finalized', 0, 0, ?, 0, 'Unpaid')`,
      [no, custName, total, total, custId]
    );
    const invId = Number(r.lastInsertRowid);
    created.invoiceIds.push(invId);
    await hConn.execute(
      `INSERT INTO InvoiceItems (InvoiceID, ItemDescription, Unit, Qty, Rate, Amount, UnitCostAtBilling)
       VALUES (?, 'Crimping Service', 'job', 1, ?, ?, 0)`,
      [invId, total, total]
    );
    await glPosting.postInvoiceAsync(invId, { postedBy: 'admin' });
    return invId;
  };

  const invA1 = await makeFinalizedInv(`INV/P5C/${marker}/A1`, custAId, `P5C Cust A ${marker}`, 10000);
  const invA2 = await makeFinalizedInv(`INV/P5C/${marker}/A2`, custAId, `P5C Cust A ${marker}`, 10000);
  const invB1 = await makeFinalizedInv(`INV/P5C/${marker}/B1`, custBId, `P5C Cust B ${marker}`, 10000);

  // 2a. Mismatched customerId on payment allocation -> 409 CROSS_CUSTOMER_PAYMENT
  const badAlloc = await reqJson('POST', `/api/invoices/${invA1}/payments`, {
    body: { amount: 4000, method: 'Cash', customerId: custBId },
  });
  assert.equal(badAlloc.status, 409, JSON.stringify(badAlloc.body));
  assert.equal(badAlloc.body.code, 'CROSS_CUSTOMER_PAYMENT');

  // 2b. Record valid payment on Customer A's invoice A1
  const payKey = `p5c-pay-${marker}`;
  created.idemKeys.push(payKey);
  const payRes = await reqJson('POST', `/api/invoices/${invA1}/payments`, {
    headers: { 'Idempotency-Key': payKey },
    body: { amount: 4000, method: 'Cash', notes: 'Customer A payment' },
  });
  assert.equal(payRes.status, 200, JSON.stringify(payRes.body));
  const paymentId = Number(payRes.body.paymentId);
  created.paymentIds.push(paymentId);

  // 2c. Attempt to reallocate Customer A's payment to Customer B's invoice B1 -> 409 CROSS_CUSTOMER_REALLOCATION
  const crossRealloc = await reqJson('POST', `/api/payments/${paymentId}/reallocate`, {
    body: { targetInvoiceId: invB1, notes: 'Illegal cross-customer move' },
  });
  assert.equal(crossRealloc.status, 409, JSON.stringify(crossRealloc.body));
  assert.equal(crossRealloc.body.code, 'CROSS_CUSTOMER_REALLOCATION');

  // Verify A1 and B1 balances are untouched
  const [a1Check, b1Check] = await Promise.all([
    hConn.query('SELECT AmountPaid FROM Invoices WHERE InvoiceID = ?', [invA1]),
    hConn.query('SELECT AmountPaid FROM Invoices WHERE InvoiceID = ?', [invB1]),
  ]);
  assert.equal(Number(a1Check[0].AmountPaid), 4000);
  assert.equal(Number(b1Check[0].AmountPaid), 0);

  // 2d. Valid same-customer reallocation (Customer A: A1 -> A2) succeeds cleanly
  const sameCustRealloc = await reqJson('POST', `/api/payments/${paymentId}/reallocate`, {
    body: { targetInvoiceId: invA2, notes: 'Valid same-customer reallocation' },
  });
  assert.equal(sameCustRealloc.status, 200, JSON.stringify(sameCustRealloc.body));
  assert.equal(sameCustRealloc.body.sourceAmountPaid, 0);
  assert.equal(sameCustRealloc.body.targetAmountPaid, 4000);

  // -------------------------------------------------------------------------
  // 3. GL Entry Sequencing & Reversal Concurrency (`ledger.js`)
  // -------------------------------------------------------------------------
  const testPeriod = '2099-07';
  created.periods.push(testPeriod);
  const parallelCount = 8;
  const postedEntries = await Promise.all(
    Array.from({ length: parallelCount }, (_, idx) =>
      ledgerSvc.postEntryAsync({
        date: `${testPeriod}-15`,
        memo: `P5C concurrent sequence #${idx + 1} (${marker})`,
        sourceType: `p5c-seq-${marker}`,
        sourceID: `${marker}-${idx + 1}`,
        postedBy: 'p5c-test',
        lines: [
          { accountCode: '1110', debit: 100 + idx },
          { accountCode: '3100', credit: 100 + idx },
        ],
      })
    )
  );
  for (const e of postedEntries) created.journalIds.push(e.journalId);
  const entryNos = postedEntries.map((e) => e.entryNo);
  assert.equal(new Set(entryNos).size, parallelCount, `Concurrent EntryNo collision detected: ${JSON.stringify(entryNos)}`);

  // Concurrent double-reversal race: 5 simultaneous reverseEntryAsync calls -> exactly 1 succeeds, 4 fail 409!
  const targetJournalId = postedEntries[0].journalId;
  const revRace = await Promise.allSettled(
    Array.from({ length: 5 }, (_, idx) =>
      ledgerSvc.reverseEntryAsync(targetJournalId, {
        postedBy: `p5c-rev-${idx}`,
        reason: `Concurrent reversal race #${idx}`,
      })
    )
  );
  const revFulfilled = revRace.filter((r) => r.status === 'fulfilled');
  const revRejected = revRace.filter((r) => r.status === 'rejected');
  assert.equal(revFulfilled.length, 1, `Expected exactly 1 reversal winner, got ${revFulfilled.length}`);
  assert.equal(revRejected.length, 4, `Expected 4 rejected concurrent reversals, got ${revRejected.length}`);
  created.journalIds.push(revFulfilled[0].value.journalId);
  for (const rej of revRejected) {
    assert.equal(rej.reason.httpStatus, 409, `Expected 409 on duplicate reversal, got ${rej.reason.httpStatus}: ${rej.reason.message}`);
    assert.equal(rej.reason.code, 'ALREADY_REVERSED');
  }
  const revRowsDb = await hConn.query('SELECT JournalID FROM JournalEntries WHERE ReversalOf = ?', [targetJournalId]);
  assert.equal(revRowsDb.length, 1, 'Exactly one reversal journal row must exist in DB');

  // -------------------------------------------------------------------------
  // 4. Credit Note Dual-Control & Expiry (`routes/credits.js`)
  // -------------------------------------------------------------------------
  const credIns = await hConn.execute(
    `INSERT INTO CustomerCredits (CustomerID, SourceType, SourceID, OriginalAmount, RemainingAmount, Status, Notes, CreatedBy)
     VALUES (?, 'overpayment', ?, 5000, 5000, 'open', ?, 'alice')`,
    [custAId, invA1, `P5C credit ${marker}`]
  );
  const creditId = Number(credIns.lastInsertRowid);
  created.creditIds.push(creditId);

  // 4a. Direct single-actor POST /api/credits/:id/refund without approvalId -> 409 DUAL_CONTROL_REQUIRED
  currentUser = { sub: 'alice', username: 'alice', role: 'cashier' };
  const directBlocked = await reqJson('POST', `/api/credits/${creditId}/refund`, {
    body: { amount: 5000, paymentMethod: 'Cash' },
  });
  assert.equal(directBlocked.status, 409, JSON.stringify(directBlocked.body));
  assert.equal(directBlocked.body.code, 'DUAL_CONTROL_REQUIRED');

  // 4b. Request refund (alice) -> case-variant self-approval (ALICE) -> 403 SELF_APPROVAL_PROHIBITED
  const req1 = await reqJson('POST', `/api/credits/${creditId}/refund/request`, {
    body: { amount: 5000, paymentMethod: 'Cash', notes: 'Refund request 1' },
  });
  assert.equal(req1.status, 200, JSON.stringify(req1.body));
  const expiredApproveId = Number(req1.body.approvalId);
  created.approvalIds.push(expiredApproveId);

  currentUser = { sub: 'ALICE', username: 'ALICE', role: 'manager' };
  const selfApp = await reqJson('POST', `/api/credits/${creditId}/refund/approve`, {
    body: { approvalId: expiredApproveId, decision: 'approved' },
  });
  assert.equal(selfApp.status, 403, JSON.stringify(selfApp.body));
  assert.equal(selfApp.body.code, 'SELF_APPROVAL_PROHIBITED');

  // 4c. Expired approval cannot be approved (409 APPROVAL_EXPIRED)
  await hConn.execute(
    'UPDATE Approvals SET ExpiresAt = ? WHERE ApprovalID = ?',
    [new Date(Date.now() - 60_000).toISOString(), expiredApproveId]
  );
  currentUser = { sub: 'bob', username: 'bob', role: 'manager' };
  const expAppRes = await reqJson('POST', `/api/credits/${creditId}/refund/approve`, {
    body: { approvalId: expiredApproveId, decision: 'approved' },
  });
  assert.equal(expAppRes.status, 409, JSON.stringify(expAppRes.body));
  assert.equal(expAppRes.body.code, 'APPROVAL_EXPIRED');

  // 4d. Approved voucher that later expires cannot be executed (409 APPROVAL_EXPIRED)
  currentUser = { sub: 'alice', username: 'alice', role: 'cashier' };
  const req2 = await reqJson('POST', `/api/credits/${creditId}/refund/request`, {
    body: { amount: 5000, paymentMethod: 'Cash', notes: 'Refund request 2' },
  });
  assert.equal(req2.status, 200);
  const expiredExecId = Number(req2.body.approvalId);
  created.approvalIds.push(expiredExecId);

  currentUser = { sub: 'bob', username: 'bob', role: 'manager' };
  const okApp2 = await reqJson('POST', `/api/credits/${creditId}/refund/approve`, {
    body: { approvalId: expiredExecId, decision: 'approved', reason: 'Verified' },
  });
  assert.equal(okApp2.status, 200);

  await hConn.execute(
    'UPDATE Approvals SET ExpiresAt = ? WHERE ApprovalID = ?',
    [new Date(Date.now() - 60_000).toISOString(), expiredExecId]
  );
  currentUser = { sub: 'charlie', username: 'charlie', role: 'cashier' };
  const expExecRes = await reqJson('POST', `/api/credits/${creditId}/refund/execute`, {
    body: { approvalId: expiredExecId, amount: 5000, paymentMethod: 'Cash' },
  });
  assert.equal(expExecRes.status, 409, JSON.stringify(expExecRes.body));
  assert.equal(expExecRes.body.code, 'APPROVAL_EXPIRED');

  // 4e. Valid unexpired 4-eyes flow succeeds, refunds credit, posts GL, and blocks replay
  currentUser = { sub: 'alice', username: 'alice', role: 'cashier' };
  const req3 = await reqJson('POST', `/api/credits/${creditId}/refund/request`, {
    body: { amount: 5000, paymentMethod: 'Cash', notes: 'Refund request 3' },
  });
  assert.equal(req3.status, 200);
  const validAppId = Number(req3.body.approvalId);
  created.approvalIds.push(validAppId);

  currentUser = { sub: 'bob', username: 'bob', role: 'manager' };
  const okApp3 = await reqJson('POST', `/api/credits/${creditId}/refund/approve`, {
    body: { approvalId: validAppId, decision: 'approved', reason: 'Dual-control approved' },
  });
  assert.equal(okApp3.status, 200);

  currentUser = { sub: 'charlie', username: 'charlie', role: 'cashier' };
  const exec3 = await reqJson('POST', `/api/credits/${creditId}/refund/execute`, {
    body: { approvalId: validAppId, amount: 5000, paymentMethod: 'Cash' },
  });
  assert.equal(exec3.status, 200, JSON.stringify(exec3.body));
  assert.equal(exec3.body.remainingCredit, 0);
  created.refundIds.push(Number(exec3.body.refundId));
  if (exec3.body.journal && exec3.body.journal.journalId) {
    created.journalIds.push(Number(exec3.body.journal.journalId));
  }

  const replay3 = await reqJson('POST', `/api/credits/${creditId}/refund/execute`, {
    body: { approvalId: validAppId, amount: 5000, paymentMethod: 'Cash' },
  });
  assert.equal(replay3.status, 409);
  assert.equal(replay3.body.code, 'APPROVAL_ALREADY_CONSUMED');

  // -------------------------------------------------------------------------
  // 5. Reconciliation Negative-Stock Valuation (No WHERE Qty > 0 Blind Spot)
  // -------------------------------------------------------------------------
  const reconBefore = await recon.reconcileInventoryAsync();
  const negInvRes = await hConn.execute(
    `INSERT INTO Inventory (UniqueID, ProductName, Qty, Unit, Cost, Price, CreatedAt, UpdatedAt)
     VALUES (?, ?, -3, 'pcs', 1000, 1500, NOW(), NOW())`,
    [`P5C-NEG-${marker}`, `P5C Negative Stock ${marker}`]
  );
  const negInvId = Number(negInvRes.lastInsertRowid);
  created.inventoryIds.push(negInvId);

  const reconAfter = await recon.reconcileInventoryAsync();
  assert.equal(
    Math.round((reconAfter.subledgerValuation - reconBefore.subledgerValuation) * 100) / 100,
    -3000,
    'Negative-qty stock (-3 x 1000) must reduce subledger valuation by exactly 3,000'
  );
  assert.equal(reconAfter.hasNegativeStock, true);
  assert.ok(reconAfter.negativeItemCount >= 1);
  assert.ok(reconAfter.negativeItems.some((item) => Number(item.InventoryID) === negInvId));
});
