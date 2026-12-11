'use strict';

const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const ExcelJS = require('exceljs');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wo1949-rc-'));
process.env.NODE_ENV = 'test';
process.env.DB_PATH = path.join(tmpRoot, 'merged.db');
process.env.BACKUP_DIR = path.join(tmpRoot, 'backups');
process.env.BACKUP_INTERVAL_MINUTES = '0';
process.env.DISABLE_BACKUP_SCHEDULER = '1';

const dbModule = require('../src/db');
dbModule.migrate();

const auth = require('../src/lib/auth');
const permissions = require('../src/lib/permissions');
const capabilities = require('../src/lib/capabilities');
const { parseRunningChartFile } = require('../src/lib/running_charts_parser');
const { validateParsedWorkbook } = require('../src/lib/running_charts_validator');
const runningCharts = require('../src/lib/running_charts');
const app = require('../src/server');

function makeUserWithRoles(rawDb, { username, roles = [], projectId = null, workshopId = 1 }) {
  const hash = auth.hashPassword('Pass-1234!');
  const res = rawDb
    .prepare('INSERT INTO users (username, password_hash, full_name, workshop_id, project_id, active) VALUES (?, ?, ?, ?, ?, 1)')
    .run(username, hash, username, workshopId, projectId);
  const uid = Number(res.lastInsertRowid);
  for (const rName of roles) {
    rawDb.prepare('INSERT OR IGNORE INTO roles (name, label, active) VALUES (?, ?, 1)').run(rName, rName);
    const roleRow = rawDb.prepare('SELECT id FROM roles WHERE name = ?').get(rName);
    rawDb.prepare('INSERT OR IGNORE INTO user_roles (user_id, role_id) VALUES (?, ?)').run(uid, roleRow.id);
  }
  return uid;
}

function makeHttpRequester(baseUrl) {
  return (method, urlPath, { cookie, headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const target = new URL(urlPath, baseUrl);
      const data = body !== undefined ? JSON.stringify(body) : null;
      const req = http.request(
        target,
        {
          method,
          headers: {
            ...(cookie ? { Cookie: cookie } : {}),
            ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
            ...headers,
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (d) => chunks.push(d));
          res.on('end', () => {
            const rawBuf = Buffer.concat(chunks);
            const text = rawBuf.toString('utf8');
            let parsed = null;
            try {
              parsed = JSON.parse(text);
            } catch {
              parsed = null;
            }
            resolve({ status: res.statusCode, headers: res.headers, body: parsed, text, buffer: rawBuf });
          });
        }
      );
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
}

async function buildMachineWorkbookBuffer({ hex26Oct6Start = 10284.3 } = {}) {
  const wb = new ExcelJS.Workbook();

  const wsRates = wb.addWorksheet('Comsuption Rate');
  wsRates.getRow(2).values = [null, 'STANDARD FUEL CONSUMPTION RATES'];
  wsRates.getRow(3).values = [1, 'VEHICLE  TYPE', 'FOR VEHICLES ACTUAL FUEL CONSUMPTION RATE ( KM/L) SHOULD BE MORE THAN ', 'UNIT'];
  wsRates.getRow(4).values = [null, 'DOUBLE CAB', 10, 'KM/L'];
  wsRates.getRow(5).values = [2, 'MACHINE TYPE', 'FOR MACHINES ACTUAL FUEL CONSUMPTION RATE (L/Hr) SHOULD BE LESS THAN ', 'UNIT'];
  wsRates.getRow(6).values = [null, 'EXCAVATOR-200/220', 10, 'L/Hr'];
  wsRates.getRow(7).values = [null, '10 TON ROLLERS(VOLVO)(SINGLE DRUM)', 10, 'L/Hr'];
  wsRates.getRow(8).values = [null, '8 TON ROLLERS(CAT)', 6, 'L/Hr'];
  wsRates.getRow(9).values = [null, 'JCB(OLD)', 4.5, 'L/Hr'];

  const wsList = wb.addWorksheet('Machine List');
  wsList.getRow(2).values = [null, null, 'COMPANY MACHINE', null, null, '2026-10-01'];
  wsList.getRow(4).values = ['Sr.No', 'Machine Type', 'Company Code', 'Vhicle No', 'Comsuption Rate (Km/L)', 'Driver/Oparator', 'Day rate', 'Hour rate', 'Fuel Rate'];
  wsList.getRow(5).values = [1, '10 TON ROLLERS(VOLVO)(SINGLE DRUM)', 2, 'SR-13', 10, null, null, 3000, 382];
  wsList.getRow(6).values = [2, '8 TON ROLLERS(CAT)', 16, 'SR-18', 6, null, null, null, 382];
  wsList.getRow(7).values = [3, 'EXCAVATOR-200/220', 7, 'HEX-26', 10, null, null, null, 382];
  wsList.getRow(8).values = [4, 'JCB(OLD)', 10, 'ZB-4606', 4.5, null, null, null, 382];
  wsList.getRow(9).values = [5, 'EXCAVATOR-200/220', 18, 'HEX-17', 10, null, null, null, 382];

  const wsSum = wb.addWorksheet('E & C Hour');
  wsSum.getRow(1).values = [null, 'COMPANY MACHINE'];
  wsSum.getRow(2).values = [null, '2026-10-01'];
  wsSum.getRow(4).values = [
    'Sr.No', 'Vhicle Type', 'Vhicle No', 'Working Days', 'Distance (Km)', 'Time Run (H)',
    'Fuel (Ltrs)', 'Consumption (B/C)', 'Rate For Hour [D]', 'Total Amount (A*D)=[E]',
    'Fuel Rate [F]', 'Fuel Cost (C*F)=[G]', 'Total Amount (E+G)=[H]', 'Rate Per hour (H/B)',
    '15W 40 (Ltrs)', null, null, 'DS 40 Ltrs', null, null, 'Hydrolic Ltrs', null, null,
    'Gire Oil Ltrs', null, null, 'Adblve Ltrs', null, null, 'Differensel oil Ltrs', null, null,
    'Grees Kg', null, null, null, 'GO TO SHEET'
  ];
  wsSum.getRow(5).values = [1, '10 TON ROLLERS(VOLVO)(SINGLE DRUM)', 'SR-13', 4, 15, 36.2, 180, 12, 3000, 12000, 382, 68760, 80760, 5384, 0, null, null, 0, null, null, 0, null, null, 0, null, null, 0, null, null, 0, null, null, 0, null, null, null, 'HEX-33'];
  wsSum.getRow(6).values = [2, '8 TON ROLLERS(CAT)', 'SR-18', 1, 5, 173, 50, 10, null, null, 382, 19100, 19100, 3820];
  wsSum.getRow(7).values = [3, 'EXCAVATOR-200/220', 'HEX-26', 3, 528.1, 30, 1898, 3.59, null, null, 382, 725036, 725036, 1372];
  wsSum.getRow(8).values = [4, 'JCB(OLD)', 'ZB-4606', 1, 8, 9.5, 45, 5.63, null, null, 382, 17190, 17190, 2148];
  wsSum.getRow(9).values = [5, 'EXCAVATOR-200/220', 'HEX-17', 0, 0, 0, 0, null, null, null, 382, 0, 0, null, 2];
  wsSum.getRow(10).values = [null, 'Total', null, null, 556.1, 248.7, 2173];

  const makeHeader = (ws, vid) => {
    ws.getRow(5).values = ['Central Expressway Project [CEP]'];
    ws.getRow(6).values = ['Owner : Edward and Christie'];
    ws.getRow(8).values = ['Vehical ID :', 'Vehical ID :', vid];
    ws.getRow(9).values = ['Month :', 'Month :', '2026-10-01'];
    ws.getRow(11).values = [
      'Ref.', 'Date', 'Distance Run', 'Distance Run', 'Distance Run',
      'Time Run', 'Time Run', 'Time Run', 'Fuel Issu Meeter', 'Fuel (Ltr)',
      '15W 40 (Ltr)', 'DS 40 (Ltr)', 'Hydrolic (Ltr)', 'Gire Oil (Ltr)',
      'Adblve (Ltr)', 'Differensel oil (Ltr)', 'Grees (Kg)', 'R chart no', 'RUNNING', 'Remaks'
    ];
  };

  const wsSr13 = wb.addWorksheet('SR-13');
  makeHeader(wsSr13, 'SR-13');
  wsSr13.getRow(12).values = [1, '2026-10-04', 2900, 2905, 5, 7.3, 18, 10.7, 2902, 60, null, null, null, null, null, null, null, 6711, 'RUNNING'];
  wsSr13.getRow(13).values = [2, '2026-10-05', 2905, 2910, 5, 8, 18.3, 10.3, 2908, 60, null, null, null, null, null, null, null, 6711, 'RUNNING'];
  wsSr13.getRow(14).values = [3, '2026-10-06', 2910, 2915, 5, 8, 19, 11, 2914, 60, null, null, null, null, null, null, null, 6711, 'RUNNING'];
  wsSr13.getRow(15).values = [4, '2026-10-16', null, null, 0, 8, 12.2, 4.2, null, 0, null, null, null, null, null, null, null, null, 'STANDBY'];

  const wsSr18 = wb.addWorksheet('SR-18');
  makeHeader(wsSr18, 'SR-18');
  wsSr18.getRow(12).values = [1, '2026-10-31', 500, 505, 5, 7, 180, 173, 503, 50, null, null, null, null, null, null, null, 6801, 'RUNNING'];

  const wsHex26 = wb.addWorksheet('HEX-26');
  makeHeader(wsHex26, 'HEX-26');
  const workedOct6 = Number((10791.2 - hex26Oct6Start).toFixed(2));
  wsHex26.getRow(12).values = [6, '2026-10-06', hex26Oct6Start, 10791.2, workedOct6, 8, 18, 10, 10788, 700, null, null, null, null, null, null, null, 7001, 'RUNNING'];
  wsHex26.getRow(13).values = [9, '2026-10-09', 10804.6, 10812.7, 8.1, 8, 18, 10, 10810, 600, null, null, null, null, null, null, null, 7002, 'RUNNING'];
  wsHex26.getRow(14).values = [10, '2026-10-10', 10804.6, 10817.7, 13.1, 8, 18, 10, 10815, 598, null, null, null, null, null, null, null, 7003, 'RUNNING'];

  const wsZb = wb.addWorksheet('ZB-4606');
  makeHeader(wsZb, 'ZB-4606');
  wsZb.getRow(12).values = [1, '2026-10-23', 1485, 1492.5, 7.5, 8, 17.5, 9.5, 7490, 45, null, null, null, null, null, null, null, 36295, 'RUNNING'];
  wsZb.getRow(13).values = [2, '2026-10-25', 1492.2, 1492.7, 0.5, null, null, null, null, 0, null, null, null, null, null, null, null, 7101, 'RUNNING'];

  const wsHex17 = wb.addWorksheet('HEX-17');
  makeHeader(wsHex17, 'HEX-17');
  wsHex17.getRow(12).values = [16, '2026-10-16', null, null, null, null, null, null, null, null, 2, null, null, null, null, null, null, null, null, 'Oil top up'];

  const ws21 = wb.addWorksheet('21');
  makeHeader(ws21, 'A21');
  ws21.getRow(12).values = [1, '2026-10-01', null, null, null, 7, 9, 2];

  const ws22 = wb.addWorksheet('22');
  makeHeader(ws22, 'A22');
  ws22.getRow(12).values = [1, '2026-10-01'];

  const wsUnkn = wb.addWorksheet('UNKN-999');
  makeHeader(wsUnkn, 'UNKN-999');
  wsUnkn.getRow(12).values = [1, '2026-10-01', 100, 105, 5, 8, 13, 5, 102, 25, null, null, null, null, null, null, null, 9901, 'RUNNING'];

  return wb.xlsx.writeBuffer();
}

function buildVehicleCsvFixture() {
  return [
    '1,VEHICLE  TYPE,FOR VEHICLES ACTUAL FUEL CONSUMPTION RATE ( KM/L) SHOULD BE MORE THAN ,UNIT',
    ',DOUBLE CAB,10,KM/L',
    ',3 CUBE- 4 CUBE  TIPPERS,3.5,KM/L',
    'Sr.No,Vhicle Type,Company Code,Vhicle No,Comsuption Rate (Km/L),Driver/Oparator,Day rate,Hover rate,Fuel Rate',
    '1,DOUBLE CAB,1,PH-9072,10,Gamini Jayalath,,,382',
    '2,3 CUBE- 4 CUBE  TIPPERS,10,LI-3851,3.5,,,,382',
    '3,3 CUBE- 4 CUBE  TIPPERS,23,LP-1716,3.5,,,,382',
    'COMPANY VEHICLE,,2026-10-01',
    'Sr.No,Vhicle Type,Vhicle No,Working Days,Distance (Km),Time Run (H),Fuel (Ltrs),Consumption (B/C),Rate For Day [D],Total Amount (A*D)=[E],Fuel Rate [F],Fuel Cost (C*F)=[G],Total Amount (E+G)=[H],Rate Per Km (H/B)',
    '1,DOUBLE CAB,PH-9072,2,101,15,55,1.84,,,382,21010,21010,208',
    '2,3 CUBE- 4 CUBE  TIPPERS,LI-3851,1,0,11,40,,,,382,15280,15280,',
    '3,3 CUBE- 4 CUBE  TIPPERS,LP-1716,1,50,5.1,20,2.5,,,382,7640,7640,152.8',
    'Monthly Payment Certificate for Vehicle (Dry)',
    'Central Expressway Project [CEP]',
    'Owner : Edward and Christie',
    'Vehical ID :,,PH-9072',
    'Month :,,2026-10-01',
    'Ref.,Date,Distance Run,Distance Run,Distance Run,Time Run,Time Run,Time Run,Fuel Issu Meeter,Fuel (Ltr),15W 40 (Ltr),DS 40 (Ltr),Hydrolic (Ltr),Gire Oil (Ltr),Adblve (Ltr),Differensel oil (Ltr),Grees (Kg),R chart no,RUNNING,Remaks',
    '5,2026-10-05,273006,273117,111,7,21,14,,,,,, , , ,6561,RUNNING,',
    '6,2026-10-06,273117,272247,-870,7,21,14,,, , , , , , ,6561,RUNNING,',
    '7,2026-10-07,273247,273305,58,7,21,14,273326,55,,,,,,,,6562,RUNNING,service/ 275910',
    'Totals,,,,101,,,42,,55,,,,,,,,Working Days,2',
    'Monthly Payment Certificate for Vehicle (Dry)',
    'Vehical ID :,,LI-3851',
    'Month :,,2026-10-01',
    'Ref.,Date,Distance Run,Distance Run,Distance Run,Time Run,Time Run,Time Run,Fuel Issu Meeter,Fuel (Ltr),15W 40 (Ltr),DS 40 (Ltr),Hydrolic (Ltr),Gire Oil (Ltr),Adblve (Ltr),Differensel oil (Ltr),Grees (Kg),R chart no,RUNNING,Remaks',
    '1,2026-10-02,0,0,0,7,18,11,,40,,,,,,,,4425,RUNNING,',
    'Monthly Payment Certificate for Vehicle (Dry)',
    'Vehical ID :,,LP-1716',
    'Month :,,2026-10-01',
    'Ref.,Date,Distance Run,Distance Run,Distance Run,Time Run,Time Run,Time Run,Fuel Issu Meeter,Fuel (Ltr),15W 40 (Ltr),DS 40 (Ltr),Hydrolic (Ltr),Gire Oil (Ltr),Adblve (Ltr),Differensel oil (Ltr),Grees (Kg),R chart no,RUNNING,Remaks',
    '1,2026-10-02,115200,115250,50,7,6,-1,115220,20,,,,,,,,8101,RUNNING,',
    '2,2026-10-23,115248,115253,5.0999999999999091,8,13,5,,,,,,,,,8102,RUNNING,',
  ].join('\n');
}

describe('1949 Merged Server — Running Charts & Meter Reading Sync', () => {
  let rawDb;
  let server;
  let baseUrl;
  let req;
  let cepProjectId;
  let otherProjectId;
  let lb25Id;
  let zb4606Id;
  let hex26Id;
  let sr13Id;
  let sr18Id;
  let ph9072Id;
  let adminCookie;
  let svcCookie;
  let viewerCookie;
  let siteCookie;
  let transportAsstCookie;
  let pumpCookie;

  before(async () => {
    rawDb = dbModule.rawDb;
    permissions.seedDefaults();
    capabilities.seedCapabilities();

    cepProjectId = Number(
      rawDb.prepare("INSERT INTO projects (name, code, active) VALUES ('CEP-03 F (Galagedara)', 'CEP-03F', 1)").run().lastInsertRowid
    );
    otherProjectId = Number(
      rawDb.prepare("INSERT INTO projects (name, code, active) VALUES ('Port City Yard', 'PCY-01', 1)").run().lastInsertRowid
    );

    const insAsset = rawDb.prepare(
      'INSERT INTO assets (code, code_norm, brand, model_no, type, registration, ec_code, current_project_id, status, running_hours, in_register) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)'
    );
    sr13Id = Number(insAsset.run('SR-13', 'SR13', 'Volvo', 'Single Drum Roller 13', '10 TON ROLLER', null, 'SR-13', cepProjectId, 'active', 2800).lastInsertRowid);
    sr18Id = Number(insAsset.run('SR-18', 'SR18', 'Cat', 'Roller 18', '8 TON ROLLER', null, 'SR-18', cepProjectId, 'active', 450).lastInsertRowid);
    hex26Id = Number(
      insAsset.run('HEX-26', 'HEX26', 'Hitachi', 'EX200', 'EXCAVATOR-200/220', null, 'HEX-26', cepProjectId, 'active', 10200).lastInsertRowid
    );
    insAsset.run('HEX-17', 'HEX17', 'Hitachi', 'EX200 #17', 'EXCAVATOR-200/220', null, 'HEX-17', cepProjectId, 'active', 9000);
    lb25Id = Number(
      insAsset.run('LB-25', 'LB25', 'JCB', 'Backhoe LB-25', 'JCB(OLD)', null, 'LB-25', cepProjectId, 'active', 1400).lastInsertRowid
    );
    zb4606Id = Number(
      insAsset.run('ZB-4606', 'ZB4606', 'JCB', 'Duplicate JCB', 'MERGED into LB-25 on 2026-09-03', 'ZB-4606', 'ZB-4606', cepProjectId, 'decommissioned', 0).lastInsertRowid
    );
    ph9072Id = Number(insAsset.run('PH-9072', 'PH9072', 'Mitsubishi', 'Double Cab', 'DOUBLE CAB', 'PH-9072', null, cepProjectId, 'active', 0).lastInsertRowid);
    insAsset.run('LI-3851', 'LI3851', 'Leyland', 'Tipper', '3 CUBE- 4 CUBE TIPPERS', 'LI-3851', null, cepProjectId, 'active', 0);
    insAsset.run('LP-1716', 'LP1716', 'Leyland', 'Tipper', '3 CUBE- 4 CUBE TIPPERS', 'LP-1716', null, cepProjectId, 'active', 0);

    const adminId = makeUserWithRoles(rawDb, { username: 'rc_admin', roles: ['manager'] });
    const svcId = makeUserWithRoles(rawDb, { username: 'rc_svc', roles: ['workshop'] });
    const viewerId = makeUserWithRoles(rawDb, { username: 'rc_viewer', roles: ['viewer'] });
    const siteId = makeUserWithRoles(rawDb, { username: 'rc_site', roles: ['site_storekeeper'], projectId: cepProjectId });
    const taId = makeUserWithRoles(rawDb, { username: 'rc_ta', roles: ['assistant_transport_manager'] });
    const pumpId = makeUserWithRoles(rawDb, { username: 'rc_pump', roles: ['pump_operator'], projectId: cepProjectId });

    const fakeReq = { ip: '127.0.0.1', headers: {} };
    adminCookie = `${auth.COOKIE}=${auth.createSession(adminId, fakeReq).token}`;
    svcCookie = `${auth.COOKIE}=${auth.createSession(svcId, fakeReq).token}`;
    viewerCookie = `${auth.COOKIE}=${auth.createSession(viewerId, fakeReq).token}`;
    siteCookie = `${auth.COOKIE}=${auth.createSession(siteId, fakeReq).token}`;
    transportAsstCookie = `${auth.COOKIE}=${auth.createSession(taId, fakeReq).token}`;
    pumpCookie = `${auth.COOKIE}=${auth.createSession(pumpId, fakeReq).token}`;

    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        req = makeHttpRequester(baseUrl);
        resolve();
      });
    });
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    try { dbModule.rawDb && dbModule.rawDb.close(); } catch {}
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  });

  test('migration 089 seeds 43 standard rates, running_km column, and unlocks fuel_readings for transport staff while keeping pump_operator locked', () => {
    const rates = runningCharts.listStandardRates();
    assert.ok(rates.length >= 43, `Expected >= 43 rates, got ${rates.length}`);
    const assetCols = new Set(rawDb.prepare('PRAGMA table_info(assets)').all().map((c) => c.name));
    assert.ok(assetCols.has('running_km'));
    assert.ok(assetCols.has('meter_updated_at'));

    assert.equal(permissions.levelForRoles(['assistant_transport_manager'], 'fuel_readings'), 'edit');
    assert.equal(permissions.levelForRoles(['transport_assistant_manager'], 'fuel_readings'), 'edit');
    assert.equal(permissions.levelForRoles(['transport_assistant'], 'fuel_readings'), 'edit');
    assert.equal(permissions.levelForRoles(['pump_operator'], 'fuel_readings'), 'none');
    assert.ok(capabilities.capsForRole('assistant_transport_manager').includes('fuel.readings.record'));
    assert.ok(!capabilities.capsForRole('pump_operator').includes('fuel.readings.record'));

    // Also verify MERGED into LB-25 resolves even when asset status is still 'active' (live workshopone_merged.db case)
    const { resolveRunningChartLabel } = require('../src/lib/running_charts_resolver');
    rawDb.prepare("UPDATE assets SET status = 'active' WHERE id = ?").run(zb4606Id);
    const actRedirect = resolveRunningChartLabel(rawDb, 'ZB-4606', { queueAliases: false });
    assert.equal(actRedirect.asset_code, 'LB-25');
    rawDb.prepare("UPDATE assets SET status = 'decommissioned' WHERE id = ?").run(zb4606Id);
  });

  test('POST /api/meters works for assistant_transport_manager, syncs running_hours/running_km/current_hours, and fixes v2_engine date-order check', async () => {
    // 1. Machine HOURS meter logged by assistant_transport_manager updates current_hours AND running_hours
    const m1 = await req('POST', '/api/meters', {
      cookie: transportAsstCookie,
      body: { asset_code: 'SR-13', reading: 2850, meter_type: 'HOURS', reading_date: '2026-10-02', notes: 'AM log' },
    });
    assert.equal(m1.status, 200, m1.text);
    const sr13 = rawDb.prepare('SELECT running_hours, running_km, current_hours, meter_updated_at FROM assets WHERE id = ?').get(sr13Id);
    assert.equal(sr13.running_hours, 2850);
    assert.equal(sr13.current_hours, 2850);
    assert.equal(sr13.running_km, null);
    assert.ok(sr13.meter_updated_at);

    // 2. Vehicle KM meter updates current_hours AND running_km (not running_hours)
    const m2 = await req('POST', '/api/meters', {
      cookie: transportAsstCookie,
      body: { asset_code: 'PH-9072', reading: 273000, meter_type: 'KM', reading_date: '2026-10-04' },
    });
    assert.equal(m2.status, 200, m2.text);
    const ph = rawDb.prepare('SELECT running_hours, running_km, current_hours FROM assets WHERE id = ?').get(ph9072Id);
    assert.equal(ph.running_km, 273000);
    assert.equal(ph.current_hours, 273000);
    assert.equal(ph.running_hours, 0);

    // 3. v2_engine checkMeterReading prefers newer manual meter_readings over older fuel_issues row
    rawDb.prepare(`
      INSERT INTO fuel_issues (id, issue_no, asset_id, asset_code, vehicle_ref, litres, fuel_type, fuel_price_cents, total_cost_cents, meter_reading, issue_date, is_voided)
      VALUES ('fi-old-1', 'FI-OLD-1', ?, 'SR-18', 'SR-18', 40, 'AUTO_DIESEL', 38200, 1528000, 480, '2026-10-01 08:00:00', 0)
    `).run(sr18Id);
    const logNew = await req('POST', '/api/meters', {
      cookie: adminCookie,
      body: { asset_code: 'SR-18', reading: 502, meter_type: 'HOURS', reading_date: '2026-10-15' },
    });
    assert.equal(logNew.status, 200);

    const chk = await req('GET', '/api/meters/check?asset_code=SR-18&reading=495&reading_date=2026-10-16', { cookie: adminCookie });
    assert.equal(chk.status, 200);
    assert.equal(chk.body.previous.reading, 502, 'Newer meter_readings (502) must take precedence over older fuel_issues (480)');
    assert.equal(chk.body.ok, false, '495 < 502 rollback must be flagged');

    // 4. pump_operator remains strictly 403 on /api/meters & /api/running-charts
    assert.equal((await req('GET', '/api/meters', { cookie: pumpCookie })).status, 403);
    assert.equal((await req('GET', '/api/running-charts', { cookie: pumpCookie })).status, 403);
  });

  test('Service Records and Job Requests automatically sync valid meter readings to assets', async () => {
    const jrRes = await req('POST', '/api/job-requests', {
      cookie: transportAsstCookie,
      body: {
        asset_id: sr13Id,
        project_id: cepProjectId,
        type: 'service',
        service_type: '250Hr Service',
        description: 'Routine 250h service',
        meter_reading: '2865 hrs',
        req_date: '2026-10-03',
        workshop_id: 1,
      },
    });
    assert.equal(jrRes.status, 201, jrRes.text);
    assert.equal(rawDb.prepare('SELECT running_hours FROM assets WHERE id = ?').get(sr13Id).running_hours, 2865);

    const jrPatch = await req('PATCH', `/api/job-requests/${jrRes.body.request.id}`, {
      cookie: transportAsstCookie,
      body: { meter_reading: '2870 hrs' },
    });
    assert.equal(jrPatch.status, 200, jrPatch.text);
    assert.equal(rawDb.prepare('SELECT running_hours FROM assets WHERE id = ?').get(sr13Id).running_hours, 2870);

    const svcRes = await req('POST', '/api/filters/services', {
      cookie: svcCookie,
      body: {
        asset_id: ph9072Id,
        service_date: '2026-10-08',
        service_type: 'Full Service',
        meter_reading: '274100',
        meter_unit: 'km',
        performed_by_type: 'INTERNAL',
      },
    });
    assert.equal(svcRes.status, 201, svcRes.text);
    let ph = rawDb.prepare('SELECT running_km, current_hours FROM assets WHERE id = ?').get(ph9072Id);
    assert.equal(ph.running_km, 274100);
    assert.equal(ph.current_hours, 274100);

    const svcPut = await req('PUT', `/api/filters/services/${svcRes.body.service.id}`, {
      cookie: svcCookie,
      body: {
        asset_id: ph9072Id,
        service_date: '2026-10-08',
        service_type: 'Full Service',
        meter_reading: '274150',
        meter_unit: 'km',
        performed_by_type: 'INTERNAL',
      },
    });
    assert.equal(svcPut.status, 200, svcPut.text);
    ph = rawDb.prepare('SELECT running_km, current_hours FROM assets WHERE id = ?').get(ph9072Id);
    assert.equal(ph.running_km, 274150);
  });

  test('Running Charts preview, commit, ZB-4606 redirect, SR-18/HEX-26 meter sync, CSV vehicles, reconciliation (void-safe), and export work end-to-end', async () => {
    const machineBuf = await buildMachineWorkbookBuffer();
    const uploadPayload = {
      filename: 'COMPANY_MACHINE_OCT.xlsx',
      base64: machineBuf.toString('base64'),
      project_id: cepProjectId,
    };

    assert.equal((await req('GET', '/api/running-charts')).status, 401);
    assert.equal((await req('GET', '/api/running-charts', { cookie: viewerCookie })).status, 200);
    assert.equal((await req('POST', '/api/running-charts/commit', { cookie: viewerCookie, body: uploadPayload })).status, 403);
    assert.equal((await req('GET', `/api/running-charts?project_id=${otherProjectId}`, { cookie: siteCookie })).status, 403);

    const prevRes = await req('POST', '/api/running-charts/preview', { cookie: adminCookie, body: uploadPayload });
    assert.equal(prevRes.status, 200, prevRes.text);
    assert.equal(prevRes.body.sheet_kind, 'COMPANY_MACHINE');
    assert.ok(prevRes.body.merged_redirects.some((m) => m.raw_label === 'ZB-4606' && m.to_code === 'LB-25'));
    const prevSr13 = prevRes.body.monthly_summaries.find((s) => s.raw_vehicle_label === 'SR-13');
    assert.equal(prevSr13.opening_start_meter, 2900);
    assert.equal(prevSr13.closing_end_meter, 2915);

    const comRes = await req('POST', '/api/running-charts/commit', { cookie: adminCookie, body: uploadPayload });
    assert.equal(comRes.status, 201, comRes.text);
    assert.equal(comRes.body.idempotent_replay, false);
    const importId = comRes.body.import_id;

    // ZB-4606 posted to LB-25; SR-18 Time Run typo did not block clean end_meter 505; HEX-26 stays at 10200 until corrected
    assert.equal(rawDb.prepare('SELECT COUNT(*) c FROM running_chart_entries WHERE import_id = ? AND asset_id = ?').get(importId, zb4606Id).c, 0);
    assert.equal(rawDb.prepare('SELECT COUNT(*) c FROM running_chart_entries WHERE import_id = ? AND asset_id = ?').get(importId, lb25Id).c, 2);
    assert.equal(rawDb.prepare('SELECT running_hours FROM assets WHERE id = ?').get(sr18Id).running_hours, 505);
    assert.equal(rawDb.prepare('SELECT running_hours FROM assets WHERE id = ?').get(hex26Id).running_hours, 10200);

    // Vehicle-wise & date-wise API filter + summary Start Meter / Day End Meter
    const sr13List = await req('GET', `/api/running-charts?project_id=${cepProjectId}&vehicle=SR-13&sort=vehicle_date`, { cookie: adminCookie });
    assert.equal(sr13List.status, 200);
    assert.equal(sr13List.body.entries.length, 4);
    assert.equal(sr13List.body.entries[0].entry_date, '2026-10-04');
    assert.equal(sr13List.body.entries[0].effective_start_meter, 2900);
    assert.equal(sr13List.body.entries[2].effective_end_meter, 2915);
    const sr13Sum = sr13List.body.summaries.find((s) => s.raw_vehicle_label === 'SR-13');
    assert.equal(sr13Sum.opening_start_meter, 2900);
    assert.equal(sr13Sum.closing_end_meter, 2915);

    const auditRes = await req('GET', `/api/running-charts/consumption-audit?project_id=${cepProjectId}&month=2026-10`, { cookie: adminCookie });
    assert.equal(auditRes.status, 200);
    const sr13Audit = auditRes.body.items.find((i) => i.raw_vehicle_label === 'SR-13');
    assert.equal(sr13Audit.opening_start_meter, 2900);
    assert.equal(sr13Audit.closing_end_meter, 2915);

    // Historical vehicle KM reading below existing legacy current_hours must NOT clobber newer meter state
    rawDb.prepare('INSERT INTO assets (code, code_norm, brand, model_no, type, registration, current_project_id, status, running_hours, current_hours, running_km, in_register) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 1)')
      .run('DT-78', 'DT78', 'Hino', 'Tipper', '3 CUBE- 4 CUBE TIPPERS', 'LP-1709', cepProjectId, 'active', 110150, 110821);
    const newerCsv = [
      '1,VEHICLE  TYPE,FOR VEHICLES ACTUAL FUEL CONSUMPTION RATE ( KM/L) SHOULD BE MORE THAN ,UNIT',
      ',3 CUBE- 4 CUBE  TIPPERS,3.5,KM/L',
      'COMPANY VEHICLE,,2026-10-01',
      'Sr.No,Vhicle Type,Vhicle No,Working Days,Distance (Km),Time Run (H),Fuel (Ltrs),Consumption (B/C)',
      '1,3 CUBE- 4 CUBE  TIPPERS,LP-1709,1,100,11,30,3.33',
      'Vehical ID :,,LP-1709',
      'Month :,,2026-10-01',
      'Ref.,Date,Distance Run,Distance Run,Distance Run,Time Run,Time Run,Time Run,Fuel Issu Meeter,Fuel (Ltr),15W 40 (Ltr),DS 40 (Ltr),Hydrolic (Ltr),Gire Oil (Ltr),Adblve (Ltr),Differensel oil (Ltr),Grees (Kg),R chart no,RUNNING,Remaks',
      '31,2026-10-31,108675,108771,96,7,18,11,108700,30,,,,,,,,7355,RUNNING,',
    ].join('\n');
    const histVehCommit = await req('POST', '/api/running-charts/commit', {
      cookie: adminCookie,
      body: { filename: 'HIST_DT78.csv', csv_text: newerCsv, project_id: cepProjectId },
    });
    assert.equal(histVehCommit.status, 201, histVehCommit.text);
    const dt78After = rawDb.prepare('SELECT running_km, current_hours, meter_updated_at FROM assets WHERE code = ?').get('DT-78');
    assert.equal(dt78After.running_km, null, 'Older Oct 31 108771 must not populate running_km below current_hours 110821');
    assert.equal(dt78After.current_hours, 110821);

    // Fix HEX-26 Oct 6 & Oct 10 anomalies -> running_hours and current_hours advance to 10817.7
    const hexEntries = (await req('GET', `/api/running-charts?project_id=${cepProjectId}&r_chart_no=700`, { cookie: adminCookie })).body.entries;
    const oct6 = hexEntries.find((e) => e.raw_vehicle_label === 'HEX-26' && e.entry_date === '2026-10-06');
    const oct10 = hexEntries.find((e) => e.raw_vehicle_label === 'HEX-26' && e.entry_date === '2026-10-10');
    await req('PATCH', `/api/running-charts/entries/${oct6.id}`, {
      cookie: adminCookie,
      body: { start_meter: 10784.3, end_meter: 10791.2, reason: 'Fixed typo 10284.3 -> 10784.3' },
    });
    const fix10 = await req('PATCH', `/api/running-charts/entries/${oct10.id}`, {
      cookie: adminCookie,
      body: { start_meter: 10812.7, end_meter: 10817.7, reason: 'Matched prior day end 10812.7' },
    });
    assert.equal(fix10.status, 200);
    assert.equal(fix10.body.entry.asset_meter_synced, true);
    const hexAsset = rawDb.prepare('SELECT running_hours, current_hours FROM assets WHERE id = ?').get(hex26Id);
    assert.equal(hexAsset.running_hours, 10817.7);
    assert.equal(hexAsset.current_hours, 10817.7);

    // Vehicle CSV commit + reconciliation excludes voided fuel_issues
    rawDb.prepare(`
      INSERT INTO fuel_issues (id, issue_no, asset_id, asset_code, vehicle_ref, litres, fuel_type, fuel_price_cents, total_cost_cents, target_project_id, issue_date, is_voided)
      VALUES
        ('fi-gal-1', 'FI-GAL-1', ?, 'SR-13', 'SR-13', 60, 'AUTO_DIESEL', 38200, 2292000, ?, '2026-10-04 08:00:00', 0),
        ('fi-gal-void', 'FI-GAL-VOID', ?, 'SR-13', 'SR-13', 999, 'AUTO_DIESEL', 38200, 38161800, ?, '2026-10-05 08:00:00', 1)
    `).run(sr13Id, cepProjectId, sr13Id, cepProjectId);

    const vehCommit = await req('POST', '/api/running-charts/commit', {
      cookie: adminCookie,
      body: { filename: 'HIRE_VEHICLE_OCT.csv', csv_text: buildVehicleCsvFixture(), project_id: cepProjectId },
    });
    assert.equal(vehCommit.status, 201, vehCommit.text);

    const reconRes = await req('GET', `/api/running-charts/reconciliation?project_id=${cepProjectId}&month=2026-10`, { cookie: adminCookie });
    assert.equal(reconRes.status, 200);
    const sr13Fuel = reconRes.body.fuel_comparison.find((f) => f.asset_id === sr13Id);
    assert.equal(sr13Fuel.fuel_system_l, 60, 'Voided 999L issue must be excluded from reconciliation');
    assert.equal(sr13Fuel.running_chart_fuel_l, 180);

    const exportRes = await req('GET', `/api/running-charts/export.xlsx?project_id=${cepProjectId}&month=2026-10`, { cookie: adminCookie });
    assert.equal(exportRes.status, 200);
    assert.equal(exportRes.buffer.slice(0, 2).toString('utf8'), 'PK');
  });

  test('real uploaded Galagedara October 2026 Excel workbooks parse cleanly when present', async () => {
    const machPath = process.env.RC_TEST_MACH_XLSX || '';
    const vehPath = process.env.RC_TEST_VEH_XLSX || '';
    if (!machPath || !vehPath || !fs.existsSync(machPath) || !fs.existsSync(vehPath)) return;

    const machParsed = await parseRunningChartFile({ buffer: fs.readFileSync(machPath), filename: 'COMPANY_MACHINE_OCT.xlsx' });
    const machVal = validateParsedWorkbook(machParsed, runningCharts.listStandardRates());
    assert.equal(machParsed.sheet_kind, 'COMPANY_MACHINE');
    assert.equal(machParsed.year_month, '2026-10');
    const machWorked = Math.round(machVal.monthly_summaries.reduce((a, s) => a + (s.computed_worked_units || 0), 0) * 100) / 100;
    const machFuel = Math.round(machVal.monthly_summaries.reduce((a, s) => a + (s.computed_fuel_litres || 0), 0) * 100) / 100;
    assert.equal(machWorked, 2367.4);
    assert.equal(machFuel, 17795);

    const vehParsed = await parseRunningChartFile({ buffer: fs.readFileSync(vehPath), filename: 'COMPANY_VEHICLE_OCT.xlsx' });
    const vehVal = validateParsedWorkbook(vehParsed, runningCharts.listStandardRates());
    assert.equal(vehParsed.sheet_kind, 'HIRE_VEHICLE');
    assert.equal(vehParsed.year_month, '2026-10');
    assert.ok(vehVal.monthly_summaries.filter((s) => s.standard_rate_status === 'NO_METER').length >= 9);
  });

  test('Migration 090 and cross-sync enrich missing fuel_issues, job_cards, service_jobs, meter_readings, and /api/meters UI endpoints', async () => {
    // Seed a legacy KM truck with missing running_km/meter_type and missing Oct fuel/job/service meters
    const legacyKmId = Number(
      rawDb
        .prepare(
          "INSERT INTO assets (code, code_norm, brand, model_no, type, registration, current_project_id, status, running_hours, current_hours, running_km, meter_type, in_register) VALUES ('DT-90', 'DT90', 'Hino', 'Tipper', '3 CUBE- 4 CUBE TIPPERS', 'LP-9090', ?, 'active', 51200, 0, NULL, NULL, 1)"
        )
        .run(cepProjectId).lastInsertRowid
    );
    rawDb
      .prepare(
        `INSERT INTO fuel_issues (id, issue_no, asset_id, asset_code, vehicle_ref, litres, fuel_type, fuel_price_cents, total_cost_cents, meter_reading, meter_type, project_id, issue_date, driver_name, running_chart_no, is_voided)
         VALUES
           ('fi-miss-1', 'FI-M1', ?, 'PH-9072', 'PH-9072', 55, 'AUTO_DIESEL', 38200, 2101000, NULL, 'HOURS', ?, '2026-10-07 08:00:00', 'CEP-03 F (Galagedara)', NULL, 0),
           ('fi-rev-1', 'FI-R1', ?, 'DT-90', 'LP-9090', 30, 'AUTO_DIESEL', 38200, 1146000, 51310, 'HOURS', ?, '2026-10-08 09:00:00', 'CEP-03 F (Galagedara)', NULL, 0),
           ('fi-dummy-1', 'FI-D1', ?, 'DT-90', 'LP-9090', 25, 'AUTO_DIESEL', 38200, 955000, 1, 'HOURS', ?, '2026-10-09 09:00:00', NULL, NULL, 0)`
      )
      .run(ph9072Id, cepProjectId, legacyKmId, otherProjectId, legacyKmId, otherProjectId);

    const jcId = Number(
      rawDb
        .prepare("INSERT INTO job_cards (job_no, asset_id, project_id, reported_at, meter_reading, driver_name) VALUES ('2026/10/R/999', ?, ?, '2026-10-07', NULL, NULL)")
        .run(ph9072Id, cepProjectId).lastInsertRowid
    );
    const jrId = Number(
      rawDb
        .prepare("INSERT INTO job_requests (jr_no, asset_id, project_id, req_date, meter_reading, driver_name) VALUES ('JR-10-99', ?, ?, '2026-10-07', '-', NULL)")
        .run(ph9072Id, cepProjectId).lastInsertRowid
    );
    const sjId = Number(
      rawDb
        .prepare("INSERT INTO service_jobs (job_no, asset_id, service_date, meter_reading, meter_unit) VALUES ('2026/10/S/999', ?, '2026-10-07', NULL, NULL)")
        .run(ph9072Id).lastInsertRowid
    );

    const dt90Csv = [
      '1,VEHICLE  TYPE,FOR VEHICLES ACTUAL FUEL CONSUMPTION RATE ( KM/L) SHOULD BE MORE THAN ,UNIT',
      ',3 CUBE- 4 CUBE  TIPPERS,3.5,KM/L',
      'COMPANY VEHICLE,,2026-10-01',
      'Sr.No,Vhicle Type,Company Code,Vhicle No,Comsuption Rate (Km/L),Driver/Oparator,Day rate,Hover rate,Fuel Rate',
      '1,3 CUBE- 4 CUBE  TIPPERS,90,LP-9090,3.5,K. Perera,,,382',
      'Sr.No,Vhicle Type,Vhicle No,Working Days,Distance (Km),Time Run (H),Fuel (Ltrs),Consumption (B/C)',
      '1,3 CUBE- 4 CUBE  TIPPERS,LP-9090,1,10,8,30,0.33',
      'Vehical ID :,,LP-9090',
      'Month :,,2026-10-01',
      'Ref.,Date,Distance Run,Distance Run,Distance Run,Time Run,Time Run,Time Run,Fuel Issu Meeter,Fuel (Ltr),15W 40 (Ltr),DS 40 (Ltr),Hydrolic (Ltr),Gire Oil (Ltr),Adblve (Ltr),Differensel oil (Ltr),Grees (Kg),R chart no,RUNNING,Remaks',
      '8,2026-10-08,,,,7,15,8,,30,,,,,,,,8801,RUNNING,',
      '9,2026-10-09,51310,51350,40,7,18,11,51330,25,,,,,,,,8802,RUNNING,',
    ].join('\n');

    const dt90Res = await req('POST', '/api/running-charts/commit', {
      cookie: adminCookie,
      body: { filename: 'DT90_OCT.csv', csv_text: dt90Csv, project_id: otherProjectId },
    });
    assert.equal(dt90Res.status, 201, dt90Res.text);

    const mig090 = require('../src/migrate/090_backfill_running_chart_crosslinks').runMigration(rawDb);
    assert.ok(mig090.runningKmBackfilled >= 1 || mig090.meterTypesUpdated >= 1);

    // Reverse-fill populated DT-90 Oct 8 missing fuel_issue_meter from existing fuel_issue 51310
    const rcDt90Oct8 = rawDb
      .prepare("SELECT fuel_issue_meter FROM running_chart_entries WHERE asset_id = ? AND entry_date = '2026-10-08'")
      .get(legacyKmId);
    assert.equal(rcDt90Oct8.fuel_issue_meter, 51310);

    // Fuel issue missing meter, R chart no, driver, and wrong meter_type fixed cleanly
    const fiPh = rawDb.prepare("SELECT meter_reading, running_chart_no, meter_type, driver_name FROM fuel_issues WHERE id = 'fi-miss-1'").get();
    assert.equal(fiPh.meter_reading, 273326);
    assert.equal(fiPh.running_chart_no, '6562');
    assert.equal(fiPh.meter_type, 'KM');
    assert.equal(fiPh.driver_name, 'Gamini Jayalath');

    // Dummy 1 placeholder replaced by clean 51330 on DT-90 Oct 9
    const fiDummy = rawDb.prepare("SELECT meter_reading, running_chart_no, driver_name FROM fuel_issues WHERE id = 'fi-dummy-1'").get();
    assert.equal(fiDummy.meter_reading, 51330);
    assert.equal(fiDummy.running_chart_no, '8802');
    assert.equal(fiDummy.driver_name, 'K. Perera');

    // Legacy KM vehicle asset got meter_type='KM' and running_km synced to clean 51350
    const dt90Asset = rawDb.prepare('SELECT meter_type, running_km, current_hours FROM assets WHERE id = ?').get(legacyKmId);
    assert.equal(dt90Asset.meter_type, 'KM');
    assert.equal(dt90Asset.running_km, 51350);
    assert.equal(dt90Asset.current_hours, 51350);

    // Job card, job request, and service job missing meters/drivers filled
    const jc = rawDb.prepare('SELECT meter_reading, driver_name FROM job_cards WHERE id = ?').get(jcId);
    assert.equal(jc.meter_reading, '273326km');
    assert.equal(jc.driver_name, 'Gamini Jayalath');
    const jr = rawDb.prepare('SELECT meter_reading, driver_name FROM job_requests WHERE id = ?').get(jrId);
    assert.equal(jr.meter_reading, '273326km');
    assert.equal(jr.driver_name, 'Gamini Jayalath');
    const sj = rawDb.prepare('SELECT meter_reading, meter_unit FROM service_jobs WHERE id = ?').get(sjId);
    assert.equal(sj.meter_reading, '273326');
    assert.equal(sj.meter_unit, 'KM');

    // ZB-4606 outlier fuel_issue_meter (7490) must NOT leak into meter_readings (clean 1492.5 used instead)
    const bogusMr = rawDb.prepare('SELECT 1 FROM meter_readings WHERE asset_id = ? AND ABS(reading - 7490) < 1').get(lb25Id);
    assert.equal(bogusMr, undefined);

    // /api/meters exposes RUNNING_CHART filter, R Chart No search & column, and /api/meters/conditions returns populated rows
    const mrRc = await req('GET', '/api/meters?source=RUNNING_CHART&search=6562', { cookie: adminCookie });
    assert.equal(mrRc.status, 200);
    assert.ok(mrRc.body.some((r) => r.asset_code === 'PH-9072' && r.running_chart_no === '6562' && r.reading === 273326));

    const condRes = await req('GET', '/api/meters/conditions?status=WORKING', { cookie: adminCookie });
    assert.equal(condRes.status, 200);
    assert.ok(Array.isArray(condRes.body.rows) && condRes.body.rows.some((r) => r.asset_code === 'PH-9072' && r.state === 'WORKING'));
  });

  test('cross-sync clears omitted-summary meter_faulty flags while preserving physical METER NOT WORK flags', async () => {
    const hex48Id = Number(
      rawDb
        .prepare(
          "INSERT INTO assets (code, code_norm, ec_code, type, asset_class, ownership, meter_type, current_project_id, status, running_hours, current_hours, in_register) VALUES ('HEX-48', 'HEX48', 'HEX-48', 'Excavator', 'plant', 'OWNED', 'HOURS', ?, 'active', 16.41, 16.41, 1)"
        )
        .run(cepProjectId).lastInsertRowid
    );

    const fiCols = new Set(rawDb.prepare('PRAGMA table_info(fuel_issues)').all().map((c) => c.name));
    if (!fiCols.has('meter_faulty')) rawDb.exec('ALTER TABLE fuel_issues ADD COLUMN meter_faulty INTEGER NOT NULL DEFAULT 0');
    if (!fiCols.has('meter_fault_reason')) rawDb.exec('ALTER TABLE fuel_issues ADD COLUMN meter_fault_reason TEXT');

    rawDb
      .prepare(
        `INSERT INTO fuel_issues (id, issue_no, asset_id, asset_code, vehicle_ref, litres, fuel_type, fuel_price_cents, total_cost_cents, meter_reading, meter_type, meter_faulty, meter_fault_reason, project_id, issue_date, running_chart_no, is_voided)
         VALUES
           ('fi-gala-sum-1', 'FI-GS1', ?, 'HEX-48', 'HEX-48', 295, 'AUTO_DIESEL', 39700, 11711500, NULL, 'KM', 1, 'Monthly summary workbook (daily meter reading omitted)', ?, '2026-11-20 00:30:00', NULL, 0),
           ('fi-phys-brk-1', 'FI-PB1', ?, 'HEX-48', 'HEX-48', 155, 'AUTO_DIESEL', 39700, 6153500, NULL, 'HOURS', 1, 'METER NOT WORK', ?, '2026-11-21 00:30:00', NULL, 0)`
      )
      .run(hex48Id, cepProjectId, hex48Id, cepProjectId);

    const hex48Csv = [
      '2,MACHINE TYPE,FOR MACHINES ACTUAL FUEL CONSUMPTION RATE (L/Hr) SHOULD BE LESS THAN ,UNIT',
      ',EXCAVATOR-200/220,10,L/Hr',
      'COMPANY MACHINE,,2026-11-01',
      'Sr.No,Machine Type,Company Code,Vhicle No,Comsuption Rate (Km/L),Driver/Oparator,Day rate,Hour rate,Fuel Rate',
      '1,EXCAVATOR-200/220,22,HEX-48,10,,,,382',
      'Sr.No,Vhicle Type,Vhicle No,Working Days,Distance (Km),Time Run (H),Fuel (Ltrs),Consumption (B/C)',
      '1,EXCAVATOR-200/220,HEX-48,2,12.59,,450,35.74',
      'Vehical ID :,,HEX-48',
      'Month :,,2026-11-01',
      'Ref.,Date,Distance Run,Distance Run,Distance Run,Time Run,Time Run,Time Run,Fuel Issu Meeter,Fuel (Ltr),15W 40 (Ltr),DS 40 (Ltr),Hydrolic (Ltr),Gire Oil (Ltr),Adblve (Ltr),Differensel oil (Ltr),Grees (Kg),R chart no,RUNNING,Remaks',
      '20,2026-11-20,16.41,22.5,6.09,,,,20.1,295,,,,,,,,18201,RUNNING,',
      '21,2026-11-21,22.5,29.0,6.5,,,,26.4,155,,,,,,,,18202,RUNNING,',
    ].join('\n');

    const res = await req('POST', '/api/running-charts/commit', {
      cookie: adminCookie,
      body: { filename: 'HEX48_NOV.csv', csv_text: hex48Csv, project_id: cepProjectId },
    });
    assert.equal(res.status, 201, res.text);
    assert.equal(res.body.cross_sync.faultyCleared, 1);

    const sumRow = rawDb.prepare("SELECT meter_reading, running_chart_no, meter_type, meter_faulty, meter_fault_reason FROM fuel_issues WHERE id = 'fi-gala-sum-1'").get();
    assert.equal(sumRow.meter_reading, 20.1);
    assert.equal(sumRow.running_chart_no, '18201');
    assert.equal(sumRow.meter_type, 'HOURS');
    assert.equal(sumRow.meter_faulty, 0);
    assert.equal(sumRow.meter_fault_reason, null);

    const physRow = rawDb.prepare("SELECT meter_reading, running_chart_no, meter_faulty, meter_fault_reason FROM fuel_issues WHERE id = 'fi-phys-brk-1'").get();
    assert.equal(physRow.meter_reading, 26.4);
    assert.equal(physRow.running_chart_no, '18202');
    assert.equal(physRow.meter_faulty, 1);
    assert.equal(physRow.meter_fault_reason, 'METER NOT WORK');
  });
});
