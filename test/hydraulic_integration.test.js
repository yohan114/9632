'use strict';

/**
 * End-to-End Integration Tests for Unified WorkshopOne + Hydraulic Hose Shop (:1949).
 *
 * Boots the REAL `src/server.js` against isolated temporary SQLite databases
 * (both workshopone and hydraulic) so zero live data is touched.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-hyd-int-'));
process.env.NODE_ENV = 'test';
process.env.MULTIDB = '0';
process.env.DB_PATH = path.join(tmpDir, 'wo.db');
process.env.HYDRAULIC_ENABLED = '1';
process.env.HYDRAULIC_DB = path.join(tmpDir, 'hydraulic.db');
process.env.HYDRAULIC_LABOUR_BILL_KEY_PATH = path.join(tmpDir, 'hyd-lb.key');
process.env.BACKUP_DIR = path.join(tmpDir, 'backups');
process.env.UPLOAD_DIR = path.join(tmpDir, 'uploads');
process.env.CEYPETCO_SYNC_ENABLED = '0';

const w1Db = require('../src/db');
const auth = require('../src/lib/auth');
const permissions = require('../src/lib/permissions');
const capabilities = require('../src/lib/capabilities');

w1Db.migrate();
for (const [name, label] of [
  ['admin', 'Administrator'],
  ['storekeeper', 'Workshop Storekeeper'],
  ['main_storekeeper', 'Main Stores Storekeeper'],
  ['transport_manager', 'Transport Manager'],
  ['assistant_transport_manager', 'Transport Assistant Manager'],
  ['operational_manager', 'Operational Manager'],
  ['workshop', 'Workshop / Mechanic Supervisor'],
  ['manager', 'Manager'],
  ['viewer', 'Viewer'],
]) {
  w1Db.run('INSERT OR IGNORE INTO roles (name, label) VALUES (?, ?)', name, label);
}

const app = require('../src/server');

let server;
let baseUrl;

function createUser(username, password, roleNames) {
  const hash = auth.hashPassword(password);
  const info = w1Db.run(
    'INSERT INTO users (username, full_name, password_hash, active, must_change_password) VALUES (?, ?, ?, 1, 0)',
    username, username, hash
  );
  const uid = Number(info.lastInsertRowid);
  for (const rName of roleNames) {
    const role = w1Db.get('SELECT id FROM roles WHERE name = ?', rName);
    assert.ok(role, `Role ${rName} must exist`);
    w1Db.run('INSERT OR IGNORE INTO user_roles (user_id, role_id) VALUES (?, ?)', uid, role.id);
  }
  return uid;
}

async function loginAs(username, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200, `Login for ${username} failed: ${await res.clone().text()}`);
  const setCookie = res.headers.get('set-cookie') || '';
  const cookie = setCookie.split(';')[0];
  assert.ok(cookie.includes('='), 'Session cookie must be returned');
  return cookie;
}

async function req(method, url, { cookie, body } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${url}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch (_) {}
  return { status: res.status, headers: res.headers, body: json, text };
}

test.before(async () => {
  permissions.seedDefaults();
  capabilities.seedCapabilities();
  await app.hydraulic.init({ backup: false, startSchedulers: false, log: () => {} });

  createUser('int_admin', 'Str0ngAdmin!99', ['admin']);
  createUser('int_cashier', 'Str0ngCash!99', ['hydraulic_cashier']);
  createUser('int_pump', 'Str0ngPump!99', ['pump_operator']);
  createUser('int_ws', 'Str0ngWork!99', ['workshop']);
  createUser('int_om', 'Str0ngOpsM!99', ['operational_manager', 'manager']);
  createUser('int_ho', 'Str0ngHoAc!99', ['hydraulic_ho_accounts']);
  createUser('int_wsacct', 'Str0ngWsAc!99', ['hydraulic_ws_accounts']);
  createUser('int_exec', 'Str0ngExec!99', ['hydraulic_executive']);

  server = app.httpServer.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  try { app.hydraulic.shutdown(); } catch (_) {}
  try { await new Promise((resolve) => server.close(resolve)); } catch (_) {}
  try { w1Db.rawDb.close(); } catch (_) {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
});

test('SSO & Auth Gate: unauthenticated blocked, WorkshopOne login unlocks /api/hydraulic, logout revokes immediately', async () => {
  const unauth = await req('GET', '/api/hydraulic/inventory');
  assert.equal(unauth.status, 401);

  const cookie = await loginAs('int_admin', 'Str0ngAdmin!99');
  const statusRes = await req('GET', '/api/hydraulic/auth/status', { cookie });
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.body.authenticated, true);
  assert.equal(statusRes.body.hasHydraulicAccess, true);
  assert.equal(statusRes.body.username, 'int_admin');
  assert.equal(statusRes.body.embeddedInWorkshopOne, true);

  const healthRes = await req('GET', '/api/hydraulic/health', { cookie });
  assert.equal(healthRes.status, 200);
  assert.equal(healthRes.body.ok, true);

  // Logout via WorkshopOne immediately revokes Hydraulic access
  await req('POST', '/api/auth/logout', { cookie });
  const afterLogout = await req('GET', '/api/hydraulic/inventory', { cookie });
  assert.equal(afterLogout.status, 401);
});

test('Default-Deny, RBAC, and Cost Field Scrubber enforcement across WorkshopOne roles', async () => {
  const adminCookie = await loginAs('int_admin', 'Str0ngAdmin!99');
  const cashierCookie = await loginAs('int_cashier', 'Str0ngCash!99');
  const pumpCookie = await loginAs('int_pump', 'Str0ngPump!99');

  // 1. User with no hydraulic module access is refused (403) and gets hasHydraulicAccess=false
  const pumpStatus = await req('GET', '/api/hydraulic/auth/status', { cookie: pumpCookie });
  assert.equal(pumpStatus.status, 200);
  assert.equal(pumpStatus.body.hasHydraulicAccess, false);
  const pumpInv = await req('GET', '/api/hydraulic/inventory', { cookie: pumpCookie });
  assert.equal(pumpInv.status, 403);
  assert.equal(pumpInv.body.code, 'FORBIDDEN_MODULE_ACCESS');

  // 2. Unregistered endpoint fails closed with default-deny
  const unreg = await req('GET', '/api/hydraulic/unregistered-secret-endpoint', { cookie: adminCookie });
  assert.equal(unreg.status, 403);
  assert.equal(unreg.body.code, 'ENDPOINT_NOT_REGISTERED');

  // 3. Seed an inventory item with wholesale Cost as admin
  const addItem = await req('POST', '/api/hydraulic/inventory', {
    cookie: adminCookie,
    body: {
      uniqueId: 'HYD-TEST-001',
      productName: 'R2AT 1/2" Hydraulic Hose',
      specificationCode: 'R2AT-08',
      size: '1/2',
      qty: 50,
      unit: 'm',
      cost: 1250,
      price: 2100,
      reorderLevel: 10,
    },
  });
  assert.equal(addItem.status, 200);

  // Admin sees unmasked Cost
  const adminInv = await req('GET', '/api/hydraulic/inventory', { cookie: adminCookie });
  assert.equal(adminInv.status, 200);
  const adminRow = adminInv.body.find((r) => r.UniqueID === 'HYD-TEST-001');
  assert.equal(adminRow.Cost, 1250);

  // Cashier sees item but Cost is SCRUBBED by fieldScrubber
  const cashierInv = await req('GET', '/api/hydraulic/inventory', { cookie: cashierCookie });
  assert.equal(cashierInv.status, 200);
  const cashierRow = cashierInv.body.find((r) => r.UniqueID === 'HYD-TEST-001');
  assert.ok(cashierRow, 'Cashier should see inventory row');
  assert.equal('Cost' in cashierRow, false, 'Wholesale Cost must be scrubbed for hydraulic_cashier');

  // Cashier cannot reverse journals (missing hydraulic.journal.reverse)
  const cashierRev = await req('POST', '/api/hydraulic/ledger/journals/1/reverse', {
    cookie: cashierCookie,
    body: { reason: 'test' },
  });
  assert.equal(cashierRev.status, 403);
  assert.equal(cashierRev.body.code, 'FORBIDDEN_PERMISSION_REQUIRED');
});

test('Canonical Machine <-> WorkshopOne Asset Bridge, Asset 360, Vehicle Costing & Double-Count Guard', async () => {
  const adminCookie = await loginAs('int_admin', 'Str0ngAdmin!99');

  // Seed 2 real WorkshopOne vehicles
  const a1 = w1Db.run(
    "INSERT INTO assets (code, code_norm, registration, ec_code, type, status, in_register) VALUES ('HEX-18', 'HEX18', '', 'HEX-18', 'Excavator', 'active', 1)"
  );
  const a2 = w1Db.run(
    "INSERT INTO assets (code, code_norm, registration, ec_code, type, status, in_register) VALUES ('LB-11', 'LB11', 'ZA-7092', 'LB-11', 'Low Bed', 'active', 1)"
  );
  const hex18Id = Number(a1.lastInsertRowid);
  const lb11Id = Number(a2.lastInsertRowid);
  const assetCountBefore = w1Db.get('SELECT COUNT(*) AS c FROM assets').c;

  // Seed Hydraulic machines (including M- prefix & shop overhead)
  const hdb = app.hydraulic.connection._db;
  const cust = hdb.prepare("SELECT CustomerID FROM Customers WHERE Kind = 'internal' LIMIT 1").get();
  const internalCustId = cust
    ? cust.CustomerID
    : Number(hdb.prepare("INSERT INTO Customers (Name, Kind, Active) VALUES ('Internal / Own Fleet', 'internal', 1)").run().lastInsertRowid);

  const m1 = Number(hdb.prepare("INSERT INTO Machines (Code, Name, Kind, CustomerID, Active) VALUES ('M-HEX-18', 'HEX-18', 'internal', ?, 1)").run(internalCustId).lastInsertRowid);
  hdb.prepare("INSERT INTO Machines (Code, Name, Kind, CustomerID, Active) VALUES ('M-ZA-7092', 'ZA-7092', 'internal', ?, 1)").run(internalCustId);
  hdb.prepare("INSERT INTO Machines (Code, Name, Kind, CustomerID, Active) VALUES ('M-STANDBY-HOSE', 'Standby Hose', 'internal', ?, 1)").run(internalCustId);

  // Trigger auto-sync via API
  const syncRes = await req('POST', '/api/hydraulic/machines/sync-w1-links', { cookie: adminCookie, body: {} });
  assert.equal(syncRes.status, 200);
  assert.equal(syncRes.body.stats.autoMatched, 2);
  assert.ok(syncRes.body.stats.shopOverhead >= 1, 'Expected standby machine tagged as shop_overhead');

  // Must NEVER auto-create bogus vehicles in WorkshopOne assets
  assert.equal(w1Db.get('SELECT COUNT(*) AS c FROM assets').c, assetCountBefore);

  const linksRes = await req('GET', '/api/hydraulic/machines/w1-links', { cookie: adminCookie });
  assert.equal(linksRes.status, 200);
  const mHex = linksRes.body.machines.find((x) => x.Code === 'M-HEX-18');
  const mZa = linksRes.body.machines.find((x) => x.Code === 'M-ZA-7092');
  const mStandby = linksRes.body.machines.find((x) => x.Code === 'M-STANDBY-HOSE');
  assert.equal(mHex.W1AssetID, hex18Id);
  assert.equal(mZa.W1AssetID, lb11Id);
  assert.equal(mStandby.LinkStatus, 'shop_overhead');
  assert.equal(mStandby.W1AssetID, null);

  // Finalize an internal Hydraulic invoice on HEX-18 (with crimping labour + hose)
  const hose = hdb.prepare("SELECT InventoryID FROM Inventory WHERE UniqueID = 'HYD-TEST-001'").get();
  const invDate = '2026-11-15';
  const finRes = await req('POST', '/api/hydraulic/invoices/finalize', {
    cookie: adminCookie,
    body: {
      invoiceDate: invDate,
      customerId: internalCustId,
      machineId: m1,
      isInternal: true,
      billedToName: 'HEX-18',
      items: [
        { inventoryId: hose.InventoryID, description: 'R2AT 1/2" Hydraulic Hose', unit: 'm', qty: 2, rate: 2100 },
        { inventoryId: null, description: 'Crimping charge 1/2"', unit: 'job', qty: 1, rate: 16000 },
      ],
    },
  });
  assert.equal(finRes.status, 200, `Finalize failed: ${finRes.text}`);

  // Verify GL remains strictly balanced
  const gl = hdb.prepare('SELECT ROUND(SUM(Debit),2) dr, ROUND(SUM(Credit),2) cr FROM JournalLines').get();
  assert.equal(gl.dr, gl.cr);

  // Add a WorkshopOne job card mentioning "hydraulic hose" on HEX-18 in 2026-11 to test double-count guard
  w1Db.run(
    "INSERT INTO job_cards (job_no, asset_id, type, status, description, created_at, started_at, total_cost) VALUES ('2026/11/R/999', ?, 'repair', 'IN_PROGRESS', 'Boom hydraulic hose burst replacement', '2026-11-15 10:00:00', '2026-11-15 10:00:00', 5000)",
    hex18Id
  );

  // Asset 360 includes hydraulic timeline & history
  const a360 = await req('GET', `/api/assets/${hex18Id}`, { cookie: adminCookie });
  assert.equal(a360.status, 200);
  assert.equal(a360.body.hydraulic_hose_history.count, 1);
  assert.ok(a360.body.timeline.some((t) => t.kind === 'hydraulic'), 'Asset 360 timeline must include hydraulic event');

  // Vehicle Final Costing surfaces hydraulic_hose separately + triggers double-count warning
  const vc = await req('GET', `/api/vehicle-costing/report?asset_id=${hex18Id}&month=2026-11`, { cookie: adminCookie });
  assert.equal(vc.status, 200);
  assert.equal(vc.body.summary.hydraulic_hose_included_in_repair, false);
  assert.equal(vc.body.summary.hydraulic_hose_overlap_warning, true);
  assert.ok(vc.body.breakdown.hydraulic_hose.total > 0);
  assert.ok(vc.body.breakdown.hydraulic_hose.potential_overlaps.length >= 1);

  // Master Cockpit returns hydraulic summary for admin
  const md = await req('GET', '/api/master-dashboard/summary', { cookie: adminCookie });
  assert.equal(md.status, 200);
  assert.ok(md.body.hydraulic, 'Master cockpit should include hydraulic KPIs for admin');
  assert.equal(md.body.hydraulic.machineLinks.linked, 2);
});

test('Labour Bills 4-Stage SoD Workflow + Nav Badges + CSP-Clean /hydraulic SPA', async () => {
  const adminCookie = await loginAs('int_admin', 'Str0ngAdmin!99');
  const wsCookie = await loginAs('int_ws', 'Str0ngWork!99');
  const omCookie = await loginAs('int_om', 'Str0ngOpsM!99');
  const hoCookie = await loginAs('int_ho', 'Str0ngHoAc!99');
  const wsAcctCookie = await loginAs('int_wsacct', 'Str0ngWsAc!99');

  // Finalizing the Rs 16,000 crimping job above auto-triggers a Labour Bill (threshold >= Rs 15,000);
  // call check-now as a safe idempotent fallback if the async post-finalize trigger hasn't landed yet.
  let listRes = await req('GET', '/api/hydraulic/labour-bills', { cookie: adminCookie });
  assert.equal(listRes.status, 200);
  let bills = Array.isArray(listRes.body) ? listRes.body : (listRes.body.bills || listRes.body.rows || []);
  let billId = bills.length > 0 ? bills[0].BillID : null;
  if (!billId) {
    const checkRes = await req('POST', '/api/hydraulic/labour-bills/check-now', { cookie: adminCookie, body: { force: true } });
    assert.equal(checkRes.status, 200);
    assert.equal(checkRes.body.triggered, true);
    billId = checkRes.body.billId;
  }
  assert.ok(billId, 'Expected a generated Labour Bill from the Rs 16,000 crimping invoice');

  // Nav badge reports 1 pending hydraulic labour bill for workshop certifier
  const badges = await req('GET', '/api/notifications/nav-badges', { cookie: wsCookie });
  assert.equal(badges.status, 200);
  assert.equal(badges.body.badges['hydraulic-labour-bills'].count, 1);

  // Stage 1: Workshop Supervisor certifies
  const cert = await req('POST', `/api/hydraulic/labour-bills/${billId}/certify`, { cookie: wsCookie, body: { note: 'Verified work' } });
  assert.equal(cert.status, 200);
  assert.equal(cert.body.bill.Status, 'CERTIFIED');

  // SoD check: Workshop Supervisor cannot OM-approve
  const badOm = await req('POST', `/api/hydraulic/labour-bills/${billId}/approve-om`, { cookie: wsCookie, body: { note: 'Self' } });
  assert.equal(badOm.status, 403);

  // Stage 2: Operations Manager approves
  const om = await req('POST', `/api/hydraulic/labour-bills/${billId}/approve-om`, { cookie: omCookie, body: { note: 'OM OK' } });
  assert.equal(om.status, 200);
  assert.equal(om.body.bill.Status, 'OM_APPROVED');

  // Stage 3: HO Accounts approves
  const ho = await req('POST', `/api/hydraulic/labour-bills/${billId}/approve-ho`, { cookie: hoCookie, body: { note: 'HO OK' } });
  assert.equal(ho.status, 200);
  assert.equal(ho.body.bill.Status, 'HO_APPROVED');

  // Stage 4: Workshop Accounts pays & seals (AES-256-GCM)
  const pay = await req('POST', `/api/hydraulic/labour-bills/${billId}/pay`, {
    cookie: wsAcctCookie,
    body: { method: 'Cash', paymentRef: 'PV-INT-01', paidTo: 'Hydraulic Tech' },
  });
  assert.equal(pay.status, 200);
  assert.equal(pay.body.bill.Status, 'CLOSED');
  assert.equal(pay.body.integrity.valid, true);

  // Verify single-shell unification: /hydraulic/* redirects to WorkshopOne /#/hydraulic-*
  // with strict DENY framing, and native /hydraulic/hyd-module.{js,css} serve 200 OK.
  const redirRoot = await fetch(`${baseUrl}/hydraulic`, { redirect: 'manual', headers: { Cookie: adminCookie } });
  assert.equal(redirRoot.status, 302);
  assert.equal(redirRoot.headers.get('location'), '/#/hydraulic-dashboard');
  assert.equal(redirRoot.headers.get('x-frame-options'), 'DENY');
  assert.match(redirRoot.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);

  const redirSub = await fetch(`${baseUrl}/hydraulic/labour-bills?tab=my_actions&embed=1`, { redirect: 'manual', headers: { Cookie: adminCookie } });
  assert.equal(redirSub.status, 302);
  assert.equal(redirSub.headers.get('location'), '/#/hydraulic-labour-bills?tab=my_actions');

  const redirUsers = await fetch(`${baseUrl}/hydraulic/users`, { redirect: 'manual', headers: { Cookie: adminCookie } });
  assert.equal(redirUsers.status, 302);
  assert.equal(redirUsers.headers.get('location'), '/#/access');

  const modJs = await fetch(`${baseUrl}/hydraulic/hyd-module.js`, { headers: { Cookie: adminCookie } });
  assert.equal(modJs.status, 200);
  const modJsTxt = await modJs.text();
  assert.match(modJsTxt, /WOHydraulicApp/, 'Native Hydraulic bundle must expose WOHydraulicApp');

  const modCss = await fetch(`${baseUrl}/hydraulic/hyd-module.css`, { headers: { Cookie: adminCookie } });
  assert.equal(modCss.status, 200);
  const modCssTxt = await modCss.text();
  assert.match(modCssTxt, /#wo-hyd-root/, 'Native Hydraulic CSS must be scoped to #wo-hyd-root');

  // Regression checks: workers/expenses registered, HO/Executive access Master Cockpit,
  // browser Accept:text/html gets CSP-clean printable HTML on PDF/HTML routes, and single-session revoke works.
  const workersRes = await req('GET', '/api/hydraulic/workers', { cookie: adminCookie });
  assert.equal(workersRes.status, 200);
  const expensesRes = await req('GET', '/api/hydraulic/expenses', { cookie: adminCookie });
  assert.equal(expensesRes.status, 200);

  const execCookie = await loginAs('int_exec', 'Str0ngExec!99');
  const execMd = await req('GET', '/api/master-dashboard/summary', { cookie: execCookie });
  assert.equal(execMd.status, 200);
  assert.ok(execMd.body.hydraulic, 'hydraulic_executive must see Master Cockpit with Hydraulic KPIs');
  const hoMd = await req('GET', '/api/master-dashboard/summary', { cookie: hoCookie });
  assert.equal(hoMd.status, 200);
  assert.ok(hoMd.body.hydraulic, 'hydraulic_ho_accounts must see Master Cockpit with Hydraulic KPIs');

  const htmlHeaders = { Cookie: adminCookie, Accept: 'text/html,application/xhtml+xml' };
  for (const url of [
    '/api/hydraulic/job-profit/html',
    '/api/hydraulic/job-profit/pdf',
    `/api/hydraulic/labour-bills/${billId}/html`,
    `/api/hydraulic/labour-bills/${billId}/pdf`,
  ]) {
    const r = await fetch(`${baseUrl}${url}`, { headers: htmlHeaders });
    const txt = await r.text();
    assert.equal(r.status, 200, `Expected 200 printable HTML for ${url}, got ${r.status}`);
    assert.match(r.headers.get('content-type') || '', /text\/html/i);
    assert.doesNotMatch(txt, /\son[a-z]+=/i, `Printable HTML for ${url} must have zero inline on* handlers`);
    assert.match(txt, /data-print/, `Printable HTML for ${url} must include CSP-safe Print button`);
  }

  // Individual session revoke endpoint works cleanly
  const sessList = await req('GET', '/api/hydraulic/auth/sessions', { cookie: execCookie });
  assert.equal(sessList.status, 200);
  assert.ok(Array.isArray(sessList.body) && sessList.body.length >= 1);
  const revOne = await req('POST', `/api/hydraulic/auth/sessions/${sessList.body[0].sessionId}/revoke`, { cookie: execCookie });
  assert.equal(revOne.status, 200);
  assert.equal(revOne.body.success, true);
});

test('Deep 3-System Integration: Bidirectional Job Card Links, Finance Reconciliation P&L Fold-In, Board Excel & Ctrl+K Search', async () => {
  const adminCookie = await loginAs('int_admin', 'Str0ngAdmin!99');
  const hdb = app.hydraulic.connection._db;

  // Locate HEX-18 asset, W1 job card 2026/11/R/999, and finalized Hydraulic invoice created in Test 3
  const hex18 = w1Db.get("SELECT id FROM assets WHERE code = 'HEX-18'");
  const w1Job = w1Db.get("SELECT id, job_no FROM job_cards WHERE job_no = '2026/11/R/999'");
  const hydInv = hdb.prepare("SELECT InvoiceID, InvoiceNo, GrandTotal FROM Invoices WHERE UPPER(Status) = 'FINALIZED' AND IsInternal = 1 ORDER BY InvoiceID DESC LIMIT 1").get();
  assert.ok(hex18 && w1Job && hydInv, 'Pre-existing HEX-18 asset, W1 job card, and Hydraulic invoice must exist');

  // 1. Search W1 job cards from Hydraulic bridge scoped to HEX-18
  const jcSearch = await req('GET', `/api/hydraulic/w1-jobcards/search?assetId=${hex18.id}`, { cookie: adminCookie });
  assert.equal(jcSearch.status, 200);
  assert.ok(jcSearch.body.some((j) => j.id === w1Job.id), 'w1-jobcards/search must find HEX-18 job card');

  // Before linking, GET /api/jobs/:id lists the unlinked same-window Hydraulic bill as a candidate
  const jobBefore = await req('GET', `/api/jobs/${w1Job.id}`, { cookie: adminCookie });
  assert.equal(jobBefore.status, 200);
  assert.ok(jobBefore.body.hydraulicWork, 'GET /api/jobs/:id must return hydraulicWork');
  assert.equal(jobBefore.body.hydraulicWork.linkedInvoices.length, 0);
  assert.ok(jobBefore.body.hydraulicWork.candidateUnlinkedInvoices.some((i) => i.InvoiceID === hydInv.InvoiceID));

  // 2. Link Hydraulic invoice to WorkshopOne Job Card
  const linkRes = await req('POST', `/api/hydraulic/invoices/${hydInv.InvoiceID}/link-w1-job`, {
    cookie: adminCookie,
    body: { w1JobCardId: w1Job.id },
  });
  assert.equal(linkRes.status, 200);
  assert.equal(linkRes.body.w1JobCardId, w1Job.id);

  // Verify GET /api/jobs/:id now shows linked Hydraulic invoice & totals
  const jobAfter = await req('GET', `/api/jobs/${w1Job.id}`, { cookie: adminCookie });
  assert.equal(jobAfter.status, 200);
  assert.equal(jobAfter.body.hydraulicWork.linkedInvoices.length, 1);
  assert.equal(jobAfter.body.hydraulicWork.linkedInvoices[0].InvoiceID, hydInv.InvoiceID);

  // 3. Ensure Hydraulic Machine for a vehicle with no Hydraulic machine yet (creates in hydraulic.db only, zero W1 asset creation)
  const w1AssetsBefore = w1Db.get('SELECT COUNT(*) c FROM assets').c;
  const newAsset = w1Db.run("INSERT INTO assets (code, code_norm, type, status, in_register) VALUES ('VR-64', 'VR64', 'Vibrating Roller', 'active', 1)");
  const ensureRes = await req('POST', '/api/hydraulic/machines/ensure-for-w1-asset', {
    cookie: adminCookie,
    body: { w1AssetId: Number(newAsset.lastInsertRowid) },
  });
  assert.equal(ensureRes.status, 200);
  assert.equal(ensureRes.body.machine.W1AssetID, Number(newAsset.lastInsertRowid));
  assert.equal(w1Db.get('SELECT COUNT(*) c FROM assets').c, w1AssetsBefore + 1);

  // 4. Finance Reconciliation Queue: inspect overlap, enforce duplicate reason, then approve INCLUDE_OUR_COST
  const reconBefore = await req('GET', '/api/hydraulic/reconciliation/w1-vehicle-costs?month=2026-11', { cookie: adminCookie });
  assert.equal(reconBefore.status, 200);
  const recItem = reconBefore.body.items.find((x) => x.InvoiceID === hydInv.InvoiceID);
  assert.ok(recItem && recItem.hasOverlap === true, 'Reconciliation item must surface the W1 overlap warning');

  // Excluding without a reason must fail 400
  const badExcl = await req('POST', `/api/hydraulic/reconciliation/w1-vehicle-costs/${hydInv.InvoiceID}`, {
    cookie: adminCookie,
    body: { status: 'EXCLUDE_DUPLICATE', note: '' },
  });
  assert.equal(badExcl.status, 400);

  // Approve at Actual Shop Landed Cost (INCLUDE_OUR_COST)
  const vcBefore = await req('GET', `/api/vehicle-costing/report?asset_id=${hex18.id}&month=2026-11`, { cookie: adminCookie });
  const repairBefore = vcBefore.body.summary.repair_cost;

  const approveRes = await req('POST', `/api/hydraulic/reconciliation/w1-vehicle-costs/${hydInv.InvoiceID}`, {
    cookie: adminCookie,
    body: { status: 'INCLUDE_OUR_COST', note: 'Verified complementary hose crimping' },
  });
  assert.equal(approveRes.status, 200);
  assert.equal(approveRes.body.status, 'INCLUDE_OUR_COST');
  assert.ok(approveRes.body.basisAmount > 0, 'Frozen shop cost basis amount must be positive');

  // 5. Verify authoritative fold-in across Vehicle Costing, Fleet Profitability P&L, and Cost Teardown
  const vcAfter = await req('GET', `/api/vehicle-costing/report?asset_id=${hex18.id}&month=2026-11`, { cookie: adminCookie });
  assert.equal(vcAfter.status, 200);
  assert.equal(vcAfter.body.summary.hydraulic_hose_included_in_repair, true);
  assert.equal(vcAfter.body.summary.hydraulic_hose_verified_cost, approveRes.body.basisAmount);
  assert.equal(Math.round((vcAfter.body.summary.repair_cost - repairBefore) * 100) / 100, approveRes.body.basisAmount);

  const fp = await req('GET', '/api/fleet/finance/vehicle-profitability?year=2026&month=11', { cookie: adminCookie });
  assert.equal(fp.status, 200);
  const fpHex = fp.body.report.find((r) => r.assetId === hex18.id);
  assert.ok(fpHex && fpHex.hydraulicHoseCostCents === Math.round(approveRes.body.basisAmount * 100));

  const td = await req('GET', `/api/reports/teardown/asset/${hex18.id}`, { cookie: adminCookie });
  assert.equal(td.status, 200);
  assert.equal(td.body.buckets.hydraulic_hose, approveRes.body.basisAmount);

  // 6. Consolidated 3-System Board Pack Excel + Ctrl+K Hydraulic global search
  const xlsxRes = await fetch(`${baseUrl}/api/master-dashboard/export-3system.xlsx?year=2026&month=11`, {
    headers: { Cookie: adminCookie },
  });
  assert.equal(xlsxRes.status, 200);
  assert.match(xlsxRes.headers.get('content-type') || '', /spreadsheetml/);
  const buf = Buffer.from(await xlsxRes.arrayBuffer());
  assert.ok(buf.length > 2000, '3-system Board Pack xlsx must be non-empty');

  const searchRes = await req('GET', '/api/hydraulic/search?q=HEX', { cookie: adminCookie });
  assert.equal(searchRes.status, 200);
  assert.ok(Array.isArray(searchRes.body.results) && searchRes.body.results.length >= 1);
});

test('Single Unified System: 3-System Vehicle 360 Fuel+Hydraulic, Operational Dashboard, Bell & Attention Alerts, Idempotent Mechanics Sync', async () => {
  const adminCookie = await loginAs('int_admin', 'Str0ngAdmin!99');
  const pumpCookie = await loginAs('int_pump', 'Str0ngPump!99');
  const hex18 = w1Db.get("SELECT id FROM assets WHERE code = 'HEX-18'");
  assert.ok(hex18, 'HEX-18 must exist');

  // 1. Seed a fuel dispense on HEX-18 and verify Asset 360 includes fuel_summary + hydraulic_hose_history
  w1Db.run(
    `INSERT INTO fuel_issues (issue_no, asset_id, asset_code, vehicle_ref, fuel_type, litres, fuel_price_cents, total_cost_cents, issue_date, is_voided)
     VALUES ('FUEL-INT-001', ?, 'HEX-18', 'HEX-18', 'AUTO_DIESEL', 120, 32000, 3840000, '2026-11-16', 0)`,
    hex18.id
  );
  const a360 = await req('GET', `/api/assets/${hex18.id}`, { cookie: adminCookie });
  assert.equal(a360.status, 200);
  assert.ok(a360.body.fuel_summary, 'Asset 360 must return fuel_summary');
  assert.equal(a360.body.fuel_summary.lifetime_litres, 120);
  assert.equal(a360.body.fuel_summary.lifetime_cost, 38400);
  assert.ok(a360.body.timeline.some((t) => t.kind === 'fuel'), 'Asset 360 timeline must include fuel events');
  assert.ok(a360.body.hydraulic_hose_history.verified_count >= 1, 'Asset 360 must reflect verified Hydraulic P&L count');

  // 2. Operational Dashboard returns hydraulic_summary for admin, and hides it from pump_operator
  const dashAdmin = await req('GET', '/api/reports/dashboard', { cookie: adminCookie });
  assert.equal(dashAdmin.status, 200);
  assert.ok(dashAdmin.body.hydraulic_summary, 'Admin dashboard must include hydraulic_summary');
  assert.ok(typeof dashAdmin.body.needs_attention.hydraulic_low_stock === 'number');

  const dashPump = await req('GET', '/api/reports/dashboard', { cookie: pumpCookie });
  assert.equal(dashPump.status, 200);
  assert.equal(dashPump.body.hydraulic_summary, null, 'Non-hydraulic role must not receive hydraulic_summary');

  // 3. Seed a low-stock Hydraulic SKU and verify Unified Notification Bell + Needs Attention surface it
  const lowSku = await req('POST', '/api/hydraulic/inventory', {
    cookie: adminCookie,
    body: {
      uniqueId: 'HYD-LOW-001',
      productName: '1/2" Ferrule Critical',
      qty: 2,
      unit: 'pcs',
      cost: 200,
      price: 350,
      reorderLevel: 10,
    },
  });
  assert.equal(lowSku.status, 200);

  const notifRes = await req('GET', '/api/notifications', { cookie: adminCookie });
  assert.equal(notifRes.status, 200);
  assert.ok(
    (notifRes.body.items || []).some((it) => it.kind === 'hydraulic_low_stock' && it.link === '#/hydraulic-inventory'),
    'Top-bar notification bell must surface Hydraulic low-stock alert'
  );

  const anomRes = await req('GET', '/api/reports/anomalies', { cookie: adminCookie });
  assert.equal(anomRes.status, 200);
  assert.ok(anomRes.body.hydraulic, 'Needs Attention anomalies must include hydraulic block');
  assert.ok(
    anomRes.body.hydraulic.low_stock.some((s) => s.UniqueID === 'HYD-LOW-001'),
    'Needs Attention hydraulic low_stock must include critical SKU'
  );

  // 4. WorkshopOne Mechanics -> Hydraulic Workers sync is idempotent
  w1Db.run("INSERT OR IGNORE INTO mechanics (name, name_norm, active) VALUES ('Kamal Perera', 'kamal perera', 1)");
  w1Db.run("INSERT OR IGNORE INTO mechanics (name, name_norm, active) VALUES ('Nimal Silva', 'nimal silva', 1)");

  const mechList = await req('GET', '/api/hydraulic/w1-mechanics', { cookie: adminCookie });
  assert.equal(mechList.status, 200);
  assert.ok(mechList.body.some((m) => m.name === 'Kamal Perera'));

  const sync1 = await req('POST', '/api/hydraulic/workers/sync-from-w1', { cookie: adminCookie, body: {} });
  assert.equal(sync1.status, 200);
  assert.ok(sync1.body.addedCount >= 2, 'First sync must import active W1 mechanics');
  assert.ok(sync1.body.workers.some((w) => w.Name === 'Kamal Perera'));

  const sync2 = await req('POST', '/api/hydraulic/workers/sync-from-w1', { cookie: adminCookie, body: {} });
  assert.equal(sync2.status, 200);
  assert.equal(sync2.body.addedCount, 0, 'Second sync must be strictly idempotent (zero duplicates)');
});
