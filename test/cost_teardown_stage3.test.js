'use strict';

/**
 * Stage 3 v2 Automated Verification Suite — Cost Teardown Final Report Module (Excl. Fuel)
 *
 * Tests Manual (Month, Quarter, Single-Vehicle, Fleet Role) and Year-End (FY YYYY)
 * Final Reports across all 4 endpoints under the strict business rules:
 *   - Fuel Cost is NEVER deducted from Hiring Revenue (tracked separately everywhere)
 *   - 3 Maintenance Pillars: General Repair + Hose Repair + Other Maintenance
 *   - Active Earning vs. Idle / Non-Hiring Cost-Drain (Truly Idle, Working-Unbilled, Support)
 *   - Waterfall Identity: Active Fleet Net − Idle Drain − Unallocated === Overall Net (Excl. Fuel)
 *   - 4 Corporate HTML/PDF Sections + 10-Sheet Formula-Driven ExcelJS Workbook
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ExcelJS = require('exceljs');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-teardown-s3v2-'));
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
  ['blocked_role', 'Blocked'],
]) {
  w1Db.run('INSERT OR IGNORE INTO roles (name, label) VALUES (?, ?)', name, label);
}
permissions.seedDefaults();
capabilities.seedCapabilities();

const app = require('../src/server');
const hydraulic = app.hydraulic;
const assetBridge = require('../src/hydraulic/assetBridge');
const migration082 = require('../src/migrate/082_cost_teardown_sections_and_indexes');
const migration083 = require('../src/migrate/083_cost_teardown_fleet_role');

let server;
let baseUrl;
const cookies = {};

function createUser(username, password, roleNames) {
  const hash = auth.hashPassword(password);
  const info = w1Db.run(
    'INSERT INTO users (username, full_name, password_hash, active, must_change_password) VALUES (?, ?, ?, 1, 0)',
    username, `${username} User`, hash
  );
  const uid = Number(info.lastInsertRowid);
  for (const rName of roleNames) {
    const role = w1Db.get('SELECT id FROM roles WHERE name = ?', rName);
    assert.ok(role, `Missing role ${rName}`);
    w1Db.run('INSERT OR IGNORE INTO user_roles (user_id, role_id) VALUES (?, ?)', uid, role.id);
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

async function reqRaw(urlPath, { cookie = cookies.admin } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(`${baseUrl}${urlPath}`, { method: 'GET', headers });
  const buf = Buffer.from(await res.arrayBuffer());
  return {
    status: res.status,
    headers: res.headers,
    buf,
    text: buf.toString('utf8'),
  };
}

test('Setup: boot server + seed Active, Idle, Working-Unbilled, Support, Fuel-Only & Zero-Activity fixtures', async () => {
  await hydraulic.init({ backup: false, startSchedulers: false, log: () => {} });

  w1Db.run("INSERT OR IGNORE INTO workshops (id, code, name, is_default, active) VALUES (1, 'CW', 'Central Workshop', 1, 1)");
  w1Db.run("INSERT OR REPLACE INTO projects (id, code, name, name_norm, active) VALUES (10, 'P10', 'Badalgama Plant', 'badalgama plant', 1)");
  w1Db.run("INSERT OR REPLACE INTO projects (id, code, name, name_norm, active) VALUES (20, 'P20', 'CEP-03 Galagedara', 'cep-03 galagedara', 1)");

  w1Db.run(`
    INSERT INTO assets (id, code, code_norm, ec_code, registration, brand, type, asset_class, home_project_id, current_project_id, status, in_register)
    VALUES
      (101, 'DT-10', 'DT10', 'DT-10', 'LL-1010', 'HINO', 'Dump Truck', 'plant', 10, 10, 'active', 1),
      (102, 'HEX-05', 'HEX05', 'HEX-05', 'HEX-05', 'CAT', 'Excavator', 'plant', 20, 20, 'active', 1),
      (103, 'SR-14', 'SR14', 'SR-14', 'SR-14', 'SAKAI', 'Static Roller', 'plant', 20, 20, 'active', 1),
      (104, 'TM-15', 'TM15', 'TM-15', 'TM-15', 'HINO', 'Truck Mixer', 'plant', 10, 10, 'active', 1),
      (105, 'DC-99', 'DC99', 'DC-99', 'WP-9999', 'TOYOTA', 'Double Cab', 'vehicle', 10, 10, 'active', 1),
      (106, 'EX-ZERO', 'EXZERO', 'EX-ZERO', 'EX-ZERO', 'CAT', 'Excavator', 'plant', 20, 20, 'active', 1),
      (107, 'DT-FUEL', 'DTFUEL', 'DT-FUEL', 'DT-FUEL', 'HINO', 'Dump Truck', 'plant', 10, 10, 'active', 1)
  `);
  migration082.runMigration(w1Db.rawDb);
  migration083.runMigration(w1Db.rawDb, { forceReseed: true });

  // Job Cards:
  //   1: DT-10  (2026-06) General = 10k + 25k + 5k = 40,000
  //   2: HEX-05 (2026-06) General = 15k + 30k = 45,000; Other = external 5,000
  //   3: DT-10  (2026-03) General = 4.5k + 8k = 12,500 (Q1)
  //   4: DT-10  (2025-06) General = 8k + 12k = 20,000 (Prior Year)
  //   5: DT-10  (1908-03) Quarantined ghost date
  //   6: ORPHAN (2026-06) General = 4,500
  //   7: TM-15  (2026-06) General = 8k + 10k = 18,000 (Working-Unbilled drain)
  w1Db.run(`
    INSERT INTO job_cards (id, job_no, asset_id, project_id, workshop_id, type, status, description, requested_at, completed_at, labour_cost, material_cost, oil_cost, general_cost, external_cost, other_cost, total_cost)
    VALUES
      (1, '2026/6/R/001', 101, 10, 1, 'repair', 'CLOSED', 'Brake overhaul', '2026-06-05', '2026-06-10', 10000, 25000, 5000, 0, 0, 0, 40000),
      (2, '2026/6/R/002', 102, 20, 1, 'repair', 'CLOSED', 'Boom pin repair', '2026-06-12', '2026-06-18', 15000, 30000, 0, 0, 5000, 0, 50000),
      (3, '2026/3/R/011', 101, 10, 1, 'repair', 'CLOSED', 'Q1 clutch job', '2026-03-04', '2026-03-08', 4500, 8000, 0, 0, 0, 0, 12500),
      (4, '2025/6/R/009', 101, 10, 1, 'repair', 'CLOSED', 'Prior year job', '2025-06-03', '2025-06-09', 8000, 12000, 0, 0, 0, 0, 20000),
      (5, '2026/1/R/BAD', 101, 10, 1, 'repair', 'CLOSED', 'Corrupted 1908 date', '2026-01-19', '1908-03-20', 14900, 0, 0, 0, 0, 0, 14900),
      (6, '2026/6/R/ORPHAN', NULL, 10, 1, 'repair', 'CLOSED', 'Workshop floor stand repair', '2026-06-15', '2026-06-16', 4500, 0, 0, 0, 0, 0, 4500),
      (7, '2026/6/R/007', 104, 10, 1, 'repair', 'CLOSED', 'Mixer chute repair', '2026-06-10', '2026-06-11', 8000, 10000, 0, 0, 0, 0, 18000)
  `);

  // Mirrored job issue (must NOT double count) + Direct issue net Rs 2,000 (DT-10) + Direct issue Rs 6,000 (DC-99)
  w1Db.run(`
    INSERT INTO issues (id, asset_id, job_id, min_no, description, qty, unit_price, issue_date, voided)
    VALUES
      (501, 101, 1, 'MIN-501', 'Brake Shoe Kit', 1, 25000, '2026-06-06', 0),
      (502, 101, NULL, 'MIN-502', 'Air Hose Clamp', 3, 1000, '2026-06-15', 0),
      (503, 105, NULL, 'MIN-503', 'Wiper & Filter Kit', 2, 3000, '2026-06-18', 0)
  `);
  w1Db.run("INSERT INTO issue_returns (issue_id, qty, return_date, note) VALUES (502, 1, '2026-06-16', 'Returned 1')");

  // Preventive service job on DT-10 -> Other Maint: oils 8,000 + filters 3,000 + service_parts 2,500 + labour 2,000 = 15,500
  w1Db.run(`
    INSERT INTO service_jobs (id, asset_id, service_date, service_type, parts_subtotal, labour_charge, sundry_amount, grand_total, workshop_id)
    VALUES (701, 101, '2026-06-20', '500h Full Service', 13500, 2000, 0, 15500, 1)
  `);
  w1Db.run("INSERT INTO service_oils (service_id, oil_name, qty, price) VALUES (701, '15W40 Engine Oil', 20, 8000)");
  w1Db.run("INSERT INTO service_filters (service_id, filter_no, filter_no_norm, qty, price) VALUES (701, 'LF-100', 'LF100', 2, 1500)");
  w1Db.run("INSERT INTO service_parts (service_id, description, unit, rate, qty, amount) VALUES (701, 'Air Oil Separator', 'Nos', 2500, 1, 2500)");

  // Tyre issue on DT-10 -> Other Maint: 2 x 20,000 = 40,000
  w1Db.run("INSERT INTO tyre_battery_prices (kind, category_norm, category, unit_price) VALUES ('tyre', '1100R20', '11.00R20', 20000)");
  w1Db.run("INSERT INTO tyre_battery_issues (kind, issue_date, vehicle, asset_id, qty, category, category_norm, unit_price) VALUES ('tyre', '2026-06-22', 'DT-10', 101, 2, '11.00R20', '1100R20', NULL)");

  // vehicle_driver_other_costs on DC-99: driver_salary 25,000 (excluded by default), other_expenses 4,000 (included in Other Maint!)
  w1Db.run(`
    INSERT INTO vehicle_driver_other_costs (asset_id, date, month, project_id, cost_type, driver_name, driver_salary, bata_ot, other_expenses, amount, description)
    VALUES (105, '2026-06-25', '2026-06', 10, 'misc', 'Kamal', 25000, 0, 4000, 29000, 'Support cab highway tolls & washing')
  `);

  // Hydraulic Hose Invoices in hydraulic.db:
  //   HEX-05 (102): Verified INCLUDE_OUR_COST -> 12,000
  //   SR-14  (103): Auto-backfilled PENDING_REVIEW -> billed 9,500 (Truly Idle drain)
  //   Grease Hose : SHOP_OVERHEAD -> 4,000 excluded from fleet P&L
  const hdb = hydraulic.connection._db;
  const intCust = hdb.prepare("SELECT CustomerID FROM Customers WHERE Kind = 'internal' LIMIT 1").get()
    || { CustomerID: Number(hdb.prepare("INSERT INTO Customers (Name, Kind, Active) VALUES ('Internal / Own Fleet', 'internal', 1)").run().lastInsertRowid) };
  const m102 = Number(hdb.prepare("INSERT INTO Machines (Code, Name, Kind, CustomerID, Active, W1AssetID, LinkStatus) VALUES ('M-HEX-05', 'HEX-05', 'internal', ?, 1, 102, 'auto')").run(intCust.CustomerID).lastInsertRowid);
  const mOver = Number(hdb.prepare("INSERT INTO Machines (Code, Name, Kind, CustomerID, Active, W1AssetID, LinkStatus) VALUES ('M-GREASE', 'Grease Hose', 'internal', ?, 1, NULL, 'shop_overhead')").run(intCust.CustomerID).lastInsertRowid);

  const insInv = hdb.prepare(`
    INSERT INTO Invoices (InvoiceNo, InvoiceDate, BilledToName, SubTotal, GrandTotal, Status, CustomerID, MachineID, IsInternal, W1CostStatus, W1CostBasisAmount, SupersededBy)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
  `);
  const inv1 = Number(insInv.run('INV/2026/06/001', '2026-06-11', 'HEX-05', 18000, 18000, 'Finalized', intCust.CustomerID, m102, 'INCLUDE_OUR_COST', 12000, null).lastInsertRowid);
  const inv2 = Number(insInv.run('INV/2026/06/002', '2026-06-19', 'SR-14', 9500, 9500, 'Finalized', intCust.CustomerID, null, 'PENDING_REVIEW', null, null).lastInsertRowid);
  insInv.run('INV/2026/06/003', '2026-06-21', 'Grease Hose', 4000, 4000, 'Finalized', intCust.CustomerID, mOver, 'SHOP_OVERHEAD', 0, null);
  hdb.prepare('INSERT INTO InvoiceItems (InvoiceID, ItemDescription, Unit, Qty, Rate, Amount, UnitCostAtBilling, MarketBillRate) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(inv1, '3/4 R2 Hydraulic Hose', 'nos', 2, 9000, 18000, 6000, 22000);
  hdb.prepare('INSERT INTO InvoiceItems (InvoiceID, ItemDescription, Unit, Qty, Rate, Amount, UnitCostAtBilling, MarketBillRate) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(inv2, '1/2 R2 Hydraulic Hose', 'nos', 1, 9500, 9500, 6000, 11000);
  assetBridge.backfillUnlinkedInternalInvoices({ actor: 'stage3-test' });

  // Separate Fuel Stream (NEVER deducted from Hiring Revenue!)
  //   2026-06: DT-10(100L=35k) + HEX-05(200L=70k) + SR-14(10L=3.5k yard test)
  //          + TM-15(4x50L=200L=70k, meter 1000->1120 => WORKING_UNBILLED)
  //          + DC-99(3x30L=90L=31.5k => SUPPORT_WORKING)
  //          + DT-FUEL(60L=21k => FUEL_ONLY)
  //          = 660 L = Rs 231,000 (11 slips)
  //   2026-03: DT-10(60L=21k) (1 slip) -> FY 2026 = 720 L = Rs 252,000 (12 slips)
  //   2025-06: DT-10(80L=24k)
  w1Db.run(`
    INSERT INTO fuel_issues (id, issue_no, asset_id, asset_code, vehicle_ref, fuel_type, litres, meter_reading, fuel_price_cents, total_cost_cents, issue_date, is_voided, voided)
    VALUES
      ('fi-1', 'FI-001', 101, 'DT-10', 'DT-10', 'AUTO_DIESEL', 100, 5000, 35000, 3500000, '2026-06-30 17:45:00', 0, 0),
      ('fi-2', 'FI-002', 102, 'HEX-05', 'HEX-05', 'AUTO_DIESEL', 200, 2100, 35000, 7000000, '2026-06-15 09:10:00', 0, 0),
      ('fi-sr', 'FI-SR1', 103, 'SR-14', 'SR-14', 'AUTO_DIESEL', 10, 500, 35000, 350000, '2026-06-12 08:00:00', 0, 0),
      ('fi-tm1', 'FI-TM1', 104, 'TM-15', 'TM-15', 'AUTO_DIESEL', 50, 1000, 35000, 1750000, '2026-06-05 08:00:00', 0, 0),
      ('fi-tm2', 'FI-TM2', 104, 'TM-15', 'TM-15', 'AUTO_DIESEL', 50, 1040, 35000, 1750000, '2026-06-10 08:00:00', 0, 0),
      ('fi-tm3', 'FI-TM3', 104, 'TM-15', 'TM-15', 'AUTO_DIESEL', 50, 1080, 35000, 1750000, '2026-06-18 08:00:00', 0, 0),
      ('fi-tm4', 'FI-TM4', 104, 'TM-15', 'TM-15', 'AUTO_DIESEL', 50, 1120, 35000, 1750000, '2026-06-25 08:00:00', 0, 0),
      ('fi-dc1', 'FI-DC1', 105, 'DC-99', 'DC-99', 'AUTO_DIESEL', 30, 8000, 35000, 1050000, '2026-06-04 08:00:00', 0, 0),
      ('fi-dc2', 'FI-DC2', 105, 'DC-99', 'DC-99', 'AUTO_DIESEL', 30, 8100, 35000, 1050000, '2026-06-14 08:00:00', 0, 0),
      ('fi-dc3', 'FI-DC3', 105, 'DC-99', 'DC-99', 'AUTO_DIESEL', 30, 8220, 35000, 1050000, '2026-06-24 08:00:00', 0, 0),
      ('fi-fo', 'FI-FO1', 107, 'DT-FUEL', 'DT-FUEL', 'AUTO_DIESEL', 60, 400, 35000, 2100000, '2026-06-19 09:00:00', 0, 0),
      ('fi-3', 'FI-003', 101, 'DT-10', 'DT-10', 'AUTO_DIESEL', 60, 4600, 35000, 2100000, '2026-03-14 10:00:00', 0, 0),
      ('fi-4', 'FI-004', 101, 'DT-10', 'DT-10', 'AUTO_DIESEL', 80, 4100, 30000, 2400000, '2025-06-12 08:00:00', 0, 0),
      ('fi-void', 'FI-VOID', 101, 'DT-10', 'DT-10', 'AUTO_DIESEL', 50, 5000, 35000, 1750000, '2026-06-10 11:00:00', 1, 1),
      ('fi-bad', 'FI-BAD', 101, 'DT-10', 'DT-10', 'AUTO_DIESEL', 15, 0, 28600, 429000, '1907-10-14 10:37:18', 0, 0)
  `);

  // Hiring Revenue:
  //   DT-10  (2026-06): ISSUED rental 250k - bd 20k - credit_note 10k = 220k + manual 15k = 235,000
  //   HEX-05 (2026-06): DRAFT rental 400k = 400,000
  //   DT-10  (2026-03): ISSUED rental 120k = 120,000
  //   DT-10  (2025-06): ISSUED rental 180k = 180,000
  w1Db.run(`
    INSERT INTO fleet_bills (
      id, invoice_number, year, month, period_key, period_start, period_end,
      asset_id, asset_code, project_id, project_name, billing_mode, rate_basis,
      rate_cents, actual_units, minimum_units, billable_units,
      rental_amount_cents, fuel_litres, fuel_cost_cents, breakdown_days, breakdown_deduct_cents,
      subtotal_cents, sscl_rate, sscl_cents, vat_rate, vat_cents, grand_total_cents, status
    ) VALUES
      ('fb-1', 'HB-2026-06-01', 2026, 6, '2026-06', '2026-06-01', '2026-06-30',
       101, 'DT-10', 10, 'Badalgama Plant', 'WET', 'DAILY',
       1000000, 25, 25, 25,
       25000000, 100, 3500000, 2, 2000000,
       26500000, 0.025, 662500, 0.18, 4889250, 32051750, 'ISSUED'),
      ('fb-2', 'HB-2026-06-02', 2026, 6, '2026-06', '2026-06-01', '2026-06-30',
       102, 'HEX-05', 20, 'CEP-03 Galagedara', 'DRY', 'MONTHLY',
       40000000, 1, 1, 1,
       40000000, 0, 0, 0, 0,
       40000000, 0.025, 1000000, 0.18, 7380000, 48380000, 'DRAFT'),
      ('fb-3', 'HB-2026-03-01', 2026, 3, '2026-03', '2026-03-01', '2026-03-31',
       101, 'DT-10', 10, 'Badalgama Plant', 'DRY', 'MONTHLY',
       12000000, 1, 1, 1,
       12000000, 0, 0, 0, 0,
       12000000, 0, 0, 0, 0, 12000000, 'ISSUED'),
      ('fb-4', 'HB-2025-06-01', 2025, 6, '2025-06', '2025-06-01', '2025-06-30',
       101, 'DT-10', 10, 'Badalgama Plant', 'DRY', 'MONTHLY',
       18000000, 1, 1, 1,
       18000000, 0, 0, 0, 0,
       18000000, 0, 0, 0, 0, 18000000, 'ISSUED')
  `);
  w1Db.run("INSERT INTO fleet_credit_notes (id, credit_note_no, bill_id, amount_cents, reason) VALUES ('cn-1', 'CN-001', 'fb-1', 1000000, 'Rate adjustment')");
  w1Db.run(`
    INSERT INTO vehicle_hiring_revenue (asset_id, date, month, project_id, hire_type, quantity, hire_rate, total_revenue, invoice_no, notes)
    VALUES (101, '2026-06-28', '2026-06', 10, 'hourly', 3, 5000, 15000, 'MHR-001', 'Weekend haulage')
  `);

  createUser('s3admin', 'Pass1234!', ['admin']);
  createUser('s3blocked', 'Pass1234!', ['blocked_role']);

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  cookies.admin = await loginAs('s3admin', 'Pass1234!');
  cookies.blocked = await loginAs('s3blocked', 'Pass1234!');
});

test('1. Manual Monthly Final Report JSON Preview enforces Excl.-Fuel rules, Active/Idle split & Rs 0.00 Reconciliation', async () => {
  const r = await reqRaw('/api/reports/teardown/final-report?report_type=manual&period_preset=month&year=2026&month=6&include_part_c_items=1');
  assert.equal(r.status, 200);
  const body = JSON.parse(r.text);

  assert.equal(body.meta.report_type, 'manual');
  assert.equal(body.meta.period.ym, '2026-06');
  assert.equal(body.meta.fuel_not_deducted, true);
  assert.equal(body.reconciliation.check.is_exact, true, 'All 12 reconciliation diffs must be Rs 0.00');

  const t = body.executive.totals;
  const sp = body.executive.financial_split;

  // 4 Maintenance Pillars + Separate Fuel (NEVER deducted from Hiring Revenue)
  assert.equal(t.general_repair_cost, 115500);
  assert.equal(t.hose_repair_cost, 21500);
  assert.equal(t.service_cost, 15500);
  assert.equal(t.other_maintenance_cost, 49000);
  assert.equal(t.total_maintenance_cost, 201500);
  assert.equal(t.hiring_revenue, 635000);
  assert.equal(t.net_profit_excl_fuel, 433500); // 635,000 - 201,500 (Fuel 231,000 NOT subtracted!)
  assert.equal(t.fuel_cost, 231000);
  assert.equal(t.fuel_litres, 660);

  // Active vs Idle Waterfall: 475,500 - 37,500 - 4,500 === 433,500
  assert.equal(sp.active_fleet_net_profit, 475500);
  assert.equal(sp.idle_repair_drain, 37500);
  assert.equal(sp.unallocated_maintenance_cost, 4500);
  assert.equal(sp.overall_net_excl_fuel, 433500);
  assert.equal(sp.idle_drain_breakdown.truly_idle_hiring, 9500);
  assert.equal(sp.idle_drain_breakdown.working_unbilled_hiring, 18000);
  assert.equal(sp.idle_drain_breakdown.support_non_hiring, 10000);

  // Verify Section 3 summary separates Active Earning vs Idle Cost-Drain vs Fuel-Only
  assert.equal(body.stats.active_earning_count, 2); // DT-10, HEX-05
  assert.equal(body.stats.idle_cost_drain_count, 3); // SR-14, TM-15, DC-99
  assert.equal(body.stats.working_unbilled_count, 2); // TM-15 (maint+fuel) + DT-FUEL (60L >= 50L fuel-only)
  assert.equal(body.stats.fuel_only_count, 1); // DT-FUEL
  assert.equal(body.stats.zero_activity_count, 1); // EX-ZERO hidden

  // Verify Section 4 contains all 6 active vehicles + UNALLOCATED (and omits EX-ZERO)
  const codes = body.part_4_details.map((v) => v.code);
  for (const expected of ['DT-10', 'HEX-05', 'SR-14', 'TM-15', 'DC-99', 'DT-FUEL', 'UNALLOCATED']) {
    assert.ok(codes.includes(expected), `Section 4 should include ${expected}`);
  }
  assert.equal(codes.includes('EX-ZERO'), false, 'Zero-activity EX-ZERO should be hidden by default');

  // Verify DT-10 itemization split cleanly across General vs Service Records vs Other Maintenance vs Hiring vs Separate Fuel
  const dt10 = body.part_4_details.find((v) => v.code === 'DT-10');
  assert.equal(dt10.general_repairs.length, 2); // Job 1 + Direct Issue 502
  assert.equal(dt10.service_records.length, 1); // Dedicated Service 701 (incl. service_parts = 15,500)
  assert.equal(dt10.service_records[0].total_cost, 15500);
  assert.equal(dt10.other_maintenance.length, 1); // Tyre only (40,000 — zero duplicate service!)
  assert.equal(dt10.hiring_revenue.length, 2); // Fleet bill (net of CN) + Manual rev
  assert.equal(dt10.fuel_logs.length, 1); // Separate Fuel Log
  assert.equal(dt10.summary.service_cost, 15500);
  assert.equal(dt10.summary.other_maintenance_cost, 40000);
  assert.equal(dt10.summary.net_profit_excl_fuel, 137500); // 235,000 - (42,000 + 15,500 + 40,000)
  assert.equal(body.reconciliation.check.part_4_service_diff_cents, 0);
  assert.equal(body.stats.service_rows, 1);
});

test('2. Manual Quarter (Q1), Fleet Role & Single-Vehicle Final Reports scope and reconcile accurately', async () => {
  // Q1 2026: only DT-10 March data (General 12,500, Hire 120,000 => Net Excl. Fuel +107,500; Separate Fuel 21,000)
  const rq = await reqRaw('/api/reports/teardown/final-report?report_type=manual&period_preset=quarter&year=2026&quarter=1');
  assert.equal(rq.status, 200);
  const qBody = JSON.parse(rq.text);
  assert.equal(qBody.meta.period.label, 'Q1 2026 (Jan – Mar 2026)');
  assert.equal(qBody.reconciliation.check.is_exact, true);
  assert.equal(qBody.executive.totals.general_repair_cost, 12500);
  assert.equal(qBody.executive.totals.total_maintenance_cost, 12500);
  assert.equal(qBody.executive.totals.hiring_revenue, 120000);
  assert.equal(qBody.executive.totals.net_profit_excl_fuel, 107500);
  assert.equal(qBody.executive.totals.fuel_cost, 21000);

  // Fleet Role = SUPPORT_NON_HIRING for June 2026: only DC-99 (General 6k + Other 4k = 10k Drain; 0 Rev; Separate Fuel 31.5k)
  const rRole = await reqRaw('/api/reports/teardown/final-report?report_type=manual&period_preset=month&year=2026&month=6&fleet_role=SUPPORT_NON_HIRING');
  assert.equal(rRole.status, 200);
  const roleBody = JSON.parse(rRole.text);
  assert.equal(roleBody.reconciliation.check.is_exact, true);
  assert.equal(roleBody.stats.active_earning_count, 0);
  assert.equal(roleBody.stats.idle_cost_drain_count, 1);
  assert.equal(roleBody.executive.totals.total_maintenance_cost, 10000);
  assert.equal(roleBody.executive.financial_split.idle_repair_drain, 10000);
  assert.equal(roleBody.executive.totals.net_profit_excl_fuel, -10000);
  assert.equal(roleBody.executive.totals.fuel_cost, 31500);

  // Include Driver Wages toggle on DC-99 adds Rs 25,000 salary to Other Maint -> 35,000 total maint
  const rWages = await reqRaw('/api/reports/teardown/final-report?report_type=manual&period_preset=month&year=2026&month=6&fleet_role=SUPPORT_NON_HIRING&include_driver_wages=1');
  assert.equal(rWages.status, 200);
  const wBody = JSON.parse(rWages.text);
  assert.equal(wBody.reconciliation.check.is_exact, true);
  assert.equal(wBody.executive.totals.other_maintenance_cost, 29000);
  assert.equal(wBody.executive.totals.total_maintenance_cost, 35000);

  // Single-Vehicle (asset_ids=101 DT-10) for June 2026
  const rv = await reqRaw('/api/reports/teardown/final-report?report_type=manual&period_preset=month&year=2026&month=6&asset_ids=101&include_part_c_items=1');
  assert.equal(rv.status, 200);
  const vBody = JSON.parse(rv.text);
  assert.equal(vBody.reconciliation.check.is_exact, true);
  assert.equal(vBody.stats.vehicles_count, 1);
  assert.equal(vBody.part_4_details.length, 1);
  assert.equal(vBody.part_4_details[0].code, 'DT-10');
  assert.equal(vBody.executive.totals.total_maintenance_cost, 97500);
  assert.equal(vBody.executive.totals.hiring_revenue, 235000);
  assert.equal(vBody.executive.totals.net_profit_excl_fuel, 137500);
  assert.equal(vBody.executive.totals.fuel_cost, 35000);
});

test('3. Year-End Financial Report (FY 2026) includes 12-Month Matrix, FY 2025 YoY & Exact Reconciliation', async () => {
  const r = await reqRaw('/api/reports/teardown/final-report?report_type=year_end&year=2026');
  assert.equal(r.status, 200);
  const body = JSON.parse(r.text);

  assert.equal(body.meta.report_type, 'year_end');
  assert.match(body.meta.title, /Year-End.*FY 2026/);
  assert.equal(body.meta.period.fromDate, '2026-01-01');
  assert.equal(body.meta.period.toDate, '2026-12-31');
  assert.equal(body.reconciliation.check.is_exact, true);

  // 12-month Jan-Dec series must sum to exact FY 2026 totals (Excl. Fuel + Separate Fuel)
  assert.equal(body.executive.monthly_series.length, 12);
  const mSumMaint = body.executive.monthly_series.reduce((acc, m) => acc + m.cents.total_maintenance, 0);
  const mSumRev = body.executive.monthly_series.reduce((acc, m) => acc + m.cents.hiring_revenue, 0);
  const mSumFuel = body.executive.monthly_series.reduce((acc, m) => acc + m.cents.fuel_cost, 0);
  assert.equal(mSumMaint, body.executive.totals.cents.total_maintenance);
  assert.equal(mSumRev, body.executive.totals.cents.hiring_revenue);
  assert.equal(mSumFuel, body.executive.totals.cents.fuel_cost);

  // FY 2026 Totals: Maint 214,000 (128k + 21.5k + 15.5k svc + 49k oth), Hire 755,000, Overall Net +541,000, Fuel 252,000
  const t = body.executive.totals;
  const sp = body.executive.financial_split;
  assert.equal(t.general_repair_cost, 128000);
  assert.equal(t.hose_repair_cost, 21500);
  assert.equal(t.service_cost, 15500);
  assert.equal(t.other_maintenance_cost, 49000);
  assert.equal(t.total_maintenance_cost, 214000);
  assert.equal(t.hiring_revenue, 755000);
  assert.equal(t.net_profit_excl_fuel, 541000);
  assert.equal(t.fuel_cost, 252000);
  assert.equal(sp.active_fleet_net_profit, 583000);
  assert.equal(sp.idle_repair_drain, 37500);
  assert.equal(sp.unallocated_maintenance_cost, 4500);
  assert.equal(sp.overall_net_excl_fuel, 541000);

  // Prior-year FY 2025 comparison (Job 20,000 Maint, Hire 180,000 -> Net Excl. Fuel +160,000; Separate Fuel 24,000)
  assert.ok(body.executive.comparison, 'Year-End report must include prior-year YoY comparison');
  assert.equal(body.executive.comparison.period.year, 2025);
  assert.equal(body.executive.comparison.totals.total_maintenance_cost, 20000);
  assert.equal(body.executive.comparison.totals.hiring_revenue, 180000);
  assert.equal(body.executive.comparison.totals.net_profit_excl_fuel, 160000);
  assert.equal(body.executive.comparison.totals.fuel_cost, 24000);
});

test('4. Printable HTML (/final-report/print.html) renders all 4 Sections, Active/Idle split, Separate Fuel & is 100% CSP-Clean', async () => {
  const r = await reqRaw('/api/reports/teardown/final-report/print.html?report_type=year_end&year=2026');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') || '', /text\/html/);

  const html = r.text;
  assert.match(html, /Edward &amp; Christie \(Pvt\) Ltd/);
  assert.match(html, /Year-End Cost Teardown/);
  assert.match(html, /Not Deducted/i);
  assert.match(html, /Monthly Jan – Dec Financial Matrix/);
  assert.match(html, /SECTION 2 — Section-wise Financial Summary/);
  assert.match(html, /SECTION 3 — Vehicle-wise Financial Summary/);
  assert.match(html, /3A\. Active Earning Vehicles/);
  assert.match(html, /3B\. Idle \/ Non-Hiring Cost-Drain Vehicles/);
  assert.match(html, /SECTION 4 — Vehicle-wise Detailed Breakdown/);
  assert.match(html, /3\. Service Records/);
  assert.match(html, /500h Full Service/);
  assert.match(html, /Separate Fuel Log/);
  assert.match(html, /Working — Unbilled!/);
  assert.match(html, /DT-10/);
  assert.match(html, /TM-15/);
  assert.match(html, /DC-99/);
  assert.match(html, /INV\/2026\/06\/001/);
  assert.match(html, /Prepared By/);
  assert.match(html, /Checked By/);
  assert.match(html, /Approved By/);
  assert.match(html, /<script src="\/js\/dom-actions\.js"><\/script>/);

  // Strict CSP assertions: zero inline handlers, zero inline <script>, zero javascript: URLs
  assert.equal(/[\s"'`]on[a-z]+=["'`$\\]/.test(html), false, 'Print HTML must not contain inline event handlers');
  assert.equal(/javascript:/i.test(html), false, 'Print HTML must not contain javascript: URLs');
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, 'Print HTML must not contain inline <script> tags');

  // Verify fuel_detail_mode=monthly_rollup & include_part_c=0 options
  const rRoll = await reqRaw('/api/reports/teardown/final-report/print.html?report_type=year_end&year=2026&fuel_detail_mode=monthly_rollup');
  assert.equal(rRoll.status, 200);
  assert.match(rRoll.text, /Separate Fuel Log — Monthly Rollup/);

  const rSumOnly = await reqRaw('/api/reports/teardown/final-report/print.html?report_type=year_end&year=2026&include_part_c=0');
  assert.equal(rSumOnly.status, 200);
  assert.doesNotMatch(rSumOnly.text, /SECTION 4 — Vehicle-wise Detailed Breakdown/);
});

test('5. Multi-Sheet Excel (.xlsx) downloads cleanly and round-trips through ExcelJS with all 11 sheets & live formulas', async () => {
  const r = await reqRaw('/api/reports/teardown/final-report.xlsx?report_type=year_end&year=2026');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type') || '', /spreadsheetml\.sheet/);
  assert.match(r.headers.get('content-disposition') || '', /Cost-Teardown-YearEnd-FY2026\.xlsx/);
  assert.ok(r.buf.length > 8000, 'Excel workbook buffer should be non-trivial');

  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(r.buf);

  const sheetNames = wb.worksheets.map((s) => s.name);
  assert.deepEqual(sheetNames, [
    '1. Executive & Trend',
    '2. Section Summary',
    '3A. Active Vehicles',
    '3B. Idle Cost-Drain Vehicles',
    '4A. General Repairs Detail',
    '4B. Hose Repairs Detail',
    '4C. Service Records Detail',
    '4D. Other Maint Detail',
    '4E. Hiring Revenue Detail',
    '5A. Separate Fuel Log',
    '5B. Reconciliation & Audit',
  ]);

  // Verify Sheet 1 (Executive & Trend) live formulas & cached 4-Pillar Excl.-Fuel results
  const wsExec = wb.getWorksheet('1. Executive & Trend');
  assert.equal(wsExec.getCell('B6').value.result, 128000);  // 1. General Repair
  assert.equal(wsExec.getCell('B7').value.result, 21500);   // 2. Hose Repair
  assert.equal(wsExec.getCell('B8').value.result, 15500);   // 3. Service Cost (Dedicated Pillar!)
  assert.equal(wsExec.getCell('B9').value.result, 49000);   // 4. Other Maint (Excl. Service)
  assert.equal(wsExec.getCell('B10').value.formula, 'SUM(B6:B9)');
  assert.equal(wsExec.getCell('B10').value.result, 214000); // 5. Total Maintenance (Excl. Fuel)
  assert.equal(wsExec.getCell('B11').value.result, 755000); // 6. Hiring Revenue
  assert.equal(wsExec.getCell('B12').value.result, 583000); // 7. Active Fleet Net Profit
  assert.equal(wsExec.getCell('B13').value.result, 37500);  // 8. Idle / Non-Hiring Maintenance Drain
  assert.equal(wsExec.getCell('B14').value, 4500);          // 9. Unallocated Maint
  assert.equal(wsExec.getCell('B15').value.formula, 'B11-B10');
  assert.equal(wsExec.getCell('B15').value.result, 541000); // 10. Overall Net (Excl. Fuel)
  assert.equal(wsExec.getCell('B16').value.result, 252000); // Separate Fuel Cost (NOT DEDUCTED)
  assert.equal(wsExec.getCell('C16').value, 'NOT DEDUCTED');

  // Verify Sheet 3B (Idle Cost-Drain Vehicles) has 3 vehicles totalling 37,500 in Col L
  const ws3B = wb.getWorksheet('3B. Idle Cost-Drain Vehicles');
  assert.equal(ws3B.getCell('L8').value.formula, 'SUM(L5:L7)');
  assert.equal(ws3B.getCell('L8').value.result, 37500);

  // Verify Sheet 4A (General Repairs Detail) has 7 rows totalling 128,000
  const ws4A = wb.getWorksheet('4A. General Repairs Detail');
  assert.equal(ws4A.getCell('N12').value.formula, 'SUM(N5:N11)');
  assert.equal(ws4A.getCell('N12').value.result, 128000);

  // Verify Sheet 4B (Hose Repairs Detail) has 2 invoices totalling 21,500
  const ws4B = wb.getWorksheet('4B. Hose Repairs Detail');
  assert.equal(ws4B.getCell('M7').value.formula, 'SUM(M5:M6)');
  assert.equal(ws4B.getCell('M7').value.result, 21500);

  // Verify Sheet 4C (Service Records Detail — NEW!) has 1 service record totalling 15,500 in Col Q
  const ws4C = wb.getWorksheet('4C. Service Records Detail');
  assert.equal(ws4C.getCell('L6').value.result, 8000);  // Oils
  assert.equal(ws4C.getCell('M6').value.result, 3000);  // Filters
  assert.equal(ws4C.getCell('N6').value.result, 2500);  // Service Parts
  assert.equal(ws4C.getCell('O6').value.result, 2000);  // Labour/Sundry
  assert.equal(ws4C.getCell('Q6').value.formula, 'SUM(Q5:Q5)');
  assert.equal(ws4C.getCell('Q6').value.result, 15500);

  // Verify Sheet 4D (Other Maint Detail) has 3 rows totalling 49,000 (excludes Service Cost!)
  const ws4D = wb.getWorksheet('4D. Other Maint Detail');
  assert.equal(ws4D.getCell('K8').value.formula, 'SUM(K5:K7)');
  assert.equal(ws4D.getCell('K8').value.result, 49000);

  // Verify Sheet 4E (Hiring Revenue Detail) has 4 records totalling 755,000
  const ws4E = wb.getWorksheet('4E. Hiring Revenue Detail');
  assert.equal(ws4E.getCell('Q9').value.formula, 'SUM(Q5:Q8)');
  assert.equal(ws4E.getCell('Q9').value.result, 755000);

  // Verify Sheet 5A (Separate Fuel Log) has 12 slips totalling 720 L & Rs 252,000
  const ws5A = wb.getWorksheet('5A. Separate Fuel Log');
  assert.equal(ws5A.getCell('L17').value.formula, 'SUM(L5:L16)');
  assert.equal(ws5A.getCell('L17').value.result, 720);
  assert.equal(ws5A.getCell('N17').value.formula, 'SUM(N5:N16)');
  assert.equal(ws5A.getCell('N17').value.result, 252000);

  // Verify Sheet 5B (Reconciliation & Audit) confirms Sec 2 = Sec 3 = Sec 4/5A across all 4 Maintenance Pillars + Hiring + Fuel + Waterfall
  const ws5B = wb.getWorksheet('5B. Reconciliation & Audit');
  for (const [row, expectedVal] of [[6, 128000], [7, 21500], [8, 15500], [9, 49000], [10, 755000], [11, 252000]]) {
    assert.equal(ws5B.getCell(`B${row}`).value.result, expectedVal);
    assert.equal(ws5B.getCell(`C${row}`).value.result, expectedVal);
    assert.equal(ws5B.getCell(`D${row}`).value.result, expectedVal);
    assert.equal(ws5B.getCell(`E${row}`).value.formula, `MAX(ABS(B${row}-C${row}),ABS(B${row}-D${row}))`);
    assert.equal(ws5B.getCell(`E${row}`).value.result || 0, 0);
    assert.match(String(ws5B.getCell(`F${row}`).value.result), /RECONCILED/);
  }
  // Row 12: Net Waterfall proof (583,000 - 37,500 - 4,500 === 541,000)
  assert.equal(ws5B.getCell('B12').value.result, 541000);
  assert.equal(ws5B.getCell('C12').value.result, 541000);
  assert.equal(ws5B.getCell('E12').value.result || 0, 0);
  assert.match(String(ws5B.getCell('F12').value.result), /EXACT WATERFALL/);

  // Also test Empty Active Fleet edge case (SUPPORT_NON_HIRING only) produces valid 11-sheet Excel
  const rEmptyActive = await reqRaw('/api/reports/teardown/final-report.xlsx?report_type=manual&period_preset=month&year=2026&month=6&fleet_role=SUPPORT_NON_HIRING');
  assert.equal(rEmptyActive.status, 200);
  const wb2 = new ExcelJS.Workbook();
  await wb2.xlsx.load(rEmptyActive.buf);
  assert.equal(wb2.worksheets.length, 11);
  assert.equal(wb2.getWorksheet('1. Executive & Trend').getCell('B13').value.result, 10000);
  assert.equal(wb2.getWorksheet('1. Executive & Trend').getCell('B15').value.result, -10000);
});

test('6. Server-Side PDF (.pdf) returns valid PDF (or HTML fallback) & writes Excl.-Fuel audit_log entries', async () => {
  const r = await reqRaw('/api/reports/teardown/final-report.pdf?report_type=year_end&year=2026&asset_ids=101');
  assert.equal(r.status, 200);
  const ct = r.headers.get('content-type') || '';

  if (pdfGen.findBrowserPath()) {
    assert.match(ct, /application\/pdf/, 'Host has Chrome/Edge so PDF endpoint must stream real application/pdf');
    assert.equal(r.buf.subarray(0, 5).toString('ascii'), '%PDF-', 'PDF buffer must start with %PDF- magic header');
    assert.ok(r.buf.length > 5000, 'Generated PDF must be non-empty');
  } else {
    assert.match(ct, /text\/html/, 'Fallback without browser binary must return clean printable HTML');
  }

  // Confirm audit_log recorded print, xlsx, and pdf exports with Excl.-Fuel audit fields
  const logs = w1Db.all("SELECT action, after_json FROM audit_log WHERE entity = 'cost_teardown_final_report'");
  const actions = new Set(logs.map((l) => l.action));
  assert.ok(actions.has('export_print_html'));
  assert.ok(actions.has('export_xlsx'));
  assert.ok(actions.has('export_pdf'));
  const sample = JSON.parse(logs[0].after_json);
  assert.equal(sample.fuel_not_deducted, true);
  assert.equal(typeof sample.service_cost, 'number');
  assert.equal(typeof sample.total_maintenance_cost, 'number');
  assert.equal(typeof sample.separate_fuel_cost, 'number');
});

test('7. Auth (401), RBAC (403), and parameter validation (400) gates are enforced', async () => {
  for (const p of [
    '/api/reports/teardown/final-report?report_type=year_end&year=2026',
    '/api/reports/teardown/final-report/print.html?report_type=year_end&year=2026',
    '/api/reports/teardown/final-report.xlsx?report_type=year_end&year=2026',
    '/api/reports/teardown/final-report.pdf?report_type=year_end&year=2026',
  ]) {
    const anon = await reqRaw(p, { cookie: null });
    assert.equal(anon.status, 401, `Anonymous ${p} must return 401`);
    const forbidden = await reqRaw(p, { cookie: cookies.blocked });
    assert.equal(forbidden.status, 403, `Unauthorized user ${p} must return 403`);
  }

  const badPreset = await reqRaw('/api/reports/teardown/final-report?report_type=manual&period_preset=decade');
  assert.equal(badPreset.status, 400);

  const badQuarter = await reqRaw('/api/reports/teardown/final-report?report_type=manual&period_preset=quarter&year=2026&quarter=7');
  assert.equal(badQuarter.status, 400);

  const badCustom = await reqRaw('/api/reports/teardown/final-report?report_type=manual&period_preset=custom&from=bad');
  assert.equal(badCustom.status, 400);
});

test.after(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { hydraulic.shutdown(); } catch (_) {}
  try { w1Db.rawDb && w1Db.rawDb.close(); } catch (_) {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
});
