'use strict';

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-billing-tx-'));
process.env.DB_PATH = path.join(TMP, 'billing-test.db');
process.env.MULTIDB = '0';
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.BACKUP_INTERVAL_MINUTES = '0';

const test = require('node:test');
const assert = require('node:assert/strict');
const { db, migrate, get, run, tx } = require('../src/db');
const { idempotencyGuard } = require('../src/lib/chain_pipeline');
const batteryIdempotency = require('../src/lib/battery_idempotency');
const asyncDb = {
  client: 'sqlite',
  table(_schema, name) { return name; },
  now() { return "datetime('now')"; },
  async get(sql, params = []) { return get(sql, ...params); },
  async all(sql, params = []) { return require('../src/db').all(sql, ...params); },
  async run(sql, params = []) { return run(sql, ...params); },
  async withTransaction(fn) { return fn(this); },
  async close() {},
};
const guardOptions = { db: asyncDb };

migrate();

test.after(async () => {
  try { db.close(); } catch {}
  try { await asyncDb.close(); } catch {}
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
});

function responseMock() {
  return {
    statusCode: 200,
    headers: {},
    body: undefined,
    setHeader(name, value) { this.headers[name] = value; return this; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

function request(key) {
  return { method: 'POST', headers: { 'idempotency-key': key }, body: {}, user: { id: 7 } };
}

test('SQLite transaction rolls back all writes when its callback throws', () => {
  assert.throws(() => tx(() => {
    run("INSERT INTO idempotency_keys (key, action, status) VALUES ('rollback-key', 'test', 'pending')");
    throw new Error('abort');
  }), /abort/);
  assert.equal(get("SELECT key FROM idempotency_keys WHERE key = 'rollback-key'"), undefined);
});

test('idempotency guard persists and replays a completed response without rerunning work', async () => {
  const guard = idempotencyGuard('billing-test', guardOptions);
  let nextCalls = 0;
  const firstRes = responseMock();
  await guard(request('billing-replay-key'), firstRes, () => {
    nextCalls++;
    firstRes.status(201).json({ billId: 'bill-one' });
  });
  await new Promise((resolve) => setImmediate(resolve));

  const secondRes = responseMock();
  await guard(request('billing-replay-key'), secondRes, () => { nextCalls++; });

  assert.equal(nextCalls, 1);
  assert.equal(secondRes.statusCode, 201);
  assert.deepEqual(secondRes.body, { billId: 'bill-one' });
  assert.equal(secondRes.headers['Idempotent-Replayed'], 'true');
  assert.equal(get("SELECT status FROM idempotency_keys WHERE key = 'billing-replay-key'").status, 'completed');
});

test('idempotency guard rejects a still-pending duplicate', async () => {
  run("INSERT INTO idempotency_keys (key, action, status) VALUES ('billing-pending-key', 'billing-test', 'pending')");
  const res = responseMock();
  let nextCalls = 0;
  await idempotencyGuard('billing-test', guardOptions)(request('billing-pending-key'), res, () => { nextCalls++; });

  assert.equal(nextCalls, 0);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.idempotency_key, 'billing-pending-key');
});

test('battery idempotency rejects a reused key with a different payload and replays matching work', async () => {
  const guard = batteryIdempotency('event', guardOptions);
  const req = { ...request('battery-key'), params: { id: '3' }, get(name) { return this.headers[name.toLowerCase()]; } };
  const first = responseMock();
  let nextCalls = 0;
  await guard(req, first, () => {
    nextCalls++;
    first.status(202).json({ eventId: 12 });
  });
  await new Promise((resolve) => setImmediate(resolve));

  const replay = responseMock();
  await guard({ ...req, get: req.get }, replay, () => { nextCalls++; });
  assert.equal(replay.statusCode, 202);
  assert.deepEqual(replay.body, { eventId: 12 });
  assert.equal(replay.headers['Idempotent-Replayed'], 'true');

  const mismatch = responseMock();
  await guard({ ...req, body: { changed: true }, get: req.get }, mismatch, () => { nextCalls++; });
  assert.equal(mismatch.statusCode, 409);
  assert.equal(nextCalls, 1);
});
