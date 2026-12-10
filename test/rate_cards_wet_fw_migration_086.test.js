'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-mig086-'));
process.env.DB_PATH = path.join(TMP, 'test.db');
process.env.UPLOAD_DIR = path.join(TMP, 'uploads');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.BACKUP_INTERVAL_MINUTES = '0';
delete process.env.MULTIDB;

const { rawDb, migrate, run, get, all } = require('../src/db');
const auth = require('../src/lib/auth');
const capabilities = require('../src/lib/capabilities');
const mig086 = require('../src/migrate/086_fix_hourly_wet_rates_and_dedup');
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

test('Setup fixture DB mirroring overwritten v9 hourly wet rates, swapped HEX-39/27, duplicates & bills', async () => {
  migrate();
  capabilities.seedCapabilities();

  run("INSERT OR IGNORE INTO workshops (id, code, name, place, is_default, active) VALUES (1, 'CW', 'Central Workshop', 'Peliyagoda', 1, 1)");
  run("INSERT INTO projects (id, code, name, name_norm, active) VALUES (38, 'CEP03', 'Galagedara Site', 'galagedara site', 1)");

  run(`
    INSERT INTO assets (id, code, code_norm, registration, brand, type, model_no, asset_class, meter_type, current_project_id, status, in_register, created_at, updated_at)
    VALUES
      (10, 'LB-22', 'LB22', 'ZB-2586', 'BOB CAT', 'Backhoe Loader', 'B760', 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (11, 'TM-14', 'TM14', 'LP-1100', 'TATA', 'Truck Mixer', 'LPT', 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (12, 'HEX-39', 'HEX39', NULL, 'HYUNDAI', 'Excavator', 'E55W', 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (13, 'HEX-27', 'HEX27', NULL, 'HYUNDAI', 'Excavator', 'R230LM', 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (14, '3 ton roller', '3TONROLLER', NULL, 'SAKAI', 'Vibrating Roller', NULL, 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (15, 'HEX-47', 'HEX47', 'HEX-47', 'SANY', 'Excavator', NULL, 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (16, 'LB-01', 'LB01', 'ZA-0001', 'JCB', 'Backhoe Loader', '3DX', 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (17, 'TB-04', 'TB04', NULL, 'TRACTOR', 'Tractor Bowser', NULL, 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (18, 'DT-41', 'DT41', 'HO-9850', 'ASHOK LEYLAND', 'Dump Truck', '1613', 'vehicle', 'KM', 38, 'active', 1, datetime('now'), datetime('now')),
      (19, 'TB-09', 'TB09', 'RY-0299', 'LOCALLY BUILT', 'Tractor Bowser', NULL, 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (20, 'HEX-25', 'HEX25', '14160', 'HYUNDAI', 'Excavator', 'R230LM', 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now')),
      (21, 'LB-99', 'LB99', NULL, 'JCB', 'Backhoe Loader', NULL, 'machine', 'HOURS', 38, 'active', 1, datetime('now'), datetime('now'))
  `);

  run(`
    INSERT INTO fleet_rental_rates (
      id, asset_id, category_name, rate_basis, rate_cents, dry_rate_cents, wet_rate_cents, fully_wet_rate_cents,
      hr_dry_cents, hr_wet_cents, hr_fw_cents, km_dry_cents, km_wet_cents, km_fw_cents,
      equip_type, default_basis, fuel_cons_basis, source_label
    ) VALUES
      ('r-lb22', 10, 'Backhoe Loader', 'HOURLY', 200000, 200000, 415000, 415000, 200000, 415000, 415000, NULL, NULL, NULL, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9'),
      ('r-tm14', 11, 'Truck Mixer', 'HOURLY', 225000, 225000, 446000, 446000, 225000, 446000, 446000, NULL, NULL, NULL, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9'),
      ('r-hex39', 12, 'Excavator', 'HOURLY', 435000, 435000, 966000, 360000, 435000, 966000, 360000, NULL, NULL, NULL, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9'),
      ('r-hex27', 13, 'Excavator', 'HOURLY', 162000, 162000, 360000, 966000, 162000, 360000, 966000, NULL, NULL, NULL, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9'),
      ('r-roller', 14, 'Vibrating Roller', 'HOURLY', 113000, 113000, 226000, 226000, 113000, 226000, 226000, NULL, NULL, NULL, 'FLEET', 'DRY', 'hr', 'Vibrating Roller standard rate'),
      ('r-hex47', 15, 'Excavator', 'HOURLY', 455000, 455000, 1010000, 1010000, 455000, 1010000, 1010000, NULL, NULL, NULL, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9'),
      ('r-lb01-manual', 16, 'Backhoe Loader', 'HOURLY', 164000, 164000, 340000, 340000, 164000, 340000, 340000, NULL, NULL, NULL, 'FLEET', 'WET', 'hr', 'Manual Override'),
      ('r-tb04', 17, 'Tractor Bowser', 'HOURLY', 55000, 55000, 102000, 102000, 55000, 102000, 102000, NULL, NULL, NULL, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9'),
      ('r-dt41-km', 18, 'Dump Truck (Tipper)', 'KM', 9500, 9500, 12000, 23000, 101000, 180000, 211000, 9500, 12000, 23000, 'FLEET', 'WET', 'km', 'DT-41'),
      ('r-dt41-dup-wb', 18, 'Water Bowser', 'HOURLY', 98000, 98000, 192000, 192000, 98000, 192000, 192000, NULL, NULL, NULL, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9'),
      ('r-tb09-ok', 19, 'Tractor Bowser', 'HOURLY', 87000, 87000, 161000, 161000, 87000, 161000, 161000, NULL, NULL, NULL, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9'),
      ('r-tb09-dup-wb', 19, 'Water Bowser', 'HOURLY', 87000, 87000, 171000, 171000, 87000, 171000, 171000, NULL, NULL, NULL, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9'),
      ('r-hex25-1', 20, 'Excavator', 'HOURLY', 455000, 455000, 1010000, 1010000, 455000, 1010000, 1010000, NULL, NULL, NULL, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9'),
      ('r-hex25-2', 20, 'Excavator', 'HOURLY', 455000, 455000, 1010000, 1010000, 455000, 1010000, 1010000, NULL, NULL, NULL, 'FLEET', 'WET', 'hr', 'Fleet_Rental_Prices_2026_fuel_v9')
  `);

  // LB-01 has an explicit manual user edit in audit_log -> migration 086 must respect it
  run("INSERT INTO audit_log (entity, entity_id, action, after_json) VALUES ('fleet_rental_rate', 16, 'hire.rate.saved', '{\"assetId\":16}')");

  // Bills:
  // 1. Unlocked DRAFT WET bill for TM-14 at wrong 446000 -> refreshed to 305000
  // 2. FINAL WET bill for LB-22 at 415000 -> NEVER touched
  // 3. Locked-period DRAFT WET bill for LB-22 in 2026-10 -> NEVER touched
  // 4. DRY DRAFT bill for LB-22 -> NEVER touched
  run(`
    INSERT INTO fleet_bills (
      id, invoice_number, year, month, period_key, period_start, period_end,
      asset_id, asset_code, project_id, project_name, billing_mode, rate_basis,
      rate_cents, actual_units, minimum_units, billable_units, rental_amount_cents,
      fuel_litres, fuel_cost_cents, breakdown_days, breakdown_deduct_cents,
      subtotal_cents, sscl_rate, sscl_cents, vat_rate, vat_cents, grand_total_cents, status
    ) VALUES
      ('b-tm14-draft', NULL, 2026, 11, '2026-11', '2026-11-01', '2026-11-30', 11, 'TM-14', 38, 'Galagedara Site', 'WET', 'HOURLY', 446000, 28, 28, 28, 12488000, 150, 5955000, 0, 0, 18443000, 0.025, 461075, 0.18, 3402734, 22306809, 'DRAFT'),
      ('b-lb22-final', 'INV-1', 2026, 11, '2026-11', '2026-11-01', '2026-11-30', 10, 'LB-22', 38, 'Galagedara Site', 'WET', 'HOURLY', 415000, 120, 120, 120, 49800000, 0, 0, 0, 0, 49800000, 0.025, 1245000, 0.18, 9188100, 60233100, 'FINAL'),
      ('b-lb22-locked', NULL, 2026, 10, '2026-10', '2026-10-01', '2026-10-31', 10, 'LB-22', 38, 'Galagedara Site', 'WET', 'HOURLY', 415000, 120, 120, 120, 49800000, 0, 0, 0, 0, 49800000, 0.025, 1245000, 0.18, 9188100, 60233100, 'DRAFT'),
      ('b-lb22-dry', NULL, 2026, 11, '2026-11', '2026-11-01', '2026-11-30', 10, 'LB-22', 38, 'Galagedara Site', 'DRY', 'HOURLY', 200000, 120, 120, 120, 24000000, 0, 0, 0, 0, 24000000, 0.025, 600000, 0.18, 4428000, 29028000, 'DRAFT')
  `);
  run("INSERT INTO fleet_bill_line_items (id, bill_id, item_type, description, quantity, unit_price_cents, amount_cents, is_deduction) VALUES ('li-tm14-r', 'b-tm14-draft', 'RENTAL', 'Rental', 28, 446000, 12488000, 0)");
  run("INSERT INTO fleet_billing_period_locks (period_key, project_id, locked_by, reason) VALUES ('2026-10', 38, 1, 'Closed')");

  run("INSERT OR IGNORE INTO roles (name, label, is_system, active) VALUES ('admin', 'Administrator', 1, 1)");
  const adminRole = get("SELECT id FROM roles WHERE name = 'admin'");
  const hash = auth.hashPassword('Mig086Pass#2026!');
  run("INSERT INTO users (id, username, full_name, password_hash, active, must_change_password) VALUES (1, 'admin086', 'Admin User', ?, 1, 0)", hash);
  run('INSERT INTO user_roles (user_id, role_id) VALUES (1, ?)', adminRole.id);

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
    body: { username: 'admin086', password: 'Mig086Pass#2026!' },
  });
  assert.equal(login.status, 200);
  adminCookie = login.headers.get('set-cookie').split(';')[0];
});

test.after(async () => {
  if (server) await new Promise((r) => server.close(r));
  try { rawDb.close(); } catch {}
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
});

test('Migration 086 restores Wet vs Fully Wet rates, deduplicates, refreshes unlocked DRAFTs & is idempotent', () => {
  const res1 = mig086.runMigration(rawDb);
  assert.equal(res1.duplicatesRemoved, 3);
  assert.equal(res1.specialFixed, 3);
  assert.equal(res1.wetRestored, 4); // LB-22, TM-14, HEX-47, HEX-25
  assert.equal(res1.draftBillsRecalculated, 1); // only b-tm14-draft

  // Deduplication checks
  assert.equal(all('SELECT * FROM fleet_rental_rates WHERE asset_id = 18').length, 1);
  assert.equal(get('SELECT category_name, rate_basis FROM fleet_rental_rates WHERE asset_id = 18').category_name, 'Dump Truck (Tipper)');
  assert.equal(all('SELECT * FROM fleet_rental_rates WHERE asset_id = 19').length, 1);
  assert.equal(get('SELECT category_name FROM fleet_rental_rates WHERE asset_id = 19').category_name, 'Tractor Bowser');
  assert.equal(all('SELECT * FROM fleet_rental_rates WHERE asset_id = 20').length, 1);

  // Explicit fixes
  const hex39 = get('SELECT * FROM fleet_rental_rates WHERE asset_id = 12');
  assert.equal(hex39.dry_rate_cents, 435000);
  assert.equal(hex39.wet_rate_cents, 515000);
  assert.equal(hex39.fully_wet_rate_cents, 966000);
  assert.equal(hex39.hr_wet_cents, 515000);
  assert.equal(hex39.hr_fw_cents, 966000);

  const hex27 = get('SELECT * FROM fleet_rental_rates WHERE asset_id = 13');
  assert.equal(hex27.dry_rate_cents, 162000);
  assert.equal(hex27.wet_rate_cents, 240000);
  assert.equal(hex27.fully_wet_rate_cents, 360000);

  const roller = get('SELECT * FROM fleet_rental_rates WHERE asset_id = 14');
  assert.equal(roller.dry_rate_cents, 113000);
  assert.equal(roller.wet_rate_cents, 190000);
  assert.equal(roller.fully_wet_rate_cents, 226000);

  // Restored from reference JSON (by code and by cat+dry+fw tuple)
  const lb22 = get('SELECT * FROM fleet_rental_rates WHERE asset_id = 10');
  assert.equal(lb22.dry_rate_cents, 200000);
  assert.equal(lb22.wet_rate_cents, 280000);
  assert.equal(lb22.fully_wet_rate_cents, 415000);
  assert.equal(lb22.hr_wet_cents, 280000);

  const hex47 = get('SELECT * FROM fleet_rental_rates WHERE asset_id = 15');
  assert.equal(hex47.wet_rate_cents, 535000);
  assert.equal(hex47.fully_wet_rate_cents, 1010000);

  const hex25 = get('SELECT * FROM fleet_rental_rates WHERE asset_id = 20');
  assert.equal(hex25.wet_rate_cents, 535000);
  assert.equal(hex25.fully_wet_rate_cents, 1010000);

  // Manual override & w==fw category preserved
  const lb01 = get('SELECT * FROM fleet_rental_rates WHERE asset_id = 16');
  assert.equal(lb01.wet_rate_cents, 340000);
  const tb04 = get('SELECT * FROM fleet_rental_rates WHERE asset_id = 17');
  assert.equal(tb04.wet_rate_cents, 102000);

  // Draft bill refreshed cleanly; FINAL / locked / DRY bills untouched
  const tm14Bill = get("SELECT * FROM fleet_bills WHERE id = 'b-tm14-draft'");
  assert.equal(tm14Bill.rate_cents, 305000);
  assert.equal(tm14Bill.rental_amount_cents, 28 * 305000);
  assert.equal(tm14Bill.subtotal_cents, 28 * 305000 + 5955000);
  const tm14Line = get("SELECT * FROM fleet_bill_line_items WHERE id = 'li-tm14-r'");
  assert.equal(tm14Line.unit_price_cents, 305000);
  assert.equal(tm14Line.amount_cents, 28 * 305000);

  assert.equal(get("SELECT rate_cents FROM fleet_bills WHERE id = 'b-lb22-final'").rate_cents, 415000);
  assert.equal(get("SELECT rate_cents FROM fleet_bills WHERE id = 'b-lb22-locked'").rate_cents, 415000);
  assert.equal(get("SELECT rate_cents FROM fleet_bills WHERE id = 'b-lb22-dry'").rate_cents, 200000);

  // Second run is a complete no-op
  const res2 = mig086.runMigration(rawDb);
  assert.deepEqual(res2, { duplicatesRemoved: 0, specialFixed: 0, wetRestored: 0, draftBillsRecalculated: 0 });
});

test('POST /api/hire/rates rejects negative rates, allows age-discounted Wet > FW, avoids duplicates, and templates prefer distinct Wet/FW', async () => {
  // Reject negative rate amounts
  const negRes = await reqJson('/api/hire/rates', {
    method: 'POST',
    body: {
      assetId: 21,
      rateBasis: 'HOURLY',
      dryRateCents: -100,
      wetRateCents: 200000,
      fullyWetRateCents: 415000,
    },
  });
  assert.equal(negRes.status, 400);
  assert.match(negRes.body.error, /cannot be negative/i);

  // Allow Wet > Fully Wet (valid for age-discounted tractors/bowsers where DRY + operator > FW)
  const highWetRes = await reqJson('/api/hire/rates', {
    method: 'POST',
    body: {
      assetId: 21,
      rateBasis: 'HOURLY',
      dryRateCents: 94000,
      wetRateCents: 175000,
      fullyWetRateCents: 172000,
    },
  });
  assert.equal(highWetRes.status, 201);

  // Saving LB-22 without passing `id` updates the existing `r-lb22` row instead of creating a duplicate
  const updRes = await reqJson('/api/hire/rates', {
    method: 'POST',
    body: {
      assetId: 10,
      rateBasis: 'HOURLY',
      fuelConsBasis: 'hr',
      dryRateCents: 200000,
      wetRateCents: 285000,
      fullyWetRateCents: 415000,
    },
  });
  assert.equal(updRes.status, 201);
  assert.equal(updRes.body.id, 'r-lb22');
  assert.equal(all('SELECT * FROM fleet_rental_rates WHERE asset_id = 10').length, 1);
  assert.equal(get('SELECT wet_rate_cents FROM fleet_rental_rates WHERE asset_id = 10').wet_rate_cents, 285000);

  // Unrated template for Backhoe Loader prefers distinct Wet < Fully Wet over LB-01's 340000/340000
  const unratedRes = await reqJson('/api/hire/rates-unrated');
  assert.equal(unratedRes.status, 200);
  const bhTpl = unratedRes.body.templates.find((t) => t.category === 'Backhoe Loader');
  assert.ok(bhTpl);
  assert.ok(bhTpl.wet_rate_cents < bhTpl.fully_wet_rate_cents, 'Expected Backhoe template with wet < fully_wet');

  // Overview endpoint returns distinct values for LB-22
  const ovRes = await reqJson('/api/hire/rates-overview?consBasis=hr&search=LB-22');
  assert.equal(ovRes.status, 200);
  assert.equal(ovRes.body.machinery_hr.length, 1);
  assert.equal(ovRes.body.machinery_hr[0].dry_rate_cents, 200000);
  assert.equal(ovRes.body.machinery_hr[0].wet_rate_cents, 285000);
  assert.equal(ovRes.body.machinery_hr[0].fully_wet_rate_cents, 415000);
});
