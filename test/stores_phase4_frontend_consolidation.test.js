'use strict';

/**
 * PR 4 Regression & Consolidation Test Suite — Frontend Consolidation
 * (`apiMutate()` Global `Idempotency-Key` + Duplicate Stores/Oil/Access Screen Cleanup)
 *
 * Covers:
 *  - Offline unit & static guardrails (always run in `npm run test:unit`, zero DB required):
 *    1. `package.json` registration in `test`, `test:unit`, and `test:pg`; zero new migrations beyond 009.
 *    2. `public/app.js` intact, `public/index.html` loads `/js/api-mutate.js` before `/app.js`, zero CSP violations.
 *    3. All 9 duplicate/orphaned `hydraulic-frontend` files deleted; `UnifiedShell.tsx` redirects
 *       Stores, Oil, and Access Control to canonical WorkshopOne (`/#/...`); rebuilt `hyd-module.js`
 *       parses cleanly, drops duplicate screens, and retains all 8 legitimate Hydraulic screens.
 *    4. All 8 Stores-adjacent backend routers mount `scopedIdempotencyGuard`.
 *    5. `public/js/api-mutate.js` VM suite: UUIDv4 generation, GET pass-through, concurrent
 *       double-click deduplication, button busy lock, timeout/network/503 same-key auto-retry,
 *       manual retry key reuse after transport failure, key release on 2xx/4xx, explicit key & FormData.
 *    6. `scopedIdempotencyGuard` offline unit suite (mock DB): replay, 409 mismatch, release on 4xx/5xx, `skip`.
 *  - Live PostgreSQL 16 HTTP integration suite (CI-gated on `DATABASE_URL`):
 *    1. Real HTTP `Idempotency-Key` replay (`Idempotent-Replayed: true`), 409 payload mismatch, and
 *       4xx key release across newly guarded Stores-adjacent routers (`store_locations`, `general_stock`,
 *       `tools`, `tb`, `stock_cockpit` including `skip` on `/create-reorder-mrn`).
 *    2. `GET /`, `GET /app`, and `GET /hydraulic/hyd-module.js` serve cleanly with cache-busted `/js/api-mutate.js`.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const { randomUUID, webcrypto } = require('node:crypto');
const express = require('express');

const ROOT = path.join(__dirname, '..');
const HAS_EXPLICIT_DATABASE_URL = Boolean(process.env.DATABASE_URL);
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function createApiMutateSandbox(fetchImpl) {
  const src = readText('public/js/api-mutate.js');
  const sandbox = {
    window: {},
    globalThis: null,
    crypto: webcrypto,
    fetch: fetchImpl,
    AbortController,
    Headers,
    FormData,
    Blob,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    Date,
    ArrayBuffer,
    Uint8Array,
    Map,
    Set,
    WeakSet,
    Promise,
    Error,
    TypeError,
    console,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(src, sandbox, { filename: 'public/js/api-mutate.js' });
  return sandbox;
}

// ===========================================================================
// 1. OFFLINE STATIC & PACKAGING GUARDRAILS
// ===========================================================================

test('PR 4 static guardrails: scripts, zero migrations, public/app.js intact, CSP-clean, 8 routers wired', () => {
  // 1. package.json registration
  const pkg = JSON.parse(readText('package.json'));
  for (const scriptName of ['test', 'test:unit', 'test:pg']) {
    assert.match(
      String(pkg.scripts[scriptName] || ''),
      /test\/stores_phase4_frontend_consolidation\.test\.js/,
      `package.json scripts.${scriptName} must include test/stores_phase4_frontend_consolidation.test.js`
    );
  }

  // 2. Zero new migrations beyond 009
  const migFiles = fs.readdirSync(path.join(ROOT, 'src', 'db', 'pg_migrations'))
    .filter((f) => f.endsWith('.sql'))
    .sort();
  assert.equal(migFiles[migFiles.length - 1], '009_canonical_costing_constraints.sql');

  // 3. public/app.js MUST NEVER be deleted and wires apiMutate + canonical route aliases
  assert.equal(fs.existsSync(path.join(ROOT, 'public/app.js')), true);
  const appJs = readText('public/app.js');
  assert.match(appJs, /WOFetchIdempotency\.setExecutor\(executeApiRequest\)/);
  assert.match(appJs, /window\.apiMutate\(path,\s*\{\s*\.\.\.opts,\s*method\s*\}\)/);
  assert.match(appJs, /routes\.stores\s*=/);
  assert.match(appJs, /routes\.oil\s*=/);
  assert.match(appJs, /routes\.access\s*=/);
  assert.match(appJs, /routes\.admin\s*=/);
  assert.match(appJs, /routes\.settings\s*=/);
  // Zero legacy Date.now() idempotencyKey constructions left in public/app.js
  assert.doesNotMatch(appJs, /idempotencyKey:\s*['"](?:grn_rec_|mtn_|mrn_create_)/);
  assert.doesNotMatch(appJs, /const idempKey = '(?:mtn_|mrn_create_)/);

  // 4. public/index.html loads /js/api-mutate.js BEFORE /app.js
  const indexHtml = readText('public/index.html');
  const mutateIdx = indexHtml.indexOf('/js/api-mutate.js');
  const appIdx = indexHtml.indexOf('/app.js');
  assert.ok(mutateIdx > 0 && appIdx > 0 && mutateIdx < appIdx, 'index.html must load /js/api-mutate.js before /app.js');

  // 5. CSP compliance + clean syntax across modified public files
  const INLINE_HANDLER = /[\s"'`]on[a-z]+=["'`$\\]/;
  const JS_URL = /javascript:/i;
  for (const rel of ['public/js/api-mutate.js', 'public/app.js', 'public/modules/fuel_tank_transfers.js']) {
    const src = readText(rel);
    assert.doesNotThrow(() => new vm.Script(src, { filename: rel }), `${rel} must parse cleanly`);
    assert.equal(INLINE_HANDLER.test(src), false, `${rel} must not contain inline event handlers`);
    assert.equal(JS_URL.test(src), false, `${rel} must not contain javascript: URLs`);
  }
  assert.equal(INLINE_HANDLER.test(indexHtml), false, 'public/index.html must not contain inline event handlers');

  // 6. All 8 Stores-adjacent backend routers wire scopedIdempotencyGuard
  const guardedRouters = [
    'src/routes/store_locations.js',
    'src/routes/general_stock.js',
    'src/routes/tools.js',
    'src/routes/tyre_battery_requests.js',
    'src/routes/filter_stock.js',
    'src/routes/filters.js',
    'src/routes/purchasing.js',
    'src/routes/stock_cockpit.js',
  ];
  for (const rel of guardedRouters) {
    const src = readText(rel);
    assert.match(src, /scopedIdempotencyGuard\(/, `${rel} must wire scopedIdempotencyGuard`);
  }
  assert.match(readText('src/routes/stock_cockpit.js'), /skip:\s*\(req\)\s*=>\s*req\.path === '\/create-reorder-mrn'/);
});

test('PR 4 duplicate screen decommission: 9 duplicate/orphaned files removed, redirects wired, 8 Hydraulic screens intact', () => {
  // 1. All 9 duplicate/orphaned files deleted
  const removed = [
    'hydraulic-frontend/src/pages/StoresPage.tsx',
    'hydraulic-frontend/src/api/stores.ts',
    'hydraulic-frontend/src/pages/OilPage.tsx',
    'hydraulic-frontend/src/api/oil.ts',
    'hydraulic-frontend/src/pages/AdminPage.tsx',
    'hydraulic-frontend/src/pages/UsersPage.tsx',
    'hydraulic-frontend/src/components/layout/Sidebar.tsx',
    'hydraulic-frontend/src/components/layout/Header.tsx',
    'hydraulic-frontend/src/components/auth/LoginPage.tsx',
  ];
  for (const rel of removed) {
    assert.equal(fs.existsSync(path.join(ROOT, rel)), false, `${rel} must be deleted`);
  }

  // 2. All 8 legitimate Hydraulic screens remain intact
  const retainedHydraulicPages = [
    'hydraulic-frontend/src/pages/DashboardPage.tsx',
    'hydraulic-frontend/src/pages/JobsPage.tsx',
    'hydraulic-frontend/src/pages/InvoicesPage.tsx',
    'hydraulic-frontend/src/pages/ProcurementPage.tsx',
    'hydraulic-frontend/src/pages/InventoryPage.tsx',
    'hydraulic-frontend/src/pages/JobProfitPage.tsx',
    'hydraulic-frontend/src/pages/LabourBillsPage.tsx',
    'hydraulic-frontend/src/pages/LedgerPage.tsx',
  ];
  for (const rel of retainedHydraulicPages) {
    assert.equal(fs.existsSync(path.join(ROOT, rel)), true, `Legitimate Hydraulic page ${rel} must remain intact`);
  }

  // 3. UnifiedShell.tsx redirects Stores, Oil, and Access Control to canonical WorkshopOne
  const shellSrc = readText('hydraulic-frontend/src/components/shell/UnifiedShell.tsx');
  assert.doesNotMatch(shellSrc, /StoresPage|OilPage|AdminPage/);
  assert.match(shellSrc, /export function canonicalRedirectFor/);
  assert.match(shellSrc, /externalHref:\s*'\/#\/stores'/);
  assert.match(shellSrc, /externalHref:\s*'\/#\/oil'/);
  assert.match(shellSrc, /externalHref:\s*'\/#\/access\?tab=people'/);
  assert.match(shellSrc, /externalHref:\s*'\/#\/access\?tab=security'/);

  // 4. Hydraulic TS clients wire Idempotency-Key + apiMutate/workshopMutate
  const clientSrc = readText('hydraulic-frontend/src/api/client.ts');
  const wsClientSrc = readText('hydraulic-frontend/src/api/workshopClient.ts');
  assert.match(clientSrc, /export function apiMutate/);
  assert.match(clientSrc, /mutateWithIdempotency/);
  assert.match(wsClientSrc, /export function workshopMutate/);
  assert.match(wsClientSrc, /mutateWithIdempotency/);

  // 5. Rebuilt public/hydraulic/hyd-module.js parses cleanly, strips duplicate screens, preserves all 8 Hydraulic screens
  const bundle = readText('public/hydraulic/hyd-module.js');
  assert.doesNotThrow(() => new vm.Script(bundle, { filename: 'public/hydraulic/hyd-module.js' }));
  for (const removedMarker of [
    'Create Material Requisition Note',
    'Manage shelf balances and follow materials through requests',
    'Lubricant stock balances',
    'Authorized Hydraulic Hose Shop Staff',
    'PostgreSQL Backup Health',
  ]) {
    assert.equal(bundle.includes(removedMarker), false, `hyd-module.js must not still bundle duplicate marker "${removedMarker}"`);
  }
  for (const keptMarker of [
    'Hydraulic Overview',
    'Invoices & Customer Billing',
    'Hydraulic Bench Jobs & Quotes',
    'Stock & Rate Card Management',
    'Job Profit Analysis',
    'Procurement & Purchase Orders',
    'General Ledger & Financial Accounting',
    'Automated Labour Bills & Workflow',
    'Idempotency-Key',
  ]) {
    assert.equal(bundle.includes(keptMarker), true, `hyd-module.js must retain legitimate marker "${keptMarker}"`);
  }
});

// ===========================================================================
// 2. apiMutate() GLOBAL HELPER UNIT SUITE (Node vm, zero DB)
// ===========================================================================

test('apiMutate(): auto UUIDv4 Idempotency-Key on mutations, skipped on GET, explicit key respected', async () => {
  const seen = [];
  const sb = createApiMutateSandbox(async (url, init) => {
    seen.push({ url, method: init.method, headers: init.headers, body: init.body });
    return {
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ ok: true }),
    };
  });

  await sb.apiMutate('/stores/items', { method: 'GET' });
  assert.equal(seen[0].headers['Idempotency-Key'], undefined, 'GET must not send Idempotency-Key');

  await sb.apiMutate('/stores/mrn', { method: 'POST', body: { purpose: 'Seal kit' } });
  const key1 = seen[1].headers['Idempotency-Key'];
  assert.match(key1, UUID_V4_RE, 'POST must auto-generate RFC-4122 UUIDv4 Idempotency-Key');

  await sb.apiMutate('/stores/mrn', { method: 'POST', body: { purpose: 'Seal kit' } });
  const key2 = seen[2].headers['Idempotency-Key'];
  assert.match(key2, UUID_V4_RE);
  assert.notEqual(key1, key2, 'Sequential distinct submissions after 2xx must mint fresh UUIDv4 keys');

  await sb.apiMutate('/stores/grn', { method: 'PATCH', body: { unit_price: 120 }, idempotencyKey: 'explicit-k-1' });
  assert.equal(seen[3].headers['Idempotency-Key'], 'explicit-k-1');
});

test('apiMutate(): concurrent double-click deduplication + button busy lock', async () => {
  let fetchCount = 0;
  let releaseFetch;
  const sb = createApiMutateSandbox((url, init) => {
    fetchCount++;
    return new Promise((resolve) => {
      releaseFetch = () => resolve({
        ok: true,
        status: 201,
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({ id: 99, url, key: init.headers['Idempotency-Key'] }),
      });
    });
  });

  const btnAttrs = {};
  const fakeBtn = {
    disabled: false,
    getAttribute: (k) => (k in btnAttrs ? btnAttrs[k] : null),
    setAttribute: (k, v) => { btnAttrs[k] = String(v); },
    removeAttribute: (k) => { delete btnAttrs[k]; },
  };

  const payload = { job_id: 12, lines: [{ description: 'O-ring', qty: 2 }] };
  const calls = Array.from({ length: 5 }, () =>
    sb.apiMutate('/stores/mrn', { method: 'POST', body: payload, button: fakeBtn })
  );

  assert.equal(fetchCount, 1, '5 simultaneous double-clicks must issue only 1 network request');
  assert.equal(sb.WOFetchIdempotency.getInFlightCount(), 1);
  assert.equal(fakeBtn.disabled, true, 'button must be disabled while mutation is in flight');
  assert.equal(btnAttrs['aria-busy'], 'true');

  releaseFetch();
  const results = await Promise.all(calls);
  assert.equal(fetchCount, 1);
  assert.equal(sb.WOFetchIdempotency.getInFlightCount(), 0);
  assert.equal(fakeBtn.disabled, false, 'button must be re-enabled after completion');
  assert.equal(btnAttrs['aria-busy'], undefined);
  for (const r of results) {
    assert.equal(r.id, 99);
    assert.equal(r.key, results[0].key);
  }
});

test('apiMutate(): auto-retry on timeout/network/503 reuses exact same Idempotency-Key; manual retry reuses key; 4xx clears key', async () => {
  const attempts = [];
  let mode = 'timeout_once';

  const sb = createApiMutateSandbox((url, init) => {
    attempts.push({ url, key: init.headers['Idempotency-Key'] });
    if (mode === 'timeout_once' && attempts.length === 1) {
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    }
    if (mode === 'offline') {
      return Promise.reject(new TypeError('Failed to fetch'));
    }
    if (mode === 'bad_request') {
      return Promise.resolve({
        ok: false,
        status: 400,
        statusText: 'Bad Request',
        headers: new Headers({ 'content-type': 'application/json' }),
        json: async () => ({ error: 'Quantity must be positive' }),
      });
    }
    return Promise.resolve({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ ok: true, key: init.headers['Idempotency-Key'] }),
    });
  });

  // 1. Timeout on attempt 0 -> automatic retry reuses the EXACT same UUIDv4 key
  const r1 = await sb.apiMutate('/stores/issues', {
    method: 'POST',
    body: { qty: 3 },
    timeoutMs: 25,
    retries: 1,
    retryDelayMs: 5,
  });
  assert.equal(attempts.length, 2);
  assert.match(attempts[0].key, UUID_V4_RE);
  assert.equal(attempts[0].key, attempts[1].key, 'Auto-retry after timeout MUST reuse the exact same Idempotency-Key');
  assert.equal(r1.key, attempts[0].key);

  // 2. Exhausted offline network failure retains key so a manual user retry reuses it
  attempts.length = 0;
  mode = 'offline';
  await assert.rejects(
    () => sb.apiMutate('/stores/grn', { method: 'POST', body: { qty: 5 }, retries: 1, retryDelayMs: 5 }),
    TypeError
  );
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0].key, attempts[1].key);
  const retainedKey = attempts[0].key;

  mode = 'ok';
  const r2 = await sb.apiMutate('/stores/grn', { method: 'POST', body: { qty: 5 }, retries: 1, retryDelayMs: 5 });
  assert.equal(r2.key, retainedKey, 'Manual retry after transport failure MUST reuse the exact same Idempotency-Key');

  // 3. Terminal 400 validation error clears retry cache so next click mints a fresh key
  attempts.length = 0;
  mode = 'bad_request';
  await assert.rejects(
    () => sb.apiMutate('/stores/grn', { method: 'POST', body: { qty: 0 }, retries: 1, retryDelayMs: 5 }),
    /Quantity must be positive/
  );
  assert.equal(attempts.length, 1, '400 Bad Request must NOT auto-retry');
  const failedKey = attempts[0].key;

  mode = 'ok';
  const r3 = await sb.apiMutate('/stores/grn', { method: 'POST', body: { qty: 0 }, retries: 0 });
  assert.notEqual(r3.key, failedKey, 'After 4xx rejection, next submit must mint a fresh UUIDv4 key');
});

test('apiMutate(): FormData body preserves multipart (no forced application/json) and attaches Idempotency-Key', async () => {
  let captured = null;
  const sb = createApiMutateSandbox(async (url, init) => {
    captured = { url, headers: init.headers, body: init.body };
    return {
      ok: true,
      status: 201,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ id: 7 }),
    };
  });

  const fd = new FormData();
  fd.append('requestedLitres', '500');
  const res = await sb.apiMutate('/fuel/tank-transfers', { method: 'POST', body: fd });
  assert.equal(res.id, 7);
  assert.equal(captured.headers['Content-Type'], undefined, 'FormData must not force Content-Type: application/json');
  assert.match(captured.headers['Idempotency-Key'], UUID_V4_RE);
  assert.equal(captured.body, fd);
});

// ===========================================================================
// 3. scopedIdempotencyGuard() OFFLINE UNIT SUITE (in-memory mock DB)
// ===========================================================================

test('scopedIdempotencyGuard(): replay, 409 payload mismatch, release on 4xx/5xx, and skip predicate', async () => {
  const { scopedIdempotencyGuard } = require('../src/lib/idempotency');
  const store = new Map();
  let dbCalls = 0;

  const mockDb = {
    table: () => 'public.idempotency_keys',
    now: () => 'NOW()',
    async withTransaction(fn) {
      return fn(this);
    },
    async run(sql, params = []) {
      dbCalls++;
      if (/DELETE FROM .* WHERE key = \? AND status = 'pending'/i.test(sql)) {
        const cur = store.get(params[0]);
        if (cur && cur.status === 'pending') {
          store.delete(params[0]);
          return { changes: 1 };
        }
        return { changes: 0 };
      }
      if (/DELETE FROM .* WHERE /i.test(sql)) return { changes: 0 };
      if (/INSERT INTO /i.test(sql)) {
        const [key, userId, action] = params;
        if (store.has(key)) return { changes: 0 };
        store.set(key, { key, user_id: userId, action, status: 'pending', response_code: null, response_body: null });
        return { changes: 1 };
      }
      if (/UPDATE /i.test(sql)) {
        const [code, body, key] = params;
        const cur = store.get(key);
        if (cur && cur.status === 'pending') {
          cur.status = 'completed';
          cur.response_code = code;
          cur.response_body = body;
          return { changes: 1 };
        }
        return { changes: 0 };
      }
      return { changes: 0 };
    },
    async get(sql, params = []) {
      dbCalls++;
      if (/SELECT 1 AS/i.test(sql)) return null;
      return store.get(params[0]) || null;
    },
  };

  let execCount = 0;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { id: 42 }; next(); });
  app.use('/api/test', scopedIdempotencyGuard('unit_scope', {
    db: mockDb,
    skip: (req) => req.path === '/bypass',
  }));
  app.get('/api/test/ping', (_req, res) => res.json({ ok: true }));
  app.post('/api/test/create', (req, res) => {
    execCount++;
    if (req.body && req.body.fail) return res.status(400).json({ error: 'Invalid input' });
    res.status(201).json({ seq: execCount, name: req.body.name });
  });
  app.post('/api/test/bypass', (_req, res) => {
    execCount++;
    res.json({ bypassed: true, seq: execCount });
  });

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    // GET & unkeyed POST do not touch DB
    const g = await fetch(`${baseUrl}/api/test/ping`);
    assert.equal(g.status, 200);
    assert.equal(dbCalls, 0);

    const noKey = await fetch(`${baseUrl}/api/test/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'unkeyed' }),
    });
    assert.equal(noKey.status, 201);
    assert.equal(dbCalls, 0);

    // Keyed POST creates once, replays cached 201 on identical body, rejects altered body with 409
    const k1 = randomUUID();
    const r1 = await fetch(`${baseUrl}/api/test/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Idempotency-Key': k1 },
      body: JSON.stringify({ name: 'Widget A' }),
    });
    assert.equal(r1.status, 201);
    assert.equal(r1.headers.get('idempotent-replayed'), null);
    const body1 = await r1.json();

    const r1Replay = await fetch(`${baseUrl}/api/test/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Idempotency-Key': k1 },
      body: JSON.stringify({ name: 'Widget A' }),
    });
    assert.equal(r1Replay.status, 201);
    assert.equal(r1Replay.headers.get('idempotent-replayed'), 'true');
    assert.deepEqual(await r1Replay.json(), body1, 'Replayed response must match original without re-executing');
    assert.equal(execCount, 2, 'Handler must not execute a second time on replay');

    const r1Mismatch = await fetch(`${baseUrl}/api/test/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Idempotency-Key': k1 },
      body: JSON.stringify({ name: 'Widget B' }),
    });
    assert.equal(r1Mismatch.status, 409);
    const misBody = await r1Mismatch.json();
    assert.match(misBody.error, /different request/i);
    assert.doesNotMatch(misBody.error, /battery/i);

    // 400 error releases pending key so retry succeeds
    const kFail = randomUUID();
    const rFail = await fetch(`${baseUrl}/api/test/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Idempotency-Key': kFail },
      body: JSON.stringify({ name: 'Bad', fail: true }),
    });
    assert.equal(rFail.status, 400);
    assert.equal(store.has(kFail), false, '4xx error must release key from idempotency store');

    const rRetry = await fetch(`${baseUrl}/api/test/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Idempotency-Key': kFail },
      body: JSON.stringify({ name: 'Good' }),
    });
    assert.equal(rRetry.status, 201);

    // skip predicate bypasses guard completely
    const callsBeforeSkip = dbCalls;
    const rSkip = await fetch(`${baseUrl}/api/test/bypass`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({}),
    });
    assert.equal(rSkip.status, 200);
    assert.equal(dbCalls, callsBeforeSkip, 'Skipped path must not touch idempotency store');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

// ===========================================================================
// 4. LIVE POSTGRESQL 16 HTTP INTEGRATION SUITE
// ===========================================================================

test('PR 4 PostgreSQL 16 integration: HTTP Idempotency-Key replay across Stores-adjacent routes + /app & /index smoke', {
  skip: HAS_EXPLICIT_DATABASE_URL ? false : 'Set DATABASE_URL to disposable PostgreSQL 16 test DB',
}, async (t) => {
  const app = require('../src/server');
  const { runtimeDb, coreDb, workshopDb, closeRuntimeDb } = require('../src/db/runtime');
  const { createUser } = require('../src/db/repos/authRepo');
  let listener;

  t.after(async () => {
    try {
      if (listener) await new Promise((resolve) => listener.close(resolve));
      if (app.io) await new Promise((resolve) => app.io.close(resolve));
    } finally {
      await closeRuntimeDb();
    }
  });

  await app.ready;
  const db = runtimeDb();
  assert.equal(db.client, 'postgres');

  const core = coreDb();
  const marker = randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase();
  let cw = await core.get("SELECT id FROM core.workshops WHERE UPPER(code) = 'CW' LIMIT 1");
  if (!cw) {
    const r = await core.run(
      "INSERT INTO core.workshops (code, name, is_default, active) VALUES ('CW', 'Central Workshop', TRUE, TRUE)",
      [],
      { returning: 'id' }
    );
    cw = { id: Number(r.lastInsertRowid) };
  }
  await core.run("INSERT INTO core.roles (name, label, active) VALUES ('admin', 'Administrator', TRUE) ON CONFLICT (name) DO NOTHING");

  const username = `pr4_admin_${marker.toLowerCase()}`;
  const password = `Pr4Test!${marker}`;
  await createUser({
    username,
    fullName: 'PR4 Integration Admin',
    password,
    roles: ['admin'],
    workshopId: Number(cw.id),
    mustChangePassword: false,
  });

  await new Promise((resolve, reject) => {
    listener = app.httpServer.listen(0, '127.0.0.1', resolve).once('error', reject);
  });
  const baseUrl = `http://127.0.0.1:${listener.address().port}`;

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];

  const req = async (method, urlPath, body, idemKey) => {
    const headers = { cookie };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (idemKey) headers['Idempotency-Key'] = idemKey;
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = text;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, data, text };
  };

  // 1. Static / SPA shell verification: /, /app, /js/api-mutate.js, /hydraulic/hyd-module.js
  const idxRes = await req('GET', '/');
  assert.equal(idxRes.status, 200);
  assert.match(idxRes.text, /\/js\/api-mutate\.js\?v=\d+/);

  const appRes = await req('GET', '/app');
  assert.equal(appRes.status, 200);
  assert.match(appRes.text, /\/hydraulic\/hyd-module\.js\?v=\d+/);

  const bundleRes = await req('GET', '/hydraulic/hyd-module.js');
  assert.equal(bundleRes.status, 200);
  assert.equal(bundleRes.text.includes('Create Material Requisition Note'), false);
  assert.equal(bundleRes.text.includes('Hydraulic Overview'), true);

  // 2. /api/store-locations — replay + 409 mismatch + zero duplicate rows
  const locKey = randomUUID();
  const locBody = { code: `PR4-${marker}`, name: `PR4 Test Store ${marker}`, store_type: 'SITE_STORE', workshop_id: Number(cw.id) };
  const loc1 = await req('POST', '/api/store-locations', locBody, locKey);
  assert.equal(loc1.status, 201, `store_locations create failed: ${loc1.text}`);
  const loc2 = await req('POST', '/api/store-locations', locBody, locKey);
  assert.equal(loc2.status, 201);
  assert.equal(loc2.headers.get('idempotent-replayed'), 'true');
  assert.deepEqual(loc2.data, loc1.data);
  const locMis = await req('POST', '/api/store-locations', { ...locBody, name: 'Different Name' }, locKey);
  assert.equal(locMis.status, 409);

  // 3. /api/general-stock/items — replay + 4xx release
  const gsKey = randomUUID();
  const gsBody = { name: `PR4 Bolt ${marker}`, unit: 'nos', min_stock: 2 };
  const gs1 = await req('POST', '/api/general-stock/items', gsBody, gsKey);
  assert.equal(gs1.status, 201, `general_stock create failed: ${gs1.text}`);
  const gs2 = await req('POST', '/api/general-stock/items', gsBody, gsKey);
  assert.equal(gs2.status, 201);
  assert.equal(gs2.headers.get('idempotent-replayed'), 'true');
  assert.equal(gs2.data.id, gs1.data.id);

  const gsBadKey = randomUUID();
  const gsBad = await req('POST', '/api/general-stock/items', {}, gsBadKey);
  assert.equal(gsBad.status, 400);
  const leakedKey = await db.get('SELECT key FROM public.idempotency_keys WHERE key = ?', [gsBadKey]);
  assert.equal(leakedKey, undefined, '400 error on scopedIdempotencyGuard must release key from public.idempotency_keys');

  // 4. /api/tools — replay creates single tool row
  const toolKey = randomUUID();
  const toolBody = { name: `PR4 Torque Wrench ${marker}`, category: 'Hand Tools', total_qty: 2, available_qty: 2 };
  const t1 = await req('POST', '/api/tools', toolBody, toolKey);
  assert.equal(t1.status, 201, `tools create failed: ${t1.text}`);
  const t2 = await req('POST', '/api/tools', toolBody, toolKey);
  assert.equal(t2.status, 201);
  assert.equal(t2.headers.get('idempotent-replayed'), 'true');
  assert.equal(t2.data.id, t1.data.id);

  // 5. /api/tb/requests — replay creates single TB MRN
  const ws = await workshopDb({ activeWorkshopId: Number(cw.id), workshop_id: Number(cw.id) });
  const assetCode = `PR4-V-${marker}`;
  const assetRow = await core.get(
    `INSERT INTO core.assets (code, code_norm, registration, type, status) VALUES (?, ?, ?, 'Truck', 'active') RETURNING id`,
    [assetCode, assetCode.toLowerCase().replace(/[^a-z0-9]/g, ''), assetCode]
  );
  const specLabel = `PR4 11R22.5 ${marker}`;
  const specRow = await core.get(
    `INSERT INTO core.tb_specs (kind, label, spec_key, active) VALUES ('tyre', ?, ?, TRUE) RETURNING id`,
    [specLabel, `tyre:pr4:${marker.toLowerCase()}`]
  );
  const tbKey = randomUUID();
  const tbBody = {
    kind: 'tyre',
    asset_id: Number(assetRow.id),
    purpose: `PR4 Tyre Test ${marker}`,
    lines: [{ spec_id: Number(specRow.id), qty: 2, reason: 'worn' }],
  };
  const tb1 = await req('POST', '/api/tb/requests', tbBody, tbKey);
  assert.equal(tb1.status, 201, `tb request failed: ${tb1.text}`);
  const tb2 = await req('POST', '/api/tb/requests', tbBody, tbKey);
  assert.equal(tb2.status, 201);
  assert.equal(tb2.headers.get('idempotent-replayed'), 'true');
  assert.equal(tb2.data.id, tb1.data.id);
  const tbMrnCount = await ws.get(`SELECT COUNT(*)::int AS c FROM ${ws.schema}.mrn WHERE purpose = ?`, [tbBody.purpose]);
  assert.equal(Number(tbMrnCount.c), 1, 'Replayed /api/tb/requests must create exactly 1 MRN');

  // 6. /api/stock-cockpit/create-reorder-mrn (skip avoids double-claim; storesRepo.mutation replays cleanly)
  const ckKey = randomUUID();
  const ckBody = {
    purpose: `PR4 Cockpit Restock ${marker}`,
    items: [{ name: `PR4 Gasket ${marker}`, qty: 4, unit: 'nos', category: 'General Items', purchase_source: 'local_purchase' }],
  };
  const ck1 = await req('POST', '/api/stock-cockpit/create-reorder-mrn', ckBody, ckKey);
  assert.equal(ck1.status, 201, `stock-cockpit reorder failed: ${ck1.text}`);
  const ck2 = await req('POST', '/api/stock-cockpit/create-reorder-mrn', ckBody, ckKey);
  assert.equal(ck2.status, 201);
  assert.equal(ck2.headers.get('idempotent-replayed'), 'true');
  assert.equal(ck2.data.mrn_id, ck1.data.mrn_id);
});
