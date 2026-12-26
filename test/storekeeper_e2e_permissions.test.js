'use strict';

/**
 * End-to-end Storekeeper (non-admin) permission & workflow regression suite.
 *
 * Verifies all 4 previously blocked Storekeeper actions on the PostgreSQL route
 * stack (src/routes/storesPostgres.js + src/lib/storesAsync.js + src/lib/capabilities.js)
 * as real non-admin users (CW Storekeeper & Site Storekeeper):
 *   1. Add Stock Issues (POST /issues, POST /stock-issue, GET /stock-items/search)
 *   2. Receive Invoice Documents / Upload GRN Photos (POST /grn/:id/photos, GET /evidence-photos/:id/raw, PATCH /grn/:id)
 *   3. Record Received / GRN (POST /grn, POST /grn-vouchers, POST /grn/bulk-receive)
 *   4. Create Material Requests / MRN (POST /mrn with asset_id, free-text body.asset, and default store resolution)
 *
 * Also verifies live PostgreSQL read-only store context resolution (authRepo.listUserStores /
 * activeContextMiddleware) when DATABASE_URL is provided.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os');
const path = require('path');
const fs = require('fs');
const express = require('express');
const Database = require('better-sqlite3');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-sk-e2e-'));
const TEST_UPLOAD_DIR = path.join(TMP, 'uploads');
fs.mkdirSync(TEST_UPLOAD_DIR, { recursive: true });
process.env.UPLOAD_DIR = TEST_UPLOAD_DIR;

const config = require('../src/config');
config.uploadDir = TEST_UPLOAD_DIR;

const capabilities = require('../src/lib/capabilities');
const { storeScope } = require('../src/lib/storesAsync');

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
    CREATE TABLE store_location_access (id INTEGER PRIMARY KEY, user_id INTEGER, store_location_id INTEGER, can_view INTEGER DEFAULT 1, can_request INTEGER DEFAULT 1, can_receive INTEGER DEFAULT 1, can_issue INTEGER DEFAULT 1, can_dispatch INTEGER DEFAULT 1, can_count INTEGER DEFAULT 1);
    CREATE TABLE store_location_mappings (id INTEGER PRIMARY KEY, store_location_id INTEGER, legacy_store_id INTEGER, is_primary INTEGER DEFAULT 1);
    CREATE TABLE assets (id INTEGER PRIMARY KEY, code TEXT, code_norm TEXT, registration TEXT, ec_code TEXT, status TEXT DEFAULT 'active', in_register INTEGER DEFAULT 1);
    CREATE TABLE asset_aliases (id INTEGER PRIMARY KEY, raw TEXT, raw_norm TEXT, asset_id INTEGER, resolved INTEGER DEFAULT 0);
    CREATE TABLE item_categories (id INTEGER PRIMARY KEY, parent_id INTEGER, name TEXT, name_norm TEXT, code TEXT, sort_order INTEGER DEFAULT 0, active INTEGER DEFAULT 1);
    CREATE TABLE store_items (id INTEGER PRIMARY KEY, item_no TEXT, name TEXT, part_number TEXT, category TEXT, category_id INTEGER, unit TEXT DEFAULT 'nos', rack TEXT, min_stock REAL DEFAULT 0, is_general INTEGER DEFAULT 0, unit_cost REAL DEFAULT 0, balance REAL DEFAULT 0);
    CREATE TABLE stock_items (id INTEGER PRIMARY KEY, code TEXT, part_number TEXT, part_number_norm TEXT, oem_part_numbers TEXT, name TEXT, section TEXT, unit TEXT DEFAULT 'nos', unit_price REAL DEFAULT 0, on_hand_qty REAL DEFAULT 0, reserved_qty REAL DEFAULT 0, baseline_at TEXT, active INTEGER DEFAULT 1, updated_at TEXT);
    CREATE TABLE job_cards (id INTEGER PRIMARY KEY, job_no TEXT, asset_id INTEGER, project_id INTEGER, workshop_id INTEGER, issue_store_location_id INTEGER, type TEXT DEFAULT 'repair', status TEXT DEFAULT 'IN_PROGRESS', is_historical INTEGER DEFAULT 0, requested_at TEXT DEFAULT '2026-12-01', flat_labour REAL, field INTEGER DEFAULT 0, field_km REAL DEFAULT 0, field_km_rate REAL, labour_cost REAL DEFAULT 0, material_cost REAL DEFAULT 0, oil_cost REAL DEFAULT 0, general_cost REAL DEFAULT 0, external_cost REAL DEFAULT 0, other_cost REAL DEFAULT 0, total_cost REAL DEFAULT 0, recorded_cost REAL, updated_at TEXT);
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
    CREATE TABLE mrn (id INTEGER PRIMARY KEY, mrn_no TEXT, req_date TEXT, required_date TEXT, requested_by TEXT, requested_sig TEXT, raised_by_user INTEGER, approval_status TEXT DEFAULT 'requested', status TEXT DEFAULT 'open', request_type TEXT DEFAULT 'vehicle', asset_id INTEGER, job_id INTEGER, project_id INTEGER, workshop_id INTEGER, purchase_source TEXT, chain_no TEXT, target_store_location_id INTEGER, parent_mrn_id INTEGER, replenishment_type TEXT, purpose TEXT, approved_at TEXT, site_authority_status TEXT DEFAULT 'approved');
    CREATE TABLE mrn_lines (id INTEGER PRIMARY KEY, mrn_id INTEGER, store_item_id INTEGER, stock_item_id INTEGER, part_number TEXT, mapping_status TEXT DEFAULT 'LEGACY_UNMAPPED', non_stock_reason TEXT, description TEXT, category TEXT, category_id INTEGER, unit TEXT DEFAULT 'nos', qty REAL DEFAULT 0, qty_received REAL DEFAULT 0, qty_issued REAL DEFAULT 0, is_cancelled INTEGER DEFAULT 0, purchase_source TEXT, supply_route TEXT, target_store_location_id INTEGER, source_store_location_id INTEGER, auto_mtn_id INTEGER, child_mrn_id INTEGER);
    CREATE TABLE mrn_approvals (id INTEGER PRIMARY KEY, mrn_id INTEGER, stage TEXT, role TEXT, approver_id INTEGER, signed_name TEXT, signature TEXT, decision TEXT, reason TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE mrn_line_invoices (id INTEGER PRIMARY KEY, mrn_line_id INTEGER, seq INTEGER DEFAULT 0, image TEXT, note TEXT, uploaded_by INTEGER, uploaded_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE grn_vouchers (id INTEGER PRIMARY KEY, grn_no TEXT, received_date TEXT, supplier TEXT, project_site TEXT, po_no TEXT, invoice_no TEXT, delivery_note_no TEXT, bin_card_page TEXT, prepared_by TEXT, prepared_sig TEXT, prepared_at TEXT, prepared_designation TEXT, approved_by TEXT, approved_sig TEXT, approved_at TEXT, approved_designation TEXT, status TEXT DEFAULT 'pending_approval', rejection_reason TEXT, chain_no TEXT, physical_store_id INTEGER);
    CREATE TABLE grn_approvals (id INTEGER PRIMARY KEY, voucher_id INTEGER, stage TEXT, role TEXT, approver_id INTEGER, signed_name TEXT, signature TEXT, decision TEXT, reason TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE grn (id INTEGER PRIMARY KEY, voucher_id INTEGER, status TEXT DEFAULT 'pending_approval', grn_no TEXT, grn_date TEXT, mrn_id INTEGER, mrn_line_id INTEGER, store_item_id INTEGER, stock_item_id INTEGER, part_number TEXT, mapping_status TEXT, description TEXT, received_part_no TEXT, qty REAL DEFAULT 0, unit TEXT DEFAULT 'nos', unit_price REAL, supplier TEXT, po_no TEXT, invoice_no TEXT, invoice_date TEXT, delivery_note_no TEXT, delivery_date TEXT, bin_card_page TEXT, purchase_source TEXT, purchase_source_norm TEXT, project_site TEXT, prepared_by TEXT, prepared_sig TEXT, prepared_at TEXT, approved_by TEXT, approved_sig TEXT, approved_at TEXT, rejection_reason TEXT, priced_at TEXT, chain_no TEXT, store_id INTEGER, physical_store_id INTEGER);
    CREATE TABLE min_notes (id INTEGER PRIMARY KEY, min_no TEXT, issue_date TEXT, project_id INTEGER, asset_id INTEGER, job_id INTEGER, workshop_id INTEGER, purpose TEXT, requested_by TEXT, approved_by TEXT, received_by TEXT, status TEXT DEFAULT 'issued');
    CREATE TABLE issues (id INTEGER PRIMARY KEY, asset_id INTEGER, project_id INTEGER, project_id_source TEXT, job_id INTEGER, service_id INTEGER, store_item_id INTEGER, stock_item_id INTEGER, part_number TEXT, mapping_status TEXT DEFAULT 'LEGACY_UNMAPPED', non_stock_reason TEXT, description TEXT, unit TEXT DEFAULT 'nos', qty REAL DEFAULT 1, unit_price REAL, line_total REAL, total_cost REAL, issue_date TEXT, issued_by TEXT, received_by TEXT, category TEXT, category_id INTEGER, grn_id INTEGER, mrn_line_id INTEGER, mrn_no TEXT, min_id INTEGER, min_no TEXT, purpose TEXT, chain_no TEXT, voided INTEGER DEFAULT 0, store_id INTEGER, physical_store_id INTEGER);
    CREATE TABLE issue_returns (id INTEGER PRIMARY KEY, issue_id INTEGER, qty REAL, return_date TEXT);
    CREATE TABLE stock_moves (id INTEGER PRIMARY KEY, section TEXT, item_key TEXT, item_name TEXT, store_item_id INTEGER, kind TEXT, qty REAL, unit_price REAL, txn_date TEXT, source_table TEXT, source_id INTEGER, counts INTEGER DEFAULT 1, store_id INTEGER, physical_store_id INTEGER, ref TEXT, asset_id INTEGER, job_id INTEGER, mrn_line_id INTEGER, grn_id INTEGER);
    CREATE TABLE stock_opening (section TEXT PRIMARY KEY, mode TEXT, cutover TEXT);
    CREATE TABLE count_sessions (id INTEGER PRIMARY KEY, section TEXT, scope TEXT, kind TEXT, status TEXT, approved_at TEXT, store_id INTEGER, physical_store_id INTEGER);
    CREATE TABLE mtn (id INTEGER PRIMARY KEY, mtn_no TEXT, mrn_id INTEGER, from_store_location_id INTEGER, to_store_location_id INTEGER, from_location TEXT, to_location TEXT, status TEXT, txn_date TEXT, chain_no TEXT);
    CREATE TABLE delivery_discrepancies (id INTEGER PRIMARY KEY, chain_no TEXT, mrn_id INTEGER, mrn_line_id INTEGER, grn_id INTEGER, item_description TEXT, qty_expected REAL, qty_received REAL, qty_short REAL, reason TEXT, reported_by_user INTEGER, status TEXT DEFAULT 'open');
    CREATE TABLE line_evidence_photos (id INTEGER PRIMARY KEY, entity_type TEXT, entity_id INTEGER, kind TEXT DEFAULT 'general', file_path TEXT, file_name TEXT, mime_type TEXT, file_size INTEGER, caption TEXT, uploaded_by INTEGER, uploaded_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE audit_log (id INTEGER PRIMARY KEY, user_id INTEGER, entity TEXT, entity_id INTEGER, action TEXT, after_json TEXT, reason TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
  `);

  db.exec(`
    INSERT INTO workshops (id, code, name, active) VALUES (1, 'CW', 'Central Workshop', 1);
    INSERT INTO store_locations (id, code, name, store_type, workshop_id, project_id, active, is_default) VALUES
      (1, 'MAIN-STORES', 'Central Main Stores', 'MAIN_STORE', NULL, NULL, 1, 0),
      (2, 'MAIN-WORKSHOP', 'Central Main Workshop Stores', 'MAIN_WORKSHOP_STORE', 1, NULL, 1, 1),
      (4, 'SITE-STORE-4', 'CEP-03 Project Site Store', 'SITE_STORE', NULL, 1, 1, 0);
    INSERT INTO store_location_mappings (id, store_location_id, legacy_store_id, is_primary) VALUES (1, 2, 1, 1);

    -- Real non-admin Storekeeper (Priyankara-like: workshop_id=1, store_location_id=NULL, sla=[1, 2])
    INSERT INTO users (id, username, full_name, signature, active, workshop_id, store_location_id)
    VALUES
      (11, 'priyankara_test', 'Priyankara', 'P.S.', 1, 1, NULL),
      (12, 'cw_only_sk', 'CW Store2 Only', 'C.W.', 1, 1, NULL),
      (13, 'cw_revoked_s1', 'CW Revoked S1', 'C.R.', 1, 1, NULL),
      (14, 'site_sk_4', 'Site Storekeeper 4', 'S.4.', 1, 1, NULL);

    INSERT INTO store_location_access (user_id, store_location_id, can_view, can_request, can_receive, can_issue, can_dispatch, can_count) VALUES
      (11, 1, 1, 1, 1, 1, 1, 1),
      (11, 2, 1, 1, 1, 1, 1, 1),
      (12, 2, 1, 1, 1, 1, 1, 1),
      (13, 1, 0, 0, 0, 0, 0, 0),
      (13, 2, 1, 1, 1, 1, 1, 1),
      (14, 4, 1, 1, 1, 1, 1, 1);

    INSERT INTO assets (id, code, code_norm, registration, ec_code) VALUES (10, 'EX-900', 'EX900', 'WP-SK-9000', 'EC-900');
    INSERT INTO store_items (id, item_no, name, part_number, category, unit, unit_cost)
    VALUES
      (50, 'GEN-050', 'Hydraulic Filter Element', NULL, 'Filters', 'nos', 4500),
      (51, 'GEN-051', 'Engine Oil Filter', 'FLT-0001', 'Filters', 'nos', 2200);
    INSERT INTO stock_items (id, code, name, part_number, part_number_norm, section, unit, unit_price, on_hand_qty, active)
    VALUES
      (901, 'SK-901', 'Engine Oil Filter', 'FLT-0001', 'FLT0001', 'filter', 'nos', 2200, 12, 1),
      (902, 'SK-902', 'Master Only Seal', 'HYD-0009', 'HYD0009', 'general', 'set', 6800, 4, 1);

    -- Stock moves in store 2 (MAIN-WORKSHOP), NOT store 1
    INSERT INTO stock_moves (id, section, item_key, item_name, store_item_id, kind, qty, unit_price, txn_date, source_table, source_id, counts, store_id, physical_store_id)
    VALUES
      (1, 'filter', 'item:50', 'Hydraulic Filter Element', 50, 'in', 10, 4500, '2026-12-01', 'grn', 301, 1, 1, 2),
      (2, 'filter', 'item:51', 'Engine Oil Filter', 51, 'in', 12, 2200, '2026-12-01', 'grn', 301, 1, 1, 2);

    INSERT INTO job_cards (id, job_no, asset_id, workshop_id, type, status)
    VALUES (100, 'JC-SK-100', 10, 1, 'repair', 'IN_PROGRESS');

    INSERT INTO mrn (id, mrn_no, req_date, requested_by, approval_status, status, asset_id, job_id, workshop_id, purchase_source, chain_no, target_store_location_id)
    VALUES
      (200, 'MRN-SK-200', '2026-12-01', 'priyankara_test', 'approved', 'open', 10, 100, 1, 'local_purchase', 'CHN-2026-00200', 2),
      (204, 'MRN-SITE-204', '2026-12-01', 'site_sk_4', 'approved', 'open', 10, 100, 1, 'head_office', 'CHN-2026-00204', 4);

    INSERT INTO mrn_lines (id, mrn_id, store_item_id, description, category, unit, qty, qty_received, purchase_source, target_store_location_id)
    VALUES
      (201, 200, 50, 'Hydraulic Filter Element', 'Filters', 'nos', 10, 2, 'local_purchase', 2),
      (205, 204, 50, 'Hydraulic Filter Element', 'Filters', 'nos', 5, 0, 'head_office', 4);

    -- Store 2 GRN + Legacy NULL-store GRN + Site Store 4 GRN
    INSERT INTO grn (id, status, grn_no, grn_date, delivery_date, mrn_id, mrn_line_id, store_item_id, description, qty, unit, unit_price, supplier, invoice_no, purchase_source, purchase_source_norm, chain_no, store_id, physical_store_id)
    VALUES
      (301, 'pending_approval', 'GRN-SK-301', '2026-12-05', '2026-12-05', 200, 201, 50, 'Hydraulic Filter Element', 2, 'nos', NULL, 'Lanka Filters', NULL, 'local_purchase', 'local_purchase', 'CHN-2026-00200', 1, 2),
      (302, 'approved', 'GRN-SK-LEGACY', '2026-11-01', '2026-11-01', 200, 201, 50, 'Legacy Pin', 1, 'nos', 1500, 'Legacy Co', 'INV-LEG-1', 'local_purchase', 'local_purchase', NULL, 1, NULL),
      (304, 'pending_approval', 'GRN-SITE-304', '2026-12-06', '2026-12-06', 204, 205, 50, 'Site Filter', 2, 'nos', NULL, 'Site Vendor', NULL, 'head_office', 'head_office', 'CHN-2026-00204', NULL, 4);
  `);
  return db;
}

const cwDb = createSchemaDb(path.join(TMP, 'cw.db'));

function makeFakePgRepo() {
  const execAll = (sql, args) => cwDb.prepare(pgSqlToSqlite(sql)).all(...bindArgs(args));
  const execGet = (sql, args) => cwDb.prepare(pgSqlToSqlite(sql)).get(...bindArgs(args));
  const execRun = (sql, args) => {
    const info = cwDb.prepare(pgSqlToSqlite(sql)).run(...bindArgs(args));
    return { changes: info.changes, lastInsertRowid: Number(info.lastInsertRowid || 0) };
  };
  const coreAdapter = {
    client: 'postgres',
    table: (name) => name,
    now: () => "datetime('now')",
    all: async (sql, args = []) => execAll(sql, args),
    get: async (sql, args = []) => execGet(sql, args),
    run: async (sql, args = []) => execRun(sql, args),
    query: async (sql, args = []) => {
      const rows = execAll(sql, args);
      const fields = rows[0] ? Object.keys(rows[0]).map((name) => ({ name, dataTypeID: 0 })) : [];
      return { rows, fields, rowCount: rows.length };
    },
  };
  const repo = {
    schema: 'cw',
    now: () => "datetime('now')",
    coreDb: () => coreAdapter,
    tx: () => coreAdapter,
    forWorkshop: () => repo,
    all: async (sql, ...args) => execAll(sql, args),
    get: async (sql, ...args) => execGet(sql, args),
    run: async (sql, ...args) => execRun(sql, args),
    insert: async (sql, ...args) => execRun(sql, args).lastInsertRowid,
    audit: async (user, entity, entityId, action, after, reason = null) => {
      execRun(
        'INSERT INTO audit_log (user_id, entity, entity_id, action, after_json, reason) VALUES (?, ?, ?, ?, ?, ?)',
        [user?.id || null, entity, entityId || null, action, after ? JSON.stringify(after) : null, reason]
      );
    },
    mutation: async (_req, _action, work) => {
      const out = await work(repo);
      return { status: out.status || 200, body: out.body, replayed: false, event: out.event, eventData: out.eventData };
    },
  };
  return repo;
}

const USERS = {
  cw_sk: {
    id: 11,
    username: 'priyankara_test',
    fullName: 'Priyankara',
    roles: ['storekeeper'],
    workshop_id: 1,
    activeWorkshopId: 1,
    // Intentionally set activeStoreId = 1 (without activeStoreExplicit) to prove storeScope picks store 2 (MAIN-WORKSHOP)
    activeStoreId: 1,
    activeContext: { activeStoreExplicit: false },
    caps: [
      'stores.view', 'stores.issue', 'stores.stock_issue',
      'stores.grn.receive', 'stores.grn.edit',
      'stores.mrn.create', 'stores.mrn.edit',
      'stores.items.edit', 'stores.issue_return',
    ],
    permissions: { stores: 'full', jobs: 'edit', tb_grn: 'edit', tb_issue: 'edit' },
  },
  site_sk: {
    id: 14,
    username: 'site_sk_4',
    fullName: 'Site Storekeeper 4',
    roles: ['site_storekeeper'],
    workshop_id: 1,
    activeWorkshopId: 1,
    activeStoreId: 4,
    activeContext: { activeStoreExplicit: false },
    caps: [
      'stores.view', 'stores.issue', 'stores.stock_issue',
      'stores.grn.receive',
      'stores.mrn.create', 'stores.mrn.edit',
    ],
    permissions: { stores: 'edit', jobs: 'view', tb_grn: 'none', tb_issue: 'none' },
  },
};

const fakeRepo = makeFakePgRepo();
const storesRepo = require('../src/db/repos/storesRepo');
const origForUser = storesRepo.forUser;
storesRepo.forUser = async () => fakeRepo;

let activeUserKey = 'cw_sk';
const storesPostgresRouter = require('../src/routes/storesPostgres');
const { errorHandler } = require('../src/lib/http');

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use((req, _res, next) => {
  const key = req.headers['x-test-user'] || activeUserKey;
  req.user = USERS[key];
  next();
});
app.use('/api/stores', storesPostgresRouter);
app.use(errorHandler);

let server;
let baseUrl;

async function apiReq(method, urlPath, { user = 'cw_sk', body = undefined, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      'content-type': 'application/json',
      'x-test-user': user,
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('application/json') ? await res.json() : Buffer.from(await res.arrayBuffer());
  return { status: res.status, data, contentType: ct };
}

const TINY_PNG_B64 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';

test.before(async () => {
  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}/api/stores`;
      resolve();
    });
  });
});

test.after(async () => {
  storesRepo.forUser = origForUser;
  if (server) await new Promise((resolve) => server.close(resolve));
  cwDb.close();
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {}
});

test('0. storeScope defaults CW Storekeeper to Store 2 (MAIN-WORKSHOP), honors revocations, and MRN create has no stores module edit gate', async () => {
  const cwScope = await storeScope(fakeRepo, USERS.cw_sk);
  assert.equal(cwScope.global, false);
  assert.equal(cwScope.primary, 2, 'CW storekeeper default store must be MAIN-WORKSHOP (2), not MAIN-STORES (1)');
  assert.deepEqual(cwScope.ids.sort((a, b) => a - b), [1, 2]);

  // Co-located central rule adds store 1 when CW user only has store 2 row
  const cwOnlyScope = await storeScope(fakeRepo, { id: 12, roles: ['storekeeper'], workshop_id: 1, caps: [] });
  assert.equal(cwOnlyScope.primary, 2);
  assert.deepEqual(cwOnlyScope.ids.sort((a, b) => a - b), [1, 2]);

  // Explicit revocation row on store 1 is NEVER overridden by co-located rule
  const cwRevokedScope = await storeScope(fakeRepo, { id: 13, roles: ['storekeeper'], workshop_id: 1, caps: [] });
  assert.equal(cwRevokedScope.primary, 2);
  assert.deepEqual(cwRevokedScope.ids, [2]);
  assert.equal(cwRevokedScope.can(1, 'view'), false);

  // Site storekeeper stays locked strictly to store 4
  const siteScope = await storeScope(fakeRepo, USERS.site_sk);
  assert.equal(siteScope.global, false);
  assert.equal(siteScope.primary, 4);
  assert.deepEqual(siteScope.ids, [4]);
  assert.equal(siteScope.can(2, 'view'), false);

  // capabilities.needsFor(['stores.mrn.create']) must NOT require stores='edit'
  const needs = capabilities.needsFor(['stores.mrn.create']);
  assert.equal(needs['stores.mrn.create'], undefined, 'stores.mrn.create should match backend MRN_CREATE_PATH bypass');

  // PG-native boolean & string bigint ID resilience in storeScope (true/false, '1'/'2')
  const pgBoolRepo = {
    all: async () => [
      { id: '1', code: 'MAIN-STORES', store_type: 'MAIN_STORE', workshop_id: null, active: true, is_default: false, can_view: true, can_request: true, can_receive: true, can_issue: true, can_dispatch: true },
      { id: '2', code: 'MAIN-WORKSHOP', store_type: 'MAIN_WORKSHOP_STORE', workshop_id: '1', active: true, is_default: true, can_view: true, can_request: true, can_receive: true, can_issue: true, can_dispatch: true },
    ],
    get: async () => ({ store_location_id: null }),
  };
  const pgBoolScope = await storeScope(pgBoolRepo, { id: 11, roles: ['storekeeper'], workshop_id: 1, caps: [] });
  assert.equal(pgBoolScope.global, false);
  assert.equal(pgBoolScope.primary, 2);
  assert.equal(pgBoolScope.can(1, 'receive'), true);
  assert.equal(pgBoolScope.can('1', 'issue'), true);
  assert.equal(pgBoolScope.can(2, 'receive'), true);
  assert.equal(pgBoolScope.can(4, 'view'), false);
});

test('1. Action 4 — Storekeeper creates MRN (asset_id, free-text body.asset, and Site Storekeeper)', async () => {
  // CW Storekeeper with asset_id — must file under Store 2 (MAIN-WORKSHOP)
  const r1 = await apiReq('POST', '/mrn', {
    user: 'cw_sk',
    body: {
      request_type: 'vehicle',
      asset_id: 10,
      job_id: 100,
      purpose: 'Badalgama W/Shop',
      lines: [{ store_item_id: 50, description: 'Hydraulic Filter Element', qty: 2, unit: 'nos' }],
    },
  });
  assert.equal(r1.status, 201, JSON.stringify(r1.data));
  assert.equal(r1.data.mrn.target_store_location_id, 2);

  // CW Storekeeper with free-text body.asset (no asset_id, no asset_code)
  const r2 = await apiReq('POST', '/mrn', {
    user: 'cw_sk',
    body: {
      request_type: 'vehicle',
      asset: 'EX-900',
      purpose: 'Free-text vehicle lookup',
      lines: [{ description: 'Bolt M12', qty: 4, unit: 'nos' }],
    },
  });
  assert.equal(r2.status, 201, JSON.stringify(r2.data));
  assert.equal(r2.data.mrn.asset_id, 10);
  assert.equal(r2.data.mrn.target_store_location_id, 2);

  // Site Storekeeper creates MRN under Store 4
  const r3 = await apiReq('POST', '/mrn', {
    user: 'site_sk',
    body: {
      request_type: 'vehicle',
      asset_id: 10,
      purpose: 'CEP-03 Site',
      lines: [{ description: 'Site Hose', qty: 1, unit: 'nos' }],
    },
  });
  assert.equal(r3.status, 201, JSON.stringify(r3.data));
  assert.equal(r3.data.mrn.target_store_location_id, 4);
  assert.equal(r3.data.mrn.site_authority_status, 'pending');
});

test('2. Action 3 — Storekeeper records Received / GRN (POST /grn, /grn-vouchers, /grn/bulk-receive)', async () => {
  // POST /grn by CW Storekeeper against Store 2 MRN
  const r1 = await apiReq('POST', '/grn', {
    user: 'cw_sk',
    body: {
      mrn_id: 200,
      mrn_line_id: 201,
      description: 'Hydraulic Filter Element',
      qty: 2,
      supplier: 'Lanka Filters',
      purchase_source: 'local_purchase',
    },
  });
  assert.equal(r1.status, 201, JSON.stringify(r1.data));
  assert.equal(r1.data.physical_store_id, 2);

  // POST /grn-vouchers without explicit physical_store_id must land in Store 2 (not Store 1)
  const r2 = await apiReq('POST', '/grn-vouchers', {
    user: 'cw_sk',
    body: {
      supplier: 'Lanka Filters',
      purchase_source: 'local_purchase',
      lines: [{ mrn_id: 200, mrn_line_id: 201, description: 'Hydraulic Filter Element', qty: 1 }],
    },
  });
  assert.equal(r2.status, 201, JSON.stringify(r2.data));
  assert.equal(r2.data.physical_store_id, 2);

  // POST /grn/bulk-receive
  const r3 = await apiReq('POST', '/grn/bulk-receive', {
    user: 'cw_sk',
    body: {
      supplier: 'Lanka Filters',
      rows: [{ mrn_id: 200, mrn_line_id: 201, qty: 1 }],
    },
  });
  assert.equal(r3.status, 201, JSON.stringify(r3.data));
  assert.equal(Number(r3.data.received), 1);

  // Site Storekeeper receives head_office purchase into their own Store 4 (not forced to Store 1)
  const r4 = await apiReq('POST', '/grn', {
    user: 'site_sk',
    body: {
      mrn_id: 204,
      mrn_line_id: 205,
      description: 'Hydraulic Filter Element',
      qty: 2,
      purchase_source: 'head_office',
      physical_store_id: 4,
    },
  });
  assert.equal(r4.status, 201, JSON.stringify(r4.data));
  assert.equal(r4.data.physical_store_id, 4);

  // Site Storekeeper attempting to receive into Store 2 is strictly blocked (403)
  const r5 = await apiReq('POST', '/grn', {
    user: 'site_sk',
    body: {
      description: 'Unauthorized Store 2 Item',
      qty: 1,
      physical_store_id: 2,
    },
  });
  assert.equal(r5.status, 403);
});

test('3. Action 2 — Storekeeper uploads GRN invoice photos & updates invoice/price (including legacy NULL-store GRN)', async () => {
  // Upload invoice photo on Store 2 GRN
  const p1 = await apiReq('POST', '/grn/301/photos', {
    user: 'cw_sk',
    body: { data_url: TINY_PNG_B64, file_name: 'inv-301.png', kind: 'invoice' },
  });
  assert.equal(p1.status, 201, JSON.stringify(p1.data));
  assert.ok(p1.data.id);

  // Read back raw photo as CW Storekeeper
  const raw1 = await apiReq('GET', `/evidence-photos/${p1.data.id}/raw`, { user: 'cw_sk' });
  assert.equal(raw1.status, 200);
  assert.match(raw1.contentType, /image\/png/);

  // Upload invoice photo on legacy NULL-store GRN (302) as non-admin CW Storekeeper
  const pLegacy = await apiReq('POST', '/grn/302/photos', {
    user: 'cw_sk',
    body: { data_url: TINY_PNG_B64, file_name: 'inv-legacy.png', kind: 'invoice' },
  });
  assert.equal(pLegacy.status, 201, JSON.stringify(pLegacy.data));

  // PATCH /grn/301 with price + invoice succeeds now that photo is attached
  const u1 = await apiReq('PATCH', '/grn/301', {
    user: 'cw_sk',
    body: { unit_price: 4750, invoice_no: 'INV-301-A', supplier: 'Lanka Filters' },
  });
  assert.equal(u1.status, 200, JSON.stringify(u1.data));
  assert.equal(Number(u1.data.unit_price), 4750);
  assert.equal(u1.data.invoice_no, 'INV-301-A');

  // Exact GRN 8764 scenario: Store 1 GRN with store_item_id = NULL, mrn_line_id = 201, inline invoice attachment + price
  cwDb.prepare(`
    INSERT INTO grn (id, status, grn_no, grn_date, delivery_date, mrn_id, mrn_line_id, store_item_id, description, qty, unit, unit_price, purchase_source, purchase_source_norm, physical_store_id)
    VALUES (8764, 'received', NULL, '2026-12-20', '2026-12-20', 200, 201, NULL, 'Store 1 Unlinked Part', 1, 'nos', NULL, 'local_purchase', 'local_purchase', 1)
  `).run();
  const u8764 = await apiReq('PATCH', '/grn/8764', {
    user: 'cw_sk',
    body: {
      unit_price: 3200,
      supplier: 'Colombo Seals',
      invoice_no: 'INV-8764-SK',
      attachments: [{ dataUrl: TINY_PNG_B64, filename: 'whatsapp_invoice.png', mimeType: 'image/png', kind: 'invoice' }],
    },
  });
  assert.equal(u8764.status, 200, JSON.stringify(u8764.data));
  assert.equal(Number(u8764.data.unit_price), 3200);
  assert.equal(u8764.data.invoice_no, 'INV-8764-SK');
  assert.equal(u8764.data.attachments.length, 1);

  // Storekeeper WITHOUT stores.grn.override_doc attempting provisional override on undocumented GRN gets 403
  const newUndoc = await apiReq('POST', '/grn', {
    user: 'cw_sk',
    body: { description: 'Undocumented Bolt', qty: 1, physical_store_id: 2 },
  });
  assert.equal(newUndoc.status, 201);
  const overrideFail = await apiReq('PATCH', `/grn/${newUndoc.data.id}`, {
    user: 'cw_sk',
    body: { unit_price: 100, allow_without_doc: true, override_reason: 'No invoice yet' },
  });
  assert.equal(overrideFail.status, 403);
  assert.equal(overrideFail.data.code, 'FORBIDDEN_DOC_OVERRIDE');

  // Site Storekeeper can upload photo to their own Store 4 GRN (304), but NOT Store 2 GRN (301)
  const pSiteOk = await apiReq('POST', '/grn/304/photos', {
    user: 'site_sk',
    body: { data_url: TINY_PNG_B64, file_name: 'site-inv.png', kind: 'invoice' },
  });
  assert.equal(pSiteOk.status, 201, JSON.stringify(pSiteOk.data));

  const pSiteBlocked = await apiReq('POST', '/grn/301/photos', {
    user: 'site_sk',
    body: { data_url: TINY_PNG_B64, file_name: 'cross-store.png', kind: 'invoice' },
  });
  assert.equal(pSiteBlocked.status, 403);
});

test('4. Action 1 — Storekeeper searches stock & records Stock Issues (POST /issues & POST /stock-issue)', async () => {
  // GET /stock-items/search enriches store_items with real core.stock_items IDs and Store 2 balances
  const srch = await apiReq('GET', '/stock-items/search?q=Filter', { user: 'cw_sk' });
  assert.equal(srch.status, 200);
  const unmappedItem = srch.data.find((x) => x.store_item_id === 50);
  const mappedItem = srch.data.find((x) => x.store_item_id === 51);
  assert.ok(unmappedItem, 'store_item 50 should be returned');
  assert.equal(unmappedItem.stock_item_id, null, 'unmapped store_item must NOT spoof stock_item_id with store_items.id');
  assert.ok(unmappedItem.balance >= 10, `expected Store 2 balance >= 10, got ${unmappedItem.balance}`);
  assert.ok(mappedItem, 'store_item 51 should be returned');
  assert.equal(mappedItem.stock_item_id, 901, 'mapped store_item should link to real core.stock_items.id (901)');
  assert.equal(mappedItem.part_number, 'FLT-0001');

  // POST /issues referencing Store 2 GRN (301) WITHOUT physical_store_id must NOT fail with 403 store mismatch
  const iss1 = await apiReq('POST', '/issues', {
    user: 'cw_sk',
    body: {
      job_id: 100,
      grn_id: 301,
      mrn_line_id: 201,
      store_item_id: 50,
      description: 'Hydraulic Filter Element',
      qty: 1,
    },
  });
  assert.equal(iss1.status, 201, JSON.stringify(iss1.data));
  assert.equal(iss1.data.issue.physical_store_id, 2);

  // POST /stock-issue (multi-line MIN) with both unmapped catalog item & Store 2 GRN line succeeds under Store 2
  const iss2 = await apiReq('POST', '/stock-issue', {
    user: 'cw_sk',
    body: {
      job_id: 100,
      received_by: 'Mechanic Nimal',
      lines: [
        { store_item_id: 50, description: 'Hydraulic Filter Element', qty: 1, unit: 'nos', unit_price: 4500 },
        { grn_id: 301, mrn_line_id: 201, store_item_id: 50, description: 'Hydraulic Filter Element', qty: 1, unit: 'nos', unit_price: 4750 },
      ],
    },
  });
  assert.equal(iss2.status, 201, JSON.stringify(iss2.data));
  assert.equal(iss2.data.issued.length, 2);
  const savedIssues = cwDb.prepare('SELECT physical_store_id FROM issues WHERE min_id = ?').all(iss2.data.min_id);
  assert.equal(savedIssues.length, 2);
  assert.ok(savedIssues.every((r) => r.physical_store_id === 2), 'all MIN issues must post to Store 2');

  // Site Storekeeper attempting to issue a CW Store 2 GRN is strictly blocked (403)
  const issBlocked = await apiReq('POST', '/stock-issue', {
    user: 'site_sk',
    body: {
      job_id: 100,
      received_by: 'Site Mechanic',
      lines: [{ grn_id: 301, description: 'Hydraulic Filter Element', qty: 1 }],
    },
  });
  assert.equal(issBlocked.status, 403);
});

test('5. Live PostgreSQL read-only authRepo store context verification (Priyankara & bandula_b)', { skip: !process.env.DATABASE_URL }, async (t) => {
  const { runtimeDb, closeRuntimeDb } = require('../src/db/runtime');
  const authRepo = require('../src/db/repos/authRepo');
  const context = require('../src/lib/context');
  const db = runtimeDb();
  t.after(async () => { await closeRuntimeDb(); });

  for (const username of ['Priyankara', 'bandula_b']) {
    const user = await authRepo.userByUsername(username);
    if (!user) continue;
    const roles = await authRepo.rolesForUser(user.id, db);
    const access = await authRepo.getUserAccess({ ...user, roles }, { db });
    assert.ok(Array.isArray(access.storeLocations) && access.storeLocations.length >= 1, `${username} must receive storeLocations`);
    assert.equal(access.primaryStoreId, 2, `${username} primaryStoreId must be 2 (MAIN-WORKSHOP), got ${access.primaryStoreId}`);
    assert.equal(access.storeLocations[0].store_location_id, 2);
    assert.equal(access.storeLocations[0].can_issue, 1);
    assert.equal(access.storeLocations[0].can_receive, 1);
    assert.equal(access.storeLocations[0].can_request, 1);

    // Run activeContextMiddleware in PG mode with no X-Store-Location-Id header
    const req = { headers: {}, query: {}, user: { ...user, roles, ...access } };
    await new Promise((resolve) => context.activeContextMiddleware(req, {}, resolve));
    assert.equal(req.user.activeStoreId, 2, `${username} activeStoreId must resolve to 2 (MAIN-WORKSHOP)`);
    assert.equal(req.user.activeContext.activeStoreCode, 'MAIN-WORKSHOP');
    assert.equal(req.user.isAllSitesMode, false);
  }
});
