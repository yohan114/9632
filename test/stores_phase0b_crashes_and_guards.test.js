'use strict';

/**
 * PR 0B Regression Suite — Live Crashes, Stock/Document Guards & Rejection Reversals
 *
 * Covers:
 *  - Unit / static contract checks (always run in `npm run test:unit`)
 *  - Full live PostgreSQL 16 integration tests (run when DATABASE_URL is set):
 *    1. POST /stores/min (no ReferenceError: lines)
 *    2. POST /stores/items/:id/txn (negative adjust subtraction + repeated txns without 23505)
 *    3. GET /fabrication/costing/:jobId, GET /general-stock/items/:id,
 *       GET /tyre-battery/issues?q=..., GET /tb/requests & /tb/requests/:id
 *    4. POST /tb/issue increments qty_issued (never qty_received)
 *    5. GET/PUT /stores/counts & /stores/disposals payloads (can & totals)
 *    6. GET /stock-master/check-part-number, GET /stock-master/:id/bin-card,
 *       POST /stock-master/opening-baseline (counted_qty + repeated re-baseline)
 *    7. POST /stores/stock-issue negative stock 409 guard & override cap/reason enforcement
 *    8. filtersPostgres signed balances + breakdown_start/breakdown_end for service_plan_engine
 *    9. purchasingPostgres local_purchase & P1_CRITICAL/P2_URGENT/P4_LOW + clearLinePurchase 409 guard
 *   10. POST /grn/:id/reject, /grn-vouchers/:id/reject, /min/:id/reject transactional reversals
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const ROOT = path.join(__dirname, '..');

// ===========================================================================
// 1. STATIC & UNIT CONTRACT TESTS (Always run, no DB required)
// ===========================================================================

test('PR 0B static guards: no broken table/column typos or untyped PG null predicates', () => {
  const storesPg = fs.readFileSync(path.join(ROOT, 'src/routes/storesPostgres.js'), 'utf8');
  assert.deepEqual(
    storesPg.match(/\?\s+IS\s+(?:NOT\s+)?NULL/gi) || [],
    [],
    'storesPostgres.js must not contain untyped `? IS [NOT] NULL` PG predicates'
  );

  const b2 = fs.readFileSync(path.join(ROOT, 'src/db/repos/batchB2Postgres.js'), 'utf8');
  assert.doesNotMatch(b2, /\bfabrication_cost_adjustments\b/, 'Must use fabrication_costing_adjustments');
  assert.doesNotMatch(b2, /general_item_txns\s+WHERE\s+item_id\b/i, 'Must filter general_item_txns by store_item_id');

  const tbPg = fs.readFileSync(path.join(ROOT, 'src/db/repos/tyreBatteryPostgres.js'), 'utf8');
  assert.doesNotMatch(tbPg, /\bi\.description\b/, 'tyre_battery_issues has no description column');

  const tbReq = fs.readFileSync(path.join(ROOT, 'src/routes/tyre_battery_requests.js'), 'utf8');
  assert.doesNotMatch(tbReq, /SET\s+qty_received\s*=/i, 'POST /tb/issue must update qty_issued, not qty_received');

  const appJs = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
  assert.match(appJs, /async function disposalDetail[\s\S]{0,400}const can = d\.can \|\| \{\}/);
  assert.match(appJs, /async function countDetail[\s\S]{0,400}d\.can = d\.can \|\| \{\}/);

  const pnJs = fs.readFileSync(path.join(ROOT, 'public/modules/part_number_master.js'), 'utf8');
  assert.doesNotMatch(pnJs, /if\s*\(!chk\.valid\b/, 'part_number_master.js must check `chk.valid === false` safely');
});

test('PR 0B unit: service_plan_engine consumes breakdown_start/breakdown_end mapped by filtersPostgres', () => {
  const spEngine = require('../src/lib/service_plan_engine');
  const plan = spEngine.buildAdvancedServicePlan(
    { month: '2026-12', includeOk: true, includeLongOverdue: true },
    {
      assets: [{
        id: 501,
        code: 'EX-501',
        registration: 'WP-EX501',
        category: 'Excavator',
        status: 'active',
        meter_type: 'HOURS',
        meter_unit: 'hr',
        site: 'Central',
      }],
      assetAliases: [],
      identityMappings: [],
      rateCards: [],
      serviceIntervals: [{ category: 'Excavator', interval_hours: 250, basis: 'HOURS' }],
      serviceIntervalOverrides: [],
      serviceSpecs: [],
      assignments: [],
      fuelIssues: [],
      meterReadings: [],
      fuelMeterReadings: [],
      breakdowns: [{
        id: 901,
        asset_id: 501,
        source_type: 'job_card',
        status: 'OPEN',
        is_open: true,
        start_date: '2026-12-05',
        end_date: null,
        breakdown_start: '2026-12-05',
        breakdown_end: null,
        description: 'Hydraulic pump failure',
      }],
      repairFilterIssues: [],
      activeAssetRows: [],
      serviceJobs: [],
      serviceFilters: [],
      filterCategoryRules: [],
      vehicleFilterSchedules: [],
      pmTasks: [],
      filterPrices: [],
      filterStock: [],
      filterCatalogue: [],
      filterXrefs: [],
    }
  );
  const all = [
    ...(plan.breakdown_opportunities || []),
    ...(plan.on_breakdown || []),
    ...(plan.carry || []),
    ...(plan.due || []),
    ...(plan.ok || []),
    ...(plan.parked || []),
  ];
  const v = all.find((x) => Number(x.asset_id) === 501);
  assert.ok(v, 'Vehicle EX-501 should appear in service plan');
  assert.equal(v.breakdowns.is_currently_down, true);
  assert.ok(v.breakdowns.open_breakdown, 'Open breakdown with breakdown_start must be recognized by service_plan_engine');
  assert.equal(v.breakdowns.open_breakdown.start, '2026-12-05');
});

// ===========================================================================
// 2. LIVE POSTGRESQL 16 INTEGRATION SUITE
// ===========================================================================

test('PR 0B live PostgreSQL 16 verification: crashes, guards, workflows & rejection reversals', {
  skip: !process.env.DATABASE_URL,
}, async (t) => {
  process.env.DB_CLIENT = 'postgres';
  const express = require('express');
  const cookieParser = require('cookie-parser');
  const auth = require('../src/middleware/asyncAuth');
  const { errorHandler } = require('../src/lib/http');
  const { runtimeDb, closeRuntimeDb } = require('../src/db/runtime');
  const { createUser } = require('../src/db/repos/authRepo');
  const { migratePostgres } = require('../src/db/postgres_migrate');
  const filtersPg = require('../src/db/repos/filtersPostgres');
  const purchasingPg = require('../src/db/repos/purchasingPostgres');

  const db = runtimeDb();
  let server;
  t.after(async () => {
    try { if (server) await new Promise((resolve) => server.close(resolve)); }
    finally { await closeRuntimeDb(); }
  });

  assert.equal(db.client, 'postgres');
  assert.match((await db.get('SHOW server_version')).server_version, /^16\./);
  await migratePostgres(db);

  const marker = randomUUID().slice(0, 8);
  const password = `Pr0b-Test-${marker}!`;
  const insert = async (sql, args) => Number((await db.run(sql, args, { returning: 'id' })).lastInsertRowid);

  // Ensure CW workshop & primary store exist
  let cwWs = await db.get("SELECT id FROM core.workshops WHERE UPPER(code) = 'CW' LIMIT 1");
  const wsId = cwWs ? Number(cwWs.id) : await insert("INSERT INTO core.workshops (code, name, is_default) VALUES ('CW', 'Central Workshop', TRUE)", []);
  const storeId = await insert(
    `INSERT INTO core.store_locations (code, name, store_type, workshop_id, active)
     VALUES (?, ?, 'SITE_WORKSHOP_STORE', ?, TRUE)`,
    [`PR0B-ST-${marker}`, `PR0B Store ${marker}`, wsId]
  );

  // Roles: storekeeper (no override_negative), manager (approver + override_negative)
  const skRole = `pr0b_sk_${marker}`;
  const mgrRole = `pr0b_mgr_${marker}`;
  await db.run('INSERT INTO core.roles (name, label) VALUES (?, ?)', [skRole, 'PR0B Storekeeper']);
  await db.run('INSERT INTO core.roles (name, label) VALUES (?, ?)', [mgrRole, 'PR0B Manager']);

  const skCaps = [
    'assets.view', 'jobs.view', 'jobs.create', 'stores.view', 'stores.items.edit', 'stores.items.txn',
    'stores.mrn.create', 'stores.mrn.edit', 'stores.grn.receive', 'stores.grn.edit',
    'stores.issue', 'stores.stock_issue', 'stores.issue_return', 'stores.stock.count',
    'stores.disposal.edit', 'fabrication.view', 'fabrication.cost.view', 'fabrication.cost.edit',
    'general.view', 'purchasing.view', 'purchasing.local', 'purchasing.priority_edit',
  ];
  const mgrCaps = [
    ...skCaps,
    'stores.mrn.certify', 'stores.mrn.approve', 'stores.grn.approve', 'stores.grn.reject',
    'stores.min.approve', 'stores.min.reject', 'stores.count.approve', 'stores.disposal.approve',
    'stores.stock.override_negative', 'purchasing.all_channels',
  ];
  for (const cap of skCaps) {
    await db.run('INSERT INTO core.role_capabilities (role, capability, granted) VALUES (?, ?, TRUE)', [skRole, cap]);
  }
  for (const cap of mgrCaps) {
    await db.run('INSERT INTO core.role_capabilities (role, capability, granted) VALUES (?, ?, TRUE)', [mgrRole, cap]);
  }
  for (const mod of ['stores', 'tb_request', 'tb_purchase', 'tb_grn', 'tb_issue', 'purchasing', 'fabrication', 'general_stock']) {
    await db.run('INSERT INTO core.role_permissions (role, module, level) VALUES (?, ?, ?) ON CONFLICT (role, module) DO UPDATE SET level = EXCLUDED.level', [skRole, mod, 'full']);
    await db.run('INSERT INTO core.role_permissions (role, module, level) VALUES (?, ?, ?) ON CONFLICT (role, module) DO UPDATE SET level = EXCLUDED.level', [mgrRole, mod, 'full']);
  }

  const keeper = await createUser({ username: `pr0b_sk_${marker}`, fullName: 'PR0B Keeper', password, roles: [skRole], workshopId: wsId });
  const manager = await createUser({ username: `pr0b_mgr_${marker}`, fullName: 'PR0B Manager', password, roles: [mgrRole], workshopId: wsId });
  for (const u of [keeper, manager]) {
    await db.run(
      `INSERT INTO core.store_location_access (user_id, store_location_id, can_view, can_request, can_receive, can_issue, can_dispatch, can_count)
       VALUES (?, ?, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE)`,
      [u.id, storeId]
    );
    await db.run('UPDATE core.users SET store_location_id = ? WHERE id = ?', [storeId, u.id]);
  }

  // Enable strict negative stock blocking globally
  await db.run(`INSERT INTO core.settings (key, value) VALUES ('stock.block_negative_issue', '1')
    ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);

  // Seed asset, repair job, fabrication job
  const assetCode = `PR0B-${marker}`.toUpperCase();
  const assetId = await insert(
    `INSERT INTO core.assets (code, code_norm, registration, category, status) VALUES (?, ?, ?, 'Excavator', 'active')`,
    [assetCode, assetCode.replace(/[^A-Z0-9]/g, ''), `WP-${marker.toUpperCase()}`]
  );
  const repairJobId = await insert(
    `INSERT INTO cw.job_cards (job_no, asset_id, workshop_id, type, status, description)
     VALUES (?, ?, ?, 'repair', 'IN_PROGRESS', 'PR0B Repair Job')`,
    [`CW/R/2026/PR0B-${marker}`, assetId, wsId]
  );
  const fabJobId = await insert(
    `INSERT INTO cw.job_cards (job_no, asset_id, workshop_id, type, status, description, issue_store_location_id, material_cost, labour_cost, total_cost)
     VALUES (?, ?, ?, 'fabrication', 'IN_PROGRESS', 'PR0B Fab Job', ?, 1200, 800, 2000)`,
    [`CW/F/2026/PR0B-${marker}`, assetId, wsId, storeId]
  );

  // Express app mounting the exact production routes
  const app = express();
  app.use(express.json({ limit: '5mb' }), cookieParser(), auth.authenticate);
  app.use('/api/auth', require('../src/routes/auth'));
  app.use('/api/stores', require('../src/routes/stores'));
  app.use('/api/fabrication', auth.requireAuth, require('../src/routes/fabrication'));
  app.use('/api/general-stock', auth.requireAuth, require('../src/routes/general_stock'));
  app.use('/api/tyre-battery', auth.requireAuth, require('../src/routes/tyre_battery'));
  app.use('/api/tb', auth.requireAuth, require('../src/routes/tyre_battery_requests'));
  app.use('/api/purchasing', auth.requireAuth, require('../src/routes/purchasing'));
  app.use(errorHandler);
  await new Promise((resolve, reject) => { server = app.listen(0, '127.0.0.1', resolve).once('error', reject); });
  const baseUrl = `http://127.0.0.1:${server.address().port}/api`;

  async function req(method, urlPath, user, body) {
    const headers = { 'x-store-location-id': String(storeId) };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (user && user.cookie) headers.cookie = user.cookie;
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, data: json, text };
  }

  for (const u of [keeper, manager]) {
    const login = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: u.username, password }),
    });
    assert.equal(login.status, 200, `Login failed for ${u.username}`);
    u.cookie = login.headers.get('set-cookie').split(';')[0];
  }

  // -------------------------------------------------------------------------
  // Case 1: POST /stores/min (was crashing with ReferenceError: lines is not defined)
  // -------------------------------------------------------------------------
  await t.test('1. POST /stores/min succeeds without ReferenceError and posts MIN + issue + stock_moves', async () => {
    const itemRes = await req('POST', '/stores/items', keeper, {
      name: `MIN Seal Kit ${marker}`,
      unit: 'nos',
      unit_cost: '350.00',
      balance: 10,
      is_general: true,
    });
    assert.equal(itemRes.status, 201, itemRes.text);
    const item = itemRes.data;

    const minRes = await req('POST', '/stores/min', keeper, {
      job_id: repairJobId,
      purpose: 'Seal replacement',
      items: [{ store_item_id: item.id, description: item.name, qty: 2, unit_price: '350.00' }],
    });
    assert.equal(minRes.status, 201, `POST /stores/min failed: ${minRes.text}`);
    assert.equal(minRes.data.ok, true);
    assert.equal(minRes.data.items_count, 1);
    assert.equal(minRes.data.total_cost, 700);

    const shelf = await req('GET', `/stores/items?q=${encodeURIComponent(item.name)}`, keeper);
    assert.equal(shelf.status, 200);
    assert.equal(shelf.data[0].balance, 8);
  });

  // -------------------------------------------------------------------------
  // Case 2: POST /stores/items/:id/txn — negative adjust + repeated txns (no 23505)
  // -------------------------------------------------------------------------
  await t.test('2. POST /stores/items/:id/txn supports negative adjust and repeated transactions without 23505', async () => {
    const itemRes = await req('POST', '/stores/items', keeper, {
      name: `Bolt M12 ${marker}`,
      unit: 'nos',
      unit_cost: '50.00',
      balance: 0,
      is_general: true,
    });
    assert.equal(itemRes.status, 201, itemRes.text);
    const itemId = itemRes.data.id;

    // 1st receipt (+10)
    const r1 = await req('POST', `/stores/items/${itemId}/txn`, keeper, { txn_type: 'receipt', qty: 10, ref: 'REC-1' });
    assert.equal(r1.status, 201, r1.text);
    assert.equal(r1.data.balance_after, 10);

    // 2nd receipt (+5) — previously crashed with 23505 unique_violation on uq_stock_moves!
    const r2 = await req('POST', `/stores/items/${itemId}/txn`, keeper, { txn_type: 'receipt', qty: 5, ref: 'REC-2' });
    assert.equal(r2.status, 201, r2.text);
    assert.equal(r2.data.balance_after, 15);

    // 1st negative adjust (-4) — previously Math.abs turned -4 into +4!
    const a1 = await req('POST', `/stores/items/${itemId}/txn`, keeper, { txn_type: 'adjust', qty: -4, reason: 'Damaged bolts' });
    assert.equal(a1.status, 201, a1.text);
    assert.equal(a1.data.qty, -4);
    assert.equal(a1.data.balance_after, 11);

    // 2nd negative adjust (-1) — proves repeated adjust does not hit 23505
    const a2 = await req('POST', `/stores/items/${itemId}/txn`, keeper, { txn_type: 'adjust', qty: -1, reason: 'Count variance' });
    assert.equal(a2.status, 201, a2.text);
    assert.equal(a2.data.balance_after, 10);

    // Issue (-2)
    const i1 = await req('POST', `/stores/items/${itemId}/txn`, keeper, { txn_type: 'issue', qty: 2, ref: 'ISS-1' });
    assert.equal(i1.status, 201, i1.text);
    assert.equal(i1.data.balance_after, 8);

    // Verify ledger-computed balance via GET /stores/items and GET /general-stock/items/:id
    const shelf = await req('GET', `/stores/items?q=${encodeURIComponent(`Bolt M12 ${marker}`)}`, keeper);
    assert.equal(shelf.data[0].balance, 8);

    // Case 3b: GET /general-stock/items/:id (previously 500 WHERE item_id = ?)
    const genItem = await req('GET', `/general-stock/items/${itemId}`, keeper);
    assert.equal(genItem.status, 200, genItem.text);
    assert.equal(genItem.data.transactions.length, 5);
  });

  // -------------------------------------------------------------------------
  // Case 3: Fabrication costing, Tyre/Battery issues ?q=..., TB requests/:id & TB issue qty_issued
  // -------------------------------------------------------------------------
  await t.test('3. Fabrication costing, Tyre/Battery search, TB requests/:id, and POST /tb/issue qty_issued', async () => {
    // Fabrication costing sheet + adjustment -> GET /fabrication/costing/:jobId (previously 500 missing table)
    const saveSheet = await req('POST', `/fabrication/costing/${fabJobId}/save`, keeper, {
      estimated_materials: 1500,
      estimated_labour: 900,
      notes: 'PR0B fab costing',
    });
    assert.equal(saveSheet.status, 200, saveSheet.text);
    const addAdj = await req('POST', `/fabrication/costing/${fabJobId}/adjustments`, keeper, {
      kind: 'outsourced_work',
      description: 'CNC machining',
      amount: 4500,
      reason: 'External lathe work',
    });
    assert.equal(addAdj.status, 201, addAdj.text);

    const fabCost = await req('GET', `/fabrication/costing/${fabJobId}`, keeper);
    assert.equal(fabCost.status, 200, fabCost.text);
    assert.equal(fabCost.data.adjustments.length, 1);
    assert.equal(Number(fabCost.data.adjustments[0].amount), 4500);
    assert.ok(fabCost.data.sheet);

    // Seed TB spec, raise TB request, approve MRN, verify GET /tb/requests & /tb/requests/:id
    const specId = await insert(
      `INSERT INTO core.tb_specs (kind, spec_key, label, unit_price, active)
       VALUES ('tyre', ?, ?, 85000, TRUE)`,
      [`11R225-${marker}`, `11R22.5 Radial ${marker}`]
    );
    const tbCreate = await req('POST', '/tb/requests', keeper, {
      kind: 'tyre',
      asset_id: assetId,
      site: 'Central',
      lines: [{ spec_id: specId, qty: 2, reason: 'worn', position: 'FL' }],
    });
    assert.equal(tbCreate.status, 201, tbCreate.text);
    const tbMrnId = tbCreate.data.id;
    const tbMrnLineId = tbCreate.data.line_ids[0];

    // Approve the MRN directly so we can issue against it
    await db.run("UPDATE cw.mrn SET approval_status = 'approved' WHERE id = ?", [tbMrnId]);

    const tbList = await req('GET', '/tb/requests?kind=tyre', keeper);
    assert.equal(tbList.status, 200, tbList.text);
    const found = tbList.data.find((r) => Number(r.id) === tbMrnId);
    assert.ok(found, 'MRN-level TB request must appear in GET /tb/requests');
    assert.equal(found.lines, 1);
    assert.equal(found.qty, 2);
    assert.equal(found.issued_lines, 0);

    // GET /tb/requests/:id must return real lines (NOT hardcoded lines: [])
    const tbDet = await req('GET', `/tb/requests/${tbMrnId}`, keeper);
    assert.equal(tbDet.status, 200, tbDet.text);
    assert.equal(tbDet.data.id, tbMrnId);
    assert.equal(tbDet.data.lines.length, 1);
    assert.equal(tbDet.data.lines[0].mrn_line_id, tbMrnLineId);
    assert.equal(tbDet.data.lines[0].issued, 0);

    // POST /tb/issue must increment qty_issued and NEVER qty_received
    const tbIss = await req('POST', '/tb/issue', keeper, {
      mrn_line_id: tbMrnLineId,
      qty: 1,
      units: [{ serial_no: `TYR-SN-${marker}-1`, position: 'FL' }],
    });
    assert.equal(tbIss.status, 201, tbIss.text);
    const mlAfter = await db.get('SELECT qty_received, qty_issued FROM cw.mrn_lines WHERE id = ?', [tbMrnLineId]);
    assert.equal(Number(mlAfter.qty_received), 0, 'POST /tb/issue must NOT increment qty_received');
    assert.equal(Number(mlAfter.qty_issued), 1, 'POST /tb/issue MUST increment qty_issued');

    const tbDetAfter = await req('GET', `/tb/requests/${tbMrnId}`, keeper);
    assert.equal(tbDetAfter.data.lines[0].issued, 1);

    // GET /tyre-battery/issues?q=... must NOT throw 500 on i.description
    const tbSearch = await req('GET', `/tyre-battery/issues?kind=tyre&q=${encodeURIComponent(marker)}`, keeper);
    assert.equal(tbSearch.status, 200, tbSearch.text);
    assert.ok(tbSearch.data.issues.length >= 1);
  });

  // -------------------------------------------------------------------------
  // Case 4: Counts & Disposals (can + totals) AND Part Number Master (check-part-number, bin-card, opening-baseline)
  // -------------------------------------------------------------------------
  await t.test('4. Counts/Disposals payloads (can & totals) and Part Number Master (check-part-number, bin-card, opening-baseline)', async () => {
    // Counts list + detail + line update
    const cntCreate = await req('POST', '/stores/counts', keeper, { store_id: wsId, kind: 'general', note: `Count ${marker}` });
    assert.equal(cntCreate.status, 201, cntCreate.text);
    assert.ok(cntCreate.data.can && typeof cntCreate.data.can.count === 'boolean');
    assert.ok(cntCreate.data.totals && typeof cntCreate.data.totals.lines === 'number');
    assert.equal(cntCreate.data.can.count, true);
    assert.equal(cntCreate.data.can.approve, false);

    const cntList = await req('GET', '/stores/counts?status=open', keeper);
    assert.equal(cntList.status, 200, cntList.text);
    const listItem = cntList.data.find((x) => Number(x.id) === Number(cntCreate.data.id));
    assert.ok(listItem, 'status=open must return counting/submitted sessions');
    assert.ok(listItem.totals && typeof listItem.totals.counted === 'number');

    if (cntCreate.data.lines.length > 0) {
      const lineId = cntCreate.data.lines[0].id;
      const lineUpd = await req('PUT', `/stores/counts/${cntCreate.data.id}/lines/${lineId}`, keeper, { counted_qty: 7 });
      assert.equal(lineUpd.status, 200, lineUpd.text);
      assert.equal(Number(lineUpd.data.id), Number(lineId), 'PUT /counts/:id/lines/:line must return line object with matching line id');
      assert.equal(lineUpd.data.counted, true);
      assert.equal(lineUpd.data.counted_qty, 7);
    }

    const cntDet = await req('GET', `/stores/counts/${cntCreate.data.id}`, keeper);
    assert.equal(cntDet.status, 200, cntDet.text);
    assert.ok(cntDet.data.can && cntDet.data.totals);

    // Disposals list + detail
    const dspCreate = await req('POST', '/stores/disposals', keeper, {
      store_id: wsId,
      buyer: 'Lanka Scrap',
      amount: 12000,
      lines: [{ kind: 'part', description: `Scrap Gear ${marker}`, qty: 3, unit: 'nos' }],
    });
    assert.equal(dspCreate.status, 201, dspCreate.text);
    assert.equal(dspCreate.data.can.edit, true);
    assert.equal(dspCreate.data.can.approve, false);

    const dspDetMgr = await req('GET', `/stores/disposals/${dspCreate.data.id}`, manager);
    assert.equal(dspDetMgr.status, 200, dspDetMgr.text);
    assert.equal(dspDetMgr.data.can.approve, true, 'Independent manager should see can.approve = true');

    const dspList = await req('GET', '/stores/disposals?status=open', keeper);
    assert.equal(dspList.status, 200, dspList.text);
    const dspRow = dspList.data.find((x) => Number(x.id) === Number(dspCreate.data.id));
    assert.ok(dspRow);
    assert.equal(Number(dspRow.lines), 1);

    // Stock Master: check-part-number, quick-create, opening-baseline (counted_qty + repeat), bin-card
    const pn = `PRB-${marker.slice(0, 4).toUpperCase()}`;
    const chkFree = await req('GET', `/stores/stock-master/check-part-number?part_number=${encodeURIComponent(pn)}`, keeper);
    assert.equal(chkFree.status, 200, chkFree.text);
    assert.equal(chkFree.data.valid, true);
    assert.equal(chkFree.data.available, true);
    assert.equal(chkFree.data.display, pn);

    const qc = await req('POST', '/stores/stock-master/quick-create', keeper, {
      name: `Core Filter ${marker}`,
      section: 'filters',
      category_prefix: 'FLT',
      part_number: pn,
      unit: 'nos',
      unit_price: '1250.00',
    });
    assert.equal(qc.status, 201, qc.text);
    const stockItemId = qc.data.stock_item_id;

    const chkDup = await req('GET', `/stores/stock-master/check-part-number?part_number=${encodeURIComponent(pn)}`, keeper);
    assert.equal(chkDup.data.valid, true);
    assert.equal(chkDup.data.available, false);
    assert.match(chkDup.data.error, /already assigned/i);

    // 1st opening baseline using frontend payload shape (`counted_qty` + `unit_cost`)
    const ob1 = await req('POST', '/stores/stock-master/opening-baseline', keeper, {
      store_id: storeId,
      baseline_date: '2026-12-20',
      notes: 'Initial physical count',
      items: [{ stock_item_id: stockItemId, counted_qty: 12, unit_cost: 1300 }],
    });
    assert.equal(ob1.status, 201, ob1.text);
    assert.equal(ob1.data.count, 1, 'opening-baseline must read counted_qty from part_number_master.js');

    // 2nd re-baseline (8) must succeed cleanly without 23505 on stock_moves
    const ob2 = await req('POST', '/stores/stock-master/opening-baseline', keeper, {
      store_id: storeId,
      baseline_date: '2026-12-21',
      notes: 'Recount adjustment',
      items: [{ stock_item_id: stockItemId, counted_qty: 8, unit_cost: 1300 }],
    });
    assert.equal(ob2.status, 201, ob2.text);
    assert.equal(ob2.data.count, 1);

    // Bin card must look up core.stock_items (not store_items) and return transactions + store_balances + total_transactions
    const bc = await req('GET', `/stores/stock-master/${stockItemId}/bin-card`, keeper);
    assert.equal(bc.status, 200, bc.text);
    assert.equal(bc.data.item.id, stockItemId);
    assert.equal(bc.data.item.part_number, pn);
    assert.equal(bc.data.item.on_hand_qty, 8);
    assert.ok(Array.isArray(bc.data.store_balances) && bc.data.store_balances.length >= 1);
    assert.equal(bc.data.total_transactions, 2);
    assert.equal(bc.data.transactions[0].txn_type, 'OPENING_BALANCE');
  });

  // -------------------------------------------------------------------------
  // Case 5: POST /stores/stock-issue negative stock 409 guard & override cap/reason
  // -------------------------------------------------------------------------
  await t.test('5. POST /stores/stock-issue blocks negative stock (409) and enforces override cap + reason', async () => {
    const itemRes = await req('POST', '/stores/items', keeper, {
      name: `Scarce Valve ${marker}`,
      unit: 'nos',
      unit_cost: '900.00',
      balance: 2,
      is_general: true,
    });
    assert.equal(itemRes.status, 201, itemRes.text);
    const item = itemRes.data;

    // 5a: Requesting 5 when only 2 in stock -> MUST return 409 (not 201 with warning!)
    const over = await req('POST', '/stores/stock-issue', keeper, {
      job_id: repairJobId,
      received_by: 'Mechanic A',
      lines: [{ store_item_id: item.id, description: item.name, qty: 5, unit_price: '900.00' }],
    });
    assert.equal(over.status, 409, `Expected 409 on negative stock, got ${over.status}: ${over.text}`);

    // Verify atomic rollback: balance is still 2
    const bal1 = await req('GET', `/stores/items?q=${encodeURIComponent(item.name)}`, keeper);
    assert.equal(bal1.data[0].balance, 2);

    // 5b: Keeper WITHOUT stores.stock.override_negative sending allow_negative_override -> 403
    const noCap = await req('POST', '/stores/stock-issue', keeper, {
      job_id: repairJobId,
      received_by: 'Mechanic A',
      allow_negative_override: true,
      override_reason: 'Trying to bypass negative stock guard',
      lines: [{ store_item_id: item.id, description: item.name, qty: 5, unit_price: '900.00' }],
    });
    assert.equal(noCap.status, 403, noCap.text);

    // 5c: Manager WITH override cap but missing/short reason -> 400
    const noReason = await req('POST', '/stores/stock-issue', manager, {
      job_id: repairJobId,
      received_by: 'Mechanic A',
      allow_negative_override: true,
      override_reason: 'ok',
      lines: [{ store_item_id: item.id, description: item.name, qty: 5, unit_price: '900.00' }],
    });
    assert.equal(noReason.status, 400, noReason.text);

    // 5d: Fabrication job forbids negative override even for manager -> 403
    const fabOvr = await req('POST', '/stores/stock-issue', manager, {
      job_id: fabJobId,
      received_by: 'Fab Welder',
      allow_negative_override: true,
      override_reason: 'Emergency fabrication override attempt',
      lines: [{ store_item_id: item.id, description: item.name, qty: 5, unit_price: '900.00' }],
    });
    assert.equal(fabOvr.status, 403, fabOvr.text);

    // 5e: Manager WITH override cap + valid reason on repair job -> 201 + audit entry
    const validOvr = await req('POST', '/stores/stock-issue', manager, {
      job_id: repairJobId,
      received_by: 'Mechanic A',
      allow_negative_override: true,
      override_reason: 'GRN invoice delayed at gatehouse',
      lines: [{ store_item_id: item.id, description: item.name, qty: 5, unit_price: '900.00' }],
    });
    assert.equal(validOvr.status, 201, validOvr.text);
    const audit = await db.get(
      "SELECT action, reason FROM core.audit_log WHERE entity = 'stock_guard' AND action = 'negative_override' AND user_id = ? ORDER BY id DESC LIMIT 1",
      [manager.id]
    );
    assert.ok(audit, 'Negative override must be logged in audit_log');
    assert.equal(audit.reason, 'GRN invoice delayed at gatehouse');
  });

  // -------------------------------------------------------------------------
  // Case 6: filtersPostgres signed balances + breakdown_start/end
  // -------------------------------------------------------------------------
  await t.test('6. filtersPostgres returns signed stock balances and breakdown_start/breakdown_end', async () => {
    const ItemMasterService = require('../src/services/inventory/ItemMasterService');
    const StockLedgerService = require('../src/services/inventory/StockLedgerService');
    const userObj = { id: manager.id, username: manager.username, roles: [mgrRole], workshop_id: wsId, activeWorkshopId: wsId, activeStoreId: storeId, isAllSitesMode: false };
    const ctxBefore = await filtersPg.stockContext(userObj);
    const targetStoreId = (ctxBefore.store && Number(ctxBefore.store.id)) || storeId;
    const fKey = `FLTPR0B${marker.toUpperCase()}`;
    const coreTx = db.withSchema('core');
    const createdFlt = await ItemMasterService.createItem(coreTx, {
      name: `Oil Filter (${fKey})`,
      item_type: 'filter',
      part_number: fKey,
      unit: 'nos',
      default_wac_unit_cost: 2500,
      source_table: 'store_items',
    }, userObj);
    await StockLedgerService.postMovement(coreTx, {
      storeLocationId: targetStoreId,
      stockItemId: createdFlt.id,
      txnType: 'GRN_IN',
      qtyDelta: 10,
      unitCost: 2500,
      refType: 'grn',
      refNo: `GRN-PR0B-${marker}`,
      idempotencyKey: `pr0b_flt_in:${marker}`,
      actor: userObj,
    });
    await StockLedgerService.postMovement(coreTx, {
      storeLocationId: targetStoreId,
      stockItemId: createdFlt.id,
      txnType: 'ISSUE_OUT',
      qtyDelta: -3,
      unitCost: 2500,
      refType: 'issue',
      refNo: `ISS-PR0B-${marker}`,
      idempotencyKey: `pr0b_flt_out:${marker}`,
      actor: userObj,
    });
    const srch = await filtersPg.stockSearch(userObj, { q: fKey });
    assert.ok(srch && Array.isArray(srch.items), 'stockSearch must return { store, rule, items, equivalents }');
    assert.equal(srch.items.length, 1);
    assert.equal(Number(srch.items[0].in_stock), 7, 'Signed balance must be 10 - 3 = 7 (not unsigned 13)');

    const ctxAfter = await filtersPg.stockContext(userObj);
    assert.equal(
      Math.round((Number(ctxAfter.total_qty) - Number(ctxBefore.total_qty)) * 100) / 100,
      7,
      'stockContext total_qty delta must use signed sum (+10 - 3 = +7, not +13)'
    );

    // Create an open breakdown job card for assetId and verify servicePlan sees breakdown_start
    await db.run(
      `INSERT INTO cw.job_cards (job_no, asset_id, workshop_id, type, status, breakdown, description, reported_at)
       VALUES (?, ?, ?, 'repair', 'IN_PROGRESS', TRUE, 'PR0B Breakdown Test', '2026-12-10T08:00:00Z')`,
      [`CW/B/2026/PR0B-${marker}`, assetId, wsId]
    );
    const plan = await filtersPg.servicePlan(userObj, { month: '2026-12', asset_id: assetId, include_ok: '1', include_long_overdue: '1' });
    const all = [
      ...(plan.breakdown_opportunities || []),
      ...(plan.on_breakdown || []),
      ...(plan.carry || []),
      ...(plan.due || []),
      ...(plan.ok || []),
      ...(plan.parked || []),
    ];
    const v = all.find((x) => Number(x.asset_id) === assetId);
    assert.ok(v && v.breakdowns && v.breakdowns.open_breakdown, 'filtersPostgres.servicePlan must detect open breakdown via breakdown_start');
    assert.equal(v.breakdowns.open_breakdown.start, '2026-12-10');
  });

  // -------------------------------------------------------------------------
  // Case 7: purchasingPostgres enums + clearLinePurchase 409 guard + GRN/Voucher/MIN rejection reversals
  // -------------------------------------------------------------------------
  await t.test('7. purchasingPostgres enums/guards and transactional GRN, GRN-voucher & MIN rejection reversals', async () => {
    const itemRes = await req('POST', '/stores/items', keeper, {
      name: `Hydraulic Hose ${marker}`,
      unit: 'nos',
      unit_cost: '1000.00',
      balance: 5,
      is_general: true,
    });
    assert.equal(itemRes.status, 201, itemRes.text);
    const item = itemRes.data;

    // Create MRN with 2 lines and approve
    const mrnRes = await req('POST', '/stores/mrn', keeper, {
      job_id: repairJobId,
      purpose: 'PR0B Rejection & Purchasing test',
      lines: [
        { store_item_id: item.id, description: item.name, qty: 4, unit: 'nos' },
        { store_item_id: item.id, description: item.name, qty: 3, unit: 'nos' },
      ],
    });
    assert.equal(mrnRes.status, 201, mrnRes.text);
    const mrnId = mrnRes.data.mrn.id;
    const line1Id = mrnRes.data.lines[0].id;
    const line2Id = mrnRes.data.lines[1].id;
    await db.run("UPDATE cw.mrn SET approval_status = 'approved' WHERE id = ?", [mrnId]);

    // Set canonical purchasing source & priority on line 1 and line 2
    const srcRes = await req('POST', `/purchasing/lines/${line1Id}/source`, manager, { purchase_source: 'local_purchase' });
    assert.equal(srcRes.status, 200, srcRes.text);
    const prioRes = await req('POST', `/purchasing/lines/${line1Id}/priority`, manager, { buying_priority: 'P1_CRITICAL' });
    assert.equal(prioRes.status, 200, prioRes.text);
    const prio2Res = await req('POST', `/purchasing/lines/${line2Id}/priority`, manager, { buying_priority: 'P2_URGENT' });
    assert.equal(prio2Res.status, 200, prio2Res.text);
    assert.equal(prio2Res.data.buying_priority, 'P2_URGENT');

    const mon = await req('GET', '/purchasing/flow/monitor', manager);
    assert.equal(mon.status, 200, mon.text);
    assert.ok(mon.data.pipeline.to_buy_local >= 1, 'local_purchase must increment to_buy_local');
    assert.ok(mon.data.urgency.p1_critical >= 1, 'P1_CRITICAL must increment p1_critical');
    assert.ok(mon.data.urgency.p2_urgent >= 1, 'P2_URGENT must increment p2_urgent');

    const urgentTab = await req('GET', '/purchasing/queue?tab=urgent', manager);
    assert.equal(urgentTab.status, 200, urgentTab.text);
    assert.ok(urgentTab.data.rows.some((r) => Number(r.id) === line1Id), 'P1_CRITICAL line must appear in urgent tab');
    assert.ok(urgentTab.data.rows.some((r) => Number(r.id) === line2Id), 'P2_URGENT line must appear in urgent tab');

    // Mark line 1 purchased
    assert.equal((await req('POST', `/purchasing/lines/${line1Id}/purchase`, manager, { supplier: 'Test Vendor', purchase_amount: 4000 })).status, 200);

    // Receive line 1 via single GRN (qty 4 -> balance 5 + 4 = 9)
    const grnRes = await req('POST', '/stores/grn', keeper, {
      mrn_id: mrnId,
      mrn_line_id: line1Id,
      store_item_id: item.id,
      qty: 4,
      unit_price: '1000.00',
      supplier: 'Test Vendor',
    });
    assert.equal(grnRes.status, 201, grnRes.text);
    const grnId = grnRes.data.id;
    const shelfBal = async () => (await req('GET', `/stores/items?q=${encodeURIComponent(item.name)}`, keeper)).data[0].balance;
    assert.equal(await shelfBal(), 9);

    // clearLinePurchase MUST return 409 while qty_received > 0
    const clrBlocked = await req('DELETE', `/purchasing/lines/${line1Id}/purchase`, manager);
    assert.equal(clrBlocked.status, 409, `Expected 409 on clearLinePurchase with qty_received > 0, got ${clrBlocked.status}: ${clrBlocked.text}`);

    // Issue 2 units from grnId via POST /stores/stock-issue -> balance 9 - 2 = 7
    const issFromGrn = await req('POST', '/stores/stock-issue', keeper, {
      job_id: repairJobId,
      received_by: 'Mech B',
      lines: [{ grn_id: grnId, mrn_line_id: line1Id, store_item_id: item.id, description: item.name, qty: 2, unit_price: '1000.00' }],
    });
    assert.equal(issFromGrn.status, 201, issFromGrn.text);
    const minId = issFromGrn.data.min_id;
    assert.equal(await shelfBal(), 7);

    // Rejecting GRN while 2 units are still issued against it MUST fail with 409!
    const grnRejIssued = await req('POST', `/stores/grn/${grnId}/reject`, manager, { reason: 'Wrong item' });
    assert.equal(grnRejIssued.status, 409, `Expected 409 rejecting GRN with active issues, got ${grnRejIssued.status}: ${grnRejIssued.text}`);

    // Reject the MIN -> reverses stock (+2 -> 9), voids issues, decrements mrn_lines.qty_issued (2 -> 0), removes job_parts & refreshes job cost
    const minRej = await req('POST', `/stores/min/${minId}/reject`, manager, { reason: 'Wrong job card' });
    assert.equal(minRej.status, 200, minRej.text);
    assert.equal(minRej.data.status, 'rejected');
    assert.equal(await shelfBal(), 9, 'Rejecting MIN must restore stock balance');
    const mlAfterMinRej = await db.get('SELECT qty_issued FROM cw.mrn_lines WHERE id = ?', [line1Id]);
    assert.equal(Number(mlAfterMinRej.qty_issued), 0, 'Rejecting MIN must decrement mrn_lines.qty_issued');
    const issVoided = await db.get('SELECT voided FROM cw.issues WHERE min_id = ? LIMIT 1', [minId]);
    assert.equal(issVoided.voided, true, 'Rejecting MIN must void its issues');

    // Re-rejecting same MIN MUST return 409 (no double credit!)
    assert.equal((await req('POST', `/stores/min/${minId}/reject`, manager, { reason: 'Duplicate reject' })).status, 409);
    assert.equal(await shelfBal(), 9);

    // Now rejecting the GRN succeeds -> reverses stock (-4 -> 5), decrements mrn_lines.qty_received (4 -> 0), resets MRN status to open
    const grnRej = await req('POST', `/stores/grn/${grnId}/reject`, manager, { reason: 'Damaged on delivery' });
    assert.equal(grnRej.status, 200, grnRej.text);
    assert.equal(grnRej.data.status, 'rejected');
    assert.equal(await shelfBal(), 5, 'Rejecting GRN must reverse stock_moves cleanly');
    const mlAfterGrnRej = await db.get('SELECT qty_received FROM cw.mrn_lines WHERE id = ?', [line1Id]);
    assert.equal(Number(mlAfterGrnRej.qty_received), 0, 'Rejecting GRN must decrement mrn_lines.qty_received');
    const mrnAfterGrnRej = await db.get('SELECT status FROM cw.mrn WHERE id = ?', [mrnId]);
    assert.equal(mrnAfterGrnRej.status, 'open');

    // Re-rejecting same GRN MUST return 409 (no double deduction!)
    assert.equal((await req('POST', `/stores/grn/${grnId}/reject`, manager, { reason: 'Duplicate' })).status, 409);
    assert.equal(await shelfBal(), 5);

    // Now clearLinePurchase succeeds because qty_received === 0 and GRN is rejected
    assert.equal((await req('DELETE', `/purchasing/lines/${line1Id}/purchase`, manager)).status, 200);

    // Multi-line GRN voucher rejection reverses ALL voucher lines atomically
    const vouchRes = await req('POST', '/stores/grn-vouchers', keeper, {
      supplier: 'Voucher Vendor',
      physical_store_id: storeId,
      lines: [
        { mrn_id: mrnId, mrn_line_id: line1Id, store_item_id: item.id, description: item.name, qty: 2, unit_price: '1000.00' },
        { mrn_id: mrnId, mrn_line_id: line2Id, store_item_id: item.id, description: item.name, qty: 3, unit_price: '1000.00' },
      ],
    });
    assert.equal(vouchRes.status, 201, vouchRes.text);
    const voucherId = vouchRes.data.id;
    assert.equal(await shelfBal(), 10, 'Voucher receipt added 2 + 3 = 5 -> 10');

    const vouchRej = await req('POST', `/stores/grn-vouchers/${voucherId}/reject`, manager, { reason: 'Invoice mismatch' });
    assert.equal(vouchRej.status, 200, vouchRej.text);
    assert.equal(vouchRej.data.status, 'rejected');
    assert.equal(await shelfBal(), 5, 'Rejecting GRN voucher must reverse all lines back to 5');
    const ml1v = await db.get('SELECT qty_received FROM cw.mrn_lines WHERE id = ?', [line1Id]);
    const ml2v = await db.get('SELECT qty_received FROM cw.mrn_lines WHERE id = ?', [line2Id]);
    assert.equal(Number(ml1v.qty_received), 0);
    assert.equal(Number(ml2v.qty_received), 0);
    assert.equal((await req('POST', `/stores/grn-vouchers/${voucherId}/reject`, manager, { reason: 'Double reject' })).status, 409);

    // MIN with a recorded issue return cannot be rejected (409)
    const issRetMin = await req('POST', '/stores/stock-issue', keeper, {
      job_id: repairJobId,
      received_by: 'Mech C',
      lines: [{ store_item_id: item.id, description: item.name, qty: 2, unit_price: '1000.00' }],
    });
    assert.equal(issRetMin.status, 201, issRetMin.text);
    const retRes = await req('POST', `/stores/issues/${issRetMin.data.issued[0].issue_id}/return`, keeper, { qty: 1, note: 'Unused' });
    assert.equal(retRes.status, 201, retRes.text);
    const minRejWithRet = await req('POST', `/stores/min/${issRetMin.data.min_id}/reject`, manager, { reason: 'Attempt reject after return' });
    assert.equal(minRejWithRet.status, 409, minRejWithRet.text);

    // Sanity check direct purchasingPg helper export
    assert.equal(typeof purchasingPg.clearLinePurchase, 'function');
  });
});
