'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

function extractMountPrefix(regexp) {
  if (!regexp || regexp.fast_slash) return '';
  let src = regexp.source;
  src = src
    .replace(/^\^/, '')
    .replace(/\\\/\?\(\?=\\\/\|\$\)$/, '')
    .replace(/\(\?=\\\/\|\$\)$/, '')
    .replace(/\$$/, '')
    .replace(/\\\//g, '/')
    .replace(/\\\./g, '.');
  if (src === '/' || src === '') return '';
  return src.startsWith('/') ? src : `/${src}`;
}

function collectGetRoutes(stack, prefix = '', out = new Set()) {
  for (const layer of stack || []) {
    if (layer.route && layer.route.path) {
      const methods = layer.route.methods || {};
      if (!methods.get && !methods._all) continue;
      const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      for (const p of paths) {
        if (typeof p !== 'string') continue;
        if (p.includes('*')) continue;
        const full = `${prefix}${p === '/' ? '' : p}`.replace(/\/+/g, '/') || '/';
        out.add(full);
      }
    } else if (layer.name === 'router' && layer.handle && Array.isArray(layer.handle.stack)) {
      const sub = extractMountPrefix(layer.regexp);
      collectGetRoutes(layer.handle.stack, `${prefix}${sub}`, out);
    }
  }
  return out;
}

function materializePath(routePath) {
  let materialized = routePath
    .replace(/:yearMonth\b/gi, '2026-12')
    .replace(/:month\b/gi, '2026-12')
    .replace(/:year\b/gi, '2026')
    .replace(/:date\b/gi, '2026-12-12')
    .replace(/:kind\b/gi, (m, offset, str) => (str.includes('/reports/daily') ? 'workshop' : 'tyre'))
    .replace(/:section\b/gi, 'stores')
    .replace(/:role\b/gi, 'admin')
    .replace(/:code\b/gi, 'CW')
    .replace(/:[A-Za-z0-9_]+/g, '1');

  if (materialized === '/api/tyre-battery/categories' || materialized === '/api/tyre-battery/categories/print.html' || materialized === '/api/tyre-battery/issues') {
    materialized += '?kind=tyre';
  } else if (materialized === '/api/tb/specs' || materialized === '/api/tb/specs/resolve') {
    materialized += '?kind=tyre&text=11R22.5';
  } else if (materialized === '/api/reports/monthly-inputs' || materialized === '/api/reports/repair-sections' || materialized === '/api/reports/workshop-overhead-vehicles' || materialized === '/api/reports/workshops-compared') {
    materialized += '?year=2026&month=12';
  }
  return materialized;
}

test('Full-app PostgreSQL GET route crawler returns zero HTTP 500s', {
  skip: process.env.DATABASE_URL ? false : 'Set DATABASE_URL to disposable PostgreSQL database',
}, async (t) => {
  const errorLogs = [];
  const origConsoleError = console.error;
  console.error = (...args) => {
    const line = args.map((a) => (typeof a === 'string' ? a : (a && a.stack) || String(a))).join(' ');
    errorLogs.push(line);
    origConsoleError.apply(console, args);
  };

  const app = require('../src/server');
  const { runtimeDb, coreDb, closeRuntimeDb } = require('../src/db/runtime');
  const { createUser } = require('../src/db/repos/authRepo');
  let listener;

  t.after(async () => {
    console.error = origConsoleError;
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
  let cw = await core.get("SELECT id FROM core.workshops WHERE UPPER(code) = 'CW'");
  if (!cw) {
    const r = await core.run(
      "INSERT INTO core.workshops (code, name, is_default, active) VALUES ('CW', 'Central Workshop', TRUE, TRUE)",
      [],
      { returning: 'id' }
    );
    cw = { id: Number(r.lastInsertRowid) };
  }
  await core.run(
    "INSERT INTO core.roles (name, label, active) VALUES ('admin', 'Administrator', TRUE) ON CONFLICT (name) DO NOTHING"
  );

  const marker = randomUUID().replace(/-/g, '').slice(0, 12);
  const username = `pg_crawler_${marker}`;
  const password = `PgCrawler!${marker}`;
  await createUser({
    username,
    fullName: 'PG Route Crawler Admin',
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
  assert.equal(loginRes.status, 200, `login failed: ${await loginRes.clone().text()}`);
  const cookieHeader = (loginRes.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(cookieHeader, 'login must set session cookie');

  // Explicit 11 VPS failing routes with exact query strings
  const explicitVpsRoutes = [
    '/api/purchasing/flow/monitor',
    '/api/job-flow/requests?step=open',
    '/api/job-flow/ongoing?show=all',
    '/api/job-flow/finishing?show=all',
    '/api/job-flow/monitor',
    '/api/reports/monthly',
    '/api/vehicle-documents/compliance-summary',
    '/api/tb/requests?kind=tyre',
    '/api/tyre-battery/summary',
    '/api/tyre-battery/issues?kind=tyre&limit=500',
    '/api/tyre-battery/categories?kind=tyre',
  ];

  const discovered = [...collectGetRoutes(app._router && app._router.stack)]
    .filter((p) => p.startsWith('/api/'))
    .filter((p) => !p.includes('/download') && !p.includes('/stream') && !p.includes('/backup') && !p.includes('cutover-status') && !p.startsWith('/api/sap/'))
    .map(materializePath);

  const allTargets = [...new Set([...explicitVpsRoutes, ...discovered])].sort();

  const failures = [];
  const notImplemented501 = [];
  let passed = 0;

  for (const target of allTargets) {
    const logStart = errorLogs.length;
    const res = await fetch(`${baseUrl}${target}`, {
      headers: { cookie: cookieHeader },
      redirect: 'manual',
    });
    const body = await res.text();
    const newErrors = errorLogs.slice(logStart);
    const hasSyncErr = /Legacy synchronous db\.|reading 'prepare'/i.test(body + '\n' + newErrors.join('\n'));
    if (res.status === 501 && !hasSyncErr) {
      notImplemented501.push({ route: target, status: 501 });
    } else if (res.status >= 500 || hasSyncErr) {
      const errLine = newErrors.find((l) => l.includes('[error ') || l.includes('Error:') || l.includes('TypeError:')) || body.slice(0, 220);
      const frame = newErrors.join('\n').split(/\r?\n/).find((l) => /^\s*at\s+.*src[\\/]/.test(l)) || '';
      failures.push({ route: target, status: res.status, error: errLine.slice(0, 260), frame: frame.trim() });
    } else {
      passed++;
    }
  }

  console.log(JSON.stringify({
    crawlerSummary: {
      totalTested: allTargets.length,
      passed,
      notImplemented501: notImplemented501.length,
      failed500: failures.length,
    },
    notImplemented501,
    failures,
  }, null, 2));

  assert.equal(failures.length, 0, `Found ${failures.length} routes returning HTTP 500 in PostgreSQL mode:\n${failures.map((f) => `  [${f.status}] ${f.route} -> ${f.error} ${f.frame}`).join('\n')}`);
});
