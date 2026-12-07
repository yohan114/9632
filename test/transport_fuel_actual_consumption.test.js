'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-fuel-ac-'));
process.env.DB_PATH = path.join(TMP, 'test.db');
process.env.UPLOAD_DIR = path.join(TMP, 'uploads');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.BACKUP_INTERVAL_MINUTES = '0';
delete process.env.MULTIDB;

const { migrate, run, get } = require('../src/db');
const transportRequests = require('../src/lib/fuel/transport_requests');
const auth = require('../src/lib/auth');
const capabilities = require('../src/lib/capabilities');
const permissions = require('../src/lib/permissions');
const app = require('../src/server');

let server;
let baseUrl;
let adminCookie;

async function reqApi(urlPath, { method = 'GET', body = null, cookie = adminCookie } = {}) {
  const headers = {};
  if (cookie) headers.Cookie = cookie;
  if (body !== null) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body !== null ? JSON.stringify(body) : undefined,
  });
  const ct = res.headers.get('content-type') || '';
  if (ct.includes('spreadsheetml')) {
    return { status: res.status, headers: res.headers, buffer: Buffer.from(await res.arrayBuffer()) };
  }
  if (ct.includes('application/json')) {
    return { status: res.status, headers: res.headers, body: await res.json() };
  }
  return { status: res.status, headers: res.headers, text: await res.text() };
}

test.before(async () => {
  migrate();
  permissions.seedDefaults();
  capabilities.seedCapabilities();

  run("INSERT OR IGNORE INTO workshops (id, code, name, place, is_default, active) VALUES (1, 'CW', 'Central Workshop', 'Badalgama', 1, 1)");
  run("INSERT OR REPLACE INTO projects (id, code, name, name_norm, active) VALUES (10, 'BDG', 'Badalgama Main', 'badalgama main', 1)");
  run(`
    INSERT INTO fuel_tanks (id, code, name, tank_type, fuel_type, capacity_litres, current_litres, project_id, active)
    VALUES ('tk-1', 'TK-01', 'Badalgama Tank', 'FIXED', 'AUTO_DIESEL', 20000, 15000, 10, 1)
  `);
  run(`
    INSERT INTO assets (id, code, code_norm, registration, type, category, asset_class, meter_type, current_hours, home_project_id, current_project_id, status, in_register, created_at, updated_at)
    VALUES
      (801, 'DC-99', 'DC99', 'WP-DC-9999', 'Double Cab', 'Double Cab', 'vehicle', 'KM', 10000, 10, 10, 'active', 1, datetime('now'), datetime('now')),
      (802, 'EX-99', 'EX99', 'WP-EX-9999', 'Excavator', 'Excavator', 'machine', 'HOURS', 2000, 10, 10, 'active', 1, datetime('now'), datetime('now'))
  `);
  run(`
    INSERT INTO fleet_rental_rates (id, asset_id, category_name, rate_basis, rate_cents, fuel_cons_econ, fuel_cons_typ, fuel_cons_heavy, fuel_cons_basis, created_at, updated_at)
    VALUES
      ('r-801', 801, 'Double Cab', 'KM', 12000, 0.08, 0.10, 0.125, 'km', datetime('now'), datetime('now')),
      ('r-802', 802, 'Excavator', 'HOURLY', 500000, 8.0, 10.0, 13.0, 'hr', datetime('now'), datetime('now'))
  `);
  run("INSERT INTO fuel_prices (fuel_type, price_per_litre_cents, effective_date, notes, created_by) VALUES ('AUTO_DIESEL', 38500, '2026-01-01', 'Test', 1)");

  const pwHash = auth.hashPassword('FuelAudit#2026!');
  run("INSERT OR IGNORE INTO roles (name, label, is_system, active) VALUES ('admin', 'Administrator', 1, 1)");
  const adminRole = get("SELECT id FROM roles WHERE name = 'admin'");
  run("INSERT INTO users (id, username, password_hash, full_name, active, must_change_password) VALUES (1, 'fuel_admin', ?, 'Fuel Admin', 1, 0)", pwHash);
  run('INSERT INTO user_roles (user_id, role_id) VALUES (1, ?)', adminRole.id);

  await new Promise((resolve) => {
    server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  const loginRes = await reqApi('/api/auth/login', {
    method: 'POST',
    cookie: null,
    body: { username: 'fuel_admin', password: 'FuelAudit#2026!' },
  });
  assert.equal(loginRes.status, 200);
  adminCookie = loginRes.headers.get('set-cookie').split(';')[0];
});

test.after(() => {
  if (server) server.close();
  try { require('../src/db').db.close(); } catch (_) {}
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
});

test('computeActualConsumption handles KM vehicles, HR machinery, rounding, variance status, and division-by-zero / negative edge cases', () => {
  // KM vehicle: normal consumption (250 km / 25 L = 10.00 km/L vs std 10.00 km/L)
  const kmOk = transportRequests.computeActualConsumption({
    consumption_basis: 'km',
    meter_type: 'KM',
    approx_km: 250,
    actual_litres: 25,
    consumption_norm: 0.10, // 10.00 km/L
    is_full_tank: true,
  });
  assert.equal(kmOk.actual_consumption, 10);
  assert.equal(kmOk.actual_consumption_display, '10.00 km/L');
  assert.equal(kmOk.standard_consumption_display, '10.00 km/L');
  assert.equal(kmOk.consumption_status, 'NORMAL');

  // KM vehicle: high consumption (204 km / 25.78 L = 7.91 km/L vs std 12.50 km/L)
  const kmHigh = transportRequests.computeActualConsumption({
    consumption_basis: 'km',
    meter_type: 'KM',
    approx_km: 204,
    actual_litres: 25.78,
    consumption_norm: 0.08, // 12.50 km/L
  });
  assert.equal(kmHigh.actual_consumption, 7.91);
  assert.equal(kmHigh.actual_consumption_display, '7.91 km/L');
  assert.equal(kmHigh.standard_consumption_display, '12.50 km/L');
  assert.equal(kmHigh.consumption_status, 'HIGH');

  // HR machinery: high consumption (130 L / 10 hr = 13.00 L/hr vs std 10.00 L/hr -> +30% HIGH)
  const hrHigh = transportRequests.computeActualConsumption({
    consumption_basis: 'hr',
    meter_type: 'HOURS',
    approx_km: 10,
    actual_litres: 130,
    consumption_norm: 10,
  });
  assert.equal(hrHigh.actual_consumption, 13);
  assert.equal(hrHigh.actual_consumption_display, '13.00 L/hr');
  assert.equal(hrHigh.standard_consumption_display, '10.00 L/hr');
  assert.equal(hrHigh.consumption_status, 'HIGH');

  // Pump meter override reactivity: issue_meter_reading updated at pump
  const pumpUpdated = transportRequests.computeActualConsumption({
    consumption_basis: 'km',
    prev_meter_reading: 10000,
    request_meter_reading: 10200,
    issue_meter_reading: 10300,
    approx_km: 200,
    actual_litres: 30,
    consumption_norm: 0.10,
  });
  assert.equal(pumpUpdated.total_running, 300);
  assert.equal(pumpUpdated.actual_consumption, 10);

  // Edge cases: zero, null, negative, NaN -> must never produce NaN or Infinity
  for (const edge of [
    { consumption_basis: 'km', approx_km: 200, actual_litres: 0 },
    { consumption_basis: 'km', approx_km: 0, actual_litres: 25 },
    { consumption_basis: 'hr', approx_km: 0, actual_litres: 50 },
    { consumption_basis: 'hr', approx_km: -5, actual_litres: 50 },
    { consumption_basis: 'km', approx_km: 200, actual_litres: -10 },
    { consumption_basis: 'km', approx_km: null, actual_litres: null },
    { consumption_basis: 'hr', approx_km: undefined, actual_litres: NaN },
  ]) {
    const out = transportRequests.computeActualConsumption(edge);
    assert.equal(out.actual_consumption, null);
    assert.equal(out.actual_consumption_display, '—');
    assert.equal(out.consumption_status, 'NA');
    assert.ok(!String(out.actual_consumption_display).includes('NaN'));
    assert.ok(!String(out.actual_consumption_display).includes('Infinity'));
  }
});

test('Cross-Check API, Excel export (.xlsx), and Print HTML expose Actual Consumption with Full Tank summary', async () => {
  // 1. Create & dispense Full Tank KM vehicle request (250 km, 25 L => 10.00 km/L NORMAL)
  const kmReq = await reqApi('/api/fuel/requests', {
    method: 'POST',
    body: {
      assetCode: 'DC-99',
      projectId: 10,
      runningChartNo: 'RC-AC-01',
      prevMeterReading: 10000,
      meterReading: 10250,
      sourceMode: 'TANK',
      targetTankId: 'tk-1',
      isFullTank: true,
      fuelType: 'AUTO_DIESEL',
    },
  });
  assert.equal(kmReq.status, 201);
  const kmIss = await reqApi(`/api/fuel/requests/${kmReq.body.id}/issue`, {
    method: 'POST',
    body: { litres: 25, meterReading: 10250, sourceTankId: 'tk-1' },
  });
  assert.equal(kmIss.status, 201);

  // 2. Create & dispense HR machinery request (10 hr, 130 L => 13.00 L/hr HIGH vs 10.00 L/hr)
  const hrReq = await reqApi('/api/fuel/requests', {
    method: 'POST',
    body: {
      assetCode: 'EX-99',
      projectId: 10,
      prevMeterReading: 2000,
      meterReading: 2010,
      sourceMode: 'TANK',
      targetTankId: 'tk-1',
      isFullTank: true,
      fuelType: 'AUTO_DIESEL',
    },
  });
  assert.equal(hrReq.status, 201);
  const hrIss = await reqApi(`/api/fuel/requests/${hrReq.body.id}/issue`, {
    method: 'POST',
    body: { litres: 130, meterReading: 2010, sourceTankId: 'tk-1' },
  });
  assert.equal(hrIss.status, 201);

  // Verify GET /api/fuel/cross-check JSON
  const cc = await reqApi('/api/fuel/cross-check');
  assert.equal(cc.status, 200);
  const kmRow = cc.body.rows.find((r) => r.asset_code === 'DC-99');
  const hrRow = cc.body.rows.find((r) => r.asset_code === 'EX-99');
  assert.ok(kmRow && hrRow);
  assert.equal(kmRow.actual_consumption, 10);
  assert.equal(kmRow.actual_consumption_display, '10.00 km/L');
  assert.equal(kmRow.consumption_status, 'NORMAL');
  assert.equal(hrRow.actual_consumption, 13);
  assert.equal(hrRow.actual_consumption_display, '13.00 L/hr');
  assert.equal(hrRow.consumption_status, 'HIGH');

  assert.equal(cc.body.summary.actualConsumption.km.actualConsumptionDisplay, '10.00 km/L');
  assert.equal(cc.body.summary.actualConsumption.km.fullTankActualConsumptionDisplay, '10.00 km/L');
  assert.equal(cc.body.summary.actualConsumption.hr.actualConsumptionDisplay, '13.00 L/hr');
  assert.equal(cc.body.summary.actualConsumption.hr.status, 'HIGH');

  // Verify Excel export (.xlsx) includes Actual Consumption & Summary sheet
  const xlsxRes = await reqApi('/api/fuel/cross-check.xlsx');
  assert.equal(xlsxRes.status, 200);
  const ExcelJS = require('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(xlsxRes.buffer);
  const mainWs = wb.getWorksheet('Transport Fuel Cross-Check');
  const sumWs = wb.getWorksheet('Variance Audit Summary');
  assert.ok(mainWs, 'Main Cross-Check worksheet missing');
  assert.ok(sumWs, 'Variance Audit Summary worksheet missing');
  const headers = mainWs.getRow(1).values;
  assert.ok(headers.includes('Actual Consumption'), 'Actual Consumption column missing in Excel');
  const sumText = [];
  sumWs.eachRow((row) => sumText.push(row.values.join(' ')));
  assert.ok(sumText.join('\n').includes('10.00 km/L'));
  assert.ok(sumText.join('\n').includes('13.00 L/hr'));

  // Verify Print / PDF HTML endpoint
  const printRes = await reqApi('/api/fuel/cross-check/print.html');
  assert.equal(printRes.status, 200);
  assert.ok(printRes.text.includes('Actual Consumption — Distance Vehicles (km/L)'));
  assert.ok(printRes.text.includes('10.00 km/L'));
  assert.ok(printRes.text.includes('13.00 L/hr'));
  assert.ok(printRes.text.includes('HIGH CONSUMPTION'));
});
