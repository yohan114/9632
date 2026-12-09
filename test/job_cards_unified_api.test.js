'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-jobcards-app-'));
process.env.DB_PATH = path.join(TMP, 'app.db');
process.env.UPLOAD_DIR = path.join(TMP, 'uploads');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.BACKUP_INTERVAL_MINUTES = '0';
const { migrate, run } = require('../src/db');
const auth = require('../src/lib/auth');
migrate();
run('INSERT OR IGNORE INTO roles (name, label) VALUES (?, ?)', 'admin', 'Admin');
const userId = run('INSERT INTO users (username, password_hash, active) VALUES (?, ?, 1)', 'jobcards-admin', auth.hashPassword('jobcards-password-123')).lastInsertRowid;
run('INSERT INTO user_roles (user_id, role_id) VALUES (?, (SELECT id FROM roles WHERE name = ?))', userId, 'admin');
const app = require('../src/server');
let server; let base; let cookie;
test.before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'jobcards-admin', password: 'jobcards-password-123' }) });
  assert.equal(login.status, 200); cookie = (login.headers.get('set-cookie') || '').split(';')[0];
});
test.after(() => { if (server) server.close(); try { require('../src/db').db.close(); } catch {} try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {} });
test('unified shell and authenticated Job Card list API respond with expected contracts', async () => {
  const shell = await fetch(`${base}/app`); assert.equal(shell.status, 200); assert.match(await shell.text(), /wo-unified-root/);
  const list = await fetch(`${base}/api/jobs?limit=10`, { headers: { cookie } }); const listBody = await list.text(); assert.equal(list.status, 200, listBody);
  const rows = JSON.parse(listBody); assert.ok(Array.isArray(rows));
  if (rows.length) {
    const detail = await fetch(`${base}/api/jobs/${rows[0].id}`, { headers: { cookie } }); assert.equal(detail.status, 200, await detail.text());
    const body = await detail.json();
    for (const key of ['job', 'approvals', 'dailyWork', 'parts', 'cost', 'readiness', 'nextStates', 'inspections']) assert.ok(key in body, `missing detail field: ${key}`);
  }
  for (const route of ['/api/assets/search?q=AB', '/api/projects', '/api/workshops']) {
    const response = await fetch(`${base}${route}`, { headers: { cookie } }); assert.equal(response.status, 200, `${route}: ${await response.text()}`);
  }
});
