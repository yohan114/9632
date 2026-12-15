'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-svc-jr-guard-'));
process.env.NODE_ENV = 'test';
process.env.MULTIDB = '0';
process.env.DB_PATH = path.join(TMP, 'guard.db');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.BACKUP_INTERVAL_MINUTES = '0';
process.env.HYDRAULIC_ENABLED = '0';
process.env.CEYPETCO_SYNC_ENABLED = '0';

const db = require('../src/db');
const auth = require('../src/lib/auth');
const permissions = require('../src/lib/permissions');
const capabilities = require('../src/lib/capabilities');
const workshops = require('../src/lib/workshops');

db.migrate();
for (const n of ['admin', 'workshop', 'operational_manager', 'transport_manager', 'assistant_transport_manager']) {
  db.run('INSERT OR IGNORE INTO roles (name, label) VALUES (?, ?)', n, n);
}
permissions.seedDefaults();
capabilities.seedCapabilities();

const CW = workshops.defaultId();
const PW = 'Service-Guard-Test-42!';
function mkUser(username, roles) {
  const id = Number(db.run(
    'INSERT INTO users (username, full_name, password_hash, active, workshop_id, must_change_password) VALUES (?, ?, ?, 1, ?, 0)',
    username, username, auth.hashPassword(PW), CW
  ).lastInsertRowid);
  for (const r of roles) {
    db.run('INSERT OR IGNORE INTO user_roles (user_id, role_id) VALUES (?, (SELECT id FROM roles WHERE name = ?))', id, r);
  }
  return id;
}

mkUser('guard_admin', ['admin']);
const assetId = Number(db.run(
  "INSERT INTO assets (code, code_norm, status, in_register) VALUES ('GRD-01', 'GRD01', 'active', 1)"
).lastInsertRowid);

const app = require('../src/server');
let server;
let baseUrl;
let adminCookie;

test.before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'guard_admin', password: PW }),
  });
  assert.equal(login.status, 200);
  adminCookie = (login.headers.get('set-cookie') || '').split(';')[0];
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (app.io) await new Promise((resolve) => app.io.close(resolve));
  try { db.rawDb && db.rawDb.close && db.rawDb.close(); } catch (_) {}
  try { db.closeAll && db.closeAll(); } catch (_) {}
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
});

async function api(method, urlPath, body) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      cookie: adminCookie,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  return { status: res.status, body: json, text };
}

test('SQLite POST /api/filters/services rejects missing, unapproved, and already-fulfilled job_request_id with 404/409', async () => {
  const missing = await api('POST', '/api/filters/services', {
    asset_id: assetId,
    service_date: '2026-12-10',
    job_request_id: 999999,
    labour_mode: 'FIXED',
    labour_charge: 500,
  });
  assert.equal(missing.status, 404, missing.text);

  const createdJr = await api('POST', '/api/job-requests', {
    asset_id: assetId,
    type: 'service',
    service_type: '500 Hr PM',
    description: 'Scheduled 500 Hr service',
  });
  assert.equal(createdJr.status, 201, createdJr.text);
  const jrId = createdJr.body.request.id;

  const unapproved = await api('POST', '/api/filters/services', {
    asset_id: assetId,
    service_date: '2026-12-10',
    job_request_id: jrId,
    labour_mode: 'FIXED',
    labour_charge: 500,
  });
  assert.equal(unapproved.status, 409, unapproved.text);

  assert.equal((await api('POST', `/api/job-requests/${jrId}/certify`, {})).status, 200);
  assert.equal((await api('POST', `/api/job-requests/${jrId}/approve`, {})).status, 200);

  const firstSvc = await api('POST', '/api/filters/services', {
    asset_id: assetId,
    service_date: '2026-12-10',
    job_no: '2026/12/S/901',
    job_request_id: jrId,
    performed_by_type: 'INTERNAL_WORKSHOP',
    labour_mode: 'FIXED',
    labour_charge: 500,
  });
  assert.equal(firstSvc.status, 201, firstSvc.text);

  const linked = db.get('SELECT service_id FROM job_requests WHERE id = ?', jrId);
  assert.equal(Number(linked.service_id), Number(firstSvc.body.service.id));

  const duplicateSvc = await api('POST', '/api/filters/services', {
    asset_id: assetId,
    service_date: '2026-12-11',
    job_no: '2026/12/S/902',
    job_request_id: jrId,
    performed_by_type: 'INTERNAL_WORKSHOP',
    labour_mode: 'FIXED',
    labour_charge: 500,
  });
  assert.equal(duplicateSvc.status, 409, duplicateSvc.text);

  const flowApproved = await api('GET', '/api/job-flow/requests?step=approved');
  assert.equal(flowApproved.status, 200, flowApproved.text);
  const approvedRow = flowApproved.body.rows.find((r) => Number(r.id) === Number(jrId));
  assert.ok(approvedRow, 'fulfilled service request must appear in step=approved');
  assert.equal(Number(approvedRow.service_id), Number(firstSvc.body.service.id));
  assert.equal(approvedRow.service_job_no, '2026/12/S/901');

  const flowOpen = await api('GET', '/api/job-flow/requests?step=open');
  assert.equal(flowOpen.status, 200);
  assert.equal(flowOpen.body.rows.some((r) => Number(r.id) === Number(jrId)), false);
});
