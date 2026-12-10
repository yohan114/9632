'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-reports-unified-'));
process.env.DB_PATH = path.join(tmpDir, 'app.db');
process.env.UPLOAD_DIR = path.join(tmpDir, 'uploads');
process.env.BACKUP_DIR = path.join(tmpDir, 'backups');
process.env.BACKUP_INTERVAL_MINUTES = '0';
process.env.NODE_ENV = 'test';
delete process.env.MULTIDB;

const { migrate, run, rawDb } = require('../src/db');
const auth = require('../src/lib/auth');
const att = require('../src/lib/attendance');

let server;
let baseUrl;
let cookie;
let seededJobId;
const today = att.today();

async function req(pathname, { method = 'GET', body } = {}) {
  const headers = cookie ? { Cookie: cookie } : {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const ct = response.headers.get('content-type') || '';
  if (ct.includes('application/json')) {
    return { response, data: await response.json() };
  }
  if (ct.includes('spreadsheetml')) {
    const buf = await response.arrayBuffer();
    return { response, data: buf };
  }
  return { response, data: await response.text() };
}

test.before(async () => {
  migrate();
  require('../src/lib/permissions').seedDefaults();
  require('../src/lib/capabilities').seedCapabilities();

  run("INSERT OR IGNORE INTO roles (name, label) VALUES ('admin', 'Admin')");
  const uid = run(
    "INSERT INTO users (username, password_hash, full_name, active) VALUES ('reports-admin', ?, 'Reports Admin', 1)",
    auth.hashPassword('StrongReportsPass123!')
  ).lastInsertRowid;
  run("INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE name = 'admin'", uid);

  run("INSERT INTO projects (id, code, name, name_norm, active) VALUES (1, 'PROJ1', 'Main Quarry', 'main quarry', 1)");
  run(
    "INSERT INTO assets (id, code, code_norm, registration, asset_class, brand, type, status, current_project_id, home_project_id, meter_type, running_km, in_register) VALUES (1, 'DT-10', 'DT10', 'WP-5511', 'vehicle', 'MAN', 'Dump Truck', 'active', 1, 1, 'KM', 4200, 1)"
  );
  run("INSERT INTO mechanics (id, name, name_norm, active) VALUES (1, 'Nimal', 'NIMAL', 1)");
  run("INSERT INTO labour_rates (mechanic, rate, effective_from) VALUES ('Nimal', 450, '2020-01-01')");

  seededJobId = run(
    "INSERT INTO job_cards (job_no, asset_id, project_id, type, description, status, requested_at, workshop_id, labour_cost, material_cost, total_cost) VALUES ('2026/12/R/101', 1, 1, 'repair', 'Transmission mount overhaul', 'IN_PROGRESS', ?, 1, 1800, 4500, 6300)",
    today
  ).lastInsertRowid;
  run(
    'INSERT INTO job_daily_work (job_id, work_date, mechanic, description, hours, is_external) VALUES (?, ?, ?, ?, ?, 0)',
    seededJobId,
    today,
    'Nimal',
    'Removed and refitted mount',
    4
  );

  const app = require('../src/server');
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const login = await req('/api/auth/login', {
    method: 'POST',
    body: { username: 'reports-admin', password: 'StrongReportsPass123!' },
  });
  assert.equal(login.response.status, 200, JSON.stringify(login.data));
  cookie = String(login.response.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(cookie, 'Expected session cookie');
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  try { rawDb.close(); } catch (_) {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
});

test('unified /app, /legacy cutover, Reports Hub endpoints, cost sheet HTML, and ExcelJS exports', async () => {
  // 1. /app and /legacy cutover routes
  const appHtml = await req('/app');
  assert.equal(appHtml.response.status, 200);
  assert.match(String(appHtml.data), /wo-unified-root/);

  const appDeepHtml = await req('/app/reports');
  assert.equal(appDeepHtml.response.status, 200);
  assert.match(String(appDeepHtml.data), /wo-unified-root/);

  const legacyHtml = await req('/legacy');
  assert.equal(legacyHtml.response.status, 200);
  assert.match(String(legacyHtml.data), /app\.js/);

  // 2. Cost roll-ups & monthly summary
  const byProject = await req('/api/reports/cost/by-project');
  assert.equal(byProject.response.status, 200);
  assert.ok(Array.isArray(byProject.data));
  assert.ok(byProject.data.some((r) => (r.project_name || r.project) === 'Main Quarry'));

  const byProjectXlsx = await req('/api/reports/cost/by-project?format=xlsx');
  assert.equal(byProjectXlsx.response.status, 200);
  assert.match(String(byProjectXlsx.response.headers.get('content-type') || ''), /spreadsheetml\.sheet/);

  const byAsset = await req('/api/reports/cost/by-asset');
  assert.equal(byAsset.response.status, 200);
  assert.ok(Array.isArray(byAsset.data));
  assert.ok(byAsset.data.some((r) => r.asset_code === 'DT-10'));

  const bySource = await req('/api/reports/cost/by-source');
  assert.equal(bySource.response.status, 200);
  assert.ok(Array.isArray(bySource.data));

  const monthly = await req('/api/reports/monthly');
  assert.equal(monthly.response.status, 200);
  assert.ok(monthly.data.this_month);
  assert.ok(Array.isArray(monthly.data.months));

  const variance = await req('/api/reports/variance');
  assert.equal(variance.response.status, 200);
  assert.ok(Array.isArray(variance.data));

  // 3. Daily progress & Asset teardown
  const dailyProg = await req(`/api/reports/daily-progress?date=${today}`);
  assert.equal(dailyProg.response.status, 200);
  assert.equal(dailyProg.data.date, today);
  assert.ok(Array.isArray(dailyProg.data.jobs));

  const teardown = await req('/api/reports/teardown/asset/1');
  assert.equal(teardown.response.status, 200);
  assert.equal(teardown.data.asset.code, 'DT-10');
  assert.ok(teardown.data.buckets);

  // 4. Stuck job review summary
  const stuck = await req('/api/jobs/review/stuck');
  assert.equal(stuck.response.status, 200);
  assert.ok(Array.isArray(stuck.data.cards));

  // 5. Printable HTML job cost sheet
  const sheetHtml = await req(`/api/reports/job/${seededJobId}/costsheet.html`);
  assert.equal(sheetHtml.response.status, 200);
  assert.match(String(sheetHtml.data), /Job Cost Sheet/);

  // 6. ExcelJS .xlsx export
  const xlsx = await req('/api/reports/ongoing-jobs.xlsx');
  assert.equal(xlsx.response.status, 200);
  assert.match(
    String(xlsx.response.headers.get('content-type') || ''),
    /spreadsheetml\.sheet/
  );
  assert.ok(xlsx.data.byteLength > 0);
});
