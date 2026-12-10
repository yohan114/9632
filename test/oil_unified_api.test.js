'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-oil-app-'));
process.env.DB_PATH = path.join(TMP, 'app.db');
process.env.UPLOAD_DIR = path.join(TMP, 'uploads');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.BACKUP_INTERVAL_MINUTES = '0';
const { migrate, run } = require('../src/db');
const auth = require('../src/lib/auth');
migrate();
run('INSERT OR IGNORE INTO roles (name, label) VALUES (?, ?)', 'admin', 'Admin');
const userId = run('INSERT INTO users (username, password_hash, active) VALUES (?, ?, 1)', 'oil-admin', auth.hashPassword('oil-password-123')).lastInsertRowid;
run('INSERT INTO user_roles (user_id, role_id) VALUES (?, (SELECT id FROM roles WHERE name = ?))', userId, 'admin');
const app = require('../src/server');
let server; let base; let cookie;
test.before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username: 'oil-admin', password: 'oil-password-123' }) });
  assert.equal(login.status, 200); cookie = (login.headers.get('set-cookie') || '').split(';')[0];
});
test.after(() => { if (server) server.close(); try { require('../src/db').db.close(); } catch {} try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {} });
test('unified /app and Oil & Lubricants API contracts respond successfully', async () => {
  const shell = await fetch(`${base}/app`); assert.equal(shell.status, 200); assert.match(await shell.text(), /wo-unified-root/);
  const routes = ['/api/oil/products', '/api/oil/balances', '/api/oil/stock-summary', '/api/oil/low-stock', '/api/oil/ledger?limit=5', '/api/oil/forecast', '/api/oil/consumption/2026/1', '/api/oil/aliases/unresolved', '/api/oil/counts', '/api/lubricant-capacities?limit=5'];
  for (const route of routes) {
    const response = await fetch(`${base}${route}`, { headers: { cookie } }); const text = await response.text();
    assert.equal(response.status, 200, `${route}: ${text}`); assert.match(response.headers.get('content-type') || '', /application\/json/);
    const body = JSON.parse(text);
    if (route.includes('/products') || route.includes('/balances') || route.includes('/low-stock') || route.includes('/ledger?') || route.endsWith('/counts')) assert.ok(Array.isArray(body), `${route} should return an array`);
    if (route.endsWith('/stock-summary')) { assert.ok(body.summary); assert.ok(Array.isArray(body.groups)); }
    if (route.endsWith('/forecast')) { assert.ok(Array.isArray(body.products)); assert.ok(body.window_days > 0); assert.ok(body.low_stock_days > 0); }
    if (route.endsWith('/consumption/2026/1')) { assert.ok(Array.isArray(body.by_product)); assert.ok(Array.isArray(body.by_category)); assert.ok(Array.isArray(body.by_vehicle)); }
    if (route.endsWith('/aliases/unresolved')) { assert.ok(Array.isArray(body.unresolved)); assert.ok(Array.isArray(body.catalogue)); }
    if (route.includes('/lubricant-capacities?')) { assert.ok(Array.isArray(body.items)); assert.ok(Array.isArray(body.categories)); assert.ok(body.summary); }
  }
});
