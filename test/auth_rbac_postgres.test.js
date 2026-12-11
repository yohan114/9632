'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const cookieParser = require('cookie-parser');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runtimeDb, closeRuntimeDb } = require('../src/db/runtime');
const { migratePostgres } = require('../src/db/postgres_migrate');

if (!process.env.DATABASE_URL) {
  test('PostgreSQL auth/RBAC integration (set DATABASE_URL to PostgreSQL 16)', { skip: 'DATABASE_URL is not set' }, () => {});
} else {
  const repo = require('../src/db/repos/authRepo');
  const auth = require('../src/middleware/asyncAuth');
  const { errorHandler } = require('../src/lib/http');
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(auth.authenticate);
  app.use('/api/auth', require('../src/routes/auth'));
  app.use('/api/users', require('../src/routes/users'));
  app.use('/api/access', require('../src/routes/access'));
  app.use('/api/audit-logs', require('../src/routes/audit_logs'));
  app.get('/protected', auth.requireAuth, (req, res) => res.json({ id: req.user.id }));
  app.get('/capability', auth.requireAuth, auth.requireCap('access.manage'), (_req, res) => res.json({ ok: true }));
  app.use(errorHandler);

  let server;
  let origin;
  let user;
  let createdUserId;
  const request = async (method, route, { body, cookie } = {}) => {
    const response = await fetch(`${origin}${route}`, { method, headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, headers: response.headers, body: await response.json() };
  };

  test('PostgreSQL auth/session/MFA/RBAC/audit integration', async (t) => {
    const adapter = runtimeDb().withSchema('core');
    const marker = crypto.randomUUID();
    const username = `pg_${marker.replace(/-/g, '').slice(0, 12)}`;
    const childUsername = `${username}_sub`;
    t.after(async () => {
      if (server) await new Promise((resolve) => server.close(resolve));
      const ids = [createdUserId, user?.id].filter(Boolean);
      for (const uid of ids) {
        await adapter.run(`DELETE FROM ${adapter.table('stand_in_delegations')} WHERE granter_id = ? OR stand_in_id = ? OR created_by = ? OR revoked_by = ?`, [uid, uid, uid, uid]);
        await adapter.run(`DELETE FROM ${adapter.table('user_permissions')} WHERE user_id = ? OR updated_by = ?`, [uid, uid]);
        await adapter.run(`DELETE FROM ${adapter.table('user_capabilities')} WHERE user_id = ? OR updated_by = ?`, [uid, uid]);
        await adapter.run(`DELETE FROM ${adapter.table('audit_log')} WHERE user_id = ?`, [uid]);
      }
      for (const uid of ids) {
        await adapter.run(`DELETE FROM ${adapter.table('users')} WHERE id = ?`, [uid]);
      }
      await adapter.run(`DELETE FROM ${adapter.table('role_capabilities')} WHERE role = ?`, [username]);
      await adapter.run(`DELETE FROM ${adapter.table('role_permissions')} WHERE role = ?`, [username]);
      await adapter.run(`DELETE FROM ${adapter.table('approval_limits')} WHERE role = ?`, [username]);
      await adapter.run(`DELETE FROM ${adapter.table('roles')} WHERE name = ?`, [username]);
      await closeRuntimeDb();
    });
    assert.equal(adapter.client, 'postgres');
    await migratePostgres(runtimeDb());
    await adapter.run(`INSERT INTO ${adapter.table('roles')} (name, label, active) VALUES (?, ?, TRUE) ON CONFLICT DO NOTHING`, [username, 'PG test role']);
    for (const cap of ['access.manage', 'users.manage', 'audit.logs.view', 'stores.mrn.approve']) {
      await adapter.run(`INSERT INTO ${adapter.table('role_capabilities')} (role, capability, granted) VALUES (?, ?, TRUE) ON CONFLICT (role, capability) DO UPDATE SET granted = TRUE`, [username, cap]);
    }
    for (const mod of ['access', 'users', 'audit_logs', 'stores', 'jobs']) {
      await adapter.run(`INSERT INTO ${adapter.table('role_permissions')} (role, module, level) VALUES (?, ?, 'full') ON CONFLICT (role, module) DO UPDATE SET level = 'full'`, [username, mod]);
    }
    user = await repo.createUser({ username, password: 'Postgres-Test-Password-43', fullName: 'PostgreSQL Test', roles: [username] });
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;

    const login = await request('POST', '/api/auth/login', { body: { username, password: 'Postgres-Test-Password-43' } });
    assert.equal(login.status, 200, JSON.stringify(login.body));
    assert.equal(login.body.mfaEnabled, false);
    assert.equal(login.body.mustChangePassword, false);
    assert.ok(login.headers.get('set-cookie'), JSON.stringify(login.body));
    const cookie = login.headers.get('set-cookie').split(';')[0];
    assert.match(cookie, /^wo_session=/);
    const me = await request('GET', '/api/auth/me', { cookie });
    assert.equal(me.status, 200, JSON.stringify(me.body));
    assert.equal((await request('GET', '/protected')).status, 401);
    assert.equal((await request('GET', '/capability', { cookie })).status, 200);

    const sessions = await request('GET', '/api/auth/sessions', { cookie });
    assert.equal(sessions.status, 200);
    assert.equal(sessions.body.sessions.length, 1);
    assert.equal((await request('POST', '/api/auth/sessions/revoke-others', { cookie })).body.ended, 0);
    const secondLogin = await request('POST', '/api/auth/login', { body: { username, password: 'Postgres-Test-Password-43' } });
    const secondCookie = secondLogin.headers.get('set-cookie').split(';')[0];
    const secondSessions = await request('GET', '/api/auth/sessions', { cookie });
    assert.equal(secondSessions.body.sessions.length, 2);
    const secondId = secondSessions.body.sessions.find((session) => !session.current).id;
    assert.equal((await request('POST', `/api/auth/sessions/${secondId}/revoke`, { cookie })).status, 200);
    assert.equal((await request('GET', '/api/auth/me', { cookie: secondCookie })).status, 401);

    // Users & Access Governance routes on PostgreSQL
    const created = await request('POST', '/api/users', {
      cookie,
      body: { username: childUsername, password: 'Child-Test-Password-99!', full_name: 'Child User', roles: [] },
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    createdUserId = created.body.id;
    assert.equal(typeof createdUserId, 'number');

    const matrix = await request('GET', '/api/access/matrix', { cookie });
    assert.equal(matrix.status, 200, JSON.stringify(matrix.body));
    assert.equal(matrix.body.grid[username].stores, 'full');

    const peopleSave = await request('POST', `/api/access/people/${createdUserId}/save`, {
      cookie,
      body: { sections: { jobs: 'view' }, reason: 'PG test override' },
    });
    assert.equal(peopleSave.status, 200, JSON.stringify(peopleSave.body));

    const peopleDetail = await request('GET', `/api/access/people/${createdUserId}`, { cookie });
    assert.equal(peopleDetail.status, 200, JSON.stringify(peopleDetail.body));
    assert.equal(peopleDetail.body.sections.find((s) => s.key === 'jobs').effective_level, 'view');

    const today = new Date().toISOString().slice(0, 10);
    const delegation = await request('POST', '/api/access/stand-ins', {
      cookie,
      body: { granter_id: user.id, stand_in_id: createdUserId, start_date: today, end_date: today, reason: 'Leave cover' },
    });
    assert.equal(delegation.status, 201, JSON.stringify(delegation.body));
    const revokedDelegation = await request('POST', `/api/access/stand-ins/${delegation.body.id}/revoke`, {
      cookie,
      body: { reason: 'Back early' },
    });
    assert.equal(revokedDelegation.status, 200, JSON.stringify(revokedDelegation.body));

    const setup = await request('POST', '/api/auth/mfa/setup', { cookie });
    assert.equal(setup.status, 200, JSON.stringify(setup.body));
    const totp = require('../src/lib/totp');
    const enabled = await request('POST', '/api/auth/mfa/enable', { cookie, body: { code: totp.codeAt(setup.body.secret) } });
    assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
    assert.equal(enabled.body.recoveryCodes.length, 10);
    const challengeLogin = await request('POST', '/api/auth/login', { body: { username, password: 'Postgres-Test-Password-43' } });
    assert.equal(challengeLogin.body.mfaRequired, true);
    const verified = await request('POST', '/api/auth/mfa/verify', { body: { challenge: challengeLogin.body.challenge, code: enabled.body.recoveryCodes[0] } });
    assert.equal(verified.status, 200, JSON.stringify(verified.body));
    const mfaCookie = verified.headers.get('set-cookie').split(';')[0];
    assert.equal((await request('GET', '/api/auth/me', { cookie: mfaCookie })).status, 200);

    const auditId = await repo.auditAsync({ userId: user.id, entity: 'session', action: 'postgres_integration_test', after: { marker } });
    const logs = await request('GET', '/api/audit-logs?limit=10', { cookie: mfaCookie });
    assert.equal(logs.status, 200, JSON.stringify(logs.body));
    assert.ok(logs.body.logs.some((row) => row.action === 'postgres_integration_test'));
    const stats = await request('GET', '/api/audit-logs/stats', { cookie: mfaCookie });
    assert.equal(stats.status, 200, JSON.stringify(stats.body));
    const detail = await request('GET', `/api/audit-logs/${auditId}`, { cookie: mfaCookie });
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal(detail.body.after.marker, marker);
    const auditRow = await adapter.get(`SELECT entity, action FROM ${adapter.table('audit_log')} WHERE entity = ? AND action = ? ORDER BY id DESC LIMIT 1`, ['session', 'postgres_integration_test']);
    assert.deepEqual(auditRow, { entity: 'session', action: 'postgres_integration_test' });

    const revoked = await request('POST', '/api/auth/sessions/revoke-others', { cookie: mfaCookie });
    assert.equal(revoked.status, 200);
    assert.equal((await request('GET', '/api/auth/me', { cookie })).status, 401);
  });
}

const crypto = require('node:crypto');
