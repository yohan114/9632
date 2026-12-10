'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const fs = require('fs');
const os = require('os');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-asset-vis-'));
process.env.DB_PATH = path.join(TMP, 'asset_vis.db');
process.env.UPLOAD_DIR = path.join(TMP, 'uploads');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.BACKUP_INTERVAL_MINUTES = '0';
process.env.HYDRAULIC_ENABLED = '0';
delete process.env.MULTIDB;

const app = require('../src/server');
const { rawDb, get, all, run } = require('../src/db');
const auth = require('../src/lib/auth');
const aliases = require('../src/lib/aliases');
const storeLocations = require('../src/lib/store_locations');
const vehicleDocs = require('../src/lib/vehicle_documents');

let server;
let baseUrl;

async function login(username, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
  return { status: res.status, cookie, body: await res.json() };
}

async function apiReq(urlPath, { method = 'GET', cookie = '', headers = {}, body } = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, body: json, text };
}

test('Asset Visibility, Normalized Search, Alias Sync & Cross-Module Flow', async (t) => {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  t.after(async () => {
    if (server) await new Promise((res) => server.close(res));
    try { rawDb.close(); } catch {}
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
  });

  const pwHash = auth.hashPassword('AssetVisPass123!');

  // Workshops
  run(`INSERT OR IGNORE INTO workshops (id, name, code, is_default, active) VALUES (1, 'Central Workshop', 'CW', 1, 1)`);
  run(`INSERT OR IGNORE INTO workshops (id, name, code, is_default, active) VALUES (2, 'Galagedara Workshop', 'GWS', 0, 1)`);

  // Projects
  run(`INSERT OR IGNORE INTO projects (id, code, name, active) VALUES (10, 'CEP-03', 'CEP-03 Highway', 1)`);
  run(`INSERT OR IGNORE INTO projects (id, code, name, active) VALUES (14, 'BDG', 'Badalgama Plant', 1)`);

  // Store Locations matching production layout:
  // 1: Central Main Stores (MAIN_STORE, all-sites)
  // 2: Central Main Workshop Stores (MAIN_WORKSHOP_STORE, workshop_id=1, project_id=null)
  // 3: Galagedara Site Store (SITE_STORE, workshop_id=2, project_id=null)
  // 4: CEP-03 Project Site Store (SITE_STORE, workshop_id=null, project_id=10)
  run(`INSERT OR IGNORE INTO store_locations (id, code, name, store_type, workshop_id, project_id, active) VALUES (1, 'MAIN-STORES', 'Central Main Stores', 'MAIN_STORE', NULL, NULL, 1)`);
  run(`INSERT OR IGNORE INTO store_locations (id, code, name, store_type, workshop_id, project_id, active) VALUES (2, 'MAIN-WORKSHOP', 'Central Main Workshop Stores', 'MAIN_WORKSHOP_STORE', 1, NULL, 1)`);
  run(`INSERT OR IGNORE INTO store_locations (id, code, name, store_type, workshop_id, project_id, active) VALUES (3, 'SITE-GWS', 'Galagedara Site Store', 'SITE_STORE', 2, NULL, 1)`);
  run(`INSERT OR IGNORE INTO store_locations (id, code, name, store_type, workshop_id, project_id, active) VALUES (4, 'SITE-CEP03', 'CEP-03 Project Site Store', 'SITE_STORE', NULL, 10, 1)`);
  run(`UPDATE store_locations SET store_type = 'MAIN_STORE', workshop_id = NULL, project_id = NULL WHERE id = 1`);
  run(`UPDATE store_locations SET store_type = 'MAIN_WORKSHOP_STORE', workshop_id = 1, project_id = NULL WHERE id = 2`);
  run(`UPDATE store_locations SET store_type = 'SITE_STORE', workshop_id = 2, project_id = NULL WHERE id = 3`);
  run(`UPDATE store_locations SET store_type = 'SITE_STORE', workshop_id = NULL, project_id = 10 WHERE id = 4`);

  // Roles
  for (const [r, label] of [
    ['admin', 'Administrator'],
    ['workshop', 'Workshop Officer'],
    ['assistant_transport_manager', 'Assistant Transport Manager'],
    ['transport_manager', 'Transport Manager'],
    ['operational_manager', 'Operational Manager'],
    ['storekeeper', 'Storekeeper'],
    ['site_storekeeper', 'Site Storekeeper'],
  ]) {
    run('INSERT OR IGNORE INTO roles (name, label) VALUES (?, ?)', r, label);
  }

  function makeUser(username, roleNames, { workshopId = 1, storeId = null, grantStore = true } = {}) {
    const info = run(
      'INSERT INTO users (username, full_name, active, password_hash, workshop_id) VALUES (?, ?, 1, ?, ?)',
      username, username, pwHash, workshopId
    );
    const uid = info.lastInsertRowid;
    for (const rn of roleNames) {
      run('INSERT OR IGNORE INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE name = ?', uid, rn);
    }
    if (storeId && grantStore) {
      storeLocations.setUserStoreLocationAccess(uid, storeId, {
        can_view: 1, can_request: 1, can_issue: 1, can_receive: 1, can_dispatch: 1, can_count: 1,
      });
    }
    return uid;
  }

  makeUser('av_admin', ['admin'], { workshopId: 1, storeId: 1 });
  makeUser('av_ws1', ['workshop', 'storekeeper', 'assistant_transport_manager'], { workshopId: 1, storeId: 2 });
  makeUser('av_ws2', ['workshop', 'site_storekeeper'], { workshopId: 2, storeId: 3 });
  makeUser('av_cep', ['site_storekeeper'], { workshopId: 1, storeId: 4 });
  makeUser('av_tm', ['transport_manager'], { workshopId: 1, storeId: 2 });
  makeUser('av_om', ['operational_manager'], { workshopId: 1, storeId: 1 });

  // Grant av_cep assets.create & assets.view (section + capability) to test site-created asset inheritance + tenancy
  run("INSERT OR REPLACE INTO user_permissions (user_id, section, level) SELECT id, 'assets', 'add' FROM users WHERE username = 'av_cep'");
  run("INSERT OR IGNORE INTO user_capabilities (user_id, capability, granted) SELECT id, 'assets.create', 1 FROM users WHERE username = 'av_cep'");
  run("INSERT OR IGNORE INTO user_capabilities (user_id, capability, granted) SELECT id, 'assets.view', 1 FROM users WHERE username = 'av_cep'");

  const adminLogin = await login('av_admin', 'AssetVisPass123!');
  const ws1Login = await login('av_ws1', 'AssetVisPass123!');
  const ws2Login = await login('av_ws2', 'AssetVisPass123!');
  const cepLogin = await login('av_cep', 'AssetVisPass123!');
  const tmLogin = await login('av_tm', 'AssetVisPass123!');
  const omLogin = await login('av_om', 'AssetVisPass123!');

  assert.strictEqual(adminLogin.status, 200);
  assert.strictEqual(ws1Login.status, 200);
  assert.strictEqual(ws2Login.status, 200);
  assert.strictEqual(cepLogin.status, 200);

  let brandNewAssetId;

  await t.test('1. POST /api/assets rejects punctuation-only codes and syncs code, registration & ec_code aliases', async () => {
    const bad = await apiReq('/api/assets', {
      method: 'POST',
      cookie: adminLogin.cookie,
      body: { code: ' - ', registration: 'Badalgama Plant', ec_code: 'HEX-99' },
    });
    assert.strictEqual(bad.status, 400, 'Punctuation-only code must be rejected with 400');

    // Pre-queue a pending alias matching the new asset's E&C code
    aliases.resolveAsset('HEX-49', { source: 'job_request' });
    const pendingBefore = get("SELECT resolved FROM asset_aliases WHERE raw_norm = 'HEX49'");
    assert.strictEqual(pendingBefore.resolved, 0);

    const created = await apiReq('/api/assets', {
      method: 'POST',
      cookie: adminLogin.cookie,
      body: {
        code: ' LN-4123 ',
        registration: 'WP AB-9001',
        ec_code: 'HEX-49',
        brand: 'Kobelco',
        type: 'Excavator',
        asset_class: 'plant',
        home_project_id: '',
        current_project_id: '',
      },
    });
    assert.strictEqual(created.status, 201, created.text);
    assert.strictEqual(created.body.code, 'LN-4123');
    assert.strictEqual(created.body.ec_code, 'HEX-49');
    assert.strictEqual(created.body.in_register, 1);
    brandNewAssetId = created.body.id;

    // Pending E&C alias must now be auto-resolved to the new asset
    const pendingAfter = get("SELECT resolved, asset_id FROM asset_aliases WHERE raw_norm = 'HEX49'");
    assert.strictEqual(pendingAfter.resolved, 1);
    assert.strictEqual(pendingAfter.asset_id, brandNewAssetId);
  });

  await t.test('2. Newly added asset (0 jobs, 0 services) is immediately visible across Central Workshop & Galagedara stores', async () => {
    // 2a. Central Main Workshop Stores (workshop_id=1, store_id=2) — regular workshop/store user
    const ws1Search = await apiReq('/api/assets/search?q=LN-4123', {
      cookie: ws1Login.cookie,
      headers: { 'X-Store-Location-Id': '2' },
    });
    assert.strictEqual(ws1Search.status, 200);
    assert.ok(ws1Search.body.some((a) => a.id === brandNewAssetId), 'New asset must appear in Central Main Workshop Stores search');

    const ws1List = await apiReq('/api/assets', {
      cookie: ws1Login.cookie,
      headers: { 'X-Store-Location-Id': '2' },
    });
    assert.strictEqual(ws1List.status, 200);
    assert.ok(ws1List.body.some((a) => a.id === brandNewAssetId), 'New asset must appear in Central Main Workshop Stores asset list');

    // 2b. Admin switched to Central Main Workshop Stores (store_id=2)
    const adminWs2Header = await apiReq('/api/assets/search?q=HEX-49', {
      cookie: adminLogin.cookie,
      headers: { 'X-Store-Location-Id': '2' },
    });
    assert.strictEqual(adminWs2Header.status, 200);
    assert.ok(adminWs2Header.body.some((a) => a.id === brandNewAssetId && a.ec_code === 'HEX-49'), 'Admin in Store 2 must find new asset with ec_code');

    // 2c. Galagedara Site Store (workshop_id=2, store_id=3)
    const ws2Search = await apiReq('/api/assets/search?q=LN4123', {
      cookie: ws2Login.cookie,
      headers: { 'X-Store-Location-Id': '3' },
    });
    assert.strictEqual(ws2Search.status, 200);
    assert.ok(ws2Search.body.some((a) => a.id === brandNewAssetId), 'Galagedara user must find new asset with normalized query LN4123');

    // 2d. Vehicle Documents compliance summary for workshopId=1 includes new registered asset with 0 jobs
    const summary = vehicleDocs.getFleetComplianceSummary({ workshopId: 1 });
    assert.ok(
      summary.vehicles.some((v) => v.asset_id === brandNewAssetId),
      'Vehicle documents summary for workshopId=1 must include newly added vehicle'
    );
  });

  await t.test('3. Normalized search, ec_code/reg/brand matching, inactive exclusion & default limit > 200', async () => {
    // Add a decommissioned duplicate and verify it is hidden by default
    const scrapped = await apiReq('/api/assets', {
      method: 'POST',
      cookie: adminLogin.cookie,
      body: { code: 'LN-4123-OLD', registration: 'WP AB-9001', status: 'decommissioned' },
    });
    assert.strictEqual(scrapped.status, 201);

    // Search without hyphens/spaces on registration
    const byReg = await apiReq('/api/assets/search?q=WPAB9001', { cookie: ws1Login.cookie });
    assert.strictEqual(byReg.status, 200);
    assert.ok(byReg.body.some((a) => a.id === brandNewAssetId), 'Normalized reg WPAB9001 must match WP AB-9001');
    assert.ok(!byReg.body.some((a) => a.id === scrapped.body.id), 'Decommissioned asset must be excluded by default');

    // include_inactive=1 brings it back when explicitly requested
    const withInactive = await apiReq('/api/assets/search?q=LN4123OLD&include_inactive=1', { cookie: ws1Login.cookie });
    assert.ok(withInactive.body.some((a) => a.id === scrapped.body.id));

    // Search by normalized E&C code without hyphen
    const byEc = await apiReq('/api/assets/search?q=HEX49', { cookie: ws1Login.cookie });
    assert.strictEqual(byEc.body[0].id, brandNewAssetId);
    assert.strictEqual(byEc.body[0].ec_code, 'HEX-49');

    // Seed 215 extra assets and confirm default GET /api/assets (without ?limit=) does not truncate at 200
    for (let i = 1; i <= 215; i++) {
      const c = `AA-${String(i).padStart(4, '0')}`;
      run("INSERT INTO assets (code, code_norm, in_register, status) VALUES (?, ?, 1, 'active')", c, aliases.normalize(c));
    }
    const zz = await apiReq('/api/assets', {
      method: 'POST',
      cookie: adminLogin.cookie,
      body: { code: 'ZZ-9999', registration: 'ZZ-9999' },
    });
    assert.strictEqual(zz.status, 201);

    const defList = await apiReq('/api/assets', { cookie: adminLogin.cookie });
    assert.strictEqual(defList.status, 200);
    assert.ok(defList.body.length > 215, 'Default limit must exceed 200 so late-alphabet assets are not dropped');
    assert.ok(defList.body.some((a) => a.id === zz.body.id), 'ZZ-9999 must appear in default GET /api/assets');

    // Empty search puts newest registered vehicle first
    const emptySearch = await apiReq('/api/assets/search?q=&limit=5', { cookie: ws1Login.cookie });
    assert.strictEqual(emptySearch.body[0].id, zz.body.id, 'Newest registered asset should appear first on empty focus search');
  });

  await t.test('4. Project Site Store: auto-inherits project on create, preserves strict register tenancy, ranks picker', async () => {
    // Create a foreign asset on Project 14 (Badalgama)
    const bdg = await apiReq('/api/assets', {
      method: 'POST',
      cookie: adminLogin.cookie,
      body: { code: 'LT-46', registration: 'LT-46', ec_code: 'LT-46', home_project_id: 14, current_project_id: 14 },
    });
    assert.strictEqual(bdg.status, 201);

    // CEP-03 site user creates an asset WITHOUT selecting a project -> auto-inherits project 10
    const cepNew = await apiReq('/api/assets', {
      method: 'POST',
      cookie: cepLogin.cookie,
      body: { code: 'CEP-TRK-01', registration: 'WP CEP-1001' },
    });
    assert.strictEqual(cepNew.status, 201, cepNew.text);
    assert.strictEqual(cepNew.body.home_project_id, 10);
    assert.strictEqual(cepNew.body.current_project_id, 10);

    // CEP-03 full register list remains strictly project-scoped (only Project 10)
    const cepRegister = await apiReq('/api/assets', { cookie: cepLogin.cookie });
    assert.strictEqual(cepRegister.status, 200);
    assert.ok(cepRegister.body.some((a) => a.id === cepNew.body.id), 'CEP user sees their newly created asset');
    assert.ok(!cepRegister.body.some((a) => a.id === bdg.body.id), 'CEP full register must not leak Project 14 asset');

    // Foreign detail still 404
    const foreignDetail = await apiReq(`/api/assets/${bdg.body.id}`, { cookie: cepLogin.cookie });
    assert.strictEqual(foreignDetail.status, 404);

    // Picker /api/assets/search for CEP-03 ranks own project first, exposes no costs, and can find LT-46
    const cepPickerEmpty = await apiReq('/api/assets/search?q=&limit=10', { cookie: cepLogin.cookie });
    assert.strictEqual(cepPickerEmpty.status, 200);
    assert.strictEqual(cepPickerEmpty.body[0].id, cepNew.body.id, 'Own-project asset must rank first for site picker');
    assert.strictEqual(cepPickerEmpty.body[0].lifetime_cost, undefined, 'Picker must never expose cost fields');

    const cepPickerCross = await apiReq('/api/assets/search?q=LT-46', { cookie: cepLogin.cookie });
    assert.strictEqual(cepPickerCross.status, 200);
    assert.ok(cepPickerCross.body.some((a) => a.id === bdg.body.id && a.current_project_name === 'Badalgama Plant'));
  });

  await t.test('5. Fallback alias resolver (ec_code, registration, record:false), PATCH sync & reconcilePendingAliases', async () => {
    // PATCH adds a new ec_code; pending alias matching it must auto-resolve
    aliases.resolveAsset('EC-7788', { source: 'stores' });
    const patched = await apiReq(`/api/assets/${brandNewAssetId}`, {
      method: 'PATCH',
      cookie: adminLogin.cookie,
      body: { ec_code: 'EC-7788' },
    });
    assert.strictEqual(patched.status, 200);
    assert.strictEqual(get("SELECT resolved FROM asset_aliases WHERE raw_norm = 'EC7788'").resolved, 1);

    // Direct resolveAsset works by registration and ec_code even without alias row
    run("DELETE FROM asset_aliases WHERE raw_norm IN ('WPAB9001', 'EC7788')");
    const rReg = aliases.resolveAsset('WP AB-9001', { source: 'test', record: false });
    assert.strictEqual(rReg.resolved, true);
    assert.strictEqual(rReg.assetId, brandNewAssetId);
    const rEc = aliases.resolveAsset('EC7788', { source: 'test', record: false });
    assert.strictEqual(rEc.resolved, true);
    assert.strictEqual(rEc.assetId, brandNewAssetId);

    // record:false on unknown text must NOT queue a pending alias
    const rMiss = aliases.resolveAsset('TOTALLY-UNKNOWN-999', { source: 'test', record: false });
    assert.strictEqual(rMiss.resolved, false);
    assert.strictEqual(get("SELECT id FROM asset_aliases WHERE raw_norm = 'TOTALLYUNKNOWN999'"), undefined);

    // reconcilePendingAliases links stuck unresolved aliases against existing assets (e.g. live LT-46 case)
    run("DELETE FROM asset_aliases WHERE raw_norm = 'LT46'");
    run("INSERT INTO asset_aliases (raw_text, raw_norm, asset_id, resolved, hit_count, source) VALUES ('LT-46', 'LT46', NULL, 0, 1, 'fuel_identity')");
    const rec = aliases.reconcilePendingAliases();
    assert.ok(rec.linked >= 1);
    const fixedAlias = get("SELECT resolved, asset_id FROM asset_aliases WHERE raw_norm = 'LT46'");
    assert.strictEqual(fixedAlias.resolved, 1);
    assert.ok(fixedAlias.asset_id > 0);
  });

  await t.test('6. End-to-end under Central Main Workshop Stores: New Asset -> Job Request -> Job Card -> MRN -> Issue', async () => {
    const ws1Hdr = { 'X-Store-Location-Id': '2' };

    // 6a. Raise Job Request using typed E&C code fallback (no asset_id passed)
    const jrRes = await apiReq('/api/job-requests', {
      method: 'POST',
      cookie: ws1Login.cookie,
      headers: ws1Hdr,
      body: {
        asset: 'EC-7788',
        type: 'repair',
        description: 'Hydraulic pump leak on newly added excavator',
        driver_name: 'Nimal',
        contact_no: '0771234567',
        meter_reading: '120 hrs',
      },
    });
    assert.strictEqual(jrRes.status, 201, jrRes.text);
    assert.strictEqual(jrRes.body.request.asset_id, brandNewAssetId, 'Job request must resolve new asset by ec_code');
    assert.strictEqual(jrRes.body.unresolved, null);

    // 6b. Certify & Approve Job Request -> Open Job Card
    const cert = await apiReq(`/api/job-requests/${jrRes.body.request.id}/certify`, {
      method: 'POST',
      cookie: tmLogin.cookie,
      headers: ws1Hdr,
      body: {},
    });
    assert.strictEqual(cert.status, 200, cert.text);

    const appr = await apiReq(`/api/job-requests/${jrRes.body.request.id}/approve`, {
      method: 'POST',
      cookie: omLogin.cookie,
      body: {},
    });
    assert.strictEqual(appr.status, 200, appr.text);

    const jobRes = await apiReq('/api/jobs', {
      method: 'POST',
      cookie: ws1Login.cookie,
      headers: ws1Hdr,
      body: { job_request_id: jrRes.body.request.id },
    });
    assert.strictEqual(jobRes.status, 201, jobRes.text);
    assert.strictEqual(jobRes.body.job.asset_id, brandNewAssetId);

    // 6c. Create Stores Part Request (MRN) for the newly added vehicle
    const mrnRes = await apiReq('/api/stores/mrn', {
      method: 'POST',
      cookie: ws1Login.cookie,
      headers: ws1Hdr,
      body: {
        request_type: 'vehicle',
        asset_id: brandNewAssetId,
        job_id: jobRes.body.job.id,
        purpose: 'Seal kit for new excavator',
        lines: [{ description: 'Hydraulic Seal Kit', qty: 1, unit: 'set' }],
      },
    });
    assert.strictEqual(mrnRes.status, 201, mrnRes.text);
    assert.strictEqual(mrnRes.body.mrn.asset_id, brandNewAssetId);
  });
});
