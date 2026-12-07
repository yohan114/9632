'use strict';

/**
 * Stage 1 v2 Automated Verification Suite — Strict Excl.-Fuel, 3-Pillar Maintenance,
 * Idle/Non-Hiring Cost Drain & Working-Unbilled Detection
 *
 * Boots the REAL Express app (`src/server.js`) against isolated temp SQLite databases
 * (workshopone + hydraulic) so zero live/local production data is touched.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-teardown-s1v2-'));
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
    username, username, hash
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

async function req(method, urlPath, { cookie = cookies.admin, body } = {}) {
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
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
  return { status: res.status, body: json };
}

test('Setup: boot server + seed deterministic Active, Idle, Working-Unbilled, Support & Zero-Activity fixtures', async () => {
  await hydraulic.init({ backup: false, startSchedulers: false, log: () => {} });

  w1Db.run("INSERT OR IGNORE INTO workshops (id, code, name, is_default, active) VALUES (1, 'CW', 'Central Workshop', 1, 1)");
  w1Db.run("INSERT OR REPLACE INTO projects (id, code, name, name_norm, active) VALUES (10, 'P10', 'Badalgama Plant', 'badalgama plant', 1)");
  w1Db.run("INSERT OR REPLACE INTO projects (id, code, name, name_norm, active) VALUES (20, 'P20', 'CEP-03 Galagedara', 'cep-03 galagedara', 1)");

  // 8 Assets covering all real-world classifications:
  //   101 DT-10    (HIRING_FLEET)       -> Active Earning (Rev > 0, General + Other Maint + Fuel)
  //   102 HEX-05   (HIRING_FLEET)       -> Active Earning (DRAFT bill Rev > 0, General + Hose + Other Maint + Fuel)
  //   103 SR-14    (HIRING_FLEET)       -> Truly Idle Cost Drain (Rev == 0, Hose Maint = 9,500, yard test fuel = 1 slip 10 L)
  //   104 TM-15    (HIRING_FLEET)       -> Working-Unbilled with Cost (Rev == 0, General Maint = 30,000, Fuel = 4 slips 200 L + meter moved)
  //   105 DC-99    (SUPPORT_NON_HIRING) -> Internal Support Vehicle (Rev == 0, General Maint = 15,000, Fuel = 3 slips 80 L)
  //   106 EX-ZERO  (HIRING_FLEET)       -> Zero Activity (0 Rev, 0 Maint, 0 Fuel)
  //   107 DT-FUEL  (HIRING_FLEET)       -> Fuel-Only (0 Rev, 0 Maint, Fuel = 60 L) -> must not lose fuel!
  //   108 TRANSFER-SITE-A (SITE_TRANSFER) -> Bulk site transfer pseudo-asset
  w1Db.run(`
    INSERT INTO assets (id, code, code_norm, ec_code, registration, brand, type, asset_class, home_project_id, current_project_id, status, in_register)
    VALUES
      (101, 'DT-10', 'DT10', 'DT-10', 'LL-1010', 'HINO', 'Dump Truck', 'plant', 10, 10, 'active', 1),
      (102, 'HEX-05', 'HEX05', 'HEX-05', 'HEX-05', 'CAT', 'Excavator', 'plant', 20, 20, 'active', 1),
      (103, 'SR-14', 'SR14', 'SR-14', 'SR-14', 'SAKAI', 'Static Roller', 'plant', 20, 20, 'active', 1),
      (104, 'TM-15', 'TM15', 'TM-15', 'TM-15', 'HINO', 'Truck Mixer', 'plant', 10, 10, 'active', 1),
      (105, 'DC-99', 'DC99', 'DC-99', 'WP-9999', 'TOYOTA', 'Double Cab', 'vehicle', 10, 10, 'active', 1),
      (106, 'EX-ZERO', 'EXZERO', 'EX-ZERO', 'EX-ZERO', 'CAT', 'Excavator', 'plant', 20, 20, 'active', 1),
      (107, 'DT-FUEL', 'DTFUEL', 'DT-FUEL', 'DT-FUEL', 'HINO', 'Dump Truck', 'plant', 10, 10, 'active', 1),
      (108, 'TRANSFER-SITE-A', 'TRANSFERSITEA', 'TRANSFER-SITE-A', NULL, NULL, 'Fuel transferred to Site A', 'other', 10, 10, 'active', 0)
  `);

  migration082.runMigration(w1Db.rawDb);
  const m83 = migration083.runMigration(w1Db.rawDb, { forceReseed: true });
  assert.equal(m83.seededSupport, 1, 'DC-99 Double Cab with 0 bills/rates should seed as SUPPORT_NON_HIRING');
  assert.equal(m83.seededTransfer, 1, 'TRANSFER-SITE-A should seed as SITE_TRANSFER');
  assert.equal(w1Db.get('SELECT fleet_role FROM assets WHERE id = 101').fleet_role, 'HIRING_FLEET');
  assert.equal(w1Db.get('SELECT fleet_role FROM assets WHERE id = 105').fleet_role, 'SUPPORT_NON_HIRING');
  assert.equal(w1Db.get('SELECT fleet_role FROM assets WHERE id = 108').fleet_role, 'SITE_TRANSFER');

  // Verify re-running migration 083 without forceReseed preserves manual overrides
  w1Db.run("UPDATE assets SET fleet_role = 'SUPPORT_NON_HIRING' WHERE id = 103");
  migration083.runMigration(w1Db.rawDb);
  assert.equal(w1Db.get('SELECT fleet_role FROM assets WHERE id = 103').fleet_role, 'SUPPORT_NON_HIRING');
  w1Db.run("UPDATE assets SET fleet_role = 'HIRING_FLEET' WHERE id = 103");

  // --- MAINTENANCE PILLARS (2026-06 + 2025-06 + 1908 ghost) ---
  // 101 DT-10 (2026-06):
  //   General Pillar: Job(labour 10,000 + material 25,000 + oil 5,000 = 40,000) + Direct issue net (3*1000 - 1*1000 = 2,000) = 42,000
  //   Other Pillar:
  //     - Service job: oils 8,000 (LINE TOTAL!) + filters 2*1,500 (3,000) + service_parts 2,500 + labour 2,000 = 15,500!
  //     - Tyre issue: 2 * 20,000 (catalog price fallback) = 40,000
  //     - vehicle_driver_other_costs: driver_salary 50,000 (excluded by default!) + other_expenses 3,500 (included!)
  //     => Other Maint (default) = 15,500 + 40,000 + 3,500 = 59,000
  //     => Total Maint for DT-10 = 42,000 + 0 + 59,000 = 101,000
  // 102 HEX-05 (2026-06):
  //   General Pillar: Job(labour 15,000 + material 30,000 = 45,000)
  //   Hose Pillar: Verified INCLUDE_OUR_COST = 12,000
  //   Other Pillar: Job external_cost = 5,000
  //   => Total Maint for HEX-05 = 45,000 + 12,000 + 5,000 = 62,000
  // 103 SR-14 (2026-06, 0 Revenue -> Truly Idle):
  //   Hose Pillar: Auto-backfilled PENDING_REVIEW billed = 9,500
  // 104 TM-15 (2026-06, 0 Revenue -> Working-Unbilled):
  //   General Pillar: Job(labour 10,000 + material 20,000 = 30,000)
  // 105 DC-99 (2026-06, 0 Revenue -> Support Non-Hiring):
  //   General Pillar: Job(labour 5,000 + material 10,000 = 15,000)
  // Orphan (NULL asset_id, 2026-06):
  //   General Pillar: Job(labour 4,500)
  w1Db.run(`
    INSERT INTO job_cards (id, job_no, asset_id, project_id, workshop_id, type, status, description, requested_at, completed_at, labour_cost, material_cost, oil_cost, general_cost, external_cost, other_cost, total_cost)
    VALUES
      (1, '2026/6/R/001', 101, 10, 1, 'repair', 'CLOSED', 'Brake overhaul', '2026-06-05', '2026-06-10', 10000, 25000, 5000, 0, 0, 0, 40000),
      (2, '2026/6/R/002', 102, 20, 1, 'repair', 'CLOSED', 'Boom pin repair', '2026-06-12', '2026-06-18', 15000, 30000, 0, 0, 5000, 0, 50000),
      (3, '2026/6/R/003', 104, 10, 1, 'repair', 'CLOSED', 'Drum roller repair', '2026-06-10', '2026-06-11', 10000, 20000, 0, 0, 0, 0, 30000),
      (4, '2026/6/R/004', 105, 10, 1, 'repair', 'CLOSED', 'Suspension bush replacement', '2026-06-14', '2026-06-15', 5000, 10000, 0, 0, 0, 0, 15000),
      (5, '2025/6/R/009', 101, 10, 1, 'repair', 'CLOSED', 'Prior year job', '2025-06-03', '2025-06-09', 8000, 12000, 0, 0, 0, 0, 20000),
      (6, '2026/6/R/REJ', 101, 10, 1, 'repair', 'REJECTED', 'Rejected job', '2026-06-01', '2026-06-02', 99999, 0, 0, 0, 0, 0, 99999),
      (7, '2026/1/R/BAD', 101, 10, 1, 'repair', 'CLOSED', 'Corrupted 1908 date', '2026-01-19', '1908-03-20', 14900, 0, 0, 0, 0, 0, 14900),
      (8, '2026/6/R/ORPHAN', NULL, 10, 1, 'repair', 'CLOSED', 'Unassigned workshop job', '2026-06-15', '2026-06-16', 4500, 0, 0, 0, 0, 0, 4500)
  `);

  // Mirrored job issue (#501 must NOT double count) + Direct issue (#502 net Rs 2,000) + Voided (#503)
  w1Db.run(`
    INSERT INTO issues (id, asset_id, job_id, description, qty, unit_price, issue_date, voided)
    VALUES
      (501, 101, 1, 'Brake Shoe Kit', 1, 25000, '2026-06-06', 0),
      (502, 101, NULL, 'Air Hose Clamp', 3, 1000, '2026-06-15', 0),
      (503, 101, NULL, 'Voided Part', 2, 5000, '2026-06-15', 1)
  `);
  w1Db.run("INSERT INTO issue_returns (issue_id, qty, return_date, note) VALUES (502, 1, '2026-06-16', 'Returned 1')");

  // Preventive service job on DT-10 including service_parts (Rs 2,500)
  w1Db.run(`
    INSERT INTO service_jobs (id, asset_id, service_date, service_type, parts_subtotal, labour_charge, sundry_amount, grand_total, workshop_id)
    VALUES (701, 101, '2026-06-20', '500h Full Service', 13500, 2000, 0, 15500, 1)
  `);
  w1Db.run("INSERT INTO service_oils (service_id, oil_name, qty, price) VALUES (701, '15W40 Engine Oil', 20, 8000)");
  w1Db.run("INSERT INTO service_filters (service_id, filter_no, filter_no_norm, qty, price) VALUES (701, 'LF-100', 'LF100', 2, 1500)");
  w1Db.run("INSERT INTO service_parts (service_id, description, unit, rate, qty, amount) VALUES (701, 'Air Oil Separator', 'Nos', 2500, 1, 2500)");

  // Tyre issue (catalog price fallback = 2 * 20,000 = 40,000)
  w1Db.run("INSERT INTO tyre_battery_prices (kind, category_norm, category, unit_price) VALUES ('tyre', '1100R20', '11.00R20', 20000)");
  w1Db.run("INSERT INTO tyre_battery_issues (kind, issue_date, vehicle, asset_id, qty, category, category_norm, unit_price) VALUES ('tyre', '2026-06-22', 'DT-10', 101, 2, '11.00R20', '1100R20', NULL)");

  // vehicle_driver_other_costs: salary=50,000 (excluded by default), other_expenses=3,500 (included in Other Maint!)
  w1Db.run(`
    INSERT INTO vehicle_driver_other_costs (asset_id, date, month, project_id, cost_type, driver_name, driver_salary, bata_ot, other_expenses, amount, description)
    VALUES (101, '2026-06-25', '2026-06', 10, 'misc', 'Nimal', 50000, 0, 3500, 53500, 'Driver wage + road towing fee')
  `);

  // Hydraulic Hose Repairs in hydraulic.db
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
  insInv.run('INV/2026/06/004', '2026-06-23', 'HEX-05', 7000, 7000, 'Finalized', intCust.CustomerID, m102, 'EXCLUDE_DUPLICATE', 0, null);

  hdb.prepare('INSERT INTO InvoiceItems (InvoiceID, ItemDescription, Unit, Qty, Rate, Amount, UnitCostAtBilling, MarketBillRate) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(inv1, '3/4 R2 Hydraulic Hose', 'nos', 2, 9000, 18000, 6000, 22000);
  hdb.prepare('INSERT INTO InvoiceItems (InvoiceID, ItemDescription, Unit, Qty, Rate, Amount, UnitCostAtBilling, MarketBillRate) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(inv2, '1/2 R2 Hydraulic Hose', 'nos', 1, 9500, 9500, 6000, 11000);
  const bf = assetBridge.backfillUnlinkedInternalInvoices({ actor: 'test-suite' });
  assert.equal(bf.linked, 1);

  // --- SEPARATE FUEL STREAM (NEVER deducted from Hiring Revenue!) ---
  //   101 DT-10:   100 L = 35,000 (2026-06) + 80 L = 24,000 (2025-06) + voided + 1907 bad date
  //   102 HEX-05:  200 L = 70,000 (2026-06)
  //   103 SR-14:    10 L =  3,500 (1 slip, meter 0 -> yard test fuel -> remains TRULY IDLE!)
  //   104 TM-15:   200 L = 70,000 (4 slips x 50 L, meter 1000 -> 1120 -> WORKING_UNBILLED!)
  //   105 DC-99:    80 L = 28,000 (3 slips -> SUPPORT_WORKING)
  //   107 DT-FUEL:  60 L = 21,000 (2 slips -> FUEL_ONLY / WORKING_UNBILLED)
  //   108 TRANSFER: 500 L = 175,000 (SITE_TRANSFER)
  //   => Total June 2026 Separate Fuel = 35k + 70k + 3.5k + 70k + 28k + 21k + 175k = Rs 402,500 (1,150 L)
  w1Db.run(`
    INSERT INTO fuel_issues (id, issue_no, asset_id, asset_code, vehicle_ref, fuel_type, litres, meter_reading, fuel_price_cents, total_cost_cents, issue_date, is_voided, voided)
    VALUES
      ('fi-1', 'FI-001', 101, 'DT-10', 'DT-10', 'AUTO_DIESEL', 100, 5000, 35000, 3500000, '2026-06-30 17:45:00', 0, 0),
      ('fi-2', 'FI-002', 102, 'HEX-05', 'HEX-05', 'AUTO_DIESEL', 200, 2100, 35000, 7000000, '2026-06-15 09:10:00', 0, 0),
      ('fi-3', 'FI-003', 103, 'SR-14', 'SR-14', 'AUTO_DIESEL', 10, 500, 35000, 350000, '2026-06-12 08:00:00', 0, 0),
      ('fi-4a', 'FI-004A', 104, 'TM-15', 'TM-15', 'AUTO_DIESEL', 50, 1000, 35000, 1750000, '2026-06-05 08:00:00', 0, 0),
      ('fi-4b', 'FI-004B', 104, 'TM-15', 'TM-15', 'AUTO_DIESEL', 50, 1040, 35000, 1750000, '2026-06-10 08:00:00', 0, 0),
      ('fi-4c', 'FI-004C', 104, 'TM-15', 'TM-15', 'AUTO_DIESEL', 50, 1080, 35000, 1750000, '2026-06-18 08:00:00', 0, 0),
      ('fi-4d', 'FI-004D', 104, 'TM-15', 'TM-15', 'AUTO_DIESEL', 50, 1120, 35000, 1750000, '2026-06-25 08:00:00', 0, 0),
      ('fi-5a', 'FI-005A', 105, 'DC-99', 'DC-99', 'AUTO_DIESEL', 30, 8000, 35000, 1050000, '2026-06-04 08:00:00', 0, 0),
      ('fi-5b', 'FI-005B', 105, 'DC-99', 'DC-99', 'AUTO_DIESEL', 25, 8100, 35000, 875000, '2026-06-14 08:00:00', 0, 0),
      ('fi-5c', 'FI-005C', 105, 'DC-99', 'DC-99', 'AUTO_DIESEL', 25, 8220, 35000, 875000, '2026-06-24 08:00:00', 0, 0),
      ('fi-7a', 'FI-007A', 107, 'DT-FUEL', 'DT-FUEL', 'AUTO_DIESEL', 60, 400, 35000, 2100000, '2026-06-19 09:00:00', 0, 0),
      ('fi-8', 'FI-008', 108, 'TRANSFER-SITE-A', 'TRANSFER-SITE-A', 'AUTO_DIESEL', 500, NULL, 35000, 17500000, '2026-06-20 09:00:00', 0, 0),
      ('fi-void', 'FI-VOID', 101, 'DT-10', 'DT-10', 'AUTO_DIESEL', 50, 5000, 35000, 1750000, '2026-06-10 11:00:00', 1, 1),
      ('fi-2025', 'FI-2025', 101, 'DT-10', 'DT-10', 'AUTO_DIESEL', 80, 4200, 30000, 2400000, '2025-06-12 08:00:00', 0, 0),
      ('fi-bad', 'FI-BAD', 101, 'DT-10', 'DT-10', 'AUTO_DIESEL', 15, 0, 28600, 429000, '1907-10-14 10:37:18', 0, 0)
  `);

  // --- HIRING REVENUE (with Credit Note test!) ---
  //   101 DT-10 (2026-06): ISSUED rental 250,000 - bd 20,000 - credit_note 10,000 = 220,000
  //   102 HEX-05 (2026-06): DRAFT rental 200,000
  //   => Total Hiring Revenue (incl. DRAFT) = 420,000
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
       20000000, 1, 1, 1,
       20000000, 0, 0, 0, 0,
       20000000, 0.025, 500000, 0.18, 3690000, 24190000, 'DRAFT'),
      ('fb-void', 'HB-2026-06-VOID', 2026, 6, '2026-06', '2026-06-01', '2026-06-30',
       103, 'SR-14', 20, 'CEP-03 Galagedara', 'DRY', 'MONTHLY',
       9990000, 1, 1, 1,
       9990000, 0, 0, 0, 0,
       9990000, 0, 0, 0, 0, 9990000, 'VOID')
  `);
  w1Db.run("INSERT INTO fleet_credit_notes (id, credit_note_no, bill_id, amount_cents, reason) VALUES ('cn-1', 'CN-001', 'fb-1', 1000000, 'Rate adjustment')");

  createUser('admin1', 'Pass1234!', ['admin']);
  createUser('viewer1', 'Pass1234!', ['viewer']);
  createUser('blocked1', 'Pass1234!', ['blocked_role']);

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  cookies.admin = await loginAs('admin1', 'Pass1234!');
  cookies.viewer = await loginAs('viewer1', 'Pass1234!');
  cookies.blocked = await loginAs('blocked1', 'Pass1234!');
});

test('1. Strict Excl.-Fuel Rule: Fuel is tracked separately & NEVER deducted from Hiring Revenue', async () => {
  const { status, body } = await req('GET', '/api/reports/teardown/summary?mode=month&year=2026&month=6&hide_zero_activity=0');
  assert.equal(status, 200);

  const t = body.totals;
  // Pillar 1 (General): DT-10(42k) + HEX-05(45k) + TM-15(30k) + DC-99(15k) + Orphan(4.5k) = 136,500
  // Pillar 2 (Hose):    HEX-05(12k) + SR-14(9.5k) = 21,500
  // Pillar 3 (Service): DT-10(15.5k svc incl. service_parts) = 15,500 (DEDICATED PILLAR!)
  // Pillar 4 (Other):   DT-10(40k tyre + 3.5k other_exp = 43.5k) + HEX-05(5k ext) = 48,500
  // Total Maintenance (Excl. Fuel) = 136,500 + 21,500 + 15,500 + 48,500 = 222,000
  // Hiring Revenue = DT-10(250k - 20k bd - 10k CN = 220k) + HEX-05(200k draft) = 420,000
  // Net Profit (Excl. Fuel) = 420,000 - 222,000 = +198,000 (NOT 198,000 - 402,500 fuel!)
  // Separate Fuel = 402,500 (1,150 L)
  assert.equal(t.fuel_not_deducted, true);
  assert.equal(t.general_repair_cost, 136500);
  assert.equal(t.hose_repair_cost, 21500);
  assert.equal(t.service_cost, 15500);
  assert.equal(t.other_maintenance_cost, 48500);
  assert.equal(t.total_maintenance_cost, 222000);
  assert.equal(t.total_cost, 222000, 'total_cost must strictly exclude fuel');
  assert.equal(
    t.cents.general_repair + t.cents.hose_repair + t.cents.service_cost + t.cents.other_maintenance,
    t.cents.total_maintenance,
    '4 Maintenance Pillars must sum to exact integer-cent total_maintenance'
  );
  assert.equal(t.service_breakdown.oils, 8000);
  assert.equal(t.service_breakdown.filters, 3000);
  assert.equal(t.service_breakdown.parts_consumables, 2500);
  assert.equal(t.service_breakdown.labour_sundry, 2000);
  assert.equal(t.service_breakdown.internal_count, 1);
  assert.equal(t.hiring_revenue, 420000);
  assert.equal(t.net_profit_excl_fuel, 198000);
  assert.equal(t.net_profit, 198000);
  assert.equal(t.fuel_cost, 402500);
  assert.equal(t.fuel_litres, 1150);

  // Driver salary toggle (include_driver_wages=1) adds Rs 50,000 to Other Maint (48.5k -> 98.5k, Net -> 148k)
  const rWithWages = await req('GET', '/api/reports/teardown/summary?mode=month&year=2026&month=6&include_driver_wages=1');
  assert.equal(rWithWages.status, 200);
  assert.equal(rWithWages.body.totals.service_cost, 15500);
  assert.equal(rWithWages.body.totals.other_maintenance_cost, 98500);
  assert.equal(rWithWages.body.totals.net_profit_excl_fuel, 148000);

  // include_services=0 removes dedicated service_cost completely
  const rNoSvc = await req('GET', '/api/reports/teardown/summary?mode=month&year=2026&month=6&include_services=0');
  assert.equal(rNoSvc.status, 200);
  assert.equal(rNoSvc.body.totals.service_cost, 0);
  assert.equal(rNoSvc.body.totals.total_maintenance_cost, 206500);
});

test('2. Active vs Idle / Non-Hiring Split & Working-Unbilled Detection reconcile to exact cent', async () => {
  const { status, body } = await req('GET', '/api/reports/teardown/summary?mode=month&year=2026&month=6&hide_zero_activity=0');
  assert.equal(status, 200);

  const sp = body.financial_split;
  // Active Earning (DT-10 + HEX-05): Rev = 420,000, Active Maint = 101,000 + 62,000 = 163,000 -> Active Net = +257,000
  // Idle / Non-Hiring Drain (SR-14 9,500 + TM-15 30,000 + DC-99 15,000) = 54,500
  //   - Truly Idle Hiring (SR-14, 1 slip 10 L yard test fuel): 9,500
  //   - Working-Unbilled Hiring (TM-15, 4 slips 200 L + meter moved): 30,000
  //   - Support Non-Hiring (DC-99 Double Cab): 15,000
  // Unallocated Workshop Maint (Orphan job): 4,500
  // Overall Net Excl. Fuel = 257,000 - 54,500 - 4,500 = +198,000!
  assert.equal(sp.counts.active_earning, 2);
  assert.equal(sp.counts.idle_cost_drain, 3);
  assert.equal(sp.counts.working_unbilled, 2); // TM-15 (with maint) + DT-FUEL (fuel only, >= 50L)
  assert.equal(sp.counts.fuel_only, 2);        // DT-FUEL + TRANSFER-SITE-A
  assert.equal(sp.counts.zero_activity, 1);    // EX-ZERO

  assert.equal(sp.active_hiring_revenue, 420000);
  assert.equal(sp.active_maintenance_cost, 163000);
  assert.equal(sp.active_fleet_net_profit, 257000);
  assert.equal(sp.idle_repair_drain, 54500);
  assert.equal(sp.idle_drain_breakdown.truly_idle_hiring, 9500);
  assert.equal(sp.idle_drain_breakdown.working_unbilled_hiring, 30000);
  assert.equal(sp.idle_drain_breakdown.support_non_hiring, 15000);
  assert.equal(sp.unallocated_maintenance_cost, 4500);
  assert.equal(sp.overall_net_excl_fuel, 198000);
  assert.equal(sp.separate_fuel_cost, 402500);

  // Exact integer-cent accounting identity
  assert.equal(
    sp.cents.active_fleet_net_profit - sp.cents.idle_repair_drain - sp.cents.unallocated_maintenance,
    sp.cents.overall_net_excl_fuel
  );

  // Verify individual operational status badges
  const byCode = Object.fromEntries(body.vehicles.map((v) => [v.code, v]));
  assert.equal(byCode['DT-10'].activity_status, 'ACTIVE_EARNING');
  assert.equal(byCode['DT-10'].operational_status, 'WORKING_BILLED');
  assert.equal(byCode['SR-14'].activity_status, 'IDLE_COST_DRAIN');
  assert.equal(byCode['SR-14'].operational_status, 'IDLE_COST_DRAIN', '1 slip 10 L yard fuel must stay TRULY IDLE');
  assert.equal(byCode['SR-14'].possible_missed_billing, false);
  assert.equal(byCode['TM-15'].activity_status, 'IDLE_COST_DRAIN');
  assert.equal(byCode['TM-15'].operational_status, 'WORKING_UNBILLED', '4 slips 200 L + meter delta must flag WORKING_UNBILLED');
  assert.equal(byCode['TM-15'].possible_missed_billing, true);
  assert.equal(byCode['TM-15'].working_signals.meter_delta, 120);
  assert.equal(byCode['DC-99'].operational_status, 'SUPPORT_WORKING');
  assert.equal(byCode['DT-FUEL'].activity_status, 'FUEL_ONLY');
  assert.equal(byCode['TRANSFER-SITE-A'].operational_status, 'SITE_TRANSFER');
  assert.equal(byCode['EX-ZERO'].activity_status, 'ZERO_ACTIVITY');

  // Verify exact Section reconciliation across Maintenance, Revenue, Net Excl. Fuel, and Separate Fuel
  const secMaintSum = body.sections.reduce((acc, s) => acc + s.cents.total_maintenance, 0);
  const secRevSum = body.sections.reduce((acc, s) => acc + s.cents.hiring_revenue, 0);
  const secFuelSum = body.sections.reduce((acc, s) => acc + s.cents.fuel_cost, 0);
  const secActiveNetSum = body.sections.reduce((acc, s) => acc + s.financial_split.cents.active_fleet_net_profit, 0);
  const secIdleDrainSum = body.sections.reduce((acc, s) => acc + s.financial_split.cents.idle_repair_drain, 0);
  assert.equal(secMaintSum, body.totals.cents.total_maintenance);
  assert.equal(secRevSum, body.totals.cents.hiring_revenue);
  assert.equal(secFuelSum, body.totals.cents.fuel_cost);
  assert.equal(secActiveNetSum, sp.cents.active_fleet_net_profit);
  assert.equal(secIdleDrainSum, sp.cents.idle_repair_drain);
});

test('3. Activity filters, Hide Zero-Activity toggle, Fleet Role filter & configurable Fuel thresholds work cleanly', async () => {
  // hide_zero_activity=1 hides EX-ZERO without changing monetary totals
  const rHide = await req('GET', '/api/reports/teardown/summary?mode=month&year=2026&month=6&hide_zero_activity=1');
  assert.equal(rHide.status, 200);
  assert.equal(rHide.body.vehicles.some((v) => v.code === 'EX-ZERO'), false);
  assert.equal(rHide.body.totals.net_profit_excl_fuel, 198000);

  // activity_status=idle_cost_drain returns ONLY the 3 non-earning cost-drain vehicles while keeping full KPI split intact
  const rIdle = await req('GET', '/api/reports/teardown/summary?mode=month&year=2026&month=6&activity_status=idle_cost_drain');
  assert.equal(rIdle.status, 200);
  assert.deepEqual(rIdle.body.vehicles.map((v) => v.code).sort(), ['DC-99', 'SR-14', 'TM-15']);
  assert.equal(rIdle.body.financial_split.active_fleet_net_profit, 257000);

  // activity_status=working_unbilled returns TM-15 and DT-FUEL
  const rUnb = await req('GET', '/api/reports/teardown/summary?mode=month&year=2026&month=6&activity_status=working_unbilled');
  assert.equal(rUnb.status, 200);
  assert.deepEqual(rUnb.body.vehicles.map((v) => v.code).sort(), ['DT-FUEL', 'TM-15']);

  // fleet_role=SUPPORT_NON_HIRING scopes totals strictly to DC-99 (15,000 maint, 0 rev, 28,000 separate fuel)
  const rSup = await req('GET', '/api/reports/teardown/summary?mode=month&year=2026&month=6&fleet_role=SUPPORT_NON_HIRING');
  assert.equal(rSup.status, 200);
  assert.equal(rSup.body.vehicles.length, 1);
  assert.equal(rSup.body.totals.total_maintenance_cost, 15000);
  assert.equal(rSup.body.totals.fuel_cost, 28000);
  assert.equal(rSup.body.totals.net_profit_excl_fuel, -15000);
});

test('4. Yearly (12-Month Jan-Dec) & YoY series carry Excl.-Fuel & Active/Idle split per period', async () => {
  const rYear = await req('GET', '/api/reports/teardown/summary?mode=year&year=2026');
  assert.equal(rYear.status, 200);
  assert.equal(rYear.body.monthly_series.length, 12);
  const jun = rYear.body.monthly_series[5];
  assert.equal(jun.ym, '2026-06');
  assert.equal(jun.financial_split.active_fleet_net_profit, 257000);
  assert.equal(jun.financial_split.idle_repair_drain, 54500);
  assert.equal(jun.financial_split.overall_net_excl_fuel, 198000);
  assert.equal(jun.financial_split.separate_fuel_cost, 402500);

  // YoY excludes 1907/1908 ghost dates
  const rYoy = await req('GET', '/api/reports/teardown/summary?mode=yoy');
  assert.equal(rYoy.status, 200);
  assert.deepEqual(rYoy.body.yearly_series.map((y) => y.year), [2025, 2026]);
  const y2025 = rYoy.body.yearly_series.find((y) => y.year === 2025);
  assert.equal(y2025.general_repair_cost, 20000);
  assert.equal(y2025.total_maintenance_cost, 20000); // Fuel (24,000) NOT included!
  assert.equal(y2025.fuel_cost, 24000);
  assert.equal(y2025.net_profit_excl_fuel, -20000);
});

test('5. Single-Vehicle Deep Teardown returns dedicated service_records, other_maintenance, and separate fuel_logs', async () => {
  const { status, body } = await req('GET', '/api/reports/teardown/vehicle/101?mode=month&year=2026&month=6');
  assert.equal(status, 200);
  assert.equal(body.asset.code, 'DT-10');
  assert.equal(body.asset.fleet_role, 'HIRING_FLEET');
  assert.equal(body.classification.activity_status, 'ACTIVE_EARNING');
  assert.equal(body.summary.general_repair_cost, 42000);
  assert.equal(body.summary.service_cost, 15500);           // Dedicated Service Cost Pillar (oils 8k + filters 3k + parts 2.5k + labour 2k)
  assert.equal(body.summary.other_maintenance_cost, 43500); // Tyre(40k) + Other(3.5k) — excludes Service Cost!
  assert.equal(body.summary.total_maintenance_cost, 101000);
  assert.equal(body.summary.hiring_revenue, 220000);        // 250k - 20k bd - 10k credit note
  assert.equal(body.summary.net_profit_excl_fuel, 119000);
  assert.equal(body.summary.fuel_cost, 35000);              // Tracked separately!
  assert.equal(body.items.service_records.length, 1);
  assert.equal(body.items.service_records[0].service_parts_cost, 2500);
  assert.equal(body.items.service_records[0].total_cost, 15500);
  assert.equal(body.items.other_maintenance.service_jobs, undefined, 'other_maintenance must not duplicate service_records');
  assert.equal(body.items.other_maintenance.driver_other_costs.length, 1);
  assert.equal(body.items.fuel_logs.length, 1);
});

test('5B. Stage 2 Service Data Dedup, External Vendor, Voided, Standalone Service Job Cards, Idle Service Drain & Overlap Advisory', async () => {
  // Seed dedicated July 2026 fixtures to verify all 7 Stage 2 Service Cost & double-counting rules cleanly
  // 1. Oil product for stock_ledger tests
  const prodInfo = w1Db.run("INSERT INTO products (code, name, category, unit, unit_price, stock_qty) VALUES ('15W40-SVC', '15W40 Service Oil', 'Lubricant', 'L', 1200, 500)");
  const oilProdId = Number(prodInfo.lastInsertRowid);

  // 2. Internal Workshop service on EX-ZERO (106, Rs 0 Revenue -> must become IDLE_COST_DRAIN!)
  //    Oils 6,000 + Filters 2,000 + Labour 1,500 = 9,500
  //    PLUS linked stock_ledger row (consumer_type='service', service_id=801) Rs 6,000 -> MUST NOT double count in General Repair!
  //    PLUS linked issues row (service_id=801) Rs 2,000 -> MUST NOT double count in General Repair!
  w1Db.run(`
    INSERT INTO service_jobs (id, asset_id, service_date, service_type, performed_by_type, meter_reading, meter_unit,
                              parts_subtotal, labour_charge, sundry_amount, external_service_charge, grand_total, status, workshop_id)
    VALUES (801, 106, '2026-07-10', 'Oil & Filter Service', 'INTERNAL_WORKSHOP', 1420, 'HRS', 8000, 1500, 0, 0, 9500, 'ACTIVE', 1)
  `);
  w1Db.run("INSERT INTO service_oils (service_id, oil_name, qty, price) VALUES (801, '15W40 Service Oil', 5, 6000)");
  w1Db.run("INSERT INTO service_filters (service_id, filter_no, filter_no_norm, qty, price) VALUES (801, 'OF-801', 'OF801', 1, 2000)");
  w1Db.run(`
    INSERT INTO stock_ledger (product_id, kind, qty, balance_after, unit_price, asset_id, consumer_type, service_id, txn_date, note, voided)
    VALUES (?, 'issue', -5, 495, 1200, 106, 'service', 801, '2026-07-10', 'Service record #801', 0)
  `, oilProdId);
  w1Db.run(`
    INSERT INTO issues (asset_id, job_id, service_id, description, category, qty, unit_price, issue_date, voided)
    VALUES (106, NULL, 801, 'Service Oil Filter OF-801', 'Filter', 1, 2000, '2026-07-10', 0)
  `);

  // 3. External Vendor service on DT-10 (101): external_service_charge = 25,000 + parts 5,000 = 30,000
  w1Db.run(`
    INSERT INTO service_jobs (id, asset_id, service_date, service_type, performed_by_type, vendor_name, invoice_no,
                              parts_subtotal, labour_charge, sundry_amount, external_service_charge, grand_total, status, workshop_id)
    VALUES (802, 101, '2026-07-12', 'Full Service', 'EXTERNAL_VENDOR', 'Lanka Auto Care', 'INV-EXT-802',
            5000, 0, 0, 25000, 30000, 'ACTIVE', 1)
  `);
  w1Db.run("INSERT INTO service_parts (service_id, description, unit, rate, qty, amount) VALUES (802, 'Coolant Flush Kit', 'Set', 5000, 1, 5000)");

  // 4. VOIDED service on DT-10 (101) Rs 88,000 -> MUST BE COMPLETELY EXCLUDED!
  w1Db.run(`
    INSERT INTO service_jobs (id, asset_id, service_date, service_type, performed_by_type,
                              parts_subtotal, labour_charge, sundry_amount, external_service_charge, grand_total, status, workshop_id)
    VALUES (803, 101, '2026-07-15', 'Hydraulic Service', 'EXTERNAL_VENDOR', 0, 0, 0, 88000, 88000, 'VOIDED', 1)
  `);

  // 5. Linked job_card (type='service') #8010 owned by costed service_jobs #804 (Rs 11,000) -> job_card Rs 11,000 MUST NOT double count!
  w1Db.run(`
    INSERT INTO job_cards (id, job_no, asset_id, project_id, workshop_id, type, status, description, requested_at, completed_at, oil_cost, material_cost, total_cost)
    VALUES (8010, '2026/7/S/010', 102, 20, 1, 'service', 'CLOSED', 'Linked service job card', '2026-07-14', '2026-07-14', 8000, 3000, 11000)
  `);
  w1Db.run(`
    INSERT INTO service_jobs (id, asset_id, job_no, job_card_id, service_date, service_type, performed_by_type,
                              parts_subtotal, labour_charge, sundry_amount, grand_total, status, workshop_id)
    VALUES (804, 102, '2026/7/S/010', 8010, '2026-07-14', '250hr PM', 'INTERNAL_WORKSHOP', 11000, 0, 0, 11000, 'ACTIVE', 1)
  `);
  w1Db.run("INSERT INTO service_oils (service_id, oil_name, qty, price) VALUES (804, 'Engine Oil', 10, 8000)");
  w1Db.run("INSERT INTO service_filters (service_id, filter_no, filter_no_norm, qty, price) VALUES (804, 'FF-804', 'FF804', 1, 3000)");

  // 6. Standalone unlinked job_card (type='service') #8011 on HEX-05 (102) = Rs 7,500 -> routes cleanly into Service Cost Pillar!
  //    AND empty Rs 0 shell service_jobs #805 linked to costed job_card #8012 (Rs 4,500) -> defers cleanly to job_card #8012 into Service Cost!
  w1Db.run(`
    INSERT INTO job_cards (id, job_no, asset_id, project_id, workshop_id, type, status, description, requested_at, completed_at, oil_cost, material_cost, total_cost)
    VALUES
      (8011, '2026/7/S/011', 102, 20, 1, 'service', 'CLOSED', 'Standalone service job card', '2026-07-18', '2026-07-18', 5000, 2500, 7500),
      (8012, '2026/7/S/012', 102, 20, 1, 'service', 'PARTIALLY_CLOSED', 'Shell-linked service job card', '2026-07-22', '2026-07-22', 4500, 0, 4500)
  `);
  w1Db.run(`
    INSERT INTO service_jobs (id, asset_id, job_no, job_card_id, service_date, service_type, performed_by_type,
                              parts_subtotal, labour_charge, sundry_amount, grand_total, status, workshop_id)
    VALUES (805, 102, '2026/7/S/280', 8012, '2026-07-20', NULL, 'INTERNAL_WORKSHOP', 0, 0, 0, 0, 'ACTIVE', 1)
  `);

  // 7. Unlinked direct oil issue on DT-10 (101) within +/-2 days of External Service #802 (2026-07-12 -> issue 2026-07-13, Rs 3,600)
  //    Stays in General Repair (non-blocking) AND triggers diagnostics.service_overlap_warnings!
  w1Db.run(`
    INSERT INTO stock_ledger (product_id, kind, qty, balance_after, unit_price, asset_id, consumer_type, service_id, txn_date, note, voided)
    VALUES (?, 'issue', -3, 492, 1200, 101, 'machine', NULL, '2026-07-13', 'Manual oil top-up near service', 0)
  `, oilProdId);

  const rJul = await req('GET', '/api/reports/teardown/summary?mode=month&year=2026&month=7&hide_zero_activity=1');
  assert.equal(rJul.status, 200);
  const jt = rJul.body.totals;
  const jsp = rJul.body.financial_split;

  // Verify General Repair = ONLY the unlinked direct oil issue (Rs 3,600) — zero leakage from service stock_ledger / issues / service job cards!
  assert.equal(jt.general_repair_cost, 3600);
  assert.equal(jt.hose_repair_cost, 0);
  assert.equal(jt.other_maintenance_cost, 0);

  // Verify Service Cost = EX-ZERO(9,500) + DT-10(30,000; voided 88k excluded) + HEX-05(11,000 linked once + 7,500 standalone + 4,500 shell-deferred = 23,000) = 62,500
  assert.equal(jt.service_cost, 62500);
  assert.equal(jt.total_maintenance_cost, 66100);
  assert.equal(jt.service_breakdown.external_vendor, 25000);
  assert.equal(jt.service_breakdown.service_job_cards, 12000); // 7,500 + 4,500
  assert.equal(jt.service_breakdown.internal_count, 2); // #801, #804 (#805 empty shell skipped!)
  assert.equal(jt.service_breakdown.external_count, 1); // #802
  assert.equal(jt.service_breakdown.job_card_count, 2); // #8011, #8012

  // Verify Idle/0-Revenue vehicle EX-ZERO with ONLY Service Cost is classified IDLE_COST_DRAIN and enters idle_repair_drain!
  const exZero = rJul.body.vehicles.find((v) => v.code === 'EX-ZERO');
  assert.ok(exZero, 'EX-ZERO with Rs 9,500 service cost must be included even when hide_zero_activity=1');
  assert.equal(exZero.activity_status, 'IDLE_COST_DRAIN');
  assert.equal(exZero.service_cost, 9500);
  assert.equal(exZero.general_repair_cost, 0);
  assert.equal(exZero.total_maintenance_cost, 9500);
  assert.equal(jsp.idle_repair_drain, 66100);
  assert.equal(jsp.overall_net_excl_fuel, -66100);

  // Verify +/-2-day Overlap Advisory triggered cleanly for DT-10's unlinked oil issue
  assert.equal(rJul.body.diagnostics.service_overlap_count, 1);
  assert.equal(rJul.body.diagnostics.service_overlap_amount, 3600);
  assert.equal(rJul.body.diagnostics.service_overlap_warnings[0].asset_id, 101);
  assert.equal(rJul.body.diagnostics.service_overlap_warnings[0].nearby_service_id, 802);

  // Verify Vehicle Deep Teardown for HEX-05 (102) in July 2026 shows 3 service_records (1 service_job + 2 service job cards) and 0 general job_cards!
  const rHex = await req('GET', '/api/reports/teardown/vehicle/102?mode=month&year=2026&month=7');
  assert.equal(rHex.status, 200);
  assert.equal(rHex.body.summary.general_repair_cost, 0);
  assert.equal(rHex.body.summary.service_cost, 23000);
  assert.equal(rHex.body.items.general_repairs.job_cards.length, 0);
  assert.equal(rHex.body.items.service_records.length, 3);
  assert.equal(rHex.body.items.service_records.filter((s) => s.is_job_card).length, 2);

  // Verify include_services=0 excludes BOTH service_jobs AND standalone service job cards!
  const rJulNoSvc = await req('GET', '/api/reports/teardown/summary?mode=month&year=2026&month=7&include_services=0');
  assert.equal(rJulNoSvc.status, 200);
  assert.equal(rJulNoSvc.body.totals.service_cost, 0);
  assert.equal(rJulNoSvc.body.totals.general_repair_cost, 3600);
  assert.equal(rJulNoSvc.body.totals.total_maintenance_cost, 3600);
});

test('6. RBAC, Fleet Role PATCH API & Backwards Compatibility', async () => {
  assert.equal((await req('GET', '/api/reports/teardown/summary', { cookie: null })).status, 401);
  assert.equal((await req('GET', '/api/reports/teardown/summary', { cookie: cookies.blocked })).status, 403);

  // Viewer cannot change fleet_role
  const vPatch = await req('PATCH', '/api/reports/teardown/assets/103/fleet-role', {
    cookie: cookies.viewer,
    body: { fleet_role: 'SUPPORT_NON_HIRING' },
  });
  assert.equal(vPatch.status, 403);

  // Admin can update fleet_role and invalid value returns 400
  const bad = await req('PATCH', '/api/reports/teardown/assets/103/fleet-role', { body: { fleet_role: 'INVALID' } });
  assert.equal(bad.status, 400);

  const ok = await req('PATCH', '/api/reports/teardown/assets/103/fleet-role', { body: { fleet_role: 'SUPPORT_NON_HIRING' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.asset.fleet_role, 'SUPPORT_NON_HIRING');

  const logRow = w1Db.get("SELECT action FROM audit_log WHERE entity = 'assets' AND entity_id = 103 AND action = 'update_fleet_role'");
  assert.ok(logRow, 'fleet_role update must be audit-logged');

  // Legacy endpoint still works
  const legacy = await req('GET', '/api/reports/teardown/asset/101');
  assert.equal(legacy.status, 200);
});

test.after(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { hydraulic.shutdown(); } catch (_) {}
  try { w1Db.rawDb.close(); } catch (_) {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
});
