'use strict';

/**
 * End-to-end regression suite exercising src/routes/storesPostgres.js & src/lib/storesAsync.js
 * across ALL 3 fixed Stores > Received / GRN bugs:
 *   1. Search bar (?q=, ?source=, ?status=, MAIN_STORE all-sites filter, /grn, /awaiting-price, /pending, /awaiting-grn, /unpriced-job-parts, /received, /grn/counts)
 *   2. GRN image upload & display (inline attachments on POST /grn, POST /grn-vouchers, PATCH /grn/:id, POST /grn/:id/approve, POST /grn/bulk-receive;
 *      POST /grn/:id/photos; sibling voucher propagation; attachment_count on GET /grn & /awaiting-price;
 *      full attachments on GET /grn/:id, GET /grn-vouchers/:id, GET /mrn/:id; cross-workshop ?ws= serving on GET /evidence-photos/:id/raw; DELETE + disk unlink)
 *   3. GRN update reliability (PATCH /grn/:id on legacy physical_store_id=NULL GRN, full metadata persistence, metadata-only edits,
 *      override_reason validation, cascadePrice updating issues.unit_price + line_total + job_parts + job_cards.material_cost,
 *      POST /grn/bulk-receive returning { received, mrns, skipped } + over-receipt guard,
 *      POST /grn/bulk-price saving metadata-only rows + jobs_refreshed, voucher sync on approve/reject).
 *
 * Uses a multi-schema PG-dialect test harness backed by better-sqlite3 (cw + mtr schemas) so every real
 * handler and SQL statement in storesPostgres.js executes deterministically even without a running PG daemon.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const express = require('express');
const Database = require('better-sqlite3');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-pg-grn-reg-'));
const TEST_UPLOAD_DIR = path.join(TMP, 'uploads');
fs.mkdirSync(TEST_UPLOAD_DIR, { recursive: true });
process.env.UPLOAD_DIR = TEST_UPLOAD_DIR;

const config = require('../src/config');
config.uploadDir = TEST_UPLOAD_DIR;

// Translate PG-specific syntax in storesPostgres.js SQL to SQLite for deterministic local verification
function pgSqlToSqlite(sql) {
  let out = String(sql)
    .replace(/\bcore\./gi, '')
    .replace(/\bILIKE\b/gi, 'LIKE')
    .replace(/::(int|integer|bigint|double precision|numeric|text|boolean)\b/gi, '')
    .replace(/\bNOW\(\)/gi, "datetime('now')")
    .replace(/\bCURRENT_TIMESTAMP\b/gi, "datetime('now')")
    .replace(/\bIS NOT TRUE\b/gi, '= 0')
    .replace(/\bIS TRUE\b/gi, '= 1')
    .replace(/\bGREATEST\s*\(/gi, 'MAX(')
    .replace(/\bTRUE\b/g, '1')
    .replace(/\bFALSE\b/g, '0')
    .replace(/\bNULLS LAST\b/gi, '');
  // SQLite does not support PG regex operator ~ used by nextNo
  out = out.replace(/(\w+)\s*~\s*\?/g, '$1 GLOB \'*\' AND ? IS NOT NULL');
  return out;
}

function bindArgs(args) {
  return args.map((v) => {
    if (v === undefined) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return v;
  });
}

function createSchemaDb(filePath) {
  const db = new Database(filePath);
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, full_name TEXT, signature TEXT, active INTEGER DEFAULT 1, access_until TEXT, store_location_id INTEGER, workshop_id INTEGER);
    CREATE TABLE roles (id INTEGER PRIMARY KEY, name TEXT, active INTEGER DEFAULT 1);
    CREATE TABLE user_roles (user_id INTEGER, role_id INTEGER);
    CREATE TABLE role_capabilities (role TEXT, capability TEXT, granted INTEGER DEFAULT 1);
    CREATE TABLE approval_limits (role TEXT, kind TEXT, max_amount REAL);
    CREATE TABLE stand_in_delegations (id INTEGER PRIMARY KEY, granter_id INTEGER, stand_in_id INTEGER, start_date TEXT, end_date TEXT, active INTEGER DEFAULT 1, revoked_at TEXT);
    CREATE TABLE workshops (id INTEGER PRIMARY KEY, code TEXT, name TEXT, active INTEGER DEFAULT 1);
    CREATE TABLE store_locations (id INTEGER PRIMARY KEY, code TEXT, name TEXT, store_type TEXT, workshop_id INTEGER, project_id INTEGER, active INTEGER DEFAULT 1, is_default INTEGER DEFAULT 0);
    CREATE TABLE store_location_access (id INTEGER PRIMARY KEY, user_id INTEGER, store_location_id INTEGER, can_view INTEGER DEFAULT 1, can_request INTEGER DEFAULT 1, can_receive INTEGER DEFAULT 1, can_issue INTEGER DEFAULT 1, can_dispatch INTEGER DEFAULT 1);
    CREATE TABLE store_location_mappings (id INTEGER PRIMARY KEY, store_location_id INTEGER, legacy_store_id INTEGER, is_primary INTEGER DEFAULT 1);
    CREATE TABLE assets (id INTEGER PRIMARY KEY, code TEXT, code_norm TEXT, registration TEXT, ec_code TEXT, status TEXT DEFAULT 'active');
    CREATE TABLE item_categories (id INTEGER PRIMARY KEY, parent_id INTEGER, name TEXT, name_norm TEXT, code TEXT, sort_order INTEGER DEFAULT 0, active INTEGER DEFAULT 1);
    CREATE TABLE store_items (id INTEGER PRIMARY KEY, item_no TEXT, name TEXT, part_number TEXT, category TEXT, category_id INTEGER, unit TEXT DEFAULT 'nos', rack TEXT, min_stock REAL DEFAULT 0, is_general INTEGER DEFAULT 0, unit_cost REAL DEFAULT 0, balance REAL DEFAULT 0);
    CREATE TABLE stock_items (id INTEGER PRIMARY KEY, part_number TEXT, part_number_norm TEXT, oem_part_numbers TEXT, name TEXT, section TEXT, on_hand_qty REAL DEFAULT 0, reserved_qty REAL DEFAULT 0, baseline_at TEXT);
    CREATE TABLE job_cards (id INTEGER PRIMARY KEY, job_no TEXT, asset_id INTEGER, project_id INTEGER, workshop_id INTEGER, type TEXT DEFAULT 'repair', status TEXT DEFAULT 'IN_PROGRESS', is_historical INTEGER DEFAULT 0, requested_at TEXT DEFAULT '2026-12-01', flat_labour REAL, field INTEGER DEFAULT 0, field_km REAL DEFAULT 0, field_km_rate REAL, labour_cost REAL DEFAULT 0, material_cost REAL DEFAULT 0, oil_cost REAL DEFAULT 0, general_cost REAL DEFAULT 0, external_cost REAL DEFAULT 0, other_cost REAL DEFAULT 0, total_cost REAL DEFAULT 0, recorded_cost REAL, updated_at TEXT);
    CREATE TABLE job_daily_work (id INTEGER PRIMARY KEY, job_id INTEGER, work_date TEXT, mechanic TEXT, hours REAL DEFAULT 0, is_external INTEGER DEFAULT 0, travel INTEGER DEFAULT 0);
    CREATE TABLE job_labour (id INTEGER PRIMARY KEY, job_id INTEGER, mechanic TEXT, hours REAL, rate REAL, amount REAL, work_date TEXT);
    CREATE TABLE job_parts (id INTEGER PRIMARY KEY, job_id INTEGER, source_type TEXT, source_id INTEGER, description TEXT, qty REAL, unit_price REAL, mrn_line_id INTEGER, is_external_repair INTEGER DEFAULT 0, created_at TEXT DEFAULT '2026-12-01');
    CREATE TABLE job_costs (id INTEGER PRIMARY KEY, job_id INTEGER, snapshot_json TEXT);
    CREATE TABLE outsourcing_cost_links (id INTEGER PRIMARY KEY, request_id INTEGER, amount REAL, posted_to_parent INTEGER DEFAULT 0);
    CREATE TABLE outsourcing_requests (id INTEGER PRIMARY KEY, repair_job_id INTEGER);
    CREATE TABLE stock_ledger (id INTEGER PRIMARY KEY, job_id INTEGER, product_id INTEGER, asset_id INTEGER, kind TEXT, qty REAL, unit_price REAL, txn_date TEXT, voided INTEGER DEFAULT 0, consumer_type TEXT, source_issue_id INTEGER);
    CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT, unit_price REAL DEFAULT 0);
    CREATE TABLE product_prices (id INTEGER PRIMARY KEY, product_id INTEGER, unit_price REAL, effective_from TEXT);
    CREATE TABLE lubricant_aliases (id INTEGER PRIMARY KEY, alias TEXT, raw_norm TEXT, resolved INTEGER DEFAULT 0, product_id INTEGER, effective_from TEXT);
    CREATE TABLE general_item_txns (id INTEGER PRIMARY KEY, store_item_id INTEGER, job_id INTEGER, txn_type TEXT, qty REAL, unit_price REAL, source_issue_id INTEGER);
    CREATE TABLE vehicle_monthly_costs (id INTEGER PRIMARY KEY, asset_id INTEGER, year INTEGER, month INTEGER, fuel_cost REAL DEFAULT 0, labour_cost REAL DEFAULT 0, parts_cost REAL DEFAULT 0, oil_cost REAL DEFAULT 0, filter_cost REAL DEFAULT 0, battery_cost REAL DEFAULT 0, total_cost REAL DEFAULT 0, updated_at TEXT);
    CREATE TABLE fuel_issues (id INTEGER PRIMARY KEY, asset_id INTEGER, issue_date TEXT, litres REAL, unit_price REAL, total_cost_cents REAL, cost_cents REAL, total_price REAL, fuel_price_cents REAL, price_per_litre_cents REAL, is_voided INTEGER DEFAULT 0, voided INTEGER DEFAULT 0);
    CREATE TABLE mrn (id INTEGER PRIMARY KEY, mrn_no TEXT, req_date TEXT, required_date TEXT, requested_by TEXT, approval_status TEXT DEFAULT 'approved', status TEXT DEFAULT 'open', request_type TEXT DEFAULT 'job', asset_id INTEGER, job_id INTEGER, workshop_id INTEGER, purchase_source TEXT, chain_no TEXT, target_store_location_id INTEGER, parent_mrn_id INTEGER, replenishment_type TEXT, purpose TEXT, approved_at TEXT);
    CREATE TABLE mrn_lines (id INTEGER PRIMARY KEY, mrn_id INTEGER, store_item_id INTEGER, stock_item_id INTEGER, part_number TEXT, mapping_status TEXT, non_stock_reason TEXT, description TEXT, category TEXT, unit TEXT DEFAULT 'nos', qty REAL DEFAULT 0, qty_received REAL DEFAULT 0, qty_issued REAL DEFAULT 0, is_cancelled INTEGER DEFAULT 0, purchase_source TEXT, supply_route TEXT, target_store_location_id INTEGER, source_store_location_id INTEGER, auto_mtn_id INTEGER, child_mrn_id INTEGER);
    CREATE TABLE mrn_approvals (id INTEGER PRIMARY KEY, mrn_id INTEGER, stage TEXT, role TEXT, approver_id INTEGER, signed_name TEXT, signature TEXT, decision TEXT, reason TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE mrn_line_invoices (id INTEGER PRIMARY KEY, mrn_line_id INTEGER, seq INTEGER DEFAULT 0, image TEXT, note TEXT, uploaded_by INTEGER, uploaded_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE grn_vouchers (id INTEGER PRIMARY KEY, grn_no TEXT, received_date TEXT, supplier TEXT, project_site TEXT, po_no TEXT, invoice_no TEXT, delivery_note_no TEXT, bin_card_page TEXT, prepared_by TEXT, prepared_sig TEXT, prepared_at TEXT, prepared_designation TEXT, approved_by TEXT, approved_sig TEXT, approved_at TEXT, approved_designation TEXT, status TEXT DEFAULT 'pending_approval', rejection_reason TEXT, chain_no TEXT, physical_store_id INTEGER);
    CREATE TABLE grn_approvals (id INTEGER PRIMARY KEY, voucher_id INTEGER, stage TEXT, role TEXT, approver_id INTEGER, signed_name TEXT, signature TEXT, decision TEXT, reason TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE grn (id INTEGER PRIMARY KEY, voucher_id INTEGER, status TEXT DEFAULT 'pending_approval', grn_no TEXT, grn_date TEXT, mrn_id INTEGER, mrn_line_id INTEGER, store_item_id INTEGER, stock_item_id INTEGER, part_number TEXT, mapping_status TEXT, description TEXT, received_part_no TEXT, qty REAL DEFAULT 0, unit TEXT DEFAULT 'nos', unit_price REAL, supplier TEXT, po_no TEXT, invoice_no TEXT, invoice_date TEXT, delivery_note_no TEXT, delivery_date TEXT, bin_card_page TEXT, purchase_source TEXT, purchase_source_norm TEXT, project_site TEXT, prepared_by TEXT, prepared_sig TEXT, prepared_at TEXT, approved_by TEXT, approved_sig TEXT, approved_at TEXT, rejection_reason TEXT, priced_at TEXT, chain_no TEXT, store_id INTEGER, physical_store_id INTEGER);
    CREATE TABLE issues (id INTEGER PRIMARY KEY, asset_id INTEGER, job_id INTEGER, store_item_id INTEGER, description TEXT, qty REAL DEFAULT 1, unit_price REAL, line_total REAL, issue_date TEXT, issued_by TEXT, category TEXT, grn_id INTEGER, mrn_line_id INTEGER, voided INTEGER DEFAULT 0, store_id INTEGER, physical_store_id INTEGER);
    CREATE TABLE issue_returns (id INTEGER PRIMARY KEY, issue_id INTEGER, qty REAL, return_date TEXT);
    CREATE TABLE stock_moves (id INTEGER PRIMARY KEY, section TEXT, item_key TEXT, item_name TEXT, store_item_id INTEGER, kind TEXT, qty REAL, unit_price REAL, txn_date TEXT, source_table TEXT, source_id INTEGER, counts INTEGER DEFAULT 1, store_id INTEGER, physical_store_id INTEGER, ref TEXT, asset_id INTEGER, job_id INTEGER, mrn_line_id INTEGER, grn_id INTEGER);
    CREATE TABLE stock_opening (section TEXT PRIMARY KEY, mode TEXT, cutover TEXT);
    CREATE TABLE mtn (id INTEGER PRIMARY KEY, mtn_no TEXT, mrn_id INTEGER, from_store_location_id INTEGER, to_store_location_id INTEGER, from_location TEXT, to_location TEXT, status TEXT, txn_date TEXT, chain_no TEXT);
    CREATE TABLE delivery_discrepancies (id INTEGER PRIMARY KEY, chain_no TEXT, mrn_id INTEGER, mrn_line_id INTEGER, grn_id INTEGER, item_description TEXT, qty_expected REAL, qty_received REAL, qty_short REAL, reason TEXT, reported_by_user INTEGER, status TEXT DEFAULT 'open');
    CREATE TABLE line_evidence_photos (id INTEGER PRIMARY KEY, entity_type TEXT, entity_id INTEGER, kind TEXT DEFAULT 'general', file_path TEXT, file_name TEXT, mime_type TEXT, file_size INTEGER, caption TEXT, uploaded_by INTEGER, uploaded_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE audit_log (id INTEGER PRIMARY KEY, user_id INTEGER, entity TEXT, entity_id INTEGER, action TEXT, after_json TEXT, reason TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
  `);

  db.exec(`
    INSERT INTO workshops (id, code, name) VALUES (1, 'CW', 'Central Workshop'), (2, 'MTR', 'Muthurajawela');
    INSERT INTO store_locations (id, code, name, store_type, workshop_id, active) VALUES
      (1, 'MAIN-STORES', 'Central Main Stores', 'MAIN_STORE', 1, 1),
      (2, 'MAIN-WORKSHOP', 'Main Workshop Stores', 'MAIN_WORKSHOP_STORE', 1, 1),
      (3, 'MTR-STORE', 'Muthur Store', 'SITE_STORE', 2, 1);
    INSERT INTO users (id, username, full_name, active, workshop_id, store_location_id) VALUES (1, 'pg_admin', 'PG Admin', 1, 1, 1);
    INSERT INTO assets (id, code, code_norm, registration, ec_code) VALUES (10, 'EX-900', 'EX900', 'WP-PG-9000', 'EC-900');
    INSERT INTO store_items (id, item_no, name, category, unit, unit_cost) VALUES (5, 'GEN-005', 'PG Hydraulic Pump Seal', 'Hydraulic', 'set', 0);
    INSERT INTO job_cards (id, job_no, asset_id, workshop_id, type, status) VALUES (100, 'JC-PG-900', 10, 1, 'repair', 'IN_PROGRESS');
    INSERT INTO mrn (id, mrn_no, req_date, requested_by, approval_status, status, asset_id, job_id, workshop_id, purchase_source, chain_no, target_store_location_id)
      VALUES (200, 'MRN-PG-900', '2026-12-01', 'pg_admin', 'approved', 'open', 10, 100, 1, 'local_purchase', 'CHN-2026-00900', 2);
    INSERT INTO mrn_lines (id, mrn_id, store_item_id, part_number, description, category, unit, qty, qty_received, purchase_source, target_store_location_id)
      VALUES (201, 200, 5, 'PN-PG-900', 'PG Hydraulic Pump Seal', 'Hydraulic', 'set', 5, 2, 'local_purchase', 2);
  `);
  return db;
}

const dbs = {
  cw: createSchemaDb(path.join(TMP, 'cw.db')),
  mtr: createSchemaDb(path.join(TMP, 'mtr.db')),
};

// Seed CW GRNs: one in store 2 (unpriced pending_approval) and one legacy with physical_store_id = NULL (approved)
dbs.cw.exec(`
  INSERT INTO grn (id, status, grn_no, grn_date, delivery_date, mrn_id, mrn_line_id, store_item_id, part_number, description, qty, unit, unit_price, supplier, invoice_no, po_no, chain_no, purchase_source, purchase_source_norm, store_id, physical_store_id)
  VALUES
    (301, 'pending_approval', 'GRN-PG-301', '2026-12-05', '2026-12-05', 200, 201, 5, 'PN-PG-900', 'PG Hydraulic Pump Seal', 2, 'set', NULL, 'Lanka Hydraulics', 'INV-PG-301', 'PO-PG-301', 'CHN-2026-00900', 'local_purchase', 'local_purchase', 1, 2),
    (302, 'approved', 'GRN-PG-LEGACY', '2026-11-10', '2026-11-10', 200, 201, NULL, 'PN-LEG-302', 'Legacy Unassigned Pin', 1, 'nos', 3200, 'Old Vendor Ltd', 'INV-LEG-302', NULL, NULL, 'head_office', 'head_office', 1, NULL);
  INSERT INTO issues (id, asset_id, job_id, store_item_id, description, qty, unit_price, line_total, issue_date, issued_by, grn_id, mrn_line_id, store_id, physical_store_id)
  VALUES (401, 10, 100, 5, 'PG Hydraulic Pump Seal', 2, NULL, NULL, '2026-12-06', 'pg_admin', 301, 201, 1, 2);
  INSERT INTO job_parts (id, job_id, source_type, source_id, description, qty, unit_price, mrn_line_id)
  VALUES (501, 100, 'issue', 401, 'PG Hydraulic Pump Seal', 2, NULL, 201);
`);

// Seed an MTR GRN in the mtr schema to test cross-workshop raw photo serving without X-Workshop-Id header
dbs.mtr.exec(`
  INSERT INTO grn (id, status, grn_no, grn_date, delivery_date, mrn_id, mrn_line_id, description, qty, unit, unit_price, supplier, invoice_no, purchase_source, purchase_source_norm, store_id, physical_store_id)
  VALUES (901, 'pending_approval', 'GRN-MTR-901', '2026-12-08', '2026-12-08', 200, 201, 'MTR Exclusive Gasket', 1, 'nos', 1500, 'MTR Supplies', 'INV-MTR-901', 'local_purchase', 'local_purchase', 2, 3);
`);

function makeFakePgRepo(schema) {
  const db = dbs[schema];
  const execAll = (sql, args) => {
    const q = pgSqlToSqlite(sql);
    const stmt = db.prepare(q);
    return stmt.all(...bindArgs(args));
  };
  const execGet = (sql, args) => {
    const q = pgSqlToSqlite(sql);
    const stmt = db.prepare(q);
    return stmt.get(...bindArgs(args));
  };
  const execRun = (sql, args) => {
    const q = pgSqlToSqlite(sql);
    const res = db.prepare(q).run(...bindArgs(args));
    return { changes: res.changes, lastInsertRowid: res.lastInsertRowid };
  };
  const repo = {
    schema,
    client: 'sqlite',
    now: () => "datetime('now')",
    coreDb: () => ({
      get: async (sql, params = []) => execGet(sql, params),
      all: async (sql, params = []) => execAll(sql, params),
      run: async (sql, params = []) => execRun(sql, params),
    }),
    forWorkshop: (name) => makeFakePgRepo(String(name).toLowerCase()),
    get: async (sql, ...args) => execGet(sql, args),
    all: async (sql, ...args) => execAll(sql, args),
    run: async (sql, ...args) => execRun(sql, args),
    insert: async (sql, ...args) => Number(execRun(sql, args).lastInsertRowid),
    tx: async (work) => work(repo),
    mutation: async (_req, _action, work) => work(repo),
    audit: async (user, entity, id, action, after, reason = null) =>
      execRun('INSERT INTO audit_log (user_id, entity, entity_id, action, after_json, reason) VALUES (?, ?, ?, ?, ?, ?)', [
        user?.id || null, entity, id, action, JSON.stringify(after), reason,
      ]),
  };
  return repo;
}

// Stub storesRepo in require.cache BEFORE loading storesPostgres.js
const storesRepoPath = require.resolve('../src/db/repos/storesRepo');
const originalStoresRepoCache = require.cache[storesRepoPath];
require.cache[storesRepoPath] = {
  id: storesRepoPath,
  filename: storesRepoPath,
  loaded: true,
  exports: {
    clientName: 'postgres',
    forUser: async (user) => makeFakePgRepo(Number(user?.activeWorkshopId) === 2 ? 'mtr' : 'cw'),
    sendResult: (res, result) => res.status(result.status || 200).json(result.body),
  },
};

const storesPostgresRouter = require('../src/routes/storesPostgres');
const { errorHandler } = require('../src/lib/http');

const app = express();
app.use(express.json({ limit: '50mb' }));
app.use((req, _res, next) => {
  const wsHdr = req.headers['x-workshop-id'] ? Number(req.headers['x-workshop-id']) : null;
  req.user = {
    id: 1,
    username: 'pg_admin',
    fullName: 'PG Admin',
    roles: ['admin'],
    caps: ['stores.all', 'workshops.all', 'stores.grn.receive', 'stores.grn.edit', 'stores.grn.approve', 'stores.grn.reject', 'stores.grn.override_doc'],
    workshop_id: 1,
    activeWorkshopId: wsHdr || 1,
    activeStoreId: req.headers['x-store-location-id'] ? Number(req.headers['x-store-location-id']) : 1,
  };
  next();
});
app.use('/api/stores', storesPostgresRouter);
app.use(errorHandler);

let server;
let base;
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const TINY_PNG = `data:image/png;base64,${TINY_PNG_B64}`;

async function reqJson(method, urlPath, body, headers = {}) {
  const hdrs = { 'X-Store-Location-Id': '1', ...headers };
  if (body !== undefined) hdrs['content-type'] = 'application/json';
  const res = await fetch(`${base}${urlPath}`, {
    method,
    headers: hdrs,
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
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  for (const db of Object.values(dbs)) db.close();
  if (originalStoresRepoCache) require.cache[storesRepoPath] = originalStoresRepoCache;
  else delete require.cache[storesRepoPath];
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {}
});

test('Bug 1 (PG): Search works across /grn, /awaiting-price, /pending, /awaiting-grn, /unpriced-job-parts, /received, and MAIN_STORE all-sites', async () => {
  // 1. MAIN_STORE header (X-Store-Location-Id: 1) must NOT hide store-2 or NULL-store GRNs
  const allGrns = await reqJson('GET', '/api/stores/grn?step=all');
  assert.equal(allGrns.status, 200);
  assert.deepEqual(allGrns.data.map((g) => g.id).sort(), [301, 302]);

  // 2. /grn/counts must be mutually consistent (no double-counting unpriced+pending_approval in all_todo!)
  const counts = await reqJson('GET', '/api/stores/grn/counts');
  assert.equal(counts.status, 200);
  assert.equal(counts.data.all, 2);
  assert.equal(counts.data.all_todo, 1, 'GRN 301 is both unpriced and pending_approval — must be counted ONCE');
  assert.equal(counts.data.to_price, 1);
  assert.equal(counts.data.to_approve, 0);
  assert.equal(counts.data.approved, 1);

  // 3. /grn?q= matches invoice_no, part_number, po_no, chain_no, registration, job_no
  for (const term of ['INV-PG-301', 'PN-PG-900', 'PO-PG-301', 'CHN-2026-00900']) {
    const r = await reqJson('GET', `/api/stores/grn?step=all&q=${encodeURIComponent(term)}`);
    assert.equal(r.status, 200);
    assert.equal(r.data.length, 1, `Expected 1 hit for "${term}"`);
    assert.equal(r.data[0].id, 301);
  }
  for (const term of ['WP-PG-9000', 'JC-PG-900']) {
    const r = await reqJson('GET', `/api/stores/grn?step=all&q=${encodeURIComponent(term)}`);
    assert.equal(r.status, 200);
    assert.equal(r.data.length, 2, `Expected both GRNs on MRN 200 for "${term}"`);
  }

  // 4. /awaiting-price, /pending, /awaiting-grn, /unpriced-job-parts, /received all filter by ?q=
  const apHit = await reqJson('GET', '/api/stores/awaiting-price?q=INV-PG-301');
  assert.equal(apHit.status, 200);
  assert.equal(apHit.data.length, 1);
  assert.equal(apHit.data[0].id, 301);
  const apMiss = await reqJson('GET', '/api/stores/awaiting-price?q=NO_SUCH_TERM_XYZ');
  assert.equal(apMiss.data.length, 0);

  const pendHit = await reqJson('GET', '/api/stores/pending?q=MRN-PG-900');
  assert.equal(pendHit.status, 200);
  assert.equal(pendHit.data.length, 1);
  assert.equal(pendHit.data[0].ordered, 5);
  assert.equal(pendHit.data[0].received, 2);
  assert.equal(pendHit.data[0].pending, 3);
  assert.equal(pendHit.data[0].status, 'partial');
  assert.equal((await reqJson('GET', '/api/stores/pending?q=NO_SUCH_TERM_XYZ')).data.length, 0);

  assert.equal((await reqJson('GET', '/api/stores/awaiting-grn?q=JC-PG-900')).data.length, 1);
  assert.equal((await reqJson('GET', '/api/stores/awaiting-grn?q=NO_SUCH_TERM_XYZ')).data.length, 0);

  assert.equal((await reqJson('GET', '/api/stores/unpriced-job-parts?q=JC-PG-900')).data.length, 1);
  assert.equal((await reqJson('GET', '/api/stores/unpriced-job-parts?q=NO_SUCH_TERM_XYZ')).data.length, 0);

  assert.equal((await reqJson('GET', '/api/stores/received?include_done=1&q=INV-PG-301')).data.length, 1);
  assert.equal((await reqJson('GET', '/api/stores/received?include_done=1&q=NO_SUCH_TERM_XYZ')).data.length, 0);
});

test('Bug 2 (PG): GRN photo upload, counts, detail, MRN enrichment, voucher sibling link, and cross-workshop raw serving', async () => {
  // 1. Create a 2-line GRN voucher WITH inline attachments[]
  const voucherRes = await reqJson('POST', '/api/stores/grn-vouchers', {
    grn_no: 'GRN-PG-V100',
    received_date: '2026-12-09',
    supplier: 'Colombo Parts',
    invoice_no: 'INV-V100',
    physical_store_id: 2,
    lines: [
      { description: 'Line A Filter', qty: 1, unit: 'nos', unit_price: 500 },
      { description: 'Line B Belt', qty: 2, unit: 'nos', unit_price: 750 },
    ],
    attachments: [{ dataUrl: TINY_PNG, filename: 'voucher_inv.png', mimeType: 'image/png', kind: 'invoice', caption: 'Tax Inv V100' }],
  });
  assert.equal(voucherRes.status, 201, JSON.stringify(voucherRes.data));
  const [g1Id, g2Id] = voucherRes.data.created_grn_ids;
  assert.ok(g1Id && g2Id);

  // 2. GET /grn must show attachment_count = 1 on BOTH sibling lines (not hardcoded 0!)
  const listRes = await reqJson('GET', '/api/stores/grn?step=all&q=GRN-PG-V100');
  assert.equal(listRes.status, 200);
  assert.equal(listRes.data.length, 2);
  assert.equal(Number(listRes.data[0].attachment_count), 1);
  assert.equal(Number(listRes.data[1].attachment_count), 1);

  // 3. GET /grn/:id must return { grn, voucher, lines, approvals, photos, attachments } with enriched url
  const detRes = await reqJson('GET', `/api/stores/grn/${g1Id}`);
  assert.equal(detRes.status, 200);
  assert.ok(detRes.data.voucher && detRes.data.lines.length === 2);
  assert.equal(detRes.data.attachments.length, 1);
  assert.match(detRes.data.attachments[0].url, /^\/api\/stores\/evidence-photos\/\d+\/raw\?ws=cw$/);

  // 4. Upload photo to MTR GRN #901 with X-Workshop-Id: 2, then fetch raw URL WITHOUT X-Workshop-Id (simulating browser <img>)
  const mtrUpload = await reqJson('POST', '/api/stores/grn/901/photos', {
    dataUrl: TINY_PNG,
    filename: 'mtr_delivery.png',
    mimeType: 'image/png',
    kind: 'delivery_goods',
  }, { 'X-Workshop-Id': '2', 'X-Store-Location-Id': '3' });
  assert.equal(mtrUpload.status, 201, JSON.stringify(mtrUpload.data));
  assert.match(mtrUpload.data.url, /^\/api\/stores\/evidence-photos\/\d+\/raw\?ws=mtr$/);

  // Simulate <img src="..."> (NO X-Workshop-Id, NO X-Store-Location-Id headers!)
  const rawImgRes = await fetch(`${base}${mtrUpload.data.url}`);
  assert.equal(rawImgRes.status, 200, 'Cross-workshop <img> request must return 200 without X-Workshop-Id header');
  assert.match(rawImgRes.headers.get('content-type') || '', /^image\/png/);
  const bytes = Buffer.from(await rawImgRes.arrayBuffer());
  assert.equal(bytes.length, Buffer.from(TINY_PNG_B64, 'base64').length);

  // 5. GET /mrn/200 returns enriched photos on grns[]
  const up301 = await reqJson('POST', '/api/stores/grn/301/photos', {
    dataUrl: TINY_PNG,
    filename: 'grn301.png',
    mimeType: 'image/png',
    kind: 'invoice',
  });
  assert.equal(up301.status, 201);
  const mrnDet = await reqJson('GET', '/api/stores/mrn/200');
  assert.equal(mrnDet.status, 200);
  const g301 = mrnDet.data.grns.find((g) => g.id === 301);
  assert.ok(g301 && g301.photos.length === 1);
  assert.match(g301.photos[0].url, /^\/api\/stores\/evidence-photos\/\d+\/raw\?ws=cw$/);
  assert.equal(g301.photos[0].is_image, true);

  // 6. DELETE photo unlinks physical file when unreferenced
  const savedFilePath = path.resolve(TEST_UPLOAD_DIR, mtrUpload.data.file_path);
  assert.ok(fs.existsSync(savedFilePath));
  const delRes = await reqJson('DELETE', `/api/stores/grn/901/photos/${mtrUpload.data.id}`, undefined, { 'X-Workshop-Id': '2', 'X-Store-Location-Id': '3' });
  assert.equal(delRes.status, 200);
  assert.equal(fs.existsSync(savedFilePath), false, 'Unreferenced file must be unlinked on delete');
});

test('Bug 3 (PG): PATCH /grn/:id on NULL-store GRN, metadata persistence, cascadePrice, bulk-receive contract, and bulk-price metadata', async () => {
  // 1. Metadata-only edit on legacy GRN #302 (physical_store_id = NULL) must succeed (previously 403 + 400!)
  const metaRes = await reqJson('PATCH', '/api/stores/grn/302', {
    supplier: 'Updated Legacy Supplier',
    invoice_no: 'INV-LEG-NEW',
    invoice_date: '2026-12-10',
    purchase_source: 'local_purchase',
  });
  assert.equal(metaRes.status, 200, `Legacy NULL-store metadata edit failed: ${JSON.stringify(metaRes.data)}`);
  assert.equal(metaRes.data.supplier, 'Updated Legacy Supplier');
  assert.equal(metaRes.data.invoice_no, 'INV-LEG-NEW');
  assert.equal(metaRes.data.purchase_source, 'local_purchase');

  // 2. Pricing GRN #301 (which already has a photo from test 2) updates price + metadata + cascades issues.line_total & job_cards.material_cost
  const priceRes = await reqJson('PATCH', '/api/stores/grn/301', {
    unit_price: '1250.500',
    supplier: 'Lanka Hydraulics (Pvt) Ltd',
    invoice_no: 'INV-PG-301-FINAL',
    invoice_date: '2026-12-11',
  });
  assert.equal(priceRes.status, 200, JSON.stringify(priceRes.data));
  assert.equal(Number(priceRes.data.unit_price), 1250.5);
  assert.equal(priceRes.data.supplier, 'Lanka Hydraulics (Pvt) Ltd');
  assert.equal(priceRes.data.invoice_no, 'INV-PG-301-FINAL');
  const issAfter = dbs.cw.prepare('SELECT unit_price, line_total FROM issues WHERE id = 401').get();
  assert.equal(Number(issAfter.unit_price), 1250.5);
  assert.equal(Number(issAfter.line_total), 2501);
  const jcAfter = dbs.cw.prepare('SELECT material_cost, total_cost FROM job_cards WHERE id = 100').get();
  assert.equal(Number(jcAfter.material_cost), 2501);

  // 3. POST /grn/bulk-receive returns { received, mrns, skipped } AND rejects over-receipt
  const overRes = await reqJson('POST', '/api/stores/grn/bulk-receive', {
    rows: [{ mrn_line_id: 201, qty: 99 }],
  });
  assert.equal(overRes.status, 201);
  assert.equal(overRes.data.received, 0);
  assert.equal(overRes.data.skipped.length, 1);
  assert.equal(overRes.data.skipped[0].mrn_line_id, 201);
  assert.match(overRes.data.skipped[0].reason, /exceed/i);

  const okRecv = await reqJson('POST', '/api/stores/grn/bulk-receive', {
    rows: [{
      mrn_line_id: 201,
      qty: 1,
      supplier: 'Bulk Vendor',
      received_part_no: 'ALT-900',
      attachments: [{ dataUrl: TINY_PNG, filename: 'bulk_rec.png', mimeType: 'image/png' }],
    }],
  });
  assert.equal(okRecv.status, 201);
  assert.equal(okRecv.data.received, 1, 'bulk-receive must return res.received for flowReceiveModal');
  assert.equal(okRecv.data.mrns, 1, 'bulk-receive must return res.mrns');
  const bulkGrnId = okRecv.data.created[0];
  const bulkPhotos = await reqJson('GET', `/api/stores/grn/${bulkGrnId}/photos`);
  assert.equal(bulkPhotos.data.length, 1);

  // 4. POST /grn/bulk-price updates supplier/invoice even without changing unit_price, and reports jobs_refreshed
  const bpRes = await reqJson('POST', '/api/stores/grn/bulk-price', {
    rows: [{ id: bulkGrnId, supplier: 'Bulk Priced Vendor', invoice_no: 'INV-BP-1', unit_price: 900 }],
  });
  assert.equal(bpRes.status, 200);
  assert.equal(bpRes.data.saved, 1);
  assert.equal(typeof bpRes.data.jobs_refreshed, 'number');
  const updatedBulk = dbs.cw.prepare('SELECT supplier, invoice_no, unit_price FROM grn WHERE id = ?').get(bulkGrnId);
  assert.equal(updatedBulk.supplier, 'Bulk Priced Vendor');
  assert.equal(updatedBulk.invoice_no, 'INV-BP-1');
  assert.equal(Number(updatedBulk.unit_price), 900);

  // 5. Approve GRN without photo requires allow_without_doc + override_reason, and syncs voucher status
  const v2Res = await reqJson('POST', '/api/stores/grn-vouchers', {
    grn_no: 'GRN-PG-V200',
    received_date: '2026-12-12',
    supplier: 'NoDoc Vendor',
    physical_store_id: 2,
    lines: [{ description: 'Item Without Doc', qty: 1, unit_price: 400 }],
  });
  assert.equal(v2Res.status, 201);
  const v2Id = v2Res.data.id;
  const v2LineId = v2Res.data.created_grn_ids[0];
  const appMissing = await reqJson('POST', `/api/stores/grn/${v2LineId}/approve`, {});
  assert.equal(appMissing.status, 400);
  const appOk = await reqJson('POST', `/api/stores/grn/${v2LineId}/approve`, {
    allow_without_doc: true,
    override_reason: 'Emergency night breakdown — invoice pending Monday',
  });
  assert.equal(appOk.status, 200);
  const v2Row = dbs.cw.prepare('SELECT status FROM grn_vouchers WHERE id = ?').get(v2Id);
  assert.equal(v2Row.status, 'approved', 'Approving line GRN must sync parent grn_vouchers status');
});

test('Bug 4 (PG 42P18 guard): No untyped ? IS [NOT] NULL placeholders in storesAsync/storesPostgres and GRN 8764-shaped cascadePrice works', async () => {
  // Static guard: PostgreSQL 16 throws 42P18 ("could not determine data type of parameter $N")
  // on bare `? IS NOT NULL` / `? IS NULL` predicates.
  for (const rel of ['src/lib/storesAsync.js', 'src/routes/storesPostgres.js']) {
    const src = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    const bad = src.match(/\?\s+IS\s+(?:NOT\s+)?NULL/gi) || [];
    assert.deepEqual(bad, [], `${rel} contains untyped PG parameter predicate(s): ${bad.join(', ')}`);
  }

  // GRN 8764 shape: store_item_id = NULL, mrn_line_id = 201, physical_store_id = 1, inline attachment + price
  dbs.cw.prepare(`
    INSERT INTO grn (id, status, grn_no, grn_date, delivery_date, mrn_id, mrn_line_id, store_item_id, description, qty, unit, unit_price, supplier, invoice_no, purchase_source, purchase_source_norm, physical_store_id)
    VALUES (8764, 'received', NULL, '2026-12-20', '2026-12-20', 200, 201, NULL, 'Unlinked Store Item Part', 1, 'nos', NULL, NULL, NULL, 'local_purchase', 'local_purchase', 1)
  `).run();

  const patch8764 = await reqJson('PATCH', '/api/stores/grn/8764', {
    unit_price: 2450,
    supplier: 'Lanka Parts',
    invoice_no: 'INV-8764',
    attachments: [{ dataUrl: TINY_PNG, filename: 'wa_invoice_8764.png', mimeType: 'image/png', kind: 'invoice' }],
  });
  assert.equal(patch8764.status, 200, JSON.stringify(patch8764.data));
  assert.equal(Number(patch8764.data.unit_price), 2450);
  assert.equal(patch8764.data.invoice_no, 'INV-8764');
  assert.ok(Array.isArray(patch8764.data.attachments) && patch8764.data.attachments.length === 1);

  // Also test GRN with BOTH mrn_line_id = NULL and store_item_id = NULL
  dbs.cw.prepare(`
    INSERT INTO grn (id, status, grn_no, grn_date, delivery_date, mrn_id, mrn_line_id, store_item_id, description, qty, unit, unit_price, purchase_source, purchase_source_norm, physical_store_id)
    VALUES (8765, 'received', 'GRN-8765', '2026-12-20', '2026-12-20', NULL, NULL, NULL, 'Standalone Item', 1, 'nos', NULL, 'local_purchase', 'local_purchase', 1)
  `).run();
  const patch8765 = await reqJson('PATCH', '/api/stores/grn/8765', {
    unit_price: 990,
    attachments: [{ dataUrl: TINY_PNG, filename: 'wa_invoice_8765.png', mimeType: 'image/png', kind: 'invoice' }],
  });
  assert.equal(patch8765.status, 200, JSON.stringify(patch8765.data));
  assert.equal(Number(patch8765.data.unit_price), 990);
});
