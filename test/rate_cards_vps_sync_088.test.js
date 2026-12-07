'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-mig088-'));
process.env.DB_PATH = path.join(TMP, 'test.db');
process.env.UPLOAD_DIR = path.join(TMP, 'uploads');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.BACKUP_INTERVAL_MINUTES = '0';
delete process.env.MULTIDB;

const { rawDb, migrate, run, get } = require('../src/db');
const auth = require('../src/lib/auth');
const capabilities = require('../src/lib/capabilities');
const mig088 = require('../src/migrate/088_sync_rates_from_vps_canonical');
const app = require('../src/server');

let server;
let baseUrl;
let adminCookie;

async function reqJson(urlPath, { method = 'GET', body = null, cookie = adminCookie } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (body !== null) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, headers: res.headers, body: json };
}

test('Setup fixture DB with pre-088 swapped HEX-27/39, capped tractors/bowsers & bills', async () => {
  migrate();
  capabilities.seedCapabilities();

  run("INSERT OR IGNORE INTO workshops (id, code, name, place, is_default, active) VALUES (1, 'CW', 'Central Workshop', 'Peliyagoda', 1, 1)");
  run("INSERT INTO projects (id, code, name, name_norm, active) VALUES (38, 'CEP03', 'Galagedara Site', 'galagedara site', 1)");

  run(`
    INSERT INTO assets (id, code, code_norm, registration, brand, type, model_no, asset_class, meter_type, current_project_id, status, in_register, created_at, updated_at)
    VALUES
      (10, 'HEX-27', 'HEX27', NULL, 'HYUNDAI', 'Excavator', 'R230LM', 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (11, 'HEX-39', 'HEX39', NULL, 'Hyundai', 'Excavator', 'E55W', 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (12, 'FT-06', 'FT06', 'RD-3536', 'TAFE', 'Farm Tractor', NULL, 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (13, 'FT-04', 'FT04', 'RA-3052', 'TAFE', 'Farm Tractor', '45DI', 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (14, 'DB-02', 'DB02', '68-5115', NULL, 'Diesel Bowser', NULL, 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (15, 'TB-04', 'TB04', NULL, NULL, 'Tractor Bowser', NULL, 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (16, 'BS-01', 'BS01', '43-3416', 'ASHOK LEYLAND', 'Bitumen Bowser', NULL, 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (17, '3 ton roller', '3TONROLLER', NULL, NULL, 'Vibrating Roller', NULL, 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (18, 'DT-15', 'DT15', NULL, 'TATA', 'Dump Truck', '1618', 'vehicle', 'KM', 38, 'active', 1, datetime('now'), datetime('now')),
      (19, 'TB-10', 'TB10', 'RY-0304', NULL, 'Tractor Bowser', NULL, 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now'))
  `);

  run(`
    INSERT INTO fleet_rental_rates (
      id, asset_id, category_name, rate_basis, rate_cents,
      dry_rate_cents, wet_rate_cents, fully_wet_rate_cents,
      hr_dry_cents, hr_wet_cents, hr_fw_cents,
      dy_dry_cents, dy_wet_cents, dy_fw_cents,
      km_dry_cents, km_wet_cents, km_fw_cents,
      fuel_cons_econ, fuel_cons_typ, fuel_cons_heavy,
      equip_type, default_basis, fuel_cons_basis, source_label
    ) VALUES
      ('r-hex27', 10, 'Excavator', 'HOURLY', 162000, 162000, 240000, 360000, 162000, 240000, 360000, 620000, 910000, 1370000, NULL, NULL, NULL, 4.5, 6.2, 8.4, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9'),
      ('r-hex39', 11, 'Excavator', 'HOURLY', 435000, 435000, 515000, 966000, 435000, 515000, 966000, 1650000, 1960000, 3670000, NULL, NULL, NULL, 9.9, 13.7, 18.5, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9'),
      ('r-ft06', 12, 'Farm Tractor', 'HOURLY', 94000, 94000, 172000, 172000, 94000, 172000, 172000, 360000, 650000, 650000, NULL, NULL, NULL, 3.5, 4.8, 6.5, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9'),
      ('r-ft04', 13, 'Farm Tractor', 'HOURLY', 83000, 83000, 151000, 151000, 83000, 151000, 151000, 320000, 570000, 570000, NULL, NULL, NULL, 3.5, 4.8, 6.5, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9'),
      ('r-db02', 14, 'Diesel Bowser', 'HOURLY', 78000, 78000, 142000, 142000, 78000, 142000, 142000, 300000, 540000, 540000, NULL, NULL, NULL, 3.6, 5.0, 6.8, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9'),
      ('r-tb04', 15, 'Tractor Bowser', 'HOURLY', 55000, 55000, 101000, 101000, 55000, 101000, 101000, 210000, 380000, 380000, NULL, NULL, NULL, 3.2, 4.5, 6.1, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9'),
      ('r-bs01', 16, 'Bitumen Bowser', 'HOURLY', 101000, 101000, 180000, 203000, 101000, 180000, 203000, 380000, 680000, 770000, NULL, NULL, NULL, 4.3, 6.0, 8.1, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9'),
      ('r-3ton', 17, 'Vibrating Roller', 'HOURLY', 113000, 113000, 195000, 226000, 113000, 195000, 226000, 430000, 740000, 860000, NULL, NULL, NULL, 1.9, 2.7, 3.6, 'FLEET', 'DRY', 'hr', 'Vibrating Roller standard rate'),
      ('r-dt15', 18, 'Dump Truck (Tipper)', 'KM', 9500, 9500, 12000, 23000, 143000, 225000, 299000, 540000, 860000, 1140000, 9500, 12000, 23000, 0.2, 0.25, 0.31, 'FLEET', 'WET', 'km', 'DT-15'),
      ('r-tb10', 19, 'Tractor Bowser', 'HOURLY', 87000, 87000, 161000, 161000, 87000, 161000, 161000, 330000, 610000, 610000, NULL, NULL, NULL, 3.2, 4.5, 6.1, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9')
  `);

  // TB-10 has an explicit user edit in audit_log -> Migration 088 must respect it
  run("INSERT INTO audit_log (entity, entity_id, action, after_json) VALUES ('fleet_rental_rate', 19, 'hire.rate.saved', '{\"assetId\":19}')");

  run("INSERT OR IGNORE INTO roles (name, label, is_system, active) VALUES ('admin', 'Administrator', 1, 1)");
  const adminRole = get("SELECT id FROM roles WHERE name = 'admin'");
  const hash = auth.hashPassword('Mig088Pass#2026!');
  run("INSERT INTO users (id, username, full_name, password_hash, active, must_change_password) VALUES (1, 'admin088', 'Admin User', ?, 1, 0)", hash);
  run('INSERT INTO user_roles (user_id, role_id) VALUES (1, ?)', adminRole.id);
  run("INSERT INTO fleet_billing_period_locks (period_key, project_id, locked_by, reason) VALUES ('2026-10', 38, 1, 'Closed')");

  // Bills:
  // 1. Unlocked 2026-11 DRAFT WET bill for HEX-27 at 240000 -> refreshed to 515000
  // 2. Unlocked 2026-11 DRAFT WET bill for HEX-39 at 515000 -> refreshed to 240000
  // 3. Unlocked 2026-11 DRAFT WET bill for FT-06 at 172000 -> refreshed to 175000
  // 4. Locked 2026-10 DRAFT WET bill for HEX-27 at 240000 -> untouched
  // 5. FINAL 2026-11 WET bill for DB-02 at 142000 -> untouched
  run(`
    INSERT INTO fleet_bills (
      id, invoice_number, year, month, period_key, period_start, period_end,
      asset_id, asset_code, project_id, project_name, billing_mode, rate_basis,
      rate_cents, actual_units, minimum_units, billable_units, rental_amount_cents,
      fuel_litres, fuel_cost_cents, breakdown_days, breakdown_deduct_cents,
      subtotal_cents, sscl_rate, sscl_cents, vat_rate, vat_cents, grand_total_cents, status
    ) VALUES
      ('b-hex27-nov', NULL, 2026, 11, '2026-11', '2026-11-01', '2026-11-30', 10, 'HEX-27', 38, 'Galagedara Site', 'WET', 'HOURLY', 240000, 100, 100, 100, 24000000, 0, 0, 0, 0, 24000000, 0.025, 600000, 0.18, 4428000, 29028000, 'DRAFT'),
      ('b-hex39-nov', NULL, 2026, 11, '2026-11', '2026-11-01', '2026-11-30', 11, 'HEX-39', 38, 'Galagedara Site', 'WET', 'HOURLY', 515000, 50, 50, 50, 25750000, 0, 0, 0, 0, 25750000, 0.025, 643750, 0.18, 4750875, 31144625, 'DRAFT'),
      ('b-ft06-nov',  NULL, 2026, 11, '2026-11', '2026-11-01', '2026-11-30', 12, 'FT-06',  38, 'Galagedara Site', 'WET', 'HOURLY', 172000, 40, 40, 40, 6880000,  0, 0, 0, 0, 6880000,  0.025, 172000, 0.18, 1269360, 8321360,  'DRAFT'),
      ('b-hex27-lck', NULL, 2026, 10, '2026-10', '2026-10-01', '2026-10-31', 10, 'HEX-27', 38, 'Galagedara Site', 'WET', 'HOURLY', 240000, 80, 80, 80, 19200000, 0, 0, 0, 0, 19200000, 0.025, 480000, 0.18, 3542400, 23222400, 'DRAFT'),
      ('b-db02-fin', 'INV-088-1', 2026, 11, '2026-11', '2026-11-01', '2026-11-30', 14, 'DB-02', 38, 'Galagedara Site', 'WET', 'HOURLY', 142000, 60, 60, 60, 8520000, 0, 0, 0, 0, 8520000, 0.025, 213000, 0.18, 1571940, 10304940, 'FINAL')
  `);
  run("INSERT INTO fleet_bill_line_items (id, bill_id, item_type, description, quantity, unit_price_cents, amount_cents, is_deduction) VALUES ('li-h27', 'b-hex27-nov', 'RENTAL', 'Rental', 100, 240000, 24000000, 0)");

  await new Promise((resolve) => {
    server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  const login = await reqJson('/api/auth/login', {
    method: 'POST',
    cookie: null,
    body: { username: 'admin088', password: 'Mig088Pass#2026!' },
  });
  assert.equal(login.status, 200);
  adminCookie = login.headers.get('set-cookie').split(';')[0];
});

test.after(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { rawDb.close(); } catch {}
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
});

test('Migration 088 aligns HEX-27/39, uncapped tractors/bowsers, BS-01 & KM ref tiers with VPS while preserving 3 ton roller & manual edits', async () => {
  const res1 = mig088.runMigration(rawDb);
  assert.equal(res1.hourlyUpdated, 7); // HEX-27, HEX-39, FT-06, FT-04, DB-02, TB-04, BS-01
  assert.equal(res1.kmRefUpdated, 1);  // DT-15
  assert.equal(res1.wetChanged, 6);    // all except BS-01
  assert.equal(res1.draftBillsRecalculated, 3);

  const hex27 = get('SELECT * FROM fleet_rental_rates WHERE asset_id = 10');
  assert.equal(hex27.dry_rate_cents, 435000);
  assert.equal(hex27.wet_rate_cents, 515000);
  assert.equal(hex27.fully_wet_rate_cents, 966000);
  assert.equal(hex27.fuel_cons_typ, 6.2);

  const hex39 = get('SELECT * FROM fleet_rental_rates WHERE asset_id = 11');
  assert.equal(hex39.dry_rate_cents, 162000);
  assert.equal(hex39.wet_rate_cents, 240000);
  assert.equal(hex39.fully_wet_rate_cents, 360000);

  const ft06 = get('SELECT * FROM fleet_rental_rates WHERE asset_id = 12');
  assert.equal(ft06.wet_rate_cents, 175000);
  assert.equal(ft06.fully_wet_rate_cents, 172000);

  const ft04 = get('SELECT * FROM fleet_rental_rates WHERE asset_id = 13');
  assert.equal(ft04.dry_rate_cents, 67000);
  assert.equal(ft04.wet_rate_cents, 165000);
  assert.equal(ft04.fully_wet_rate_cents, 151000);

  const db02 = get('SELECT * FROM fleet_rental_rates WHERE asset_id = 14');
  assert.equal(db02.wet_rate_cents, 160000);
  assert.equal(db02.fully_wet_rate_cents, 142000);

  const tb04 = get('SELECT * FROM fleet_rental_rates WHERE asset_id = 15');
  assert.equal(tb04.wet_rate_cents, 135000);
  assert.equal(tb04.fully_wet_rate_cents, 102000);

  const bs01 = get('SELECT * FROM fleet_rental_rates WHERE asset_id = 16');
  assert.equal(bs01.dry_rate_cents, 102000);
  assert.equal(bs01.rate_cents, 102000);

  // 3 ton roller preserved at local 1,950 (not overwritten with VPS 2,260)
  assert.equal(get('SELECT wet_rate_cents FROM fleet_rental_rates WHERE asset_id = 17').wet_rate_cents, 195000);

  // DT-15 keeps KM primary tiers and restores VPS hr_wet_cents = 220000
  const dt15 = get('SELECT * FROM fleet_rental_rates WHERE asset_id = 18');
  assert.equal(dt15.km_dry_cents, 9500);
  assert.equal(dt15.km_wet_cents, 12000);
  assert.equal(dt15.hr_wet_cents, 220000);

  // Manual audit_log edit preserved
  assert.equal(get('SELECT wet_rate_cents FROM fleet_rental_rates WHERE asset_id = 19').wet_rate_cents, 161000);

  // Bills: unlocked open 2026-11 drafts refreshed; locked & FINAL untouched
  assert.equal(get("SELECT rate_cents FROM fleet_bills WHERE id = 'b-hex27-nov'").rate_cents, 515000);
  assert.equal(get("SELECT unit_price_cents FROM fleet_bill_line_items WHERE id = 'li-h27'").unit_price_cents, 515000);
  assert.equal(get("SELECT rate_cents FROM fleet_bills WHERE id = 'b-hex39-nov'").rate_cents, 240000);
  assert.equal(get("SELECT rate_cents FROM fleet_bills WHERE id = 'b-ft06-nov'").rate_cents, 175000);
  assert.equal(get("SELECT rate_cents FROM fleet_bills WHERE id = 'b-hex27-lck'").rate_cents, 240000);
  assert.equal(get("SELECT rate_cents FROM fleet_bills WHERE id = 'b-db02-fin'").rate_cents, 142000);

  // Idempotent second run
  const res2 = mig088.runMigration(rawDb);
  assert.deepEqual(res2, { hourlyUpdated: 0, kmRefUpdated: 0, wetChanged: 0, draftBillsRecalculated: 0 });

  // Editing FT-06 (wet > fw) via POST /api/hire/rates succeeds cleanly
  const editFt06 = await reqJson('/api/hire/rates', {
    method: 'POST',
    body: {
      id: 'r-ft06',
      assetId: 12,
      rateBasis: 'HOURLY',
      fuelConsBasis: 'hr',
      dryRateCents: 94000,
      wetRateCents: 175000,
      fullyWetRateCents: 172000,
    },
  });
  assert.equal(editFt06.status, 201);
});
