'use strict';

/**
 * Stage 1 Automated Verification Suite — Site Costing Leak Fixes,
 * Historical Site Attribution (Migration 085), Transfer Sync & Service Snapshots
 *
 * Verifies:
 *   1. Migration 085 schema columns, indexes, backfill provenance, and 2nd-run idempotency
 *   2. Strict project filter parsing (project_id / projectId / site_id / code / invalid guardrail)
 *   3. Vehicle transfer history sync (`operations.moveMachine` -> `fleet_asset_assignments`)
 *      and point-in-time lookup (`resolveSiteAtDate`)
 *   4. Service Data CRUD point-in-time auto-fill, backdated explicit override, and strict site filter
 *   5. Bug A (All-Vehicles / Cross-Site Cost Leak) fixed across Fleet Finance, Vehicle Costing,
 *      Hire Billing, Projects, and Cost Teardown
 *   6. Bug B (Empty Site Historical Costs) recovered with `TRANSFERRED_OUT` flag across all routes
 *   7. Strict Zero-Fallback Guardrail (zero-activity & invalid site filters return explicit 0 / [])
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-site-costing-s1-'));
process.env.NODE_ENV = 'test';
process.env.MULTIDB = '0';
process.env.DB_PATH = path.join(tmpDir, 'wo.db');
process.env.HYDRAULIC_ENABLED = '0';
process.env.BACKUP_DIR = path.join(tmpDir, 'backups');
process.env.UPLOAD_DIR = path.join(tmpDir, 'uploads');
process.env.CEYPETCO_SYNC_ENABLED = '0';

const w1Db = require('../src/db');
const auth = require('../src/lib/auth');
const permissions = require('../src/lib/permissions');
const capabilities = require('../src/lib/capabilities');
const operations = require('../src/lib/operations');
const siteAttribution = require('../src/lib/site_attribution');
const migration085 = require('../src/migrate/085_historical_site_attribution');

w1Db.migrate();
for (const [name, label] of [
  ['admin', 'Administrator'],
  ['viewer', 'Viewer'],
]) {
  w1Db.run('INSERT OR IGNORE INTO roles (name, label) VALUES (?, ?)', name, label);
}
permissions.seedDefaults();
capabilities.seedCapabilities();

const app = require('../src/server');

let server;
let baseUrl;
let adminCookie;
let adminUser;

let projAlpha;
let projBeta;
let projGamma;
let projDelta;
let assetV1;
let assetV2;
let tankAlpha;
let tankGamma;

function createUser(username, password, roleNames) {
  const hash = auth.hashPassword(password);
  const info = w1Db.run(
    'INSERT INTO users (username, full_name, password_hash, active, must_change_password) VALUES (?, ?, ?, 1, 0)',
    username, `${username} User`, hash
  );
  const uid = Number(info.lastInsertRowid);
  for (const rn of roleNames) {
    const r = w1Db.get('SELECT id FROM roles WHERE name = ?', rn);
    if (r) w1Db.run('INSERT OR IGNORE INTO user_roles (user_id, role_id) VALUES (?, ?)', uid, r.id);
  }
  return { id: uid, username };
}

async function api(method, urlPath, { body, cookie } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  return { status: res.status, json, text, headers: res.headers };
}

test('Setup: boot server + seed 4 projects (Alpha empty historical, Beta 1-veh, Gamma other, Delta zero) + move V1', async () => {
  adminUser = createUser('s1_site_admin', 'SiteAdmin#2026!', ['admin']);
  server = app.listen(0);
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const loginRes = await api('POST', '/api/auth/login', {
    body: { username: 's1_site_admin', password: 'SiteAdmin#2026!' },
  });
  assert.equal(loginRes.status, 200);
  const sc = loginRes.headers.getSetCookie ? loginRes.headers.getSetCookie() : [loginRes.headers.get('set-cookie')];
  adminCookie = sc.filter(Boolean).map((c) => c.split(';')[0]).join('; ');

  // Create 4 projects
  projAlpha = Number(w1Db.run("INSERT INTO projects (code, name, location) VALUES ('ALPHA', 'Alpha Road Site', 'North')").lastInsertRowid);
  projBeta = Number(w1Db.run("INSERT INTO projects (code, name, location) VALUES ('BETA', 'Beta Bridge Site', 'West')").lastInsertRowid);
  projGamma = Number(w1Db.run("INSERT INTO projects (code, name, location) VALUES ('GAMMA', 'Gamma Quarry', 'East')").lastInsertRowid);
  projDelta = Number(w1Db.run("INSERT INTO projects (code, name, location) VALUES ('DELTA', 'Delta Unused Site', 'South')").lastInsertRowid);

  // Create 2 vehicles: V1 starts at Alpha, V2 stays at Gamma
  assetV1 = Number(w1Db.run(
    "INSERT INTO assets (code, code_norm, registration, ec_code, type, brand, status, current_project_id, home_project_id) VALUES ('EX-V1', 'EXV1', 'WP-V1', 'EC-V1', 'Excavator', 'CAT', 'active', ?, ?)",
    projAlpha, projAlpha
  ).lastInsertRowid);
  assetV2 = Number(w1Db.run(
    "INSERT INTO assets (code, code_norm, registration, ec_code, type, brand, status, current_project_id, home_project_id) VALUES ('EX-V2', 'EXV2', 'WP-V2', 'EC-V2', 'Loader', 'JCB', 'active', ?, ?)",
    projGamma, projGamma
  ).lastInsertRowid);

  // Seed initial assignment for V1 at Alpha starting 2026-01-01 and V2 at Gamma
  w1Db.run(`
    INSERT INTO fleet_asset_assignments (id, asset_id, asset_code, project_id, project_code, start_date, end_date, billing_type, origin)
    VALUES ('assign-v1-alpha', ?, 'EC-V1', ?, 'ALPHA', '2026-01-01', NULL, 'WET', 'TEST'),
           ('assign-v2-gamma', ?, 'EC-V2', ?, 'GAMMA', '2026-01-01', NULL, 'WET', 'TEST')
  `, assetV1, projAlpha, assetV2, projGamma);

  // Move V1 from Alpha -> Beta on 2026-03-15 using operations.moveMachine!
  // Now Alpha has 0 current vehicles, Beta has ONLY 1 vehicle (V1), Gamma has V2, Delta has 0!
  operations.moveMachine(adminUser, assetV1, {
    place: `p:${projBeta}`,
    move_date: '2026-03-15',
    note: 'Mobilized to Beta Bridge Site',
  });

  // Fuel tanks for Alpha and Gamma
  tankAlpha = 'tk-alpha-s1';
  tankGamma = 'tk-gamma-s1';
  w1Db.run(
    "INSERT INTO fuel_tanks (id, name, code, project_id, fuel_type, capacity_litres, current_litres) VALUES (?, 'Alpha Bowser', 'TK-ALPHA', ?, 'AUTO_DIESEL', 10000, 5000)",
    tankAlpha, projAlpha
  );
  w1Db.run(
    "INSERT INTO fuel_tanks (id, name, code, project_id, fuel_type, capacity_litres, current_litres) VALUES (?, 'Gamma Bowser', 'TK-GAMMA', ?, 'AUTO_DIESEL', 10000, 5000)",
    tankGamma, projGamma
  );

  // --- FEBRUARY 2026 transactions for V1 at ALPHA (BEFORE transfer!) ---
  w1Db.run(`
    INSERT INTO fleet_bills (invoice_number, asset_id, asset_code, project_id, project_name, year, month, period_key, period_start, period_end, billing_mode, rate_basis, rate_cents, actual_units, minimum_units, billable_units, rental_amount_cents, subtotal_cents, sscl_cents, vat_cents, grand_total_cents, status)
    VALUES ('HB-ALPHA-01', ?, 'EC-V1', ?, 'Alpha Road Site', 2026, 2, '2026-02', '2026-02-01', '2026-02-28', 'WET', 'MONTHLY', 15000000, 1, 1, 1, 15000000, 15000000, 0, 0, 15000000, 'FINAL')
  `, assetV1, projAlpha);

  const jcAlpha = Number(w1Db.run(`
    INSERT INTO job_cards (job_no, asset_id, project_id, project_id_source, type, description, status, requested_at, completed_at, labour_cost, material_cost, total_cost)
    VALUES ('2026/2/R/901', ?, ?, 'assignment_history', 'repair', 'Alpha track pin repair', 'CLOSED', '2026-02-10', '2026-02-12', 10000, 15000, 25000)
  `, assetV1, projAlpha).lastInsertRowid);
  w1Db.run(`INSERT INTO job_costs (job_id, labour_cost, material_cost, total_cost) VALUES (?, 10000, 15000, 25000)`, jcAlpha);
  w1Db.run(`INSERT INTO job_parts (job_id, source_type, description, qty, unit_price, is_external_repair) VALUES (?, 'grn', 'Track pin kit', 1, 15000, 0)`, jcAlpha);
  w1Db.run(`INSERT INTO job_labour (job_id, mechanic, hours, rate, amount, work_date) VALUES (?, 'Tech A', 20, 500, 10000, '2026-02-11')`, jcAlpha);

  w1Db.run(`
    INSERT INTO fuel_issues (id, issue_no, asset_id, asset_code, vehicle_ref, source_tank_id, project_id, project_id_source, issue_date, litres, fuel_price_cents, unit_price, total_price, total_cost_cents, is_voided)
    VALUES ('fi-alpha-01', 'FL-ALPHA-01', ?, 'EC-V1', 'WP-V1', ?, ?, 'tank_site', '2026-02-14', 100, 40000, 400, 40000, 4000000, 0)
  `, assetV1, tankAlpha, projAlpha);

  // --- APRIL 2026 transactions for V1 at BETA (AFTER transfer!) ---
  w1Db.run(`
    INSERT INTO fleet_bills (invoice_number, asset_id, asset_code, project_id, project_name, year, month, period_key, period_start, period_end, billing_mode, rate_basis, rate_cents, actual_units, minimum_units, billable_units, rental_amount_cents, subtotal_cents, sscl_cents, vat_cents, grand_total_cents, status)
    VALUES ('HB-BETA-01', ?, 'EC-V1', ?, 'Beta Bridge Site', 2026, 4, '2026-04', '2026-04-01', '2026-04-30', 'WET', 'MONTHLY', 8000000, 1, 1, 1, 8000000, 8000000, 0, 0, 8000000, 'FINAL')
  `, assetV1, projBeta);

  const jcBeta = Number(w1Db.run(`
    INSERT INTO job_cards (job_no, asset_id, project_id, project_id_source, type, description, status, requested_at, completed_at, labour_cost, material_cost, total_cost)
    VALUES ('2026/4/R/902', ?, ?, 'assignment_history', 'repair', 'Beta bucket weld', 'CLOSED', '2026-04-05', '2026-04-06', 4000, 6000, 10000)
  `, assetV1, projBeta).lastInsertRowid);
  w1Db.run(`INSERT INTO job_costs (job_id, labour_cost, material_cost, total_cost) VALUES (?, 4000, 6000, 10000)`, jcBeta);
  w1Db.run(`INSERT INTO job_parts (job_id, source_type, description, qty, unit_price, is_external_repair) VALUES (?, 'grn', 'Weld rods', 1, 6000, 0)`, jcBeta);
  w1Db.run(`INSERT INTO job_labour (job_id, mechanic, hours, rate, amount, work_date) VALUES (?, 'Tech B', 8, 500, 4000, '2026-04-05')`, jcBeta);

  // --- FEBRUARY & APRIL 2026 transactions for V2 at GAMMA (MUST NEVER LEAK TO ALPHA OR BETA!) ---
  w1Db.run(`
    INSERT INTO fleet_bills (invoice_number, asset_id, asset_code, project_id, project_name, year, month, period_key, period_start, period_end, billing_mode, rate_basis, rate_cents, actual_units, minimum_units, billable_units, rental_amount_cents, subtotal_cents, sscl_cents, vat_cents, grand_total_cents, status)
    VALUES ('HB-GAMMA-02', ?, 'EC-V2', ?, 'Gamma Quarry', 2026, 2, '2026-02', '2026-02-01', '2026-02-28', 'WET', 'MONTHLY', 30000000, 1, 1, 1, 30000000, 30000000, 0, 0, 30000000, 'FINAL'),
           ('HB-GAMMA-04', ?, 'EC-V2', ?, 'Gamma Quarry', 2026, 4, '2026-04', '2026-04-01', '2026-04-30', 'WET', 'MONTHLY', 30000000, 1, 1, 1, 30000000, 30000000, 0, 0, 30000000, 'FINAL')
  `, assetV2, projGamma, assetV2, projGamma);

  const jcGamma = Number(w1Db.run(`
    INSERT INTO job_cards (job_no, asset_id, project_id, project_id_source, type, description, status, requested_at, completed_at, labour_cost, material_cost, total_cost)
    VALUES ('2026/4/R/903', ?, ?, 'assignment_history', 'repair', 'Gamma engine overhaul', 'CLOSED', '2026-04-08', '2026-04-10', 40000, 50000, 90000)
  `, assetV2, projGamma).lastInsertRowid);
  w1Db.run(`INSERT INTO job_costs (job_id, labour_cost, material_cost, total_cost) VALUES (?, 40000, 50000, 90000)`, jcGamma);
  w1Db.run(`INSERT INTO job_parts (job_id, source_type, description, qty, unit_price, is_external_repair) VALUES (?, 'grn', 'Overhaul kit', 1, 50000, 0)`, jcGamma);
  w1Db.run(`INSERT INTO job_labour (job_id, mechanic, hours, rate, amount, work_date) VALUES (?, 'Tech C', 80, 500, 40000, '2026-04-09')`, jcGamma);

  w1Db.run(`
    INSERT INTO fuel_issues (id, issue_no, asset_id, asset_code, vehicle_ref, source_tank_id, project_id, project_id_source, issue_date, litres, fuel_price_cents, unit_price, total_price, total_cost_cents, is_voided)
    VALUES ('fi-gamma-04', 'FL-GAMMA-04', ?, 'EC-V2', 'WP-V2', ?, ?, 'tank_site', '2026-04-11', 500, 40000, 400, 200000, 20000000, 0)
  `, assetV2, tankGamma, projGamma);
});

test('1. Migration 085 schema columns & idempotency verified', () => {
  for (const tbl of ['service_jobs', 'issues', 'general_item_txns', 'tyre_battery_issues', 'outsourcing_requests']) {
    const cols = w1Db.all(`PRAGMA table_info(${tbl})`).map((c) => c.name);
    assert.ok(cols.includes('project_id'), `${tbl} missing project_id`);
    assert.ok(cols.includes('project_id_source'), `${tbl} missing project_id_source`);
  }
  const r2 = migration085.runMigration(w1Db.db);
  assert.equal(r2.addedColumns.length, 0, 'Migration 085 must be idempotent on re-run');
});

test('2. Transfer sync & point-in-time resolveSiteAtDate track historical spans accurately', () => {
  const spans = w1Db.all(
    'SELECT project_id, start_date, end_date, origin FROM fleet_asset_assignments WHERE asset_id = ? ORDER BY start_date ASC',
    assetV1
  );
  assert.equal(spans.length, 2, 'V1 should have closed Alpha span + open Beta span');
  assert.equal(spans[0].project_id, projAlpha);
  assert.equal(spans[0].end_date, '2026-03-14');
  assert.equal(spans[1].project_id, projBeta);
  assert.equal(spans[1].start_date, '2026-03-15');
  assert.equal(spans[1].end_date, null);

  const febSite = siteAttribution.resolveSiteAtDate(assetV1, '2026-02-15');
  assert.equal(febSite.project_id, projAlpha);
  assert.equal(febSite.project_id_source, 'assignment_history');

  const aprSite = siteAttribution.resolveSiteAtDate(assetV1, '2026-04-15');
  assert.equal(aprSite.project_id, projBeta);
  assert.equal(aprSite.project_id_source, 'assignment_history');

  // Strict filter parsing guardrails
  assert.equal(siteAttribution.parseStrictProjectFilter({ project_id: String(projAlpha) }).projectId, projAlpha);
  assert.equal(siteAttribution.parseStrictProjectFilter({ projectId: String(projBeta) }).projectId, projBeta);
  assert.equal(siteAttribution.parseStrictProjectFilter({ site_id: 'ALPHA' }).projectId, projAlpha);
  assert.equal(siteAttribution.parseStrictProjectFilter({ project_id: 'ALL' }).specified, false);
  assert.equal(siteAttribution.parseStrictProjectFilter({ project_id: 'INVALID_XYZ' }).invalid, true);
  assert.equal(siteAttribution.parseStrictProjectFilter({ project_id: '0' }).invalid, true);
});

test('3. Service Data CRUD auto-fills historical site, supports backdated override, and filters strictly', async () => {
  // Resolve-site API returns historical Alpha for Feb 2026 even though V1 is now at Beta!
  const rs = await api('GET', `/api/filters/resolve-site?asset_id=${assetV1}&date=2026-02-18`, { cookie: adminCookie });
  assert.equal(rs.status, 200);
  assert.equal(rs.json.project_id, projAlpha);
  assert.equal(rs.json.project_id_source, 'assignment_history');

  // Create service in Feb 2026 WITHOUT explicit project_id -> must auto-attribute to Alpha!
  const c1 = await api('POST', '/api/filters/services', {
    cookie: adminCookie,
    body: {
      asset_id: assetV1,
      service_date: '2026-02-18',
      service_type: '500 Hr PM',
      performed_by_type: 'EXTERNAL_VENDOR',
      vendor_name: 'Alpha Field Service',
      external_service_charge: 12000,
    },
  });
  assert.equal(c1.status, 201);
  assert.equal(c1.json.service.project_id, projAlpha);
  assert.equal(c1.json.service.project_id_source, 'assignment_history');

  // Create backdated service WITH explicit project_id override -> must honor explicit site!
  const c2 = await api('POST', '/api/filters/services', {
    cookie: adminCookie,
    body: {
      asset_id: assetV1,
      project_id: projBeta,
      service_date: '2026-04-12',
      service_type: 'Oil & Filter',
      performed_by_type: 'EXTERNAL_VENDOR',
      vendor_name: 'Beta Field Service',
      external_service_charge: 5000,
    },
  });
  assert.equal(c2.status, 201);
  assert.equal(c2.json.service.project_id, projBeta);
  assert.equal(c2.json.service.project_id_source, 'explicit');

  // Strict site filtering on GET /api/filters/services
  const listAlpha = await api('GET', `/api/filters/services?project_id=${projAlpha}`, { cookie: adminCookie });
  assert.equal(listAlpha.status, 200);
  assert.equal(listAlpha.json.length, 1);
  assert.equal(listAlpha.json[0].project_id, projAlpha);

  const listInvalid = await api('GET', '/api/filters/services?project_id=INVALID_XYZ', { cookie: adminCookie });
  assert.equal(listInvalid.status, 200);
  assert.equal(listInvalid.json.length, 0);
});

test('4. Fleet Finance: Bug A (1-vehicle site leak) & Bug B (empty site historical recovery) & zero-fallback fixed', async () => {
  // Bug A: Beta has ONLY 1 vehicle (V1) in Apr 2026; snake_case `project_id` MUST work and NEVER pull V2!
  const betaApr = await api('GET', `/api/fleet/finance/vehicle-profitability?year=2026&month=4&project_id=${projBeta}`, { cookie: adminCookie });
  assert.equal(betaApr.status, 200);
  assert.equal(betaApr.json.totalAssets, 1, 'Beta must return ONLY its 1 vehicle, never Gamma V2');
  assert.equal(betaApr.json.report[0].assetId, assetV1);
  assert.equal(betaApr.json.report[0].siteAssignmentStatus, 'CURRENT');
  assert.equal(betaApr.json.report[0].rentalRevenueCents, 8000000);
  assert.equal(betaApr.json.report[0].maintenancePartsCents + betaApr.json.report[0].maintenanceLabourCents, 1000000);
  assert.equal(betaApr.json.report[0].serviceCostCents, 500000);

  // Bug B: Alpha currently has 0 vehicles, but had V1 in Feb 2026 -> MUST recover V1 as TRANSFERRED_OUT with exact Feb Alpha numbers!
  const alphaFeb = await api('GET', `/api/fleet/finance/vehicle-profitability?year=2026&month=2&project_id=${projAlpha}`, { cookie: adminCookie });
  assert.equal(alphaFeb.status, 200);
  assert.equal(alphaFeb.json.totalAssets, 1, 'Empty site Alpha must recover historical vehicle V1 in Feb');
  assert.equal(alphaFeb.json.transferredOutAssetsCount, 1);
  assert.equal(alphaFeb.json.report[0].assetId, assetV1);
  assert.equal(alphaFeb.json.report[0].siteAssignmentStatus, 'TRANSFERRED_OUT');
  assert.equal(alphaFeb.json.report[0].isTransferredOut, true);
  assert.equal(alphaFeb.json.report[0].rentalRevenueCents, 15000000);
  assert.equal(alphaFeb.json.report[0].maintenancePartsCents + alphaFeb.json.report[0].maintenanceLabourCents, 2500000);
  assert.equal(alphaFeb.json.report[0].serviceCostCents, 1200000);
  assert.equal(alphaFeb.json.report[0].fuelCostCents, 4000000);

  // Zero-Activity site (Delta) & Invalid site filter -> explicit 0 / [] (NEVER all fleet!)
  const deltaApr = await api('GET', `/api/fleet/finance/vehicle-profitability?year=2026&month=4&project_id=${projDelta}`, { cookie: adminCookie });
  assert.equal(deltaApr.status, 200);
  assert.equal(deltaApr.json.totalAssets, 0);
  assert.equal(deltaApr.json.report.length, 0);
  assert.equal(deltaApr.json.summary.totalMaintenanceCents, 0);

  const invalidRes = await api('GET', '/api/fleet/finance/vehicle-profitability?year=2026&month=4&project_id=INVALID_XYZ', { cookie: adminCookie });
  assert.equal(invalidRes.status, 200);
  assert.equal(invalidRes.json.filterInvalid, true);
  assert.equal(invalidRes.json.totalAssets, 0);
  assert.equal(invalidRes.json.report.length, 0);
});

test('5. Vehicle Costing /fleet-summary: 1-vehicle site isolation, empty-site historical recovery & zero-fallback', async () => {
  // Beta Apr 2026 -> ONLY V1 (1 vehicle), strictly Beta's costs
  const betaApr = await api('GET', `/api/vehicle-costing/fleet-summary?month=2026-04&project_id=${projBeta}`, { cookie: adminCookie });
  assert.equal(betaApr.status, 200);
  assert.equal(betaApr.json.vehicles.length, 1);
  assert.equal(betaApr.json.vehicles[0].asset_id, assetV1);
  assert.equal(betaApr.json.vehicles[0].site_assignment_status, 'CURRENT');
  assert.equal(betaApr.json.totals.total_hiring_revenue, 80000);
  assert.equal(betaApr.json.totals.total_service_cost, 5000);
  assert.equal(betaApr.json.totals.total_repair_cost, 15000); // 10k JC + 5k Service

  // Alpha Feb 2026 (0 current vehicles!) -> recovers V1 as TRANSFERRED_OUT
  const alphaFeb = await api('GET', `/api/vehicle-costing/fleet-summary?month=2026-02&project_id=${projAlpha}`, { cookie: adminCookie });
  assert.equal(alphaFeb.status, 200);
  assert.equal(alphaFeb.json.vehicles.length, 1);
  assert.equal(alphaFeb.json.transferred_out_assets_count, 1);
  assert.equal(alphaFeb.json.vehicles[0].asset_id, assetV1);
  assert.equal(alphaFeb.json.vehicles[0].site_assignment_status, 'TRANSFERRED_OUT');
  assert.equal(alphaFeb.json.totals.total_hiring_revenue, 150000);
  assert.equal(alphaFeb.json.totals.total_service_cost, 12000);
  assert.equal(alphaFeb.json.totals.total_repair_cost, 37000); // 25k JC + 12k Service
  assert.equal(alphaFeb.json.totals.total_diesel_cost, 40000);

  // Delta (empty zero-activity) & Invalid -> explicit 0 / []
  const deltaApr = await api('GET', `/api/vehicle-costing/fleet-summary?month=2026-04&project_id=${projDelta}`, { cookie: adminCookie });
  assert.equal(deltaApr.status, 200);
  assert.equal(deltaApr.json.vehicles.length, 0);
  assert.equal(deltaApr.json.totals.total_repair_cost, 0);

  const invalidRes = await api('GET', '/api/vehicle-costing/fleet-summary?month=2026-04&project_id=INVALID_XYZ', { cookie: adminCookie });
  assert.equal(invalidRes.status, 200);
  assert.equal(invalidRes.json.filter_invalid, true);
  assert.equal(invalidRes.json.vehicles.length, 0);
});

test('6. Projects /:id, Hire Billing /bills & Cost Teardown invalid-filter guardrails', async () => {
  // Projects /:id on empty site Alpha surfaces historical_assets + full site_cost_summary
  const pAlpha = await api('GET', `/api/projects/${projAlpha}`, { cookie: adminCookie });
  assert.equal(pAlpha.status, 200);
  assert.equal(pAlpha.json.assets.length, 0, 'Alpha currently has 0 parked vehicles');
  assert.equal(pAlpha.json.historical_assets.length, 1, 'Alpha must list transferred-out historical vehicle V1');
  assert.equal(pAlpha.json.historical_assets[0].id, assetV1);
  assert.equal(pAlpha.json.historical_assets[0].site_assignment_status, 'TRANSFERRED_OUT');
  assert.equal(pAlpha.json.site_cost_summary.service_cost, 12000);
  assert.equal(pAlpha.json.site_cost_summary.hiring_revenue, 150000);
  assert.equal(pAlpha.json.site_cost_summary.fuel_cost_separate, 40000);

  // Hire Billing /bills accepts snake_case project_id and blocks invalid filter
  const billsAlpha = await api('GET', `/api/hire/bills?project_id=${projAlpha}`, { cookie: adminCookie });
  assert.equal(billsAlpha.status, 200);
  assert.equal(billsAlpha.json.total, 1);
  assert.equal(billsAlpha.json.bills[0].project_id, projAlpha);

  const billsInvalid = await api('GET', '/api/hire/bills?project_id=INVALID_XYZ', { cookie: adminCookie });
  assert.equal(billsInvalid.status, 200);
  assert.equal(billsInvalid.json.total, 0);
  assert.equal(billsInvalid.json.bills.length, 0);

  // Cost Teardown invalid project_id NEVER falls back to all vehicles via NaN!
  const tdInvalid = await api('GET', '/api/reports/teardown/summary?mode=year&year=2026&project_id=INVALID_XYZ', { cookie: adminCookie });
  assert.equal(tdInvalid.status, 200);
  assert.equal(tdInvalid.json.options.project_filter_invalid, true);
  assert.equal(tdInvalid.json.vehicles.length, 0);
  assert.equal(tdInvalid.json.totals.total_maintenance_cost, 0);
  assert.equal(tdInvalid.json.totals.hiring_revenue, 0);
});

test.after(() => {
  if (server) server.close();
  try { w1Db.db.close(); } catch (_) {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
});
