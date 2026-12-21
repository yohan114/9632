'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-grn-reg-'));
process.env.DB_PATH = path.join(TMP, 'test.db');
process.env.BACKUP_DIR = path.join(TMP, 'backups');
process.env.BACKUP_INTERVAL_MINUTES = '0';
process.env.MULTIDB = '0';
const TEST_UPLOAD_DIR = path.join(TMP, 'uploads');
fs.mkdirSync(TEST_UPLOAD_DIR, { recursive: true });
process.env.UPLOAD_DIR = TEST_UPLOAD_DIR;

const config = require('../src/config');
config.uploadDir = TEST_UPLOAD_DIR;

const { migrate, run, get } = require('../src/db');
const auth = require('../src/lib/auth');
const permissions = require('../src/lib/permissions');
const capabilities = require('../src/lib/capabilities');
const storeLocations = require('../src/lib/store_locations');

migrate();
permissions.seedDefaults();
capabilities.seedCapabilities();
storeLocations.seedStoreLocations();

// Ensure Store 1 (MAIN_STORE) and Store 2 (MAIN_WORKSHOP_STORE) exist
run("INSERT OR IGNORE INTO store_locations (id, code, name, store_type, active) VALUES (1, 'MAIN-STORES', 'Central Main Stores', 'MAIN_STORE', 1)");
run("INSERT OR IGNORE INTO store_locations (id, code, name, store_type, active) VALUES (2, 'MAIN-WORKSHOP', 'Main Workshop Stores', 'MAIN_WORKSHOP_STORE', 1)");
run("UPDATE store_locations SET store_type = 'MAIN_STORE', active = 1 WHERE id = 1");
run("UPDATE store_locations SET store_type = 'MAIN_WORKSHOP_STORE', active = 1 WHERE id = 2");

run("INSERT OR IGNORE INTO roles (name) VALUES ('admin')");
try { run("UPDATE roles SET require_mfa = 0 WHERE name = 'admin'"); } catch {}

const PW = 'Grn-Regression-Test-9871';
const adminId = run(
  'INSERT INTO users (username, password_hash, full_name, active, must_change_password, workshop_id) VALUES (?, ?, ?, 1, 0, 1)',
  'grn_reg_admin', auth.hashPassword(PW), 'GRN Admin'
).lastInsertRowid;
run("INSERT INTO user_roles (user_id, role_id) VALUES (?, (SELECT id FROM roles WHERE name = 'admin'))", adminId);
storeLocations.setUserStoreLocationAccess(adminId, 1, { can_view: 1, can_request: 1, can_issue: 1, can_receive: 1, can_dispatch: 1, can_count: 1 });

// Seed vehicle, job card, MRN, and MRN line
const assetId = run(
  "INSERT INTO assets (code, code_norm, registration, ec_code, status) VALUES ('EX-770', 'EX770', 'WP-EX-7701', 'EC-770', 'active')"
).lastInsertRowid;
const jobId = run(
  "INSERT INTO job_cards (job_no, status, asset_id, workshop_id, type) VALUES ('JC-GRN-770', 'IN_PROGRESS', ?, 1, 'repair')",
  assetId
).lastInsertRowid;
const mrnId = run(
  "INSERT INTO mrn (mrn_no, req_date, asset_id, job_id, workshop_id, status, approval_status, requested_by, purchase_source) VALUES ('MRN-77001', '2026-12-01', ?, ?, 1, 'open', 'approved', 'grn_reg_admin', 'local_purchase')",
  assetId, jobId
).lastInsertRowid;
const mrnLineId = run(
  "INSERT INTO mrn_lines (mrn_id, description, qty, unit, category, part_number) VALUES (?, 'Hydraulic Seal Kit 770', 4, 'set', 'Hydraulic', 'PN-SEAL-770')",
  mrnId
).lastInsertRowid;

// Seed two GRNs: one in store 2 (Main Workshop) and one legacy with physical_store_id = NULL (already approved & priced)
const grnWs2Id = run(
  `INSERT INTO grn (status, grn_no, grn_date, delivery_date, mrn_id, mrn_line_id, description, qty, unit, unit_price, supplier, invoice_no, po_no, part_number, chain_no, purchase_source, purchase_source_norm, store_id, physical_store_id)
   VALUES ('pending_approval', 'GRN-2026-7701', '2026-12-05', '2026-12-05', ?, ?, 'Hydraulic Seal Kit 770', 2, 'set', NULL, 'Colombo Seals Ltd', 'INV-SEAL-881', 'PO-9911', 'PN-SEAL-770', 'CHN-2026-00770', 'local_purchase', 'local_purchase', 1, 2)`,
  mrnId, mrnLineId
).lastInsertRowid;

const grnLegacyNullId = run(
  `INSERT INTO grn (status, grn_no, grn_date, delivery_date, mrn_id, mrn_line_id, description, qty, unit, unit_price, supplier, invoice_no, purchase_source, purchase_source_norm, store_id, physical_store_id)
   VALUES ('approved', 'GRN-LEGACY-7702', '2026-11-15', '2026-11-15', ?, ?, 'Legacy Boom Pin', 1, 'nos', 4500, 'Kandy Hardware', 'INV-LEG-552', 'head_office', 'head_office', 1, NULL)`,
  mrnId, mrnLineId
).lastInsertRowid;

// Link an issue to grnWs2Id so price cascade can be verified
const issueId = run(
  `INSERT INTO issues (asset_id, job_id, description, qty, unit_price, issue_date, issued_by, grn_id, mrn_line_id, store_id, physical_store_id)
   VALUES (?, ?, 'Hydraulic Seal Kit 770', 2, NULL, '2026-12-06', 'grn_reg_admin', ?, ?, 1, 2)`,
  assetId, jobId, grnWs2Id, mrnLineId
).lastInsertRowid;
run(
  `INSERT INTO job_parts (job_id, source_type, source_id, description, qty, unit_price, mrn_line_id)
   VALUES (?, 'issue', ?, 'Hydraulic Seal Kit 770', 2, NULL, ?)`,
  jobId, issueId, mrnLineId
);

const app = require('../src/server');
let server;
let base;
let cookie;

const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const TINY_PNG = `data:image/png;base64,${TINY_PNG_B64}`;

async function reqJson(method, urlPath, body, extraHeaders = {}) {
  const headers = { cookie, 'X-Store-Location-Id': '1', ...extraHeaders };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

test.before(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username: 'grn_reg_admin', password: PW }),
  });
  assert.equal(login.status, 200);
  cookie = (login.headers.get('set-cookie') || '').split(';')[0];
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
});

test('Bug 1 (SQLite): MAIN_STORE All-Sites user searches across stores + invoice/part/job/reg fields', async () => {
  // With X-Store-Location-Id: 1 (MAIN_STORE All-Sites mode), both store-2 and NULL-store GRNs must be visible
  const allRes = await reqJson('GET', '/api/stores/grn?step=all');
  assert.equal(allRes.status, 200);
  const allIds = allRes.data.map((g) => g.id);
  assert.ok(allIds.includes(grnWs2Id), 'Store 2 GRN must be visible in Central Main Stores All-Sites mode');
  assert.ok(allIds.includes(grnLegacyNullId), 'Legacy NULL-store GRN must be visible in Central Main Stores All-Sites mode');

  // Search by invoice_no, part_number, po_no, chain_no, asset registration, and job_no
  for (const term of ['INV-SEAL-881', 'PN-SEAL-770', 'PO-9911', 'CHN-2026-00770', 'WP-EX-7701', 'JC-GRN-770']) {
    const r = await reqJson('GET', `/api/stores/grn?step=all&q=${encodeURIComponent(term)}`);
    assert.equal(r.status, 200);
    assert.ok(r.data.some((g) => g.id === grnWs2Id), `Expected GRN #${grnWs2Id} when searching "${term}"`);
  }

  // Search approved/legacy GRN by invoice_no
  const legRes = await reqJson('GET', '/api/stores/grn?step=all&q=INV-LEG-552');
  assert.equal(legRes.status, 200);
  assert.equal(legRes.data.length, 1);
  assert.equal(legRes.data[0].id, grnLegacyNullId);

  // Explicit ?physical_store_id=1 still narrows to Store 1 only
  const strictStore1 = await reqJson('GET', '/api/stores/grn?step=all&physical_store_id=1');
  assert.equal(strictStore1.status, 200);
  assert.ok(!strictStore1.data.some((g) => g.id === grnWs2Id));

  // Awaiting-price search by invoice_no and job_no
  const apRes = await reqJson('GET', '/api/stores/awaiting-price?q=INV-SEAL-881');
  assert.equal(apRes.status, 200);
  assert.ok(apRes.data.some((g) => g.id === grnWs2Id));
});

test('Bug 2 (SQLite): >1 MB inline GRN attachment succeeds (no 413), counts update, and raw image serves 200', async () => {
  // Build a valid PNG buffer > 1.1 MB (approx 1.5 MB base64 JSON — previously blocked by 1 MB standardJson limit!)
  const pngHeader = Buffer.from(TINY_PNG_B64, 'base64');
  const padded = Buffer.concat([pngHeader, Buffer.alloc(1100 * 1024, 0x00)]);
  const largeDataUrl = `data:image/png;base64,${padded.toString('base64')}`;

  const createRes = await reqJson('POST', '/api/stores/grn', {
    mrn_id: mrnId,
    mrn_line_id: mrnLineId,
    description: 'Hydraulic Seal Kit 770',
    qty: 1,
    supplier: 'Colombo Seals Ltd',
    grn_no: 'GRN-2026-7799',
    invoice_no: 'INV-BIG-7799',
    physical_store_id: 2,
    attachments: [{ dataUrl: largeDataUrl, filename: 'big_invoice.png', mimeType: 'image/png', kind: 'invoice', caption: 'Large scan' }],
  });
  assert.equal(createRes.status, 201, `Expected 201 for >1MB inline GRN attachment, got ${createRes.status}: ${JSON.stringify(createRes.data)}`);
  const createdId = createRes.data.id;

  // GET /grn shows attachment_count >= 1
  const listRes = await reqJson('GET', '/api/stores/grn?step=all&q=GRN-2026-7799');
  assert.equal(listRes.status, 200);
  assert.equal(listRes.data.length, 1);
  assert.ok(Number(listRes.data[0].attachment_count) >= 1, 'attachment_count must be >= 1');

  // GET /grn/:id includes attachments[]
  const detailRes = await reqJson('GET', `/api/stores/grn/${createdId}`);
  assert.equal(detailRes.status, 200);
  assert.ok(Array.isArray(detailRes.data.attachments) && detailRes.data.attachments.length === 1);
  const photo = detailRes.data.attachments[0];
  assert.match(photo.url, /^\/api\/stores\/evidence-photos\/\d+\/raw/);

  // Browser <img> fetch (cookie only, no custom headers) returns 200 image/png with exact bytes
  const rawRes = await fetch(`${base}${photo.url}`, { headers: { cookie } });
  assert.equal(rawRes.status, 200);
  assert.match(rawRes.headers.get('content-type') || '', /^image\/png/);
  const rawBuf = Buffer.from(await rawRes.arrayBuffer());
  assert.equal(rawBuf.length, padded.length);
});

test('Bug 3 (SQLite): PATCH /grn/:id persists price + metadata + override_reason and cascades job card cost', async () => {
  // Missing override_reason when allow_without_doc=true must return 400 DOC_OVERRIDE_REASON_REQUIRED
  const noReasonRes = await reqJson('PATCH', `/api/stores/grn/${grnWs2Id}`, {
    unit_price: 2500,
    supplier: 'Updated Supplier Co',
    invoice_no: 'INV-UPD-900',
    allow_without_doc: true,
  });
  assert.equal(noReasonRes.status, 400);
  assert.equal(noReasonRes.data.code, 'DOC_OVERRIDE_REASON_REQUIRED');

  // Providing override_reason succeeds and cascades to issues + job_parts + job_cards.material_cost
  const okRes = await reqJson('PATCH', `/api/stores/grn/${grnWs2Id}`, {
    unit_price: 2500,
    supplier: 'Updated Supplier Co',
    invoice_no: 'INV-UPD-900',
    invoice_date: '2026-12-07',
    purchase_source: 'head_office',
    allow_without_doc: true,
    override_reason: 'Supplier tax invoice arriving by courier',
  });
  assert.equal(okRes.status, 200, JSON.stringify(okRes.data));
  assert.equal(Number(okRes.data.unit_price), 2500);
  assert.equal(okRes.data.supplier, 'Updated Supplier Co');
  assert.equal(okRes.data.invoice_no, 'INV-UPD-900');
  assert.equal(okRes.data.purchase_source, 'head_office');
  assert.equal(okRes.data.purchase_source_norm, 'head_office');

  // Verify downstream cascade
  const iss = get('SELECT unit_price FROM issues WHERE id = ?', issueId);
  assert.equal(Number(iss.unit_price), 2500);
  const jc = get('SELECT material_cost, total_cost FROM job_cards WHERE id = ?', jobId);
  assert.equal(Number(jc.material_cost), 5000);
  assert.equal(Number(jc.total_cost), 5000);

  // Also test inline attachment upload via PATCH /grn/:id
  const patchAttRes = await reqJson('PATCH', `/api/stores/grn/${grnWs2Id}`, {
    unit_price: 2600,
    attachments: [{ dataUrl: TINY_PNG, filename: 'inv_patch.png', mimeType: 'image/png', kind: 'invoice' }],
  });
  assert.equal(patchAttRes.status, 200);
  assert.ok(Array.isArray(patchAttRes.data.attachments) && patchAttRes.data.attachments.length === 1);
  const jc2 = get('SELECT material_cost FROM job_cards WHERE id = ?', jobId);
  assert.equal(Number(jc2.material_cost), 5200);
});
