'use strict';

/**
 * Regression Suite for Permission Audit & MTN Tenancy Remediation (Migration 092)
 *
 * Covers:
 *  1. POST /api/users defaults can_dispatch=1 for storekeeper roles (unless explicitly false)
 *  2. POST /api/access/people/:id/copy-from copies store_location_access grants
 *  3. Central multi-store storekeeper MTN creation (physical store, text match, non-store free text)
 *     and multi-store dispatch/receive/accept without rigid activeStoreId mismatch
 *  4. Strict tenancy preserved for site storekeepers & can_dispatch=0 users
 *  5. SoD & signature validation on /mtn/:id/sign (blocks approved_by/approved_sig without stores.mtn.approve)
 *  6. storesGate allows stores=view managers/workshop on capability-gated approval & MRN routes
 *  7. filtersGate routes /api/filters/services* through services (not filters) + services.delete cap
 *  8. main_storekeeper full inventory writes while keeping tb_issue='none'
 *  9. transport_assistant_manager vehicle_docs.view & stores.locations.view (no 403)
 * 10. Migration 092 idempotent backfill on legacy DB rows (bandula_b, tools, main_storekeeper, caps)
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-perm092-'));
process.env.NODE_ENV = 'test';
process.env.MULTIDB = '0';
process.env.DB_PATH = path.join(tmpDir, 'wo.db');
process.env.HYDRAULIC_ENABLED = '0';
process.env.BACKUP_DIR = path.join(tmpDir, 'backups');
process.env.UPLOAD_DIR = path.join(tmpDir, 'uploads');
process.env.CEYPETCO_SYNC_ENABLED = '0';
process.env.BACKUP_INTERVAL_MINUTES = '0';

const dbMod = require('../src/db');
const auth = require('../src/lib/auth');
const permissions = require('../src/lib/permissions');
const capabilities = require('../src/lib/capabilities');
const storeLocations = require('../src/lib/store_locations');
const migration092 = require('../src/migrate/092_permission_remediations');

dbMod.migrate();
const BUILT_IN = ['admin', ...Object.keys(permissions.DEFAULT_MATRIX)];
for (const r of BUILT_IN) {
  dbMod.run('INSERT OR IGNORE INTO roles (name, label) VALUES (?, ?)', r, r);
}
permissions.seedDefaults();
capabilities.seedCapabilities();
storeLocations.seedStoreLocations(dbMod.rawDb);

// Seed extra site stores (3, 4, 5) so multi-store & site-store tenancy can be exercised cleanly
dbMod.run(`INSERT OR IGNORE INTO store_locations (id, code, name, store_type, active) VALUES (3, 'SITE-STORE-GWS', 'Galagedara Site Store', 'SITE_STORE', 1)`);
dbMod.run(`INSERT OR IGNORE INTO store_locations (id, code, name, store_type, active) VALUES (4, 'SITE-STORE-CEP03', 'CEP-03 Project Site Store', 'SITE_STORE', 1)`);
dbMod.run(`INSERT OR IGNORE INTO store_locations (id, code, name, store_type, active) VALUES (5, 'SITE-STORE-RUW', 'Ruwanwella Site Store', 'SITE_STORE', 1)`);

const ASSET_ID = dbMod.run(
  "INSERT INTO assets (code, code_norm, registration, status, in_register) VALUES ('WP-9201', 'WP9201', 'WP-9201', 'active', 1)"
).lastInsertRowid;

const PW = 'perm-remediation-092-pw';
function mkUser(username, roleNames, opts = {}) {
  const uid = Number(dbMod.run(
    'INSERT INTO users (username, full_name, password_hash, active, must_change_password, workshop_id) VALUES (?, ?, ?, 1, 0, ?)',
    username, opts.fullName || username, auth.hashPassword(PW), opts.workshopId || 1
  ).lastInsertRowid);
  for (const rName of roleNames) {
    const role = dbMod.get('SELECT id FROM roles WHERE name = ?', rName);
    assert.ok(role, `Role ${rName} must exist`);
    dbMod.run('INSERT OR IGNORE INTO user_roles (user_id, role_id) VALUES (?, ?)', uid, role.id);
  }
  if (opts.stores) {
    for (const s of opts.stores) {
      dbMod.run(
        `INSERT OR REPLACE INTO store_location_access
           (user_id, store_location_id, can_view, can_receive, can_issue, can_dispatch, can_count, can_request)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        uid, s.id,
        s.can_view ?? 1, s.can_receive ?? 1, s.can_issue ?? 1,
        s.can_dispatch ?? 1, s.can_count ?? 1, s.can_request ?? 1
      );
    }
  }
  return uid;
}

const U = {
  admin: mkUser('admin_u', ['admin']),
  priyankara: mkUser('priyankara_u', ['storekeeper'], {
    storeId: 1,
    stores: [{ id: 1, can_dispatch: 1 }, { id: 2, can_dispatch: 1 }],
  }),
  noDispatchSk: mkUser('nodisp_u', ['site_storekeeper'], {
    storeId: 3,
    stores: [{ id: 3, can_dispatch: 0, can_receive: 1 }],
  }),
  siteSk3: mkUser('sitesk3_u', ['site_storekeeper'], {
    storeId: 3,
    stores: [{ id: 3, can_dispatch: 1, can_receive: 1 }],
  }),
  mainSk: mkUser('mainsk_u', ['main_storekeeper'], {
    storeId: 1,
    stores: [{ id: 1, can_dispatch: 1 }, { id: 2, can_dispatch: 1 }],
  }),
  opsMgr: mkUser('opsmgr_u', ['operational_manager']),
  workshop: mkUser('workshop_u', ['workshop']),
  tam: mkUser('tam_u', ['transport_assistant_manager']),
  viewer: mkUser('viewer_u', ['viewer']),
};

// Give priyankara_u the same personal override as production (services='add')
permissions.setUserPermission(U.priyankara, 'services', 'add', U.admin);

const app = require('../src/server');
let server;
let baseUrl;
const cookies = {};

test.before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => {
  if (server) server.close();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
});

async function cookieFor(username) {
  if (!cookies[username]) {
    const r = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: PW }),
    });
    assert.equal(r.status, 200, `Login failed for ${username}`);
    cookies[username] = (r.headers.get('set-cookie') || '').split(';')[0];
  }
  return cookies[username];
}

async function api(username, method, urlPath, body) {
  const headers = { Cookie: await cookieFor(username) };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(`${baseUrl}/api${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  return { status: r.status, body: json, text };
}

test('1. POST /api/users defaults can_dispatch=1 for storekeeper roles and respects explicit false', async () => {
  const r1 = await api('admin_u', 'POST', '/users', {
    username: 'new_sk_default',
    full_name: 'New SK',
    password: PW,
    roles: ['storekeeper'],
    store_location_id: 2,
  });
  assert.equal(r1.status, 201, r1.text);
  const g1 = dbMod.get('SELECT * FROM store_location_access WHERE user_id = ? AND store_location_id = 2', r1.body.id);
  assert.ok(g1, 'store_location_access row should be created');
  assert.equal(g1.can_dispatch, 1, 'storekeeper should default to can_dispatch=1');

  const r2 = await api('admin_u', 'POST', '/users', {
    username: 'new_sk_nodisp',
    full_name: 'New SK No Dispatch',
    password: PW,
    roles: ['storekeeper'],
    store_location_id: 2,
    store_permissions: { can_dispatch: false },
  });
  assert.equal(r2.status, 201, r2.text);
  const g2 = dbMod.get('SELECT * FROM store_location_access WHERE user_id = ? AND store_location_id = 2', r2.body.id);
  assert.equal(g2.can_dispatch, 0, 'explicit can_dispatch: false must be honored');
});

test('2. POST /api/access/people/:id/copy-from copies store_location_access grants', async () => {
  const targetId = mkUser('copied_sk_u', ['storekeeper'], {
    storeId: 2,
    stores: [{ id: 2, can_dispatch: 0 }],
  });
  const r = await api('admin_u', 'POST', `/access/people/${targetId}/copy-from`, {
    source_user_id: U.priyankara,
    reason: 'Mirror Priyankara permissions and stores',
  });
  assert.equal(r.status, 200, r.text);
  const rows = dbMod.all(
    'SELECT store_location_id, can_dispatch, can_receive FROM store_location_access WHERE user_id = ? ORDER BY store_location_id',
    targetId
  );
  assert.deepEqual(rows, [
    { store_location_id: 1, can_dispatch: 1, can_receive: 1 },
    { store_location_id: 2, can_dispatch: 1, can_receive: 1 },
  ]);
});

test('3. Multi-store central storekeeper MTN create (physical, text, free-text) & dispatch/receive/accept', async () => {
  // 3a. Physical store transfer from Store 2 -> Store 3 (even though primary store is Store 1)
  const m1 = await api('priyankara_u', 'POST', '/stores/mtn', {
    mtn_no: 'MTN-092-01',
    txn_date: '2026-12-07',
    from_store_location_id: 2,
    to_store_location_id: 3,
    from_location: '[MAIN-WORKSHOP] Central Main Workshop Stores',
    to_location: '[SITE-STORE-GWS] Galagedara Site Store',
    lines: [{ description: 'Hydraulic Seal Kit', qty: 2, unit: 'nos', category: 'General Items' }],
  });
  assert.equal(m1.status, 201, m1.text);

  // 3b. Free-text / non-store transfer (both dropdowns blank)
  const m2 = await api('priyankara_u', 'POST', '/stores/mtn', {
    mtn_no: 'MTN-092-02',
    txn_date: '2026-12-07',
    from_location: 'Badalgama Yard',
    to_location: 'Auto Bacs Katana',
    lines: [{ description: 'Injector Pump Sample', qty: 1, unit: 'nos', category: 'General Items' }],
  });
  assert.equal(m2.status, 201, m2.text);

  // 3c. Text-matched physical store (dropdown left blank, store name typed)
  const m3 = await api('priyankara_u', 'POST', '/stores/mtn', {
    mtn_no: 'MTN-092-03',
    txn_date: '2026-12-07',
    from_location: '[MAIN-WORKSHOP] Central Main Workshop Stores',
    to_location: 'Field Repair Van',
    lines: [{ description: 'Fan Belt', qty: 3, unit: 'nos', category: 'General Items' }],
  });
  assert.equal(m3.status, 201, m3.text);

  // 3d. Dispatch Store 2 MTN when user active/primary store is Store 1 -> MUST succeed (200)
  const d1 = await api('priyankara_u', 'POST', `/stores/mtn/${m1.body.id}/dispatch`, {
    driver_name: 'Driver Kamal',
  });
  assert.equal(d1.status, 200, d1.text);

  // 3e. Receive & Accept inbound MTN addressed to Store 2 (from Store 3) when active store is Store 1 -> MUST succeed (200)
  const mIn = await api('siteSk3_u'.replace('S', 's'), 'POST', '/stores/mtn', {
    mtn_no: 'MTN-092-04',
    txn_date: '2026-12-07',
    from_store_location_id: 3,
    to_store_location_id: 2,
    lines: [{ description: 'Return Alternator', qty: 1, unit: 'nos', category: 'General Items' }],
  });
  assert.equal(mIn.status, 201, mIn.text);
  const rx = await api('priyankara_u', 'POST', `/stores/mtn/${mIn.body.id}/receive`, { received_by: 'Priyankara' });
  assert.equal(rx.status, 200, rx.text);
  const acc = await api('priyankara_u', 'POST', `/stores/mtn/${mIn.body.id}/accept`, { accepted_by: 'Priyankara' });
  assert.equal(acc.status, 200, acc.text);
});

test('4. Tenancy boundaries strictly enforced for site storekeeper & can_dispatch=0', async () => {
  // Site storekeeper (Store 3) cannot transfer Store 4 -> Store 5
  const bad1 = await api('sitesk3_u', 'POST', '/stores/mtn', {
    mtn_no: 'MTN-092-BAD1',
    txn_date: '2026-12-07',
    from_store_location_id: 4,
    to_store_location_id: 5,
    lines: [{ description: 'Grease', qty: 1, unit: 'kg', category: 'General Items' }],
  });
  assert.equal(bad1.status, 403);
  assert.match(bad1.body.error, /Tenancy boundary violation/);

  // Site storekeeper (Store 3) cannot spoof Central Main Stores by text
  const bad2 = await api('sitesk3_u', 'POST', '/stores/mtn', {
    mtn_no: 'MTN-092-BAD2',
    txn_date: '2026-12-07',
    from_location: 'Central Main Stores',
    to_location: 'External Vendor',
    lines: [{ description: 'Grease', qty: 1, unit: 'kg', category: 'General Items' }],
  });
  assert.equal(bad2.status, 403);

  // User with can_dispatch=0 at Store 3 cannot create outbound MTN from Store 3 -> Store 4
  const bad3 = await api('nodisp_u', 'POST', '/stores/mtn', {
    mtn_no: 'MTN-092-BAD3',
    txn_date: '2026-12-07',
    from_store_location_id: 3,
    to_store_location_id: 4,
    lines: [{ description: 'Bolt', qty: 5, unit: 'nos', category: 'General Items' }],
  });
  assert.equal(bad3.status, 403);
});

test('5. SoD & signature validation on POST /api/stores/mtn/:id/sign', async () => {
  const created = await api('priyankara_u', 'POST', '/stores/mtn', {
    mtn_no: 'MTN-092-SIGN',
    txn_date: '2026-12-07',
    from_store_location_id: 2,
    to_store_location_id: 3,
    lines: [{ description: 'Air Filter', qty: 1, unit: 'nos', category: 'General Items' }],
  });
  assert.equal(created.status, 201, created.text);

  // Storekeeper CANNOT self-approve via /approve or /sign
  const appDeny = await api('priyankara_u', 'POST', `/stores/mtn/${created.body.id}/approve`, {});
  assert.equal(appDeny.status, 403);
  const signDeny = await api('priyankara_u', 'POST', `/stores/mtn/${created.body.id}/sign`, {
    approved_by: 'Priyankara',
    approved_sig: 'Priyankara',
  });
  assert.equal(signDeny.status, 403);
  assert.match(signDeny.body.error, /Segregation of duties/i);

  // Malicious signature rejected with 400
  const xssSig = await api('priyankara_u', 'POST', `/stores/mtn/${created.body.id}/sign`, {
    prepared_sig: '<script>alert(1)</script>',
  });
  assert.equal(xssSig.status, 400);

  // Valid prepared signature allowed
  const okSig = await api('priyankara_u', 'POST', `/stores/mtn/${created.body.id}/sign`, {
    prepared_by: 'Priyankara',
    prepared_sig: 'Priyankara',
  });
  assert.equal(okSig.status, 200);
});

test('6. storesGate lets stores=view managers/workshop run capability-gated approvals and MRN creation', async () => {
  const mtn = await api('priyankara_u', 'POST', '/stores/mtn', {
    mtn_no: 'MTN-092-GATE',
    txn_date: '2026-12-07',
    from_store_location_id: 2,
    to_store_location_id: 3,
    lines: [{ description: 'Bearing 6205', qty: 2, unit: 'nos', category: 'General Items' }],
  });
  assert.equal(mtn.status, 201, mtn.text);

  // operational_manager has stores='view' but holds stores.mtn.approve -> MUST succeed (200)
  const opsApp = await api('opsmgr_u', 'POST', `/stores/mtn/${mtn.body.id}/approve`, { reason: 'OK' });
  assert.equal(opsApp.status, 200, opsApp.text);

  // viewer has stores='view' and NO approval caps -> MUST stay 403
  const vApp = await api('viewer_u', 'POST', `/stores/mtn/${mtn.body.id}/approve`, { reason: 'No' });
  assert.equal(vApp.status, 403);

  // workshop has stores='view' and holds stores.mrn.create -> MUST succeed (201)
  const mrn = await api('workshop_u', 'POST', '/stores/mrn', {
    mrn_no: 'MRN-092-WS1',
    req_date: '2026-12-07',
    asset_id: ASSET_ID,
    purpose: 'Workshop repair',
    lines: [{ description: 'Clutch Plate', qty: 1, unit: 'nos', category: 'General Items' }],
  });
  assert.equal(mrn.status, 201, mrn.text);

  // viewer cannot create MRN -> 403
  const vMrn = await api('viewer_u', 'POST', '/stores/mrn', {
    mrn_no: 'MRN-092-V1',
    lines: [{ description: 'X', qty: 1 }],
  });
  assert.equal(vMrn.status, 403);
});

test('7. filtersGate isolates /services from filters + enforces services.delete capability', async () => {
  // operational_manager (services='edit', filters='view') CAN create, edit, and void/delete services
  const cOps = await api('opsmgr_u', 'POST', '/filters/services', {
    asset_id: ASSET_ID,
    service_date: '2026-12-01',
    service_type: '500h PM',
    performed_by_type: 'EXTERNAL_VENDOR',
    vendor_name: 'Test Service Center',
  });
  assert.equal(cOps.status, 201, cOps.text);
  const sid = cOps.body.service.id;

  const eOps = await api('opsmgr_u', 'PUT', `/filters/services/${sid}`, {
    asset_id: ASSET_ID,
    service_date: '2026-12-01',
    service_type: '1000h PM',
    performed_by_type: 'EXTERNAL_VENDOR',
    vendor_name: 'Test Service Center',
  });
  assert.equal(eOps.status, 200, eOps.text);

  // storekeeper (services='add', filters='full') CAN create, CANNOT edit, CANNOT delete
  const cSk = await api('priyankara_u', 'POST', '/filters/services', {
    asset_id: ASSET_ID,
    service_date: '2026-12-02',
    service_type: '250h PM',
    performed_by_type: 'EXTERNAL_VENDOR',
    vendor_name: 'Vendor B',
  });
  assert.equal(cSk.status, 201, cSk.text);
  const eSk = await api('priyankara_u', 'PUT', `/filters/services/${cSk.body.service.id}`, {
    asset_id: ASSET_ID,
    service_date: '2026-12-02',
    service_type: 'Edited',
    performed_by_type: 'EXTERNAL_VENDOR',
    vendor_name: 'Vendor B',
  });
  assert.equal(eSk.status, 403, 'storekeeper with services=add must be blocked from editing');
  const dSk = await api('priyankara_u', 'DELETE', `/filters/services/${cSk.body.service.id}`);
  assert.equal(dSk.status, 403, 'storekeeper must be blocked from voiding services');

  // workshop (services='edit', NO services.delete) CAN edit but CANNOT delete
  const eWs = await api('workshop_u', 'PUT', `/filters/services/${cSk.body.service.id}`, {
    asset_id: ASSET_ID,
    service_date: '2026-12-02',
    service_type: 'Workshop Edit',
    performed_by_type: 'EXTERNAL_VENDOR',
    vendor_name: 'Vendor B',
  });
  assert.equal(eWs.status, 200, eWs.text);
  const dWs = await api('workshop_u', 'DELETE', `/filters/services/${cSk.body.service.id}`);
  assert.equal(dWs.status, 403, 'workshop lacks services.delete and must be blocked');

  // operational_manager (has services.delete) CAN delete
  const dOps = await api('opsmgr_u', 'DELETE', `/filters/services/${sid}`, { reason: 'Test void' });
  assert.equal(dOps.status, 200, dOps.text);
});

test('8. main_storekeeper has full store writes + transport_assistant_manager has vehicle_docs & store-locations', async () => {
  const mMain = await api('mainsk_u', 'POST', '/stores/mtn', {
    mtn_no: 'MTN-092-MAIN',
    txn_date: '2026-12-07',
    from_store_location_id: 1,
    to_store_location_id: 3,
    lines: [{ description: 'Engine Oil Filter', qty: 4, unit: 'nos', category: 'General Items' }],
  });
  assert.equal(mMain.status, 201, mMain.text);
  assert.equal(permissions.levelForRoles(['main_storekeeper'], 'tb_issue'), 'none');

  const vSum = await api('tam_u', 'GET', '/vehicle-documents/compliance-summary');
  assert.equal(vSum.status, 200, vSum.text);
  const locs = await api('tam_u', 'GET', '/store-locations?active_only=true');
  assert.equal(locs.status, 200, locs.text);
});

test('9. Migration 092 idempotently fixes legacy DB state (bandula_b, tools, main_storekeeper, role_capabilities)', () => {
  const bId = mkUser('bandula_b', ['storekeeper'], {
    storeId: 2,
    stores: [{ id: 2, can_dispatch: 0, can_receive: 1 }],
  });
  permissions.setUserPermission(bId, 'services', 'add', U.admin);

  // Degrade DB to pre-fix state
  dbMod.run("UPDATE role_permissions SET level = 'none' WHERE module = 'tools' AND role IN ('storekeeper', 'main_storekeeper', 'workshop', 'operational_manager', 'manager', 'engineer', 'viewer')");
  dbMod.run("UPDATE role_permissions SET level = 'view' WHERE role = 'main_storekeeper' AND module IN ('stores', 'oil', 'batteries', 'filters')");
  dbMod.run("UPDATE role_capabilities SET granted = 0 WHERE role = 'transport_assistant_manager' AND capability IN ('vehicle_docs.view', 'stores.locations.view')");

  const r1 = migration092.runMigration(dbMod.rawDb);
  assert.ok(r1.dispatchFixed >= 1);
  assert.ok(r1.bandulaCentralAdded >= 1);
  assert.ok(r1.toolsRestored >= 7);
  assert.ok(r1.mainStoreUpgraded >= 4);
  assert.ok(r1.roleCapsBackfilled >= 2);

  // Verify bandula_b now holds Store 1 & Store 2 with can_dispatch=1
  const bStores = dbMod.all('SELECT store_location_id, can_dispatch FROM store_location_access WHERE user_id = ? ORDER BY store_location_id', bId);
  assert.deepEqual(bStores, [
    { store_location_id: 1, can_dispatch: 1 },
    { store_location_id: 2, can_dispatch: 1 },
  ]);
  assert.equal(permissions.levelForRoles(['storekeeper'], 'tools'), 'full');
  assert.equal(permissions.levelForRoles(['main_storekeeper'], 'stores'), 'full');
  assert.ok(capabilities.capsForRoles(['transport_assistant_manager']).includes('vehicle_docs.view'));
  assert.ok(capabilities.capsForRoles(['transport_assistant_manager']).includes('stores.locations.view'));

  // Second run is a clean no-op on already-remediated rows
  const r2 = migration092.runMigration(dbMod.rawDb);
  assert.equal(r2.dispatchFixed, 0);
  assert.equal(r2.toolsRestored, 0);
  assert.equal(r2.mainStoreUpgraded, 0);
  assert.equal(r2.roleCapsBackfilled, 0);
});

