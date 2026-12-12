'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN1sAAAAASUVORK5CYII=';

test('PostgreSQL Job Cards integration', {
  skip: process.env.DATABASE_URL ? false : 'Set DATABASE_URL to disposable PostgreSQL 16',
}, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-job-cards-pg-'));
  const env = { DB_PATH: path.join(tmp, 'unused.db'), UPLOAD_DIR: path.join(tmp, 'uploads'), HYDRAULIC_ENABLED: '0' };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const express = require('express');
  const cookieParser = require('cookie-parser');
  const { runtimeDb, closeRuntimeDb } = require('../src/db/runtime');
  const { migratePostgres } = require('../src/db/postgres_migrate');
  const { createUser } = require('../src/db/repos/authRepo');
  const auth = require('../src/middleware/asyncAuth');
  const { errorHandler } = require('../src/lib/http');
  const db = runtimeDb();
  const core = db.withSchema('core');
  const [cw, mtr] = ['cw', 'mtr'].map((schema) => ({ code: schema.toUpperCase(), db: db.withSchema(schema) }));
  const marker = randomUUID().replace(/-/g, '').toUpperCase();
  const role = `pg_jobs_${marker.toLowerCase()}`;
  const password = 'Postgres-Job-Cards-Test-42';
  const accounts = [];
  let server;
  let seeded = false;
  let createdAdminRole = false;

  t.after(async () => {
    try {
      if (server) await new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
      if (!seeded) return;
      for (const site of [cw, mtr]) {
        const s = site.db;
        await s.run(`UPDATE ${s.table('job_requests')} SET job_id = NULL WHERE jr_no = ?`, [site.jrNo]);
        await s.run(`DELETE FROM ${s.table('job_reopens')} WHERE job_id IN
          (SELECT id FROM ${s.table('job_cards')} WHERE ref = ?)`, [site.ref]);
        await s.run(`DELETE FROM ${s.table('job_cards')} WHERE ref IN (?, ?)`, [site.ref, `${site.ref}-legacy`]);
        await s.run(`DELETE FROM ${s.table('job_requests')} WHERE jr_no = ?`, [site.jrNo]);
        if (site.assetId) {
          await s.run(`DELETE FROM ${s.table('vehicle_monthly_costs')} WHERE asset_id = ?`, [site.assetId]);
          await core.run(`DELETE FROM ${core.table('vehicle_holds')} WHERE asset_id = ?`, [site.assetId]);
          await core.run(`DELETE FROM ${core.table('assets')} WHERE id = ?`, [site.assetId]);
        }
      }
      for (const { user } of accounts) {
        await db.run(`DELETE FROM ${db.table('public', 'idempotency_keys')} WHERE user_id = ?`, [user.id]);
        await core.run(`DELETE FROM ${core.table('audit_log')} WHERE user_id = ?`, [user.id]);
        await core.run(`DELETE FROM ${core.table('users')} WHERE id = ?`, [user.id]);
      }
      await core.run(`DELETE FROM ${core.table('role_permissions')} WHERE role = ?`, [role]);
      await core.run(`DELETE FROM ${core.table('role_capabilities')} WHERE role = ?`, [role]);
      await core.run(`DELETE FROM ${core.table('roles')} WHERE name = ?`, [role]);
      if (createdAdminRole) await core.run(`DELETE FROM ${core.table('roles')} WHERE name = 'admin'`);
      for (const site of [cw, mtr]) {
        if (site.createdWorkshop) await core.run(`DELETE FROM ${core.table('workshops')} WHERE id = ?`, [site.id]);
      }
    } finally {
      await closeRuntimeDb();
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  assert.equal(db.client, 'postgres');
  await migratePostgres(db);
  for (const site of [cw, mtr]) {
    site.jrNo = `PG-JR-${marker}-${site.code}`;
    site.ref = `PG-JC-${marker}-${site.code}`;
  }
  seeded = true;
  await core.run(`INSERT INTO ${core.table('roles')} (name, label) VALUES (?, ?)`, [role, 'PG job operator']);
  for (const cap of ['jobs.create', 'jobs.assign_workshop', 'jobs.start', 'jobs.complete', 'jobs.close',
    'jobs.dailywork', 'jobs.parts', 'jobs.approve_transport', 'jobs.approve_operations', 'jobs.reopen']) {
    await core.run(`INSERT INTO ${core.table('role_capabilities')} (role, capability, granted) VALUES (?, ?, TRUE)`, [role, cap]);
  }
  await core.run(`INSERT INTO ${core.table('role_permissions')} (role, module, level) VALUES (?, 'jobs', 'full')`, [role]);
  for (const site of [cw, mtr]) {
    const existing = await core.get(`SELECT id FROM ${core.table('workshops')} WHERE UPPER(code) = ? AND active = TRUE ORDER BY id LIMIT 1`, [site.code]);
    if (existing) {
      site.id = Number(existing.id);
    } else {
      const inserted = await core.run(`INSERT INTO ${core.table('workshops')} (code, name, is_default, own_store)
        VALUES (?, ?, ?, TRUE)`, [site.code, `PG ${site.code}`, site === cw], { returning: 'id' });
      site.id = Number(inserted.lastInsertRowid);
      site.createdWorkshop = true;
    }
    site.assetCode = `PG-JOBS-${marker}-${site.code}`;
    const asset = await core.run(`INSERT INTO ${core.table('assets')} (code, code_norm, status) VALUES (?, ?, 'active')`,
      [site.assetCode, site.assetCode.replace(/-/g, '')], { returning: 'id' });
    site.assetId = Number(asset.lastInsertRowid);
    // Separate users exercise the production segregation-of-duties checks.
    for (const name of ['operator', 'certifier', 'approver']) {
      const user = await createUser({ username: `${role}_${site.code.toLowerCase()}_${name}`, password, roles: [role], workshopId: site.id });
      site[name] = { user };
      accounts.push(site[name]);
    }
    const s = site.db;
    const { lastInsertRowid } = await s.run(`INSERT INTO ${s.table('job_requests')}
      (jr_no, asset_id, workshop_id, description, severity, requested_by_user, certified_by, certified_at,
        approved_by, approved_at) VALUES (?, ?, ?, ?, 'minor', ?, ?, CURRENT_TIMESTAMP, ?, CURRENT_TIMESTAMP)`,
    [site.jrNo, site.assetId, site.id, `Replace a worn seal (${site.code})`, site.operator.user.id,
      site.certifier.user.username, site.approver.user.username], { returning: 'id' });
    site.requestId = Number(lastInsertRowid);
    for (const [stage, approver] of [['certify', site.certifier], ['approve', site.approver]]) {
      await s.run(`INSERT INTO ${s.table('job_request_approvals')}
        (job_request_id, stage, approver_id, decision) VALUES (?, ?, ?, 'approved')`, [site.requestId, stage, approver.user.id]);
    }
  }

  const adminRole = await core.run(`INSERT INTO ${core.table('roles')} (name, label) VALUES ('admin', 'Administrator')
    ON CONFLICT (name) DO NOTHING`, []);
  createdAdminRole = adminRole.changes === 1;
  const admin = { user: await createUser({ username: `${role}_admin`, password, roles: ['admin'], workshopId: cw.id }) };
  accounts.push(admin);

  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use(auth.authenticate);
  app.use((req, _res, next) => {
    const site = [cw, mtr].find((candidate) => candidate.id === req.user?.workshop_id);
    if (site) {
      const activeContext = { activeWorkshopId: site.id, activeProjectId: null, isAllSitesMode: false };
      req.activeContext = activeContext;
      Object.assign(req.user, activeContext, { activeContext });
    }
    next();
  });
  app.use('/api/auth', require('../src/routes/auth'));
  app.use('/api/jobcards', auth.requireAuth, require('../src/routes/jobcards'));
  app.use(errorHandler);
  await new Promise((resolve, reject) => {
    server = app.listen(0, '127.0.0.1', resolve).once('error', reject);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;

  async function request(status, method, route, account, body, key) {
    const headers = {};
    if (account) headers.cookie = account.cookie;
    if (key) headers['idempotency-key'] = key;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(`${origin}${route}`, { method, headers, body: JSON.stringify(body) });
    const payload = await response.text();
    assert.equal(response.status, status, `${method} ${route}: ${payload}`);
    return { body: JSON.parse(payload), headers: response.headers };
  }
  async function get(route, account) {
    return (await request(200, 'GET', route, account)).body;
  }
  async function post(status, route, account, body, key) {
    return (await request(status, 'POST', route, account, body, key)).body;
  }

  async function replayableTransition(url, account, body, key) {
    const fresh = await request(200, 'POST', url, account, body, key);
    assert.equal(fresh.headers.has('idempotent-replayed'), false);
    const replay = await request(200, 'POST', url, account, body, key);
    assert.equal(replay.headers.get('idempotent-replayed'), 'true');
    assert.deepEqual(replay.body, fresh.body);
    return fresh.body;
  }

  for (const account of accounts) {
    const login = await request(200, 'POST', '/api/auth/login', null, { username: account.user.username, password });
    account.cookie = login.headers.get('set-cookie')?.split(';')[0];
    assert.match(account.cookie, /^wo_session=/);
  }
  await request(401, 'GET', '/api/jobcards');
  await post(400, '/api/jobcards', cw.operator, {});

  for (const site of [cw, mtr]) {
    const { operator, certifier, approver, jrNo, assetId, ref } = site;
    const description = `Replace a worn seal (${site.code})`;
    const card = { job_request_id: site.requestId, ref };
    assert.equal((await post(409, '/api/jobcards', operator, card)).approval_status, 'requested');
    await site.db.run(`UPDATE ${site.db.table('job_requests')} SET approval_status = 'approved' WHERE id = ?`, [site.requestId]);
    const other = site === cw ? mtr : cw;
    await post(403, '/api/jobcards', operator, { ...card, workshop_id: other.id });

    const createBody = { ...card, description: 'Unsigned replacement', note: 'Check hose routing' };
    const createKey = `pg-create-${marker}-${site.code}`;
    const responses = await Promise.all([1, 2].map(() => request(201, 'POST', '/api/jobcards', operator, createBody, createKey)));
    const fresh = responses.filter(({ headers }) => !headers.has('idempotent-replayed'));
    assert.equal(fresh.length, 1);
    const [{ body: opened }] = fresh;
    assert.deepEqual(responses.map(({ body }) => body), [opened, opened]);
    const { job } = opened;
    site.job = job;
    assert.ok(Number.isInteger(job.id) && job.id > 0);
    assert.match(job.job_no, /^\d{4}\/\d{1,2}\/R\/\d+$/);
    assert.deepEqual([job.asset_id, job.workshop_id, job.job_request_id, job.status], [assetId, site.id, site.requestId, 'APPROVED_OPERATIONS']);
    assert.equal(job.description, `${description}\n\nWorkshop note: Check hose routing`);
    assert.equal((await post(409, '/api/jobcards', operator, card)).job.id, job.id);
    assert.equal(opened.request.jr_no, jrNo);
    const detail = await get(`/api/jobcards/${job.id}`, operator);
    assert.equal(detail.job.id, job.id);
    assert.deepEqual(detail.approvals.map((row) => row.approver_id).sort((a, b) => a - b), [certifier.user.id, approver.user.id]);
    assert.equal(detail.inspections.stages.BEFORE_WORK.unlocked, true);
    assert.equal(detail.inspections.stages.AFTER_WORK.unlocked, false);
  }

  for (const [site, other] of [[cw, mtr], [mtr, cw]]) {
    const rows = await get(`/api/jobcards?q=${marker}&open=1`, site.operator);
    assert.deepEqual(rows.map((row) => [row.id, row.job_no]), [[site.job.id, site.job.job_no]]);
    assert.deepEqual(await get(`/api/jobcards?asset_id=${other.assetId}`, site.operator), []);
    const own = await site.db.all(`SELECT j.ref, r.jr_no FROM ${site.db.table('job_cards')} j
      JOIN ${site.db.table('job_requests')} r ON r.id = j.job_request_id AND r.job_id = j.id
      WHERE j.ref IN (?, ?)`, [site.ref, other.ref]);
    assert.deepEqual(own, [{ ref: site.ref, jr_no: site.jrNo }]);
    assert.equal((await get(`/api/jobcards/${site.job.id}`, site.operator)).job.ref, site.ref);
  }

  const { operator, certifier, approver } = cw;
  const legacyNo = `1999/1/R/${parseInt(marker.slice(0, 10), 16)}`;
  const legacy = await cw.db.run(`INSERT INTO ${cw.db.table('job_cards')}
    (job_no, ref, description, workshop_id, status, is_historical)
    VALUES (?, ?, 'Imported test card', ?, 'REQUESTED', TRUE)`, [legacyNo, `${cw.ref}-legacy`, cw.id], { returning: 'id' });
  const legacyUrl = `/api/jobcards/${legacy.lastInsertRowid}`;
  const locked = await get(`${legacyUrl}/inspections`, operator);
  assert.equal(locked.stages.BEFORE_WORK.unlocked, false);
  const legacyTransitionUrl = `${legacyUrl}/transition`;
  assert.equal((await replayableTransition(legacyTransitionUrl, certifier, { to: 'APPROVED_TRANSPORT' }, `pg-transport-${marker}`)).status, 'APPROVED_TRANSPORT');
  const selfApproval = await post(403, legacyTransitionUrl, certifier, { to: 'APPROVED_OPERATIONS' });
  assert.match(selfApproval.error, /segregation of duties/i);
  assert.equal((await replayableTransition(legacyTransitionUrl, approver, { to: 'APPROVED_OPERATIONS' }, `pg-operations-${marker}`)).status, 'APPROVED_OPERATIONS');
  const approved = await get(legacyUrl, operator);
  assert.equal(approved.inspections.stages.BEFORE_WORK.unlocked, true);
  assert.deepEqual(approved.approvals.map((row) => [row.role, row.approver_id]).sort(), [
    ['operational_manager', approver.user.id], ['transport_manager', certifier.user.id],
  ]);

  const jobUrl = `/api/jobcards/${cw.job.id}`;
  const transitionUrl = `${jobUrl}/transition`;
  const move = (status, to, key) => post(status, transitionUrl, operator, { to }, key);
  await move(400, 'CLOSED');
  const assignKey = `pg-jobs-${marker}`;
  const assigned = await move(200, 'IN_WORKSHOP', assignKey);
  assert.equal(assigned.status, 'IN_WORKSHOP');
  const replay = await request(200, 'POST', transitionUrl, operator, { to: 'IN_WORKSHOP' }, assignKey);
  assert.equal(replay.headers.get('idempotent-replayed'), 'true');
  assert.deepEqual(replay.body, assigned);
  await move(409, 'IN_PROGRESS', assignKey);
  assert.equal((await move(200, 'IN_PROGRESS')).status, 'IN_PROGRESS');
  assert.ok((await get(jobUrl, operator)).nextStates.includes('WORK_COMPLETE'));

  const photoBody = { dataUrl: `data:image/png;base64,${png}`, filename: 'seal.png', caption: 'Seal before repair' };
  const photoRoute = (stage) => `${jobUrl}/inspections/${stage}/HYDRAULIC/photos`;
  await post(409, photoRoute('AFTER_WORK'), operator, photoBody);
  const uploaded = await post(201, photoRoute('BEFORE_WORK'), operator, photoBody);
  assert.equal(uploaded.inspections.stages.BEFORE_WORK.photo_count, 1);
  assert.equal(uploaded.photo.uploaded_by_id, operator.user.id);
  assert.match(uploaded.photo.image_url, /^\/uploads\/inspections\//);
  assert.deepEqual(fs.readFileSync(path.join(env.UPLOAD_DIR, uploaded.photo.file_path)), Buffer.from(png, 'base64'));
  const notes = await request(200, 'PUT', `${jobUrl}/inspections/BEFORE_WORK/HYDRAULIC/notes`, operator, { notes: 'Seal visibly worn' });
  assert.equal(notes.body.record.notes, 'Seal visibly worn');

  const [work] = await post(201, `${jobUrl}/daily-work`, operator, { description: 'External pressure test', is_external: true, external_value: 19.25 });
  assert.equal(work.job_id, cw.job.id);
  const part = await post(201, `${jobUrl}/parts`, operator, { source_type: 'external', description: 'Replacement seal', qty: 2 });
  assert.equal(part.unit_price, null);
  assert.equal((await move(200, 'WORK_COMPLETE')).status, 'WORK_COMPLETE');
  const afterPhoto = await post(201, photoRoute('AFTER_WORK'), operator, { ...photoBody, caption: 'Seal after repair' });
  assert.equal(afterPhoto.inspections.stages.AFTER_WORK.photo_count, 1);
  const blocked = await move(409, 'CLOSED');
  assert.ok(blocked.missing.some((item) => /Replacement seal.*awaiting price/.test(item)));
  assert.equal((await get(jobUrl, operator)).readiness.ready, false);
  await request(200, 'PATCH', `${jobUrl}/parts/${part.id}`, operator, { unit_price: 7.13 });
  assert.equal((await get(jobUrl, operator)).readiness.ready, true);
  const closed = await replayableTransition(transitionUrl, operator, { to: 'CLOSED' }, `pg-close-${marker}`);
  assert.equal(closed.status, 'CLOSED');
  assert.ok(closed.closed_at);
  await post(409, photoRoute('AFTER_WORK'), operator, photoBody);
  const detail = await get(jobUrl, operator);
  assert.deepEqual(detail.dailyWork.map((row) => row.id), [work.id]);
  assert.deepEqual(detail.parts.map((row) => row.id), [part.id]);
  assert.equal(detail.readiness.ready, true);
  assert.equal(detail.cost.total_cost, 14.26);
  assert.equal(Number(detail.snapshot.total_cost), 14.26);
  assert.equal(detail.inspections.total_photos, 2);
  assert.equal(detail.inspections.stages.AFTER_WORK.can_edit, false);

  const snapshots = await cw.db.all(`SELECT j.status, j.total_cost, s.total_cost AS snapshot_cost,
      pg_typeof(s.snapshot_json)::text AS snapshot_type, s.snapshot_json
    FROM ${cw.db.table('job_cards')} j JOIN ${cw.db.table('job_costs')} s ON s.job_id = j.id WHERE j.id = ?`, [cw.job.id]);
  assert.equal(snapshots.length, 1);
  const [persisted] = snapshots;
  assert.equal(persisted.snapshot_type, 'jsonb');
  assert.equal(persisted.snapshot_json.total_cost, 14.26);
  // Recorded external work is excluded from the total. The two priced parts cost 14.26.
  assert.deepEqual([persisted.status, Number(persisted.total_cost), Number(persisted.snapshot_cost)], ['CLOSED', 14.26, 14.26]);
  const audit = await core.all(`SELECT action FROM ${core.table('audit_log')}
    WHERE user_id = ? AND entity = 'job_card' AND entity_id = ? ORDER BY id`, [operator.user.id, cw.job.id]);
  assert.equal(audit.filter(({ action }) => action === 'create').length, 1);
  assert.equal(audit.filter(({ action }) => action === 'transition').length, 4);
  const photos = await cw.db.all(`SELECT stage, caption FROM ${cw.db.table('job_card_inspection_photos')} WHERE job_card_id = ? ORDER BY id`, [cw.job.id]);
  assert.deepEqual(photos, [{ stage: 'BEFORE_WORK', caption: 'Seal before repair' }, { stage: 'AFTER_WORK', caption: 'Seal after repair' }]);
  const reopenBody = { to: 'IN_PROGRESS', reason: 'Recheck the seal under load' };
  assert.ok((await get('/api/auth/me', operator)).caps.includes('jobs.reopen'));
  const denied = await post(403, transitionUrl, operator, reopenBody);
  assert.match(denied.error, /only an administrator/i);
  assert.equal((await get(jobUrl, operator)).job.status, 'CLOSED');
  const reopened = await replayableTransition(transitionUrl, admin, reopenBody, `pg-reopen-${marker}`);
  assert.equal(reopened.status, 'IN_PROGRESS');
  assert.equal(reopened.closed_at, null);
  const reopens = await cw.db.all(`SELECT reopened_by, reason, prev_status, prev_total_cost FROM ${cw.db.table('job_reopens')}
    WHERE job_id = ?`, [cw.job.id]);
  assert.deepEqual(reopens.map((row) => [Number(row.reopened_by), row.reason, row.prev_status, Number(row.prev_total_cost)]),
    [[admin.user.id, reopenBody.reason, 'CLOSED', 14.26]]);

  const remote = await mtr.db.get(`SELECT status, total_cost FROM ${mtr.db.table('job_cards')} WHERE id = ?`, [mtr.job.id]);
  assert.deepEqual([remote.status, Number(remote.total_cost)], ['APPROVED_OPERATIONS', 0]);
  assert.equal((await get(`/api/jobcards/${mtr.job.id}`, mtr.operator)).inspections.total_photos, 0);
});
