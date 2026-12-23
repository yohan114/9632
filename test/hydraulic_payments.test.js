'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-hyd-payments-'));
process.env.DB_PATH = path.join(tmpDir, 'app.db');
process.env.HYDRAULIC_ENABLED = '1';
process.env.HYDRAULIC_DB = path.join(tmpDir, 'hydraulic.db');
process.env.HYDRAULIC_LABOUR_BILL_KEY_PATH = path.join(tmpDir, 'hyd-lb.key');
process.env.UPLOAD_DIR = path.join(tmpDir, 'uploads');
process.env.BACKUP_DIR = path.join(tmpDir, 'backups');
process.env.BACKUP_INTERVAL_MINUTES = '0';
process.env.NODE_ENV = 'test';
delete process.env.MULTIDB;
delete process.env.DB_CLIENT;
delete process.env.DATABASE_URL;

const { migrate, run, rawDb } = require('../src/db');
const auth = require('../src/lib/auth');
const hydraulic = require('../src/hydraulic');
const hConn = require('../src/hydraulic/db');

function loadHydraulicSchemaMeta() {
  const pgSql = fs.readFileSync(path.join(__dirname, '..', 'src', 'db', 'postgres_schema.sql'), 'utf8');
  const start = pgSql.indexOf('CREATE TABLE IF NOT EXISTS "hydraulic"."Accounts"');
  const end = pgSql.indexOf('CREATE TABLE IF NOT EXISTS "hydraulic"."Sessions"');
  const chunk = pgSql.slice(start, end);
  const tables = new Map();
  const columns = new Map();
  const exactColumns = new Set();
  const numericColumns = new Set();
  let curTable = null;
  for (const line of chunk.split('\n')) {
    const tm = line.match(/CREATE TABLE IF NOT EXISTS "hydraulic"\."([^"]+)"/);
    if (tm) { curTable = tm[1]; tables.set(curTable.toLowerCase(), curTable); continue; }
    const cm = line.match(/^\s+"([^"]+)"\s+([A-Z0-9(),]+)/);
    if (cm && curTable) {
      columns.set(cm[1].toLowerCase(), cm[1]);
      exactColumns.add(cm[1]);
      if (/BIGINT|INTEGER|NUMERIC|SMALLINT|REAL|DOUBLE/.test(cm[2])) {
        numericColumns.add(cm[1].toLowerCase());
      }
    }
  }
  return { tables, columns, exactColumns, numericColumns };
}

let server;
let baseUrl;
let cookie;

async function req(pathname, { method = 'GET', body } = {}) {
  const headers = cookie ? { Cookie: cookie } : {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { response, data };
}

test.before(async () => {
  migrate();
  require('../src/lib/permissions').seedDefaults();
  require('../src/lib/capabilities').seedCapabilities();

  run("INSERT OR IGNORE INTO roles (name, label) VALUES ('admin', 'Admin')");
  const uid = run(
    "INSERT INTO users (username, password_hash, full_name, active) VALUES ('hyd-pay-admin', ?, 'Hydraulic Pay Admin', 1)",
    auth.hashPassword('StrongPayPass123!')
  ).lastInsertRowid;
  run("INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE name = 'admin'", uid);

  await hydraulic.init({ backup: false, startSchedulers: false, log: () => {} });

  const app = require('../src/server');
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const login = await req('/api/auth/login', {
    method: 'POST',
    body: { username: 'hyd-pay-admin', password: 'StrongPayPass123!' },
  });
  assert.equal(login.response.status, 200, JSON.stringify(login.data));
  cookie = String(login.response.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(cookie);
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  try { hydraulic.shutdown(); } catch (_) {}
  try { rawDb.close(); } catch (_) {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
});

test('translateHydraulicSql preserves lowercase aliases instead of hijacking from PascalCase columns', () => {
  const meta = loadHydraulicSchemaMeta();
  assert.equal(meta.columns.get('total'), 'Total', 'Sanity check: PurchaseBills."Total" exists in PG schema');

  const q1 = hConn.translateHydraulicSql(
    'SELECT SUM(Amount) AS total FROM Payments WHERE InvoiceID = 42 AND VoidedAt IS NULL',
    meta
  );
  assert.equal(
    q1,
    'SELECT SUM("Amount") AS total FROM "hydraulic"."Payments" WHERE "InvoiceID" = 42 AND "VoidedAt" IS NULL'
  );

  const q2 = hConn.translateHydraulicSql('SELECT COUNT(*) AS total FROM Inventory', meta);
  assert.equal(q2, 'SELECT COUNT(*) AS total FROM "hydraulic"."Inventory"');

  const q3 = hConn.translateHydraulicSql('SELECT SUM(Amount) AS TotalPaid FROM Payments', meta);
  assert.equal(q3, 'SELECT SUM("Amount") AS "TotalPaid" FROM "hydraulic"."Payments"');

  const q4 = hConn.translateHydraulicSql('SELECT Total FROM PurchaseBills', meta);
  assert.equal(q4, 'SELECT "Total" FROM "hydraulic"."PurchaseBills"');

  const q5 = hConn.translateHydraulicSql(
    'SELECT COALESCE(SUM(Amount), 0) AS total_paid FROM Payments WHERE InvoiceID = ? AND VoidedAt IS NULL',
    meta
  );
  assert.equal(
    q5,
    'SELECT COALESCE(SUM("Amount"), 0) AS total_paid FROM "hydraulic"."Payments" WHERE "InvoiceID" = ? AND "VoidedAt" IS NULL'
  );
});

test('SQLite customer payment lifecycle: partial, full, overpayment guard, stale guard, void, and reallocate', async () => {
  const inv1 = await req('/api/hydraulic/invoices/finalize', {
    method: 'POST',
    body: {
      invoiceDate: '2026-12-10',
      isInternal: false,
      billedToName: 'Acme Hydraulics Customer',
      items: [{ inventoryId: null, description: 'Custom Hose Assembly', unit: 'pcs', qty: 2, rate: 5000 }],
    },
  });
  assert.equal(inv1.response.status, 200, JSON.stringify(inv1.data));
  const id1 = inv1.data.invoiceId;

  const inv2 = await req('/api/hydraulic/invoices/finalize', {
    method: 'POST',
    body: {
      invoiceDate: '2026-12-11',
      isInternal: false,
      billedToName: 'Acme Hydraulics Customer',
      items: [{ inventoryId: null, description: 'Secondary Hose Assembly', unit: 'pcs', qty: 1, rate: 8000 }],
    },
  });
  assert.equal(inv2.response.status, 200, JSON.stringify(inv2.data));
  const id2 = inv2.data.invoiceId;

  const internalInv = await req('/api/hydraulic/invoices/finalize', {
    method: 'POST',
    body: {
      invoiceDate: '2026-12-11',
      isInternal: true,
      billedToName: 'HEX-99',
      items: [{ inventoryId: null, description: 'Internal Crimping', unit: 'end', qty: 2, rate: 500 }],
    },
  });
  assert.equal(internalInv.response.status, 200);

  // Partial payment 4,000
  const p1 = await req(`/api/hydraulic/invoices/${id1}/payments`, {
    method: 'POST',
    body: { amount: 4000, date: '2026-12-12', method: 'Cash', notes: 'Part 1' },
  });
  assert.equal(p1.response.status, 200, JSON.stringify(p1.data));
  assert.equal(p1.data.amountPaid, 4000);
  assert.equal(p1.data.balance, 6000);
  assert.equal(p1.data.status, 'Partial');
  assert.ok(Number.isInteger(p1.data.paymentId) && p1.data.paymentId > 0);

  const det1 = await req(`/api/hydraulic/invoices/${id1}`);
  assert.equal(det1.data.AmountPaid, 4000);
  assert.equal(det1.data.Balance, 6000);
  assert.equal(det1.data.PaymentStatus, 'Partial');

  const hist1 = await req(`/api/hydraulic/invoices/${id1}/payments`);
  assert.equal(hist1.data.payments.length, 1);
  assert.equal(hist1.data.allocations.length, 1);

  // Reject overpayment
  const over = await req(`/api/hydraulic/invoices/${id1}/payments`, {
    method: 'POST',
    body: { amount: 7000, date: '2026-12-12', method: 'Cash' },
  });
  assert.equal(over.response.status, 400);

  // Artificially corrupt Invoices.AmountPaid to 0 and verify guard still checks live Payments
  hConn._db.prepare("UPDATE Invoices SET AmountPaid = 0, PaymentStatus = 'Unpaid' WHERE InvoiceID = ?").run(id1);
  const dupAttempt = await req(`/api/hydraulic/invoices/${id1}/payments`, {
    method: 'POST',
    body: { amount: 7000, date: '2026-12-12', method: 'Cash' },
  });
  assert.equal(dupAttempt.response.status, 400, 'Live payments check should reject overpayment even if AmountPaid is stale');

  // Record remaining 6,000 -> Paid
  const p2 = await req(`/api/hydraulic/invoices/${id1}/payments`, {
    method: 'POST',
    body: { amount: 6000, date: '2026-12-13', method: 'Bank Transfer', notes: 'Part 2' },
  });
  assert.equal(p2.response.status, 200, JSON.stringify(p2.data));
  assert.equal(p2.data.amountPaid, 10000);
  assert.equal(p2.data.balance, 0);
  assert.equal(p2.data.status, 'Paid');

  // Reject internal invoice payment
  const intPay = await req(`/api/hydraulic/invoices/${internalInv.data.invoiceId}/payments`, {
    method: 'POST',
    body: { amount: 500, date: '2026-12-13', method: 'Cash' },
  });
  assert.equal(intPay.response.status, 409);

  // Void first payment (4,000) -> back to Partial (6,000 paid, 4,000 due)
  const v1 = await req(`/api/hydraulic/payments/${p1.data.paymentId}/void`, {
    method: 'POST',
    body: { reason: 'Entered twice by mistake' },
  });
  assert.equal(v1.response.status, 200, JSON.stringify(v1.data));
  assert.equal(v1.data.amountPaid, 6000);
  assert.equal(v1.data.balance, 4000);
  assert.equal(v1.data.status, 'Partial');

  // Reject reallocating to internal invoice
  const badRealloc = await req(`/api/hydraulic/payments/${p2.data.paymentId}/reallocate`, {
    method: 'POST',
    body: { targetInvoiceId: internalInv.data.invoiceId },
  });
  assert.equal(badRealloc.response.status, 409);

  // Reallocate p2 (6,000) from inv1 -> inv2 (8,000)
  const realloc = await req(`/api/hydraulic/payments/${p2.data.paymentId}/reallocate`, {
    method: 'POST',
    body: { targetInvoiceId: id2, notes: 'Applied to correct bill' },
  });
  assert.equal(realloc.response.status, 200, JSON.stringify(realloc.data));
  assert.equal(realloc.data.sourceAmountPaid, 0);
  assert.equal(realloc.data.sourceStatus, 'Unpaid');
  assert.equal(realloc.data.targetAmountPaid, 6000);
  assert.equal(realloc.data.targetStatus, 'Partial');

  const det2 = await req(`/api/hydraulic/invoices/${id2}`);
  assert.equal(det2.data.AmountPaid, 6000);
  assert.equal(det2.data.Balance, 2000);
  assert.equal(det2.data.PaymentStatus, 'Partial');

  const hist2 = await req(`/api/hydraulic/invoices/${id2}/payments`);
  assert.equal(hist2.data.payments.length, 1);
  assert.equal(hist2.data.allocations.length, 1);
});

test('PostgreSQL-mode payments router records allocations, updates AmountPaid/Status, voids, and reallocates without _db', async () => {
  // Build an in-memory fake PG connection with client='postgres', _db=null, and real withTransaction semantics.
  const state = {
    nextPaymentId: 1,
    nextAllocId: 1,
    invoices: new Map([
      [10, { InvoiceID: 10, InvoiceNo: 'INV-PG-1', GrandTotal: 10000, AmountPaid: 0, Status: 'Finalized', IsInternal: 0, IsWarranty: 0, PaymentStatus: 'Unpaid' }],
      [11, { InvoiceID: 11, InvoiceNo: 'INV-PG-2', GrandTotal: 5000, AmountPaid: 0, Status: 'Finalized', IsInternal: 0, IsWarranty: 0, PaymentStatus: 'Unpaid' }],
    ]),
    payments: [],
    allocations: [],
    txCount: 0,
  };

  function runMockQuery(sql, params = []) {
    const s = sql.trim();
    if (/SELECT\s+GrandTotal,\s*AmountPaid,\s*Status/i.test(s)) {
      const m = /InvoiceID\s*=\s*(\d+)/i.exec(s);
      const id = m ? Number(m[1]) : Number(params[0]);
      const inv = state.invoices.get(id);
      return inv ? [{ ...inv }] : [];
    }
    if (/SELECT\s+\*\s+FROM\s+Invoices\s+WHERE\s+InvoiceID\s*=\s*\?/i.test(s)) {
      const inv = state.invoices.get(Number(params[0]));
      return inv ? [{ ...inv }] : [];
    }
    if (/SELECT\s+GrandTotal,\s*AmountPaid\s+FROM\s+Invoices/i.test(s) || /SELECT\s+GrandTotal\s+FROM\s+Invoices/i.test(s)) {
      const m = /InvoiceID\s*=\s*(\d+)/i.exec(s);
      const id = m ? Number(m[1]) : Number(params[0]);
      const inv = state.invoices.get(id);
      return inv ? [{ GrandTotal: inv.GrandTotal, AmountPaid: inv.AmountPaid }] : [];
    }
    if (/SUM\(Amount\)(?:,\s*0)?\)\s*AS\s*total_paid/i.test(s) || /SUM\(Amount\)\s+AS\s+total_paid/i.test(s)) {
      const invId = Number(params[0]);
      const total_paid = state.payments
        .filter((p) => p.InvoiceID === invId && !p.VoidedAt)
        .reduce((acc, p) => acc + p.Amount, 0);
      return [{ total_paid: String(total_paid) }];
    }
    if (/SELECT\s+\*\s+FROM\s+Payments\s+WHERE\s+PaymentID\s*=\s*\?/i.test(s)) {
      const p = state.payments.find((x) => x.PaymentID === Number(params[0]));
      return p ? [{ ...p }] : [];
    }
    throw new Error(`Unexpected mock query: ${s}`);
  }

  function runMockExecute(sql, params = []) {
    const s = sql.trim();
    if (/^INSERT\s+INTO\s+Payments\b/i.test(s)) {
      const m = /VALUES\s*\(\s*(\d+)\s*,\s*([\d.]+)\s*,\s*('[^']+'|Now\(\))\s*,\s*'([^']*)'\s*,\s*'([^']*)'/i.exec(s);
      assert.ok(m, `Could not parse INSERT Payments: ${s}`);
      const id = state.nextPaymentId++;
      state.payments.push({
        PaymentID: id,
        InvoiceID: Number(m[1]),
        Amount: Number(m[2]),
        PaymentDate: m[3].replace(/'/g, ''),
        Method: m[4],
        Notes: m[5],
        VoidedAt: null,
        VoidedBy: null,
        VoidReason: null,
      });
      return { changes: 1, lastInsertRowid: String(id) }; // simulate pg BIGINT string
    }
    if (/^INSERT\s+INTO\s+ReceiptAllocations\b/i.test(s)) {
      const id = state.nextAllocId++;
      state.allocations.push({
        AllocationID: id,
        PaymentID: Number(params[0]),
        InvoiceID: Number(params[1]),
        Amount: Number(params[2]),
        AllocatedAt: params[3],
        AllocatedBy: params[4],
      });
      return { changes: 1, lastInsertRowid: String(id) };
    }
    if (/^DELETE\s+FROM\s+ReceiptAllocations\s+WHERE\s+PaymentID\s*=\s*\?/i.test(s)) {
      state.allocations = state.allocations.filter((a) => a.PaymentID !== Number(params[0]));
      return { changes: 1, lastInsertRowid: null };
    }
    if (/^UPDATE\s+Payments\s+SET\s+InvoiceID\s*=\s*\?\s+WHERE\s+PaymentID\s*=\s*\?/i.test(s)) {
      const p = state.payments.find((x) => x.PaymentID === Number(params[1]));
      if (p) p.InvoiceID = Number(params[0]);
      return { changes: 1, lastInsertRowid: null };
    }
    if (/^UPDATE\s+Payments\s+SET\s+VoidedAt/i.test(s)) {
      const p = state.payments.find((x) => x.PaymentID === Number(params[2]));
      if (p) {
        p.VoidedAt = '2026-12-22 10:00:00';
        p.VoidedBy = params[0];
        p.VoidReason = params[1];
      }
      return { changes: 1, lastInsertRowid: null };
    }
    if (/^UPDATE\s+Invoices\s+SET\s+AmountPaid\s*=\s*\?\s*,\s*PaymentStatus\s*=\s*\?\s+WHERE\s+InvoiceID\s*=\s*\?/i.test(s)) {
      const inv = state.invoices.get(Number(params[2]));
      if (inv) {
        inv.AmountPaid = Number(params[0]);
        inv.PaymentStatus = String(params[1]);
      }
      return { changes: 1, lastInsertRowid: null };
    }
    throw new Error(`Unexpected mock execute: ${s}`);
  }

  const fakePgConn = {
    client: 'postgres',
    _db: null,
    query: async (sql, params) => runMockQuery(sql, params),
    execute: async (sql, params) => runMockExecute(sql, params),
    withTransaction: async (fn) => {
      state.txCount += 1;
      const snapshot = structuredClone({
        nextPaymentId: state.nextPaymentId,
        nextAllocId: state.nextAllocId,
        invoices: [...state.invoices.entries()],
        payments: state.payments,
        allocations: state.allocations,
      });
      try {
        return await fn({
          client: 'postgres',
          query: async (sql, params) => runMockQuery(sql, params),
          execute: async (sql, params) => runMockExecute(sql, params),
        });
      } catch (err) {
        state.nextPaymentId = snapshot.nextPaymentId;
        state.nextAllocId = snapshot.nextAllocId;
        state.invoices = new Map(snapshot.invoices);
        state.payments = snapshot.payments;
        state.allocations = snapshot.allocations;
        throw err;
      }
    },
  };

  // Load a fresh payments router wired to fakePgConn
  const dbPath = require.resolve('../src/hydraulic/db');
  const payPath = require.resolve('../src/hydraulic/routes/payments');
  const origDbModule = require.cache[dbPath];
  const origPayModule = require.cache[payPath];
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fakePgConn };
  delete require.cache[payPath];
  let pgServer;
  try {
    const pgRouter = require(payPath);
    const pgApp = express();
    pgApp.use(express.json());
    pgApp.use((req, _res, next) => { req.user = { username: 'pg-cashier', sub: 'pg-cashier', role: 'cashier' }; next(); });
    pgApp.use(pgRouter);
    await new Promise((resolve) => { pgServer = pgApp.listen(0, '127.0.0.1', resolve); });
    const pgUrl = `http://127.0.0.1:${pgServer.address().port}`;

    const post = async (p, body) => {
      const r = await fetch(`${pgUrl}${p}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: r.status, data: await r.json() };
    };

    // 1. Partial payment 4,000
    const r1 = await post('/api/invoices/10/payments', { amount: 4000, date: '2026-12-22', method: 'Cash', notes: 'PG Test 1' });
    assert.equal(r1.status, 200, JSON.stringify(r1.data));
    assert.equal(r1.data.paymentId, 1);
    assert.equal(r1.data.amountPaid, 4000);
    assert.equal(r1.data.balance, 6000);
    assert.equal(r1.data.status, 'Partial');
    assert.equal(state.invoices.get(10).AmountPaid, 4000);
    assert.equal(state.invoices.get(10).PaymentStatus, 'Partial');
    assert.equal(state.allocations.length, 1);
    assert.equal(state.txCount, 1);

    // 2. Second payment 3,000 -> 7,000 paid
    const r2 = await post('/api/invoices/10/payments', { amount: 3000, date: '2026-12-22', method: 'Bank Transfer', notes: 'PG Test 2' });
    assert.equal(r2.status, 200, JSON.stringify(r2.data));
    assert.equal(r2.data.amountPaid, 7000);
    assert.equal(r2.data.balance, 3000);
    assert.equal(r2.data.status, 'Partial');

    // 3. Void payment #1 (4,000) -> must keep payment #2 (3,000) and NOT reset to 0!
    const v1 = await post('/api/payments/1/void', { reason: 'Duplicate cash slip' });
    assert.equal(v1.status, 200, JSON.stringify(v1.data));
    assert.equal(v1.data.amountPaid, 3000);
    assert.equal(v1.data.balance, 7000);
    assert.equal(v1.data.status, 'Partial');
    assert.equal(v1.data.paymentStatus, 'Partial');
    assert.equal(state.payments[0].VoidedBy, 'pg-cashier');
    assert.equal(state.invoices.get(10).AmountPaid, 3000);

    // 4. Reallocate payment #2 (3,000) to invoice #11 (5,000) without connection._db
    const rel = await post('/api/payments/2/reallocate', { targetInvoiceId: 11 });
    assert.equal(rel.status, 200, JSON.stringify(rel.data));
    assert.equal(state.invoices.get(10).AmountPaid, 0);
    assert.equal(state.invoices.get(10).PaymentStatus, 'Unpaid');
    assert.equal(state.invoices.get(11).AmountPaid, 3000);
    assert.equal(state.invoices.get(11).PaymentStatus, 'Partial');
    assert.equal(state.allocations.find((a) => a.PaymentID === 2).InvoiceID, 11);

    // 5. Reject stale-AmountPaid overpayment in PG mode
    state.invoices.get(11).AmountPaid = 0;
    const over = await post('/api/invoices/11/payments', { amount: 3000, date: '2026-12-22', method: 'Cash' });
    assert.equal(over.status, 400);
  } finally {
    if (pgServer) await new Promise((resolve) => pgServer.close(resolve));
    if (origDbModule) require.cache[dbPath] = origDbModule;
    if (origPayModule) require.cache[payPath] = origPayModule;
    else delete require.cache[payPath];
  }
});

test('receivablesAgeing SQL filters out voided payments and warranty invoices', () => {
  const repoSrc = fs.readFileSync(require.resolve('../src/db/repos/hydraulicExtraPostgres'), 'utf8');
  const fnMatch = repoSrc.match(/async function receivablesAgeing[\s\S]*?\n\}/);
  assert.ok(fnMatch, 'receivablesAgeing function found');
  assert.match(fnMatch[0], /p\.VoidedAt IS NULL/);
  assert.match(fnMatch[0], /COALESCE\(i\.IsWarranty,\s*0\)\s*=\s*0/);
});
