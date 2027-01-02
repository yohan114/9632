'use strict';

/**
 * PR 5B Fuel Tank & Hire Billing Integrity Test Suite (`fix/fuel-and-hire-billing-integrity`)
 *
 * Part A (Offline Unit & Static Guardrails — zero DB required, runs in `test:unit` & `npm test`):
 *   1. Static guardrails: package.json registration, zero new migrations beyond 009,
 *      zero GREATEST(0, ...) tank balance clamping in async_operations.js, FOR UPDATE locking,
 *      scopedIdempotencyGuard on hire_billing.js, SLST date hygiene.
 *   2. Offline unit: stockOperations.deductStock throws 409 (INSUFFICIENT_TANK_BALANCE) without
 *      clamping to 0; lockTanksOrdered locks tank IDs in deterministic ascending order.
 *   3. Offline unit: slstToday & slstTimestamp preserve Asia/Colombo (UTC+05:30) calendar dates
 *      across midnight boundary (18:30Z -> next day SLST) identically under TZ=UTC and TZ=Asia/Colombo.
 *   4. Offline unit: fuel_tanks.js enforces assertTankInScope (403) on GET /:id, POST /,
 *      POST /opening-stock, POST /:id/dip, and POST /:id/refill for out-of-scope tanks/sites.
 *
 * Part B (Live PostgreSQL 16 Integration — gated on DATABASE_URL):
 *   5. Fuel tank insufficient balance rejects with 409 (no GREATEST(0,...) clamping) on both
 *      POST /api/fuel/issues and POST /api/fuel/tank-transfers/:id/dispatch.
 *   6. Concurrent fuel issue race:
 *      - 2 simultaneous HTTP POST /api/fuel/issues for the same approved request -> 1x 201, 1x 409.
 *      - 2 simultaneous direct recordIssue calls against a 60 L tank (2x 40 L) -> 1 succeeds (20 L left),
 *        1 rejects with 409 (INSUFFICIENT_TANK_BALANCE), proving PostgreSQL row-level FOR UPDATE.
 *   7. Live PG assertTankInScope 403 isolation across fuel_tanks routes.
 *   8. Hire billing scopedIdempotencyGuard replay (Idempotent-Replayed: true) & 409 mismatch.
 *   9. Duplicate active (asset_id, period_key) 409 guard (sequential + concurrent Promise.all),
 *      plus clean re-billing once prior bill is VOID.
 *  10. fleet_billing_period_locks 409 enforcement across bill generate, revise, finalise,
 *      finalise-site, draft payment, and smart-bill-rebuilder approve, plus unlock recovery.
 *  11. Asia/Colombo calendar date preservation on fuel issues, financial events, and finalized bills.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const express = require('express');

const ROOT = path.join(__dirname, '..');
const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

async function startExpress(app) {
  const server = http.createServer(app);
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function reqHttp(baseUrl, method, urlPath, { body, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = text;
  try { data = JSON.parse(text); } catch (_) {}
  return { status: res.status, headers: res.headers, data, text };
}

function reloadWithMocks(targetRelPath, mocks, alsoClear = []) {
  const targetAbs = require.resolve(targetRelPath);
  const saved = new Map();
  const clearOne = (abs) => {
    if (!saved.has(abs)) saved.set(abs, require.cache[abs]);
    delete require.cache[abs];
  };
  clearOne(targetAbs);
  for (const rel of alsoClear) clearOne(require.resolve(rel));

  for (const [rel, exp] of Object.entries(mocks)) {
    const abs = require.resolve(rel);
    if (!saved.has(abs)) saved.set(abs, require.cache[abs]);
    require.cache[abs] = { id: abs, filename: abs, loaded: true, exports: exp };
  }

  let loaded;
  const restore = () => {
    for (const [abs, entry] of saved.entries()) {
      if (entry) require.cache[abs] = entry;
      else delete require.cache[abs];
    }
  };
  try {
    loaded = require(targetAbs);
  } catch (err) {
    restore();
    throw err;
  }
  return { loaded, restore };
}

// ===========================================================================
// 1. Static & Packaging Guardrails (Zero DB)
// ===========================================================================

test('PR 5B static guardrails: scripts, zero migrations, no GREATEST clamping, FOR UPDATE, idempotency', () => {
  const pkg = JSON.parse(readText('package.json'));
  for (const scriptName of ['test', 'test:unit', 'test:pg']) {
    assert.match(
      String(pkg.scripts[scriptName] || ''),
      /test\/fuel_and_hire_billing_phase5b\.test\.js/,
      `package.json scripts.${scriptName} must register test/fuel_and_hire_billing_phase5b.test.js`
    );
  }

  const migFiles = fs.readdirSync(path.join(ROOT, 'src', 'db', 'pg_migrations'))
    .filter((f) => f.endsWith('.sql'))
    .sort();
  assert.equal(migFiles[migFiles.length - 1], '009_canonical_costing_constraints.sql', 'PR 5B keeps zero new schema migrations');

  const asyncOps = readText('src/lib/fuel/async_operations.js');
  assert.doesNotMatch(asyncOps, /GREATEST\s*\(\s*0\s*,\s*current_litres/i, 'deductStock must never silently clamp tank balance to 0');
  assert.match(asyncOps, /INSUFFICIENT_TANK_BALANCE/);
  assert.match(asyncOps, /FROM fuel_tanks WHERE id = \? FOR UPDATE/);
  assert.match(asyncOps, /FROM fuel_tank_transfers WHERE id = \? FOR UPDATE/);
  assert.match(asyncOps, /function lockTanksOrdered/);

  const asyncIssue = readText('src/lib/fuel/async_issue.js');
  assert.match(asyncIssue, /FROM fuel_requests WHERE id = \? FOR UPDATE/);
  assert.match(asyncIssue, /FROM fuel_issues WHERE id = \? FOR UPDATE/);
  assert.doesNotMatch(asyncIssue, /new Date\(\)\.toISOString\(\)\.slice\(0,\s*(?:10|19)\)/);

  const hireRoute = readText('src/routes/hire_billing.js');
  assert.match(hireRoute, /scopedIdempotencyGuard\(['"]hire_billing['"]\)/);

  const hirePg = readText('src/db/repos/hireBillingPostgres.js');
  assert.match(hirePg, /FROM core\.fleet_bills WHERE id = \$1 FOR UPDATE/);
  assert.match(hirePg, /DUPLICATE_ACTIVE_BILL/);
  assert.match(hirePg, /PERIOD_LOCKED/);
  assert.match(hirePg, /pg_advisory_xact_lock/);

  const rebuilderPg = readText('src/db/repos/smartBillRebuilderPostgres.js');
  assert.match(rebuilderPg, /fleet_billing_period_locks/);
  assert.match(rebuilderPg, /FOR UPDATE/);
});

// ===========================================================================
// 2. Offline Unit: stockOperations.deductStock & lockTanksOrdered
// ===========================================================================

test('stockOperations.deductStock rejects insufficient balance (409) without clamping, and lockTanksOrdered sorts IDs', async () => {
  const { stockOperations } = require('../src/lib/fuel/async_operations');
  const tanks = new Map([
    ['tank-a', { id: 'tank-a', code: 'TK-A', name: 'Site A Tank', current_litres: 40 }],
    ['tank-b', { id: 'tank-b', code: 'TK-B', name: 'Site B Tank', current_litres: 100 }],
  ]);
  const lockOrder = [];

  const mockRepo = {
    async get(sql, id) {
      if (/FROM fuel_tanks WHERE id = \? FOR UPDATE/i.test(sql)) {
        lockOrder.push(String(id));
        return tanks.get(String(id)) || null;
      }
      if (/FROM fuel_tanks WHERE id = \?/i.test(sql)) return tanks.get(String(id)) || null;
      return null;
    },
    async all() { return [...tanks.values()]; },
    async run(sql, val, id) {
      if (/UPDATE fuel_tanks/i.test(sql)) {
        const t = tanks.get(String(id));
        if (t) t.current_litres = Number(val);
        return { changes: 1 };
      }
      return { changes: 0 };
    },
    async tx(fn) { return fn(mockRepo); },
  };

  const stock = stockOperations(mockRepo, null);

  // Insufficient balance -> 409, balance stays 40 (NOT clamped to 0)
  await assert.rejects(
    () => stock.deductStock('tank-a', 55),
    (err) => {
      assert.equal(err.status, 409);
      assert.equal(err.data.code, 'INSUFFICIENT_TANK_BALANCE');
      assert.equal(err.data.availableLitres, 40);
      assert.equal(err.data.requestedLitres, 55);
      return true;
    }
  );
  assert.equal(tanks.get('tank-a').current_litres, 40);

  // Exact balance deduction succeeds to 0
  const after = await stock.deductStock('tank-a', 40);
  assert.equal(after, 0);
  assert.equal(tanks.get('tank-a').current_litres, 0);

  // Ordered locking prevents A->B / B->A deadlocks regardless of input order
  lockOrder.length = 0;
  await stock.lockTanksOrdered(['tank-b', 'tank-a', 'tank-b']);
  assert.deepEqual(lockOrder, ['tank-a', 'tank-b']);
});

// ===========================================================================
// 3. Offline Unit: Asia/Colombo Date Hygiene
// ===========================================================================

test('slstToday and slstTimestamp preserve Asia/Colombo (UTC+05:30) calendar dates across UTC midnight', () => {
  const { slstToday, slstTimestamp } = require('../src/lib/fuel/async_operations');
  const { slstDate10 } = require('../src/db/repos/siteSummaryPostgres');

  // 2026-12-30 18:29:59 UTC == 2026-12-30 23:59:59 Asia/Colombo
  const justBeforeMidnightSlst = new Date('2026-12-30T18:29:59Z');
  assert.equal(slstToday(justBeforeMidnightSlst), '2026-12-30');
  assert.equal(slstTimestamp(justBeforeMidnightSlst), '2026-12-30 23:59:59');

  // 2026-12-30 18:30:00 UTC == 2026-12-31 00:00:00 Asia/Colombo (next calendar day in SLST!)
  const midnightSlst = new Date('2026-12-30T18:30:00Z');
  assert.equal(slstToday(midnightSlst), '2026-12-31');
  assert.equal(slstTimestamp(midnightSlst), '2026-12-31 00:00:00');
  assert.equal(slstDate10(midnightSlst), '2026-12-31');

  // Plain YYYY-MM-DD strings must always stay verbatim
  assert.equal(slstDate10('2026-11-01'), '2026-11-01');
});

// ===========================================================================
// 4. Offline Unit: fuel_tanks.js assertTankInScope Tenancy Isolation
// ===========================================================================

test('fuel_tanks.js rejects out-of-scope tank reads and mutations with 403', async () => {
  const { scopeOperations } = require('../src/lib/fuel/async_operations');

  const tanks = new Map([
    ['tank-a', { id: 'tank-a', code: 'TK-A', name: 'Site A Tank', project_id: 10, current_litres: 500, active: true }],
    ['tank-b', { id: 'tank-b', code: 'TK-B', name: 'Site B Tank', project_id: 20, current_litres: 800, active: true }],
  ]);

  const fakeRepo = {
    async get(sql, ...params) {
      if (/FROM users WHERE id = \?/i.test(sql)) {
        return { project_id: 10, bulk_tank_id: 'tank-a', hide_stock: 0, fuel_role: 'SITE_OPERATOR' };
      }
      if (/FROM fuel_tanks WHERE id = \?/i.test(sql)) return tanks.get(String(params[0])) || null;
      if (/FROM fuel_tanks WHERE (?:UPPER\(code\) = UPPER\(\?\)|code = \?)/i.test(sql)) {
        return [...tanks.values()].find((t) => String(t.code).toUpperCase() === String(params[0]).toUpperCase()) || null;
      }
      return null;
    },
    async all(sql, ...params) {
      if (/FROM fuel_tanks WHERE project_id = \?/i.test(sql)) {
        return [...tanks.values()].filter((t) => Number(t.project_id) === Number(params[0]));
      }
      return [];
    },
    async run() { return { changes: 1 }; },
    async audit() {},
    fuelStock: {
      getAllTanks: async () => [...tanks.values()],
      getTank: async (id) => tanks.get(String(id)) || null,
      recordDip: async ({ tankId, dipLitres }) => ({ id: 'dip-1', tank_id: tankId, dip_litres: Number(dipLitres), variance_litres: 0 }),
      recordBulkDelivery: async ({ tankId, litres }) => ({ id: 'del-1', tank_id: tankId, litres: Number(litres), new_balance: 600 }),
      bulkSetOpeningStock: async (items) => ({ updated_count: items.length, results: [] }),
    },
  };
  fakeRepo.fuelScope = scopeOperations(fakeRepo);

  const mockFuelRepo = {
    requireFuelAccess: () => (_req, _res, next) => next(),
    read: (fn) => (req, res, next) => Promise.resolve(fn(req, res, fakeRepo)).catch(next),
    write: (_action, fn) => (req, res, next) => Promise.resolve(fn(req, res, fakeRepo)).catch(next),
  };

  const { loaded: fuelTanksRouter, restore } = reloadWithMocks('../src/routes/fuel_tanks', {
    '../src/db/repos/fuelRepo': mockFuelRepo,
  });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = {
      id: 77,
      roles: ['pump_operator'],
      project_id: 10,
      bulk_tank_id: 'tank-a',
      caps: ['fuel.tanks.view', 'fuel.tanks.manage', 'fuel.tanks.dip', 'fuel.tanks.refill'],
    };
    next();
  });
  app.use('/api/fuel/tanks', fuelTanksRouter);
  app.use(require('../src/lib/http').errorHandler);

  const srv = await startExpress(app);
  try {
    // Out-of-scope GET /:id -> 403
    assert.equal((await reqHttp(srv.baseUrl, 'GET', '/api/fuel/tanks/tank-b')).status, 403);
    // Out-of-scope POST / overwriting tank-b by code or id -> 403
    assert.equal((await reqHttp(srv.baseUrl, 'POST', '/api/fuel/tanks', { body: { code: 'TK-B', name: 'Hijacked' } })).status, 403);
    assert.equal((await reqHttp(srv.baseUrl, 'POST', '/api/fuel/tanks', { body: { id: 'tank-b', code: 'TK-NEW', name: 'Hijacked' } })).status, 403);
    // Out-of-scope POST / creating tank under project 20 -> 403
    assert.equal((await reqHttp(srv.baseUrl, 'POST', '/api/fuel/tanks', { body: { code: 'TK-OTHER', name: 'Other Site', projectId: 20 } })).status, 403);
    // Out-of-scope POST /opening-stock -> 403
    assert.equal((await reqHttp(srv.baseUrl, 'POST', '/api/fuel/tanks/opening-stock', { body: { items: [{ tankId: 'tank-b', openingLitres: 999 }] } })).status, 403);
    // Out-of-scope dip & refill -> 403
    assert.equal((await reqHttp(srv.baseUrl, 'POST', '/api/fuel/tanks/tank-b/dip', { body: { dipLitres: 100 } })).status, 403);
    assert.equal((await reqHttp(srv.baseUrl, 'POST', '/api/fuel/tanks/tank-b/refill', { body: { litres: 100 } })).status, 403);

    // In-scope tank-a succeeds
    const own = await reqHttp(srv.baseUrl, 'GET', '/api/fuel/tanks/tank-a');
    assert.equal(own.status, 200, own.text);
    assert.equal(own.data.tank.id, 'tank-a');
  } finally {
    await srv.close();
    restore();
  }
});

// ===========================================================================
// 5-11. Live PostgreSQL 16 Integration Suite (Gated on DATABASE_URL)
// ===========================================================================

test('PR 5B live PostgreSQL 16 integration: fuel tank integrity, FOR UPDATE races, tenancy, hire billing idempotency/locks/duplicates/dates', {
  skip: process.env.DATABASE_URL ? false : 'Set DATABASE_URL to disposable PostgreSQL 16 test DB',
}, async (t) => {
  const { runtimeDb, coreDb, closeRuntimeDb } = require('../src/db/runtime');
  const { migratePostgres } = require('../src/db/postgres_migrate');
  const { errorHandler } = require('../src/lib/http');
  const { slstToday } = require('../src/lib/fuel/async_operations');
  const fuelRepo = require('../src/db/repos/fuelRepo');

  const db = runtimeDb();
  assert.match((await db.get('SHOW server_version')).server_version, /^16\./);
  await migratePostgres(db);

  const core = coreDb();
  const marker = randomUUID().replace(/-/g, '').slice(0, 10);
  const insertId = async (sql, ...args) => Number((await core.run(sql, args, { returning: 'id' })).lastInsertRowid);

  // Ensure CW workshop exists
  let cw = await core.get("SELECT id FROM core.workshops WHERE UPPER(code) = 'CW' LIMIT 1");
  if (!cw) {
    cw = { id: await insertId("INSERT INTO core.workshops (code, name, is_default, active) VALUES ('CW', 'Central Workshop', TRUE, TRUE)") };
  }

  // Create test projects, assets, tanks, and users
  const projAId = await insertId('INSERT INTO core.projects (code, name, active) VALUES (?, ?, TRUE)', `P5BA-${marker}`, `Phase5B Site A ${marker}`);
  const projBId = await insertId('INSERT INTO core.projects (code, name, active) VALUES (?, ?, TRUE)', `P5BB-${marker}`, `Phase5B Site B ${marker}`);

  const tankA = `p5b-tka-${marker}`;
  const tankB = `p5b-tkb-${marker}`;
  const tankRace = `p5b-tkr-${marker}`;
  await core.run(
    `INSERT INTO core.fuel_tanks (id, code, name, tank_type, fuel_type, capacity_litres, current_litres, project_id, active)
     VALUES (?, ?, ?, 'FIXED', 'AUTO_DIESEL', 5000, 50, ?, TRUE)`,
    [tankA, `TKA-${marker}`, `Phase5B Tank A ${marker}`, projAId]
  );
  await core.run(
    `INSERT INTO core.fuel_tanks (id, code, name, tank_type, fuel_type, capacity_litres, current_litres, project_id, active)
     VALUES (?, ?, ?, 'FIXED', 'AUTO_DIESEL', 5000, 500, ?, TRUE)`,
    [tankB, `TKB-${marker}`, `Phase5B Tank B ${marker}`, projBId]
  );
  await core.run(
    `INSERT INTO core.fuel_tanks (id, code, name, tank_type, fuel_type, capacity_litres, current_litres, project_id, active)
     VALUES (?, ?, ?, 'FIXED', 'AUTO_DIESEL', 5000, 100, ?, TRUE)`,
    [tankRace, `TKR-${marker}`, `Phase5B Race Tank ${marker}`, projAId]
  );

  const asset1Code = `P5B-V1-${marker.toUpperCase()}`;
  const asset2Code = `P5B-V2-${marker.toUpperCase()}`;
  const asset3Code = `P5B-V3-${marker.toUpperCase()}`;
  const asset1Id = await insertId(
    "INSERT INTO core.assets (code, code_norm, registration, type, status, current_project_id) VALUES (?, ?, ?, 'Excavator', 'active', ?)",
    asset1Code, asset1Code.replace(/[^A-Z0-9]/g, ''), asset1Code, projAId
  );
  const asset2Id = await insertId(
    "INSERT INTO core.assets (code, code_norm, registration, type, status, current_project_id) VALUES (?, ?, ?, 'Excavator', 'active', ?)",
    asset2Code, asset2Code.replace(/[^A-Z0-9]/g, ''), asset2Code, projAId
  );
  const asset3Id = await insertId(
    "INSERT INTO core.assets (code, code_norm, registration, type, status, current_project_id) VALUES (?, ?, ?, 'Excavator', 'active', ?)",
    asset3Code, asset3Code.replace(/[^A-Z0-9]/g, ''), asset3Code, projAId
  );

  const adminId = await insertId(
    'INSERT INTO core.users (username, password_hash, full_name, active, workshop_id) VALUES (?, ?, ?, TRUE, ?)',
    `p5b_adm_${marker}`, 'not-a-login-hash', 'Phase5B Admin', Number(cw.id)
  );
  const scopedUserId = await insertId(
    "INSERT INTO core.users (username, password_hash, full_name, active, workshop_id, project_id, bulk_tank_id, fuel_role) VALUES (?, ?, ?, TRUE, ?, ?, ?, 'SITE_OPERATOR')",
    `p5b_op_${marker}`, 'not-a-login-hash', 'Phase5B Scoped Op', Number(cw.id), projAId, tankA
  );

  const users = {
    admin: {
      id: adminId,
      username: `p5b_adm_${marker}`,
      roles: ['admin'],
      workshop_id: Number(cw.id),
      workshop_ids: [Number(cw.id)],
      activeWorkshopId: Number(cw.id),
      isAllSitesMode: true,
      caps: require('../src/lib/capabilities').CAP_KEYS.slice(),
      permissions: Object.fromEntries(require('../src/lib/permissions').MODULE_KEYS.map((k) => [k, 'full'])),
    },
    scoped: {
      id: scopedUserId,
      username: `p5b_op_${marker}`,
      roles: ['pump_operator'],
      workshop_id: Number(cw.id),
      workshop_ids: [Number(cw.id)],
      activeWorkshopId: Number(cw.id),
      project_id: projAId,
      bulk_tank_id: tankA,
      fuel_role: 'SITE_OPERATOR',
      caps: ['fuel.view', 'fuel.console.view', 'fuel.tanks.view', 'fuel.tanks.manage', 'fuel.tanks.dip', 'fuel.tanks.refill'],
      permissions: { fuel: 'full', fuel_tanks: 'full' },
    },
  };

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.user = users[req.headers['x-test-user'] || 'admin'];
    next();
  });
  app.use('/api/fuel/tanks', require('../src/routes/fuel_tanks'));
  app.use('/api/fuel', require('../src/routes/fuel'));
  app.use('/api/hire', require('../src/routes/hire_billing'));
  app.use(errorHandler);

  const srv = await startExpress(app);
  t.after(async () => {
    try { await srv.close(); }
    finally { await closeRuntimeDb(); }
  });

  const makeApprovedReq = async ({ assetId, assetCode, tankId, litres, meter = 1000, date = '2026-11-01' }) => {
    const reqId = `fr-p5b-${randomUUID().slice(0, 10)}`;
    const reqNo = `FR-P5B-${randomUUID().slice(0, 8).toUpperCase()}`;
    await core.run(
      `INSERT INTO core.fuel_requests
        (id, request_no, asset_id, asset_code, fuel_type, requested_litres, approved_litres,
         source_mode, target_tank_id, project_id, meter_reading, meter_type, status, request_date, requested_by)
       VALUES (?, ?, ?, ?, 'AUTO_DIESEL', ?, ?, 'TANK', ?, ?, ?, 'HOURS', 'APPROVED', ?, ?)`,
      [reqId, reqNo, assetId, assetCode, litres, litres, tankId, projAId, meter, date, adminId]
    );
    return { reqId, reqNo };
  };

  // --- 5. Insufficient tank balance -> 409 (no GREATEST(0,...) clamping) ---
  await t.test('insufficient tank balance rejects fuel issue and tank transfer dispatch with 409 (no 0 clamping)', async () => {
    const { reqId } = await makeApprovedReq({ assetId: asset1Id, assetCode: asset1Code, tankId: tankA, litres: 80, meter: 1100 });
    const res = await reqHttp(srv.baseUrl, 'POST', '/api/fuel/issues', {
      body: { fuelRequestId: reqId, assetCode: asset1Code, litres: 80, sourceTankId: tankA, meterReading: 1100, issueDate: '2026-11-01' },
    });
    assert.equal(res.status, 409, res.text);
    assert.equal(res.data.code, 'INSUFFICIENT_TANK_BALANCE');

    const tankRow = await core.get('SELECT current_litres FROM core.fuel_tanks WHERE id = ?', [tankA]);
    assert.equal(Number(tankRow.current_litres), 50, 'Tank balance must stay untouched at 50 L, never clamped to 0');
    const reqRow = await core.get('SELECT status FROM core.fuel_requests WHERE id = ?', [reqId]);
    assert.equal(reqRow.status, 'APPROVED', 'Failed issue must leave fuel_requests APPROVED');
    const issueCnt = await core.get('SELECT COUNT(*)::int AS c FROM core.fuel_issues WHERE fuel_request_id = ?', [reqId]);
    assert.equal(Number(issueCnt.c), 0);

    // Tank transfer dispatch > 50 L from tankA -> 409
    const trId = `ftr-p5b-${randomUUID().slice(0, 8)}`;
    await core.run(
      `INSERT INTO core.fuel_tank_transfers
        (id, transfer_no, source_tank_id, dest_tank_id, source_project_id, dest_project_id,
         fuel_type, requested_litres, approved_litres, status, requested_by)
       VALUES (?, ?, ?, ?, ?, ?, 'AUTO_DIESEL', 80, 80, 'APPROVED', ?)`,
      [trId, `FTR-P5B-${marker}`, tankA, tankB, projAId, projBId, adminId]
    );
    const disp = await reqHttp(srv.baseUrl, 'POST', `/api/fuel/tank-transfers/${trId}/dispatch`, {
      body: { dispatchedLitres: 80 },
    });
    assert.equal(disp.status, 409, disp.text);
    assert.equal(disp.data.code, 'INSUFFICIENT_TANK_BALANCE');
    const tankAfter = await core.get('SELECT current_litres FROM core.fuel_tanks WHERE id = ?', [tankA]);
    assert.equal(Number(tankAfter.current_litres), 50);
    const trAfter = await core.get('SELECT status FROM core.fuel_tank_transfers WHERE id = ?', [trId]);
    assert.equal(trAfter.status, 'APPROVED');
  });

  // --- 6. Concurrent fuel issue races (FOR UPDATE on fuel_requests & fuel_tanks) ---
  await t.test('concurrent fuel issue race: same request double-issue blocked & parallel tank overdraft blocked by FOR UPDATE', async () => {
    // 6a. Two simultaneous HTTP POST /api/fuel/issues for the SAME approved fuel_request (40 L from 100 L tankRace)
    const { reqId } = await makeApprovedReq({ assetId: asset1Id, assetCode: asset1Code, tankId: tankRace, litres: 40, meter: 1200, date: '2026-11-01' });
    const [r1, r2] = await Promise.all([
      reqHttp(srv.baseUrl, 'POST', '/api/fuel/issues', {
        headers: { 'idempotency-key': randomUUID() },
        body: { fuelRequestId: reqId, assetCode: asset1Code, litres: 40, sourceTankId: tankRace, meterReading: 1200, issueDate: '2026-11-01' },
      }),
      reqHttp(srv.baseUrl, 'POST', '/api/fuel/issues', {
        headers: { 'idempotency-key': randomUUID() },
        body: { fuelRequestId: reqId, assetCode: asset1Code, litres: 40, sourceTankId: tankRace, meterReading: 1200, issueDate: '2026-11-01' },
      }),
    ]);
    assert.deepEqual([r1.status, r2.status].sort((a, b) => a - b), [201, 409], `Expected [201, 409], got [${r1.status}, ${r2.status}]`);

    const countSameReq = await core.get('SELECT COUNT(*)::int AS c FROM core.fuel_issues WHERE fuel_request_id = ?', [reqId]);
    assert.equal(Number(countSameReq.c), 1);
    const balAfter6a = await core.get('SELECT current_litres FROM core.fuel_tanks WHERE id = ?', [tankRace]);
    assert.equal(Number(balAfter6a.current_litres), 60);

    // 6b. Two simultaneous direct recordIssue calls (2 different requests x 40 L against remaining 60 L tankRace)
    //     Direct repo calls bypass the HTTP route advisory lock, proving row-level FOR UPDATE on core.fuel_tanks!
    const reqB1 = await makeApprovedReq({ assetId: asset2Id, assetCode: asset2Code, tankId: tankRace, litres: 40, meter: 2100, date: '2026-11-01' });
    const reqB2 = await makeApprovedReq({ assetId: asset3Id, assetCode: asset3Code, tankId: tankRace, litres: 40, meter: 3100, date: '2026-11-01' });

    const { stockOperations, priceOperations, vehicleOperations } = require('../src/lib/fuel/async_operations');
    const { issueOperations } = require('../src/lib/fuel/async_issue');
    const makeDirectIssueEngine = async () => {
      const r = await fuelRepo.forUser(users.admin);
      const prices = priceOperations(r);
      const stock = stockOperations(r, prices);
      const veh = vehicleOperations(r);
      return issueOperations(r, stock, veh, prices);
    };
    const [eng1, eng2] = await Promise.all([makeDirectIssueEngine(), makeDirectIssueEngine()]);
    const outcomes = await Promise.allSettled([
      eng1.recordIssue({ fuelRequestId: reqB1.reqId, assetCode: asset2Code, litres: 40, sourceTankId: tankRace, meterReading: 2100, issueDate: '2026-11-01' }, adminId),
      eng2.recordIssue({ fuelRequestId: reqB2.reqId, assetCode: asset3Code, litres: 40, sourceTankId: tankRace, meterReading: 3100, issueDate: '2026-11-01' }, adminId),
    ]);
    const fulfilled = outcomes.filter((o) => o.status === 'fulfilled');
    const rejected = outcomes.filter((o) => o.status === 'rejected');
    assert.equal(fulfilled.length, 1, `Exactly 1 concurrent 40L draw from 60L tank must succeed; outcomes=${JSON.stringify(outcomes)}`);
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].reason.status, 409);
    assert.equal(rejected[0].reason.data.code, 'INSUFFICIENT_TANK_BALANCE');

    const balAfter6b = await core.get('SELECT current_litres FROM core.fuel_tanks WHERE id = ?', [tankRace]);
    assert.equal(Number(balAfter6b.current_litres), 20, 'Tank must hold exact 20 L after 100 - 40 - 40');
  });

  // --- 7. Live PG assertTankInScope 403 isolation ---
  await t.test('live PG fuel_tanks routes enforce assertTankInScope (403 on out-of-scope tank, 200 on assigned tank)', async () => {
    const h = { 'x-test-user': 'scoped' };
    assert.equal((await reqHttp(srv.baseUrl, 'GET', `/api/fuel/tanks/${tankB}`, { headers: h })).status, 403);
    assert.equal((await reqHttp(srv.baseUrl, 'POST', '/api/fuel/tanks', { headers: h, body: { code: `TKB-${marker}`, name: 'Tampered' } })).status, 403);
    assert.equal((await reqHttp(srv.baseUrl, 'POST', `/api/fuel/tanks/${tankB}/dip`, { headers: h, body: { dipLitres: 100 } })).status, 403);
    assert.equal((await reqHttp(srv.baseUrl, 'POST', `/api/fuel/tanks/${tankB}/refill`, { headers: h, body: { litres: 100 } })).status, 403);
    assert.equal((await reqHttp(srv.baseUrl, 'POST', '/api/fuel/tanks/opening-stock', { headers: h, body: { items: [{ tankId: tankB, openingLitres: 100 }] } })).status, 403);

    const ownGet = await reqHttp(srv.baseUrl, 'GET', `/api/fuel/tanks/${tankA}`, { headers: h });
    assert.equal(ownGet.status, 200, ownGet.text);
    assert.equal(ownGet.data.tank.id, tankA);

    const ownDip = await reqHttp(srv.baseUrl, 'POST', `/api/fuel/tanks/${tankA}/dip`, { headers: h, body: { dipLitres: 50 } });
    assert.equal(ownDip.status, 200, ownDip.text);
  });

  // --- 8 & 9. Hire billing scopedIdempotencyGuard + duplicate (asset_id, period_key) 409 ---
  await t.test('hire billing scopedIdempotencyGuard replay/409 mismatch & duplicate active (asset_id, period_key) 409', async () => {
    const k1 = randomUUID();
    const billBody = {
      assetId: asset1Id,
      projectId: projAId,
      year: 2026,
      month: 9,
      billingMode: 'WET',
      rateBasis: 'HOURLY',
      rateCents: 750000,
      actualUnits: 120,
      minBillHours: 100,
    };

    const g1 = await reqHttp(srv.baseUrl, 'POST', '/api/hire/bills/generate', {
      headers: { 'idempotency-key': k1 },
      body: billBody,
    });
    assert.equal(g1.status, 201, g1.text);
    assert.equal(g1.headers.get('idempotent-replayed'), null);

    // Same key + same payload -> replay with Idempotent-Replayed: true
    const g1Replay = await reqHttp(srv.baseUrl, 'POST', '/api/hire/bills/generate', {
      headers: { 'idempotency-key': k1 },
      body: billBody,
    });
    assert.equal(g1Replay.status, 201, g1Replay.text);
    assert.equal(g1Replay.headers.get('idempotent-replayed'), 'true');
    assert.equal(g1Replay.data.id, g1.data.id);

    // Same key + altered payload -> 409 mismatch
    const g1Mismatch = await reqHttp(srv.baseUrl, 'POST', '/api/hire/bills/generate', {
      headers: { 'idempotency-key': k1 },
      body: { ...billBody, actualUnits: 150 },
    });
    assert.equal(g1Mismatch.status, 409, g1Mismatch.text);
    assert.match(g1Mismatch.data.error, /different request/i);

    // Different key + same (asset_id, period_key) -> 409 DUPLICATE_ACTIVE_BILL
    const dup = await reqHttp(srv.baseUrl, 'POST', '/api/hire/bills/generate', {
      headers: { 'idempotency-key': randomUUID() },
      body: billBody,
    });
    assert.equal(dup.status, 409, dup.text);
    assert.equal(dup.data.code, 'DUPLICATE_ACTIVE_BILL');

    // Concurrent generate for fresh (asset2Id, 2026-09) -> 1x 201, 1x 409
    const body2 = { ...billBody, assetId: asset2Id };
    const [c1, c2] = await Promise.all([
      reqHttp(srv.baseUrl, 'POST', '/api/hire/bills/generate', { headers: { 'idempotency-key': randomUUID() }, body: body2 }),
      reqHttp(srv.baseUrl, 'POST', '/api/hire/bills/generate', { headers: { 'idempotency-key': randomUUID() }, body: body2 }),
    ]);
    assert.deepEqual([c1.status, c2.status].sort((a, b) => a - b), [201, 409]);
    const cnt2 = await core.get(
      "SELECT COUNT(*)::int AS c FROM core.fleet_bills WHERE asset_id = ? AND period_key = '2026-09' AND status != 'VOID'",
      [asset2Id]
    );
    assert.equal(Number(cnt2.c), 1);

    // Voiding allows clean re-generation for the same (asset_id, period_key)
    await core.run("UPDATE core.fleet_bills SET status = 'VOID' WHERE id = ?", [g1.data.id]);
    const regen = await reqHttp(srv.baseUrl, 'POST', '/api/hire/bills/generate', {
      headers: { 'idempotency-key': randomUUID() },
      body: billBody,
    });
    assert.equal(regen.status, 201, regen.text);
    assert.notEqual(regen.data.id, g1.data.id);
  });

  // --- 10. fleet_billing_period_locks enforcement across all mutation paths ---
  await t.test('fleet_billing_period_locks enforces 409 across generate, revise, finalise, finalise-site, draft payment, and rebuilder', async () => {
    // Create draft bill in 2026-10 before locking
    const draftRes = await reqHttp(srv.baseUrl, 'POST', '/api/hire/bills/generate', {
      headers: { 'idempotency-key': randomUUID() },
      body: {
        assetId: asset1Id,
        projectId: projAId,
        year: 2026,
        month: 10,
        billingMode: 'WET',
        rateBasis: 'HOURLY',
        rateCents: 600000,
        actualUnits: 100,
        minBillHours: 100,
      },
    });
    assert.equal(draftRes.status, 201, draftRes.text);
    const draftBillId = draftRes.data.id;

    // Lock period 2026-10 for projAId
    const lockRes = await reqHttp(srv.baseUrl, 'POST', '/api/hire/period-locks', {
      body: { periodKey: '2026-10', projectId: projAId, locked: true, reason: 'Phase5B audit lock' },
    });
    assert.equal(lockRes.status, 200, lockRes.text);
    assert.equal(lockRes.data.locked, true);

    // 1. Generate new bill in locked period -> 409
    const genLocked = await reqHttp(srv.baseUrl, 'POST', '/api/hire/bills/generate', {
      body: { assetId: asset2Id, projectId: projAId, year: 2026, month: 10, rateCents: 600000, actualUnits: 80 },
    });
    assert.equal(genLocked.status, 409, genLocked.text);
    assert.equal(genLocked.data.periodLocked, true);

    // 2. Revise existing bill in locked period -> 409
    const revLocked = await reqHttp(srv.baseUrl, 'POST', `/api/hire/bills/${draftBillId}/revise`, {
      body: { actualUnits: 110, reason: 'Attempt edit during lock' },
    });
    assert.equal(revLocked.status, 409, revLocked.text);
    assert.equal(revLocked.data.periodLocked, true);

    // 3. Finalise existing bill in locked period -> 409
    const finLocked = await reqHttp(srv.baseUrl, 'POST', `/api/hire/bills/${draftBillId}/finalise`, { body: {} });
    assert.equal(finLocked.status, 409, finLocked.text);
    assert.equal(finLocked.data.periodLocked, true);

    // 4. Finalise-site in locked period -> 409
    const finSiteLocked = await reqHttp(srv.baseUrl, 'POST', '/api/hire/bills/finalise-site', {
      body: { periodKey: '2026-10', projectId: projAId },
    });
    assert.equal(finSiteLocked.status, 409, finSiteLocked.text);
    assert.equal(finSiteLocked.data.periodLocked, true);

    // 5. Payment attempting DRAFT -> ISSUED status change in locked period -> 409
    const payDraftLocked = await reqHttp(srv.baseUrl, 'POST', `/api/hire/bills/${draftBillId}/payments`, {
      body: { amountCents: 100000 },
    });
    assert.equal(payDraftLocked.status, 409, payDraftLocked.text);
    assert.equal(payDraftLocked.data.periodLocked, true);

    // 6. Smart Bill Rebuilder approve in locked period -> 409
    const rebuilderLocked = await reqHttp(srv.baseUrl, 'POST', `/api/hire/rebuilder/vehicle/${asset3Id}/approve`, {
      body: {
        year: 2026,
        months: [{ month: 10, project_id: projAId, proposed_billable_units: 80, unit_rate: 5000, fuel_litres: 200, fuel_cost_lkr: 70000 }],
      },
    });
    assert.equal(rebuilderLocked.status, 409, rebuilderLocked.text);
    assert.equal(rebuilderLocked.data.periodLocked, true);

    // Unlock period -> revise & finalise now succeed
    const unlockRes = await reqHttp(srv.baseUrl, 'POST', '/api/hire/period-locks', {
      body: { periodKey: '2026-10', projectId: projAId, locked: false, reason: 'Approved adjustment window' },
    });
    assert.equal(unlockRes.status, 200, unlockRes.text);
    assert.equal(unlockRes.data.locked, false);

    const revOk = await reqHttp(srv.baseUrl, 'POST', `/api/hire/bills/${draftBillId}/revise`, {
      body: { actualUnits: 115, reason: 'Post-unlock adjustment' },
    });
    assert.equal(revOk.status, 200, revOk.text);

    const finOk = await reqHttp(srv.baseUrl, 'POST', `/api/hire/bills/${draftBillId}/finalise`, { body: {} });
    assert.equal(finOk.status, 200, finOk.text);
    assert.equal(finOk.data.status, 'FINAL');

    // --- 11. Asia/Colombo calendar date preservation on live PG ---
    const finRow = await core.get('SELECT issued_date, period_start, period_end FROM core.fleet_bills WHERE id = ?', [draftBillId]);
    assert.equal(String(finRow.issued_date).slice(0, 10), slstToday());
    assert.equal(String(finRow.period_start), '2026-10-01');
    assert.equal(String(finRow.period_end), '2026-10-31');

    const issueRow = await core.get('SELECT id, issue_date FROM core.fuel_issues WHERE asset_id = ? ORDER BY id DESC LIMIT 1', [asset1Id]);
    assert.equal(String(issueRow.issue_date).slice(0, 10), '2026-11-01');
    const finEvent = await core.get(
      "SELECT business_date, year, month FROM core.fleet_financial_events WHERE source_id = ? AND event_type = 'COST_FUEL' LIMIT 1",
      [issueRow.id]
    );
    assert.equal(String(finEvent.business_date).slice(0, 10), '2026-11-01');
    assert.equal(Number(finEvent.year), 2026);
    assert.equal(Number(finEvent.month), 11);
  });
});
