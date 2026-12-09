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

migrate();

test.after(() => {
  try { db.close(); } catch {}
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

test('idempotency guard persists and replays a completed response without rerunning work', () => {
  const guard = idempotencyGuard('billing-test');
  let nextCalls = 0;
  const firstRes = responseMock();
  guard(request('billing-replay-key'), firstRes, () => { nextCalls++; });
  firstRes.status(201).json({ billId: 'bill-one' });

  const secondRes = responseMock();
  guard(request('billing-replay-key'), secondRes, () => { nextCalls++; });

  assert.equal(nextCalls, 1);
  assert.equal(secondRes.statusCode, 201);
  assert.deepEqual(secondRes.body, { billId: 'bill-one' });
  assert.equal(secondRes.headers['Idempotent-Replayed'], 'true');
  assert.equal(get("SELECT status FROM idempotency_keys WHERE key = 'billing-replay-key'").status, 'completed');
});

test('idempotency guard rejects a still-pending duplicate', () => {
  run("INSERT INTO idempotency_keys (key, action, status) VALUES ('billing-pending-key', 'billing-test', 'pending')");
  const res = responseMock();
  let nextCalls = 0;
  idempotencyGuard('billing-test')(request('billing-pending-key'), res, () => { nextCalls++; });

  assert.equal(nextCalls, 0);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.idempotency_key, 'billing-pending-key');
});
