'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('PostgreSQL Daily Work create response shape, service/asset resolution, bulk-log, locks, and guards', {
  skip: process.env.DATABASE_URL ? false : 'Set DATABASE_URL to disposable PostgreSQL 16',
}, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-dw-pg-'));
  const env = {
    DB_PATH: path.join(tmp, 'unused.db'),
    UPLOAD_DIR: path.join(tmp, 'uploads'),
    BACKUP_DIR: path.join(tmp, 'backups'),
    BACKUP_INTERVAL_MINUTES: '0',
    HYDRAULIC_ENABLED: '0',
    CEYPETCO_SYNC_ENABLED: '0',
  };
  const prevEnv = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);

  const app = require('../src/server');
  const { runtimeDb, coreDb, closeRuntimeDb } = require('../src/db/runtime');
  const { createUser } = require('../src/db/repos/authRepo');

  const marker = randomUUID().replace(/-/g, '').slice(0, 10).toUpperCase();
  const password = `PgDailyWork!${marker}`;
  const createdUsers = [];
  const createdRoles = [];
  const createdAssetIds = [];
  const createdCardIds = [];
  const createdServiceIds = [];
  const createdDwIds = [];
  const createdMechNames = [];
  let createdWorkshopId = null;
  let origAttSetting = null;
  let listener = null;

  t.after(async () => {
    try {
      if (listener) await new Promise((resolve) => listener.close(resolve));
      if (app.io) await new Promise((resolve) => app.io.close(resolve));
      const db = runtimeDb();
      const cw = db.withSchema('cw');
      const core = coreDb();

      if (origAttSetting !== null) {
        if (origAttSetting === undefined) {
          await core.run(`DELETE FROM core.settings WHERE key = 'attendance.enabled'`);
        } else {
          await core.run(`UPDATE core.settings SET value = ? WHERE key = 'attendance.enabled'`, [origAttSetting]);
        }
      }
      await cw.run(`DELETE FROM cw.workday_signoffs WHERE work_date = '2026-12-09'`);
      if (createdDwIds.length) {
        await cw.run(`DELETE FROM cw.job_daily_work WHERE id = ANY(?::bigint[])`, [createdDwIds]);
      }
      if (createdCardIds.length) {
        await cw.run(`DELETE FROM cw.job_daily_work WHERE job_id = ANY(?::bigint[])`, [createdCardIds]);
        await cw.run(`DELETE FROM cw.job_labour WHERE job_id = ANY(?::bigint[])`, [createdCardIds]);
        await cw.run(`DELETE FROM cw.job_cards WHERE id = ANY(?::bigint[])`, [createdCardIds]);
      }
      if (createdAssetIds.length) {
        await cw.run(`DELETE FROM cw.job_daily_work WHERE asset_id = ANY(?::bigint[])`, [createdAssetIds]);
        await cw.run(`DELETE FROM cw.job_cards WHERE asset_id = ANY(?::bigint[])`, [createdAssetIds]);
      }
      if (createdServiceIds.length) {
        await cw.run(`DELETE FROM cw.service_jobs WHERE id = ANY(?::bigint[])`, [createdServiceIds]);
      }
      if (createdMechNames.length) {
        await cw.run(`DELETE FROM cw.labour_rates WHERE mechanic = ANY(?::text[])`, [createdMechNames]);
        await cw.run(`DELETE FROM cw.mechanics WHERE name = ANY(?::text[])`, [createdMechNames]);
      }
      await core.run(`DELETE FROM core.asset_aliases WHERE raw_text LIKE ?`, [`UNKNOWN-${marker}%`]);
      await core.run(`DELETE FROM core.asset_aliases WHERE raw_text LIKE ?`, [`PGDW-${marker}%`]);
      if (createdAssetIds.length) {
        await core.run(`DELETE FROM core.assets WHERE id = ANY(?::bigint[])`, [createdAssetIds]);
      }
      if (createdUsers.length) {
        const uids = createdUsers.map((u) => Number(u.id));
        await core.run(`DELETE FROM core.sessions WHERE user_id = ANY(?::bigint[])`, [uids]);
        await core.run(`DELETE FROM core.audit_log WHERE user_id = ANY(?::bigint[])`, [uids]);
        await core.run(`DELETE FROM core.users WHERE id = ANY(?::bigint[])`, [uids]);
      }
      for (const r of createdRoles) {
        await core.run(`DELETE FROM core.role_permissions WHERE role = ?`, [r]);
        await core.run(`DELETE FROM core.role_capabilities WHERE role = ?`, [r]);
        await core.run(`DELETE FROM core.roles WHERE name = ?`, [r]);
      }
      if (createdWorkshopId) {
        await core.run(`DELETE FROM core.workshops WHERE id = ?`, [createdWorkshopId]);
      }
    } finally {
      await closeRuntimeDb();
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  await app.ready;
  const db = runtimeDb();
  assert.equal(db.client, 'postgres');
  const core = coreDb();
  const cw = db.withSchema('cw');

  let ws = await core.get("SELECT id FROM core.workshops WHERE UPPER(code) = 'CW' AND active = TRUE ORDER BY id LIMIT 1");
  if (!ws) {
    const r = await core.run(
      "INSERT INTO core.workshops (code, name, is_default, own_store, active) VALUES ('CW', 'Central Workshop', TRUE, TRUE, TRUE)",
      [],
      { returning: 'id' }
    );
    createdWorkshopId = Number(r.lastInsertRowid);
    ws = { id: createdWorkshopId };
  }
  await core.run("INSERT INTO core.roles (name, label, active) VALUES ('admin', 'Administrator', TRUE) ON CONFLICT (name) DO NOTHING");

  const opRole = `pg_dw_op_${marker.toLowerCase()}`;
  createdRoles.push(opRole);
  await core.run(`INSERT INTO core.roles (name, label, active) VALUES (?, ?, TRUE) ON CONFLICT (name) DO NOTHING`, [opRole, opRole]);
  for (const mod of ['dailywork', 'jobs', 'services', 'assets']) {
    await core.run(`INSERT INTO core.role_permissions (role, module, level) VALUES (?, ?, 'full')`, [opRole, mod]);
  }
  for (const cap of ['dailywork.view', 'dailywork.add', 'dailywork.edit', 'dailywork.delete', 'dailywork.bulk_log', 'jobs.view', 'services.view', 'assets.view']) {
    await core.run(
      `INSERT INTO core.role_capabilities (role, capability, granted) VALUES (?, ?, TRUE)
       ON CONFLICT (role, capability) DO UPDATE SET granted = TRUE`,
      [opRole, cap]
    );
  }

  const adminUser = await createUser({
    username: `pg_dw_admin_${marker.toLowerCase()}`,
    fullName: 'PG DW Admin',
    password,
    roles: ['admin'],
    workshopId: Number(ws.id),
    mustChangePassword: false,
  });
  const opUser = await createUser({
    username: `pg_dw_op_${marker.toLowerCase()}`,
    fullName: 'PG DW Operator',
    password,
    roles: [opRole],
    workshopId: Number(ws.id),
    mustChangePassword: false,
  });
  createdUsers.push(adminUser, opUser);

  const mechName = `PgMech_${marker}`;
  const mechNorm = mechName.toLowerCase().replace(/[^a-z0-9]/g, '');
  createdMechNames.push(mechName);
  await cw.run(`INSERT INTO cw.mechanics (name, name_norm, active) VALUES (?, ?, TRUE)`, [mechName, mechNorm]);
  await cw.run(`INSERT INTO cw.labour_rates (mechanic, rate, effective_from) VALUES (?, 400, '2026-01-01')`, [mechName]);

  const assetCode = `PGDW-${marker}`;
  const asset1Res = await core.run(
    `INSERT INTO core.assets (code, code_norm, ec_code, status, in_register) VALUES (?, ?, ?, 'active', 1)`,
    [assetCode, assetCode.replace(/\W/g, ''), assetCode],
    { returning: 'id' }
  );
  const assetId = Number(asset1Res.lastInsertRowid);
  createdAssetIds.push(assetId);

  const svcAssetCode = `PGDWS-${marker}`;
  const asset2Res = await core.run(
    `INSERT INTO core.assets (code, code_norm, ec_code, status, in_register) VALUES (?, ?, ?, 'active', 1)`,
    [svcAssetCode, svcAssetCode.replace(/\W/g, ''), svcAssetCode],
    { returning: 'id' }
  );
  const svcAssetId = Number(asset2Res.lastInsertRowid);
  createdAssetIds.push(svcAssetId);

  const openJobNo = `2026/12/R/${marker}-OPEN`;
  const openJobRes = await cw.run(
    `INSERT INTO cw.job_cards (job_no, asset_id, workshop_id, type, description, status, is_historical, requested_at)
     VALUES (?, ?, ?, 'repair', 'Open repair card', 'IN_PROGRESS', FALSE, '2026-12-01')`,
    [openJobNo, assetId, Number(ws.id)],
    { returning: 'id' }
  );
  const openJobId = Number(openJobRes.lastInsertRowid);
  createdCardIds.push(openJobId);

  const closedJobNo = `2026/12/R/${marker}-CLS`;
  const closedJobRes = await cw.run(
    `INSERT INTO cw.job_cards (job_no, asset_id, workshop_id, type, description, status, is_historical, requested_at, completed_at, closed_at)
     VALUES (?, ?, ?, 'repair', 'Closed repair card', 'CLOSED', FALSE, '2026-12-01', '2026-12-05', '2026-12-05')`,
    [closedJobNo, assetId, Number(ws.id)],
    { returning: 'id' }
  );
  const closedJobId = Number(closedJobRes.lastInsertRowid);
  createdCardIds.push(closedJobId);

  const svcRes = await cw.run(
    `INSERT INTO cw.service_jobs (asset_id, service_date, job_no, service_type, performed_by_type, workshop_id, status)
     VALUES (?, '2026-12-10', ?, '500 Hr PM', 'INTERNAL_WORKSHOP', ?, 'ACTIVE')`,
    [svcAssetId, `2026/12/S/${marker}`, Number(ws.id)],
    { returning: 'id' }
  );
  const serviceId = Number(svcRes.lastInsertRowid);
  createdServiceIds.push(serviceId);

  await new Promise((resolve, reject) => {
    listener = app.httpServer.listen(0, '127.0.0.1', resolve).once('error', reject);
  });
  const baseUrl = `http://127.0.0.1:${listener.address().port}`;

  const login = async (user) => {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: user.username, password }),
    });
    assert.equal(res.status, 200, `login failed: ${await res.clone().text()}`);
    return (res.headers.get('set-cookie') || '').split(';')[0];
  };
  const cookies = { admin: await login(adminUser), op: await login(opUser) };
  const call = async (who, method, urlPath, body) => {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: { cookie: cookies[who], ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    return { status: res.status, body: json, text };
  };

  // 1. POST /api/daily-work on open job returns exact SQLite-parity shape { id, job_no, date, unresolved, auto_created }
  const r1 = await call('op', 'POST', '/api/daily-work', {
    work_date: '2026-12-13',
    job_id: openJobId,
    mechanic: mechName,
    hours: 2.5,
    description: 'Repair meter assembly',
    outside_labour: 500,
  });
  assert.equal(r1.status, 201, r1.text);
  assert.ok(Number(r1.body.id) > 0);
  createdDwIds.push(Number(r1.body.id));
  assert.equal(r1.body.date, '2026-12-13', 'response must include date YYYY-MM-DD (prevents undefined.slice crash)');
  assert.equal(r1.body.work_date, '2026-12-13');
  assert.equal(r1.body.job_no, openJobNo);
  assert.equal(r1.body.unresolved, null);
  assert.equal(r1.body.auto_created, false);

  const audit1 = await core.get(
    `SELECT action, entity FROM core.audit_log WHERE entity = 'job_daily_work' AND entity_id = ? ORDER BY id DESC LIMIT 1`,
    [Number(r1.body.id)]
  );
  assert.ok(audit1 && audit1.action === 'create');

  // 2. Missing card / vehicle on repair returns 422
  const r422 = await call('op', 'POST', '/api/daily-work', {
    work_date: '2026-12-13',
    mechanic: mechName,
    hours: 1,
    description: 'Missing target test',
  });
  assert.equal(r422.status, 422, r422.text);

  // 3. Service Record logging inherits svc.asset_id and auto-creates container card cleanly with date/job_no
  const rSvc = await call('op', 'POST', '/api/daily-work', {
    work_date: '2026-12-10',
    work_type: 'service',
    service_id: serviceId,
    mechanic: mechName,
    hours: 1.5,
    description: 'Oil & filter PM work',
  });
  assert.equal(rSvc.status, 201, rSvc.text);
  createdDwIds.push(Number(rSvc.body.id));
  assert.equal(rSvc.body.date, '2026-12-10');
  assert.equal(rSvc.body.auto_created, true);
  assert.match(rSvc.body.job_no, /^2026\/12\/R\/G\d+$/);
  const svcDwRow = await cw.get(`SELECT asset_id, job_id, work_type, service_id FROM cw.job_daily_work WHERE id = ?`, [Number(rSvc.body.id)]);
  assert.equal(Number(svcDwRow.asset_id), svcAssetId);
  assert.equal(svcDwRow.work_type, 'service');
  assert.equal(Number(svcDwRow.service_id), serviceId);
  createdCardIds.push(Number(svcDwRow.job_id));

  // 4. General mode with unrecognized asset string resolves into general card with unresolved={raw} and preserves raw text in description
  const unknownVeh = `UNKNOWN-${marker}`;
  const rGenUnres = await call('op', 'POST', '/api/daily-work', {
    work_date: '2026-12-13',
    request_type: 'general',
    asset: unknownVeh,
    mechanic: mechName,
    hours: 1,
    description: 'Bracket welding',
  });
  assert.equal(rGenUnres.status, 201, rGenUnres.text);
  createdDwIds.push(Number(rGenUnres.body.id));
  assert.equal(rGenUnres.body.date, '2026-12-13');
  assert.deepEqual(rGenUnres.body.unresolved, { raw: unknownVeh });
  const unresRow = await cw.get(`SELECT description FROM cw.job_daily_work WHERE id = ?`, [Number(rGenUnres.body.id)]);
  assert.match(unresRow.description, new RegExp(`^${unknownVeh} — Bracket welding$`));

  // 5. Bulk-log resolves text asset codes and skips blank rows
  const rBulk = await call('op', 'POST', '/api/daily-work/bulk-log', {
    date: '2026-12-14',
    entries: [
      { mechanic: '', hours: 0, description: 'blank row' },
      { mechanic: mechName, asset: assetCode, hours: 3, description: 'Brake overhaul', outside_labour: 750 },
      { mechanic: mechName, asset: svcAssetCode, hours: 1, description: 'Grease check' },
    ],
  });
  assert.equal(rBulk.status, 201, rBulk.text);
  assert.equal(rBulk.body.entries_logged, 2);
  assert.equal(rBulk.body.date, '2026-12-14');
  for (const id of rBulk.body.created_ids) createdDwIds.push(Number(id));

  // 6. Guards: CLOSED card write refused (423), non-admin job_id move refused (403), signed-off day lock refused (423)
  const rClosed = await call('op', 'POST', '/api/daily-work', {
    work_date: '2026-12-04',
    job_id: closedJobId,
    mechanic: mechName,
    hours: 1,
    description: 'Should fail on closed card',
  });
  assert.equal(rClosed.status, 423, rClosed.text);

  const rNonAdminMove = await call('op', 'PATCH', `/api/daily-work/${r1.body.id}`, {
    job_id: closedJobId,
  });
  assert.equal(rNonAdminMove.status, 403, rNonAdminMove.text);

  const curAttRow = await core.get(`SELECT value FROM core.settings WHERE key = 'attendance.enabled'`);
  origAttSetting = curAttRow ? curAttRow.value : undefined;
  await core.run(
    `INSERT INTO core.settings (key, value) VALUES ('attendance.enabled', '1')
     ON CONFLICT (key) DO UPDATE SET value = '1'`
  );
  await cw.run(
    `INSERT INTO cw.workday_signoffs (work_date, workshop_id, signed_by, signed_at)
     VALUES ('2026-12-09', 0, ?, NOW())
     ON CONFLICT (work_date, workshop_id) DO UPDATE SET unlocked_at = NULL, signed_at = NOW()`,
    [Number(adminUser.id)]
  );
  const rLocked = await call('op', 'POST', '/api/daily-work', {
    work_date: '2026-12-09',
    job_id: openJobId,
    mechanic: mechName,
    hours: 1,
    description: 'Locked day add',
  });
  assert.equal(rLocked.status, 423, rLocked.text);
});
