'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-admin-kpi-'));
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

async function req(pathname, { method = 'GET', body, idempotent = false } = {}) {
  const headers = cookie ? { Cookie: cookie } : {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (idempotent) headers['Idempotency-Key'] = randomUUID();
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
    "INSERT INTO users (username, password_hash, full_name, active) VALUES ('admin-kpi', ?, 'Admin KPI Tester', 1)",
    auth.hashPassword('StrongAdminKpiPass123!')
  ).lastInsertRowid;
  run("INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE name = 'admin'", uid);

  run("INSERT INTO projects (id, code, name, name_norm, active) VALUES (1, 'CENT', 'Central Site', 'central site', 1)");
  run(
    "INSERT INTO assets (id, code, code_norm, registration, asset_class, brand, type, status, current_project_id, home_project_id, meter_type, running_km, in_register) VALUES (1, 'EXC-01', 'EXC01', 'WP-1001', 'machine', 'CAT', 'Excavator', 'active', 1, 1, 'HR', 1000, 1)"
  );
  run(
    "INSERT INTO assets (id, code, code_norm, registration, asset_class, brand, type, status, current_project_id, home_project_id, meter_type, running_km, in_register) VALUES (2, 'EXC-02', 'EXC02', 'WP-1002', 'machine', 'CAT', 'Excavator', 'active', 1, 1, 'HR', 500, 1)"
  );

  run("INSERT INTO mechanics (id, name, name_norm, active) VALUES (1, 'Kamal', 'KAMAL', 1)");
  run("INSERT INTO labour_rates (mechanic, rate, effective_from) VALUES ('Kamal', 500, '2020-01-01')");

  const today = att.today();
  const jobId = run(
    "INSERT INTO job_cards (job_no, asset_id, type, description, status, requested_at, workshop_id) VALUES ('2026/12/R/001', 1, 'repair', 'Hydraulic boom repair', 'IN_PROGRESS', ?, 1)",
    today
  ).lastInsertRowid;
  run(
    'INSERT INTO job_daily_work (job_id, work_date, mechanic, description, hours, is_external, outside_labour) VALUES (?, ?, ?, ?, ?, 0, ?)',
    jobId,
    today,
    'Kamal',
    'Cylinder seal overhaul',
    4,
    8000
  );

  const app = require('../src/server');
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const login = await req('/api/auth/login', {
    method: 'POST',
    body: { username: 'admin-kpi', password: 'StrongAdminKpiPass123!' },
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

test('unified /app Admin, RBAC, MFA/Sessions, Audit, Attendance, Mechanics KPI, and Field APIs', async () => {
  // 1. /app HTML shell
  const appHtml = await req('/app');
  assert.equal(appHtml.response.status, 200);
  assert.match(String(appHtml.data), /wo-unified-root/);

  // 2. Admin & RBAC
  const usersRes = await req('/api/users');
  assert.equal(usersRes.response.status, 200);
  assert.ok(Array.isArray(usersRes.data));
  assert.ok(usersRes.data.some((u) => u.username === 'admin-kpi'));

  const rolesRes = await req('/api/access/roles');
  assert.equal(rolesRes.response.status, 200);
  assert.ok(Array.isArray(rolesRes.data.roles));

  const capsRes = await req('/api/access/capabilities');
  assert.equal(capsRes.response.status, 200);
  assert.ok(Array.isArray(capsRes.data.capabilities));

  const limitsRes = await req('/api/access/approval-limits');
  assert.equal(limitsRes.response.status, 200);
  assert.ok(Array.isArray(limitsRes.data.kinds));

  const standInsRes = await req('/api/access/stand-ins');
  assert.equal(standInsRes.response.status, 200);
  assert.ok(Array.isArray(standInsRes.data.delegations));

  const postureRes = await req('/api/access/security-posture');
  assert.equal(postureRes.response.status, 200);
  assert.ok(postureRes.data.summary);
  assert.ok(postureRes.data.backup);

  const dualPendingRes = await req('/api/dual-auth/pending');
  assert.equal(dualPendingRes.response.status, 200);
  assert.ok(Array.isArray(dualPendingRes.data.requests));

  const wsRes = await req('/api/workshops');
  assert.equal(wsRes.response.status, 200);
  assert.ok(Array.isArray(wsRes.data.workshops));

  // 3. MFA & Sessions
  const mfaRes = await req('/api/auth/mfa');
  assert.equal(mfaRes.response.status, 200);
  assert.equal(mfaRes.data.enabled, false);

  const sessionsRes = await req('/api/auth/sessions');
  assert.equal(sessionsRes.response.status, 200);
  assert.ok(Array.isArray(sessionsRes.data.sessions));
  assert.ok(sessionsRes.data.sessions.some((s) => s.current === true));

  // 4. Audit Logs
  const auditRes = await req('/api/audit-logs?limit=20');
  assert.equal(auditRes.response.status, 200);
  assert.ok(Array.isArray(auditRes.data.logs));

  // 5. Attendance
  const today = att.today();
  const attSettingsRes = await req('/api/attendance/settings', {
    method: 'PUT',
    body: { enabled: true, start_date: '2026-01-01' },
  });
  assert.equal(attSettingsRes.response.status, 200);
  assert.equal(attSettingsRes.data.enabled, true);

  const attDayRes = await req(`/api/attendance/day?date=${today}`);
  assert.equal(attDayRes.response.status, 200);
  assert.ok(Array.isArray(attDayRes.data.rows));

  const attSaveRes = await req('/api/attendance/day', {
    method: 'POST',
    idempotent: true,
    body: {
      date: today,
      rows: [{ mechanic_id: 1, status: 'present', time_in: '08:00', time_out: '17:00', break_minutes: 60 }],
    },
  });
  assert.equal(attSaveRes.response.status, 200, JSON.stringify(attSaveRes.data));
  assert.equal(attSaveRes.data.saved, 1);

  // 6. Mechanics KPI & Drilldown
  const kpiRes = await req('/api/daily-work/mechanics-kpi');
  assert.equal(kpiRes.response.status, 200);
  assert.ok(Array.isArray(kpiRes.data.mechanics));
  assert.ok(kpiRes.data.mechanics.some((m) => m.mechanic === 'Kamal'));

  const kpiDetailRes = await req('/api/daily-work/mechanics-kpi/detail?mechanic=Kamal');
  assert.equal(kpiDetailRes.response.status, 200);
  assert.equal(kpiDetailRes.data.mechanic, 'Kamal');
  assert.ok(kpiDetailRes.data.lines.length >= 1);

  // 7. Field Operations
  const placesRes = await req('/api/field/places');
  assert.equal(placesRes.response.status, 200);
  assert.ok(Array.isArray(placesRes.data));
  const targetPlace = placesRes.data[0]?.key || 'p:1';

  const bdRes = await req('/api/field/breakdown', {
    method: 'POST',
    idempotent: true,
    body: { asset_id: 2, place: targetPlace, description: 'Hydraulic hose burst at site' },
  });
  assert.equal(bdRes.response.status, 201, JSON.stringify(bdRes.data));
  const fieldJobId = bdRes.data.job.id;

  const boardRes = await req('/api/field/board');
  assert.equal(boardRes.response.status, 200);
  assert.ok(boardRes.data.rows.some((r) => r.id === fieldJobId));

  const arrivedRes = await req(`/api/field/jobs/${fieldJobId}/arrived`, { method: 'POST', idempotent: true });
  assert.equal(arrivedRes.response.status, 200);

  const workingRes = await req(`/api/field/jobs/${fieldJobId}/working`, { method: 'POST', idempotent: true });
  assert.equal(workingRes.response.status, 200);
});
