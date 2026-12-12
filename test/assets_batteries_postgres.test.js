'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const http = require('node:http');

if (!process.env.DATABASE_URL) {
  test('PostgreSQL assets/aliases/batteries integration', { skip: 'Set DATABASE_URL to disposable PostgreSQL 16' }, () => {});
} else {
  test('PostgreSQL assets/aliases/batteries integration', async (t) => {
    const previousHydraulic = process.env.HYDRAULIC_ENABLED;
    process.env.HYDRAULIC_ENABLED = '0';
    t.after(() => {
      if (previousHydraulic === undefined) delete process.env.HYDRAULIC_ENABLED;
      else process.env.HYDRAULIC_ENABLED = previousHydraulic;
    });
    const express = require('express');
    const cookieParser = require('cookie-parser');
    const { runtimeDb, closeRuntimeDb } = require('../src/db/runtime');
    const { migratePostgres } = require('../src/db/postgres_migrate');
    const repo = require('../src/db/repos/authRepo');
    const auth = require('../src/middleware/asyncAuth');
    const { errorHandler } = require('../src/lib/http');
    const db = runtimeDb();
    const core = db.withSchema('core');
    const sites = ['cw', 'mtr'].map((schema) => ({ schema, code: schema.toUpperCase(), db: db.withSchema(schema) }));
    const [cw, mtr] = sites;
    const marker = randomUUID().replace(/-/g, '').toUpperCase();
    const role = `pg_assets_${marker.toLowerCase()}`;
    const password = 'Postgres-Test-Password-43';
    const code = `PG-ASSET-${marker}`;
    const serials = Object.fromEntries(['OLD', 'NEW', 'MTR'].map((label) => [label, `PG-BAT-${marker}-${label}`]));
    let server;
    let origin;
    let seeded = false;

    t.after(async () => {
      try {
        if (server) await new Promise((resolve) => server.close(resolve));
        if (!seeded) return;
        for (const site of sites) {
          const s = site.db;
          await s.run(`DELETE FROM ${s.table('battery_events')} WHERE battery_id IN
            (SELECT id FROM ${s.table('batteries')} WHERE serial_no LIKE ?)`, [`PG-BAT-${marker}-%`]);
          await s.run(`DELETE FROM ${s.table('batteries')} WHERE serial_no LIKE ?`, [`PG-BAT-${marker}-%`]);
          await s.run(`DELETE FROM ${s.table('job_cards')} WHERE job_no = ?`, [`PG-JOB-${marker}-${site.code}`]);
          if (site.user) {
            await db.run(`DELETE FROM ${db.table('public', 'idempotency_keys')} WHERE user_id = ?`, [site.user.id]);
            await core.run(`DELETE FROM ${core.table('audit_log')} WHERE user_id = ?`, [site.user.id]);
            await core.run(`DELETE FROM ${core.table('users')} WHERE id = ?`, [site.user.id]);
          }
          if (site.createdWorkshop) await core.run(`DELETE FROM ${core.table('workshops')} WHERE id = ?`, [site.id]);
        }
        await core.run(`DELETE FROM ${core.table('asset_aliases')} WHERE raw_norm LIKE ?`, [`%${marker}%`]);
        await core.run(`DELETE FROM ${core.table('assets')} WHERE code = ?`, [code]);
        for (const table of ['role_permissions', 'role_capabilities']) {
          await core.run(`DELETE FROM ${core.table(table)} WHERE role = ?`, [role]);
        }
        await core.run(`DELETE FROM ${core.table('roles')} WHERE name = ?`, [role]);
      } finally {
        await closeRuntimeDb();
      }
    });

    assert.equal(db.client, 'postgres');
    await migratePostgres(db);
    seeded = true;
    await core.run(`INSERT INTO ${core.table('roles')} (name, label) VALUES (?, ?)`, [role, 'PG asset and battery operator']);
    for (const cap of ['assets.view', 'assets.create', 'assets.edit', 'assets.delete', 'aliases.view', 'aliases.vehicle.resolve',
      'batteries.view', 'batteries.register', 'batteries.event', 'fuel.view']) {
      await core.run(`INSERT INTO ${core.table('role_capabilities')} (role, capability, granted) VALUES (?, ?, TRUE)`, [role, cap]);
    }
    for (const module of ['assets', 'aliases', 'batteries', 'jobs', 'stores', 'oil', 'fuel']) {
      await core.run(`INSERT INTO ${core.table('role_permissions')} (role, module, level) VALUES (?, ?, 'full')`, [role, module]);
    }
    for (const site of sites) {
      const existing = await core.get(`SELECT id FROM ${core.table('workshops')} WHERE UPPER(code) = ? AND active = TRUE ORDER BY id LIMIT 1`, [site.code]);
      if (existing) {
        site.id = Number(existing.id);
      } else {
        const inserted = await core.run(`INSERT INTO ${core.table('workshops')} (code, name, is_default, own_store)
          VALUES (?, ?, ?, TRUE)`, [site.code, `PG ${site.code}`, site === cw], { returning: 'id' });
        site.id = Number(inserted.lastInsertRowid);
        site.createdWorkshop = true;
      }
      site.user = await repo.createUser({ username: `${role}_${site.schema}`, password, roles: [role], workshopId: site.id });
    }

    const app = express();
    app.use(express.json());
    app.use(cookieParser());
    app.use(auth.authenticate);
    // Select context from the signed-in fixture's own workshop only; headers cannot change it.
    app.use((req, _res, next) => {
      const site = sites.find((s) => s.user.id === req.user?.id && s.id === req.user.workshop_id);
      if (site) {
        const context = { activeWorkshopId: site.id, activeProjectId: null, isAllSitesMode: false };
        req.activeContext = context;
        Object.assign(req.user, context, { activeContext: context });
      }
      next();
    });
    app.use('/api/auth', require('../src/routes/auth'));
    for (const route of ['assets', 'aliases', 'batteries']) {
      app.use(`/api/${route}`, auth.requireAuth, require(`../src/routes/${route}`));
    }
    app.use(errorHandler);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${server.address().port}`;

    async function request(method, route, { cookie, body, key } = {}) {
      const headers = {};
      if (cookie) headers.cookie = cookie;
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (key) headers['idempotency-key'] = key;
      const response = await fetch(`${origin}${route}`, { method, headers, body: JSON.stringify(body) });
      return { status: response.status, headers: response.headers, body: await response.json() };
    }
    async function expectStatus(status, method, route, options) {
      const response = await request(method, route, options);
      assert.equal(response.status, status, `${method} ${route}: ${JSON.stringify(response.body)}`);
      return response.body;
    }
    async function idempotentPost(site, route, body, status, concurrent = false, key = randomUUID()) {
      const options = { cookie: site.cookie, body, key };
      const send = () => request('POST', route, options);
      const initial = concurrent ? await Promise.all([send(), send()]) : [await send()];
      const fresh = initial.filter((response) => response.status === status && !response.headers.has('idempotent-replayed'));
      assert.equal(fresh.length, 1, `POST ${route}: ${JSON.stringify(initial.map((r) => [r.status, r.body]))}`);
      const [original] = fresh;
      for (const replay of [...initial.filter((response) => response !== original), await send()]) {
        assert.equal(replay.status, status, `${route}: ${JSON.stringify(replay.body)}`);
        assert.equal(replay.headers.get('idempotent-replayed'), 'true');
        assert.deepEqual(replay.body, original.body);
      }
      return original.body;
    }

    for (const site of sites) {
      const login = await request('POST', '/api/auth/login', { body: { username: site.user.username, password } });
      assert.equal(login.status, 200, JSON.stringify(login.body));
      site.cookie = login.headers.get('set-cookie')?.split(';')[0];
      assert.match(site.cookie, /^wo_session=/);
      const me = await expectStatus(200, 'GET', '/api/auth/me', { cookie: site.cookie });
      assert.equal(me.id, site.user.id);
      assert.equal(me.workshop_id, site.id);
      assert.equal(me.activeWorkshopId, site.id);
      assert.equal(me.isAllSitesMode, false);
      assert.deepEqual(me.roles, [role]);
    }
    await expectStatus(401, 'GET', '/api/batteries');

    const originalRegistration = `PG-REG-${marker}`;
    const asset = await idempotentPost(cw, '/api/assets', { code, registration: originalRegistration, brand: 'Original make' }, 201);
    assert.ok(Number.isInteger(asset.id) && asset.id > 0);
    assert.equal(asset.code, code);
    const search = (site, q) => expectStatus(200, 'GET', `/api/assets/search?q=${encodeURIComponent(q)}`, { cookie: site.cookie });
    assert.deepEqual((await search(cw, originalRegistration.toLowerCase().replace(/-/g, ' '))).map((row) => row.id), [asset.id]);
    const registration = `PG-UPDATED-${marker}`;
    const updated = await expectStatus(200, 'PATCH', `/api/assets/${asset.id}`, {
      cookie: cw.cookie, body: { brand: 'Updated make', registration },
    });
    assert.deepEqual([updated.id, updated.brand, updated.registration], [asset.id, 'Updated make', registration]);
    assert.deepEqual((await search(mtr, registration)).map((row) => [row.id, row.brand]), [[asset.id, 'Updated make']]);
    const assets = await core.all(`SELECT id, registration, brand FROM ${core.table('assets')} WHERE code = ?`, [code]);
    assert.deepEqual(assets.map((row) => [Number(row.id), row.registration, row.brand]), [[asset.id, registration, 'Updated make']]);

    const aliasText = `nickname ${marker}`;
    const resolve = (site) => expectStatus(200, 'POST', '/api/aliases/resolve', { cookie: site.cookie, body: { text: aliasText } });
    const pending = await resolve(cw);
    assert.equal(pending.resolved, false);
    assert.equal(pending.assetId, null);
    assert.ok(Number.isInteger(pending.aliasId) && pending.aliasId > 0);
    const queue = await expectStatus(200, 'GET', `/api/aliases?resolved=0&q=${encodeURIComponent(aliasText)}`, { cookie: cw.cookie });
    assert.deepEqual(queue.map((row) => [row.id, row.raw_text]), [[pending.aliasId, aliasText]]);
    const linked = await idempotentPost(cw, `/api/aliases/${pending.aliasId}/link`, { asset_id: asset.id }, 200);
    assert.equal(linked.asset_id, asset.id);
    const resolved = await resolve(mtr);
    assert.equal(resolved.resolved, true);
    assert.equal(resolved.via, 'alias');
    assert.equal(resolved.aliasId, pending.aliasId);
    assert.equal(resolved.asset.id, asset.id);
    assert.deepEqual((await search(mtr, aliasText)).map((row) => row.id), [asset.id]);

    for (const site of sites) {
      site.jobNo = `PG-JOB-${marker}-${site.code}`;
      await site.db.run(`INSERT INTO ${site.db.table('job_cards')} (job_no, asset_id, description, workshop_id, total_cost)
        VALUES (?, ?, ?, ?, ?)`, [site.jobNo, asset.id, `${site.code} maintenance`, site.id, site === cw ? 9.25 : 19.5]);
    }
    const outgoing = await idempotentPost(cw, '/api/batteries', { serial_no: serials.OLD, current_asset: aliasText }, 201, true);
    assert.equal(outgoing.current_asset_id, asset.id);
    assert.equal(outgoing.state, 'installed');
    const incoming = await idempotentPost(cw, '/api/batteries', { serial_no: serials.NEW, capacity_ah: 110 }, 201);
    assert.equal(incoming.state, 'in_store');
    const satellite = await expectStatus(201, 'POST', '/api/batteries', {
      cookie: mtr.cookie, body: { serial_no: serials.MTR, current_asset_id: asset.id },
    });
    assert.equal(satellite.state, 'installed');

    const swap = await idempotentPost(cw, `/api/batteries/${outgoing.id}/swap`, { incoming_id: incoming.id, reason: 'Replacement' }, 201, true);
    assert.deepEqual([swap.outgoing_id, swap.incoming_id, swap.asset_id], [outgoing.id, incoming.id, asset.id]);
    assert.deepEqual([swap.outgoing_event.event_type, swap.outgoing_event.from_asset_id], ['return', asset.id]);
    assert.deepEqual([swap.incoming_event.event_type, swap.incoming_event.to_asset_id], ['install', asset.id]);
    const mtnRef = `MTN-${marker}`;
    const mtnRoute = `/api/batteries/${incoming.id}/link`;
    const linkKey = randomUUID();
    const mtnLink = await idempotentPost(cw, mtnRoute, { mtn_ref: mtnRef }, 201, true, linkKey);
    assert.deepEqual([mtnLink.event_type, mtnLink.mtn_ref, mtnLink.battery_id], ['mtn_link', mtnRef, incoming.id]);
    const conflict = await expectStatus(409, 'POST', mtnRoute, {
      cookie: cw.cookie, body: { mtn_ref: `${mtnRef}-changed` }, key: linkKey,
    });
    assert.match(conflict.error, /already used/);

    const batteryDetail = (id) => expectStatus(200, 'GET', `/api/batteries/${id}`, { cookie: cw.cookie });
    const removed = await batteryDetail(outgoing.id);
    const installed = await batteryDetail(incoming.id);
    assert.deepEqual([removed.battery.state, removed.battery.current_asset_id], ['in_store', null]);
    assert.deepEqual([installed.battery.state, installed.battery.current_asset_id], ['installed', asset.id]);
    assert.deepEqual(removed.events.map((event) => event.event_type), ['return', 'install', 'add']);
    assert.deepEqual(installed.events.map((event) => event.event_type), ['mtn_link', 'install', 'add']);
    assert.deepEqual(installed.events.slice(0, 2).map((event) => event.id), [mtnLink.id, swap.incoming_event.id]);

    for (const site of sites) {
      const expectedSerials = site === cw ? [serials.NEW, serials.OLD] : [serials.MTR];
      const listed = await expectStatus(200, 'GET', `/api/batteries?q=${marker}`, { cookie: site.cookie });
      assert.deepEqual(listed.map((row) => row.serial_no).sort(), expectedSerials);
      const persisted = await site.db.all(`SELECT b.serial_no, b.state, COUNT(e.id) AS event_count
        FROM ${site.db.table('batteries')} b LEFT JOIN ${site.db.table('battery_events')} e ON e.battery_id = b.id
        WHERE b.serial_no LIKE ? GROUP BY b.id ORDER BY b.serial_no`, [`PG-BAT-${marker}-%`]);
      assert.deepEqual(persisted.map((row) => row.serial_no), expectedSerials);
      assert.deepEqual(persisted.map((row) => [row.state, Number(row.event_count)]),
        site === cw ? [['installed', 3], ['in_store', 3]] : [['installed', 2]]);
      const otherSerial = site === cw ? serials.MTR : serials.NEW;
      const foreign = await request('GET', `/api/batteries/whereis/${otherSerial}`, { cookie: site.cookie });
      assert.ok([403, 404].includes(foreign.status), `Foreign battery lookup: ${foreign.status} ${JSON.stringify(foreign.body)}`);

      const timeline = await expectStatus(200, 'GET', `/api/assets/${asset.id}/timeline`, { cookie: site.cookie });
      assert.deepEqual(timeline.entries.filter((entry) => entry.kind === 'job').map((entry) => entry.ref), [site.jobNo]);
      assert.equal(timeline.totals.job, site === cw ? 9.25 : 19.5);
      const events = timeline.entries.filter((entry) => entry.kind === 'battery');
      assert.deepEqual([...new Set(events.map((entry) => entry.ref))].sort(), expectedSerials);
      assert.equal(events.filter((entry) => entry.description.includes(mtnRef)).length, site === cw ? 1 : 0);
      await site.db.run(`DELETE FROM ${site.db.table('job_cards')} WHERE job_no = ?`, [site.jobNo]);
    }
    const archived = await expectStatus(200, 'DELETE', `/api/assets/${asset.id}`, { cookie: cw.cookie });
    assert.equal(archived.deactivated, true);
    assert.equal((await core.get(`SELECT status FROM ${core.table('assets')} WHERE id = ?`, [asset.id])).status, 'scrapped');
  });
}
