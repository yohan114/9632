'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-fuel-corr-meter-'));
process.env.DB_PATH = path.join(TMP, 'test.db');
process.env.UPLOAD_DIR = path.join(TMP, 'uploads');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.BACKUP_INTERVAL_MINUTES = '0';
delete process.env.MULTIDB;

const { migrate, run, get, all } = require('../src/db');
const auth = require('../src/lib/auth');
const capabilities = require('../src/lib/capabilities');
const permissions = require('../src/lib/permissions');
const app = require('../src/server');

let server;
let baseUrl;
let adminCookie;

async function reqJson(urlPath, { method = 'GET', body = null, cookie = adminCookie } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (body !== null) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, headers: res.headers, body: json };
}

test('Setup fixture mirroring DAI-9758 Single Cab meter correction scenario', async () => {
  migrate();
  permissions.seedDefaults();
  capabilities.seedCapabilities();

  run("INSERT OR IGNORE INTO workshops (id, code, name, place, is_default, active) VALUES (1, 'CW', 'Central Workshop', 'Badalgama', 1, 1)");
  run("INSERT OR REPLACE INTO projects (id, code, name, name_norm, active) VALUES (14, 'BDG', 'Badalgama Plant', 'badalgama plant', 1)");
  run(`
    INSERT INTO fuel_tanks (id, code, name, tank_type, fuel_type, capacity_litres, current_litres, project_id, active)
    VALUES ('tk-1', 'TK-BDG-01', 'Badalgama Main Tank', 'FIXED', 'AUTO_DIESEL', 20000, 10000, 14, 1)
  `);
  run(`
    INSERT INTO assets (id, code, code_norm, registration, brand, type, category, asset_class, meter_type, running_km, current_hours, home_project_id, current_project_id, status, in_register, created_at, updated_at)
    VALUES (1369, 'DAI-9758', 'DAI9758', 'DAI-9758', 'Isuzu', 'Single Cab', 'Single Cab', 'vehicle', 'KM', 8862, 8862, 14, 14, 'active', 1, datetime('now'), datetime('now'))
  `);
  run(`
    INSERT INTO fleet_rental_rates (id, asset_id, category_name, rate_basis, rate_cents, fuel_cons_econ, fuel_cons_typ, fuel_cons_heavy, fuel_cons_basis, created_at, updated_at)
    VALUES ('rate-1369', 1369, 'Single Cab', 'KM', 4500, 0.07092198581560284, 0.09090909090909091, 0.11363636363636363, 'km', datetime('now'), datetime('now'))
  `);
  run(`
    INSERT INTO fuel_prices (fuel_type, price_per_litre_cents, effective_date, notes, created_by)
    VALUES ('AUTO_DIESEL', 39700, '2026-01-01', 'Active Auto Diesel', 1)
  `);

  const pwHash = auth.hashPassword('Admin#2026!');
  run("INSERT OR IGNORE INTO roles (name, label, is_system, active) VALUES ('admin', 'Administrator', 1, 1)");
  const adminRole = get("SELECT id FROM roles WHERE name = 'admin'");
  run("INSERT INTO users (id, username, password_hash, full_name, active, must_change_password) VALUES (1, 'admin_test', ?, 'Admin Test', 1, 0)", pwHash);
  run('INSERT INTO user_roles (user_id, role_id) VALUES (1, ?)', adminRole.id);

  await new Promise((resolve) => {
    server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  const loginRes = await reqJson('/api/auth/login', {
    method: 'POST',
    cookie: null,
    body: { username: 'admin_test', password: 'Admin#2026!' },
  });
  assert.equal(loginRes.status, 200);
  adminCookie = loginRes.headers.get('set-cookie').split(';')[0];
});

test('Downward meter correction syncs meter_readings, fuel_meter_readings, assets, fuel_requests, meter-check and recommend-calc', async () => {
  // 1. Prior valid issue at 8862 km on 2026-11-30
  const req0 = await reqJson('/api/fuel/requests', {
    method: 'POST',
    body: {
      assetId: 1369,
      assetCode: 'DAI-9758',
      projectId: 14,
      requestDate: '2026-11-30',
      runningChartNo: '17378',
      prevMeterReading: 8199,
      meterReading: 8862,
      sourceMode: 'TANK',
      targetTankId: 'tk-1',
      isFullTank: true,
    },
  });
  assert.equal(req0.status, 201, JSON.stringify(req0.body));
  const iss0 = await reqJson(`/api/fuel/requests/${req0.body.id}/issue`, {
    method: 'POST',
    body: {
      litres: 30.95,
      meterReading: 8862,
      issueDate: '2026-11-30 16:17',
      sourceTankId: 'tk-1',
    },
  });
  assert.equal(iss0.status, 201, JSON.stringify(iss0.body));

  // 2. Mistaken request & issue with meter 9758 on 2026-12-04 13:20
  const req1 = await reqJson('/api/fuel/requests', {
    method: 'POST',
    body: {
      assetId: 1369,
      assetCode: 'DAI-9758',
      projectId: 14,
      requestDate: '2026-12-03',
      runningChartNo: '17379',
      meterReading: 9758,
      sourceMode: 'TANK',
      targetTankId: 'tk-1',
      isFullTank: true,
    },
  });
  assert.equal(req1.status, 201, JSON.stringify(req1.body));
  assert.equal(req1.body.prev_meter_reading, 8862);
  assert.equal(req1.body.meter_reading, 9758);
  assert.equal(req1.body.approx_km, 896);
  assert.equal(req1.body.recommended_litres, 81.5);

  const iss1 = await reqJson(`/api/fuel/requests/${req1.body.id}/issue`, {
    method: 'POST',
    body: {
      litres: 26.82,
      meterReading: 9758,
      issueDate: '2026-12-04 13:20',
      sourceTankId: 'tk-1',
    },
  });
  assert.equal(iss1.status, 201, JSON.stringify(iss1.body));
  const issueId = iss1.body.issue.id;

  // Confirm 9758 is recorded before correction
  const preCheck = await reqJson('/api/fuel/meter-check?assetCode=DAI-9758');
  assert.equal(preCheck.body.previous.reading, 9758);

  // 3. Admin corrects meter 9758 -> 9357.7 (with date-only '2026-12-04' as sent by the UI modal)
  const corrRes = await reqJson('/api/fuel/corrections', {
    method: 'POST',
    body: {
      fuelIssueId: issueId,
      correctionType: 'EDIT',
      newLitres: 26.82,
      newMeter: 9357.7,
      newIssueDate: '2026-12-04',
      newFuelKind: 'AUTO_DIESEL',
      reason: 'meter fault',
      autoApprove: true,
    },
  });
  assert.equal(corrRes.status, 201, JSON.stringify(corrRes.body));
  assert.equal(corrRes.body.status, 'APPROVED');

  // Verify fuel_issues updated & time preserved
  const fiAfter = get('SELECT * FROM fuel_issues WHERE id = ?', issueId);
  assert.equal(fiAfter.meter_reading, 9357.7);
  assert.equal(fiAfter.issue_date, '2026-12-04 13:20');
  assert.equal(fiAfter.approx_km_snapshot, 495.7);
  assert.equal(fiAfter.recommended_litres_snapshot, 45.1);
  assert.equal(fiAfter.variance_litres, -18.3);

  // Verify linked fuel_requests updated
  const frAfter = get('SELECT * FROM fuel_requests WHERE id = ?', req1.body.id);
  assert.equal(frAfter.meter_reading, 9357.7);
  assert.equal(frAfter.approx_km, 495.7);
  assert.equal(frAfter.recommended_litres, 45.1);
  assert.equal(frAfter.requested_litres, 45.1);

  // Verify meter_readings updated in place (no stale 9758)
  const mrRows = all('SELECT reading, reading_date FROM meter_readings WHERE asset_id = 1369 ORDER BY reading_date DESC, id DESC');
  assert.equal(mrRows[0].reading, 9357.7);
  assert.equal(mrRows.some((r) => Math.abs(Number(r.reading) - 9758) < 0.01), false, 'Stale 9758 must not remain in meter_readings');

  // Verify fuel_meter_readings updated in place (no duplicate 9758)
  const fmrRows = all('SELECT meter_reading, reading_date FROM fuel_meter_readings WHERE asset_id = 1369 ORDER BY reading_date DESC, meter_reading DESC');
  assert.equal(fmrRows[0].meter_reading, 9357.7);
  assert.equal(fmrRows.some((r) => Math.abs(Number(r.meter_reading) - 9758) < 0.01), false, 'Stale 9758 must not remain in fuel_meter_readings');

  // Verify assets snapshot lowered from 9758 -> 9357.7
  const assetAfter = get('SELECT running_km, current_hours FROM assets WHERE id = 1369');
  assert.equal(assetAfter.running_km, 9357.7);
  assert.equal(assetAfter.current_hours, 9357.7);

  // Verify Transport Fuel & Running Chart recommend-calc returns 9357.7 (and accepts 9500!)
  const recCalc = await reqJson('/api/fuel/recommend-calc?assetCode=DAI-9758&meterReading=9500');
  assert.equal(recCalc.status, 200);
  assert.equal(recCalc.body.ok, true, `recommend-calc should accept 9500 after downward correction: ${JSON.stringify(recCalc.body)}`);
  assert.equal(recCalc.body.prevMeter, 9357.7);
  assert.equal(recCalc.body.meterDelta, 142.3);

  // Verify New Fuel Issue meter-check returns 9357.7 (and accepts 9500!)
  const mCheck = await reqJson('/api/fuel/meter-check?assetCode=DAI-9758&meter=9500');
  assert.equal(mCheck.status, 200);
  assert.equal(mCheck.body.ok, true);
  assert.equal(mCheck.body.previous.reading, 9357.7);
  assert.equal(mCheck.body.delta, 142.3);

  // Verify Vehicle 360 profile has no 9758 readings
  const v360 = await reqJson('/api/fuel/vehicle-profile/DAI-9758');
  assert.equal(v360.status, 200);
  assert.equal(v360.body.stats.lastMeter, 9357.7);
  assert.equal((v360.body.meterReadings || []).some((m) => Math.abs(Number(m.reading) - 9758) < 0.01), false);
});

test('Voiding a fuel issue (direct void and VOID correction) cleans meter ledgers and reverts asset snapshot', async () => {
  // Record an issue at 9500, then void it directly
  const req2 = await reqJson('/api/fuel/requests', {
    method: 'POST',
    body: {
      assetId: 1369,
      assetCode: 'DAI-9758',
      projectId: 14,
      requestDate: '2026-12-08',
      runningChartNo: '17386',
      meterReading: 9500,
      sourceMode: 'TANK',
      targetTankId: 'tk-1',
      isFullTank: true,
    },
  });
  assert.equal(req2.status, 201, JSON.stringify(req2.body));
  const iss2 = await reqJson(`/api/fuel/requests/${req2.body.id}/issue`, {
    method: 'POST',
    body: {
      litres: 15,
      meterReading: 9500,
      issueDate: '2026-12-08 10:00',
      sourceTankId: 'tk-1',
    },
  });
  assert.equal(iss2.status, 201);

  const checkBeforeVoid = await reqJson('/api/fuel/meter-check?assetCode=DAI-9758');
  assert.equal(checkBeforeVoid.body.previous.reading, 9500);

  const voidRes = await reqJson(`/api/fuel/issues/${iss2.body.issue.id}/void`, {
    method: 'POST',
    body: { reason: 'Wrong vehicle slip' },
  });
  assert.equal(voidRes.status, 200);

  const checkAfterVoid = await reqJson('/api/fuel/meter-check?assetCode=DAI-9758');
  assert.equal(checkAfterVoid.body.previous.reading, 9357.7);
  const assetAfterVoid = get('SELECT running_km, current_hours FROM assets WHERE id = 1369');
  assert.equal(assetAfterVoid.running_km, 9357.7);
  assert.equal(assetAfterVoid.current_hours, 9357.7);

  // Re-issue the reopened request at 9600, then void via VOID correction
  const iss3 = await reqJson(`/api/fuel/requests/${req2.body.id}/issue`, {
    method: 'POST',
    body: {
      litres: 18,
      meterReading: 9600,
      issueDate: '2026-12-09 09:00',
      sourceTankId: 'tk-1',
    },
  });
  assert.equal(iss3.status, 201);

  const corrVoid = await reqJson('/api/fuel/corrections', {
    method: 'POST',
    body: {
      fuelIssueId: iss3.body.issue.id,
      correctionType: 'VOID',
      reason: 'Duplicate entry',
      autoApprove: true,
    },
  });
  assert.equal(corrVoid.status, 201);
  assert.equal(corrVoid.body.status, 'APPROVED');

  const checkAfterCorrVoid = await reqJson('/api/fuel/recommend-calc?assetCode=DAI-9758');
  assert.equal(checkAfterCorrVoid.body.prevMeter, 9357.7);
  const assetAfterCorrVoid = get('SELECT running_km, current_hours FROM assets WHERE id = 1369');
  assert.equal(assetAfterCorrVoid.running_km, 9357.7);
  assert.equal(assetAfterCorrVoid.current_hours, 9357.7);
});

test.after(() => {
  if (server) server.close();
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) {}
});
