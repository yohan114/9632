'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

test('Full Express server boots and serves all core modules on PostgreSQL 16', {
  skip: process.env.DATABASE_URL ? false : 'Set DATABASE_URL to disposable PostgreSQL 16',
}, async (t) => {
  const errorLines = [];
  const origConsoleError = console.error;
  console.error = (...args) => {
    const line = args.map((a) => (typeof a === 'string' ? a : String(a))).join(' ');
    errorLines.push(line);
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
  assert.match((await db.get('SHOW server_version')).server_version, /^16\./);

  // Ensure default workshops exist and seed an admin user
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
  const username = `pg_full_admin_${marker}`;
  const password = `PgFullServer!${marker}`;
  await createUser({
    username,
    fullName: 'PG Full Server Admin',
    password,
    roles: ['admin'],
    workshopId: Number(cw.id),
    mustChangePassword: false,
  });

  await new Promise((resolve, reject) => {
    listener = app.httpServer.listen(0, '127.0.0.1', resolve).once('error', reject);
  });
  const baseUrl = `http://127.0.0.1:${listener.address().port}`;

  // Sign in via real /api/auth/login endpoint
  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(loginRes.status, 200, `login failed: ${await loginRes.clone().text()}`);
  const setCookie = loginRes.headers.get('set-cookie');
  assert.ok(setCookie, 'login must set session cookie');
  const cookieHeader = setCookie.split(';')[0];

  // Verify Socket.IO polling auth (unauthenticated refused + authenticated succeeds without crashing)
  async function connectSocket(cookie) {
    const headers = cookie ? { cookie } : {};
    const q = `${baseUrl}/socket.io/?EIO=4&transport=polling`;
    const open = await (await fetch(q, { headers })).text();
    const sid = (open.match(/"sid"\s*:\s*"([^"]+)"/) || [])[1];
    assert.ok(sid, `engine.io did not open a transport: ${open.slice(0, 160)}`);
    await fetch(`${q}&sid=${sid}`, { method: 'POST', headers, body: '40' });
    return (await fetch(`${q}&sid=${sid}`, { headers })).text();
  }
  const socketOpened = (body) => /(^|\x1e)40[{[]/.test(body) || /(^|\x1e)40$/.test(body);

  const anonReply = await connectSocket(null);
  assert.ok(!socketOpened(anonReply), `anonymous socket should be refused: ${anonReply.slice(0, 200)}`);
  assert.match(anonReply, /unauthorized/);

  const authReply = await connectSocket(cookieHeader);
  assert.ok(socketOpened(authReply), `authenticated socket was refused on PostgreSQL: ${authReply.slice(0, 200)}`);

  const endpoints = [
    '/app',
    '/legacy',
    '/api/auth/me',
    '/api/notifications',
    '/api/notifications/nav-badges',
    '/api/dashboard/overview',
    '/api/dashboard/workflow-monitor',
    '/api/dashboard/stores-controls',
    '/api/dashboard/live-stats',
    '/api/master-dashboard/summary',
    '/api/reports/dashboard',
    '/api/reports/service-due',
    '/api/reports/anomalies',
    '/api/reports/integrity',
    '/api/assets',
    '/api/batteries',
    '/api/jobcards',
    '/api/stores',
    '/api/oil',
    '/api/fuel',
    '/api/hydraulic/auth/status',
    '/api/hydraulic/jobs',
    '/api/attendance',
    '/api/field',
    '/api/daily-work/mechanics-kpi',
    '/api/reports/cost/by-project',
  ];

  for (const endpoint of endpoints) {
    const res = await fetch(`${baseUrl}${endpoint}`, {
      headers: { cookie: cookieHeader },
    });
    const bodyText = await res.text();
    assert.equal(res.status, 200, `${endpoint} returned ${res.status}: ${bodyText.slice(0, 300)}`);
  }

  const badErrors = errorLines.filter((line) => line.includes('[error '));
  assert.deepEqual(badErrors, [], `Unexpected [error ...] lines logged: ${badErrors.join('\n')}`);
});
