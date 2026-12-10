'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-stores-app-'));
process.env.DB_PATH = path.join(TMP, 'app.db');
process.env.UPLOAD_DIR = path.join(TMP, 'uploads');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.BACKUP_INTERVAL_MINUTES = '0';
const { migrate, run } = require('../src/db');
const auth = require('../src/lib/auth');
migrate();
run('INSERT OR IGNORE INTO roles (name, label) VALUES (?, ?)', 'admin', 'Admin');
const userId = run('INSERT INTO users (username, password_hash, active) VALUES (?, ?, 1)', 'stores-admin', auth.hashPassword('stores-password-123')).lastInsertRowid;
run('INSERT INTO user_roles (user_id, role_id) VALUES (?, (SELECT id FROM roles WHERE name = ?))', userId, 'admin');
const app = require('../src/server');
let server; let base; let cookie;
test.before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'stores-admin', password: 'stores-password-123' }) });
  assert.equal(login.status, 200); cookie = (login.headers.get('set-cookie') || '').split(';')[0];
});
test.after(() => { if (server) server.close(); try { require('../src/db').db.close(); } catch {} try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {} });
test('unified /app and core Stores API contracts respond successfully', async () => {
  const shell = await fetch(`${base}/app`); assert.equal(shell.status, 200); assert.match(await shell.text(), /wo-unified-root/);
  const routes = ['/api/stores/stock/overview', '/api/stores/stock/summary', '/api/stores/items?limit=5', '/api/stores/items/search?q=filter', '/api/stores/mrn?limit=5', '/api/stores/grn?limit=5', '/api/stores/issues?limit=5', '/api/stores/mtn?limit=5', '/api/store-locations?active_only=true'];
  for (const route of routes) {
    const response = await fetch(`${base}${route}`, { headers: { cookie } });
    const bodyText = await response.text();
    assert.equal(response.status, 200, `${route}: ${bodyText}`);
    assert.match(response.headers.get('content-type') || '', /application\/json/, `${route} should return JSON`);
    const body = JSON.parse(bodyText);
    if (route.includes('/mrn?') || route.includes('/grn?') || route.includes('/issues?') || route.includes('/mtn?') || route.includes('/items?') || route.includes('/items/search')) assert.ok(Array.isArray(body), `${route} should return an array`);
    if (route.endsWith('/stock/overview')) assert.ok(Array.isArray(body.kinds));
    if (route.endsWith('/stock/summary')) assert.ok(Array.isArray(body));
  }
});
