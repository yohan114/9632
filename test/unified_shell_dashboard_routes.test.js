'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-unified-shell-'));
process.env.DB_PATH = path.join(TMP, 'app.db');
process.env.UPLOAD_DIR = path.join(TMP, 'uploads');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.BACKUP_INTERVAL_MINUTES = '0';
const { migrate, run } = require('../src/db');
const auth = require('../src/lib/auth');
migrate();
run('INSERT OR IGNORE INTO roles (name, label) VALUES (?, ?)', 'admin', 'Admin');
const userId = run('INSERT INTO users (username, password_hash, active) VALUES (?, ?, 1)', 'shell-admin', auth.hashPassword('shell-password-123')).lastInsertRowid;
run('INSERT INTO user_roles (user_id, role_id) VALUES (?, (SELECT id FROM roles WHERE name = ?))', userId, 'admin');
const app = require('../src/server');
let server;
let base;
let cookie;
test.before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'shell-admin', password: 'shell-password-123' }) });
  assert.equal(login.status, 200);
  cookie = (login.headers.get('set-cookie') || '').split(';')[0];
});
test.after(() => {
  if (server) server.close();
  try { require('../src/db').db.close(); } catch {}
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
});

test('unified /app host and required dashboard/advisory APIs respond successfully', async () => {
  const shell = await fetch(`${base}/app`);
  assert.equal(shell.status, 200);
  const html = await shell.text();
  assert.match(html, /wo-unified-root/);
  assert.match(html, /mountUnified/);
  for (const route of ['/api/auth/me', '/api/reports/dashboard', '/api/reports/service-due', '/api/reports/anomalies', '/api/reports/integrity']) {
    const response = await fetch(`${base}${route}`, { headers: { cookie } });
    assert.equal(response.status, 200, `${route}: ${await response.text()}`);
    const type = response.headers.get('content-type') || '';
    assert.match(type, /application\/json/);
  }
});
