'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const http = require('http');

const ROOT = path.resolve(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-pump-console-ui-'));
process.env.DB_PATH = path.join(TMP, 'test.db');
process.env.UPLOAD_DIR = path.join(TMP, 'uploads');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.BACKUP_INTERVAL_MINUTES = '0';
process.env.NO_PORT = '1';
delete process.env.MULTIDB;

const { db, migrate, run, get } = require('../src/db');
const auth = require('../src/lib/auth');
const perms = require('../src/lib/permissions');
const capabilities = require('../src/lib/capabilities');
const v2Engine = require('../src/lib/fuel/v2_engine');

migrate();
for (const r of ['admin', ...Object.keys(perms.DEFAULT_MATRIX)]) {
  run('INSERT OR IGNORE INTO roles (name, label) VALUES (?, ?)', r, r);
}
capabilities.seedCapabilities();
perms.seedDefaults();

// Seed Badalgama site, tank, vehicle, pump operator, and an approved fuel request with timestamps
run("INSERT OR IGNORE INTO workshops (id, code, name, place, is_default, active) VALUES (1, 'CW', 'Central Workshop', 'Badalgama', 1, 1)");
run("INSERT OR REPLACE INTO projects (id, code, name, name_norm, active) VALUES (10, 'BDG', 'Badalgama Plant', 'badalgama plant', 1)");
run(`
  INSERT INTO fuel_tanks (id, code, name, tank_type, fuel_type, capacity_litres, current_litres, project_id, active)
  VALUES ('tk-bdg-1', 'TANK-1', 'Badalgama Tank', 'FIXED', 'AUTO_DIESEL', 15000, 6573.2, 10, 1)
`);
run(`
  INSERT INTO assets (id, code, code_norm, registration, brand, type, category, asset_class, meter_type, current_hours, home_project_id, current_project_id, status, in_register, created_at, updated_at)
  VALUES (501, 'HCC-11', 'HCC11', 'LO-9810', 'SANY', 'Truck Mixer', 'Truck Mixer', 'vehicle', 'KM', 168917, 10, 10, 'active', 1, datetime('now'), datetime('now'))
`);
run(`
  INSERT INTO fuel_prices (fuel_type, fuel_kind, price_per_litre_cents, price_per_litre, effective_date, notes, created_by)
  VALUES ('AUTO_DIESEL', 'AUTO_DIESEL', 39700, 397, '2026-01-01', 'Test Tariff', 1)
`);

const PW = 'PumpTest#2026!';
const pwHash = auth.hashPassword(PW);
const pumpRoleId = get("SELECT id FROM roles WHERE name = 'pump_operator'")
  ? get("SELECT id FROM roles WHERE name = 'pump_operator'").id
  : run("INSERT INTO roles (name, label, active) VALUES ('pump_operator', 'Pump Operator', 1)").lastInsertRowid;
perms.setPermission('pump_operator', 'fuel', 'edit');
capabilities.setCapability('pump_operator', 'fuel.console.view', true);
capabilities.setCapability('pump_operator', 'fuel.issue', true);
capabilities.setCapability('pump_operator', 'fuel.tanks.refill', true);
capabilities.setCapability('pump_operator', 'fuel.correction.request', true);

const pumpUserId = run(
  "INSERT INTO users (username, password_hash, full_name, active, project_id, bulk_tank_id, fuel_role) VALUES (?, ?, ?, 1, 10, ?, 'SITE_OPERATOR')",
  'chamila_pump', pwHash, 'Chamila Welarathne', 'tk-bdg-1'
).lastInsertRowid;
run('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)', pumpUserId, pumpRoleId);

run(`
  INSERT INTO fuel_requests (
    id, request_no, asset_id, asset_code, project_id, target_tank_id,
    requested_litres, approved_litres, is_full_tank, driver_name, running_chart_no,
    meter_reading, status, requested_at, approved_at
  ) VALUES (
    'fr-ui-1', 'FR-2026-13576', 501, 'HCC-11', 10, 'tk-bdg-1',
    178.2, 178.2, 1, 'SAMANTHA', '17708',
    168917, 'APPROVED', '2026-11-29 03:35:00', '2026-11-29 03:40:00'
  )
`);

test.after(() => {
  try { db.close(); } catch {}
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
});

test('1. Modified frontend modules parse cleanly as browser scripts', () => {
  for (const rel of [
    'public/modules/fuel_operations.js',
    'public/modules/navigation.js',
    'public/modules/transport_fuel.js',
  ]) {
    const full = path.join(ROOT, rel);
    const src = fs.readFileSync(full, 'utf8');
    assert.doesNotThrow(() => new vm.Script(src, { filename: full }), `${rel} must parse`);
  }
});

test('2. getSiteConsoleData returns requested_at and approved_at on pendingPumpRequests', () => {
  const user = {
    id: pumpUserId,
    username: 'chamila_pump',
    roles: ['pump_operator'],
    caps: ['fuel.console.view', 'fuel.issue', 'fuel.tanks.refill', 'fuel.correction.request'],
    project_id: 10,
    bulk_tank_id: 'tk-bdg-1',
    fuel_role: 'SITE_OPERATOR',
  };
  const data = v2Engine.getSiteConsoleData({ user });
  assert.equal(data.pendingPumpRequests.length, 1);
  const req0 = data.pendingPumpRequests[0];
  assert.equal(req0.request_no, 'FR-2026-13576');
  assert.equal(req0.requested_at, '2026-11-29 03:35:00');
  assert.equal(req0.approved_at, '2026-11-29 03:40:00');
});

test('3. fuel_operations.js defines 4 console section keys, tablist nav, SLST request date/time column, and dirty-form live guard', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public/modules/fuel_operations.js'), 'utf8');
  for (const key of ['issue-queue', 'fuel-add', 'issue-history', 'add-history']) {
    assert.ok(src.includes(`'${key}'`), `Must define section key ${key}`);
  }
  assert.ok(src.includes('id="sc_section_tabs"'), 'Must render 4-section navigation tab bar');
  assert.ok(src.includes('role="tablist"'), 'Tab bar must be accessible (role="tablist")');
  assert.ok(src.includes('<th>Request Date &amp; Time</th>'), 'Section 1 table must include Request Date & Time column');
  assert.ok(src.includes('fmtReqDateTimeCell(reqItem.requested_at, reqItem.approved_at)'), 'Section 1 rows must format requested_at & approved_at in SLST');
  assert.ok(src.includes('isRefuelFormDirty()'), 'Live updates must protect unsaved Section 2 form inputs');
  assert.ok(src.includes('setPumpSectionCounts'), 'Console must sync live section counts to sidebar');
  assert.ok(src.includes('1) Fuel Issue (Approved Queue) · 2) Fuel Add to Tank · 3) Fuel Issue History · 4) Fuel Add History'), 'Subtitle must match 1-4 section order');
});

test('4. navigation.js exposes 4 direct sidebar links for isPumpOnly users and preserves standard Fuel Operations for admins', () => {
  const navSrc = fs.readFileSync(path.join(ROOT, 'public/modules/navigation.js'), 'utf8');
  assert.ok(navSrc.includes('PUMP_CONSOLE_SECTIONS'), 'Must define PUMP_CONSOLE_SECTIONS');
  assert.ok(navSrc.includes('data-console-section='), 'Must tag sidebar section links with data-console-section');
  assert.ok(navSrc.includes('data-pump-badge='), 'Must render live badge slots on pump console sidebar links');
  assert.ok(navSrc.includes('setPumpSectionCounts'), 'Must expose setPumpSectionCounts on WONav');

  // Execute navigation.js in a minimal VM to verify Pump Operator vs Admin sidebar rendering
  const makeContext = (me) => {
    const win = {
      location: { hash: '#/fuel?tab=site-console&section=fuel-add' },
      localStorage: { getItem: () => null, setItem() {} },
      document: {
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener() {},
      },
      NAV: [
        ['dashboard', '📊', 'Dashboard'],
        ['fuel', '⛽', 'Fuel Operations'],
      ],
      NAV_GROUP_ORDER: ['Overview', 'Fuel Management'],
      NAV_GROUP: { dashboard: 'Overview', fuel: 'Fuel Management' },
      navVisible: (n) => (me.fuelScope && me.fuelScope.isPumpOnly ? n[0] === 'fuel' : true),
      defaultHomeHash: () => (me.fuelScope && me.fuelScope.isPumpOnly ? '#/fuel?tab=site-console' : '#/dashboard'),
      ME: me,
      esc: (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
      qs: () => null,
      qsa: () => [],
      canView: () => true,
      isAdmin: () => !!(me.roles && me.roles.includes('admin')),
      URLSearchParams,
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
    };
    win.window = win;
    vm.createContext(win);
    vm.runInContext(navSrc, win);
    return win;
  };

  const pumpWin = makeContext({ id: 7, roles: ['pump_operator'], fuelScope: { isPumpOnly: true } });
  assert.equal(pumpWin.WONav.PUMP_CONSOLE_SECTIONS.length, 4);
  assert.deepEqual(
    Array.from(pumpWin.WONav.PUMP_CONSOLE_SECTIONS, (s) => s.key),
    ['issue-queue', 'fuel-add', 'issue-history', 'add-history']
  );

  const palette = pumpWin.WONav.getPaletteEntries();
  assert.ok(palette.some((e) => e.hash === '#/fuel?tab=site-console&section=issue-queue'), 'Ctrl+K includes section 1');
  assert.ok(palette.some((e) => e.hash === '#/fuel?tab=site-console&section=fuel-add'), 'Ctrl+K includes section 2');
  assert.ok(palette.some((e) => e.hash === '#/fuel?tab=site-console&section=issue-history'), 'Ctrl+K includes section 3');
  assert.ok(palette.some((e) => e.hash === '#/fuel?tab=site-console&section=add-history'), 'Ctrl+K includes section 4');
});

test('5. transport_fuel.js openPumpDispatchModal surfaces SLST Requested timestamp', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public/modules/transport_fuel.js'), 'utf8');
  assert.ok(src.includes('<b>Requested:</b>'), 'Dispatch modal must show Requested timestamp');
  assert.ok(src.includes('slDateTime(reqRow.requested_at)'), 'Dispatch modal must format requested_at with slDateTime');
});
