'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-assets-app-'));
process.env.DB_PATH = path.join(tmp, 'app.db');
process.env.UPLOAD_DIR = path.join(tmp, 'uploads');
process.env.BACKUP_DIR = path.join(tmp, 'backups');
process.env.BACKUP_INTERVAL_MINUTES = '0';
delete process.env.MULTIDB;
const { migrate, run, get, rawDb } = require('../src/db');
const auth = require('../src/lib/auth');
let server; let base; let cookie;
async function request(pathname, { method = 'GET', body, key } = {}) {
  const headers = cookie ? { cookie } : {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (key) headers['Idempotency-Key'] = key;
  const response = await fetch(`${base}${pathname}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { response, data };
}
async function ok(pathname, opts) {
  const result = await request(pathname, opts);
  assert.ok(result.response.ok, `${pathname}: ${result.response.status} ${JSON.stringify(result.data)}`);
  return result;
}
async function replay(pathname, body) {
  const key = randomUUID();
  const first = await ok(pathname, { method: 'POST', body, key });
  const second = await ok(pathname, { method: 'POST', body, key });
  assert.equal(second.response.headers.get('idempotent-replayed'), 'true');
  assert.deepEqual(second.data, first.data);
  return first.data;
}
test.before(async () => {
  migrate();
  require('../src/lib/permissions').seedDefaults();
  require('../src/lib/capabilities').seedCapabilities();
  run("INSERT OR IGNORE INTO roles (name, label) VALUES ('admin', 'Admin')");
  const uid = run("INSERT INTO users (username, password_hash, active) VALUES ('assets-admin', ?, 1)", auth.hashPassword('assets-password-123')).lastInsertRowid;
  run("INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE name = 'admin'", uid);
  run("INSERT INTO projects (id, code, name, name_norm, active) VALUES (1, 'CENT', 'Central', 'central', 1)");
  run("INSERT INTO assets (id, code, code_norm, registration, asset_class, type, status, current_project_id, home_project_id, meter_type, running_km, in_register) VALUES (1, 'TRK-01', 'TRK01', 'ABC-123', 'vehicle', 'Truck', 'active', 1, 1, 'KM', 1200, 1)");
  run("INSERT INTO batteries (id, serial_no, brand, capacity_ah, purchase_date, warranty_date, current_asset_id, state) VALUES (1, 'BAT-OLD', 'Test', 100, '2026-01-01', '2026-12-31', 1, 'installed'), (2, 'BAT-NEW', 'Test', 100, '2026-01-01', '2027-12-31', NULL, 'in_store')");
  const app = require('../src/server');
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  const login = await request('/api/auth/login', { method: 'POST', body: { username: 'assets-admin', password: 'assets-password-123' } });
  assert.equal(login.response.status, 200, JSON.stringify(login.data));
  cookie = login.response.headers.get('set-cookie').split(';')[0];
});
test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await require('../src/db/runtime').closeRuntimeDb();
  rawDb.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('unified shell, asset registry, Asset 360, aliases and batteries respond', async () => {
  assert.match((await ok('/app')).data, /wo-unified-root/);
  const assets = await ok('/api/assets?q=TRK-01');
  assert.ok(Array.isArray(assets.data));
  const detail = await ok('/api/assets/1');
  assert.equal(detail.data.asset.id, 1);
  const timeline = await ok('/api/assets/1/timeline');
  assert.ok(Array.isArray(timeline.data.entries));
  assert.equal(typeof timeline.data.totals.total, 'number');
  const aliases = await ok('/api/aliases?q=TRK-01');
  assert.ok(Array.isArray(aliases.data.rows || aliases.data));
  const batteries = await ok('/api/batteries?asset_id=1');
  assert.ok(Array.isArray(batteries.data));
  const radar = await ok('/api/batteries/warranty-radar');
  assert.ok(Array.isArray(radar.data.expiring));
  const battery = await ok('/api/batteries/1');
  assert.ok(Array.isArray(battery.data.events));
});

test('asset and battery writes use idempotent lifecycle operations', async () => {
  const created = await replay('/api/assets', { code: 'TRK-02', asset_class: 'vehicle', status: 'active', meter_type: 'KM' });
  assert.equal(created.code, 'TRK-02');
  const linked = await replay('/api/batteries/1/link', { mtn_ref: 'MTN-100' });
  assert.equal(linked.mtn_ref, 'MTN-100');
  const swapped = await replay('/api/batteries/1/swap', { incoming_id: 2, reason: 'Warranty replacement', mtn_ref: 'MTN-101', scrap: true });
  assert.equal(swapped.incoming_id, 2);
  assert.equal(get('SELECT state FROM batteries WHERE id = 2').state, 'installed');
  assert.equal(get('SELECT COUNT(*) AS count FROM battery_events WHERE event_type = \'install\' AND battery_id = 2').count, 1);
});
