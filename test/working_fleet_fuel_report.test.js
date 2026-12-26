'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const ExcelJS = require('exceljs');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-working-fleet-'));
process.env.DB_PATH = path.join(TMP, 'test.db');
process.env.UPLOAD_DIR = path.join(TMP, 'uploads');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.BACKUP_INTERVAL_MINUTES = '0';
delete process.env.MULTIDB;

const { migrate, run, get } = require('../src/db');
const auth = require('../src/lib/auth');
const capabilities = require('../src/lib/capabilities');
const permissions = require('../src/lib/permissions');
const workingFleetCore = require('../src/lib/fuel/working_fleet_report_core');
const workingFleetPg = require('../src/db/repos/workingFleetFuelReportPostgres');
const app = require('../src/server');

let server;
let baseUrl;
const cookies = {};

async function reqRaw(urlPath, { method = 'GET', body = null, cookie = cookies.admin } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (body !== null) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  return res;
}

async function reqJson(urlPath, opts = {}) {
  const res = await reqRaw(urlPath, opts);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, headers: res.headers, body: json };
}

async function loginAs(username, password) {
  const res = await reqJson('/api/auth/login', {
    method: 'POST',
    cookie: null,
    body: { username, password },
  });
  assert.equal(res.status, 200, `Login failed for ${username}: ${JSON.stringify(res.body)}`);
  return res.headers.get('set-cookie').split(';')[0];
}

test('Setup comprehensive Working Fleet test fixtures', async () => {
  migrate();
  for (const [name, label, isSys] of [
    ['admin', 'Administrator', 1],
    ['manager', 'Manager', 1],
    ['fuel_officer', 'Fuel Officer', 0],
    ['pump_operator', 'Pump Operator', 1],
    ['viewer', 'Viewer', 1],
  ]) {
    run('INSERT OR IGNORE INTO roles (name, label, is_system, active) VALUES (?, ?, ?, 1)', name, label, isSys);
  }
  permissions.seedDefaults();
  capabilities.seedCapabilities();

  run("INSERT OR IGNORE INTO workshops (id, code, name, place, is_default, active) VALUES (1, 'CW', 'Central Workshop', 'Badalgama', 1, 1)");
  run("INSERT OR REPLACE INTO projects (id, code, name, name_norm, active) VALUES (10, 'BDG', 'Badalgama Plant', 'badalgama plant', 1)");
  run("INSERT OR REPLACE INTO projects (id, code, name, name_norm, active) VALUES (21, 'GAL', 'Galagedara Site', 'galagedara site', 1)");
  run("INSERT OR REPLACE INTO projects (id, code, name, name_norm, active) VALUES (30, 'WAD', 'Wadakada Site', 'wadakada site', 1)");
  run("INSERT OR IGNORE INTO sites (id, project_id, name) VALUES (301, 30, 'Wadakada Crusher Zone')");

  // Include an inactive historical tank (active = 0) to verify historical V2 tanks remain resolved
  run(`
    INSERT INTO fuel_tanks (id, code, name, tank_type, fuel_type, capacity_litres, current_litres, project_id, active)
    VALUES
      ('tk-bdg', 'TK-BDG', 'Badalgama Tank', 'FIXED', 'AUTO_DIESEL', 20000, 12000, 10, 1),
      ('tk-gal', 'TK-GAL', 'Galagedara Legacy Tank', 'FIXED', 'AUTO_DIESEL', 15000, 0, 21, 0),
      ('tk-wad', 'TK-WAD', 'Wadakada Tank', 'FIXED', 'AUTO_DIESEL', 10000, 5000, 30, 1)
  `);

  run(`
    INSERT INTO assets (id, code, code_norm, registration, ec_code, brand, model_no, type, category, asset_class, ownership, status, meter_type, home_project_id, current_project_id, in_register, created_at, updated_at)
    VALUES
      (101, 'DT-01', 'DT01', 'LO-1001', 'DT-01', 'TATA', 'LPK1615', 'Dump Truck', 'Dump Truck', 'vehicle', 'OWNED', 'active', 'KM', 10, 21, 1, datetime('now'), datetime('now')),
      (102, 'EX-02', 'EX02', 'WP-EX-02', 'EX-02', 'CAT', '320D', 'Excavator', NULL, 'plant', 'HIRED', 'active', 'HOURS', 21, 21, 1, datetime('now'), datetime('now')),
      (103, 'GE-03', 'GE03', NULL, 'GE-03', 'Perkins', '100kVA', 'Generator', NULL, 'generator', 'OWNED', 'decommissioned', 'HOURS', 10, 10, 1, datetime('now'), datetime('now')),
      (104, 'CM-04', 'CM04', 'CM-1004', 'CM-04', 'SANY', 'SY408', 'Truck Mixer', NULL, 'plant', 'OWNED', 'active', 'HOURS', 30, 30, 1, datetime('now'), datetime('now')),
      (105, 'UN-05', 'UN05', 'UN-1005', 'UN-05', 'Quick Added', NULL, 'Other Asset', NULL, 'plant', 'OWNED', 'active', 'HOURS', 10, 10, 1, datetime('now'), datetime('now')),
      (106, 'NO-06', 'NO06', 'NO-1006', 'NO-06', 'Toyota', 'Hilux', 'Double Cab', 'Double Cab', 'vehicle', 'OWNED', 'active', 'KM', 10, 10, 1, datetime('now'), datetime('now')),
      (107, 'SITE-HO', 'SITEHO', 'SITE-HO', 'SITE-HO', 'Site Storage', NULL, 'Project Site', NULL, 'plant', 'OWNED', 'active', NULL, NULL, NULL, 0, datetime('now'), datetime('now')),
      (108, 'MV-08', 'MV08', 'WP-MV-08', 'MV-08', 'JCB', '3DX', 'Backhoe Loader', NULL, 'plant', 'OWNED', 'active', 'HOURS', 30, 10, 1, datetime('now'), datetime('now'))
  `);

  // Dated assignment: DT-01 worked at Badalgama (10) Aug 1-15, NOT Galagedara (21) even though asset.current_project_id=21!
  run(`
    INSERT INTO fleet_asset_assignments (id, asset_id, asset_code, project_id, project_code, start_date, end_date, billing_type, origin)
    VALUES ('faa-1', 101, 'DT-01', 10, 'BDG', '2026-08-01', '2026-08-15', 'WET', 'MANUAL')
  `);

  // Asset move with sub-site for MV-08 at Wadakada (30 / sub-site 301)
  run(`
    INSERT INTO asset_moves (asset_id, move_date, from_project_id, to_project_id, to_site_id, note)
    VALUES (108, '2026-08-05', 10, 30, 301, 'Moved to crusher zone')
  `);

  // Operational evidence records
  // 1) Running chart positive work for DT-01 on SLST 2026-08-11
  run(`
    INSERT INTO running_chart_imports (id, project_id, year_month, sheet_kind, filename, file_sha256, status)
    VALUES (1, 10, '2026-08', 'COMPANY_MACHINE', 'aug-2026.xlsx', 'sha256-test-aug-2026', 'COMMITTED')
  `);
  run(`
    INSERT INTO running_chart_entries (import_id, project_id, asset_id, raw_vehicle_label, year_month, entry_date, r_chart_no, run_status, worked_units, unit_type, import_key)
    VALUES (1, 10, 101, 'DT-01', '2026-08', '2026-08-11', 'RC-881', 'RUNNING', 120, 'KM', 'rc-imp-1-dt01-0811')
  `);
  // 2) Breakdown condition conflict for EX-02 on 2026-08-10
  run(`
    INSERT INTO fuel_daily_conditions (id, asset_id, asset_code, condition_date, working_status, breakdown_reason)
    VALUES ('fdc-1', 102, 'EX-02', '2026-08-10', 'BREAKDOWN', 'Hydraulic hose burst')
  `);
  // 3) Meter readings for CM-04 spanning 2026-08-10 (interval evidence only, NOT same-day!)
  run(`
    INSERT INTO fuel_meter_readings (id, asset_id, asset_code, meter_reading, meter_type, reading_date, source)
    VALUES
      ('fmr-1', 104, 'CM-04', 500, 'HOURS', '2026-08-08', 'MANUAL_ENTRY'),
      ('fmr-2', 104, 'CM-04', 512, 'HOURS', '2026-08-12', 'MANUAL_ENTRY')
  `);

  // Insert fuel issues exercising every single rule
  const insertIssue = (row) => {
    run(`
      INSERT INTO fuel_issues (
        id, issue_no, asset_id, asset_code, vehicle_ref, fuel_type, fuel_kind,
        litres, fuel_price_cents, price_per_litre_cents, total_cost_cents,
        meter_reading, meter_type, meter_faulty, meter_fault_reason,
        issue_date, driver_name, source_tank_id, bulk_tank_id,
        source_project_id, target_project_id, project_id, project_id_source,
        is_voided, voided, void_reason, notes, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?,
        ?, 38500, 38500, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, datetime('now')
      )
    `,
    row.id, row.issue_no, row.asset_id, row.asset_code, row.vehicle_ref || row.asset_code,
    row.fuel_type || 'AUTO_DIESEL', row.fuel_type || 'AUTO_DIESEL',
    row.litres, Math.round(row.litres * 38500),
    row.meter_reading ?? null, row.meter_type || 'HOURS', row.meter_faulty || 0, row.meter_fault_reason || null,
    row.issue_date, row.driver_name || 'Nimal', row.source_tank_id || null, row.source_tank_id || null,
    row.source_project_id ?? null, row.target_project_id ?? null, row.project_id ?? null, row.project_id_source ?? null,
    row.is_voided || 0, row.is_voided || 0, row.void_reason || null, row.notes || null);
  };

  // A. SLST boundary: 2026-08-10 18:30:00 UTC === 2026-08-11 00:00:00 SLST!
  //    AND dispensed from tk-gal (Galagedara 21), project_id copied as tank_site=21, while DT-01 was assigned to Badalgama (10)!
  insertIssue({ id: 'fi-1', issue_no: 'FI-SLST-1', asset_id: 101, asset_code: 'DT-01', litres: 60, meter_reading: 10500, meter_type: 'KM', issue_date: '2026-08-10 18:30:00', source_tank_id: 'tk-gal', project_id: 21, project_id_source: 'tank_site', driver_name: 'Kasun' });
  // B. Two more slips on SLST 2026-08-11 for DT-01 at Badalgama (10) -> STILL 1 asset-day, 3 slips!
  //    Also verify timestamp wins over MAX(reading): 18:30 had HIGHER meter 10500 (replacement mistake), 2026-08-11 08:00 has 10400 -> latest by ts is 10400!
  insertIssue({ id: 'fi-2', issue_no: 'FI-SLST-2', asset_id: 101, asset_code: 'DT-01', litres: 40, meter_reading: 10380, meter_type: 'KM', issue_date: '2026-08-11 04:00:00', source_tank_id: 'tk-bdg', target_project_id: 10, driver_name: 'Ruwan' });
  insertIssue({ id: 'fi-3', issue_no: 'FI-SLST-3', asset_id: 101, asset_code: 'DT-01', litres: 20, meter_reading: 10400, meter_type: 'KM', issue_date: '2026-08-11 08:00:00', source_tank_id: 'tk-bdg', target_project_id: 10, driver_name: 'Sunil' });
  // C. DT-01 at TWO DIFFERENT operating sites on 2026-08-12 (Badalgama 10 AND Galagedara 21)!
  insertIssue({ id: 'fi-4', issue_no: 'FI-MS-1', asset_id: 101, asset_code: 'DT-01', litres: 50, meter_reading: 10450, meter_type: 'KM', issue_date: '2026-08-12 03:00:00', source_tank_id: 'tk-bdg', target_project_id: 10 });
  insertIssue({ id: 'fi-5', issue_no: 'FI-MS-2', asset_id: 101, asset_code: 'DT-01', litres: 30, meter_reading: 10480, meter_type: 'KM', issue_date: '2026-08-12 09:00:00', source_tank_id: 'tk-gal', target_project_id: 21 });
  // D. Hired Excavator EX-02 with breakdown condition conflict on 2026-08-10
  insertIssue({ id: 'fi-6', issue_no: 'FI-CON-1', asset_id: 102, asset_code: 'EX-02', litres: 80, meter_reading: 2200, meter_type: 'HOURS', issue_date: '2026-08-10 05:00:00', source_tank_id: 'tk-gal', target_project_id: 21 });
  // E. Decommissioned Generator GE-03 (must STILL be retained in historical report!)
  insertIssue({ id: 'fi-7', issue_no: 'FI-DEC-1', asset_id: 103, asset_code: 'GE-03', litres: 25, meter_reading: 900, meter_type: 'HOURS', issue_date: '2026-08-10 06:00:00', source_tank_id: 'tk-bdg', target_project_id: 10 });
  // F. Truck Mixer CM-04 with interval meter evidence only (2026-08-10)
  insertIssue({ id: 'fi-8', issue_no: 'FI-IV-1', asset_id: 104, asset_code: 'CM-04', litres: 45, meter_reading: null, meter_type: 'HOURS', issue_date: '2026-08-10 07:00:00', source_tank_id: 'tk-wad', target_project_id: 30 });
  // G. Unclassified asset UN-05 with tank_site ONLY and NO assignment -> SITE-UNRESOLVED (must NOT use current_project_id=10!)
  insertIssue({ id: 'fi-9', issue_no: 'FI-UNR-1', asset_id: 105, asset_code: 'UN-05', litres: 15, meter_reading: null, meter_type: 'HOURS', issue_date: '2026-08-10 08:00:00', source_tank_id: 'tk-gal', project_id: 21, project_id_source: 'tank_site' });
  // H. Moved asset MV-08 attributed via asset_moves to Wadakada (30) sub-site 301
  insertIssue({ id: 'fi-10', issue_no: 'FI-MOV-1', asset_id: 108, asset_code: 'MV-08', litres: 35, meter_reading: 120, meter_type: 'HOURS', issue_date: '2026-08-10 09:00:00', source_tank_id: 'tk-wad', project_id: 30, project_id_source: 'tank_site' });

  // Excluded audit rows (must NOT appear in working fleet, MUST appear in exceptions!)
  insertIssue({ id: 'fi-void', issue_no: 'FI-VOID-1', asset_id: 106, asset_code: 'NO-06', litres: 50, issue_date: '2026-08-10 10:00:00', source_tank_id: 'tk-bdg', target_project_id: 10, is_voided: 1, void_reason: 'Duplicate entry' });
  insertIssue({ id: 'fi-zero', issue_no: 'FI-ZERO-1', asset_id: 106, asset_code: 'NO-06', litres: 0, issue_date: '2026-08-10 10:00:00', source_tank_id: 'tk-bdg', target_project_id: 10 });
  insertIssue({ id: 'fi-neg', issue_no: 'FI-NEG-1', asset_id: 106, asset_code: 'NO-06', litres: -12, issue_date: '2026-08-10 10:00:00', source_tank_id: 'tk-bdg', target_project_id: 10 });
  insertIssue({ id: 'fi-site', issue_no: 'FI-SITE-1', asset_id: 107, asset_code: 'SITE-HO', litres: 500, issue_date: '2026-08-10 10:00:00', source_tank_id: 'tk-bdg', target_project_id: 10 });
  insertIssue({ id: 'fi-xfer', issue_no: 'FI-XFER-1', asset_id: null, asset_code: 'TRANSFER-GAL', litres: 1000, issue_date: '2026-08-10 10:00:00', source_tank_id: 'tk-bdg', notes: 'Transferred out' });
  insertIssue({ id: 'fi-ghost', issue_no: 'FI-GHOST-1', asset_id: null, asset_code: 'GHOST-999', litres: 70, issue_date: '2026-08-10 10:00:00', source_tank_id: 'tk-bdg', target_project_id: 10 });

  // Create test users: admin, site-locked fuel_officer (BDG=10, tk-bdg), pump_operator (no fuel_reports), cost-masked viewer
  const pwHash = auth.hashPassword('SecureTest#2026!');
  const roleId = (name) => get('SELECT id FROM roles WHERE name = ?', name).id;

  run("INSERT OR IGNORE INTO users (id, username, password_hash, full_name, active, must_change_password) VALUES (1, 'sys_admin', ?, 'System Admin', 1, 0)", pwHash);
  run('UPDATE users SET password_hash = ?, active = 1, must_change_password = 0 WHERE id = 1', pwHash);
  run('INSERT OR IGNORE INTO user_roles (user_id, role_id) VALUES (1, ?)', roleId('admin'));

  run("INSERT INTO users (id, username, password_hash, full_name, project_id, bulk_tank_id, active, must_change_password) VALUES (2, 'bdg_officer', ?, 'BDG Officer', 10, 'tk-bdg', 1, 0)", pwHash);
  run('INSERT INTO user_roles (user_id, role_id) VALUES (2, ?)', roleId('fuel_officer'));

  run("INSERT INTO users (id, username, password_hash, full_name, project_id, bulk_tank_id, fuel_role, active, must_change_password) VALUES (3, 'bdg_pump', ?, 'BDG Pump Op', 10, 'tk-bdg', 'SITE_OPERATOR', 1, 0)", pwHash);
  run('INSERT INTO user_roles (user_id, role_id) VALUES (3, ?)', roleId('pump_operator'));

  run("INSERT INTO users (id, username, password_hash, full_name, active, must_change_password) VALUES (4, 'nocost_mgr', ?, 'No Cost Mgr', 1, 0)", pwHash);
  run('INSERT INTO user_roles (user_id, role_id) VALUES (4, ?)', roleId('manager'));
  run("INSERT INTO user_permissions (user_id, section, level) VALUES (4, 'fuel_prices', 'none')");

  await new Promise((resolve) => {
    server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  cookies.admin = await loginAs(get('SELECT username FROM users WHERE id = 1').username, 'SecureTest#2026!');
  cookies.bdgOfficer = await loginAs('bdg_officer', 'SecureTest#2026!');
  cookies.bdgPump = await loginAs('bdg_pump', 'SecureTest#2026!');
  cookies.noCost = await loginAs('nocost_mgr', 'SecureTest#2026!');
});

test('Core business rules: inclusion, exclusions, SLST date, site attribution, multi-site day, evidence, reconciliation', async () => {
  const qs = 'fromDate=2026-08-01&toDate=2026-08-31';
  const sum = await reqJson(`/api/fuel/working-fleet/summary?${qs}`);
  assert.equal(sum.status, 200);
  const S = sum.body.summary;
  const R = sum.body.reconciliation;

  // 6 qualifying assets: DT-01, EX-02, GE-03 (decommissioned!), CM-04, UN-05, MV-08 (NO-06 excluded!)
  assert.equal(S.uniqueAssets, 6, `Expected 6 unique assets, got ${S.uniqueAssets}`);
  assert.equal(S.totalFuelIssues, 10, `Expected 10 valid slips, got ${S.totalFuelIssues}`);
  assert.equal(S.totalLitres, 400, `Expected 400 L, got ${S.totalLitres}`);
  assert.equal(R.ok, true, `Reconciliation failed: ${JSON.stringify(R)}`);

  // Asset-days: DT-01 (2026-08-11, 2026-08-12 = 2) + EX-02(1) + GE-03(1) + CM-04(1) + UN-05(1) + MV-08(1) = 7
  assert.equal(S.totalAssetDays, 7);
  // Site-asset-days: DT-01 on 2026-08-12 has 2 sites -> 8 site-asset-days!
  assert.equal(S.totalSiteAssetDays, 8);
  assert.equal(S.unmatchedFuelAssetCount, 1); // GHOST-999
  assert.equal(S.excludedVoidedCount, 1); // FI-VOID-1
  assert.equal(S.excludedNonMachineCount, 2); // SITE-HO + TRANSFER-GAL
  assert.equal(S.excludedNonPositiveCount, 2); // 0L + -12L
  assert.equal(S.unresolvedOperatingSiteIssueCount, 1); // UN-05
  assert.equal(S.noFuelRegisteredFleetCount, 1); // NO-06 (SITE-HO excluded from fleet master)
  assert.equal(S.uniqueUnclassified, 1); // UN-05

  // Check unique assets details
  const assetsRes = await reqJson(`/api/fuel/working-fleet/assets?${qs}&pageSize=100`);
  assert.equal(assetsRes.status, 200);
  const byCode = new Map(assetsRes.body.rows.map((r) => [r.assetCode, r]));

  assert.equal(byCode.has('NO-06'), false, 'Zero-fuel asset must not appear in working list');
  assert.equal(byCode.has('SITE-HO'), false, 'SITE-HO sentinel must not appear in working list');
  assert.equal(byCode.get('GE-03').lifecycleStatus, 'decommissioned', 'Historical decommissioned asset must stay');
  assert.equal(byCode.get('EX-02').ownership, 'HIRED');
  assert.equal(byCode.get('EX-02').operationStatus, 'CONDITION-CONFLICT');
  assert.equal(byCode.get('CM-04').operationStatus, 'WORK-VERIFIED-INTERVAL');
  assert.equal(byCode.get('CM-04').classificationGroup, 'LIFTING_CONCRETE');
  assert.equal(byCode.get('GE-03').operationStatus, 'FUEL-ISSUED-ONLY');
  assert.equal(byCode.get('GE-03').classificationGroup, 'GENERATORS_POWERED');
  assert.equal(byCode.get('UN-05').hasUnresolvedSite, true);
  assert.equal(byCode.get('UN-05').classificationGroup, 'UNCLASSIFIED');

  const dt01 = byCode.get('DT-01');
  assert.equal(dt01.issueCount, 5);
  assert.equal(dt01.activeDays, 2);
  assert.equal(dt01.sitesVisited, 2);
  assert.equal(dt01.operationStatus, 'WORK-VERIFIED-SAME-DAY');
  assert.equal(dt01.firstFuelDate, '2026-08-11', '18:30 UTC on Aug 10 must normalize to SLST Aug 11');
  assert.equal(dt01.latestMeter, 10480, 'Latest meter must follow timestamp ordering');

  // Check daily row for DT-01 on 2026-08-11 (3 slips, 120L, operating=Badalgama 10, dispensing includes Galagedara Legacy Tank!)
  const dailyRes = await reqJson(`/api/fuel/working-fleet/daily?${qs}&assetSearch=DT-01&day=2026-08-11`);
  assert.equal(dailyRes.status, 200);
  assert.equal(dailyRes.body.rows.length, 1);
  const d11 = dailyRes.body.rows[0];
  assert.equal(d11.operatingProjectId, 10);
  assert.equal(d11.issueCount, 3);
  assert.equal(d11.totalLitres, 120);
  assert.equal(d11.meterReading, 10400, '08:00 reading (10400) is later than 2026-08-10 18:30 reading (10500)!');
  assert.equal(d11.sourceDiffersFromOperating, true);
  assert.match(d11.fuelSource, /Galagedara Legacy Tank/, 'Inactive historical tank name must resolve');

  // Check MV-08 sub-site attribution from asset_moves
  const mvRes = await reqJson(`/api/fuel/working-fleet/daily?${qs}&assetSearch=MV-08`);
  assert.equal(mvRes.body.rows[0].operatingProjectId, 30);
  assert.equal(mvRes.body.rows[0].operatingSiteName, 'Wadakada Crusher Zone');
  assert.equal(mvRes.body.rows[0].operatingSiteSource, 'asset_moves');

  // Check multi-site day on 2026-08-12: 2 daily site rows, company-wide distinct on date = 1
  const sdRes = await reqJson(`/api/fuel/working-fleet/daily?${qs}&view=site-day&day=2026-08-12`);
  assert.equal(sdRes.body.rows.length, 2);
  assert.equal(sdRes.body.rows[0].companyWideDistinctAssetsOnDate, 1);
  assert.equal(sdRes.body.rows[0].multiSiteAssets, 1);

  // Check No Fuel Activity reconciliation list
  const nfRes = await reqJson(`/api/fuel/working-fleet/assets?${qs}&view=no-fuel`);
  assert.equal(nfRes.status, 200);
  assert.deepEqual(nfRes.body.rows.map((r) => r.assetCode), ['NO-06']);
});

test('Security, RBAC, strict site filter, site isolation, and cost masking', async () => {
  const qs = 'fromDate=2026-08-01&toDate=2026-08-31';

  // Unauthenticated
  assert.equal((await reqJson(`/api/fuel/working-fleet/summary?${qs}`, { cookie: null })).status, 401);

  // Pump operator has fuel_reports=none -> 403
  assert.equal((await reqJson(`/api/fuel/working-fleet/summary?${qs}`, { cookie: cookies.bdgPump })).status, 403);
  assert.equal((await reqJson(`/api/fuel/working-fleet/export.xlsx?${qs}`, { cookie: cookies.bdgPump })).status, 403);

  // Invalid site filter -> 400 (never returns all sites!)
  assert.equal((await reqJson(`/api/fuel/working-fleet/summary?${qs}&projectId=BOGUS_SITE`)).status, 400);
  assert.equal((await reqJson(`/api/fuel/working-fleet/daily?${qs}&siteId=-5`)).status, 400);
  assert.equal((await reqJson(`/api/fuel/working-fleet/assets?${qs}&projectId=site:9999`)).status, 400);

  // Site-scoped fuel officer (BDG=10, tk-bdg) CANNOT pass Galagedara (21)
  assert.equal((await reqJson(`/api/fuel/working-fleet/summary?${qs}&projectId=21`, { cookie: cookies.bdgOfficer })).status, 403);
  assert.equal((await reqJson(`/api/fuel/working-fleet/export.xlsx?${qs}&projectId=21`, { cookie: cookies.bdgOfficer })).status, 403);

  // Site-scoped fuel officer default view ONLY sees tk-bdg issues (fi-2, fi-3, fi-4, fi-7 = 135L)
  const bdgSum = await reqJson(`/api/fuel/working-fleet/summary?${qs}`, { cookie: cookies.bdgOfficer });
  assert.equal(bdgSum.status, 200);
  assert.equal(bdgSum.body.summary.totalLitres, 135);
  assert.equal(bdgSum.body.summary.uniqueAssets, 2); // DT-01 + GE-03

  // Cost-masked user receives costVisible=false and null cost fields
  const ncSum = await reqJson(`/api/fuel/working-fleet/summary?${qs}`, { cookie: cookies.noCost });
  assert.equal(ncSum.status, 200);
  assert.equal(ncSum.body.summary.costVisible, false);
  assert.equal(ncSum.body.summary.totalCostLkr, null);
  const ncAssets = await reqJson(`/api/fuel/working-fleet/assets?${qs}`, { cookie: cookies.noCost });
  assert.ok(ncAssets.body.rows.every((r) => r.totalCostLkr === null));
});

test('11-sheet Excel workbook reconciliation and paginated print HTML output', async () => {
  const qs = 'fromDate=2026-08-01&toDate=2026-08-31';

  const xlsxRes = await reqRaw(`/api/fuel/working-fleet/export.xlsx?${qs}`);
  assert.equal(xlsxRes.status, 200);
  assert.match(xlsxRes.headers.get('content-type'), /spreadsheetml\.sheet/);
  assert.ok(xlsxRes.headers.get('x-report-run-id'));

  const buf = Buffer.from(await xlsxRes.arrayBuffer());
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  assert.equal(wb.worksheets.length, 11, 'Workbook must contain exactly 11 sheets');
  // Sheet 11 (Source Fuel Issues): 4 header/meta rows + 10 data rows + 1 total row = 15
  const s11 = wb.getWorksheet('11. Source Fuel Issues');
  assert.equal(s11.getCell('J15').value.result, 400);
  // Sheet 2 (Unique Working Fleet): 4 header rows + 6 assets + 1 total row = 11
  const s2 = wb.getWorksheet('2. Unique Working Fleet');
  assert.equal(s2.getCell('N11').value.result, 400);
  // Sheet 3 (Daily Asset-Site Register): 4 header rows + 8 daily rows + 1 total row = 13
  const s3 = wb.getWorksheet('3. Daily Asset-Site Register');
  assert.equal(s3.getCell('N13').value.result, 400);

  // Verify cost masking in Excel too
  const ncXlsx = await reqRaw(`/api/fuel/working-fleet/export.xlsx?${qs}`, { cookie: cookies.noCost });
  assert.equal(ncXlsx.status, 200);
  const ncWb = new ExcelJS.Workbook();
  await ncWb.xlsx.load(Buffer.from(await ncXlsx.arrayBuffer()));
  assert.equal(ncWb.getWorksheet('11. Source Fuel Issues').getCell('L5').value, 'Restricted');

  // Verify print.html
  const printRes = await reqRaw(`/api/fuel/working-fleet/print.html?${qs}`);
  assert.equal(printRes.status, 200);
  assert.match(printRes.headers.get('content-type'), /text\/html/);
  const html = await printRes.text();
  assert.match(html, /RECONCILED/);
  assert.match(html, /Badalgama Plant/);
  assert.match(html, /WORK-VERIFIED-SAME-DAY/);
  assert.match(html, /WORK-VERIFIED-INTERVAL/);
  assert.match(html, /CONDITION-CONFLICT/);
  assert.match(html, /SITE-UNRESOLVED/);
  assert.match(html, /4b\. Day-Wise Site Activity Summary/);
});

test('No 300-row cap: >305 working assets paginate on screen and export completely to Excel', async () => {
  for (let i = 1; i <= 310; i++) {
    const aid = 2000 + i;
    const code = `BLK-${String(i).padStart(3, '0')}`;
    run(`
      INSERT INTO assets (id, code, code_norm, ec_code, type, asset_class, ownership, status, meter_type, in_register, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'Dump Truck', 'vehicle', 'OWNED', 'active', 'KM', 1, datetime('now'), datetime('now'))
    `, aid, code, code.replace('-', ''), code);
    run(`
      INSERT INTO fuel_issues (id, issue_no, asset_id, asset_code, vehicle_ref, fuel_type, litres, fuel_price_cents, total_cost_cents, issue_date, source_tank_id, target_project_id, is_voided, voided)
      VALUES (?, ?, ?, ?, ?, 'AUTO_DIESEL', 10, 38500, 385000, '2026-09-15 06:00:00', 'tk-bdg', 10, 0, 0)
    `, `fi-blk-${i}`, `FI-BLK-${i}`, aid, code, code);
  }

  const page1 = await reqJson('/api/fuel/working-fleet/assets?fromDate=2026-09-01&toDate=2026-09-30&page=1&pageSize=50');
  assert.equal(page1.status, 200);
  assert.equal(page1.body.rows.length, 50);
  assert.equal(page1.body.pagination.total, 310);
  assert.equal(page1.body.pagination.totalPages, 7);

  const xlsxRes = await reqRaw('/api/fuel/working-fleet/export.xlsx?fromDate=2026-09-01&toDate=2026-09-30');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(Buffer.from(await xlsxRes.arrayBuffer()));
  const s2 = wb.getWorksheet('2. Unique Working Fleet');
  assert.equal(s2.getCell('N315').value.result, 3100, 'All 310 assets (3,100 L) must export without 300-row cap');
});

test('PostgreSQL repository parity check with async mock repo', async () => {
  const seenSql = [];
  const mockRepo = {
    client: 'postgres',
    fuelScope: {
      getFuelScope: async () => ({ isAdmin: true, isGlobal: true, scoped: false, unassigned: false, projectId: null, allowedTankIds: null }),
    },
    get: async (sql) => {
      seenSql.push(sql);
      if (/to_regclass/i.test(sql)) return { tbl: null }; // simulate site_repair_entries absent in PG
      if (/MAX\(COALESCE/i.test(sql)) return { ts: '2026-08-15 00:00:00' };
      return null;
    },
    all: async (sql) => {
      seenSql.push(sql);
      if (/FROM fuel_issues fi/i.test(sql)) {
        return [{
          id: 'pg-fi-1',
          issue_no: 'PG-001',
          asset_id: 1,
          asset_code: 'DT-99',
          vehicle_ref: 'DT-99',
          fuel_type: 'AUTO_DIESEL',
          litres: '50.000000',
          fuel_price_cents: '38500',
          total_cost_cents: '1925000',
          meter_reading: '1234',
          meter_type: 'KM',
          issue_date: '2026-08-10',
          source_tank_id: 'tk-1',
          target_project_id: 10,
          is_voided: false,
          voided: false,
        }];
      }
      if (/FROM assets/i.test(sql)) {
        return [{ id: '1', code: 'DT-99', ec_code: 'DT-99', registration: 'LP-99', type: 'Dump Truck', asset_class: 'vehicle', ownership: 'OWNED', status: 'active' }];
      }
      if (/FROM projects/i.test(sql)) return [{ id: '10', code: 'BDG', name: 'Badalgama Plant', active: true }];
      if (/FROM fuel_tanks/i.test(sql)) return [{ id: 'tk-1', code: 'TK-1', name: 'BDG Tank', project_id: '10', active: false }];
      if (/FROM fuel_daily_conditions/i.test(sql)) return [{ asset_id: '1', condition_date: '2026-08-10', working_status: 'WORKING' }];
      return [];
    },
  };

  const ds = await workingFleetPg.buildWorkingFleetReportPg(
    mockRepo,
    { id: 1, username: 'admin', roles: ['admin'] },
    { fromDate: '2026-08-01', toDate: '2026-08-31' }
  );
  assert.equal(ds.summary.uniqueAssets, 1);
  assert.equal(ds.summary.totalLitres, 50);
  assert.equal(ds.uniqueAssets[0].operationStatus, 'WORK-VERIFIED-SAME-DAY');
  assert.equal(ds.reconciliation.ok, true);
  assert.ok(seenSql.some((s) => /to_regclass/i.test(s)));
  assert.ok(!seenSql.some((s) => /FROM site_repair_entries/i.test(s)), 'Should skip site_repair_entries cleanly when absent in PG');
});

test('Core SLST and pure helper sanity checks', () => {
  assert.equal(workingFleetCore.slstDate10('2026-08-10 18:29:59'), '2026-08-10');
  assert.equal(workingFleetCore.slstDate10('2026-08-10 18:30:00'), '2026-08-11');
  assert.equal(workingFleetCore.slstDate10('2026-08-10T23:00:00Z'), '2026-08-11');
  assert.equal(workingFleetCore.isNonMachineFuelRow({ asset_code: 'SITE-HO', litres: 100 }, null).nonMachine, true);
  assert.equal(workingFleetCore.isNonMachineFuelRow({ asset_code: 'EX-10', litres: 100 }, { type: 'Excavator' }).nonMachine, false);
});

test.after(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
});
