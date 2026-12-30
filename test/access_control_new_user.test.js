'use strict';

/**
 * Access Control & New User Activities Regression Suite
 *
 * Part A (Offline Unit & Static Guardrails — always runs in `npm run test:unit`, zero DB):
 *   1. Packaging, zero new SQL migrations beyond 009, and zero DELETE FROM core.role_capabilities/role_permissions.
 *   2. BUILT_IN_ROLES completeness (25 roles) and Option 1 SoD-clean fresh default seeding
 *      (`workshop` has `jobs.create` and omits `jobs.close`; `manager` has `jobs.close` and omits `jobs.create`).
 *   3. `FUNCTIONAL_SECTIONS` in `src/routes/access.js` and `permissions.SECTIONS` cover all 355 capabilities
 *      (including `hydraulic`, `running_charts`, and `attendance`) with valid preset keys.
 *   4. `public/modules/access_control.js` CSP & syntax hygiene (`vm.Script`, zero inline HTML event handlers,
 *      zero `javascript:`, zero `<script>`, and wizard regression markers).
 *
 * Part B (Live PostgreSQL 16 HTTP Integration — gated on `DATABASE_URL`):
 *   - Idempotent `migratePostgres()` / `ensureRoleDefaultsPg()` populates all 25 roles, role_permissions,
 *     and role_capabilities without ever re-granting an explicit revocation (`granted = FALSE` / `level = 'none'`).
 *   - Newly created non-admin users (`site_storekeeper`, `workshop`, `manager`) with 0 overrides immediately
 *     inherit full role activities across `POST /api/users`, `GET /api/access/people`,
 *     `GET /api/access/people/:id`, `POST /api/auth/login`, and `GET /api/auth/me`.
 *   - Atomic provisioning of `workshop_id`, `store_location_id`, `approval_limit`, `core.user_workshops`,
 *     `core.store_location_access`, `updated_by` on override rows, boolean `'false'` normalization,
 *     and clean 400 rollback on unknown `store_location_id`.
 *   - `409 SOD_CONFLICT` enforcement when adding a conflicting capability (`jobs.close` on `workshop`)
 *     and `201` + `sod_governance_exception` audit when an explicit >= 10-char `override_reason` is given.
 *   - `GET /api/audit-logs?userId=<newUserId>` includes the new user in `filterOptions.actors` and returns
 *     their `user/create` audit row; `GET /api/access/history` includes `entity = 'user'` creation events.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const readText = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

function walkJsFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkJsFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

// ===========================================================================
// Part A: Offline Unit & Static Guardrails (Zero DB)
// ===========================================================================

test('Access Control static guardrails: scripts, zero migrations, no role-cap DELETEs, and CSP-clean UI', () => {
  const pkg = JSON.parse(readText('package.json'));
  for (const scriptName of ['test', 'test:unit', 'test:pg']) {
    assert.match(
      String(pkg.scripts[scriptName] || ''),
      /test\/access_control_new_user\.test\.js/,
      `package.json scripts.${scriptName} must register test/access_control_new_user.test.js`
    );
  }

  // Zero new SQL migration files beyond 009
  const migFiles = fs.readdirSync(path.join(ROOT, 'src', 'db', 'pg_migrations'))
    .filter((f) => f.endsWith('.sql'))
    .sort();
  assert.equal(migFiles[migFiles.length - 1], '009_canonical_costing_constraints.sql');

  // Safety check #1: revocations must use granted = FALSE / level = 'none', never DELETE FROM core.role_capabilities/role_permissions
  for (const file of walkJsFiles(path.join(ROOT, 'src'))) {
    const src = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(
      src,
      /DELETE\s+FROM\s+(?:core\.)?role_capabilities\b/i,
      `${path.relative(ROOT, file)} must not DELETE from role_capabilities`
    );
    assert.doesNotMatch(
      src,
      /DELETE\s+FROM\s+(?:core\.)?role_permissions\b/i,
      `${path.relative(ROOT, file)} must not DELETE from role_permissions`
    );
  }

  // Strict CSP hygiene + syntax check on public/modules/access_control.js
  const uiSrc = readText('public/modules/access_control.js');
  assert.doesNotThrow(() => new vm.Script(uiSrc, { filename: 'public/modules/access_control.js' }));
  assert.doesNotMatch(uiSrc, /\bon[a-z]+\s*=\s*["']/i, 'access_control.js must not emit inline HTML event handlers');
  assert.doesNotMatch(uiSrc, /javascript:/i, 'access_control.js must not emit javascript: URLs');
  assert.doesNotMatch(uiSrc, /<script\b/i, 'access_control.js must not emit inline <script> tags');

  // Key wizard & people-access UI markers
  assert.match(uiSrc, /captureStep1Inputs/);
  assert.match(uiSrc, /nu_approval_limit/);
  assert.match(uiSrc, /sectionKeySet/);
  assert.match(uiSrc, /nu-modal-sod-submit/);
  assert.match(uiSrc, /data-psec-caps/);
});

test('BUILT_IN_ROLES catalog and Option 1 SoD-clean fresh default capability seeding', () => {
  const accessAsync = require('../src/lib/access_async');
  const permissions = require('../src/lib/permissions');
  const capabilities = require('../src/lib/capabilities');
  const sod = require('../src/lib/sod');

  const builtInNames = accessAsync.BUILT_IN_ROLES.map((r) => r.name);
  assert.equal(new Set(builtInNames).size, builtInNames.length, 'BUILT_IN_ROLES must not have duplicates');
  assert.ok(builtInNames.includes('admin'), 'BUILT_IN_ROLES must include admin');

  const matrixRoles = Object.keys(permissions.DEFAULT_MATRIX);
  assert.equal(builtInNames.length, matrixRoles.length + 1, 'BUILT_IN_ROLES must equal admin + all DEFAULT_MATRIX roles');
  for (const role of matrixRoles) {
    assert.ok(builtInNames.includes(role), `BUILT_IN_ROLES missing DEFAULT_MATRIX role "${role}"`);
  }

  // Every role mentioned in capabilities.CAPABILITIES must also be in BUILT_IN_ROLES
  for (const cap of capabilities.CAPABILITIES) {
    for (const r of (cap.defaultRoles || [])) {
      assert.ok(builtInNames.includes(r), `Capability ${cap.key} references unknown default role "${r}"`);
    }
  }

  // Admin gets all capabilities
  assert.equal(accessAsync.defaultCapsForRole('admin').length, capabilities.CAP_KEYS.length);

  // Option 1: workshop gets jobs.create (not jobs.close); manager gets jobs.close (not jobs.create)
  const workshopCaps = new Set(accessAsync.defaultCapsForRole('workshop'));
  assert.equal(workshopCaps.has('jobs.create'), true, 'workshop must have jobs.create');
  assert.equal(workshopCaps.has('jobs.close'), false, 'workshop must omit jobs.close in fresh baseline seed (Option 1)');

  const managerCaps = new Set(accessAsync.defaultCapsForRole('manager'));
  assert.equal(managerCaps.has('jobs.close'), true, 'manager must have jobs.close');
  assert.equal(managerCaps.has('jobs.create'), false, 'manager must omit jobs.create in fresh baseline seed (Option 1)');

  // Zero SoD conflicts across all 24 non-admin built-in roles
  for (const role of matrixRoles) {
    const caps = accessAsync.defaultCapsForRole(role);
    assert.ok(caps.length > 0, `Built-in role "${role}" should have default capabilities`);
    const conflicts = sod.findSodConflicts(caps);
    assert.deepEqual(conflicts, [], `Built-in role "${role}" has fresh-seed SoD conflicts: ${JSON.stringify(conflicts)}`);
  }
});

test('Access Control sections (permissions.SECTIONS & FUNCTIONAL_SECTIONS) cover 100% of capabilities', () => {
  const permissions = require('../src/lib/permissions');
  const capabilities = require('../src/lib/capabilities');

  // 1. Canonical permissions.SECTIONS (+ parts) coverage used by /people/:id and Wizard Step 3
  const sectionModules = new Set();
  for (const sec of permissions.SECTIONS) {
    sectionModules.add(sec.key);
    for (const p of (sec.parts || [])) sectionModules.add(p.key);
  }
  const missingCanonical = capabilities.CAPABILITIES.filter((c) => !sectionModules.has(c.section || c.module));
  assert.deepEqual(missingCanonical.map((c) => c.key), [], 'permissions.SECTIONS (+ parts) must cover all capabilities');

  // 2. FUNCTIONAL_SECTIONS in src/routes/access.js covers all capabilities and valid preset keys
  const accessSrc = readText('src/routes/access.js');
  const start = accessSrc.indexOf('const FUNCTIONAL_SECTIONS = [');
  const end = accessSrc.indexOf("router.get('/section-matrix'", start);
  assert.ok(start > 0 && end > start, 'Could not locate FUNCTIONAL_SECTIONS in src/routes/access.js');
  const sections = vm.runInNewContext(accessSrc.slice(start, end) + '; FUNCTIONAL_SECTIONS;');
  const ids = new Set(sections.map((s) => s.id));
  for (const requiredId of ['hydraulic', 'running_charts', 'attendance']) {
    assert.ok(ids.has(requiredId), `FUNCTIONAL_SECTIONS must include "${requiredId}"`);
  }
  const funcMods = new Set();
  for (const s of sections) {
    for (const m of s.modules) {
      assert.ok(permissions.MODULE_KEYS.includes(m), `FUNCTIONAL_SECTIONS.${s.id} references unknown module "${m}"`);
      funcMods.add(m);
    }
    for (const [presetName, preset] of Object.entries(s.presets || {})) {
      for (const m of Object.keys(preset.modules || {})) {
        assert.ok(permissions.MODULE_KEYS.includes(m), `Preset ${s.id}.${presetName} references unknown module "${m}"`);
      }
      for (const c of (preset.caps || [])) {
        assert.ok(capabilities.isCapability(c), `Preset ${s.id}.${presetName} references unknown capability "${c}"`);
      }
    }
  }
  const missingFunc = capabilities.CAPABILITIES.filter((c) => !funcMods.has(c.section || c.module));
  assert.deepEqual(missingFunc.map((c) => c.key), [], 'FUNCTIONAL_SECTIONS must cover all capabilities');
});

// ===========================================================================
// Part B: Live PostgreSQL 16 HTTP Integration (Gated on DATABASE_URL)
// ===========================================================================

if (!process.env.DATABASE_URL) {
  test('PostgreSQL Access Control new-user activities integration (set DATABASE_URL to PostgreSQL 16)', {
    skip: 'DATABASE_URL is not set',
  }, () => {});
} else {
  const express = require('express');
  const cookieParser = require('cookie-parser');
  const { runtimeDb, closeRuntimeDb } = require('../src/db/runtime');
  const { migratePostgres } = require('../src/db/postgres_migrate');
  const repo = require('../src/db/repos/authRepo');
  const auth = require('../src/middleware/asyncAuth');
  const { errorHandler } = require('../src/lib/http');
  const accessAsync = require('../src/lib/access_async');
  const permissions = require('../src/lib/permissions');
  const capabilities = require('../src/lib/capabilities');

  test('PostgreSQL Access Control: default role seeding, revocation preservation, new-user activities, SoD 409, and audit visibility', async (t) => {
    const db = runtimeDb();
    assert.equal(db.client, 'postgres');
    const core = db.withSchema('core');

    const marker = randomUUID().replace(/-/g, '').slice(0, 10).toLowerCase();
    const password = `AccessCtrl!${marker}99`;
    const createdUserIds = [];
    let createdStoreId = null;
    let createdWorkshopId = null;
    let server = null;
    let mutatedSiteSk = false;

    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use(auth.authenticate);
    app.use('/api/auth', require('../src/routes/auth'));
    app.use('/api/users', require('../src/routes/users'));
    app.use('/api/access', require('../src/routes/access'));
    app.use('/api/audit-logs', require('../src/routes/audit_logs'));
    app.use(errorHandler);

    t.after(async () => {
      try {
        if (server) await new Promise((resolve) => server.close(resolve));
        if (mutatedSiteSk) {
          await core.run(
            `INSERT INTO core.role_capabilities (role, capability, granted, updated_at)
             VALUES ('site_storekeeper', 'allocations.view', TRUE, CURRENT_TIMESTAMP)
             ON CONFLICT (role, capability) DO UPDATE SET granted = TRUE, updated_at = CURRENT_TIMESTAMP`
          );
          const defaultFuelLevel = permissions.DEFAULT_MATRIX.site_storekeeper.fuel || 'none';
          await core.run(
            `INSERT INTO core.role_permissions (role, module, level)
             VALUES ('site_storekeeper', 'fuel', ?)
             ON CONFLICT (role, module) DO UPDATE SET level = excluded.level`,
            [defaultFuelLevel]
          );
        }
        if (createdUserIds.length) {
          for (const uid of createdUserIds) {
            await core.run('DELETE FROM core.store_location_access WHERE user_id = ?', [uid]);
            await core.run('DELETE FROM core.user_workshops WHERE user_id = ?', [uid]);
            await core.run('DELETE FROM core.user_permissions WHERE user_id = ? OR updated_by = ?', [uid, uid]);
            await core.run('DELETE FROM core.user_capabilities WHERE user_id = ? OR updated_by = ?', [uid, uid]);
            await core.run('DELETE FROM core.user_roles WHERE user_id = ?', [uid]);
            await core.run('DELETE FROM core.sessions WHERE user_id = ?', [uid]);
            await core.run('DELETE FROM core.audit_log WHERE user_id = ? OR (entity = ? AND entity_id = ?)', [uid, 'user', String(uid)]);
          }
          for (const uid of createdUserIds) {
            await core.run('DELETE FROM core.users WHERE id = ?', [uid]);
          }
        }
        if (createdStoreId) {
          await core.run('DELETE FROM core.store_location_access WHERE store_location_id = ?', [createdStoreId]);
          await core.run('DELETE FROM core.store_locations WHERE id = ?', [createdStoreId]);
        }
        if (createdWorkshopId) {
          await core.run('DELETE FROM core.workshops WHERE id = ?', [createdWorkshopId]);
        }
      } finally {
        await closeRuntimeDb();
      }
    });

    // 1. Run migratePostgres twice — idempotent and populates all 25 built-in roles + role_permissions + role_capabilities
    const firstRun = await migratePostgres(db);
    const secondRun = await migratePostgres(db);
    assert.ok(firstRun.version);
    assert.equal(firstRun.version, secondRun.version);

    const roleRows = await core.all('SELECT name FROM core.roles WHERE COALESCE(active, TRUE) = TRUE');
    const roleSet = new Set(roleRows.map((r) => r.name));
    for (const r of accessAsync.BUILT_IN_ROLES) {
      assert.ok(roleSet.has(r.name), `Expected built-in role "${r.name}" in core.roles after migratePostgres()`);
    }

    const wsCapsDb = await accessAsync.capsForRoles(['workshop'], core);
    assert.equal(wsCapsDb.includes('jobs.create'), true, 'workshop in DB must have jobs.create');
    assert.equal(wsCapsDb.includes('jobs.close'), false, 'workshop in DB must omit jobs.close under Option 1');

    const mgrCapsDb = await accessAsync.capsForRoles(['manager'], core);
    assert.equal(mgrCapsDb.includes('jobs.close'), true, 'manager in DB must have jobs.close');
    assert.equal(mgrCapsDb.includes('jobs.create'), false, 'manager in DB must omit jobs.create under Option 1');

    // Ensure at least one active workshop + test store location exist
    let ws = await core.get('SELECT id FROM core.workshops WHERE active = TRUE ORDER BY (id = 1) DESC, id LIMIT 1');
    if (!ws) {
      const ins = await core.run(
        `INSERT INTO core.workshops (code, name, is_default, own_store, active)
         VALUES (?, ?, TRUE, TRUE, TRUE)`,
        [`ACWS_${marker.toUpperCase()}`, 'AC Test Workshop'],
        { returning: 'id' }
      );
      createdWorkshopId = Number(ins.lastInsertRowid);
      ws = { id: createdWorkshopId };
    }
    const storeIns = await core.run(
      `INSERT INTO core.store_locations (code, name, store_type, workshop_id, active)
       VALUES (?, ?, 'SITE_STORE', ?, TRUE)`,
      [`ACST_${marker.toUpperCase()}`, `AC Test Store ${marker}`, Number(ws.id)],
      { returning: 'id' }
    );
    createdStoreId = Number(storeIns.lastInsertRowid);

    // Bootstrap an admin user to exercise the HTTP API
    const adminUser = await repo.createUser({
      username: `ac_admin_${marker}`,
      password,
      fullName: 'AC Test Admin',
      roles: ['admin'],
      workshopId: Number(ws.id),
      mustChangePassword: false,
    });
    createdUserIds.push(adminUser.id);

    server = http.createServer(app);
    await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
    const origin = `http://127.0.0.1:${server.address().port}`;

    const req = async (method, route, { body, cookie } = {}) => {
      const res = await fetch(`${origin}${route}`, {
        method,
        headers: {
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...(cookie ? { cookie } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const text = await res.text();
      let data = text;
      try { data = JSON.parse(text); } catch (_) {}
      return { status: res.status, headers: res.headers, body: data };
    };

    const adminLogin = await req('POST', '/api/auth/login', { body: { username: adminUser.username, password } });
    assert.equal(adminLogin.status, 200, JSON.stringify(adminLogin.body));
    const adminCookie = adminLogin.headers.get('set-cookie').split(';')[0];

    // 2. Verify GET /api/access/roles marks 0 built-in roles as incomplete
    const rolesResp = await req('GET', '/api/access/roles', { cookie: adminCookie });
    assert.equal(rolesResp.status, 200, JSON.stringify(rolesResp.body));
    for (const builtIn of accessAsync.BUILT_IN_ROLES) {
      const found = rolesResp.body.roles.find((r) => r.name === builtIn.name);
      assert.ok(found, `GET /api/access/roles missing "${builtIn.name}"`);
      assert.equal(found.incomplete, false, `Built-in role "${builtIn.name}" should not be flagged incomplete (${found.incomplete_reason})`);
      assert.ok(found.caps.length > 0, `Built-in role "${builtIn.name}" should have > 0 capabilities`);
    }

    // 3. Safety check #1 (live PG): explicit revocation via POST /api/access/capabilities & POST /api/access/matrix
    //    must survive subsequent ensureRoleDefaultsPg() and migratePostgres() runs
    mutatedSiteSk = true;
    const revokeCap = await req('POST', '/api/access/capabilities', {
      cookie: adminCookie,
      body: { role: 'site_storekeeper', capability: 'allocations.view', granted: false },
    });
    assert.equal(revokeCap.status, 200, JSON.stringify(revokeCap.body));
    const capRow = await core.get(
      "SELECT granted FROM core.role_capabilities WHERE role = 'site_storekeeper' AND capability = 'allocations.view'"
    );
    assert.ok(capRow, 'Revoking a capability must retain the row with granted = FALSE (never DELETE)');
    assert.equal(Boolean(capRow.granted), false);

    const lowerSec = await req('POST', '/api/access/matrix', {
      cookie: adminCookie,
      body: { role: 'site_storekeeper', module: 'fuel', level: 'none' },
    });
    assert.equal(lowerSec.status, 200, JSON.stringify(lowerSec.body));

    await accessAsync.ensureRoleDefaultsPg(core);
    await migratePostgres(db);

    const capRowAfter = await core.get(
      "SELECT granted FROM core.role_capabilities WHERE role = 'site_storekeeper' AND capability = 'allocations.view'"
    );
    assert.equal(Boolean(capRowAfter.granted), false, 'ensureRoleDefaultsPg/migratePostgres must NOT re-grant revoked capability');
    const secRowAfter = await core.get(
      "SELECT level FROM core.role_permissions WHERE role = 'site_storekeeper' AND module = 'fuel'"
    );
    assert.equal(secRowAfter.level, 'none', 'ensureRoleDefaultsPg/migratePostgres must NOT overwrite lowered section level');

    // Restore defaults before testing default inheritance
    await req('POST', '/api/access/capabilities', {
      cookie: adminCookie,
      body: { role: 'site_storekeeper', capability: 'allocations.view', granted: true },
    });
    await req('POST', '/api/access/matrix', {
      cookie: adminCookie,
      body: { role: 'site_storekeeper', module: 'fuel', level: permissions.DEFAULT_MATRIX.site_storekeeper.fuel || 'none' },
    });
    mutatedSiteSk = false;

    // 4. Create new non-admin users (site_storekeeper, workshop, manager) with 0 overrides
    const skUsername = `ac_sk_${marker}`;
    const skCreate = await req('POST', '/api/users', {
      cookie: adminCookie,
      body: {
        username: skUsername,
        full_name: 'New Site Storekeeper',
        password,
        roles: ['site_storekeeper'],
        sections: {},
        capabilities: {},
      },
    });
    assert.equal(skCreate.status, 201, JSON.stringify(skCreate.body));
    createdUserIds.push(skCreate.body.id);

    const expectedSkCaps = accessAsync.defaultCapsForRole('site_storekeeper').slice().sort();
    assert.deepEqual(skCreate.body.caps, expectedSkCaps, 'POST /api/users must immediately return full role-default caps');
    assert.equal(skCreate.body.permissions.stores, permissions.DEFAULT_MATRIX.site_storekeeper.stores);

    // Option 1: workshop and manager create cleanly with 0 overrides (no 409 SOD_CONFLICT)
    for (const roleName of ['workshop', 'manager']) {
      const created = await req('POST', '/api/users', {
        cookie: adminCookie,
        body: {
          username: `ac_${roleName}_${marker}`,
          full_name: `New ${roleName}`,
          password,
          roles: [roleName],
          sections: {},
          capabilities: {},
        },
      });
      assert.equal(created.status, 201, `Creating ${roleName} with 0 overrides failed: ${JSON.stringify(created.body)}`);
      createdUserIds.push(created.body.id);
      assert.deepEqual(created.body.caps, accessAsync.defaultCapsForRole(roleName).slice().sort());
    }

    // 5. Verify GET /api/access/people, GET /api/access/people/:id, GET /api/access/section-matrix, login & /api/auth/me
    const peopleList = await req('GET', '/api/access/people', { cookie: adminCookie });
    assert.equal(peopleList.status, 200, JSON.stringify(peopleList.body));
    const skInList = peopleList.body.people.find((p) => Number(p.id) === skCreate.body.id);
    assert.ok(skInList, 'Newly created user must appear in GET /api/access/people');
    assert.deepEqual(skInList.caps.slice().sort(), expectedSkCaps);

    const peopleDetail = await req('GET', `/api/access/people/${skCreate.body.id}`, { cookie: adminCookie });
    assert.equal(peopleDetail.status, 200, JSON.stringify(peopleDetail.body));
    assert.equal(peopleDetail.body.sections.length, permissions.SECTIONS.length);
    const detailSectionKeys = new Set(peopleDetail.body.sections.map((s) => s.key));
    for (const secKey of ['hydraulic', 'running_charts', 'attendance', 'stores']) {
      assert.ok(detailSectionKeys.has(secKey), `GET /api/access/people/:id missing section "${secKey}"`);
    }
    const allDetailCaps = peopleDetail.body.sections.flatMap((s) => s.capabilities);
    assert.equal(allDetailCaps.length, capabilities.CAPABILITIES.length, 'people/:id must expose all 355 capabilities');
    const effectiveGrantedCaps = allDetailCaps.filter((c) => c.effective_granted).map((c) => c.key).sort();
    assert.deepEqual(effectiveGrantedCaps, expectedSkCaps);
    const roleGrantedCaps = allDetailCaps.filter((c) => c.role_granted).map((c) => c.key).sort();
    assert.deepEqual(roleGrantedCaps, expectedSkCaps);

    const secMatrix = await req('GET', '/api/access/section-matrix', { cookie: adminCookie });
    assert.equal(secMatrix.status, 200, JSON.stringify(secMatrix.body));
    const funcIds = new Set(secMatrix.body.sections.map((s) => s.id));
    for (const secKey of ['hydraulic', 'running_charts', 'attendance']) {
      assert.ok(funcIds.has(secKey), `GET /api/access/section-matrix missing "${secKey}"`);
    }

    const skLogin = await req('POST', '/api/auth/login', { body: { username: skUsername, password } });
    assert.equal(skLogin.status, 200, JSON.stringify(skLogin.body));
    assert.deepEqual(skLogin.body.caps, expectedSkCaps);
    const skCookie = skLogin.headers.get('set-cookie').split(';')[0];
    const skMe = await req('GET', '/api/auth/me', { cookie: skCookie });
    assert.equal(skMe.status, 200, JSON.stringify(skMe.body));
    assert.deepEqual(skMe.body.caps, expectedSkCaps);

    // 6. Invalid store_location_id returns 400 and does NOT insert user
    const badStoreUsername = `ac_badstore_${marker}`;
    const badStoreRes = await req('POST', '/api/users', {
      cookie: adminCookie,
      body: {
        username: badStoreUsername,
        full_name: 'Bad Store User',
        password,
        roles: ['site_storekeeper'],
        store_location_id: 999999999,
      },
    });
    assert.equal(badStoreRes.status, 400, JSON.stringify(badStoreRes.body));
    const orphanUser = await core.get('SELECT id FROM core.users WHERE username = ?', [badStoreUsername]);
    assert.equal(orphanUser, undefined, 'Failed store validation must not leave an orphan user row');

    // 7. Full atomic provisioning: store_location_id, approval_limit, core.user_workshops, updated_by, boolean 'false' override
    const richUsername = `ac_rich_${marker}`;
    const richCreate = await req('POST', '/api/users', {
      cookie: adminCookie,
      body: {
        username: richUsername,
        full_name: 'Rich Provisioned User',
        password,
        roles: ['site_storekeeper'],
        store_location_id: createdStoreId,
        approval_limit: 250000.5,
        sections: { reports: 'edit' },
        capabilities: { 'jobs.view': true, 'stores.mrn.create': 'false' },
        override_reason: 'Initial storekeeper custom clearance setup',
      },
    });
    assert.equal(richCreate.status, 201, JSON.stringify(richCreate.body));
    createdUserIds.push(richCreate.body.id);
    assert.equal(richCreate.body.store_location_id, createdStoreId);
    assert.equal(richCreate.body.approval_limit, 250000.5);
    assert.equal(richCreate.body.permissions.reports, 'edit');
    assert.equal(richCreate.body.caps.includes('jobs.view'), true);
    assert.equal(richCreate.body.caps.includes('stores.mrn.create'), false, 'String "false" capability override must revoke (not grant)');
    assert.ok(richCreate.body.store_locations.some((s) => Number(s.store_location_id) === createdStoreId));

    const wsAssign = await core.get(
      'SELECT workshop_id, is_primary FROM core.user_workshops WHERE user_id = ? AND workshop_id = ?',
      [richCreate.body.id, Number(ws.id)]
    );
    assert.ok(wsAssign, 'POST /api/users must populate core.user_workshops');
    assert.equal(Boolean(wsAssign.is_primary), true);

    const permOverrideRow = await core.get(
      "SELECT level, updated_by FROM core.user_permissions WHERE user_id = ? AND section = 'reports'",
      [richCreate.body.id]
    );
    assert.equal(permOverrideRow.level, 'edit');
    assert.equal(Number(permOverrideRow.updated_by), adminUser.id);

    const capRevokeRow = await core.get(
      "SELECT granted, updated_by FROM core.user_capabilities WHERE user_id = ? AND capability = 'stores.mrn.create'",
      [richCreate.body.id]
    );
    assert.equal(Boolean(capRevokeRow.granted), false);
    assert.equal(Number(capRevokeRow.updated_by), adminUser.id);

    // 8. SoD conflict (409 SOD_CONFLICT) without reason, then 201 + audit exception with >= 10-char override_reason
    const sodUsername = `ac_sod_${marker}`;
    const sodBlocked = await req('POST', '/api/users', {
      cookie: adminCookie,
      body: {
        username: sodUsername,
        full_name: 'SoD Dual Clearance Test',
        password,
        roles: ['workshop'],
        capabilities: { 'jobs.close': true },
      },
    });
    assert.equal(sodBlocked.status, 409, JSON.stringify(sodBlocked.body));
    assert.equal(sodBlocked.body.code, 'SOD_CONFLICT');
    assert.ok(
      Array.isArray(sodBlocked.body.conflicts) && sodBlocked.body.conflicts.some((c) => c.rule?.code === 'SOD-JOB-01'),
      JSON.stringify(sodBlocked.body)
    );

    const sodAllowed = await req('POST', '/api/users', {
      cookie: adminCookie,
      body: {
        username: sodUsername,
        full_name: 'SoD Dual Clearance Test',
        password,
        roles: ['workshop'],
        capabilities: { 'jobs.close': true },
        override_reason: 'Emergency night-shift dual workshop supervisor cover',
      },
    });
    assert.equal(sodAllowed.status, 201, JSON.stringify(sodAllowed.body));
    createdUserIds.push(sodAllowed.body.id);
    assert.equal(sodAllowed.body.caps.includes('jobs.create'), true);
    assert.equal(sodAllowed.body.caps.includes('jobs.close'), true);
    const sodAudit = await core.get(
      "SELECT id, entity, action FROM core.audit_log WHERE user_id = ? AND entity = 'sod_governance_exception' ORDER BY id DESC LIMIT 1",
      [adminUser.id]
    );
    assert.ok(sodAudit, 'SoD override must record sod_governance_exception audit row');

    // 9. Audit Logs & Access History visibility for newly created user who has never performed actions
    const auditLogs = await req('GET', `/api/audit-logs?userId=${richCreate.body.id}&limit=25`, { cookie: adminCookie });
    assert.equal(auditLogs.status, 200, JSON.stringify(auditLogs.body));
    assert.ok(
      auditLogs.body.filterOptions.actors.some((a) => Number(a.id) === richCreate.body.id),
      'Newly created user must appear in GET /api/audit-logs filterOptions.actors'
    );
    assert.ok(
      auditLogs.body.logs.some((l) => l.entity === 'user' && l.action === 'create' && String(l.entity_id) === String(richCreate.body.id)),
      'GET /api/audit-logs?userId=<id> must include the user/create provisioning row'
    );

    const accessHistory = await req('GET', '/api/access/history?limit=50', { cookie: adminCookie });
    assert.equal(accessHistory.status, 200, JSON.stringify(accessHistory.body));
    assert.ok(
      accessHistory.body.history.some((r) => r.entity === 'user' && r.action === 'create' && String(r.entity_id) === String(richCreate.body.id)),
      'GET /api/access/history must include entity=user creation events'
    );
  });
}
