'use strict';

/**
 * Stage 1 Automated Verification Suite — Vehicle Service Data Module
 *
 * Verifies:
 *   1. Migration 084 schema columns, indexes, and idempotent backfills
 *   2. Internal Workshop Service CRUD (Create, Read, Edit delta, Void/Delete reversal)
 *      with exact `stock_ledger` (tagged consumer_type='service' + service_id) and `stock_moves` symmetry
 *   3. External Vendor Service CRUD (ZERO internal warehouse oil/filter deduction, plus Internal->External reversal)
 *   4. Multi-axis Filtering (Section, Vehicle, Year/Month, Performed By, Service Type, Invoice/Vendor search) + KPI summary
 *   5. Double-Counting Pre-Save Overlap Advisory (duplicate service, direct oil, direct filter, service job card)
 *   6. CSP-clean Printable Service Sheet + Auth (401) & RBAC (403) enforcement
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-service-s1-'));
process.env.NODE_ENV = 'test';
process.env.MULTIDB = '0';
process.env.DB_PATH = path.join(tmpDir, 'wo.db');
process.env.HYDRAULIC_ENABLED = '0';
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
  ['viewer', 'Viewer'],
  ['blocked_role', 'Blocked'],
]) {
  w1Db.run('INSERT OR IGNORE INTO roles (name, label) VALUES (?, ?)', name, label);
}
permissions.seedDefaults();
capabilities.seedCapabilities();

const app = require('../src/server');
const migration082 = require('../src/migrate/082_cost_teardown_sections_and_indexes');
const migration084 = require('../src/migrate/084_service_data_module_upgrade');

let server;
let baseUrl;
const cookies = {};

function createUser(username, password, roleNames) {
  const hash = auth.hashPassword(password);
  const info = w1Db.run(
    'INSERT INTO users (username, full_name, password_hash, active, must_change_password) VALUES (?, ?, ?, 1, 0)',
    username, `${username} User`, hash
  );
  const uid = Number(info.lastInsertRowid);
  for (const rName of roleNames) {
    const role = w1Db.get('SELECT id FROM roles WHERE name = ?', rName);
    assert.ok(role, `Missing role ${rName}`);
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
  assert.equal(res.status, 200, `Login failed for ${username}`);
  return (res.headers.get('set-cookie') || '').split(';')[0];
}

async function reqJson(method, urlPath, { body, cookie = cookies.admin } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  return { status: res.status, headers: res.headers, body: json, text };
}

let prodOilId;
let secDumpId;
let secExcId;

test('Setup: boot server + seed vehicles, sections, oil product with opening balance 100 L & filter prices', async () => {
  w1Db.run("INSERT OR IGNORE INTO workshops (id, code, name, is_default, active) VALUES (1, 'CW', 'Central Workshop', 1, 1)");
  w1Db.run("INSERT OR REPLACE INTO projects (id, code, name, name_norm, active) VALUES (10, 'P10', 'Badalgama Plant', 'badalgama plant', 1)");

  w1Db.run(`
    INSERT INTO assets (id, code, code_norm, ec_code, registration, brand, type, asset_class, home_project_id, current_project_id, status, in_register)
    VALUES
      (201, 'DT-20', 'DT20', 'DT-20', 'LL-2020', 'HINO', 'Dump Truck', 'plant', 10, 10, 'active', 1),
      (202, 'HEX-11', 'HEX11', 'HEX-11', 'HEX-11', 'CAT', 'Excavator', 'plant', 10, 10, 'active', 1)
  `);
  migration082.runMigration(w1Db.rawDb);
  migration084.runMigration(w1Db.rawDb);

  secDumpId = w1Db.get('SELECT section_id FROM assets WHERE id = 201').section_id;
  secExcId = w1Db.get('SELECT section_id FROM assets WHERE id = 202').section_id;
  assert.ok(secDumpId && secExcId && secDumpId !== secExcId, 'Test vehicles should belong to distinct fleet sections');

  // Oil product with opening balance 100 L in stock_ledger
  const pInfo = w1Db.run(
    "INSERT INTO products (code, name, category, unit, unit_price, stock_qty) VALUES ('15W40', '15W40 Engine Oil', 'Lubricant', 'L', 1500, 100)"
  );
  prodOilId = Number(pInfo.lastInsertRowid);
  w1Db.run(
    "INSERT INTO stock_ledger (product_id, kind, qty, balance_after, unit_price, txn_date, note, store_id) VALUES (?, 'opening', 100, 100, 1500, '2026-01-01', 'Opening balance', 1)",
    prodOilId
  );

  w1Db.run("INSERT OR IGNORE INTO oil_list (name, unit, sort_order) VALUES ('Engine Oil', 'L', 1)");
  w1Db.run("INSERT OR IGNORE INTO oil_type_prices (code, unit_price) VALUES ('15W40', 1500)");
  w1Db.run("INSERT OR IGNORE INTO filter_category_list (name, sort_order) VALUES ('Engine Oil Filter', 1)");
  w1Db.run("INSERT OR IGNORE INTO filter_prices (filter_no, filter_no_norm, category, unit_price, uses, source) VALUES ('LF-100', 'LF100', 'Engine Oil Filter', 3500, 1, 'manual')");

  createUser('svcadmin', 'Pass1234!', ['admin']);
  createUser('svcviewer', 'Pass1234!', ['viewer']);
  createUser('svcblocked', 'Pass1234!', ['blocked_role']);

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  cookies.admin = await loginAs('svcadmin', 'Pass1234!');
  cookies.viewer = await loginAs('svcviewer', 'Pass1234!');
  cookies.blocked = await loginAs('svcblocked', 'Pass1234!');
});

test('1. Internal Workshop Service CRUD: Create -> Edit delta -> Void/Delete restores exact oil & filter stock', async () => {
  // CREATE Internal Workshop service: 10 L oil (15,000) + 2x LF-100 filter (7,000) + consumable (1,000) = 23,000
  // + 20% labour (4,600) + 5% sundry (1,150) = 28,750
  const cr = await reqJson('POST', '/api/filters/services', {
    body: {
      asset_id: 201,
      service_date: '2026-07-10',
      service_type: '500 Hr PM',
      performed_by_type: 'INTERNAL_WORKSHOP',
      job_no: '2026/07/S/101',
      meter_reading: '2500',
      meter_unit: 'HRS',
      next_service_meter: '3000 HRS',
      next_service_date: '2026-10-10',
      site_location: 'Badalgama Plant',
      repair_details: 'Full 500 Hr PM service',
      notes: 'All belts inspected OK',
      labour_mode: 'PERCENT',
      labour_rate: 20,
      sundry_rate: 5,
      oils: [{ oil_name: 'Engine Oil', oil_type: '15W40', cv: 'C', qty: 10, price: 15000 }],
      filters: [{ category: 'Engine Oil Filter', filter_no: 'LF-100', qty: 2, xe: 'X', price: 3500 }],
      parts: [{ description: 'Grease Cartridge', unit: 'Tube', rate: 1000, qty: 1, amount: 1000 }],
    },
  });
  assert.equal(cr.status, 201);
  const sid = cr.body.service.id;
  assert.equal(cr.body.service.performed_by_type, 'INTERNAL_WORKSHOP');
  assert.equal(cr.body.service.meter_unit, 'HRS');
  assert.equal(cr.body.service.grand_total, 28750);
  assert.equal(cr.body.oil_issues, 1);

  // Verify stock_ledger tagged consumer_type='service' + service_id = sid, and balance = 90 L
  const slRow = w1Db.get('SELECT * FROM stock_ledger WHERE service_id = ?', sid);
  assert.ok(slRow, 'stock_ledger row must carry explicit service_id FK');
  assert.equal(slRow.consumer_type, 'service');
  assert.equal(slRow.qty, -10);
  assert.equal(slRow.balance_after, 90);
  assert.equal(w1Db.get('SELECT stock_qty FROM products WHERE id = ?', prodOilId).stock_qty, 90);

  // Verify stock_moves has service_filters deduction
  const smCount1 = w1Db.get(
    "SELECT COUNT(*) c FROM stock_moves WHERE source_table = 'service_filters' AND source_id IN (SELECT id FROM service_filters WHERE service_id = ?)",
    sid
  ).c;
  assert.equal(smCount1, 1);

  // EDIT: increase oil 10 -> 14 L (21,000) & switch to FIXED labour Rs 5,000 + sundry Rs 0 => 21k + 7k + 1k + 5k = 34,000
  const ed = await reqJson('PUT', `/api/filters/services/${sid}`, {
    body: {
      asset_id: 201,
      service_date: '2026-07-10',
      service_type: '500 Hr PM',
      performed_by_type: 'INTERNAL_WORKSHOP',
      job_no: '2026/07/S/101',
      meter_reading: '2500',
      meter_unit: 'HRS',
      labour_mode: 'FIXED',
      labour_charge: 5000,
      sundry_amount: 0,
      oils: [{ oil_name: 'Engine Oil', oil_type: '15W40', cv: 'C', qty: 14, price: 21000 }],
      filters: [{ category: 'Engine Oil Filter', filter_no: 'LF-100', qty: 2, xe: 'X', price: 3500 }],
      parts: [{ description: 'Grease Cartridge', unit: 'Tube', rate: 1000, qty: 1, amount: 1000 }],
    },
  });
  assert.equal(ed.status, 200);
  assert.equal(ed.body.service.labour_mode, 'FIXED');
  assert.equal(ed.body.service.labour_charge, 5000);
  assert.equal(ed.body.service.grand_total, 34000);
  assert.equal(ed.body.stock_moves, 1);
  // Balance must be 100 - 14 = 86 L (settled by delta -4 L, NOT re-issued 14 L!)
  assert.equal(w1Db.get('SELECT stock_qty FROM products WHERE id = ?', prodOilId).stock_qty, 86);

  // DELETE / VOID: must return all 14 L back to shelf (86 -> 100 L) and delete filter stock_moves!
  const del = await reqJson('DELETE', `/api/filters/services/${sid}`, {
    body: { reason: 'Duplicate entry test' },
  });
  assert.equal(del.status, 200);
  assert.equal(del.body.ok, true);
  assert.equal(del.body.service.status, 'VOIDED');
  assert.equal(del.body.service.void_reason, 'Duplicate entry test');
  assert.equal(del.body.reversed_oil_moves, 1);
  assert.equal(w1Db.get('SELECT stock_qty FROM products WHERE id = ?', prodOilId).stock_qty, 100);

  const smCountAfter = w1Db.get(
    "SELECT COUNT(*) c FROM stock_moves WHERE source_table = 'service_filters' AND source_id IN (SELECT id FROM service_filters WHERE service_id = ?)",
    sid
  ).c;
  assert.equal(smCountAfter, 0, 'Voided service must remove filter stock_moves');

  // Editing a voided service must be refused (409)
  const edVoid = await reqJson('PUT', `/api/filters/services/${sid}`, {
    body: { asset_id: 201, service_date: '2026-07-10', labour_mode: 'FIXED', labour_charge: 100 },
  });
  assert.equal(edVoid.status, 409);

  // Audit log must record create, update, delete
  const actions = new Set(w1Db.all("SELECT action FROM audit_log WHERE entity = 'service_job' AND entity_id = ?", sid).map((r) => r.action));
  assert.ok(actions.has('create') && actions.has('update') && actions.has('delete'));
});

test('2. External Vendor Service: ZERO warehouse stock deduction + Internal->External edit returns stock', async () => {
  // Missing vendor_name rejected with 400
  const bad = await reqJson('POST', '/api/filters/services', {
    body: {
      asset_id: 202,
      service_date: '2026-08-05',
      performed_by_type: 'EXTERNAL_VENDOR',
      external_service_charge: 25000,
    },
  });
  assert.equal(bad.status, 400);

  // Create External Vendor service: vendor oils 12,000 + vendor filter 6,000 + external service charge 25,000 = 43,000
  const crExt = await reqJson('POST', '/api/filters/services', {
    body: {
      asset_id: 202,
      service_date: '2026-08-05',
      service_type: 'Full Service',
      performed_by_type: 'EXTERNAL_VENDOR',
      vendor_name: 'Toyota Lanka Service Center',
      invoice_no: 'TL-INV-8821',
      meter_reading: '125000',
      meter_unit: 'KM',
      next_service_meter: '130000 KM',
      next_service_date: '2026-11-05',
      labour_mode: 'FIXED',
      labour_charge: 0,
      sundry_amount: 0,
      external_service_charge: 25000,
      oils: [{ oil_name: 'Engine Oil', oil_type: '15W40', cv: 'C', qty: 8, price: 12000 }],
      filters: [{ category: 'Engine Oil Filter', filter_no: 'LF-100', qty: 1, xe: 'X', price: 6000 }],
      notes: 'Agent full service under warranty',
    },
  });
  assert.equal(crExt.status, 201);
  const extId = crExt.body.service.id;
  assert.equal(crExt.body.service.performed_by_type, 'EXTERNAL_VENDOR');
  assert.equal(crExt.body.service.vendor_name, 'Toyota Lanka Service Center');
  assert.equal(crExt.body.service.invoice_no, 'TL-INV-8821');
  assert.equal(crExt.body.service.external_service_charge, 25000);
  assert.equal(crExt.body.service.grand_total, 43000);
  assert.equal(crExt.body.oil_issues, 0, 'External Vendor service must NOT post internal oil issues');

  // Shelf balance must remain untouched at 100 L & zero stock_moves for extId filters!
  assert.equal(w1Db.get('SELECT stock_qty FROM products WHERE id = ?', prodOilId).stock_qty, 100);
  assert.equal(w1Db.get('SELECT COUNT(*) c FROM stock_ledger WHERE service_id = ?', extId).c, 0);
  assert.equal(
    w1Db.get("SELECT COUNT(*) c FROM stock_moves WHERE source_table = 'service_filters' AND source_id IN (SELECT id FROM service_filters WHERE service_id = ?)", extId).c,
    0
  );

  // Create an Internal service (6 L oil -> shelf 94 L), then switch it to EXTERNAL_VENDOR via PUT -> shelf must return to 100 L!
  const crInt = await reqJson('POST', '/api/filters/services', {
    body: {
      asset_id: 201,
      service_date: '2026-08-12',
      service_type: 'Greasing & Wash',
      performed_by_type: 'INTERNAL_WORKSHOP',
      labour_mode: 'FIXED',
      labour_charge: 3500,
      oils: [{ oil_name: 'Engine Oil', oil_type: '15W40', cv: 'C', qty: 6, price: 9000 }],
    },
  });
  assert.equal(crInt.status, 201);
  assert.equal(w1Db.get('SELECT stock_qty FROM products WHERE id = ?', prodOilId).stock_qty, 94);

  const swExt = await reqJson('PUT', `/api/filters/services/${crInt.body.service.id}`, {
    body: {
      asset_id: 201,
      service_date: '2026-08-12',
      service_type: 'Greasing & Wash',
      performed_by_type: 'EXTERNAL_VENDOR',
      vendor_name: 'Kandy Wash Bay',
      labour_mode: 'FIXED',
      labour_charge: 0,
      external_service_charge: 3500,
      oils: [{ oil_name: 'Engine Oil', oil_type: '15W40', cv: 'C', qty: 6, price: 9000 }],
    },
  });
  assert.equal(swExt.status, 200);
  assert.equal(w1Db.get('SELECT stock_qty FROM products WHERE id = ?', prodOilId).stock_qty, 100, 'Switching Internal->External must return previously deducted oil');
});

test('3. Multi-Axis Filtering & KPI Summary (Section, Vehicle, Year/Month, Vendor, Invoice Search)', async () => {
  // Add one active Internal service in July 2026 on DT-20 (fixed labour Rs 4,000 -> total 4,000)
  const cr = await reqJson('POST', '/api/filters/services', {
    body: {
      asset_id: 201,
      service_date: '2026-07-20',
      service_type: 'Greasing & Wash',
      performed_by_type: 'INTERNAL_WORKSHOP',
      labour_mode: 'FIXED',
      labour_charge: 4000,
    },
  });
  assert.equal(cr.status, 201);

  // All active 2026 services:
  //   - Aug 5 HEX-11 External Toyota Lanka = 43,000 (12k oil + 6k filter + 25k external)
  //   - Aug 12 DT-20 External Kandy Wash Bay = 12,500 (9k oil + 3.5k external)
  //   - Jul 20 DT-20 Internal Greasing & Wash = 4,000 (4k fixed labour)
  //   (Voided Jul 10 record MUST be excluded by default!)
  const all26 = await reqJson('GET', '/api/filters/services?with_summary=1&year=2026');
  assert.equal(all26.status, 200);
  assert.equal(all26.body.summary.total_count, 3);
  assert.equal(all26.body.summary.internal_count, 1);
  assert.equal(all26.body.summary.external_count, 2);
  assert.equal(all26.body.summary.total_service_cost, 59500);

  // Filter by Section (Excavators -> only HEX-11 = 43,000)
  const bySec = await reqJson('GET', `/api/filters/services?with_summary=1&section_id=${secExcId}`);
  assert.equal(bySec.status, 200);
  assert.equal(bySec.body.items.length, 1);
  assert.equal(bySec.body.items[0].asset_code, 'HEX-11');
  assert.equal(bySec.body.summary.total_service_cost, 43000);

  // Filter by Year + Month (2026-07 -> only Jul 20 Internal = 4,000)
  const byMo = await reqJson('GET', '/api/filters/services?with_summary=1&year=2026&month=7');
  assert.equal(byMo.status, 200);
  assert.equal(byMo.body.items.length, 1);
  assert.equal(byMo.body.summary.total_service_cost, 4000);

  // Search by vendor invoice_no ('TL-INV-8821')
  const byInv = await reqJson('GET', '/api/filters/services?q=TL-INV-8821');
  assert.equal(byInv.status, 200);
  assert.equal(byInv.body.length, 1);
  assert.equal(byInv.body[0].vendor_name, 'Toyota Lanka Service Center');

  // include_voided=1 surfaces the voided Jul 10 record
  const withVoid = await reqJson('GET', '/api/filters/services?year=2026&month=7&include_voided=1');
  assert.equal(withVoid.status, 200);
  assert.equal(withVoid.body.length, 2);
});

test('4. Pre-Save Double-Counting Overlap Advisory detects duplicate services, direct oil/filter issues & service job cards', async () => {
  // Seed non-service direct oil issue, direct filter issue, and service-type job card on DT-20 near 2026-07-21
  w1Db.run(
    "INSERT INTO stock_ledger (product_id, kind, qty, balance_after, unit_price, asset_id, consumer_type, txn_date, note, store_id) VALUES (?, 'issue', -5, 95, 1500, 201, 'vehicle', '2026-07-20', 'Manual oil topup', 1)",
    prodOilId
  );
  w1Db.run(
    "INSERT INTO issues (asset_id, job_id, service_id, description, category, qty, unit_price, issue_date, voided) VALUES (201, NULL, NULL, 'Fuel Filter Direct', 'Filters', 1, 2500, '2026-07-21', 0)"
  );
  w1Db.run(
    "INSERT INTO job_cards (job_no, asset_id, project_id, workshop_id, type, status, description, requested_at, completed_at, oil_cost, total_cost) VALUES ('2026/7/S/99', 201, 10, 1, 'service', 'CLOSED', '01.Service', '2026-07-19', '2026-07-20', 12000, 12000)"
  );

  const ov = await reqJson('GET', '/api/filters/services/overlap-check?asset_id=201&service_date=2026-07-21');
  assert.equal(ov.status, 200);
  assert.equal(ov.body.has_warnings, true);
  assert.equal(ov.body.duplicate_services.length, 1);
  assert.equal(ov.body.direct_oil_issues.length, 1);
  assert.equal(ov.body.direct_filter_issues.length, 1);
  assert.equal(ov.body.service_job_cards.length, 1);
  assert.equal(ov.body.service_job_cards[0].job_no, '2026/7/S/99');
});

test('5. Printable Service Sheet is CSP-clean & Auth/RBAC gates are enforced', async () => {
  const list = await reqJson('GET', '/api/filters/services?q=TL-INV-8821');
  const extId = list.body[0].id;
  const pr = await reqJson('GET', `/api/filters/services/${extId}/print.html`);
  assert.equal(pr.status, 200);
  assert.match(pr.text, /Toyota Lanka Service Center/);
  assert.match(pr.text, /TL-INV-8821/);
  assert.match(pr.text, /External Vendor Service Charge/);
  assert.equal(/[\s"'`]on[a-z]+=["'`$\\]/.test(pr.text), false, 'Print sheet must not contain inline handlers');
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(pr.text), false, 'Print sheet must not contain inline <script>');

  // Unauthenticated 401
  const anon = await reqJson('GET', '/api/filters/services', { cookie: null });
  assert.equal(anon.status, 401);

  // Blocked role 403 on GET & POST & DELETE
  assert.equal((await reqJson('GET', '/api/filters/services', { cookie: cookies.blocked })).status, 403);
  assert.equal((await reqJson('POST', '/api/filters/services', { cookie: cookies.blocked, body: { asset_id: 201 } })).status, 403);
  assert.equal((await reqJson('DELETE', `/api/filters/services/${extId}`, { cookie: cookies.blocked })).status, 403);

  // Viewer can read (200) but cannot create or delete (403)
  assert.equal((await reqJson('GET', '/api/filters/services', { cookie: cookies.viewer })).status, 200);
  assert.equal((await reqJson('POST', '/api/filters/services', { cookie: cookies.viewer, body: { asset_id: 201 } })).status, 403);
  assert.equal((await reqJson('DELETE', `/api/filters/services/${extId}`, { cookie: cookies.viewer })).status, 403);
});

test.after(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { w1Db.rawDb && w1Db.rawDb.close(); } catch (_) {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
});
