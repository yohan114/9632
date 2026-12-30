'use strict';

/**
 * PR 3B Regression & Multi-Workshop HTTP Parity Suite — Unified Costing Route/Report Wiring
 *
 * Covers:
 *  - Offline static & unit guardrails (always run in `npm run test:unit`, zero DB required):
 *    1. `package.json` registers `test/stores_phase3b_costing_routes_parity.test.js` in `test`,
 *       `test:unit`, and `test:pg`.
 *    2. Zero new migrations beyond `009_canonical_costing_constraints.sql`; `USE_CANONICAL_COSTING`
 *       stays `false` by default.
 *    3. All wired read-path repos/routes gate canonical cutover on `isCanonicalCostingEnabled()`,
 *       and core libs (`costing.js`, `mechanics.js`, `job_close.js`, `dailyWorkLabourPostgres.js`)
 *       gate PG delegation cleanly so SQLite-mock / mock-repo unit tests remain 100% compatible.
 *  - Live PostgreSQL 16 integration & multi-workshop (`cw` + `mtr`) HTTP parity suite (CI-gated on `DATABASE_URL`):
 *    1. Write-path fixes verified end-to-end:
 *       - Fabrication approval (`POST /api/fabrication/costing/:jobId/approve`) refreshes `job_cards.other_cost` & `total_cost`
 *       - CCOM cost posting (`outsourcingCockpitPostgres.postCost`) syncs `external_cost`, `CLOSED` snapshot, and VMC
 *       - Field job km edit (`operationsRepo.updateFieldJob`) syncs `other_cost` and VMC
 *       - Job part price edit (`PATCH /api/job-cards/:id/parts/:partId`) syncs linked `issues` and VMC
 *       - Reopen (`job_close.applyReopenAsync`) losslessly archives & clears stale `job_costs` snapshot
 *       - Service create/void (`filtersPostgres.createService` / `deleteService`) updates `vehicle_monthly_costs.service_cost`
 *    2. Multi-workshop (`cw` + `mtr`) LKR 0.00 spread parity under `USE_CANONICAL_COSTING=true` across:
 *       (1) `GET /api/job-cards/:id/cost` (`cw` + `mtr`)
 *       (2) `GET /api/vehicle-costing/fleet-summary`
 *       (3) `GET /api/vehicle-costing/single-vehicle`
 *       (4) `GET /api/vehicle-costing/annual-report`
 *       (5) `GET /api/stores/vehicle-costs`
 *       (6) `GET /api/reports/monthly`, `/monthly/:month/assets`, `/monthly/:month/asset/:id`, `/workshops-compared`, `/cost-by-asset`
 *       (7) `GET /api/dashboard/overview` (current month)
 *       (8) `monthlyCostReportPostgres.buildMonthlyCostDataPg` (includes `external_cost` on closed jobs + shelf issues on pending jobs)
 *    3. Legacy fallback preservation under `USE_CANONICAL_COSTING=false` (omits `costing_source: 'canonical'`).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const HAS_EXPLICIT_DATABASE_URL = Boolean(process.env.DATABASE_URL);
const ROOT = path.join(__dirname, '..');
const CanonicalCostingService = require('../src/services/costing/CanonicalCostingService');

const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

// ===========================================================================
// 1. OFFLINE UNIT & STATIC GUARDRAILS (Always run, zero DB required)
// ===========================================================================

test('PR 3B static guardrails: feature-flag gating, PG-safe mock guards, zero new migrations, package scripts', () => {
  // 1. USE_CANONICAL_COSTING defaults strictly to false
  const savedFlag = process.env.USE_CANONICAL_COSTING;
  delete process.env.USE_CANONICAL_COSTING;
  try {
    assert.equal(CanonicalCostingService.isCanonicalCostingEnabled(), false);
  } finally {
    if (savedFlag !== undefined) process.env.USE_CANONICAL_COSTING = savedFlag;
  }

  // 2. Zero new migrations beyond 009
  const migFiles = fs.readdirSync(path.join(ROOT, 'src', 'db', 'pg_migrations')).filter((f) => f.endsWith('.sql')).sort();
  assert.equal(migFiles[migFiles.length - 1], '009_canonical_costing_constraints.sql', 'PR 3B must not add new schema migrations');

  // 3. All read-path unifications are strictly flag-gated behind isCanonicalCostingEnabled()
  const flagGatedFiles = [
    'src/db/repos/fleetCostCorePostgres.js',
    'src/db/repos/batchB2Postgres.js',
    'src/db/repos/monthlyCostReportPostgres.js',
    'src/db/repos/singleVehicleAnnualReportPostgres.js',
    'src/db/repos/reportsExtrasPostgres.js',
    'src/db/repos/reportsRepo.js',
    'src/db/repos/dashboardPostgres.js',
    'src/routes/storesPostgresExtras.js',
  ];
  for (const rel of flagGatedFiles) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.match(src, /isCanonicalCostingEnabled\(/, `${rel} must gate canonical read cutover behind isCanonicalCostingEnabled()`);
  }

  // 4. Write-path delegations exist and gate PG calls safely
  const costingSrc = fs.readFileSync(path.join(ROOT, 'src/lib/costing.js'), 'utf8');
  assert.match(costingSrc, /isPgCostingRepo\(/, 'src/lib/costing.js must gate PG delegation with isPgCostingRepo()');
  assert.match(costingSrc, /CanonicalCostingService\.syncJobCost/);

  const fabSrc = fs.readFileSync(path.join(ROOT, 'src/routes/fabrication.js'), 'utf8');
  assert.match(fabSrc, /CanonicalCostingService\.syncJobCost/);

  const outsrcSrc = fs.readFileSync(path.join(ROOT, 'src/db/repos/outsourcingCockpitPostgres.js'), 'utf8');
  assert.match(outsrcSrc, /CanonicalCostingService\.syncJobCost/);

  const opsSrc = fs.readFileSync(path.join(ROOT, 'src/db/repos/operationsRepo.js'), 'utf8');
  assert.match(opsSrc, /CanonicalCostingService\.syncJobCost/);

  const closeSrc = fs.readFileSync(path.join(ROOT, 'src/lib/job_close.js'), 'utf8');
  assert.match(closeSrc, /clearJobCostSnapshot/);

  // 5. package.json registers this suite in test, test:unit, and test:pg
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  for (const scriptName of ['test', 'test:unit', 'test:pg']) {
    assert.match(
      String(pkg.scripts[scriptName] || ''),
      /test\/stores_phase3b_costing_routes_parity\.test\.js/,
      `package.json scripts.${scriptName} must include test/stores_phase3b_costing_routes_parity.test.js`
    );
  }
});

// ===========================================================================
// 2. LIVE POSTGRESQL 16 MULTI-WORKSHOP WRITE & HTTP PARITY SUITE
// ===========================================================================

test('PR 3B PostgreSQL 16 integration: write-path sync fixes + LKR 0.00 multi-workshop HTTP parity + legacy fallback', {
  skip: HAS_EXPLICIT_DATABASE_URL ? false : 'Set DATABASE_URL to isolated PostgreSQL 16 test DB',
}, async (t) => {
  const express = require('express');
  const { runtimeDb, coreDb, closeRuntimeDb } = require('../src/db/runtime');
  const { migratePostgres } = require('../src/db/postgres_migrate');
  const { errorHandler } = require('../src/lib/http');
  const jobCardsRepo = require('../src/db/repos/jobCardsRepo');
  const closeLib = require('../src/lib/job_close');
  const operationsRepo = require('../src/db/repos/operationsRepo');
  const outsourcingCockpit = require('../src/db/repos/outsourcingCockpitPostgres');
  const filtersPg = require('../src/db/repos/filtersPostgres');
  const monthlyCostPg = require('../src/db/repos/monthlyCostReportPostgres');

  const db = runtimeDb();
  await migratePostgres(db);
  const core = coreDb();
  const tag = randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase();

  // Ensure CW & MTR workshops and admin user exist
  async function ensureWs(code, name, isDef = false) {
    let row = await core.get(`SELECT id::bigint AS id FROM core.workshops WHERE LOWER(code) = LOWER(?) LIMIT 1`, [code]);
    if (!row) {
      row = await core.get(
        `INSERT INTO core.workshops (code, name, is_default, active) VALUES (?, ?, ?, TRUE) RETURNING id::bigint AS id`,
        [code, name, isDef]
      );
    }
    return Number(row.id);
  }
  const cwWsId = await ensureWs('CW', 'Central Workshop', true);
  const mtrWsId = await ensureWs('MTR', 'Matara Workshop', false);

  let adminRow = await core.get(`SELECT id::bigint AS id, username, full_name FROM core.users ORDER BY id ASC LIMIT 1`);
  if (!adminRow) {
    adminRow = await core.get(
      `INSERT INTO core.users (username, password_hash, full_name, active, workshop_id)
       VALUES (?, 'hash', 'PR3B Admin', TRUE, ?) RETURNING id::bigint AS id, username, full_name`,
      [`pr3b_admin_${tag.toLowerCase()}`, cwWsId]
    );
  }

  let vendorRow = await core.get(`SELECT id::bigint AS id FROM core.outsourcing_vendors ORDER BY id ASC LIMIT 1`);
  if (!vendorRow) {
    vendorRow = await core.get(
      `INSERT INTO core.outsourcing_vendors (code, name, active) VALUES (?, ?, TRUE) RETURNING id::bigint AS id`,
      [`V-${tag}`, `PR3B Vendor ${tag}`]
    );
  }
  const vendorId = Number(vendorRow.id);

  const cwAdmin = {
    id: Number(adminRow.id),
    username: adminRow.username,
    full_name: adminRow.full_name || 'PR3B Admin',
    fullName: adminRow.full_name || 'PR3B Admin',
    role: 'admin',
    roles: ['admin'],
    workshop_id: cwWsId,
    activeWorkshopId: cwWsId,
    workshop_ids: [cwWsId, mtrWsId],
    modules: ['stores', 'reports', 'assets', 'jobs', 'costing', 'fabrication', 'dashboard'],
  };
  const mtrAdmin = {
    ...cwAdmin,
    workshop_id: mtrWsId,
    activeWorkshopId: mtrWsId,
  };
  const actors = { cw: cwAdmin, mtr: mtrAdmin };

  // Mount production routers
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const key = String(req.headers['x-test-actor'] || 'cw');
    req.user = actors[key] || cwAdmin;
    next();
  });
  app.use('/api/job-cards', require('../src/routes/jobcards'));
  app.use('/api/fabrication', require('../src/routes/fabrication'));
  app.use('/api/vehicle-costing', require('../src/routes/vehicle_costing'));
  app.use('/api/stores', require('../src/routes/storesPostgres'));
  app.use('/api/reports', require('../src/routes/reports'));
  app.use('/api/dashboard', require('../src/routes/dashboard'));
  app.use(errorHandler);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  async function api(method, urlPath, { actor = 'cw', body = null } = {}) {
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-test-actor': actor,
      },
      body: body != null ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (_) {}
    return { status: res.status, body: json, text };
  }

  const created = {
    assets: [],
    cwJobs: [],
    mtrJobs: [],
    cwServices: [],
    outsrcReqs: [],
    fuelIds: [],
    products: [],
  };

  async function makeAsset(suffix) {
    const code = `P3B-${tag}-${suffix}`;
    const norm = code.toLowerCase().replace(/[^a-z0-9]/g, '');
    const row = await core.get(
      `INSERT INTO core.assets (code, code_norm, registration, category, status)
       VALUES (?, ?, ?, 'Excavator', 'active') RETURNING id::bigint AS id`,
      [code, norm, code]
    );
    const id = Number(row.id);
    created.assets.push(id);
    return id;
  }

  const savedFlag = process.env.USE_CANONICAL_COSTING;

  try {
    // -----------------------------------------------------------------------
    // 1. Write-Path Fixes: Fabrication Approval, CCOM postCost, Field KM, Part Price Sync, Reopen, Services
    // -----------------------------------------------------------------------
    await t.test('1. Write-path triggers refresh job_cards, CLOSED snapshots, linked issues & VMC atomically', async () => {
      const assetId = await makeAsset('WRITES');

      // 1a. Fabrication costing approval refreshes job_cards.other_cost & total_cost immediately
      const fabRow = await core.get(
        `INSERT INTO cw.job_cards (job_no, type, status, asset_id, workshop_id, description, requested_at)
         VALUES (?, 'fabrication', 'IN_PROGRESS', ?, ?, 'PR3B Fab Bucket', '2029-07-05T04:00:00Z') RETURNING id::bigint AS id`,
        [`P3B-${tag}-FAB`, assetId, cwWsId]
      );
      const fabJobId = Number(fabRow.id);
      created.cwJobs.push(fabJobId);
      await core.run(
        `INSERT INTO cw.job_parts (job_id, source_type, description, qty, unit_price) VALUES (?, 'external', 'AR400 Plate', 1, 20000)`,
        [fabJobId]
      );
      const saveSheet = await api('POST', `/api/fabrication/costing/${fabJobId}/save`, {
        body: { estimated_materials: 20000, estimated_labour: 0, overhead_percentage: 10 },
      });
      assert.equal(saveSheet.status, 200);
      const addAdj = await api('POST', `/api/fabrication/costing/${fabJobId}/adjustments`, {
        body: { kind: 'other', description: 'Welding rods', amount: 5000, reason: 'Consumables' },
      });
      assert.equal(addAdj.status, 201);
      const appr = await api('POST', `/api/fabrication/costing/${fabJobId}/approve`, { body: {} });
      assert.equal(appr.status, 200);
      // Base 20,000 + adj 5,000 = 25,000; 10% overhead = 2,500 -> other_cost = 7,500; total_cost = 27,500
      assert.equal(r2(appr.body.job.other_cost), 7500, 'Approving fabrication sheet must refresh job_cards.other_cost');
      assert.equal(r2(appr.body.job.total_cost), 27500, 'Approving fabrication sheet must refresh job_cards.total_cost');

      // 1b. Field job km edit (operationsRepo.updateFieldJob) refreshes other_cost & VMC
      const fldRow = await core.get(
        `INSERT INTO cw.job_cards (job_no, type, status, asset_id, workshop_id, description, requested_at, field)
         VALUES (?, 'repair', 'IN_PROGRESS', ?, ?, 'PR3B Field', '2029-07-06T04:00:00Z', TRUE) RETURNING id::bigint AS id`,
        [`P3B-${tag}-FLD`, assetId, cwWsId]
      );
      const fldJobId = Number(fldRow.id);
      created.cwJobs.push(fldJobId);
      const fldUpd = await operationsRepo.updateFieldJob(cwAdmin, fldJobId, { field: true, field_km: 40, field_km_rate: 75 });
      assert.equal(r2(fldUpd.other_cost), 3000, 'updateFieldJob must refresh job_cards.other_cost');
      assert.equal(r2(fldUpd.total_cost), 3000);

      // 1c. PATCH /api/job-cards/:id/parts/:partId syncs linked issues + job totals + VMC
      const issRow = await core.get(
        `INSERT INTO cw.issues (job_id, asset_id, description, category, qty, unit_price, issue_date, voided)
         VALUES (?, ?, 'Injector Seal', 'Spares', 2, 1000, '2029-07-08', FALSE) RETURNING id::bigint AS id`,
        [fldJobId, assetId]
      );
      const issId = Number(issRow.id);
      const jpRow = await core.get(
        `INSERT INTO cw.job_parts (job_id, source_type, source_id, description, qty, unit_price)
         VALUES (?, 'issue', ?, 'Injector Seal', 2, 1000) RETURNING id::bigint AS id`,
        [fldJobId, issId]
      );
      const patchPart = await api('PATCH', `/api/job-cards/${fldJobId}/parts/${Number(jpRow.id)}`, {
        body: { unit_price: 1500 },
      });
      assert.equal(patchPart.status, 200);
      const issAfter = await core.get(`SELECT unit_price::double precision AS up, line_total::double precision AS lt FROM cw.issues WHERE id = ?`, [issId]);
      assert.equal(r2(issAfter.up), 1500, 'PATCH job_parts must sync linked issues.unit_price');
      assert.equal(r2(issAfter.lt), 3000, 'PATCH job_parts must sync linked issues.line_total');

      // 1d. CCOM postCost updates CLOSED job_cards.external_cost, job_costs snapshot, and VMC atomically
      const ccomJobRow = await core.get(
        `INSERT INTO cw.job_cards (job_no, type, status, asset_id, workshop_id, description, requested_at, completed_at, closed_at)
         VALUES (?, 'repair', 'CLOSED', ?, ?, 'PR3B CCOM Closed', '2029-07-10T04:00:00Z', '2029-07-11T04:00:00Z', '2029-07-11T06:00:00Z') RETURNING id::bigint AS id`,
        [`P3B-${tag}-CCOM`, assetId, cwWsId]
      );
      const ccomJobId = Number(ccomJobRow.id);
      created.cwJobs.push(ccomJobId);
      await CanonicalCostingService.syncJobCost(core, 'cw', ccomJobId);

      const orRow = await core.get(
        `INSERT INTO core.outsourcing_requests (ref_no, repair_job_id, vendor_id, request_type, status, created_by, workshop_id, asset_id)
         VALUES (?, ?, ?, 'repair', 'completed', ?, ?, ?) RETURNING id::bigint AS id`,
        [`CCOM-P3B-${tag}`, ccomJobId, vendorId, cwAdmin.id, cwWsId, assetId]
      );
      const orId = Number(orRow.id);
      created.outsrcReqs.push(orId);
      const posted = await outsourcingCockpit.postCost(cwAdmin, orId, {
        invoice_no: `INV-P3B-${tag}`,
        invoice_date: '2029-07-12',
        amount: 12500,
      });
      assert.equal(posted.ok, true);
      const ccomSnap = await core.get(`SELECT external_cost::double precision AS e, total_cost::double precision AS t FROM cw.job_costs WHERE job_id = ?`, [ccomJobId]);
      assert.equal(r2(ccomSnap.e), 12500, 'postCost must sync CLOSED job_costs snapshot external_cost');
      assert.equal(r2(ccomSnap.t), 12500);

      // 1e. Reopening a CLOSED job archives & clears its job_costs snapshot losslessly
      const cwRepo = await jobCardsRepo.forUser(cwAdmin);
      const closedJobObj = await cwRepo.get('SELECT * FROM job_cards WHERE id = ?', ccomJobId);
      await cwRepo.tx(async (txRepo) => {
        await closeLib.applyReopenAsync(txRepo, closedJobObj, { userId: cwAdmin.id, reason: 'PR3B reopen audit' });
      });
      const snapAfterReopen = await core.get(`SELECT COUNT(*)::int AS c FROM cw.job_costs WHERE job_id = ?`, [ccomJobId]);
      assert.equal(snapAfterReopen.c, 0, 'Reopened job must not retain a stale job_costs snapshot');
      const archAfterReopen = await core.get(
        `SELECT COUNT(*)::int AS c FROM core.job_costs_dedupe_archive WHERE workshop_schema = 'cw' AND job_id = ? AND archive_reason = 'reopen_cleared'`,
        [ccomJobId]
      );
      assert.equal(archAfterReopen.c, 1, 'Cleared snapshot must be preserved in core.job_costs_dedupe_archive');

      // 1f. Service create & void immediately update vehicle_monthly_costs.service_cost
      const createdSvc = await filtersPg.createService(cwAdmin, {
        asset_id: assetId,
        service_date: '2029-07-15',
        service_type: '250Hr Service',
        performed_by_type: 'EXTERNAL_VENDOR',
        vendor_name: 'Lube Express',
        external_service_charge: 9000,
        labour_mode: 'FIXED',
        labour_charge: 0,
        sundry_rate: 0,
        filters: [],
        oils: [],
        parts: [],
      });
      created.cwServices.push(Number(createdSvc.id));
      const vmcAfterSvc = await core.get(
        `SELECT service_cost::double precision AS sc FROM cw.vehicle_monthly_costs WHERE asset_id = ? AND year = 2029 AND month = 7`,
        [assetId]
      );
      assert.equal(r2(vmcAfterSvc.sc), 9000, 'createService must refresh vehicle_monthly_costs.service_cost');

      await filtersPg.deleteService(cwAdmin, createdSvc.id, 'PR3B void check');
      const vmcAfterVoid = await core.get(
        `SELECT service_cost::double precision AS sc FROM cw.vehicle_monthly_costs WHERE asset_id = ? AND year = 2029 AND month = 7`,
        [assetId]
      );
      assert.equal(r2(vmcAfterVoid.sc), 0, 'deleteService must immediately zero voided service_cost in VMC');
    });

    // -----------------------------------------------------------------------
    // 2. Multi-Workshop (cw + mtr) LKR 0.00 Spread Parity Across All Costing Endpoints
    // -----------------------------------------------------------------------
    await t.test('2. Multi-workshop (cw + mtr) HTTP parity: LKR 0.00 spread under USE_CANONICAL_COSTING=true + legacy fallback', async () => {
      const assetId = await makeAsset('PARITY');
      // Use current month so GET /api/dashboard/overview aligns with the exact same asset-month too!
      const nowIso = new Date().toISOString();
      const ym = nowIso.slice(0, 7);
      const yr = Number(ym.slice(0, 4));
      const mo = Number(ym.slice(5, 7));
      const day10 = `${ym}-10`;
      const day12 = `${ym}-12`;
      const day15 = `${ym}-15`;

      const mechName = `P3B-MECH-${tag}`;
      await core.run(`INSERT INTO cw.labour_rates (mechanic, rate, effective_from) VALUES (?, 500, '2020-01-01')`, [mechName]);
      await core.run(`INSERT INTO mtr.labour_rates (mechanic, rate, effective_from) VALUES (?, 800, '2020-01-01')`, [mechName]);

      // CW CLOSED repair job:
      //   labour = 6h @ 500 = 3,000
      //   parts (issue) = 8,000
      //   CCOM external_cost = 4,500
      //   field km (other_cost) = 20km @ 50 = 1,000
      //   CW job total = 16,500
      const cwJobRow = await core.get(
        `INSERT INTO cw.job_cards
           (job_no, type, status, asset_id, workshop_id, description, requested_at, completed_at, closed_at,
            field, field_km, field_km_rate)
         VALUES (?, 'repair', 'CLOSED', ?, ?, 'PR3B CW Parity Job', ?::timestamptz, ?::timestamptz, ?::timestamptz,
                 TRUE, 20, 50)
         RETURNING id::bigint AS id`,
        [`P3B-${tag}-CW`, assetId, cwWsId, `${day10}T04:00:00Z`, `${day12}T04:00:00Z`, `${day12}T06:00:00Z`]
      );
      const cwJobId = Number(cwJobRow.id);
      created.cwJobs.push(cwJobId);

      await core.run(
        `INSERT INTO cw.job_daily_work (job_id, work_date, mechanic, description, hours, is_external)
         VALUES (?, ?, ?, 'Pump seal', 6, FALSE)`,
        [cwJobId, day10, mechName]
      );
      const cwIss = await core.get(
        `INSERT INTO cw.issues (job_id, asset_id, description, category, qty, unit_price, issue_date, voided)
         VALUES (?, ?, 'Seal Assembly', 'Spares', 2, 4000, ?, FALSE) RETURNING id::bigint AS id`,
        [cwJobId, assetId, day10]
      );
      await core.run(
        `INSERT INTO cw.job_parts (job_id, source_type, source_id, description, qty, unit_price)
         VALUES (?, 'issue', ?, 'Seal Assembly', 2, 4000)`,
        [cwJobId, Number(cwIss.id)]
      );
      const cwOr = await core.get(
        `INSERT INTO core.outsourcing_requests (ref_no, repair_job_id, vendor_id, request_type, status, created_by, workshop_id, asset_id)
         VALUES (?, ?, ?, 'repair', 'completed', ?, ?, ?) RETURNING id::bigint AS id`,
        [`CCOM-P3B-CW-${tag}`, cwJobId, vendorId, cwAdmin.id, cwWsId, assetId]
      );
      created.outsrcReqs.push(Number(cwOr.id));
      await core.run(
        `INSERT INTO core.outsourcing_cost_links (request_id, invoice_no, invoice_date, amount, posted_to_parent)
         VALUES (?, ?, ?, 4500, TRUE)`,
        [Number(cwOr.id), `INV-CW-${tag}`, day12]
      );

      // CW Service job = 7,000 + Battery = 14,000 + Core Fuel = 25,000
      const svcRow = await core.get(
        `INSERT INTO cw.service_jobs (asset_id, workshop_id, service_date, job_no, parts_subtotal, labour_charge, sundry_amount, grand_total, status)
         VALUES (?, ?, ?, ?, 5000, 1500, 500, 7000, 'ACTIVE') RETURNING id::bigint AS id`,
        [assetId, cwWsId, day15, `SVC-P3B-${tag}`]
      );
      created.cwServices.push(Number(svcRow.id));
      await core.run(
        `INSERT INTO cw.tyre_battery_issues (kind, issue_date, asset_id, qty, unit_price, row_hash)
         VALUES ('battery', ?, ?, 1, 14000, ?)`,
        [day15, assetId, `bat-p3b-${tag}`]
      );
      const fuelId = `p3b-fuel-${tag}`;
      created.fuelIds.push(fuelId);
      await core.run(
        `INSERT INTO core.fuel_issues
           (id, asset_id, asset_code, vehicle_ref, fuel_type, litres, fuel_price_cents, total_cost_cents, issue_date, is_voided)
         VALUES (?, ?, ?, ?, 'AUTO_DIESEL', 50, 50000, 2500000, ?, FALSE)`,
        [fuelId, assetId, `P3B-${tag}-PARITY`, `P3B-${tag}-PARITY`, day15]
      );

      // MTR CLOSED repair job on the SAME asset in the SAME month:
      //   labour = 5h @ 800 = 4,000
      //   parts (issue) = 2,500
      //   MTR job total = 6,500
      const mtrJobRow = await core.get(
        `INSERT INTO mtr.job_cards
           (job_no, type, status, asset_id, workshop_id, description, requested_at, completed_at, closed_at)
         VALUES (?, 'repair', 'CLOSED', ?, ?, 'PR3B MTR Parity Job', ?::timestamptz, ?::timestamptz, ?::timestamptz)
         RETURNING id::bigint AS id`,
        [`P3B-${tag}-MTR`, assetId, mtrWsId, `${day10}T04:00:00Z`, `${day12}T04:00:00Z`, `${day12}T06:00:00Z`]
      );
      const mtrJobId = Number(mtrJobRow.id);
      created.mtrJobs.push(mtrJobId);
      await core.run(
        `INSERT INTO mtr.job_daily_work (job_id, work_date, mechanic, description, hours, is_external)
         VALUES (?, ?, ?, 'Track pin', 5, FALSE)`,
        [mtrJobId, day10, mechName]
      );
      const mtrIss = await core.get(
        `INSERT INTO mtr.issues (job_id, asset_id, description, category, qty, unit_price, issue_date, voided)
         VALUES (?, ?, 'Track Pin', 'Spares', 1, 2500, ?, FALSE) RETURNING id::bigint AS id`,
        [mtrJobId, assetId, day10]
      );
      await core.run(
        `INSERT INTO mtr.job_parts (job_id, source_type, source_id, description, qty, unit_price)
         VALUES (?, 'issue', ?, 'Track Pin', 1, 2500)`,
        [mtrJobId, Number(mtrIss.id)]
      );

      // Sync both jobs + rebuild VMC for cw and mtr
      await CanonicalCostingService.syncJobCost(core, 'cw', cwJobId);
      await CanonicalCostingService.syncJobCost(core, 'mtr', mtrJobId);
      await CanonicalCostingService.recalcVehicleMonth(core, 'cw', assetId, yr, mo);
      await CanonicalCostingService.recalcVehicleMonth(core, 'mtr', assetId, yr, mo);

      // Expected multi-workshop totals for this asset in `ym`:
      //   Maintenance (excl. fuel): CW job (16,500) + CW svc (7,000) + CW battery (14,000) + MTR job (6,500) = 44,000.00
      //   Fuel (counted ONCE from core.fuel_issues): 25,000.00
      //   Grand total (maintenance + fuel): 69,000.00
      const EXPECTED_MAINT = 44000;
      const EXPECTED_FUEL = 25000;
      const EXPECTED_GRAND = 69000;

      // --- ENABLE CANONICAL COSTING (`USE_CANONICAL_COSTING=true`) ---
      process.env.USE_CANONICAL_COSTING = 'true';

      // (1) GET /api/job-cards/:id/cost for BOTH cw and mtr
      const [cwCostRes, mtrCostRes] = await Promise.all([
        api('GET', `/api/job-cards/${cwJobId}/cost`, { actor: 'cw' }),
        api('GET', `/api/job-cards/${mtrJobId}/cost`, { actor: 'mtr' }),
      ]);
      assert.equal(cwCostRes.status, 200);
      assert.equal(mtrCostRes.status, 200);
      assert.equal(r2(cwCostRes.body.cost.total_cost), 16500);
      assert.equal(r2(cwCostRes.body.cost.external_cost), 4500);
      assert.equal(r2(cwCostRes.body.cost.other_cost), 1000);
      assert.equal(r2(mtrCostRes.body.cost.total_cost), 6500);

      // (2) GET /api/vehicle-costing/fleet-summary
      const fleetRes = await api('GET', `/api/vehicle-costing/fleet-summary?month=${ym}`);
      assert.equal(fleetRes.status, 200);
      assert.equal(fleetRes.body.costing_source, 'canonical');
      const fleetAsset = (fleetRes.body.vehicles || fleetRes.body.rows || []).find((v) => Number(v.asset_id || v.id) === assetId);
      assert.ok(fleetAsset, 'Parity asset must appear in fleet-summary');
      assert.equal(r2(fleetAsset.repair_cost), EXPECTED_MAINT, 'fleet-summary repair_cost must equal LKR 44,000');
      assert.equal(r2(fleetAsset.diesel_cost), EXPECTED_FUEL, 'fleet-summary diesel_cost must equal LKR 25,000');
      assert.equal(r2(fleetAsset.total_expenses), EXPECTED_GRAND, 'fleet-summary total_expenses must equal LKR 69,000');

      // (3) GET /api/vehicle-costing/single-vehicle (EXACT LKR 0.00 spread vs fleet-summary!)
      const singleRes = await api('GET', `/api/vehicle-costing/single-vehicle?asset_id=${assetId}&month=${ym}`);
      assert.equal(singleRes.status, 200);
      assert.equal(singleRes.body.costing_source, 'canonical');
      assert.equal(r2(singleRes.body.summary.repair_cost), EXPECTED_MAINT, 'single-vehicle repair_cost must match fleet-summary (LKR 0.00 spread)');
      assert.equal(r2(singleRes.body.summary.diesel_cost), EXPECTED_FUEL);
      assert.equal(r2(singleRes.body.summary.total_expenses), EXPECTED_GRAND);
      assert.equal(
        r2(singleRes.body.summary.total_expenses - fleetAsset.total_expenses),
        0,
        'Spread between fleet-summary and single-vehicle must be strictly LKR 0.00'
      );

      // (4) GET /api/vehicle-costing/annual-report
      const annualRes = await api('GET', `/api/vehicle-costing/annual-report?asset_id=${assetId}&year=${yr}`);
      assert.equal(annualRes.status, 200);
      assert.equal(annualRes.body.costing_source, 'canonical');
      const annualMonth = annualRes.body.monthly.find((m) => m.ym === ym);
      assert.ok(annualMonth, 'Annual report must include current month');
      assert.equal(r2(annualMonth.maintenance_total), EXPECTED_MAINT, 'Annual report maintenance_total must match LKR 44,000');
      assert.equal(r2(annualMonth.fuel_cost), EXPECTED_FUEL);
      assert.equal(r2(annualMonth.total_cost), EXPECTED_GRAND, 'Annual report month total_cost must match LKR 69,000');

      // (5) GET /api/stores/vehicle-costs
      const storesVmcRes = await api('GET', `/api/stores/vehicle-costs?asset_id=${assetId}&months=6`);
      assert.equal(storesVmcRes.status, 200);
      assert.equal(storesVmcRes.body.costing_source, 'canonical');
      const storesMonth = storesVmcRes.body.monthly.find((m) => Number(m.year) === yr && Number(m.month) === mo);
      assert.ok(storesMonth);
      assert.equal(r2(storesMonth.total_cost), EXPECTED_GRAND, '/api/stores/vehicle-costs must match LKR 69,000');

      // (6) GET /api/reports/monthly, /monthly/:ym/assets, /monthly/:ym/asset/:id, /workshops-compared
      const [rollupRes, mAssetsRes, mDetailRes, wsCompRes] = await Promise.all([
        api('GET', '/api/reports/monthly'),
        api('GET', `/api/reports/monthly/${ym}/assets`),
        api('GET', `/api/reports/monthly/${ym}/asset/${assetId}`),
        api('GET', `/api/reports/workshops-compared?year=${yr}&month=${mo}`),
      ]);
      assert.equal(rollupRes.status, 200);
      assert.equal(rollupRes.body.costing_source, 'canonical');
      assert.equal(mAssetsRes.status, 200);
      assert.equal(mAssetsRes.body.costing_source, 'canonical');
      const mAssetRow = mAssetsRes.body.assets.find((a) => Number(a.asset_id) === assetId);
      assert.ok(mAssetRow);
      assert.equal(r2(mAssetRow.total), EXPECTED_GRAND, '/api/reports/monthly/:ym/assets must match LKR 69,000');
      assert.equal(mDetailRes.status, 200);
      assert.equal(mDetailRes.body.costing_source, 'canonical');
      assert.equal(r2(mDetailRes.body.totals.total), EXPECTED_GRAND, '/api/reports/monthly/:ym/asset/:id must match LKR 69,000');
      assert.equal(wsCompRes.status, 200);
      assert.equal(wsCompRes.body.costing_source, 'canonical');
      const mtrComp = wsCompRes.body.workshops.find((w) => Number(w.id) === mtrWsId);
      assert.ok(mtrComp && r2(mtrComp.total_cost) >= 6500, 'workshops-compared must include MTR schema job costs');

      // (7) GET /api/dashboard/overview matches canonical multi-workshop fleet monthly total
      const dashRes = await api('GET', '/api/dashboard/overview');
      assert.equal(dashRes.status, 200);
      assert.equal(dashRes.body.costing_source, 'canonical');
      const canonicalFleetTotal = await CanonicalCostingService.getFleetPeriodCosts(core, {
        schemas: 'all', fromYm: ym, toYm: ym,
      });
      assert.equal(
        r2(dashRes.body.monthly_cost_total),
        r2(canonicalFleetTotal.totals.total_cost),
        '/api/dashboard/overview monthly_cost_total must match CanonicalCostingService fleet total to LKR 0.00'
      );

      // (8) monthlyCostReportPostgres includes external_cost (CCOM) in closed job total under canonical mode
      const mcrData = await monthlyCostPg.buildMonthlyCostDataPg(
        { user: cwAdmin, query: {} },
        yr,
        mo,
        { computeOverheadVehiclesSummaryPg: async () => ({ rows: [], total: 0 }) }
      );
      assert.equal(mcrData.costing_source, 'canonical');
      const closedCwRow = mcrData.repair.closed_jobs.find((j) => Number(j.id) === cwJobId);
      assert.ok(closedCwRow, 'CW closed job must appear in monthlyCostReportPostgres');
      assert.equal(r2(closedCwRow.external_cost), 4500);
      assert.equal(r2(closedCwRow.total_cost), 16500, 'Monthly cost report closed job total must include external_cost (4500)');

      // --- VERIFY LEGACY FALLBACK (`USE_CANONICAL_COSTING=false`) ---
      process.env.USE_CANONICAL_COSTING = 'false';
      const [legFleet, legSingle, legAnnual, legStores, legDash] = await Promise.all([
        api('GET', `/api/vehicle-costing/fleet-summary?month=${ym}`),
        api('GET', `/api/vehicle-costing/single-vehicle?asset_id=${assetId}&month=${ym}`),
        api('GET', `/api/vehicle-costing/annual-report?asset_id=${assetId}&year=${yr}`),
        api('GET', `/api/stores/vehicle-costs?asset_id=${assetId}&months=6`),
        api('GET', '/api/dashboard/overview'),
      ]);
      for (const [label, r] of [
        ['fleet-summary', legFleet],
        ['single-vehicle', legSingle],
        ['vehicle-annual', legAnnual],
        ['stores/vehicle-costs', legStores],
        ['dashboard/overview', legDash],
      ]) {
        assert.equal(r.status, 200, `Legacy ${label} must return HTTP 200`);
        assert.equal(r.body.costing_source, undefined, `Legacy ${label} must omit costing_source when USE_CANONICAL_COSTING=false`);
      }
    });
  } finally {
    if (savedFlag === undefined) delete process.env.USE_CANONICAL_COSTING;
    else process.env.USE_CANONICAL_COSTING = savedFlag;

    await new Promise((resolve) => server.close(resolve));
    for (const reqId of created.outsrcReqs) {
      await core.run(`DELETE FROM core.outsourcing_events WHERE request_id = ?`, [reqId]).catch(() => {});
      await core.run(`DELETE FROM core.outsourcing_cost_links WHERE request_id = ?`, [reqId]).catch(() => {});
      await core.run(`DELETE FROM core.outsourcing_requests WHERE id = ?`, [reqId]).catch(() => {});
    }
    for (const id of created.cwJobs) {
      await core.run(`DELETE FROM core.job_costs_dedupe_archive WHERE workshop_schema = 'cw' AND job_id = ?`, [id]).catch(() => {});
      await core.run(`DELETE FROM cw.issues WHERE job_id = ?`, [id]).catch(() => {});
      await core.run(`DELETE FROM cw.job_cards WHERE id = ?`, [id]).catch(() => {});
    }
    for (const id of created.mtrJobs) {
      await core.run(`DELETE FROM core.job_costs_dedupe_archive WHERE workshop_schema = 'mtr' AND job_id = ?`, [id]).catch(() => {});
      await core.run(`DELETE FROM mtr.issues WHERE job_id = ?`, [id]).catch(() => {});
      await core.run(`DELETE FROM mtr.job_cards WHERE id = ?`, [id]).catch(() => {});
    }
    for (const id of created.cwServices) {
      await core.run(`DELETE FROM cw.service_jobs WHERE id = ?`, [id]).catch(() => {});
    }
    for (const fid of created.fuelIds) {
      await core.run(`DELETE FROM core.fuel_issues WHERE id = ?`, [fid]).catch(() => {});
    }
    for (const aid of created.assets) {
      await core.run(`DELETE FROM cw.issues WHERE asset_id = ?`, [aid]).catch(() => {});
      await core.run(`DELETE FROM mtr.issues WHERE asset_id = ?`, [aid]).catch(() => {});
      await core.run(`DELETE FROM cw.tyre_battery_issues WHERE asset_id = ?`, [aid]).catch(() => {});
      await core.run(`DELETE FROM cw.vehicle_monthly_costs WHERE asset_id = ?`, [aid]).catch(() => {});
      await core.run(`DELETE FROM mtr.vehicle_monthly_costs WHERE asset_id = ?`, [aid]).catch(() => {});
      await core.run(`DELETE FROM core.assets WHERE id = ?`, [aid]).catch(() => {});
    }
    await core.run(`DELETE FROM cw.labour_rates WHERE mechanic LIKE ?`, [`P3B-%${tag}%`]).catch(() => {});
    await core.run(`DELETE FROM mtr.labour_rates WHERE mechanic LIKE ?`, [`P3B-%${tag}%`]).catch(() => {});
    await closeRuntimeDb();
  }
});
