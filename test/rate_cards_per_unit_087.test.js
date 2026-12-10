'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-mig087-'));
process.env.DB_PATH = path.join(TMP, 'test.db');
process.env.UPLOAD_DIR = path.join(TMP, 'uploads');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.BACKUP_INTERVAL_MINUTES = '0';
delete process.env.MULTIDB;

const { rawDb, migrate, run, get } = require('../src/db');
const auth = require('../src/lib/auth');
const capabilities = require('../src/lib/capabilities');
const mig087 = require('../src/migrate/087_sync_per_unit_2026_rates');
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

test('Setup fixture DB with pre-087 rates, clones, tractors, KM trucks & bills', async () => {
  migrate();
  capabilities.seedCapabilities();

  run("INSERT OR IGNORE INTO workshops (id, code, name, place, is_default, active) VALUES (1, 'CW', 'Central Workshop', 'Peliyagoda', 1, 1)");
  run("INSERT INTO projects (id, code, name, name_norm, active) VALUES (38, 'CEP03', 'Galagedara Site', 'galagedara site', 1)");

  run(`
    INSERT INTO assets (id, code, code_norm, registration, brand, type, model_no, asset_class, meter_type, current_project_id, status, in_register, created_at, updated_at)
    VALUES
      (10, 'VR-59', 'VR59', NULL, NULL, 'Vibrating Roller', 'CC-1250', 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (11, 'SR-13', 'SR13', NULL, 'DYNAPAC', 'Static Roller', 'CA250D', 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (12, 'LB-15', 'LB15', 'ZB-1047', 'JCB', 'Backhoe Loader', '570ST', 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (13, 'HEX-42', 'HEX42', NULL, 'CASE', 'Excavator', 'CX220C', 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (14, '3 ton roller', '3TONROLLER', NULL, 'SAKAI', 'Vibrating Roller', NULL, 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (15, 'PTR-010', 'PTR010', NULL, NULL, 'Pneumatic Roller', NULL, 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (16, 'TB-10', 'TB10', 'RY-0304', 'TRACTOR', 'Tractor Bowser', NULL, 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (17, 'FT-06', 'FT06', 'RD-3536', 'TRACTOR', 'Farm Tractor', NULL, 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (18, '48-8072', '488072', '48-8072', NULL, 'Water Bowser', NULL, 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (19, 'DT-52', 'DT52', 'LA-4229', 'TATA', 'Dump Truck', '1613', 'vehicle', 'KM', 38, 'active', 1, datetime('now'), datetime('now')),
      (20, 'VR-01', 'VR01', NULL, NULL, 'Vibrating Roller', NULL, 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (21, 'PA-4880', 'PA4880', 'PA-4880', NULL, 'Excavator', NULL, 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now'))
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
      ('r-vr59', 10, 'Vibrating Roller', 'HOURLY', 113000, 113000, 190000, 226000, 113000, 190000, 226000, 430000, 740000, 860000, NULL, NULL, NULL, 1.9, 2.7, 3.6, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9'),
      ('r-sr13', 11, 'Static Roller', 'HOURLY', 133000, 133000, 210000, 267000, 133000, 210000, 267000, 510000, 820000, 1010000, NULL, NULL, NULL, 4.9, 6.8, 9.2, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9'),
      ('r-lb15', 12, 'Backhoe Loader', 'HOURLY', 184000, 184000, 260000, 382000, 184000, 260000, 382000, 700000, 1010000, 1450000, NULL, NULL, NULL, 4.3, 6.0, 8.1, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9'),
      ('r-hex42', 13, 'Excavator', 'HOURLY', 473000, 473000, 550000, 1051000, 473000, 550000, 1051000, 1800000, 2110000, 3990000, NULL, NULL, NULL, 9.9, 13.7, 18.5, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9'),
      ('r-3ton', 14, 'Vibrating Roller', 'HOURLY', 113000, 113000, 190000, 226000, 113000, 190000, 226000, 430000, 740000, 860000, NULL, NULL, NULL, NULL, NULL, NULL, 'FLEET', 'DRY', 'hr', 'Vibrating Roller standard rate'),
      ('r-ptr10', 15, 'Pneumatic Roller', 'HOURLY', 164000, 164000, 240000, 324000, 164000, 240000, 324000, 620000, 930000, 1230000, NULL, NULL, NULL, 6.5, 9.0, 12.2, 'FLEET', 'WET', 'hr', 'Copied standard rate from PTR-03 (PTR)'),
      ('r-tb10', 16, 'Tractor Bowser', 'HOURLY', 87000, 87000, 161000, 161000, 87000, 161000, 161000, 330000, 610000, 610000, NULL, NULL, NULL, 3.2, 4.5, 6.1, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9'),
      ('r-ft06', 17, 'Farm Tractor', 'HOURLY', 94000, 94000, 170000, 172000, 94000, 170000, 172000, 360000, 650000, 650000, NULL, NULL, NULL, 3.5, 4.8, 6.5, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9'),
      ('r-488072', 18, 'Water Bowser', 'HOURLY', 87000, 87000, 165000, 171000, 87000, 165000, 171000, 330000, 630000, 650000, NULL, NULL, NULL, 4.3, 6.0, 8.1, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9'),
      ('r-dt52', 19, 'Dump Truck (Tipper)', 'KM', 9500, 9500, 12000, 23000, 112000, 189000, 234000, 430000, 730000, 890000, 9500, 12000, 23000, 0.2, 0.25, 0.31, 'FLEET', 'WET', 'km', 'DT-52'),
      ('r-vr01', 20, 'Vibrating Roller', 'HOURLY', 179000, 179000, 255000, 359000, 179000, 255000, 359000, 680000, 990000, 1360000, NULL, NULL, NULL, 1.1, 1.5, 2.0, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9'),
      ('r-pa4880', 21, 'HEX', 'HOURLY', 560000, 0, 560000, 560000, NULL, 560000, 560000, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'FLEET', 'WET', 'hr', 'Site summary rate for PA-4880')
  `);

  // VR-01 has an explicit manual save in audit_log -> 087 must leave it at 255000
  run("INSERT INTO audit_log (entity, entity_id, action, after_json) VALUES ('fleet_rental_rate', 20, 'hire.rate.saved', '{\"assetId\":20}')");

  run("INSERT OR IGNORE INTO roles (name, label, is_system, active) VALUES ('admin', 'Administrator', 1, 1)");
  const adminRole = get("SELECT id FROM roles WHERE name = 'admin'");
  const hash = auth.hashPassword('Mig087Pass#2026!');
  run("INSERT INTO users (id, username, full_name, password_hash, active, must_change_password) VALUES (1, 'admin087', 'Admin User', ?, 1, 0)", hash);
  run('INSERT INTO user_roles (user_id, role_id) VALUES (1, ?)', adminRole.id);
  run("INSERT INTO fleet_billing_period_locks (period_key, project_id, locked_by, reason) VALUES ('2026-10', 38, 1, 'Closed')");

  // Bills:
  // 1. Unlocked 2026-11 DRAFT WET bill for VR-59 at 190000 -> refreshed to 195000
  // 2. Locked 2026-10 DRAFT WET bill for SR-13 at 210000 -> untouched
  // 3. Historical 2026-08 legacy hourly/w DRAFT bill for VR-59 at 190000 -> untouched
  // 4. FINAL 2026-11 WET bill for LB-15 at 260000 -> untouched
  run(`
    INSERT INTO fleet_bills (
      id, invoice_number, year, month, period_key, period_start, period_end,
      asset_id, asset_code, project_id, project_name, billing_mode, rate_basis,
      rate_cents, actual_units, minimum_units, billable_units, rental_amount_cents,
      fuel_litres, fuel_cost_cents, breakdown_days, breakdown_deduct_cents,
      subtotal_cents, sscl_rate, sscl_cents, vat_rate, vat_cents, grand_total_cents, status
    ) VALUES
      ('b-vr59-nov', NULL, 2026, 11, '2026-11', '2026-11-01', '2026-11-30', 10, 'VR-59', 38, 'Galagedara Site', 'WET', 'HOURLY', 190000, 100, 100, 100, 19000000, 50, 1910000, 0, 0, 20910000, 0.025, 522750, 0.18, 3857895, 25290645, 'DRAFT'),
      ('b-sr13-locked', NULL, 2026, 10, '2026-10', '2026-10-01', '2026-10-31', 11, 'SR-13', 38, 'Galagedara Site', 'WET', 'HOURLY', 210000, 50, 50, 50, 10500000, 0, 0, 0, 0, 10500000, 0.025, 262500, 0.18, 1937250, 12699750, 'DRAFT'),
      ('b-vr59-aug', NULL, 2026, 8, '2026-08', '2026-08-01', '2026-08-31', 10, 'VR-59', 38, 'Galagedara Site', 'hourly', 'w', 190000, 40, 40, 40, 7600000, 0, 0, 0, 0, 7600000, 0.025, 190000, 0.18, 1402200, 9192200, 'DRAFT'),
      ('b-lb15-final', 'INV-087-1', 2026, 11, '2026-11', '2026-11-01', '2026-11-30', 12, 'LB-15', 38, 'Galagedara Site', 'WET', 'HOURLY', 260000, 80, 80, 80, 20800000, 0, 0, 0, 0, 20800000, 0.025, 520000, 0.18, 3837600, 25157600, 'FINAL')
  `);
  run("INSERT INTO fleet_bill_line_items (id, bill_id, item_type, description, quantity, unit_price_cents, amount_cents, is_deduction) VALUES ('li-vr59-r', 'b-vr59-nov', 'RENTAL', 'Rental', 100, 190000, 19000000, 0)");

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
    body: { username: 'admin087', password: 'Mig087Pass#2026!' },
  });
  assert.equal(login.status, 200);
  adminCookie = login.headers.get('set-cookie').split(';')[0];
});

test.after(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { rawDb.close(); } catch {}
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
});

test('Migration 087 updates VR-59 (1950), SR-13 (2150) & 2026 per-unit rates while preserving consumption bands, caps, and locked/legacy bills', async () => {
  const res1 = mig087.runMigration(rawDb);
  assert.equal(res1.hourlyUpdated, 7); // VR-59, SR-13, LB-15, HEX-42, 3 ton roller, PTR-010, FT-06
  assert.equal(res1.kmRefUpdated, 1); // DT-52 hourly/daily reference tiers
  assert.equal(res1.wetChanged, 7);
  assert.equal(res1.draftBillsRecalculated, 1);

  const vr59 = get('SELECT * FROM fleet_rental_rates WHERE asset_id = 10');
  assert.equal(vr59.wet_rate_cents, 195000);
  assert.equal(vr59.hr_wet_cents, 195000);
  assert.equal(vr59.dry_rate_cents, 113000);
  assert.equal(vr59.fully_wet_rate_cents, 226000);
  assert.equal(vr59.fuel_cons_typ, 2.7); // v9 calibrated consumption preserved

  const sr13 = get('SELECT * FROM fleet_rental_rates WHERE asset_id = 11');
  assert.equal(sr13.wet_rate_cents, 215000);
  assert.equal(sr13.hr_wet_cents, 215000);
  assert.equal(sr13.fuel_cons_typ, 6.8);

  const lb15 = get('SELECT * FROM fleet_rental_rates WHERE asset_id = 12');
  assert.equal(lb15.wet_rate_cents, 265000);
  assert.equal(lb15.dy_wet_cents, 1010000);

  const hex42 = get('SELECT * FROM fleet_rental_rates WHERE asset_id = 13');
  assert.equal(hex42.wet_rate_cents, 555000);

  const roller3t = get('SELECT * FROM fleet_rental_rates WHERE asset_id = 14');
  assert.equal(roller3t.wet_rate_cents, 195000);

  const ptr10 = get('SELECT * FROM fleet_rental_rates WHERE asset_id = 15');
  assert.equal(ptr10.wet_rate_cents, 245000);

  // Tractor/Bowser capping: wet <= fully_wet, plus plate-coded machinery (48-8072) untouched at 165000
  const tb10 = get('SELECT * FROM fleet_rental_rates WHERE asset_id = 16');
  assert.equal(tb10.wet_rate_cents, 161000);
  const ft06 = get('SELECT * FROM fleet_rental_rates WHERE asset_id = 17');
  assert.equal(ft06.wet_rate_cents, 172000);
  assert.equal(get('SELECT wet_rate_cents FROM fleet_rental_rates WHERE asset_id = 18').wet_rate_cents, 165000);

  // KM vehicle (DT-52) keeps KM primary tiers and avoids WB-05 LA-4229 cross-match
  const dt52 = get('SELECT * FROM fleet_rental_rates WHERE asset_id = 19');
  assert.equal(dt52.rate_basis, 'KM');
  assert.equal(dt52.km_dry_cents, 9500);
  assert.equal(dt52.km_wet_cents, 12000);
  assert.equal(dt52.hr_dry_cents, 112000);
  assert.equal(dt52.hr_wet_cents, 190000);

  // Manual audit_log save & Site summary rate preserved
  assert.equal(get('SELECT wet_rate_cents FROM fleet_rental_rates WHERE asset_id = 20').wet_rate_cents, 255000);
  assert.equal(get('SELECT wet_rate_cents FROM fleet_rental_rates WHERE asset_id = 21').wet_rate_cents, 560000);

  // Draft bill refreshed only for open unlocked 2026-11 VR-59
  const novBill = get("SELECT * FROM fleet_bills WHERE id = 'b-vr59-nov'");
  assert.equal(novBill.rate_cents, 195000);
  assert.equal(novBill.rental_amount_cents, 19500000);
  assert.equal(get("SELECT unit_price_cents, amount_cents FROM fleet_bill_line_items WHERE id = 'li-vr59-r'").unit_price_cents, 195000);
  assert.equal(get("SELECT rate_cents FROM fleet_bills WHERE id = 'b-sr13-locked'").rate_cents, 210000);
  assert.equal(get("SELECT rate_cents FROM fleet_bills WHERE id = 'b-vr59-aug'").rate_cents, 190000);
  assert.equal(get("SELECT rate_cents FROM fleet_bills WHERE id = 'b-lb15-final'").rate_cents, 260000);

  // Idempotent second run
  const res2 = mig087.runMigration(rawDb);
  assert.deepEqual(res2, { hourlyUpdated: 0, kmRefUpdated: 0, wetChanged: 0, draftBillsRecalculated: 0 });

  // Live HTTP endpoint check
  const ovVr = await reqJson('/api/hire/rates-overview?consBasis=hr&search=VR-59');
  assert.equal(ovVr.status, 200);
  assert.equal(ovVr.body.machinery_hr[0].wet_rate_cents, 195000);

  const ovSr = await reqJson('/api/hire/rates-overview?consBasis=hr&search=SR-13');
  assert.equal(ovSr.status, 200);
  assert.equal(ovSr.body.machinery_hr[0].wet_rate_cents, 215000);
});
