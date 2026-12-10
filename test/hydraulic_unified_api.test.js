'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-hyd-unified-'));
process.env.DB_PATH = path.join(tmpDir, 'app.db');
process.env.HYDRAULIC_ENABLED = '1';
process.env.HYDRAULIC_DB = path.join(tmpDir, 'hydraulic.db');
process.env.HYDRAULIC_LABOUR_BILL_KEY_PATH = path.join(tmpDir, 'hyd-lb.key');
process.env.UPLOAD_DIR = path.join(tmpDir, 'uploads');
process.env.BACKUP_DIR = path.join(tmpDir, 'backups');
process.env.BACKUP_INTERVAL_MINUTES = '0';
process.env.NODE_ENV = 'test';
delete process.env.MULTIDB;

const { migrate, run, rawDb } = require('../src/db');
const auth = require('../src/lib/auth');
const hydraulic = require('../src/hydraulic');

let server;
let baseUrl;
let cookie;

async function req(pathname, { method = 'GET', body } = {}) {
  const headers = cookie ? { Cookie: cookie } : {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { response, data };
}

test.before(async () => {
  migrate();
  require('../src/lib/permissions').seedDefaults();
  require('../src/lib/capabilities').seedCapabilities();

  run("INSERT OR IGNORE INTO roles (name, label) VALUES ('admin', 'Admin')");
  const uid = run(
    "INSERT INTO users (username, password_hash, full_name, active) VALUES ('hyd-unified-admin', ?, 'Hydraulic Admin', 1)",
    auth.hashPassword('StrongUnifiedPass123!')
  ).lastInsertRowid;
  run("INSERT INTO user_roles (user_id, role_id) SELECT ?, id FROM roles WHERE name = 'admin'", uid);

  run("INSERT INTO projects (id, code, name, name_norm, active) VALUES (1, 'CENT', 'Central', 'central', 1)");
  run(
    "INSERT INTO assets (id, code, code_norm, registration, asset_class, brand, type, status, current_project_id, home_project_id, meter_type, running_km, in_register) VALUES (1, 'HEX-18', 'HEX18', 'WP-9988', 'machine', 'CAT', 'Excavator', 'active', 1, 1, 'HR', 1500, 1)"
  );
  run(
    "INSERT INTO asset_aliases (raw_text, raw_norm, asset_id, resolved, hit_count, source) VALUES ('OLD-EX18', 'OLDEX18', 1, 1, 1, 'manual')"
  );

  await hydraulic.init({ backup: false, startSchedulers: false, log: () => {} });

  const app = require('../src/server');
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;

  const login = await req('/api/auth/login', {
    method: 'POST',
    body: { username: 'hyd-unified-admin', password: 'StrongUnifiedPass123!' },
  });
  assert.equal(login.response.status, 200, JSON.stringify(login.data));
  cookie = String(login.response.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(cookie, 'Expected session cookie from /api/auth/login');
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  try { hydraulic.shutdown(); } catch (_) {}
  try { rawDb.close(); } catch (_) {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
});

test('unified /app shell, hydraulic auth/sessions, alias search, jobs, warranty repairs, labour bills, and Asset 360 work under shared session', async () => {
  // 1. /app HTML shell
  const appHtml = await req('/app');
  assert.equal(appHtml.response.status, 200);
  assert.match(String(appHtml.data), /wo-unified-root/);

  // 2. Shared session auth status & sessions list
  const statusRes = await req('/api/hydraulic/auth/status');
  assert.equal(statusRes.response.status, 200);
  assert.equal(statusRes.data.authenticated, true);
  assert.equal(statusRes.data.hasHydraulicAccess, true);
  assert.equal(statusRes.data.embeddedInWorkshopOne, true);

  const sessionsRes = await req('/api/hydraulic/auth/sessions');
  assert.equal(sessionsRes.response.status, 200);
  assert.ok(Array.isArray(sessionsRes.data));
  assert.ok(sessionsRes.data.some((s) => s.isCurrent === true));

  // 3. Alias search against WorkshopOne canonical assets
  const aliasSearch = await req('/api/hydraulic/w1-assets/search?q=OLD-EX18');
  assert.equal(aliasSearch.response.status, 200);
  assert.ok(Array.isArray(aliasSearch.data));
  assert.equal(aliasSearch.data.length, 1);
  assert.equal(aliasSearch.data[0].id, 1);
  assert.equal(aliasSearch.data[0].code, 'HEX-18');
  assert.equal(aliasSearch.data[0].matched_alias, 'OLD-EX18');

  // 4. Ensure canonical Hydraulic machine link
  const ensureRes = await req('/api/hydraulic/machines/ensure-for-w1-asset', {
    method: 'POST',
    body: { w1AssetId: 1 },
  });
  assert.equal(ensureRes.response.status, 200);
  assert.equal(ensureRes.data.ok, true);
  const machine = ensureRes.data.machine;
  assert.equal(machine.W1AssetID, 1);
  assert.ok(machine.MachineID > 0);
  assert.ok(machine.CustomerID > 0);

  // 5. Create & list Hydraulic bench job
  const jobCreate = await req('/api/hydraulic/jobs', {
    method: 'POST',
    body: {
      CustomerID: machine.CustomerID,
      MachineID: machine.MachineID,
      Description: 'Boom cylinder high-pressure hose replacement',
      customerId: machine.CustomerID,
      machineId: machine.MachineID,
      description: 'Boom cylinder high-pressure hose replacement',
      hoseSpec: '1/2" 2-wire',
      priority: 'urgent',
    },
  });
  assert.equal(jobCreate.response.status, 200, JSON.stringify(jobCreate.data));
  assert.equal(jobCreate.data.success, true);

  const jobsList = await req('/api/hydraulic/jobs');
  assert.equal(jobsList.response.status, 200);
  assert.ok(Array.isArray(jobsList.data));
  assert.ok(jobsList.data.some((j) => j.JobID === jobCreate.data.jobId && j.MachineID === machine.MachineID));

  // 6. Finalize internal warranty repair invoice
  const warrantyFinalize = await req('/api/hydraulic/invoices/finalize', {
    method: 'POST',
    body: {
      invoiceDate: '2026-12-10',
      isInternal: true,
      isWarranty: true,
      warrantyFaultType: 'MATERIAL_FAULT',
      warrantyNotes: 'Unified Module 4.7 warranty smoke test',
      machineId: machine.MachineID,
      billedToName: 'HEX-18',
      items: [
        {
          inventoryId: null,
          description: 'Crimping charge — 1/2" (2-wire, 2 ends)',
          unit: 'end',
          qty: 2,
          rate: 600,
          labourPayRate: 600,
        },
      ],
    },
  });
  assert.equal(warrantyFinalize.response.status, 200, JSON.stringify(warrantyFinalize.data));
  assert.equal(warrantyFinalize.data.success, true);

  const invoiceDetail = await req(`/api/hydraulic/invoices/${warrantyFinalize.data.invoiceId}`);
  assert.equal(invoiceDetail.response.status, 200);
  assert.equal(invoiceDetail.data.IsWarranty, 1);
  assert.equal(invoiceDetail.data.WarrantyFaultType, 'MATERIAL_FAULT');

  // 7. Labour Bills endpoints respond under shared session
  const lbList = await req('/api/hydraulic/labour-bills');
  assert.equal(lbList.response.status, 200);
  const lbSettings = await req('/api/hydraulic/labour-bills/settings');
  assert.equal(lbSettings.response.status, 200);

  // 8. Asset 360 timeline reflects the finalized Hydraulic repair entry
  const timeline = await req('/api/assets/1/timeline');
  assert.equal(timeline.response.status, 200);
  assert.ok(Array.isArray(timeline.data.entries));
  assert.ok(
    timeline.data.entries.some((e) => e.kind === 'hydraulic' && e.id === warrantyFinalize.data.invoiceId),
    'Expected finalized hydraulic invoice in Asset 360 timeline'
  );
});
