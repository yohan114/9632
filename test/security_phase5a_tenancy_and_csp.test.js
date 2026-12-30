'use strict';

/**
 * PR 5A Security, Tenancy & CSP Hardening Test Suite (`fix/security-tenancy-and-csp`)
 *
 * Part A (Offline Unit & Static Guardrails — always runs in `npm run test:unit`, zero DB required):
 *   1. Static & packaging checks: package.json wiring, zero new migrations beyond 009,
 *      public/app-shell.html zero inline <script> + external /js/app-shell-boot.js,
 *      public/app.js un-nested X-Workshop-Id/X-Project-Id, reports.js zero inline onclick=,
 *      pdf_generator.js zero execFileSync, server.js uploadBase + path.sep + timingSafeEqual +
 *      MAINTENANCE_SECRET + memoized getBuildToken.
 *   2. context.activeContextMiddleware: rejects unauthorized X-Workshop-Id & ?workshop_id= with 403,
 *      permits authorized workshop_ids/storeLocations/isMainStore/workshops.all, ignores blank/all.
 *   3. jobcards.js mustOwn & actionJobRefusal & bulk-transition: blocks cross-workshop mutations (403),
 *      allows own workshop and admin.
 *   4. reports.js: GET /job/:id/costsheet enforces scope.jobRefusalAsync (403);
 *      ongoing-jobs.html & jobs-summary.html emit data-print + /js/dom-actions.js.
 *   5. hydraulic/lib/endpointAuthorization.js: POST /api/assets* requires journal.create;
 *      POST /api/labour-bills/:id/reject requires labourbill.approve.om OR labourbill.approve.ho.
 *   6. dual_auth.js & workshops.js: GET /dual-auth/pending capability gate;
 *      POST /dual-auth/users/:id/workshops assertCanManageUser + audit log;
 *      GET /workshops/mechanics & /:id/history requireModule('labour', 'view').
 *   7. vehicle_documents.js: GET /attachments/:id/download emits Content-Security-Policy: sandbox +
 *      X-Content-Type-Options: nosniff, enforces uploadDir containment & activeProjectId tenancy.
 *   8. tools.js: scrap certificate prints EDWARD & CHRISTIE (PVT) LTD. and blocks non-PNG/XSS signatures.
 *   9. pdf_generator.js: async execFile execution, non-blocking event loop, max-2 concurrency cap,
 *      and clean semaphore release on errors.
 *
 * Part B (Live PostgreSQL 16 HTTP Integration — gated on `DATABASE_URL`):
 *   - End-to-end forged X-Workshop-Id -> 403, authorized X-Workshop-Id -> 200,
 *     GET /app serves cache-busted /js/app-shell-boot.js with zero inline scripts,
 *     POST /api/system/maintenance-broadcast accepts MAINTENANCE_SECRET and rejects SESSION_SECRET.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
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

test('PR 5A static guardrails: scripts, zero migrations, CSP-clean HTML/JS, and server hardening', () => {
  const pkg = JSON.parse(readText('package.json'));
  for (const scriptName of ['test', 'test:unit', 'test:pg']) {
    assert.match(
      String(pkg.scripts[scriptName] || ''),
      /test\/security_phase5a_tenancy_and_csp\.test\.js/,
      `package.json scripts.${scriptName} must register test/security_phase5a_tenancy_and_csp.test.js`
    );
  }

  const migFiles = fs.readdirSync(path.join(ROOT, 'src', 'db', 'pg_migrations'))
    .filter((f) => f.endsWith('.sql'))
    .sort();
  assert.equal(migFiles[migFiles.length - 1], '009_canonical_costing_constraints.sql', 'PR 5A must add zero schema migrations');

  // public/app-shell.html: zero inline <script> blocks; loads external /js/app-shell-boot.js
  const appShellHtml = readText('public/app-shell.html');
  assert.match(appShellHtml, /<script\s+src="\/js\/app-shell-boot\.js"><\/script>/);
  assert.doesNotMatch(appShellHtml, /<script(?:\s[^>]*)?>\s*[^<\s]/i, 'app-shell.html must not contain inline scripts');

  // public/js/app-shell-boot.js parses cleanly and mounts UnifiedShell or shows fallback
  const bootSrc = readText('public/js/app-shell-boot.js');
  assert.doesNotThrow(() => new vm.Script(bootSrc, { filename: 'public/js/app-shell-boot.js' }));
  let mountedTarget = null;
  const fakeRoot = { textContent: '' };
  const sbOk = {
    window: { WOHydraulicApp: { mountUnified: (el) => { mountedTarget = el; } } },
    document: { getElementById: (id) => (id === 'wo-unified-root' ? fakeRoot : null) },
  };
  vm.runInNewContext(bootSrc, sbOk);
  assert.equal(mountedTarget, fakeRoot);

  const fallbackRoot = { textContent: '' };
  vm.runInNewContext(bootSrc, {
    window: {},
    document: { getElementById: (id) => (id === 'wo-unified-root' ? fallbackRoot : null) },
  });
  assert.match(fallbackRoot.textContent, /WorkshopOne shell unavailable/);

  // public/app.js sends X-Workshop-Id and X-Project-Id even without ME.storeLocationId
  const appJs = readText('public/app.js');
  assert.match(
    appJs,
    /if\s*\(\s*typeof ME !== 'undefined' && ME\s*\)\s*\{\s*if\s*\(ME\.storeLocationId\)\s*headers\['X-Store-Location-Id'\][\s\S]{0,180}if\s*\(ME\.activeWorkshopId\)\s*headers\['X-Workshop-Id'\][\s\S]{0,180}if\s*\(ME\.activeProjectId\)\s*headers\['X-Project-Id'\]/
  );

  // src/routes/reports.js: zero inline onclick="window.print()"
  const reportsSrc = readText('src/routes/reports.js');
  assert.doesNotMatch(reportsSrc, /onclick\s*=\s*["']window\.print\(\)["']/i);

  // src/lib/pdf_generator.js: async execFile, zero execFileSync
  const pdfSrc = readText('src/lib/pdf_generator.js');
  assert.doesNotMatch(pdfSrc, /\bexecFileSync\b/);
  assert.match(pdfSrc, /\bexecFile\b/);

  // src/server.js: + path.sep, crypto.timingSafeEqual, MAINTENANCE_SECRET, no SESSION_SECRET fallback, memoized build token, app-shell-boot.js versioning
  const serverSrc = readText('src/server.js');
  assert.match(serverSrc, /!fullPath\.startsWith\(uploadBase \+ path\.sep\)/);
  assert.match(serverSrc, /crypto\.timingSafeEqual/);
  assert.match(serverSrc, /process\.env\.MAINTENANCE_SECRET/);
  assert.doesNotMatch(serverSrc, /maintenance-broadcast[\s\S]{0,500}(?:process\.env\.SESSION_SECRET|config\.sessionSecret)/);
  assert.match(serverSrc, /memoizedProdBuildToken/);
  assert.match(serverSrc, /app-shell-boot\\\.js/);
});

// ===========================================================================
// 2. context.activeContextMiddleware: Workshop Tenancy Validation
// ===========================================================================

test('context.activeContextMiddleware rejects unauthorized X-Workshop-Id / ?workshop_id= with 403', () => {
  const { activeContextMiddleware } = require('../src/lib/context');

  function runMw({ headers = {}, query = {}, user }) {
    let statusCode = null;
    let jsonBody = null;
    let nextCalled = false;
    const req = { headers, query, user: user ? { ...user } : null };
    const res = {
      status(code) { statusCode = code; return this; },
      json(body) { jsonBody = body; return this; },
    };
    activeContextMiddleware(req, res, () => { nextCalled = true; });
    return { statusCode, jsonBody, nextCalled, req };
  }

  const ws1User = {
    id: 41,
    username: 'ws1_user',
    roles: ['workshop'],
    caps: ['jobs.view'],
    workshop_id: 1,
    workshop_ids: [1],
    storeLocations: [{ store_location_id: 2, store_type: 'MAIN_WORKSHOP_STORE', workshop_id: 1, can_view: 1, store_active: 1 }],
  };

  // Unauthorized header switch -> 403
  const r1 = runMw({ headers: { 'x-workshop-id': '2' }, user: ws1User });
  assert.equal(r1.nextCalled, false);
  assert.equal(r1.statusCode, 403);
  assert.equal(r1.jsonBody.code, 'FORBIDDEN_WORKSHOP_SCOPE');

  // Unauthorized query param switch -> 403
  const r2 = runMw({ query: { workshop_id: '2' }, user: ws1User });
  assert.equal(r2.nextCalled, false);
  assert.equal(r2.statusCode, 403);
  assert.equal(r2.jsonBody.code, 'FORBIDDEN_WORKSHOP_SCOPE');

  // Authorized switch (own workshop_ids) -> passes
  const r3 = runMw({ headers: { 'x-workshop-id': '1' }, user: ws1User });
  assert.equal(r3.nextCalled, true);
  assert.equal(r3.req.user.activeWorkshopId, 1);

  // Blank or 'all' query param (report filter) -> does not trigger 403
  const rBlank = runMw({ query: { workshop_id: '' }, user: ws1User });
  assert.equal(rBlank.nextCalled, true);
  assert.equal(rBlank.req.user.activeWorkshopId, 1);
  const rAll = runMw({ query: { workshop_id: 'all' }, user: ws1User });
  assert.equal(rAll.nextCalled, true);
  assert.equal(rAll.req.user.activeWorkshopId, 1);

  // Authorized via storeLocations workshop grant -> passes
  const multiStoreUser = {
    ...ws1User,
    storeLocations: [
      ...ws1User.storeLocations,
      { store_location_id: 6, store_type: 'SITE_WORKSHOP_STORE', workshop_id: 3, can_view: 1, store_active: 1 },
    ],
  };
  const rStore = runMw({ headers: { 'x-workshop-id': '3' }, user: multiStoreUser });
  assert.equal(rStore.nextCalled, true);
  assert.equal(rStore.req.user.activeWorkshopId, 3);

  // workshops.all capability -> passes
  const rCap = runMw({ headers: { 'x-workshop-id': '2' }, user: { ...ws1User, caps: ['workshops.all'] } });
  assert.equal(rCap.nextCalled, true);
  assert.equal(rCap.req.user.activeWorkshopId, 2);

  // admin role -> passes
  const rAdmin = runMw({ headers: { 'x-workshop-id': '2' }, user: { ...ws1User, roles: ['admin'] } });
  assert.equal(rAdmin.nextCalled, true);
  assert.equal(rAdmin.req.user.activeWorkshopId, 2);

  // main_storekeeper with active MAIN_STORE -> passes
  const rMain = runMw({
    headers: { 'x-workshop-id': '2' },
    user: {
      ...ws1User,
      roles: ['main_storekeeper'],
      storeLocations: [{ store_location_id: 1, store_type: 'MAIN_STORE', workshop_id: 1, can_view: 1, store_active: 1 }],
    },
  });
  assert.equal(rMain.nextCalled, true);
  assert.equal(rMain.req.user.activeWorkshopId, 2);
});

// ===========================================================================
// 3. jobcards.js mustOwn & actionJobRefusal & bulk-transition
// ===========================================================================

test('jobcards.js mustOwn & actionJobRefusal block cross-workshop mutations (403) and allow own workshop / admin', async () => {
  const jobsById = new Map([
    [101, { id: 101, job_no: '2026/12/R/101', workshop_id: 1, type: 'repair', status: 'IN_PROGRESS', asset_id: 10, description: 'CW Job' }],
    [202, { id: 202, job_no: '2026/12/R/202', workshop_id: 2, type: 'repair', status: 'IN_PROGRESS', asset_id: 20, description: 'MTR Job' }],
  ]);

  const fakeJobRepo = {
    client: 'postgres',
    schema: 'cw',
    forUpdate: '',
    now: () => 'CURRENT_TIMESTAMP',
    async get(sql, ...args) {
      if (/FROM job_cards/i.test(sql)) return jobsById.get(Number(args[0])) || null;
      return null;
    },
    async all() { return []; },
    async run() { return { changes: 1, lastInsertRowid: 1 }; },
    async audit() {},
    async tx(fn) { return fn(fakeJobRepo); },
    async mutation(_req, _action, work) { return work(fakeJobRepo); },
  };

  const { loaded: jobcardsRouter, restore } = reloadWithMocks('../src/routes/jobcards', {
    '../src/db/repos/jobCardsRepo': { forUser: async () => fakeJobRepo },
    '../src/lib/scope': {
      refusalAsync: async (what, wsId) => ({
        error: `This ${what} belongs to Workshop #${wsId}.`,
        other_workshop: { id: Number(wsId), name: `Workshop #${wsId}` },
      }),
      jobRefusalAsync: async () => null,
    },
  });

  const users = {
    ws1: {
      id: 7,
      username: 'ws1_op',
      roles: ['workshop'],
      workshop_id: 1,
      workshop_ids: [1],
      activeWorkshopId: 1,
      isAllSitesMode: false,
      caps: ['jobs.view', 'jobs.edit', 'jobs.dailywork', 'jobs.complete', 'jobs.start'],
    },
    admin: {
      id: 1,
      username: 'admin',
      roles: ['admin'],
      workshop_id: 1,
      workshop_ids: [1],
      activeWorkshopId: 1,
      isAllSitesMode: true,
      caps: ['jobs.view', 'jobs.edit', 'jobs.dailywork', 'jobs.complete'],
    },
  };

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = users[req.headers['x-test-user'] || 'ws1']; next(); });
  app.use('/api/jobcards', jobcardsRouter);
  app.use(require('../src/lib/http').errorHandler);

  const srv = await startExpress(app);
  try {
    // Cross-workshop transition blocked by mustOwn -> 403
    const rTrans = await reqHttp(srv.baseUrl, 'POST', '/api/jobcards/202/transition', {
      headers: { 'x-test-user': 'ws1' },
      body: { to: 'WORK_COMPLETE' },
    });
    assert.equal(rTrans.status, 403, rTrans.text);
    assert.match(rTrans.data.error, /Workshop #2/);

    // Cross-workshop PATCH blocked by mustOwn -> 403
    const rPatch = await reqHttp(srv.baseUrl, 'PATCH', '/api/jobcards/202', {
      headers: { 'x-test-user': 'ws1' },
      body: { description: 'Cross-workshop tamper' },
    });
    assert.equal(rPatch.status, 403, rPatch.text);

    // Cross-workshop daily-work blocked by mustOwn -> 403
    const rDw = await reqHttp(srv.baseUrl, 'POST', '/api/jobcards/202/daily-work', {
      headers: { 'x-test-user': 'ws1' },
      body: { description: 'Sneak hours', hours: 2 },
    });
    assert.equal(rDw.status, 403, rDw.text);

    // Cross-workshop bulk-transition blocked by actionJobRefusal
    const rBulk = await reqHttp(srv.baseUrl, 'POST', '/api/jobcards/bulk-transition', {
      headers: { 'x-test-user': 'ws1' },
      body: { ids: [202], to: 'WORK_COMPLETE' },
    });
    assert.equal(rBulk.status, 200, rBulk.text);
    assert.equal(rBulk.data.success_count, 0);
    assert.equal(rBulk.data.fail_count, 1);
    assert.match(rBulk.data.failed[0].error, /Workshop #2/);

    // Own-workshop no-op PATCH succeeds (passes mustOwn)
    const rOwn = await reqHttp(srv.baseUrl, 'PATCH', '/api/jobcards/101', {
      headers: { 'x-test-user': 'ws1' },
      body: {},
    });
    assert.equal(rOwn.status, 200, rOwn.text);

    // Admin PATCH on Workshop #2 card succeeds
    const rAdm = await reqHttp(srv.baseUrl, 'PATCH', '/api/jobcards/202', {
      headers: { 'x-test-user': 'admin' },
      body: {},
    });
    assert.equal(rAdm.status, 200, rAdm.text);
  } finally {
    await srv.close();
    restore();
  }
});

// ===========================================================================
// 4. reports.js: JSON Costsheet Scope Guard & CSP-Clean Print Buttons
// ===========================================================================

test('reports.js enforces scope.jobRefusalAsync on JSON costsheet and emits CSP-clean print HTML', async () => {
  const { loaded: reportsRouter, restore } = reloadWithMocks('../src/routes/reports', {
    '../src/lib/scope': {
      jobRefusalAsync: async (_user, jobId) => (
        Number(jobId) === 202 ? { error: 'This job card belongs to Workshop #2.', status: 403 } : null
      ),
    },
    '../src/db/repos/reportsExtrasPostgres': {
      jobCostsheetPg: async (_req, jobId) => ({ job: { id: jobId, job_no: `JC-${jobId}` }, totals: { total_cost: 100 } }),
      ongoingJobsPg: async () => ({ count: 1, rows: [{ job_no: 'JC-1', description: 'Seal', status: 'IN_PROGRESS', total_cost: 50 }] }),
      jobsSummaryPg: async () => ({ count: 1, from: '2026-12-01', rows: [{ job_no: 'JC-1', description: 'Seal', status: 'CLOSED', labour_cost: 20, material_cost: 30, total_cost: 50 }] }),
    },
  });

  const app = express();
  app.use((req, _res, next) => {
    req.user = { id: 5, roles: ['workshop'], permissions: { jobs: 'view', reports: 'view' }, caps: ['reports.view', 'jobs.view'] };
    next();
  });
  app.use('/api/reports', reportsRouter);
  app.use(require('../src/lib/http').errorHandler);

  const srv = await startExpress(app);
  try {
    const denied = await reqHttp(srv.baseUrl, 'GET', '/api/reports/job/202/costsheet');
    assert.equal(denied.status, 403, denied.text);
    assert.match(denied.data.error, /Workshop #2/);

    const ok = await reqHttp(srv.baseUrl, 'GET', '/api/reports/job/101/costsheet');
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.data.job.id, 101);

    for (const p of ['/api/reports/ongoing-jobs.html', '/api/reports/jobs-summary.html']) {
      const htmlRes = await reqHttp(srv.baseUrl, 'GET', p);
      assert.equal(htmlRes.status, 200);
      assert.match(htmlRes.text, /data-print/);
      assert.match(htmlRes.text, /<script src="\/js\/dom-actions\.js"><\/script>/);
      assert.doesNotMatch(htmlRes.text, /onclick=/i);
    }
  } finally {
    await srv.close();
    restore();
  }
});

// ===========================================================================
// 5. Hydraulic endpointAuthorization.js Policy Mappings
// ===========================================================================

test('endpointAuthorization.js enforces journal.create on POST /api/assets* and approve_om|approve_ho on labour-bills reject', () => {
  const { authorizeEndpoint } = require('../src/hydraulic/lib/endpointAuthorization');

  function evalPolicy(method, urlPath, user) {
    let statusCode = null;
    let body = null;
    let allowed = false;
    const req = { method, path: urlPath, user };
    const res = {
      status(c) { statusCode = c; return this; },
      json(b) { body = b; return this; },
    };
    authorizeEndpoint(req, res, () => { allowed = true; });
    return { allowed, statusCode, body };
  }

  // POST /api/assets & POST /api/assets/depreciation/run
  for (const p of ['/api/assets', '/api/assets/depreciation/run']) {
    assert.equal(evalPolicy('POST', p, { role: 'viewer' }).statusCode, 403);
    assert.equal(evalPolicy('POST', p, { role: 'cashier' }).statusCode, 403);
    assert.equal(evalPolicy('POST', p, { role: 'ho_accounts' }).allowed, true);
    assert.equal(evalPolicy('POST', p, { role: 'manager' }).allowed, true);

    const bridgedViewer = { _w1Bridged: true, _w1HasCap: (cap) => cap === 'hydraulic.report.financial' };
    const bridgedAccountant = { _w1Bridged: true, _w1HasCap: (cap) => cap === 'hydraulic.journal.create' };
    assert.equal(evalPolicy('POST', p, bridgedViewer).statusCode, 403);
    assert.equal(evalPolicy('POST', p, bridgedAccountant).allowed, true);
  }

  // POST /api/labour-bills/:id/reject
  assert.equal(evalPolicy('POST', '/api/labour-bills/12/reject', { role: 'viewer' }).statusCode, 403);
  assert.equal(evalPolicy('POST', '/api/labour-bills/12/reject', { role: 'workshop_supervisor' }).statusCode, 403);
  assert.equal(evalPolicy('POST', '/api/labour-bills/12/reject', { role: 'operations_manager' }).allowed, true);
  assert.equal(evalPolicy('POST', '/api/labour-bills/12/reject', { role: 'ho_accounts' }).allowed, true);

  const bridgedViewOnly = { _w1Bridged: true, _w1HasCap: (cap) => cap === 'hydraulic.labourbill.view' };
  const bridgedOm = { _w1Bridged: true, _w1HasCap: (cap) => cap === 'hydraulic.labourbill.approve_om' };
  const bridgedHo = { _w1Bridged: true, _w1HasCap: (cap) => cap === 'hydraulic.labourbill.approve_ho' };
  assert.equal(evalPolicy('POST', '/api/labour-bills/12/reject', bridgedViewOnly).statusCode, 403);
  assert.equal(evalPolicy('POST', '/api/labour-bills/12/reject', bridgedOm).allowed, true);
  assert.equal(evalPolicy('POST', '/api/labour-bills/12/reject', bridgedHo).allowed, true);
});

// ===========================================================================
// 6. dual_auth.js & workshops.js Authorization & Audit
// ===========================================================================

test('dual_auth.js guards /pending + assertCanManageUser + audit; workshops.js guards /mechanics with labour module', async () => {
  const auditEntries = [];
  let setWorkshopsCalls = 0;

  const { loaded: dualAuthRouter, restore: restoreDual } = reloadWithMocks('../src/routes/dual_auth', {
    '../src/db/repos/batchAPostgres': {
      listPendingDualAuth: async () => [{ id: 1, status: 'PENDING' }],
      workshopsForUser: async () => [{ workshop_id: 1, is_primary: true }],
      setUserWorkshops: async (_uid, ids) => { setWorkshopsCalls++; return ids.map((id) => ({ workshop_id: id })); },
    },
    '../src/lib/access_async': {
      assertCanManageUser: async (actor, targetId) => {
        if (!actor.roles.includes('admin') && Number(targetId) === 1) {
          throw Object.assign(new Error('Only an admin can change an admin account.'), { status: 403 });
        }
      },
    },
    '../src/lib/audit': {
      recordAsync: async (entry) => { auditEntries.push(entry); },
    },
  });

  const { loaded: workshopsRouter, restore: restoreWs } = reloadWithMocks('../src/routes/workshops', {
    '../src/db/repos/batchAPostgres': {
      listWorkshopMechanics: async () => [{ id: 1, name: 'Nimal' }],
      mechanicHistory: async () => [{ id: 1, workshop_id: 1 }],
    },
  });

  const users = {
    low: { id: 9, roles: ['viewer'], caps: [], permissions: { labour: 'none' } },
    mgr: { id: 2, roles: ['manager'], caps: ['users.manage', 'dual_auth.override'], permissions: { labour: 'view' } },
  };

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = users[req.headers['x-test-user'] || 'low']; next(); });
  app.use('/api/dual-auth', dualAuthRouter);
  app.use('/api/workshops', workshopsRouter);
  app.use(require('../src/lib/http').errorHandler);

  const srv = await startExpress(app);
  try {
    // dual_auth GET /pending
    assert.equal((await reqHttp(srv.baseUrl, 'GET', '/api/dual-auth/pending', { headers: { 'x-test-user': 'low' } })).status, 403);
    assert.equal((await reqHttp(srv.baseUrl, 'GET', '/api/dual-auth/pending', { headers: { 'x-test-user': 'mgr' } })).status, 200);

    // dual_auth POST /users/1/workshops blocked by assertCanManageUser when non-admin targets admin
    const blocked = await reqHttp(srv.baseUrl, 'POST', '/api/dual-auth/users/1/workshops', {
      headers: { 'x-test-user': 'mgr' },
      body: { workshop_ids: [2] },
    });
    assert.equal(blocked.status, 403, blocked.text);
    assert.equal(setWorkshopsCalls, 0);

    // dual_auth POST /users/5/workshops succeeds & writes audit log
    const allowed = await reqHttp(srv.baseUrl, 'POST', '/api/dual-auth/users/5/workshops', {
      headers: { 'x-test-user': 'mgr' },
      body: { workshop_ids: [1, 2], primary_workshop_id: 1 },
    });
    assert.equal(allowed.status, 200, allowed.text);
    assert.equal(setWorkshopsCalls, 1);
    assert.equal(auditEntries.length, 1);
    assert.equal(auditEntries[0].entity, 'user_workshops');
    assert.equal(auditEntries[0].entityId, 5);
    assert.equal(auditEntries[0].action, 'update');

    // workshops GET /mechanics & /mechanics/:id/history require labour view
    assert.equal((await reqHttp(srv.baseUrl, 'GET', '/api/workshops/mechanics', { headers: { 'x-test-user': 'low' } })).status, 403);
    assert.equal((await reqHttp(srv.baseUrl, 'GET', '/api/workshops/mechanics/9/history', { headers: { 'x-test-user': 'low' } })).status, 403);
    assert.equal((await reqHttp(srv.baseUrl, 'GET', '/api/workshops/mechanics', { headers: { 'x-test-user': 'mgr' } })).status, 200);
    assert.equal((await reqHttp(srv.baseUrl, 'GET', '/api/workshops/mechanics/9/history', { headers: { 'x-test-user': 'mgr' } })).status, 200);
  } finally {
    await srv.close();
    restoreDual();
    restoreWs();
  }
});

// ===========================================================================
// 7. vehicle_documents.js Download Sandbox Header & Project Tenancy
// ===========================================================================

test('vehicle_documents.js /attachments/:id/download sets CSP: sandbox and enforces activeProjectId tenancy', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-pr5a-vdoc-'));
  const uploadDir = path.join(tmp, 'uploads');
  const docDir = path.join(uploadDir, 'vehicle_documents', '10');
  fs.mkdirSync(docDir, { recursive: true });
  const filePath = path.join(docDir, 'cert.pdf');
  const outsidePath = path.join(tmp, 'outside.txt');
  fs.writeFileSync(filePath, '%PDF-1.4 mock');
  fs.writeFileSync(outsidePath, 'secret');

  const config = require('../src/config');
  const prevUploadDir = config.uploadDir;
  config.uploadDir = uploadDir;

  const attachments = {
    1: { id: 1, version_id: 50, original_filename: 'cert.pdf', mime_type: 'application/pdf', file_size: 13, absolute_path: filePath, exists_on_disk: true },
    2: { id: 2, version_id: 50, original_filename: 'outside.txt', mime_type: 'text/plain', file_size: 6, absolute_path: outsidePath, exists_on_disk: true },
  };

  const { loaded: vdocsRouter, restore } = reloadWithMocks('../src/routes/vehicle_documents', {
    '../src/db/repos/vehicleDocumentsPostgres': {
      getAttachment: async (id) => attachments[id] || null,
    },
    '../src/db/runtime': {
      coreDb: () => ({
        get: async () => ({ current_project_id: 10, home_project_id: 11 }),
      }),
    },
  });

  const users = {
    site10: { id: 3, roles: ['workshop'], caps: ['vehicle_docs.download'], activeProjectId: 10, isAllSitesMode: false },
    site99: { id: 4, roles: ['workshop'], caps: ['vehicle_docs.download'], activeProjectId: 99, isAllSitesMode: false },
  };

  const app = express();
  app.use((req, _res, next) => { req.user = users[req.headers['x-test-user'] || 'site10']; next(); });
  app.use('/api/vehicle-documents', vdocsRouter);
  app.use(require('../src/lib/http').errorHandler);

  const srv = await startExpress(app);
  try {
    const ok = await reqHttp(srv.baseUrl, 'GET', '/api/vehicle-documents/attachments/1/download', { headers: { 'x-test-user': 'site10' } });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-security-policy'), 'sandbox');
    assert.equal(ok.headers.get('x-content-type-options'), 'nosniff');

    const crossSite = await reqHttp(srv.baseUrl, 'GET', '/api/vehicle-documents/attachments/1/download', { headers: { 'x-test-user': 'site99' } });
    assert.equal(crossSite.status, 403, crossSite.text);
    assert.match(crossSite.data.error, /outside your project site/i);

    const escapeAttempt = await reqHttp(srv.baseUrl, 'GET', '/api/vehicle-documents/attachments/2/download', { headers: { 'x-test-user': 'site10' } });
    assert.equal(escapeAttempt.status, 404);
  } finally {
    await srv.close();
    restore();
    config.uploadDir = prevUploadDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ===========================================================================
// 8. tools.js Legal Entity & PNG Signature XSS Guard
// ===========================================================================

test('tools.js scrap certificate prints EDWARD & CHRISTIE (PVT) LTD. and strips non-PNG / XSS signatures', async () => {
  const records = {
    1: {
      id: 1,
      request_no: 'SCRAP-001',
      status: 'approved',
      tool_code: 'TL-1',
      tool_name: 'Torque Wrench',
      damage_date: '2026-12-20',
      damage_reason: 'Cracked head',
      engineer_signature: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==',
    },
    2: {
      id: 2,
      request_no: 'SCRAP-002',
      status: 'approved',
      tool_code: 'TL-2',
      tool_name: 'Spanner',
      damage_date: '2026-12-20',
      damage_reason: 'Bent',
      engineer_signature: 'x" onerror="alert(1)',
    },
    3: {
      id: 3,
      request_no: 'SCRAP-003',
      status: 'approved',
      tool_code: 'TL-3',
      tool_name: 'Hammer',
      damage_date: '2026-12-20',
      damage_reason: 'Broken',
      engineer_signature: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=',
    },
  };

  const { loaded: toolsRouter, restore } = reloadWithMocks('../src/routes/tools', {
    '../src/db/repos/batchB2Postgres': {
      getToolScrapRequest: async (_user, id) => records[id] || null,
    },
    '../src/lib/idempotency': {
      scopedIdempotencyGuard: () => (_req, _res, next) => next(),
    },
  });

  const app = express();
  app.use((req, _res, next) => { req.user = { id: 1, roles: ['workshop'], caps: ['tools.view'] }; next(); });
  app.use('/api/tools', toolsRouter);
  app.use(require('../src/lib/http').errorHandler);

  const srv = await startExpress(app);
  try {
    const valid = await reqHttp(srv.baseUrl, 'GET', '/api/tools/scrap-requests/1/print.html');
    assert.equal(valid.status, 200);
    assert.match(valid.text, /EDWARD &amp; CHRISTIE \(PVT\) LTD\./);
    assert.doesNotMatch(valid.text, /EASTERN CONCRETE/i);
    assert.match(valid.text, /<img class="sig-img" src="data:image\/png;base64,iVBORw0KGgoAAAANSUhEUg==">/);

    const xss = await reqHttp(srv.baseUrl, 'GET', '/api/tools/scrap-requests/2/print.html');
    assert.equal(xss.status, 200);
    assert.doesNotMatch(xss.text, /<img class="sig-img"/);
    assert.doesNotMatch(xss.text, /onerror=/i);

    const svg = await reqHttp(srv.baseUrl, 'GET', '/api/tools/scrap-requests/3/print.html');
    assert.equal(svg.status, 200);
    assert.doesNotMatch(svg.text, /<img class="sig-img"/);
  } finally {
    await srv.close();
    restore();
  }
});

// ===========================================================================
// 9. pdf_generator.js Async Non-Blocking Execution & Max-2 Concurrency Cap
// ===========================================================================

test('pdf_generator.js executes asynchronously, bounds parallel renders to 2, and releases slots on error', async () => {
  const pdfGen = require('../src/lib/pdf_generator');
  assert.equal(pdfGen.MAX_CONCURRENT_PDF, 2);

  let active = 0;
  let peak = 0;
  let timerTickedWhileRunning = false;
  const resolvers = [];
  const byTag = new Map();

  const mockExecFile = async (_bin, args) => {
    active += 1;
    peak = Math.max(peak, active);
    const pdfArg = args.find((a) => a.startsWith('--print-to-pdf='));
    const outPath = pdfArg.slice('--print-to-pdf='.length);
    const tag = fs.readFileSync(args[args.length - 1], 'utf8');

    return new Promise((resolve, reject) => {
      const handle = {
        tag,
        resolve: () => {
          fs.writeFileSync(outPath, Buffer.from('%PDF-1.4 async-test'));
          active -= 1;
          resolve({ stdout: '', stderr: '' });
        },
        reject: (err) => {
          active -= 1;
          reject(err);
        },
      };
      resolvers.push(handle);
      byTag.set(tag, handle);
    });
  };

  const p1 = assert.rejects(
    pdfGen.generatePdfBuffer('<html>1</html>', { browserPath: '/fake/chrome', execFileImpl: mockExecFile }),
    /Simulated browser crash/
  );
  const p2 = pdfGen.generatePdfBuffer('<html>2</html>', { browserPath: '/fake/chrome', execFileImpl: mockExecFile });
  const p3 = pdfGen.generatePdfBuffer('<html>3</html>', { browserPath: '/fake/chrome', execFileImpl: mockExecFile });

  const waitForCount = async (expected) => {
    const deadline = Date.now() + 2000;
    while (resolvers.length < expected && Date.now() < deadline) {
      await new Promise((r) => setTimeout(() => { timerTickedWhileRunning = true; r(); }, 15));
    }
    await new Promise((r) => setTimeout(() => { timerTickedWhileRunning = true; r(); }, 25));
  };

  // Give the async temp-file writes a tick to reach mockExecFile while proving event-loop stays unblocked
  await waitForCount(2);
  assert.equal(timerTickedWhileRunning, true);
  assert.equal(active, 2, 'Only 2 renders may run concurrently');
  assert.equal(peak, 2);
  assert.equal(resolvers.length, 2, '3rd render must queue behind semaphore');

  // Fail render #1 -> slot must release so render #3 starts
  byTag.get('<html>1</html>').reject(new Error('Simulated browser crash'));
  await p1;

  await waitForCount(3);
  assert.equal(resolvers.length, 3, 'Queued 3rd render must start after 1st fails and releases slot');
  assert.equal(peak, 2);

  byTag.get('<html>2</html>').resolve();
  byTag.get('<html>3</html>').resolve();

  const [buf2, buf3] = await Promise.all([p2, p3]);
  assert.equal(buf2.toString('utf8'), '%PDF-1.4 async-test');
  assert.equal(buf3.toString('utf8'), '%PDF-1.4 async-test');
  assert.equal(active, 0);
});

// ===========================================================================
// 10. Live PostgreSQL 16 HTTP Integration (Gated on DATABASE_URL)
// ===========================================================================

test('PR 5A live PostgreSQL 16 integration: X-Workshop-Id 403, CSP-clean /app, timingSafe MAINTENANCE_SECRET', {
  skip: process.env.DATABASE_URL ? false : 'Set DATABASE_URL to disposable PostgreSQL 16',
}, async (t) => {
  const prevMaint = process.env.MAINTENANCE_SECRET;
  const prevLegacyMaint = process.env.MAINTENANCE_BROADCAST_SECRET;
  const prevSess = process.env.SESSION_SECRET;

  const marker = randomUUID().replace(/-/g, '').slice(0, 10);
  const maintSecret = `pr5a-maint-${marker}`;
  const sessSecret = `pr5a-sess-different-${marker}`;
  process.env.MAINTENANCE_SECRET = maintSecret;
  delete process.env.MAINTENANCE_BROADCAST_SECRET;
  process.env.SESSION_SECRET = sessSecret;

  const app = require('../src/server');
  const { coreDb, closeRuntimeDb } = require('../src/db/runtime');
  const { createUser } = require('../src/db/repos/authRepo');

  const createdUserIds = [];
  const createdRoleNames = [];
  const createdWorkshopIds = [];
  let listener = null;

  t.after(async () => {
    if (prevMaint === undefined) delete process.env.MAINTENANCE_SECRET; else process.env.MAINTENANCE_SECRET = prevMaint;
    if (prevLegacyMaint === undefined) delete process.env.MAINTENANCE_BROADCAST_SECRET; else process.env.MAINTENANCE_BROADCAST_SECRET = prevLegacyMaint;
    if (prevSess === undefined) delete process.env.SESSION_SECRET; else process.env.SESSION_SECRET = prevSess;
    try {
      if (listener) await new Promise((resolve) => listener.close(resolve));
      if (app.io) await new Promise((resolve) => app.io.close(resolve));
      const core = coreDb();
      if (createdUserIds.length) {
        await core.run('DELETE FROM core.sessions WHERE user_id = ANY(?::bigint[])', [createdUserIds]);
        await core.run('DELETE FROM core.audit_log WHERE user_id = ANY(?::bigint[])', [createdUserIds]);
        await core.run('DELETE FROM core.user_workshops WHERE user_id = ANY(?::bigint[])', [createdUserIds]).catch(() => {});
        await core.run('DELETE FROM core.user_roles WHERE user_id = ANY(?::bigint[])', [createdUserIds]);
        await core.run('DELETE FROM core.users WHERE id = ANY(?::bigint[])', [createdUserIds]);
      }
      for (const r of createdRoleNames) {
        await core.run('DELETE FROM core.user_roles WHERE role_id IN (SELECT id FROM core.roles WHERE name = ?)', [r]);
        await core.run('DELETE FROM core.role_permissions WHERE role = ?', [r]);
        await core.run('DELETE FROM core.role_capabilities WHERE role = ?', [r]);
        await core.run('DELETE FROM core.roles WHERE name = ?', [r]);
      }
      for (const wid of createdWorkshopIds) {
        await core.run('DELETE FROM core.workshops WHERE id = ?', [wid]);
      }
    } finally {
      await closeRuntimeDb();
    }
  });

  await app.ready;
  const core = coreDb();

  let cw = await core.get("SELECT id FROM core.workshops WHERE UPPER(code) = 'CW' AND active = TRUE ORDER BY id LIMIT 1");
  if (!cw) {
    const r = await core.run("INSERT INTO core.workshops (code, name, is_default, active) VALUES ('CW', 'Central Workshop', TRUE, TRUE)", [], { returning: 'id' });
    cw = { id: Number(r.lastInsertRowid) };
    createdWorkshopIds.push(cw.id);
  }
  let mtr = await core.get("SELECT id FROM core.workshops WHERE UPPER(code) = 'MTR' AND active = TRUE ORDER BY id LIMIT 1");
  if (!mtr) {
    const r = await core.run("INSERT INTO core.workshops (code, name, is_default, active) VALUES ('MTR', 'Matara Workshop', FALSE, TRUE)", [], { returning: 'id' });
    mtr = { id: Number(r.lastInsertRowid) };
    createdWorkshopIds.push(mtr.id);
  }
  await core.run("INSERT INTO core.roles (name, label, active) VALUES ('admin', 'Administrator', TRUE) ON CONFLICT (name) DO NOTHING");

  const wsRole = `pr5a_ws_${marker}`;
  createdRoleNames.push(wsRole);
  await core.run('INSERT INTO core.roles (name, label, active) VALUES (?, ?, TRUE)', [wsRole, 'PR5A Scoped Workshop']);
  await core.run("INSERT INTO core.role_permissions (role, module, level) VALUES (?, 'jobs', 'view')", [wsRole]);
  await core.run("INSERT INTO core.role_capabilities (role, capability, granted) VALUES (?, 'jobs.view', TRUE)", [wsRole]);

  const password = `Pr5aSec!${marker}`;
  const wsUser = await createUser({ username: `pr5a_ws_${marker}`, fullName: 'PR5A Scoped', password, roles: [wsRole], workshopId: Number(cw.id) });
  const adminUser = await createUser({ username: `pr5a_adm_${marker}`, fullName: 'PR5A Admin', password, roles: ['admin'], workshopId: Number(cw.id) });
  createdUserIds.push(Number(wsUser.id), Number(adminUser.id));

  await new Promise((resolve, reject) => {
    listener = app.httpServer.listen(0, '127.0.0.1', resolve).once('error', reject);
  });
  const baseUrl = `http://127.0.0.1:${listener.address().port}`;

  const login = async (username) => {
    const r = await reqHttp(baseUrl, 'POST', '/api/auth/login', { body: { username, password } });
    assert.equal(r.status, 200, r.text);
    return (r.headers.get('set-cookie') || '').split(';')[0];
  };

  const wsCookie = await login(wsUser.username);
  const admCookie = await login(adminUser.username);

  // Forged X-Workshop-Id by CW-only user -> 403
  const forged = await reqHttp(baseUrl, 'GET', '/api/auth/me', {
    headers: { cookie: wsCookie, 'x-workshop-id': String(mtr.id) },
  });
  assert.equal(forged.status, 403, forged.text);
  assert.equal(forged.data.code, 'FORBIDDEN_WORKSHOP_SCOPE');

  // Authorized X-Workshop-Id -> 200
  const own = await reqHttp(baseUrl, 'GET', '/api/auth/me', {
    headers: { cookie: wsCookie, 'x-workshop-id': String(cw.id) },
  });
  assert.equal(own.status, 200, own.text);

  // Admin cross-workshop switch -> 200
  const admSwitch = await reqHttp(baseUrl, 'GET', '/api/auth/me', {
    headers: { cookie: admCookie, 'x-workshop-id': String(mtr.id) },
  });
  assert.equal(admSwitch.status, 200, admSwitch.text);

  // /app serves CSP-clean HTML with versioned /js/app-shell-boot.js and zero inline <script>
  const appRes = await reqHttp(baseUrl, 'GET', '/app');
  assert.equal(appRes.status, 200);
  assert.match(appRes.text, /\/js\/app-shell-boot\.js\?v=\d+/);
  assert.doesNotMatch(appRes.text, /<script(?:\s[^>]*)?>\s*[^<\s]/i);

  // Maintenance broadcast rejects SESSION_SECRET fallback and different-length secret, accepts MAINTENANCE_SECRET
  assert.equal(app.timingSafeSecretEqual(maintSecret, maintSecret), true);
  assert.equal(app.timingSafeSecretEqual('short', maintSecret), false);

  const sessAttempt = await reqHttp(baseUrl, 'POST', '/api/system/maintenance-broadcast', {
    headers: { 'x-system-secret': sessSecret },
    body: { seconds: 60 },
  });
  assert.equal(sessAttempt.status, 403, sessAttempt.text);

  const wrongLen = await reqHttp(baseUrl, 'POST', '/api/system/maintenance-broadcast', {
    headers: { 'x-system-secret': 'x' },
    body: { seconds: 60 },
  });
  assert.equal(wrongLen.status, 403);

  const validMaint = await reqHttp(baseUrl, 'POST', '/api/system/maintenance-broadcast', {
    headers: { 'x-system-secret': maintSecret },
    body: { seconds: 60, message: 'PR5A test broadcast' },
  });
  assert.equal(validMaint.status, 200, validMaint.text);
  assert.equal(validMaint.data.broadcasted, true);
});
