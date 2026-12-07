'use strict';

/**
 * Stage 2 Automated Verification Suite — Strict Transaction-Level Site / Section / Vehicle
 * Cost Teardown Aggregation Engine
 *
 * Verifies:
 *   1. Multi-site vehicle splitting across Alpha (empty historical), Beta (1-veh), Gamma (active):
 *      - Zero cross-site contamination in Yearly, Monthly (12-mo series), and Prior-Period comparisons
 *      - Empty site Alpha (0 current vehicles) recovers transferred-out vehicles with TRANSFERRED_OUT flag
 *      - Active Fleet Net - Idle Maintenance Drain - Unallocated Site Overhead === Overall Net (Excl. Fuel)
 *      - Separate Fuel NEVER deducted from Hiring Revenue
 *      - Dedicated Service Cost pillar with zero service/repair double-counting
 *   2. Exact Rs 0.00 reconciliation between All-Sites `/sites-summary` (`group_by=project`) and
 *      individual single-site `/summary?project_id=X` queries + Fleet Grand Totals
 *   3. Zero-activity empty site (Delta), 1-vehicle zero-activity site (Epsilon), and Invalid site filter
 *      strict guardrails (explicit 0.00 totals, zero all-fleet fallback)
 *   4. Single-Vehicle Teardown strict `project_id` slicing + per-site `site_breakdown`
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-site-costing-s2-'));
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

w1Db.migrate();
for (const [name, label] of [['admin', 'Administrator'], ['viewer', 'Viewer']]) {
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
let projEpsilon;
let assetV1;
let assetV2;
let assetV3;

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

test('Setup: seed multi-site vehicles, transfers, active/idle drain, site overhead & empty sites', async () => {
  adminUser = createUser('s2_teardown_admin', 'Stage2Admin#2026!', ['admin']);
  server = app.listen(0);
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const loginRes = await api('POST', '/api/auth/login', {
    body: { username: 's2_teardown_admin', password: 'Stage2Admin#2026!' },
  });
  assert.equal(loginRes.status, 200);
  const sc = loginRes.headers.getSetCookie ? loginRes.headers.getSetCookie() : [loginRes.headers.get('set-cookie')];
  adminCookie = sc.filter(Boolean).map((c) => c.split(';')[0]).join('; ');

  const secExc = w1Db.get("SELECT id FROM fleet_sections WHERE code = 'EXCAVATORS'")?.id || null;
  const secLoad = w1Db.get("SELECT id FROM fleet_sections WHERE code = 'LOADERS_DOZERS'")?.id || secExc;

  projAlpha = Number(w1Db.run("INSERT INTO projects (code, name, location) VALUES ('ALPHA', 'Alpha Road Site', 'North')").lastInsertRowid);
  projBeta = Number(w1Db.run("INSERT INTO projects (code, name, location) VALUES ('BETA', 'Beta Bridge Site', 'West')").lastInsertRowid);
  projGamma = Number(w1Db.run("INSERT INTO projects (code, name, location) VALUES ('GAMMA', 'Gamma Quarry', 'East')").lastInsertRowid);
  projDelta = Number(w1Db.run("INSERT INTO projects (code, name, location) VALUES ('DELTA', 'Delta Unused Site', 'South')").lastInsertRowid);
  projEpsilon = Number(w1Db.run("INSERT INTO projects (code, name, location) VALUES ('EPSILON', 'Epsilon Standby Site', 'Central')").lastInsertRowid);

  // V1 starts at Alpha -> moves to Beta on 2026-03-15
  // V2 starts at Alpha (idle drain in Feb!) -> moves to Gamma on 2026-03-20
  // V3 sits at Epsilon with 0 activity
  assetV1 = Number(w1Db.run(
    "INSERT INTO assets (code, code_norm, registration, ec_code, type, brand, status, current_project_id, home_project_id, section_id, fleet_role) VALUES ('EX-101', 'EX101', 'WP-101', 'EC-101', 'Excavator', 'CAT', 'active', ?, ?, ?, 'HIRING_FLEET')",
    projAlpha, projAlpha, secExc
  ).lastInsertRowid);
  assetV2 = Number(w1Db.run(
    "INSERT INTO assets (code, code_norm, registration, ec_code, type, brand, status, current_project_id, home_project_id, section_id, fleet_role) VALUES ('LD-202', 'LD202', 'WP-202', 'EC-202', 'Loader', 'JCB', 'active', ?, ?, ?, 'HIRING_FLEET')",
    projAlpha, projAlpha, secLoad
  ).lastInsertRowid);
  assetV3 = Number(w1Db.run(
    "INSERT INTO assets (code, code_norm, registration, ec_code, type, brand, status, current_project_id, home_project_id, section_id, fleet_role) VALUES ('EX-303', 'EX303', 'WP-303', 'EC-303', 'Excavator', 'Komatsu', 'active', ?, ?, ?, 'HIRING_FLEET')",
    projEpsilon, projEpsilon, secExc
  ).lastInsertRowid);

  w1Db.run(`
    INSERT INTO fleet_asset_assignments (id, asset_id, asset_code, project_id, project_code, start_date, end_date, billing_type, origin)
    VALUES ('s2-a1', ?, 'EC-101', ?, 'ALPHA', '2026-01-01', NULL, 'WET', 'TEST'),
           ('s2-a2', ?, 'EC-202', ?, 'ALPHA', '2026-01-01', NULL, 'WET', 'TEST'),
           ('s2-a3', ?, 'EC-303', ?, 'EPSILON', '2026-01-01', NULL, 'WET', 'TEST')
  `, assetV1, projAlpha, assetV2, projAlpha, assetV3, projEpsilon);

  operations.moveMachine(adminUser, assetV1, { place: `p:${projBeta}`, move_date: '2026-03-15', note: 'To Beta' });
  operations.moveMachine(adminUser, assetV2, { place: `p:${projGamma}`, move_date: '2026-03-20', note: 'To Gamma' });

  // Fuel tanks
  w1Db.run("INSERT INTO fuel_tanks (id, name, code, project_id, fuel_type, capacity_litres, current_litres) VALUES ('tk-s2-alpha', 'Alpha Tank', 'TK-S2A', ?, 'AUTO_DIESEL', 10000, 5000)", projAlpha);
  w1Db.run("INSERT INTO fuel_tanks (id, name, code, project_id, fuel_type, capacity_litres, current_litres) VALUES ('tk-s2-beta', 'Beta Tank', 'TK-S2B', ?, 'AUTO_DIESEL', 10000, 5000)", projBeta);

  // ================= ALPHA TRANSACTIONS (Feb 2026 — BEFORE TRANSFERS!) =================
  // V1 at Alpha (Active Earning): Rev 150,000 | Gen 28,000 (25k JC + 3k Direct Issue) | Svc 12,000 | Other 18,000 (Tyre) => Total Maint 58,000 | Separate Fuel 40,000
  w1Db.run(`
    INSERT INTO fleet_bills (invoice_number, asset_id, asset_code, project_id, project_name, year, month, period_key, period_start, period_end, billing_mode, rate_basis, rate_cents, actual_units, minimum_units, billable_units, rental_amount_cents, subtotal_cents, sscl_cents, vat_cents, grand_total_cents, status)
    VALUES ('S2-ALPHA-01', ?, 'EC-101', ?, 'Alpha Road Site', 2026, 2, '2026-02', '2026-02-01', '2026-02-28', 'WET', 'MONTHLY', 15000000, 1, 1, 1, 15000000, 15000000, 0, 0, 15000000, 'FINAL')
  `, assetV1, projAlpha);

  w1Db.run(`
    INSERT INTO job_cards (job_no, asset_id, project_id, project_id_source, type, description, status, requested_at, completed_at, labour_cost, material_cost, total_cost)
    VALUES ('2026/2/R/501', ?, ?, 'assignment_history', 'repair', 'Alpha boom cylinder repair', 'CLOSED', '2026-02-10', '2026-02-12', 10000, 15000, 25000)
  `, assetV1, projAlpha);

  w1Db.run(`
    INSERT INTO issues (asset_id, project_id, project_id_source, description, qty, unit_price, issue_date, category, min_no, voided)
    VALUES (?, ?, 'assignment_history', 'Alpha direct seal kit', 1, 3000, '2026-02-13', 'Spare Parts', 'MIN-A1', 0)
  `, assetV1, projAlpha);

  // V1 Service at Alpha (via API — auto-attributed to Alpha via assignment_history!)
  const sv1 = await api('POST', '/api/filters/services', {
    cookie: adminCookie,
    body: {
      asset_id: assetV1,
      service_date: '2026-02-15',
      service_type: '500 Hr PM',
      performed_by_type: 'EXTERNAL_VENDOR',
      vendor_name: 'Alpha PM Vendor',
      external_service_charge: 12000,
    },
  });
  assert.equal(sv1.status, 201);
  assert.equal(sv1.json.service.project_id, projAlpha);

  w1Db.run(`
    INSERT INTO tyre_battery_issues (kind, issue_date, vehicle, asset_id, project_id, project_id_source, qty, category, unit_price)
    VALUES ('battery', '2026-02-16', 'EX-101', ?, ?, 'assignment_history', 1, '12V 100Ah', 18000)
  `, assetV1, projAlpha);

  w1Db.run(`
    INSERT INTO fuel_issues (id, issue_no, asset_id, asset_code, vehicle_ref, source_tank_id, project_id, project_id_source, issue_date, litres, fuel_price_cents, unit_price, total_price, total_cost_cents, is_voided)
    VALUES ('fi-s2-alpha', 'FL-S2A', ?, 'EC-101', 'WP-101', 'tk-s2-alpha', ?, 'tank_site', '2026-02-14', 100, 40000, 400, 40000, 4000000, 0)
  `, assetV1, projAlpha);

  // V2 at Alpha (IDLE COST DRAIN! Rs 0 revenue, Rs 7,500 JC + Rs 4,000 Service = Rs 11,500)
  w1Db.run(`
    INSERT INTO job_cards (job_no, asset_id, project_id, project_id_source, type, description, status, requested_at, completed_at, labour_cost, material_cost, total_cost)
    VALUES ('2026/2/R/502', ?, ?, 'assignment_history', 'repair', 'Alpha idle starter fix', 'CLOSED', '2026-02-18', '2026-02-19', 2500, 5000, 7500)
  `, assetV2, projAlpha);

  const sv2 = await api('POST', '/api/filters/services', {
    cookie: adminCookie,
    body: {
      asset_id: assetV2,
      service_date: '2026-02-20',
      service_type: 'Greasing & Wash',
      performed_by_type: 'EXTERNAL_VENDOR',
      vendor_name: 'Alpha Wash Vendor',
      external_service_charge: 4000,
    },
  });
  assert.equal(sv2.status, 201);
  assert.equal(sv2.json.service.project_id, projAlpha);

  // Null-asset Site Overhead at Alpha (Rs 2,000)
  w1Db.run(`
    INSERT INTO issues (asset_id, project_id, project_id_source, description, qty, unit_price, issue_date, category, min_no, voided)
    VALUES (NULL, ?, 'explicit', 'Alpha site consumables', 2, 1000, '2026-02-22', 'General', 'MIN-A-OH', 0)
  `, projAlpha);

  // ================= BETA TRANSACTIONS (Apr 2026 — AFTER V1 TRANSFER!) =================
  // V1 at Beta: Rev 80,000 | Gen 10,000 | Svc 5,000 => Total Maint 15,000 | Separate Fuel 15,000
  w1Db.run(`
    INSERT INTO fleet_bills (invoice_number, asset_id, asset_code, project_id, project_name, year, month, period_key, period_start, period_end, billing_mode, rate_basis, rate_cents, actual_units, minimum_units, billable_units, rental_amount_cents, subtotal_cents, sscl_cents, vat_cents, grand_total_cents, status)
    VALUES ('S2-BETA-01', ?, 'EC-101', ?, 'Beta Bridge Site', 2026, 4, '2026-04', '2026-04-01', '2026-04-30', 'WET', 'MONTHLY', 8000000, 1, 1, 1, 8000000, 8000000, 0, 0, 8000000, 'FINAL')
  `, assetV1, projBeta);

  w1Db.run(`
    INSERT INTO job_cards (job_no, asset_id, project_id, project_id_source, type, description, status, requested_at, completed_at, labour_cost, material_cost, total_cost)
    VALUES ('2026/4/R/503', ?, ?, 'assignment_history', 'repair', 'Beta bucket teeth', 'CLOSED', '2026-04-05', '2026-04-06', 4000, 6000, 10000)
  `, assetV1, projBeta);

  const sv3 = await api('POST', '/api/filters/services', {
    cookie: adminCookie,
    body: {
      asset_id: assetV1,
      service_date: '2026-04-08',
      service_type: 'Oil & Filter',
      performed_by_type: 'EXTERNAL_VENDOR',
      vendor_name: 'Beta Service Center',
      external_service_charge: 5000,
    },
  });
  assert.equal(sv3.status, 201);
  assert.equal(sv3.json.service.project_id, projBeta);

  w1Db.run(`
    INSERT INTO fuel_issues (id, issue_no, asset_id, asset_code, vehicle_ref, source_tank_id, project_id, project_id_source, issue_date, litres, fuel_price_cents, unit_price, total_price, total_cost_cents, is_voided)
    VALUES ('fi-s2-beta', 'FL-S2B', ?, 'EC-101', 'WP-101', 'tk-s2-beta', ?, 'tank_site', '2026-04-10', 37.5, 40000, 400, 15000, 1500000, 0)
  `, assetV1, projBeta);

  // ================= GAMMA TRANSACTIONS (Apr 2026 — AFTER V2 TRANSFER!) =================
  // V2 at Gamma: Rev 300,000 | Gen 90,000 => Total Maint 90,000
  w1Db.run(`
    INSERT INTO fleet_bills (invoice_number, asset_id, asset_code, project_id, project_name, year, month, period_key, period_start, period_end, billing_mode, rate_basis, rate_cents, actual_units, minimum_units, billable_units, rental_amount_cents, subtotal_cents, sscl_cents, vat_cents, grand_total_cents, status)
    VALUES ('S2-GAMMA-01', ?, 'EC-202', ?, 'Gamma Quarry', 2026, 4, '2026-04', '2026-04-01', '2026-04-30', 'WET', 'MONTHLY', 30000000, 1, 1, 1, 30000000, 30000000, 0, 0, 30000000, 'FINAL')
  `, assetV2, projGamma);

  w1Db.run(`
    INSERT INTO job_cards (job_no, asset_id, project_id, project_id_source, type, description, status, requested_at, completed_at, labour_cost, material_cost, total_cost)
    VALUES ('2026/4/R/504', ?, ?, 'assignment_history', 'repair', 'Gamma engine rebuild', 'CLOSED', '2026-04-12', '2026-04-15', 40000, 50000, 90000)
  `, assetV2, projGamma);
});

test('1. Empty Site Alpha (0 current vehicles): full-year historical recovery, TRANSFERRED_OUT badges & Active vs Idle split', async () => {
  const res = await api('GET', `/api/reports/teardown/summary?mode=year&year=2026&project_id=${projAlpha}`, { cookie: adminCookie });
  assert.equal(res.status, 200);
  const d = res.json;

  // Site context proves Alpha is currently empty yet has historical costs
  assert.equal(d.site_context.project_id, projAlpha);
  assert.equal(d.site_context.current_vehicle_count, 0);
  assert.equal(d.site_context.historical_vehicle_count, 2);
  assert.equal(d.site_context.is_empty_site_currently, true);
  assert.equal(d.site_context.has_historical_costs, true);

  // Exact 4-pillar + excl.-fuel totals (ZERO Beta/Gamma leak!)
  assert.equal(d.totals.general_repair_cost, 37500);
  assert.equal(d.totals.hose_repair_cost, 0);
  assert.equal(d.totals.service_cost, 16000);
  assert.equal(d.totals.other_maintenance_cost, 18000);
  assert.equal(d.totals.total_maintenance_cost, 71500);
  assert.equal(d.totals.hiring_revenue, 150000);
  assert.equal(d.totals.net_profit_excl_fuel, 78500); // Fuel 40,000 NOT deducted!
  assert.equal(d.totals.fuel_cost, 40000);
  assert.equal(d.unallocated.total_maintenance_cost, 2000);

  // Exact financial split identity: Active Net (92,000) - Idle Drain (11,500) - Unallocated (2,000) === Overall Net (78,500)
  assert.equal(d.financial_split.active_fleet_net_profit, 92000);
  assert.equal(d.financial_split.idle_repair_drain, 11500);
  assert.equal(d.financial_split.unallocated_maintenance_cost, 2000);
  assert.equal(d.financial_split.overall_net_excl_fuel, 78500);
  assert.equal(d.financial_split.separate_fuel_cost, 40000);
  assert.equal(d.financial_split.fuel_not_deducted, true);
  assert.equal(
    d.financial_split.cents.active_fleet_net_profit
      - d.financial_split.cents.idle_repair_drain
      - d.financial_split.cents.unallocated_maintenance,
    d.financial_split.cents.overall_net_excl_fuel
  );

  // Both historical vehicles flagged TRANSFERRED_OUT with their new current sites
  assert.equal(d.vehicles.length, 2);
  for (const v of d.vehicles) {
    assert.equal(v.site_assignment_status, 'TRANSFERRED_OUT');
    assert.equal(v.is_transferred_out, true);
  }
  const v1Row = d.vehicles.find((v) => v.asset_id === assetV1);
  const v2Row = d.vehicles.find((v) => v.asset_id === assetV2);
  assert.equal(v1Row.current_project_name, 'Beta Bridge Site');
  assert.equal(v1Row.activity_status, 'ACTIVE_EARNING');
  assert.equal(v2Row.current_project_name, 'Gamma Quarry');
  assert.equal(v2Row.activity_status, 'IDLE_COST_DRAIN');

  // Monthly 12-mo series: Feb has full Alpha activity; Apr has 0.00 (zero leak from V1@Beta or V2@Gamma!)
  const feb = d.monthly_series.find((m) => m.ym === '2026-02');
  const apr = d.monthly_series.find((m) => m.ym === '2026-04');
  assert.equal(feb.total_maintenance_cost, 71500);
  assert.equal(feb.hiring_revenue, 150000);
  assert.equal(apr.total_maintenance_cost, 0);
  assert.equal(apr.hiring_revenue, 0);
});

test('2. 1-Vehicle Site Beta & Active Site Gamma: zero cross-site leak from earlier Alpha period', async () => {
  const beta = (await api('GET', `/api/reports/teardown/summary?mode=year&year=2026&project_id=${projBeta}`, { cookie: adminCookie })).json;
  assert.equal(beta.site_context.current_vehicle_count, 1);
  assert.equal(beta.site_context.historical_vehicle_count, 0);
  assert.equal(beta.site_context.is_empty_site_currently, false);
  assert.equal(beta.vehicles.length, 1);
  assert.equal(beta.vehicles[0].asset_id, assetV1);
  assert.equal(beta.vehicles[0].site_assignment_status, 'CURRENT');
  assert.equal(beta.totals.general_repair_cost, 10000);
  assert.equal(beta.totals.service_cost, 5000);
  assert.equal(beta.totals.total_maintenance_cost, 15000);
  assert.equal(beta.totals.hiring_revenue, 80000);
  assert.equal(beta.totals.net_profit_excl_fuel, 65000);
  assert.equal(beta.totals.fuel_cost, 15000);

  const gamma = (await api('GET', `/api/reports/teardown/summary?mode=year&year=2026&project_id=${projGamma}`, { cookie: adminCookie })).json;
  assert.equal(gamma.vehicles.length, 1);
  assert.equal(gamma.vehicles[0].asset_id, assetV2);
  assert.equal(gamma.vehicles[0].site_assignment_status, 'CURRENT');
  assert.equal(gamma.totals.total_maintenance_cost, 90000);
  assert.equal(gamma.totals.hiring_revenue, 300000);
  assert.equal(gamma.totals.net_profit_excl_fuel, 210000);
  assert.equal(gamma.totals.fuel_cost, 0);
});

test('3. All-Sites /sites-summary reconciles to Rs 0.00 against BOTH Fleet Grand Totals AND every single-site query', async () => {
  const fleetAll = (await api('GET', '/api/reports/teardown/summary?mode=year&year=2026', { cookie: adminCookie })).json;
  const siteSummary = (await api('GET', '/api/reports/teardown/sites-summary?mode=year&year=2026', { cookie: adminCookie })).json;

  // Fleet totals === Alpha + Beta + Gamma
  assert.equal(fleetAll.totals.total_maintenance_cost, 176500);
  assert.equal(fleetAll.totals.service_cost, 21000);
  assert.equal(fleetAll.totals.hiring_revenue, 530000);
  assert.equal(fleetAll.totals.net_profit_excl_fuel, 353500);
  assert.equal(fleetAll.totals.fuel_cost, 55000);

  // SUM(site rows) === Fleet Grand Totals to the exact cent!
  const sumMaint = siteSummary.sites.reduce((s, r) => s + r.cents.total_maintenance, 0);
  const sumSvc = siteSummary.sites.reduce((s, r) => s + r.cents.service_cost, 0);
  const sumRev = siteSummary.sites.reduce((s, r) => s + r.cents.hiring_revenue, 0);
  const sumFuel = siteSummary.sites.reduce((s, r) => s + r.cents.fuel_cost, 0);
  assert.equal(sumMaint, fleetAll.totals.cents.total_maintenance);
  assert.equal(sumSvc, fleetAll.totals.cents.service_cost);
  assert.equal(sumRev, fleetAll.totals.cents.hiring_revenue);
  assert.equal(sumFuel, fleetAll.totals.cents.fuel_cost);

  // Every individual site row matches its standalone ?project_id=X query to Rs 0.00!
  for (const pid of [projAlpha, projBeta, projGamma]) {
    const row = siteSummary.sites.find((s) => s.project_id === pid);
    assert.ok(row, `Site ${pid} missing from /sites-summary`);
    const single = (await api('GET', `/api/reports/teardown/summary?mode=year&year=2026&project_id=${pid}`, { cookie: adminCookie })).json;
    assert.equal(row.cents.total_maintenance, single.totals.cents.total_maintenance);
    assert.equal(row.cents.service_cost, single.totals.cents.service_cost);
    assert.equal(row.cents.hiring_revenue, single.totals.cents.hiring_revenue);
    assert.equal(row.cents.net_profit_excl_fuel, single.totals.cents.net_profit_excl_fuel);
    assert.equal(row.cents.fuel_cost, single.totals.cents.fuel_cost);
  }

  // Empty site Alpha row explicitly shows current_vehicle_count=0, transferred_out_vehicle_count=2, is_empty_site_currently=true
  const alphaRow = siteSummary.sites.find((s) => s.project_id === projAlpha);
  assert.equal(alphaRow.current_vehicle_count, 0);
  assert.equal(alphaRow.transferred_out_vehicle_count, 2);
  assert.equal(alphaRow.is_empty_site_currently, true);
});

test('4. Strict Zero-Activity & Invalid Site Guardrails (Delta, Epsilon, INVALID_XYZ)', async () => {
  // Delta: 0 current vehicles, 0 transactions -> explicit 0 / []
  const delta = (await api('GET', `/api/reports/teardown/summary?mode=year&year=2026&project_id=${projDelta}`, { cookie: adminCookie })).json;
  assert.equal(delta.vehicles.length, 0);
  assert.equal(delta.sections.length, 0);
  assert.equal(delta.totals.total_maintenance_cost, 0);
  assert.equal(delta.totals.hiring_revenue, 0);
  assert.equal(delta.totals.fuel_cost, 0);
  assert.equal(delta.site_context.is_empty_site_currently, true);
  assert.equal(delta.site_context.has_historical_costs, false);

  // Epsilon: 1 parked vehicle (V3) with 0 activity -> NEVER pulls V1 or V2!
  const epsHidden = (await api('GET', `/api/reports/teardown/summary?mode=year&year=2026&project_id=${projEpsilon}&hide_zero_activity=1`, { cookie: adminCookie })).json;
  assert.equal(epsHidden.counts.total_vehicles_in_scope, 1);
  assert.equal(epsHidden.vehicles.length, 0);
  assert.equal(epsHidden.totals.total_maintenance_cost, 0);

  const epsShown = (await api('GET', `/api/reports/teardown/summary?mode=year&year=2026&project_id=${projEpsilon}&hide_zero_activity=0`, { cookie: adminCookie })).json;
  assert.equal(epsShown.vehicles.length, 1);
  assert.equal(epsShown.vehicles[0].asset_id, assetV3);
  assert.equal(epsShown.vehicles[0].total_maintenance_cost, 0);

  // Invalid filter -> explicit 0 / []
  const inv = (await api('GET', '/api/reports/teardown/summary?mode=year&year=2026&project_id=INVALID_XYZ', { cookie: adminCookie })).json;
  assert.equal(inv.options.project_filter_invalid, true);
  assert.equal(inv.site_context.invalid, true);
  assert.equal(inv.vehicles.length, 0);
  assert.equal(inv.totals.total_maintenance_cost, 0);
});

test('5. Single-Vehicle Teardown: site_breakdown & strict project_id ledger slicing', async () => {
  // Unfiltered V1 shows both Alpha and Beta in site_breakdown
  const v1All = (await api('GET', `/api/reports/teardown/vehicle/${assetV1}?mode=year&year=2026`, { cookie: adminCookie })).json;
  assert.equal(v1All.summary.total_maintenance_cost, 73000);
  assert.equal(v1All.summary.hiring_revenue, 230000);
  assert.equal(v1All.site_breakdown.length, 2);

  // Sliced strictly to Alpha (TRANSFERRED_OUT)
  const v1Alpha = (await api('GET', `/api/reports/teardown/vehicle/${assetV1}?mode=year&year=2026&project_id=${projAlpha}`, { cookie: adminCookie })).json;
  assert.equal(v1Alpha.asset.site_assignment_status, 'TRANSFERRED_OUT');
  assert.equal(v1Alpha.asset.is_transferred_out, true);
  assert.equal(v1Alpha.summary.total_maintenance_cost, 58000);
  assert.equal(v1Alpha.summary.service_cost, 12000);
  assert.equal(v1Alpha.summary.hiring_revenue, 150000);
  assert.equal(v1Alpha.summary.fuel_cost, 40000);
  assert.equal(v1Alpha.items.general_repairs.job_cards.length, 1);
  assert.equal(v1Alpha.items.general_repairs.job_cards[0].project_id, projAlpha);
  assert.equal(v1Alpha.items.service_records.length, 1);
  assert.equal(v1Alpha.items.service_records[0].project_id, projAlpha);
  assert.equal(v1Alpha.items.hiring_revenue.length, 1);
  assert.equal(v1Alpha.items.fuel_logs.length, 1);

  // Sliced strictly to Beta (CURRENT)
  const v1Beta = (await api('GET', `/api/reports/teardown/vehicle/${assetV1}?mode=year&year=2026&project_id=${projBeta}`, { cookie: adminCookie })).json;
  assert.equal(v1Beta.asset.site_assignment_status, 'CURRENT');
  assert.equal(v1Beta.summary.total_maintenance_cost, 15000);
  assert.equal(v1Beta.summary.hiring_revenue, 80000);
  assert.equal(v1Beta.items.general_repairs.job_cards.length, 1);
  assert.equal(v1Beta.items.general_repairs.job_cards[0].project_id, projBeta);

  // Sliced to invalid project -> explicit 0.00 & empty ledgers
  const v1Inv = (await api('GET', `/api/reports/teardown/vehicle/${assetV1}?mode=year&year=2026&project_id=INVALID_XYZ`, { cookie: adminCookie })).json;
  assert.equal(v1Inv.options.project_filter_invalid, true);
  assert.equal(v1Inv.summary.total_maintenance_cost, 0);
  assert.equal(v1Inv.items.general_repairs.job_cards.length, 0);
  assert.equal(v1Inv.items.service_records.length, 0);
});

test.after(() => {
  if (server) server.close();
  try { w1Db.db.close(); } catch (_) {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
});
