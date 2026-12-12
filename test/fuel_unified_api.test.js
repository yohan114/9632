'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { randomUUID } = require('node:crypto');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const tmp = mkdtempSync(join(tmpdir(), 'wo-fuel-app-'));
process.env.DB_PATH = join(tmp, 'app.db');
process.env.UPLOAD_DIR = join(tmp, 'uploads');
process.env.BACKUP_DIR = join(tmp, 'backups');
process.env.BACKUP_INTERVAL_MINUTES = '0';
delete process.env.MULTIDB;

const { migrate, run, get, rawDb } = require('../src/db');
const { hashPassword } = require('../src/lib/auth');
let server;
let base;
let cookie;

async function request(path, body, key) {
  const headers = cookie ? { cookie } : {};
  if (body) headers['content-type'] = 'application/json';
  if (key) headers['Idempotency-Key'] = key;
  const response = await fetch(`${base}${path}`, { method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body) });
  const data = await response.text();
  assert.ok(response.ok, `${path} returned ${response.status}: ${data}`);
  return { response, data: path === '/app' ? data : JSON.parse(data) };
}

async function fuel(path, body, key) {
  return (await request(`/api/fuel/${path}`, body, key)).data;
}

async function replay(path, body) {
  const key = randomUUID();
  const first = await request(`/api/fuel/${path}`, body, key);
  const second = await request(`/api/fuel/${path}`, body, key);
  assert.equal(second.response.headers.get('idempotent-replayed'), 'true');
  assert.equal(second.response.status, first.response.status);
  assert.deepEqual(second.data, first.data);
  return first.data;
}

test.before(async () => {
  migrate();
  require('../src/migrate/080_fuel_tank_transfers').runMigration(rawDb);
  run("INSERT OR IGNORE INTO roles (name, label) VALUES ('admin', 'Admin')");
  const user = run("INSERT INTO users (username, password_hash, active) VALUES ('fuel-admin', ?, 1)", hashPassword('fuel-password-123')).lastInsertRowid;
  run("INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE name = 'admin'", user);
  run("INSERT INTO projects (id, code, name, name_norm, active) VALUES (14, 'BDG', 'Badalgama', 'badalgama', 1)");
  run(`INSERT INTO fuel_tanks (id, code, name, tank_type, fuel_type, capacity_litres, current_litres, project_id, active)
       VALUES ('source', 'T1', 'Source tank', 'FIXED', 'AUTO_DIESEL', 1000, 200, 14, 1),
              ('dest', 'T2', 'Destination tank', 'FIXED', 'AUTO_DIESEL', 1000, 50, 14, 1)`);
  run(`INSERT INTO assets (id, code, code_norm, registration, type, category, asset_class, meter_type, running_km, current_project_id, status, in_register)
       VALUES (41, 'CAB-41', 'CAB41', 'CAB-41', 'Single Cab', 'Single Cab', 'vehicle', 'KM', 100, 14, 'active', 1)`);
  const app = require('../src/server');
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  const login = await request('/api/auth/login', { username: 'fuel-admin', password: 'fuel-password-123' });
  cookie = login.response.headers.get('set-cookie').split(';')[0];
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await require('../src/db/runtime').closeRuntimeDb();
  rawDb.close();
  rmSync(tmp, { recursive: true, force: true });
});

test('unified shell and Fuel read contracts', async () => {
  assert.match((await request('/app')).data, /wo-unified-root/);
  assert.equal((await fuel('tanks')).tanks.length, 2);
  assert.equal((await fuel('tanks/reconciliation')).counts.total_tanks, 2);
  assert.ok(Array.isArray((await fuel('tanks/source')).dips));
  assert.ok(Array.isArray((await fuel('tank-transfers/bootstrap')).sourceTanks));
  assert.ok(Array.isArray((await fuel('tank-transfers')).transfers));
  assert.ok(Array.isArray((await fuel('issues')).rows));
  assert.ok(Array.isArray((await fuel('corrections')).corrections));
  assert.equal((await fuel('stats')).tanks.total_stock_litres, 250);
});

test('delivery and transfer receipt replay without double-counting stock', async () => {
  await replay('tanks/source/refill', { litres: 20, supplier: 'Test supplier' });
  const input = { sourceTankId: 'source', destTankId: 'dest', requestedLitres: 40 };
  const dated = await replay('tank-transfers', { ...input, requestedDate: '2026-10-03' });
  assert.equal(dated.requested_at.slice(0, 10), '2026-10-03');
  const before = new Date().toISOString().slice(0, 10);
  const fallback = await fuel('tank-transfers', input);
  assert.ok([before, new Date().toISOString().slice(0, 10)].includes(fallback.requested_at.slice(0, 10)));
  const path = `tank-transfers/${dated.id}`;
  await replay(`${path}/dispatch`, { dispatchedLitres: 40 });
  const received = await replay(`${path}/receive`, { receivedLitres: 38 });
  assert.equal(received.status, 'RECEIVED');
  assert.equal(received.variance_litres, -2);
  assert.equal((await fuel('tanks/source')).tank.current_litres, 180);
  assert.equal((await fuel('tanks/dest')).tank.current_litres, 88);
});

test('asset issue and approved correction update the ledger, meters and transport accounting', async () => {
  const transport = await fuel('requests', {
    assetId: 41, assetCode: 'CAB-41', projectId: 14, requestDate: '2026-11-30', runningChartNo: 'TEST-41',
    prevMeterReading: 100, meterReading: 150, sourceMode: 'TANK', targetTankId: 'source', isFullTank: true,
  });
  assert.equal(transport.status, 'APPROVED');
  const issue = await replay('issues', {
    assetCode: 'CAB-41', fuelRequestId: transport.id, sourceTankId: 'source', litres: 10, meterReading: 150, meterType: 'KM', issueDate: '2026-11-30',
  });
  const correction = await replay('corrections', { fuelIssueId: issue.id, correctionType: 'EDIT', reason: 'Verified running chart', newMeter: 145, newLitres: 9 });
  await replay(`corrections/${correction.id}/review`, { action: 'APPROVE' });
  assert.equal((await fuel('issues?search=CAB-41&fromDate=2026-11-30&limit=25')).rows[0].meter_reading, 145);
  assert.equal((await fuel('meter-check?assetCode=CAB-41')).previous.value, 145);
  assert.equal(get('SELECT running_km FROM assets WHERE id = 41').running_km, 145);
  const report = await fuel('cross-check?search=TEST-41');
  assert.equal(report.rows[0].actual_litres, 9);
  assert.equal(report.rows[0].request_status, 'FULFILLED');
});

test('physical dips update the tank balance and can be reconciled', async () => {
  const dip = await replay('tanks/dest/dip', { dipLitres: 20, note: 'Physical count' });
  assert.equal((await fuel('tanks/dest')).tank.current_litres, 20);
  assert.ok((await fuel('tanks/reconciliation')).unresolved_dips.some((row) => row.id === dip.id));
  await replay(`tanks/dips/${dip.id}/reconcile`, { note: 'Verified physical count' });
  assert.ok(!(await fuel('tanks/reconciliation')).unresolved_dips.some((row) => row.id === dip.id));
});
