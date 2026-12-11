'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

test('PostgreSQL 16 Stores integration', { skip: !process.env.DATABASE_URL }, async (t) => {
  const express = require('express');
  const auth = require('../src/middleware/asyncAuth');
  const { errorHandler } = require('../src/lib/http');
  const { runtimeDb, closeRuntimeDb } = require('../src/db/runtime');
  const { createUser } = require('../src/db/repos/authRepo');
  const { migratePostgres } = require('../src/db/postgres_migrate');
  const db = runtimeDb();
  let server;
  t.after(async () => {
    try { if (server) await new Promise((resolve) => server.close(resolve)); }
    finally { await closeRuntimeDb(); }
  });
  assert.equal(db.client, 'postgres');
  assert.match((await db.get('SHOW server_version')).server_version, /^16\./);
  await migratePostgres(db);
  const marker = randomUUID();
  const role = `pg_stores_${marker}`;
  const password = 'Pg-Stores-Test-4387';
  await db.run('INSERT INTO core.roles (name, label) VALUES (?, ?)', [role, 'PG Stores tester']);
  for (const cap of ['assets.view', 'jobs.create', 'stores.items.edit', 'stores.mrn.create', 'stores.mrn.certify',
    'stores.mrn.approve', 'stores.grn.receive', 'stores.grn.edit', 'stores.issue', 'stores.mtn.edit', 'stores.mtn.approve']) {
    await db.run('INSERT INTO core.role_capabilities (role, capability, granted) VALUES (?, ?, TRUE)', [role, cap]);
  }

  const sites = [];
  const insert = async (sql, args) => Number((await db.run(sql, args, { returning: 'id' })).lastInsertRowid);
  for (const schema of ['cw', 'mtr']) {
    const workshop = await db.get('SELECT id FROM core.workshops WHERE UPPER(code) = ?', [schema.toUpperCase()]);
    const workshopId = workshop ? Number(workshop.id) : await insert('INSERT INTO core.workshops (code, name) VALUES (?, ?)', [schema.toUpperCase(), schema]);
    const storeId = await insert(`INSERT INTO core.store_locations (code, name, store_type, workshop_id)
      VALUES (?, ?, 'SITE_WORKSHOP_STORE', ?)`, [`${schema}-${marker}`, schema, workshopId]);
    const users = {};
    for (const name of ['keeper', 'certifier', 'approver', 'delegate']) {
      users[name] = await createUser({ username: `${schema}_${name}_${marker}`, password, roles: name === 'delegate' ? [] : [role], workshopId });
      await db.run(`INSERT INTO core.store_location_access (user_id, store_location_id, can_request, can_issue, can_receive, can_dispatch)
        VALUES (?, ?, TRUE, TRUE, TRUE, TRUE)`, [users[name].id, storeId]);
    }
    await db.run(`INSERT INTO core.stand_in_delegations (granter_id, stand_in_id, start_date, end_date, reason, created_by)
      VALUES (?, ?, CURRENT_DATE, CURRENT_DATE, 'Test cover', ?)`, [users.approver.id, users.delegate.id, users.approver.id]);
    const code = `PG-${schema}-${marker}`.toUpperCase();
    const assetId = await insert(`INSERT INTO core.assets (code, code_norm, status) VALUES (?, ?, 'active')`, [code, code.replace(/-/g, '')]);
    const requestId = await insert(`INSERT INTO ${schema}.job_requests
      (jr_no, asset_id, workshop_id, description, severity, requested_by_user, approval_status)
      VALUES (?, ?, ?, 'Replace bearing', 'minor', ?, 'approved')`, [code, assetId, workshopId, users.keeper.id]);
    await db.run(`INSERT INTO ${schema}.settings (key, value) VALUES ('stock.block_negative_issue', '1')
      ON CONFLICT (key) DO UPDATE SET value = excluded.value`);
    sites.push({ schema, storeId, assetId, requestId, users, code });
  }

  const app = express();
  app.use(express.json(), require('cookie-parser')(), auth.authenticate);
  app.use('/api/auth', require('../src/routes/auth'));
  app.use('/api/assets', auth.requireAuth, require('../src/routes/assets'));
  app.use('/api/jobcards', auth.requireAuth, require('../src/routes/jobcards'));
  app.use('/api/stores', require('../src/routes/stores'));
  app.use(errorHandler);
  await new Promise((resolve, reject) => { server = app.listen(0, '127.0.0.1', resolve).once('error', reject); });

  async function request(status, method, path, user, body, key) {
    const headers = { 'content-type': 'application/json' };
    if (user) headers.cookie = user.cookie;
    if (key) headers['Idempotency-Key'] = key;
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api${path}`,
      { method, headers, body: JSON.stringify(body) });
    const text = await response.text();
    assert.equal(response.status, status, `${method} ${path}: ${text}`);
    return { data: JSON.parse(text), headers: response.headers };
  }
  const get = async (path, user, status = 200) => (await request(status, 'GET', path, user)).data;
  const post = async (path, user, body, status = 200, key) => (await request(status, 'POST', path, user, body, key)).data;
  async function replayable(path, user, body, status) {
    const key = randomUUID();
    const responses = await Promise.all([1, 2].map(() => request(status, 'POST', path, user, body, key)));
    assert.equal(responses.filter((r) => r.headers.get('Idempotent-Replayed') === 'true').length, 1);
    assert.deepEqual(responses[0].data, responses[1].data);
    return responses[0].data;
  }
  await get('/stores/items', null, 401);
  for (const site of sites) {
    for (const user of Object.values(site.users)) {
      const login = await request(200, 'POST', '/auth/login', null, { username: user.username, password });
      user.cookie = login.headers.get('set-cookie').split(';')[0];
    }
  }

  for (const site of sites) await t.test(`${site.schema} stock and document lifecycle`, async () => {
    const { keeper, certifier, approver, delegate } = site.users;
    const other = sites.find((s) => s !== site);
    await get(`/assets/${site.assetId}`, keeper);
    const { job } = await post('/jobcards', keeper, { job_request_id: site.requestId, ref: site.code }, 201);
    const item = await post('/stores/items', keeper, { name: `Bearing ${site.code}`, balance: 2, is_general: true }, 201);
    const shelf = async () => (await get(`/stores/items?q=${encodeURIComponent(item.name)}`, keeper))[0];
    assert.equal((await shelf()).balance, 2);
    await get(`/stores/items?store_location_id=${other.storeId}`, keeper, 403);
    const { mrn, lines } = await post('/stores/mrn', keeper, { job_id: job.id, lines: [{ store_item_id: item.id, qty: 6 }] }, 201);
    const line = lines[0];
    await post(`/stores/mrn/${mrn.id}/certify`, keeper, {}, 403);
    await post(`/stores/mrn/${mrn.id}/certify`, certifier, {});
    await post(`/stores/mrn/${mrn.id}/approve`, certifier, {}, 403);
    const approved = await post(`/stores/mrn/${mrn.id}/approve`, delegate, { stand_in_for: approver.id });
    assert.equal(approved.approval_status, 'approved');
    assert.equal(approved.approved_by, `${delegate.username} for ${approver.username}`);

    const issueBody = { job_id: job.id, mrn_line_id: line.id, store_item_id: item.id, description: item.name, qty: 1 };
    const { issue } = await replayable('/stores/issues', keeper, issueBody, 201);
    assert.equal(issue.unit_price, null);
    const receipt = await replayable('/stores/grn', keeper, { mrn_line_id: line.id, qty: 6, unit_price: '19.07' }, 201);
    assert.equal(receipt.unit_price, 19.07);
    assert.equal((await shelf()).balance, 7);
    const jobAfter = await get(`/jobcards/${job.id}`, keeper);
    assert.equal(jobAfter.job.total_cost, 19.07);
    assert.equal(Number((await db.get(`SELECT unit_price FROM ${site.schema}.issues WHERE id = ?`, [issue.id])).unit_price), 19.07);
    const retry = randomUUID();
    await post('/stores/issues', keeper, { ...issueBody, qty: 8 }, 409, retry);
    assert.equal(await db.get('SELECT key FROM public.idempotency_keys WHERE key = ?', [retry]), undefined);
    assert.equal((await shelf()).balance, 7);

    const transfer = { from_store_location_id: site.storeId, to_store_location_id: other.storeId, store_item_id: item.id, description: item.name };
    const tooLarge = await post('/stores/mtn', keeper, { ...transfer, qty: 8 }, 201);
    await post(`/stores/mtn/${tooLarge.id}/approve`, approver, {});
    await post(`/stores/mtn/${tooLarge.id}/dispatch`, keeper, {}, 409);
    assert.equal((await shelf()).balance, 7);
    const mtn = await replayable('/stores/mtn', keeper, { ...transfer, qty: 2 }, 201);
    await post(`/stores/mtn/${mtn.id}/dispatch`, keeper, {}, 409);
    await post(`/stores/mtn/${mtn.id}/approve`, keeper, {}, 403);
    await post(`/stores/mtn/${mtn.id}/approve`, approver, {});
    assert.equal((await shelf()).balance, 7);
    const dispatch = await replayable(`/stores/mtn/${mtn.id}/dispatch`, keeper, { driver_name: 'Test driver' }, 200);
    assert.equal(dispatch.status, 'dispatched');
    assert.equal((await shelf()).balance, 5);
    assert.equal(Number((await db.get(`SELECT COUNT(*) AS n FROM ${site.schema}.mtn_approvals WHERE mtn_id = ? AND stage = 'dispatch'`, [mtn.id])).n), 1);
    const incoming = (await get('/stores/mtn', other.users.keeper)).filter((row) => row.mtn_no === `${mtn.mtn_no}/${site.schema.toUpperCase()}`);
    assert.equal(incoming.length, 1);
    assert.equal(incoming[0].status, 'dispatched');
    assert.deepEqual(await get(`/stores/items?q=${encodeURIComponent(item.name)}`, other.users.keeper), []);
  });
});
