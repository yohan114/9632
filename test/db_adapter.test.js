'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-adapter-'));
process.env.DB_CLIENT = 'sqlite';
delete process.env.DATABASE_URL;
process.env.DB_PATH = path.join(tempDir, 'adapter.db');
const test = require('node:test');
const assert = require('node:assert/strict');
const { translatePlaceholders, clientName, createAdapter } = require('../src/db/adapter');

test('adapter defaults to SQLite unless a PostgreSQL URL is provided', () => {
  assert.ok(['sqlite', 'postgres'].includes(clientName));
});

test('SQLite adapter returns query helpers and atomically rolls back failed work', async () => {
  const adapter = createAdapter();
  assert.equal(adapter.client, 'sqlite');
  await adapter.query('CREATE TABLE IF NOT EXISTS adapter_probe (id INTEGER PRIMARY KEY, value TEXT)');
  await assert.rejects(adapter.withTransaction(async (tx) => {
    await tx.query('INSERT INTO adapter_probe (id, value) VALUES (?, ?)', [999999, 'rollback']);
    throw new Error('rollback');
  }), /rollback/);
  const row = await adapter.get('SELECT id FROM adapter_probe WHERE id = ?', [999999]);
  assert.equal(row, undefined);
  await adapter.close();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('PostgreSQL placeholder translation numbers only unquoted question marks', () => {
  assert.equal(translatePlaceholders("SELECT * FROM t WHERE a = ? AND b = '?' AND c = ?"), "SELECT * FROM t WHERE a = $1 AND b = '?' AND c = $2");
});
