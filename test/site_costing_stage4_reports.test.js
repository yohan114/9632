'use strict';

/**
 * Stage 4 Automated Verification Suite — Site-Strict Final Report Generator
 * (Manual & Year-End Printable HTML, Server-Side PDF, and 11-Sheet Excel `.xlsx`)
 *
 * Verifies:
 *   1. Empty Site Alpha (0 current vehicles, transferred-out historical vehicles + site overhead)
 *      reconciles to Rs 0.00 across Sections 1–4 in JSON, Print HTML, PDF, and 11-sheet Excel.
 *   2. 1-Vehicle Site Beta has ZERO cross-site cost leak from earlier months at Alpha.
 *   3. All-Sites `group_by=project` Year-End report reconciles to Rs 0.00 across multi-site vehicles,
 *      flags Empty Site (Historical), and keeps the Executive Waterfall exact (`B12 - B13 - B14 = B15`).
 *   4. Zero-Activity Site Delta & Invalid Site (`project_id=INVALID_XYZ` / `site_id=INVALID_XYZ`)
 *      return explicit Rs 0.00 totals, 0 vehicles, valid HTML, and valid 11-sheet Excel (never fallback).
 *   5. Single-Vehicle Site-Sliced Final Report (`asset_ids=101&project_id=10`) slices itemized ledgers strictly.
 *   6. Non-all-sites user scoping & strict CSP compliance on Print HTML.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ExcelJS = require('exceljs');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-site-s4-'));
process.env.NODE_ENV = 'test';
process.env.MULTIDB = '0';
process.env.DB_PATH = path.join(tmpDir, 'wo.db');
process.env.HYDRAULIC_ENABLED = '1';
process.env.HYDRAULIC_DB = path.join(tmpDir, 'hydraulic.db');
process.env.HYDRAULIC_LABOUR_BILL_KEY_PATH = path.join(tmpDir, 'hyd-lb.key');
process.env.BACKUP_DIR = path.join(tmpDir, 'backups');
process.env.UPLOAD_DIR = path.join(tmpDir, 'uploads');
process.env.CEYPETCO_SYNC_ENABLED = '0';

const w1Db = require('../src/db');
const auth = require('../src/lib/auth');
const permissions = require('../src/lib/permissions');
const capabilities = require('../src/lib/capabilities');
const pdfGen = require('../src/lib/pdf_generator');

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
const hydraulic = app.hydraulic;
const migration082 = require('../src/migrate/082_cost_teardown_sections_and_indexes');
const migration083 = require('../src/migrate/083_cost_teardown_fleet_role');
const migration085 = require('../src/migrate/085_historical_site_attribution');

let server;
let baseUrl;
let adminCookie;
let betaUserCookie;

function createUser(username, password, roleNames, storeLocationId = null) {
  const hash = auth.hashPassword(password);
  const info = w1Db.run(
    'INSERT INTO users (username, full_name, password_hash, active, must_change_password) VALUES (?, ?, ?, 1, 0)',
    username, `${username} User`, hash
  );
  const uid = Number(info.lastInsertRowid);
  for (const rName of roleNames) {
    const role = w1Db.get('SELECT id FROM roles WHERE name = ?', rName);
    w1Db.run('INSERT OR IGNORE INTO user_roles (user_id, role_id) VALUES (?, ?)', uid, role.id);
  }
  if (storeLocationId) {
    w1Db.run(
      'INSERT OR IGNORE INTO store_location_access (user_id, store_location_id, can_view) VALUES (?, ?, 1)',
      uid, storeLocationId
    );
  }
  return uid;
}

async function loginAs(username, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  assert.equal(res.status, 200, `Login failed for ${username}`);
  return (res.headers.get('set-cookie') || '').split(';')[0];
}

async function reqRaw(urlPath, cookie = adminCookie) {
  const headers = cookie ? { Cookie: cookie } : {};
  const res = await fetch(`${baseUrl}${urlPath}`, { method: 'GET', headers });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, buf, text: buf.toString('utf8') };
}

test('Setup: seed Empty Site Alpha, 1-Vehicle Site Beta, Zero-Activity Site Delta & multi-site vehicles', async () => {
  await hydraulic.init({ backup: false, startSchedulers: false, log: () => {} });
  migration085.runMigration(w1Db.rawDb, { hydraulicDb: hydraulic.connection._db });

  w1Db.run("INSERT OR IGNORE INTO workshops (id, code, name, is_default, active) VALUES (1, 'CW', 'Central Workshop', 1, 1)");
  w1Db.run("INSERT OR REPLACE INTO projects (id, code, name, name_norm, active) VALUES (10, 'ALP', 'Site Alpha (Empty Now)', 'site alpha empty now', 1)");
  w1Db.run("INSERT OR REPLACE INTO projects (id, code, name, name_norm, active) VALUES (20, 'BET', 'Site Beta (1-Vehicle)', 'site beta 1 vehicle', 1)");
  w1Db.run("INSERT OR REPLACE INTO projects (id, code, name, name_norm, active) VALUES (30, 'GAM', 'Site Gamma (Active)', 'site gamma active', 1)");
  w1Db.run("INSERT OR REPLACE INTO projects (id, code, name, name_norm, active) VALUES (40, 'DEL', 'Site Delta (Zero Activity)', 'site delta zero activity', 1)");

  // Vehicles:
  //   101 (DT-ALPHA): worked at Alpha Jan-Mar, transferred to Beta Apr onward -> currently at Beta (only vehicle at Beta!)
  //   102 (EX-IDLE):  worked at Alpha Jan-Mar (Idle cost drain at Alpha), transferred to Gamma Apr onward -> currently at Gamma
  //   103 (GR-GAMMA): always at Gamma
  w1Db.run(`
    INSERT INTO assets (id, code, code_norm, ec_code, registration, brand, type, asset_class, home_project_id, current_project_id, status, in_register)
    VALUES
      (101, 'DT-ALPHA', 'DTALPHA', 'DT-ALPHA', 'WP-1010', 'HINO', 'Dump Truck', 'plant', 10, 20, 'active', 1),
      (102, 'EX-IDLE', 'EXIDLE', 'EX-IDLE', 'EX-102', 'CAT', 'Excavator', 'plant', 10, 30, 'active', 1),
      (103, 'GR-GAMMA', 'GRGAMMA', 'GR-GAMMA', 'GR-103', 'KOMATSU', 'Motor Grader', 'plant', 30, 30, 'active', 1)
  `);
  migration082.runMigration(w1Db.rawDb);
  migration083.runMigration(w1Db.rawDb, { forceReseed: true });

  // Site Alpha (10) transactions in Q1 2026 (0 current vehicles today!):
  //   - DT-ALPHA: Job Card General 25,000, Service 12,000, Hose 8,000, Hiring Rev 150,000, Fuel 40,000 (100L)
  //   - EX-IDLE:  Job Card General 15,000, Tyre 10,000 (0 Hiring Rev -> Idle Cost Drain = 25,000), Fuel 7,000 (20L)
  //   - Site Alpha Overhead (asset_id NULL): Job Card General 5,000
  //   => Alpha Totals: Gen=45,000, Hose=8,000, Svc=12,000, Other=10,000 => Total Maint=75,000; Rev=150,000;
  //      Active Net = 150,000 - 45,000 = 105,000; Idle Drain = 25,000; Unalloc = 5,000; Overall Net = 75,000; Separate Fuel = 47,000 (120L)
  //
  // Site Beta (20) transactions in Apr 2026 (1 current vehicle = DT-ALPHA):
  //   - DT-ALPHA: Job Card General 18,000, Service 6,000, Hiring Rev 200,000, Fuel 35,000 (100L)
  //   => Beta Totals: Gen=18,000, Hose=0, Svc=6,000, Other=0 => Total Maint=24,000; Rev=200,000; Overall Net=176,000; Fuel=35,000
  //
  // Site Gamma (30) transactions in Apr 2026:
  //   - GR-GAMMA: Job Card General 20,000, Hiring Rev 300,000, Fuel 50,000 (150L)
  w1Db.run(`
    INSERT INTO job_cards (id, job_no, asset_id, project_id, project_id_source, workshop_id, type, status, description, requested_at, completed_at, labour_cost, material_cost, oil_cost, general_cost, external_cost, other_cost, total_cost)
    VALUES
      (1, '2026/2/R/001', 101, 10, 'manual', 1, 'repair', 'CLOSED', 'Alpha DT brake job', '2026-02-10', '2026-02-12', 10000, 15000, 0, 0, 0, 0, 25000),
      (2, '2026/2/R/002', 102, 10, 'manual', 1, 'repair', 'CLOSED', 'Alpha EX bucket repair', '2026-02-14', '2026-02-15', 5000, 10000, 0, 0, 0, 0, 15000),
      (3, '2026/2/R/003', NULL, 10, 'manual', 1, 'repair', 'CLOSED', 'Alpha site generator shed overhead', '2026-02-20', '2026-02-21', 5000, 0, 0, 0, 0, 0, 5000),
      (4, '2026/4/R/004', 101, 20, 'manual', 1, 'repair', 'CLOSED', 'Beta DT suspension repair', '2026-04-10', '2026-04-12', 8000, 10000, 0, 0, 0, 0, 18000),
      (5, '2026/4/R/005', 103, 30, 'manual', 1, 'repair', 'CLOSED', 'Gamma grader blade', '2026-04-14', '2026-04-16', 5000, 15000, 0, 0, 0, 0, 20000)
  `);

  w1Db.run(`
    INSERT INTO service_jobs (id, asset_id, project_id, project_id_source, service_date, service_type, parts_subtotal, labour_charge, sundry_amount, grand_total, workshop_id, status)
    VALUES
      (201, 101, 10, 'manual', '2026-02-18', '500 Hr PM', 10000, 2000, 0, 12000, 1, 'ACTIVE'),
      (202, 101, 20, 'manual', '2026-04-18', 'Oil & Filter', 5000, 1000, 0, 6000, 1, 'ACTIVE')
  `);
  w1Db.run("INSERT INTO service_oils (service_id, oil_name, qty, price) VALUES (201, '15W40', 20, 7000)");
  w1Db.run("INSERT INTO service_filters (service_id, filter_no, filter_no_norm, qty, price) VALUES (201, 'LF-1', 'LF1', 2, 1500)");
  w1Db.run("INSERT INTO service_oils (service_id, oil_name, qty, price) VALUES (202, '15W40', 15, 5000)");

  w1Db.run("INSERT INTO tyre_battery_prices (kind, category_norm, category, unit_price) VALUES ('tyre', 'TYRE1', 'TYRE1', 10000)");
  w1Db.run("INSERT INTO tyre_battery_issues (kind, issue_date, vehicle, asset_id, project_id, project_id_source, qty, category, category_norm, unit_price) VALUES ('tyre', '2026-02-22', 'EX-IDLE', 102, 10, 'manual', 1, 'TYRE1', 'TYRE1', 10000)");

  // Hydraulic hose invoice for DT-ALPHA at Site Alpha (W1ProjectID = 10)
  const hdb = hydraulic.connection._db;
  const intCust = hdb.prepare("SELECT CustomerID FROM Customers WHERE Kind = 'internal' LIMIT 1").get()
    || { CustomerID: Number(hdb.prepare("INSERT INTO Customers (Name, Kind, Active) VALUES ('Internal', 'internal', 1)").run().lastInsertRowid) };
  const m101 = Number(hdb.prepare("INSERT INTO Machines (Code, Name, Kind, CustomerID, Active, W1AssetID, LinkStatus) VALUES ('M-DT-A', 'DT-ALPHA', 'internal', ?, 1, 101, 'auto')").run(intCust.CustomerID).lastInsertRowid);
  const invA = Number(hdb.prepare(`
    INSERT INTO Invoices (InvoiceNo, InvoiceDate, BilledToName, SubTotal, GrandTotal, Status, CustomerID, MachineID, IsInternal, W1CostStatus, W1CostBasisAmount, W1ProjectID, W1ProjectSource)
    VALUES ('INV/2026/02/001', '2026-02-25', 'DT-ALPHA', 8000, 8000, 'Finalized', ?, ?, 1, 'INCLUDE_OUR_COST', 8000, 10, 'manual')
  `).run(intCust.CustomerID, m101).lastInsertRowid);
  hdb.prepare("INSERT INTO InvoiceItems (InvoiceID, ItemDescription, Unit, Qty, Rate, Amount, UnitCostAtBilling, MarketBillRate) VALUES (?, '3/4 Hose', 'nos', 1, 8000, 8000, 8000, 10000)").run(invA);

  // Fuel issues with site tanks
  w1Db.run("INSERT INTO fuel_tanks (id, code, name, project_id, fuel_type, current_litres) VALUES ('tk-10', 'TK10', 'Alpha Bowser', 10, 'AUTO_DIESEL', 5000)");
  w1Db.run("INSERT INTO fuel_tanks (id, code, name, project_id, fuel_type, current_litres) VALUES ('tk-20', 'TK20', 'Beta Bowser', 20, 'AUTO_DIESEL', 5000)");
  w1Db.run("INSERT INTO fuel_tanks (id, code, name, project_id, fuel_type, current_litres) VALUES ('tk-30', 'TK30', 'Gamma Bowser', 30, 'AUTO_DIESEL', 5000)");
  w1Db.run(`
    INSERT INTO fuel_issues (id, issue_no, asset_id, asset_code, vehicle_ref, source_tank_id, project_id, fuel_type, litres, meter_reading, fuel_price_cents, total_cost_cents, issue_date, is_voided, voided)
    VALUES
      ('f-a1', 'FI-A1', 101, 'DT-ALPHA', 'DT-ALPHA', 'tk-10', 10, 'AUTO_DIESEL', 100, 1000, 40000, 4000000, '2026-02-15 08:00:00', 0, 0),
      ('f-a2', 'FI-A2', 102, 'EX-IDLE', 'EX-IDLE', 'tk-10', 10, 'AUTO_DIESEL', 20, 500, 35000, 700000, '2026-02-16 08:00:00', 0, 0),
      ('f-b1', 'FI-B1', 101, 'DT-ALPHA', 'DT-ALPHA', 'tk-20', 20, 'AUTO_DIESEL', 100, 1500, 35000, 3500000, '2026-04-15 08:00:00', 0, 0),
      ('f-g1', 'FI-G1', 103, 'GR-GAMMA', 'GR-GAMMA', 'tk-30', 30, 'AUTO_DIESEL', 150, 2000, 33333, 5000000, '2026-04-16 08:00:00', 0, 0)
  `);

  // Hiring Revenue bills
  w1Db.run(`
    INSERT INTO fleet_bills (
      id, invoice_number, year, month, period_key, period_start, period_end,
      asset_id, asset_code, project_id, project_name, billing_mode, rate_basis,
      rate_cents, actual_units, minimum_units, billable_units,
      rental_amount_cents, fuel_litres, fuel_cost_cents, breakdown_days, breakdown_deduct_cents,
      subtotal_cents, sscl_rate, sscl_cents, vat_rate, vat_cents, grand_total_cents, status
    ) VALUES
      ('b-a1', 'HB-ALP-01', 2026, 2, '2026-02', '2026-02-01', '2026-02-28',
       101, 'DT-ALPHA', 10, 'Site Alpha (Empty Now)', 'DRY', 'MONTHLY',
       15000000, 1, 1, 1, 15000000, 0, 0, 0, 0, 15000000, 0, 0, 0, 0, 15000000, 'ISSUED'),
      ('b-b1', 'HB-BET-01', 2026, 4, '2026-04', '2026-04-01', '2026-04-30',
       101, 'DT-ALPHA', 20, 'Site Beta (1-Vehicle)', 'DRY', 'MONTHLY',
       20000000, 1, 1, 1, 20000000, 0, 0, 0, 0, 20000000, 0, 0, 0, 0, 20000000, 'ISSUED'),
      ('b-g1', 'HB-GAM-01', 2026, 4, '2026-04', '2026-04-01', '2026-04-30',
       103, 'GR-GAMMA', 30, 'Site Gamma (Active)', 'DRY', 'MONTHLY',
       30000000, 1, 1, 1, 30000000, 0, 0, 0, 0, 30000000, 0, 0, 0, 0, 30000000, 'ISSUED')
  `);

  const betaStoreId = Number(w1Db.run(
    "INSERT INTO store_locations (code, name, store_type, project_id, active) VALUES ('BETA-ST', 'Site Beta Store', 'SITE_STORE', 20, 1)"
  ).lastInsertRowid);

  createUser('s4admin', 'Pass1234!', ['admin']);
  createUser('s4beta', 'Pass1234!', ['viewer'], betaStoreId);

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  adminCookie = await loginAs('s4admin', 'Pass1234!');
  betaUserCookie = await loginAs('s4beta', 'Pass1234!');
});

test('1. Empty Site Alpha Year-End Report: full historical recovery, site overhead reconciliation, HTML banner, 11-sheet Excel & PDF', async () => {
  // JSON Preview
  const rJson = await reqRaw('/api/reports/teardown/final-report?report_type=year_end&year=2026&project_id=10&include_part_c_items=1');
  assert.equal(rJson.status, 200);
  const data = JSON.parse(rJson.text);

  assert.equal(data.reconciliation.check.is_exact, true, 'Empty Site Alpha with overhead must reconcile to Rs 0.00 across all 4 sections');
  assert.equal(data.meta.site_context.is_empty_site_currently, true);
  assert.equal(data.meta.site_context.has_historical_costs, true);
  assert.equal(data.meta.site_context.current_vehicle_count, 0);
  assert.equal(data.meta.site_context.historical_vehicle_count, 2);
  assert.equal(data.stats.transferred_out_vehicles_count, 2);
  assert.equal(data.stats.current_vehicles_count, 0);

  const t = data.executive.totals;
  const sp = data.executive.financial_split;
  assert.equal(t.general_repair_cost, 45000);
  assert.equal(t.hose_repair_cost, 8000);
  assert.equal(t.service_cost, 12000);
  assert.equal(t.other_maintenance_cost, 10000);
  assert.equal(t.total_maintenance_cost, 75000);
  assert.equal(t.hiring_revenue, 150000);
  assert.equal(t.net_profit_excl_fuel, 75000);
  assert.equal(t.fuel_cost, 47000);
  assert.equal(sp.active_fleet_net_profit, 105000);
  assert.equal(sp.idle_repair_drain, 25000);
  assert.equal(sp.unallocated_maintenance_cost, 5000);
  assert.equal(sp.overall_net_excl_fuel, 75000);

  // Every Part 4 vehicle must be marked transferred out (except UNALLOCATED site overhead)
  const dtRow = data.part_4_details.find((v) => v.code === 'DT-ALPHA');
  assert.ok(dtRow);
  assert.equal(dtRow.is_transferred_out, true);
  assert.equal(dtRow.current_project_name, 'Site Beta (1-Vehicle)');
  assert.equal(dtRow.general_repairs.length, 1);
  assert.equal(dtRow.general_repairs[0].project_name, 'Site Alpha (Empty Now)');
  assert.equal(dtRow.service_records.length, 1);
  assert.equal(dtRow.service_records[0].total_cost, 12000);
  assert.equal(dtRow.hose_repairs.length, 1);
  assert.equal(dtRow.hose_repairs[0].effective_cost, 8000);

  // Printable HTML — Empty Site Banner, Transferred Out badges, Site columns, 100% CSP-clean
  const rHtml = await reqRaw('/api/reports/teardown/final-report/print.html?report_type=year_end&year=2026&project_id=10');
  assert.equal(rHtml.status, 200);
  assert.match(rHtml.text, /EMPTY SITE TODAY \(0 CURRENT VEHICLES\)/);
  assert.match(rHtml.text, /Site Alpha \(Empty Now\)/);
  assert.match(rHtml.text, /Transferred Out/);
  assert.match(rHtml.text, /Site Beta \(1-Vehicle\)/);
  assert.match(rHtml.text, /Site Attribution Rule:/);
  assert.equal(/[\s"'`]on[a-z]+=["'`$\\]/.test(rHtml.text), false, 'Print HTML must be CSP-clean');
  assert.equal(/javascript:/i.test(rHtml.text), false);
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(rHtml.text), false);

  // Multi-Sheet Excel (.xlsx) — All 11 sheets, exact formulas, Site Status & Attributed Site columns
  const rXlsx = await reqRaw('/api/reports/teardown/final-report.xlsx?report_type=year_end&year=2026&project_id=10');
  assert.equal(rXlsx.status, 200);
  assert.match(rXlsx.headers.get('content-disposition') || '', /Cost-Teardown-YearEnd-FY2026-Site10\.xlsx/);

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(rXlsx.buf);
  assert.equal(wb.worksheets.length, 11);

  const wsExec = wb.getWorksheet('1. Executive & Trend');
  assert.equal(wsExec.getCell('B6').value.result, 45000);  // General
  assert.equal(wsExec.getCell('B7').value.result, 8000);   // Hose
  assert.equal(wsExec.getCell('B8').value.result, 12000);  // Service
  assert.equal(wsExec.getCell('B9').value.result, 10000);  // Other
  assert.equal(wsExec.getCell('B10').value.result, 75000); // Total Maint
  assert.equal(wsExec.getCell('B11').value.result, 150000); // Hiring Rev
  assert.equal(wsExec.getCell('B12').value.result, 105000); // Active Net
  assert.equal(wsExec.getCell('B13').value.result, 25000);  // Idle Drain
  assert.equal(wsExec.getCell('B14').value, 5000);          // Unallocated Site Overhead
  assert.equal(wsExec.getCell('B15').value.result, 75000);  // Overall Net Excl. Fuel
  assert.equal(wsExec.getCell('B16').value.result, 47000);  // Separate Fuel
  assert.match(String(wsExec.getCell('A18').value), /EMPTY SITE TODAY/);

  const ws3A = wb.getWorksheet('3A. Active Vehicles');
  assert.equal(ws3A.getCell('Q4').value, 'Site Status');
  assert.equal(ws3A.getCell('R4').value, 'Current Assigned Site');
  assert.equal(ws3A.getCell('Q6').value, 'Transferred Out / Historical');
  assert.equal(ws3A.getCell('R6').value, 'Site Beta (1-Vehicle)');

  const ws3B = wb.getWorksheet('3B. Idle Cost-Drain Vehicles');
  assert.equal(ws3B.getCell('P5').value, 'Transferred Out / Historical');
  assert.equal(ws3B.getCell('Q5').value, 'Site Gamma (Active)');

  const ws4A = wb.getWorksheet('4A. General Repairs Detail');
  assert.equal(ws4A.getCell('O4').value, 'Attributed Site');
  assert.equal(ws4A.getCell('O5').value, 'Site Alpha (Empty Now)');

  const ws4C = wb.getWorksheet('4C. Service Records Detail');
  assert.equal(ws4C.getCell('R4').value, 'Attributed Site');
  assert.equal(ws4C.getCell('R5').value, 'Site Alpha (Empty Now)');
  assert.equal(ws4C.getCell('Q6').value.result, 12000);

  const ws5A = wb.getWorksheet('5A. Separate Fuel Log');
  assert.equal(ws5A.getCell('O5').value, 'Site Alpha (Empty Now)');

  const ws5B = wb.getWorksheet('5B. Reconciliation & Audit');
  for (let row = 6; row <= 12; row++) {
    assert.equal(ws5B.getCell(`E${row}`).value.result || 0, 0, `Row ${row} variance must be 0`);
  }

  // Server-Side PDF
  const rPdf = await reqRaw('/api/reports/teardown/final-report.pdf?report_type=year_end&year=2026&project_id=10');
  assert.equal(rPdf.status, 200);
  if (pdfGen.findBrowserPath()) {
    assert.equal(rPdf.buf.subarray(0, 5).toString('ascii'), '%PDF-');
  }
});

test('2. 1-Vehicle Site Beta Report: zero leak from Alpha Q1 history & Current at Site status', async () => {
  const r = await reqRaw('/api/reports/teardown/final-report?report_type=year_end&year=2026&project_id=20&include_part_c_items=1');
  assert.equal(r.status, 200);
  const data = JSON.parse(r.text);

  assert.equal(data.reconciliation.check.is_exact, true);
  assert.equal(data.stats.vehicles_count, 1);
  assert.equal(data.stats.current_vehicles_count, 1);
  assert.equal(data.stats.transferred_out_vehicles_count, 0);
  assert.equal(data.executive.totals.general_repair_cost, 18000);
  assert.equal(data.executive.totals.hose_repair_cost, 0);
  assert.equal(data.executive.totals.service_cost, 6000);
  assert.equal(data.executive.totals.total_maintenance_cost, 24000);
  assert.equal(data.executive.totals.hiring_revenue, 200000);
  assert.equal(data.executive.totals.net_profit_excl_fuel, 176000);
  assert.equal(data.executive.totals.fuel_cost, 35000);
  assert.equal(data.part_4_details[0].is_transferred_out, false);
  assert.equal(data.part_4_details[0].site_assignment_status, 'CURRENT');
});

test('3. All-Sites group_by=project Year-End Report: exact reconciliation, Empty Site (Historical) column & Multi-Site badge', async () => {
  const r = await reqRaw('/api/reports/teardown/final-report?report_type=year_end&year=2026&group_by=project&include_part_c_items=1');
  assert.equal(r.status, 200);
  const data = JSON.parse(r.text);
  assert.equal(data.reconciliation.check.is_exact, true, 'All-Sites group_by=project must reconcile to Rs 0.00');

  // Grand Totals across Alpha + Beta + Gamma:
  //   Maint = 75k + 24k + 20k = 119,000; Rev = 150k + 200k + 300k = 650,000; Net = 531,000; Fuel = 47k + 35k + 50k = 132,000
  assert.equal(data.executive.totals.total_maintenance_cost, 119000);
  assert.equal(data.executive.totals.hiring_revenue, 650000);
  assert.equal(data.executive.totals.net_profit_excl_fuel, 531000);
  assert.equal(data.executive.totals.fuel_cost, 132000);

  const rXlsx = await reqRaw('/api/reports/teardown/final-report.xlsx?report_type=year_end&year=2026&group_by=project');
  assert.equal(rXlsx.status, 200);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(rXlsx.buf);
  const ws2 = wb.getWorksheet('2. Section Summary');
  const siteStatuses = [];
  for (let rIdx = 5; rIdx <= 10; rIdx++) {
    const nm = ws2.getCell(`C${rIdx}`).value;
    if (nm === 'GRAND TOTAL') break;
    siteStatuses.push({ name: nm, cur: ws2.getCell(`R${rIdx}`).value, hist: ws2.getCell(`S${rIdx}`).value, status: ws2.getCell(`T${rIdx}`).value });
  }
  const alphaRow = siteStatuses.find((x) => String(x.name).includes('Site Alpha'));
  assert.ok(alphaRow, 'Site Alpha must appear in Section 2 Site Summary');
  assert.equal(alphaRow.cur, 0);
  assert.equal(alphaRow.hist, 2);
  assert.equal(alphaRow.status, 'Empty Site (Historical)');

  // Verify Sheet 1 Waterfall formula links to 3A & 3B and reconciles to exact 531,000
  const wsExec = wb.getWorksheet('1. Executive & Trend');
  assert.equal(wsExec.getCell('B15').value.result, 531000);
  const ws5B = wb.getWorksheet('5B. Reconciliation & Audit');
  assert.equal(ws5B.getCell('E12').value.result || 0, 0);
});

test('4. Zero-Activity Site Delta & Invalid Site Guardrails return explicit Rs 0.00 across JSON, HTML & Excel', async () => {
  // Zero-Activity Site Delta (id=40)
  const rDelta = await reqRaw('/api/reports/teardown/final-report?report_type=year_end&year=2026&project_id=40');
  assert.equal(rDelta.status, 200);
  const dBody = JSON.parse(rDelta.text);
  assert.equal(dBody.reconciliation.check.is_exact, true);
  assert.equal(dBody.stats.vehicles_count, 0);
  assert.equal(dBody.executive.totals.total_maintenance_cost, 0);
  assert.equal(dBody.executive.totals.hiring_revenue, 0);
  assert.equal(dBody.executive.totals.fuel_cost, 0);

  // Invalid site via BOTH project_id and site_id query keys
  for (const qs of ['project_id=INVALID_XYZ', 'site_id=NOT_A_SITE']) {
    const rInv = await reqRaw(`/api/reports/teardown/final-report?report_type=year_end&year=2026&${qs}`);
    assert.equal(rInv.status, 200);
    const inv = JSON.parse(rInv.text);
    assert.equal(inv.meta.site_context.invalid, true);
    assert.equal(inv.stats.vehicles_count, 0);
    assert.equal(inv.executive.totals.total_maintenance_cost, 0);
    assert.equal(inv.executive.totals.hiring_revenue, 0);
    assert.equal(inv.reconciliation.check.is_exact, true);
  }

  const rInvHtml = await reqRaw('/api/reports/teardown/final-report/print.html?report_type=year_end&year=2026&project_id=INVALID_XYZ');
  assert.equal(rInvHtml.status, 200);
  assert.match(rInvHtml.text, /INVALID SITE FILTER/);

  const rInvXlsx = await reqRaw('/api/reports/teardown/final-report.xlsx?report_type=year_end&year=2026&project_id=INVALID_XYZ');
  assert.equal(rInvXlsx.status, 200);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(rInvXlsx.buf);
  assert.equal(wb.worksheets.length, 11);
  assert.equal(wb.getWorksheet('1. Executive & Trend').getCell('B10').value.formula, 'SUM(B6:B9)');
  assert.equal(wb.getWorksheet('1. Executive & Trend').getCell('B10').value.result || 0, 0);
  assert.equal(wb.getWorksheet('1. Executive & Trend').getCell('B11').value.result || 0, 0);
  assert.match(String(wb.getWorksheet('1. Executive & Trend').getCell('A18').value), /INVALID SITE FILTER/);
});

test('5. Single-Vehicle Site-Sliced Report & Non-All-Sites User Auto-Scoping', async () => {
  // DT-ALPHA sliced strictly to Site Alpha (should show Alpha's 45k maint / 150k rev, NOT Beta's 24k / 200k!)
  const rSlice = await reqRaw('/api/reports/teardown/final-report?report_type=manual&period_preset=year&year=2026&asset_ids=101&project_id=10&include_part_c_items=1');
  assert.equal(rSlice.status, 200);
  const sBody = JSON.parse(rSlice.text);
  assert.equal(sBody.reconciliation.check.is_exact, true);
  assert.equal(sBody.meta.filename_slug, 'Cost-Teardown-Manual-FY2026-DT-ALPHA-Site10');
  assert.equal(sBody.executive.totals.total_maintenance_cost, 45000);
  assert.equal(sBody.executive.totals.hiring_revenue, 150000);
  assert.equal(sBody.executive.totals.fuel_cost, 40000);
  assert.equal(sBody.part_4_details.length, 1);
  assert.equal(sBody.part_4_details[0].is_transferred_out, true);

  // Non-all-sites user (s4beta restricted to project 20) calling without project_id gets scoped to Site Beta
  const rScoped = await reqRaw('/api/reports/teardown/final-report?report_type=year_end&year=2026', betaUserCookie);
  assert.equal(rScoped.status, 200);
  const scoped = JSON.parse(rScoped.text);
  assert.equal(scoped.meta.options.project_id, 20);
  assert.equal(scoped.executive.totals.total_maintenance_cost, 24000);
  assert.equal(scoped.executive.totals.hiring_revenue, 200000);
});

test.after(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { hydraulic.shutdown(); } catch (_) {}
  try { w1Db.rawDb && w1Db.rawDb.close(); } catch (_) {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
});
