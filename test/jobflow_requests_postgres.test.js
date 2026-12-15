'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('PostgreSQL job flow steps, service fulfillment filter, SoD/seal rules, and 409 duplicate guards', {
  skip: process.env.DATABASE_URL ? false : 'Set DATABASE_URL to disposable PostgreSQL 16',
}, async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-jf-pg-'));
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
  const password = `PgJobFlow!${marker}`;
  const createdUsers = [];
  const createdRoles = [];
  const createdAssetIds = [];
  const createdJrIds = [];
  const createdCardIds = [];
  const createdServiceIds = [];
  let createdWorkshopId = null;
  let listener = null;

  t.after(async () => {
    try {
      if (listener) await new Promise((resolve) => listener.close(resolve));
      if (app.io) await new Promise((resolve) => app.io.close(resolve));
      const db = runtimeDb();
      const cw = db.withSchema('cw');
      const core = coreDb();
      if (createdCardIds.length) {
        await cw.run(`UPDATE ${cw.table('job_requests')} SET job_id = NULL WHERE job_id = ANY(?::bigint[])`, [createdCardIds]);
        await cw.run(`DELETE FROM ${cw.table('job_reopen_requests')} WHERE job_id = ANY(?::bigint[])`, [createdCardIds]);
        await cw.run(`DELETE FROM ${cw.table('job_reopens')} WHERE job_id = ANY(?::bigint[])`, [createdCardIds]);
        await cw.run(`DELETE FROM ${cw.table('job_approvals')} WHERE job_id = ANY(?::bigint[])`, [createdCardIds]);
        await cw.run(`DELETE FROM ${cw.table('job_cards')} WHERE id = ANY(?::bigint[])`, [createdCardIds]);
      }
      if (createdServiceIds.length) {
        await cw.run(`UPDATE ${cw.table('job_requests')} SET service_id = NULL WHERE service_id = ANY(?::bigint[])`, [createdServiceIds]);
        await cw.run(`DELETE FROM ${cw.table('service_jobs')} WHERE id = ANY(?::bigint[])`, [createdServiceIds]);
      }
      if (createdJrIds.length) {
        await cw.run(`DELETE FROM ${cw.table('job_request_approvals')} WHERE job_request_id = ANY(?::bigint[])`, [createdJrIds]);
        await cw.run(`DELETE FROM ${cw.table('job_requests')} WHERE id = ANY(?::bigint[])`, [createdJrIds]);
      }
      if (createdAssetIds.length) {
        await core.run(`DELETE FROM ${core.table('asset_aliases')} WHERE asset_id = ANY(?::bigint[])`, [createdAssetIds]);
        await core.run(`DELETE FROM ${core.table('assets')} WHERE id = ANY(?::bigint[])`, [createdAssetIds]);
      }
      await core.run(`DELETE FROM ${core.table('asset_aliases')} WHERE raw_text LIKE ?`, [`UNKNOWN-${marker}%`]);
      await core.run(`DELETE FROM ${core.table('assets')} WHERE code LIKE ?`, [`UNKNOWN-${marker}%`]);
      if (createdUsers.length) {
        const uids = createdUsers.map((u) => Number(u.id));
        await core.run(`DELETE FROM ${core.table('sessions')} WHERE user_id = ANY(?::bigint[])`, [uids]);
        await core.run(`DELETE FROM ${core.table('audit_log')} WHERE user_id = ANY(?::bigint[])`, [uids]);
        await core.run(`DELETE FROM ${core.table('users')} WHERE id = ANY(?::bigint[])`, [uids]);
      }
      for (const r of createdRoles) {
        await core.run(`DELETE FROM ${core.table('role_permissions')} WHERE role = ?`, [r]);
        await core.run(`DELETE FROM ${core.table('role_capabilities')} WHERE role = ?`, [r]);
        await core.run(`DELETE FROM ${core.table('roles')} WHERE name = ?`, [r]);
      }
      if (createdWorkshopId) {
        await core.run(`DELETE FROM ${core.table('workshops')} WHERE id = ?`, [createdWorkshopId]);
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

  // Ensure capability catalog + role setup for clean-room DBs
  const opRole = `pg_jf_op_${marker.toLowerCase()}`;
  const certRole = `pg_jf_cert_${marker.toLowerCase()}`;
  const apprRole = `pg_jf_appr_${marker.toLowerCase()}`;
  createdRoles.push(opRole, certRole, apprRole);

  for (const r of createdRoles) {
    await core.run(`INSERT INTO core.roles (name, label, active) VALUES (?, ?, TRUE) ON CONFLICT (name) DO NOTHING`, [r, r]);
    for (const mod of ['jobs', 'jobrequests', 'services', 'assets']) {
      await core.run(`INSERT INTO core.role_permissions (role, module, level) VALUES (?, ?, 'full')`, [r, mod]);
    }
  }
  const grantCaps = async (roleName, capList) => {
    for (const c of capList) {
      await core.run(
        `INSERT INTO core.role_capabilities (role, capability, granted) VALUES (?, ?, TRUE)
         ON CONFLICT (role, capability) DO UPDATE SET granted = TRUE`,
        [roleName, c]
      );
    }
  };

  await grantCaps(opRole, ['jobrequests.view', 'jobrequests.create', 'jobrequests.edit', 'jobs.view', 'jobs.create', 'services.view', 'services.create', 'assets.view']);
  await grantCaps(certRole, ['jobrequests.view', 'jobrequests.certify', 'jobs.view', 'jobs.approve_transport', 'assets.view']);
  await grantCaps(apprRole, ['jobrequests.view', 'jobrequests.approve', 'jobrequests.reject', 'jobs.view', 'jobs.approve_operations', 'services.view', 'services.create', 'assets.view']);

  const adminUser = await createUser({
    username: `pg_jf_admin_${marker.toLowerCase()}`,
    fullName: 'PG JF Admin',
    password,
    roles: ['admin'],
    workshopId: Number(ws.id),
    mustChangePassword: false,
  });
  const raiser = await createUser({
    username: `pg_jf_raiser_${marker.toLowerCase()}`,
    fullName: 'PG JF Raiser',
    password,
    roles: [opRole, certRole, apprRole],
    workshopId: Number(ws.id),
    mustChangePassword: false,
  });
  const certifier = await createUser({
    username: `pg_jf_certifier_${marker.toLowerCase()}`,
    fullName: 'PG JF Certifier',
    password,
    roles: [certRole, apprRole],
    workshopId: Number(ws.id),
    mustChangePassword: false,
  });
  const approver = await createUser({
    username: `pg_jf_approver_${marker.toLowerCase()}`,
    fullName: 'PG JF Approver',
    password,
    roles: [apprRole],
    workshopId: Number(ws.id),
    mustChangePassword: false,
  });
  createdUsers.push(adminUser, raiser, certifier, approver);

  const assetCode = `PGJF-${marker}`;
  const assetRes = await core.run(
    `INSERT INTO core.assets (code, code_norm, ec_code, status, in_register) VALUES (?, ?, ?, 'active', 1)`,
    [assetCode, assetCode.replace(/\W/g, ''), assetCode],
    { returning: 'id' }
  );
  const assetId = Number(assetRes.lastInsertRowid);
  createdAssetIds.push(assetId);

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
    assert.equal(res.status, 200, `login failed for ${user.username}: ${await res.clone().text()}`);
    return (res.headers.get('set-cookie') || '').split(';')[0];
  };

  const cookies = {
    admin: await login(adminUser),
    raiser: await login(raiser),
    certifier: await login(certifier),
    approver: await login(approver),
  };

  const call = async (who, method, urlPath, body) => {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        cookie: cookies[who],
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    return { status: res.status, body: json, text };
  };

  // 1. POST /api/job-requests: resolves asset string, preserves service_type, returns { request, unresolved, open_job }, logs audit
  const jrNoSvc = `PGJR-SVC-${marker}`;
  const createSvcJr = await call('raiser', 'POST', '/api/job-requests', {
    jr_no: jrNoSvc,
    asset: assetCode,
    type: 'service',
    service_type: '500 Hr PM',
    description: 'PG 500 Hr scheduled service',
  });
  assert.equal(createSvcJr.status, 201, createSvcJr.text);
  assert.ok(createSvcJr.body.request, 'response must wrap created row in request');
  assert.equal(createSvcJr.body.unresolved, null);
  assert.ok('open_job' in createSvcJr.body, 'response must include open_job key');
  const svcJrId = Number(createSvcJr.body.request.id);
  createdJrIds.push(svcJrId);
  assert.equal(Number(createSvcJr.body.request.asset_id), assetId);
  assert.equal(createSvcJr.body.request.service_type, '500 Hr PM');
  assert.equal(Number(createSvcJr.body.request.requested_by_user), Number(raiser.id));

  const auditRow = await core.get(
    `SELECT action, entity_id FROM core.audit_log WHERE entity = 'job_request' AND entity_id = ? ORDER BY id DESC LIMIT 1`,
    [svcJrId]
  );
  assert.ok(auditRow && auditRow.action === 'create', 'audit_log must record job_request creation');

  // Unresolved asset text creates placeholder/unresolved item
  const createUnres = await call('raiser', 'POST', '/api/job-requests', {
    asset: `UNKNOWN-${marker}`,
    type: 'repair',
    description: 'Unknown vehicle string check',
  });
  assert.equal(createUnres.status, 201, createUnres.text);
  createdJrIds.push(Number(createUnres.body.request.id));
  if (createUnres.body.request.asset_id) createdAssetIds.push(Number(createUnres.body.request.asset_id));
  assert.ok(createUnres.body.unresolved && createUnres.body.unresolved.raw === `UNKNOWN-${marker}`);

  // Duplicate jr_no returns 409 Conflict
  const dupJr = await call('raiser', 'POST', '/api/job-requests', {
    jr_no: jrNoSvc,
    asset_id: assetId,
    type: 'service',
    description: 'Duplicate JR number test',
  });
  assert.equal(dupJr.status, 409, dupJr.text);

  // 2. Segregation of duties & certification seal
  const selfCert = await call('raiser', 'POST', `/api/job-requests/${svcJrId}/certify`, {});
  assert.equal(selfCert.status, 403, selfCert.text);

  const toCertRaiser = await call('raiser', 'GET', '/api/job-flow/requests?step=to_certify');
  assert.equal(toCertRaiser.status, 200);
  const mineToCert = toCertRaiser.body.rows.find((r) => Number(r.id) === svcJrId);
  assert.ok(mineToCert && mineToCert.can && mineToCert.can.certify === false);

  const certRes = await call('certifier', 'POST', `/api/job-requests/${svcJrId}/certify`, {});
  assert.equal(certRes.status, 200, certRes.text);
  assert.ok(certRes.body.certified_seal);

  // Tamper after certification -> approve refuses 409 & withdraws certification
  await cw.run(`UPDATE cw.job_requests SET description = 'Tampered after seal' WHERE id = ?`, [svcJrId]);
  const tamperedApprove = await call('approver', 'POST', `/api/job-requests/${svcJrId}/approve`, {});
  assert.equal(tamperedApprove.status, 409, tamperedApprove.text);
  assert.equal(tamperedApprove.body.recertification_required, true);

  // Re-certify -> raiser cannot self-approve (403) -> certifier cannot self-approve (403) -> approver approves (200)
  assert.equal((await call('certifier', 'POST', `/api/job-requests/${svcJrId}/certify`, {})).status, 200);
  const selfAppr = await call('raiser', 'POST', `/api/job-requests/${svcJrId}/approve`, {});
  assert.equal(selfAppr.status, 403, selfAppr.text);
  const certSelfAppr = await call('certifier', 'POST', `/api/job-requests/${svcJrId}/approve`, {});
  assert.equal(certSelfAppr.status, 403, certSelfAppr.text);

  const apprRes = await call('approver', 'POST', `/api/job-requests/${svcJrId}/approve`, {});
  assert.equal(apprRes.status, 200, apprRes.text);
  assert.equal(apprRes.body.request.approval_status, 'approved');

  // Unapproved repair JR should fail 409 if passed to /api/filters/services
  const unapprovedJrId = Number(createUnres.body.request.id);
  const unapprSvc = await call('approver', 'POST', '/api/filters/services', {
    asset_id: assetId,
    service_date: '2026-12-10',
    job_request_id: unapprovedJrId,
    performed_by_type: 'INTERNAL_WORKSHOP',
    labour_mode: 'FIXED',
    labour_charge: 500,
  });
  assert.equal(unapprSvc.status, 409, unapprSvc.text);

  // 3. Before service creation: approved service JR is in open & to_open, NOT in approved
  const preOpen = await call('admin', 'GET', '/api/job-flow/requests?step=open');
  const preToOpen = await call('admin', 'GET', '/api/job-flow/requests?step=to_open');
  const preApproved = await call('admin', 'GET', '/api/job-flow/requests?step=approved');
  assert.equal(preOpen.status, 200);
  assert.ok(preOpen.body.rows.some((r) => Number(r.id) === svcJrId));
  assert.ok(preToOpen.body.rows.some((r) => Number(r.id) === svcJrId));
  assert.equal(preApproved.body.rows.some((r) => Number(r.id) === svcJrId), false);

  // Create service linked to approved service JR
  const svcNo = `2026/12/S/PG${marker.slice(0, 4)}`;
  const svcCreate = await call('approver', 'POST', '/api/filters/services', {
    asset_id: assetId,
    service_date: '2026-12-10',
    job_no: svcNo,
    job_request_id: svcJrId,
    performed_by_type: 'INTERNAL_WORKSHOP',
    labour_mode: 'FIXED',
    labour_charge: 750,
  });
  assert.equal(svcCreate.status, 201, svcCreate.text);
  const svcId = Number(svcCreate.body.service.id);
  createdServiceIds.push(svcId);

  // Second service creation for same fulfilled job_request_id must fail 409
  const dupSvc = await call('approver', 'POST', '/api/filters/services', {
    asset_id: assetId,
    service_date: '2026-12-11',
    job_no: `${svcNo}-B`,
    job_request_id: svcJrId,
    performed_by_type: 'INTERNAL_WORKSHOP',
    labour_mode: 'FIXED',
    labour_charge: 750,
  });
  assert.equal(dupSvc.status, 409, dupSvc.text);

  // After service creation: JR leaves open & to_open and moves into approved with service_id & service_job_no
  const postOpen = await call('admin', 'GET', '/api/job-flow/requests?step=open');
  const postToOpen = await call('admin', 'GET', '/api/job-flow/requests?step=to_open');
  const postApproved = await call('admin', 'GET', '/api/job-flow/requests?step=approved');
  assert.equal(postOpen.body.rows.some((r) => Number(r.id) === svcJrId), false, 'fulfilled service JR must NOT stay in step=open');
  assert.equal(postToOpen.body.rows.some((r) => Number(r.id) === svcJrId), false, 'fulfilled service JR must NOT stay in step=to_open');
  const appRow = postApproved.body.rows.find((r) => Number(r.id) === svcJrId);
  assert.ok(appRow, 'fulfilled service JR must appear in step=approved');
  assert.equal(Number(appRow.service_id), svcId);
  assert.equal(appRow.service_job_no, svcNo);
  assert.equal(Number(postOpen.body.counts.open), Number(preOpen.body.counts.open) - 1);
  assert.equal(Number(postToOpen.body.counts.to_open), Number(preToOpen.body.counts.to_open) - 1);
  assert.equal(Number(postApproved.body.counts.approved), Number(preApproved.body.counts.approved) + 1);

  // 4. Create approved repair JR + cards in distinct workflow states; assert step filters never dump job_requests
  const repairJr = await call('raiser', 'POST', '/api/job-requests', {
    jr_no: `PGJR-REP-${marker}`,
    asset_id: assetId,
    type: 'repair',
    description: 'Repair request must not leak into card approval tabs',
  });
  assert.equal(repairJr.status, 201, repairJr.text);
  const repairJrId = Number(repairJr.body.request.id);
  createdJrIds.push(repairJrId);
  assert.equal((await call('certifier', 'POST', `/api/job-requests/${repairJrId}/certify`, {})).status, 200);
  assert.equal((await call('approver', 'POST', `/api/job-requests/${repairJrId}/approve`, {})).status, 200);

  const insertCard = async (suffix, status, approvedTransportAt = null) => {
    const r = await cw.run(
      `INSERT INTO cw.job_cards (job_no, asset_id, workshop_id, type, description, status, is_historical, requested_at, approved_transport_at)
       VALUES (?, ?, ?, 'repair', ?, ?, FALSE, NOW(), ?)`,
      [`2026/12/R/${marker}-${suffix}`, assetId, Number(ws.id), `Card ${suffix}`, status, approvedTransportAt],
      { returning: 'id' }
    );
    const id = Number(r.lastInsertRowid);
    createdCardIds.push(id);
    return id;
  };
  const reqCardId = await insertCard('T', 'REQUESTED');
  const opsCardId = await insertCard('O', 'APPROVED_TRANSPORT', '2026-12-10T00:00:00.000Z');
  const rejCardId = await insertCard('X', 'REJECTED');
  await cw.run(
    `INSERT INTO cw.job_reopen_requests (job_id, requested_by, reason, status) VALUES (?, ?, 'Check reopen list', 'pending')`,
    [reqCardId, Number(adminUser.id)]
  );

  for (const [stepName, expectedCardId] of [
    ['transport', reqCardId],
    ['operations', opsCardId],
    ['reopen', reqCardId],
    ['rejected', rejCardId],
  ]) {
    const res = await call('admin', 'GET', `/api/job-flow/requests?step=${stepName}`);
    assert.equal(res.status, 200, `${stepName}: ${res.text}`);
    assert.equal(res.body.rows.some((r) => Number(r.id) === repairJrId && !r.job_no), false, `${stepName} must not leak raw job_requests`);
    assert.ok(res.body.rows.some((r) => Number(stepName === 'reopen' ? r.job_id : r.id) === expectedCardId), `${stepName} must include expected card ${expectedCardId}`);
  }
  const stuckRes = await call('admin', 'GET', '/api/job-flow/requests?step=stuck');
  assert.equal(stuckRes.status, 200, stuckRes.text);
  assert.equal(stuckRes.body.rows.some((r) => Number(r.id) === repairJrId && !r.job_no), false, 'stuck must not leak raw job_requests');

  // 5. Creating a new JR on an asset with an existing open card populates open_job
  const jrWithOpen = await call('raiser', 'POST', '/api/job-requests', {
    jr_no: `PGJR-OPN-${marker}`,
    asset_id: assetId,
    type: 'repair',
    description: 'Second request while card open',
  });
  assert.equal(jrWithOpen.status, 201, jrWithOpen.text);
  createdJrIds.push(Number(jrWithOpen.body.request.id));
  assert.ok(jrWithOpen.body.open_job && Number(jrWithOpen.body.open_job.id) === reqCardId);
});
