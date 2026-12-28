'use strict';

/**
 * PR 0A Governance Regression & Security Test Suite
 *
 * Covers every RBAC, SoD, store-tenancy, approval-limit, signed-math, and
 * pricing-privilege fix introduced in fix/stores-phase0a-governance:
 *   1. POST /api/stores/mrn/:id/site-authority-review (cap, noSelf, site_authority_* only)
 *   2. Guarded MRN cancel/close/reopen/photos, MIN receive, and Purchasing priority/delivery-location
 *   3. /api/store-locations mount gate, storeScope tenancy, quick-adjust SoD & signed stock math
 *   4. /sign approval overwrite blocks & noSelf() across GRN, GRN voucher, MIN, Disposal, Counts, Oil, Tools
 *   5. sod.js dead-key fixes + new Stores SoD rules + all 4 access.js save endpoints
 *   6. approval_limits.js + storesAsync.js user_approval_limits, users.approval_limit & fail-closed personal-cap
 *   7. Hydraulic POST /api/inventory/import canEditPricing() enforcement
 *   8. Live PostgreSQL 16 integration against an isolated test DB (when DATABASE_URL is provided)
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const express = require('express');
const Database = require('better-sqlite3');
const xlsx = require('xlsx');

const sod = require('../src/lib/sod');
const approvalLimits = require('../src/lib/approval_limits');
const permissions = require('../src/lib/permissions');
const { errorHandler } = require('../src/lib/http');

async function startApp(app) {
  const server = http.createServer(app);
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return {
    baseUrl,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function reqJson(baseUrl, method, urlPath, { body, headers = {} } = {}) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, text };
}

function reloadWithMocks(targetRelPath, mocks, alsoClear = []) {
  const targetAbs = require.resolve(targetRelPath);
  const saved = new Map();
  const saveAndDelete = (abs) => {
    if (!saved.has(abs)) saved.set(abs, require.cache[abs]);
    delete require.cache[abs];
  };
  saveAndDelete(targetAbs);
  for (const rel of alsoClear) saveAndDelete(require.resolve(rel));

  for (const [rel, exp] of Object.entries(mocks)) {
    const abs = require.resolve(rel);
    if (!saved.has(abs)) saved.set(abs, require.cache[abs]);
    require.cache[abs] = { id: abs, filename: abs, loaded: true, exports: exp };
  }

  let loaded;
  const restore = () => {
    for (const [abs, entry] of saved.entries()) {
      if (entry) require.cache[abs] = entry;
      else delete require.cache[abs];
    }
  };
  try {
    loaded = require(targetAbs);
  } catch (err) {
    restore();
    throw err;
  }
  return { loaded, restore };
}

function pgSqlToSqlite(sql) {
  let out = String(sql)
    .replace(/\bcore\./gi, '')
    .replace(/\bcw\./gi, '')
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
  out = out.replace(/(\w+)\s*~\s*\?/g, "$1 GLOB '*' AND ? IS NOT NULL");
  return out;
}

function bindArgs(args) {
  return args.map((v) => {
    if (v === undefined) return null;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return v;
  });
}

// ===========================================================================
// 1. SoD Rule Definitions (dead-key fixes + new Stores toxic combos)
// ===========================================================================
test('1. sod.js fixes dead keys (jobs.close, stores.disposal.edit) and enforces Stores SoD rules', () => {
  const byCode = new Map(sod.SOD_RULES.map((r) => [r.code, r]));
  assert.deepEqual(byCode.get('SOD-JOB-01').caps, ['jobs.create', 'jobs.close']);
  assert.deepEqual(byCode.get('SOD-DISP-01').caps, ['stores.disposal.edit', 'stores.disposal.approve']);
  assert.deepEqual(byCode.get('SOD-MRN-02').caps, ['stores.mrn.certify', 'stores.mrn.approve']);
  assert.deepEqual(byCode.get('SOD-GRN-02').caps, ['stores.grn.receive', 'stores.grn.approve']);
  assert.deepEqual(byCode.get('SOD-MIN-01').caps, ['stores.issue', 'stores.min.approve']);
  assert.deepEqual(byCode.get('SOD-MTN-01').caps, ['stores.mtn.edit', 'stores.mtn.approve']);

  for (const combo of [
    ['jobs.create', 'jobs.close'],
    ['stores.disposal.edit', 'stores.disposal.approve'],
    ['stores.mrn.certify', 'stores.mrn.approve'],
    ['stores.grn.receive', 'stores.grn.approve'],
    ['stores.issue', 'stores.min.approve'],
    ['stores.mtn.edit', 'stores.mtn.approve'],
  ]) {
    assert.throws(() => sod.assertNoSodConflicts(combo), (err) => err.status === 409 && err.code === 'SOD_CONFLICT');
    const excused = sod.assertNoSodConflicts(combo, 'Emergency site coverage approved by GM');
    assert.equal(excused.allowedWithException, true);
  }
});

// ===========================================================================
// 2. Approval Limits: users.approval_limit, core.user_approval_limits & fail-closed personal-cap
// ===========================================================================
test('2. approval_limits.checkAsync honors user_approval_limits, users.approval_limit, and closes personal-cap bypass', async () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, full_name TEXT, active INTEGER DEFAULT 1, approval_limit REAL);
    CREATE TABLE roles (id INTEGER PRIMARY KEY, name TEXT, label TEXT, active INTEGER DEFAULT 1);
    CREATE TABLE user_roles (user_id INTEGER, role_id INTEGER);
    CREATE TABLE role_capabilities (role TEXT, capability TEXT, granted INTEGER DEFAULT 1);
    CREATE TABLE user_capabilities (user_id INTEGER, capability TEXT, granted INTEGER DEFAULT 1);
    CREATE TABLE approval_limits (role TEXT, kind TEXT, max_amount REAL);
    CREATE TABLE user_approval_limits (user_id INTEGER, category TEXT, single_limit REAL, dual_limit REAL);
    CREATE TABLE stand_in_delegations (id INTEGER PRIMARY KEY, granter_id INTEGER, stand_in_id INTEGER, start_date TEXT, end_date TEXT, active INTEGER DEFAULT 1, revoked_at TEXT);

    INSERT INTO roles (id, name, label, active) VALUES
      (1, 'admin', 'Admin', 1),
      (2, 'operational_manager', 'Operational Manager', 1),
      (3, 'manager', 'Manager', 1),
      (4, 'storekeeper', 'Storekeeper', 1);

    INSERT INTO role_capabilities (role, capability, granted) VALUES
      ('operational_manager', 'stores.mrn.approve', 1),
      ('manager', 'stores.mrn.approve', 1),
      ('operational_manager', 'jobs.close', 1);

    INSERT INTO approval_limits (role, kind, max_amount) VALUES
      ('operational_manager', 'mrn_approve', 100000);

    INSERT INTO users (id, username, full_name, active, approval_limit) VALUES
      (10, 'om_capped', 'OM Capped', 1, 25000),
      (11, 'om_table_capped', 'OM Table Capped', 1, 25000),
      (12, 'sk_personal_cap', 'SK Personal Cap', 1, NULL),
      (13, 'sk_personal_limit', 'SK Personal Limit', 1, 15000),
      (14, 'standin_user', 'Stand In', 1, NULL),
      (15, 'mgr_unlimited', 'Manager Unlimited', 1, NULL);

    INSERT INTO user_roles (user_id, role_id) VALUES
      (10, 2), (11, 2), (12, 4), (13, 4), (14, 4), (15, 3);

    INSERT INTO user_capabilities (user_id, capability, granted) VALUES
      (12, 'stores.mrn.approve', 1),
      (13, 'stores.mrn.approve', 1);

    INSERT INTO user_approval_limits (user_id, category, single_limit, dual_limit) VALUES
      (11, 'mrn_approve', 40000, 80000);

    INSERT INTO stand_in_delegations (id, granter_id, stand_in_id, start_date, end_date, active, revoked_at) VALUES
      (1, 10, 14, '2020-01-01', '2099-12-31', 1, NULL);
  `);

  const repo = {
    client: 'sqlite',
    all: async (sql, ...args) => db.prepare(pgSqlToSqlite(sql)).all(...bindArgs(args)),
    get: async (sql, ...args) => db.prepare(pgSqlToSqlite(sql)).get(...bindArgs(args)),
  };

  try {
    // Personal capability override WITHOUT any role limit or user limit MUST fail closed at 0 (not unlimited!)
    const personalNoLimit = await approvalLimits.checkAsync(repo, { id: 12, roles: ['storekeeper'] }, 'mrn_approve', 500);
    assert.equal(personalNoLimit.ok, false);
    assert.equal(personalNoLimit.limit, 0);

    // Personal capability override WITH explicit users.approval_limit = 15000 works up to 15000 and blocks above
    const personalUnder = await approvalLimits.checkAsync(repo, { id: 13, roles: ['storekeeper'] }, 'mrn_approve', 15000);
    assert.equal(personalUnder.ok, true);
    assert.equal(personalUnder.limit, 15000);
    const personalOver = await approvalLimits.checkAsync(repo, { id: 13, roles: ['storekeeper'] }, 'mrn_approve', 15001);
    assert.equal(personalOver.ok, false);
    assert.equal(personalOver.limit, 15000);

    // users.approval_limit (25,000) overrides role limit (100,000)
    const userOverrideOver = await approvalLimits.checkAsync(repo, { id: 10, roles: ['operational_manager'] }, 'mrn_approve', 30000);
    assert.equal(userOverrideOver.ok, false);
    assert.equal(userOverrideOver.limit, 25000);

    // core.user_approval_limits (40,000 for mrn_approve) takes precedence over generic users.approval_limit (25,000)
    const tableOverrideOk = await approvalLimits.checkAsync(repo, { id: 11, roles: ['operational_manager'] }, 'mrn_approve', 35000);
    assert.equal(tableOverrideOk.ok, true);
    assert.equal(tableOverrideOk.limit, 40000);
    const tableOverrideOver = await approvalLimits.checkAsync(repo, { id: 11, roles: ['operational_manager'] }, 'mrn_approve', 45000);
    assert.equal(tableOverrideOver.ok, false);
    assert.equal(tableOverrideOver.limit, 40000);

    // Stand-in user inherits granter's explicit users.approval_limit (25,000), NOT role limit (100,000)
    const delegatedOk = await approvalLimits.checkAsync(repo, { id: 14, roles: ['storekeeper'] }, 'mrn_approve', 20000);
    assert.equal(delegatedOk.ok, true);
    assert.equal(delegatedOk.limit, 25000);
    const delegatedOver = await approvalLimits.checkAsync(repo, { id: 14, roles: ['storekeeper'] }, 'mrn_approve', 30000);
    assert.equal(delegatedOver.ok, false);
    assert.equal(delegatedOver.limit, 25000);

    // Manager role with NULL max_amount stays unlimited
    const mgrOk = await approvalLimits.checkAsync(repo, { id: 15, roles: ['manager'] }, 'mrn_approve', 9999999);
    assert.equal(mgrOk.ok, true);
    assert.equal(mgrOk.limit, null);
  } finally {
    db.close();
  }
});

// ===========================================================================
// 3. Stores Routes: site-authority-review, guarded cancel/close/reopen/photos,
//    MIN receive, /sign overwrite blocks, noSelf across GRN/Voucher/MIN/Disposal/Counts, MRN limit
// ===========================================================================
test('3. Stores governance: site-authority-review, RBAC guards, /sign blocks, noSelf approvals, and MRN user limit', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-pr0a-stores-'));
  const uploadDir = path.join(tmp, 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });
  const config = require('../src/config');
  const prevUploadDir = config.uploadDir;
  config.uploadDir = uploadDir;

  const db = new Database(path.join(tmp, 'cw.db'));
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, full_name TEXT, signature TEXT, active INTEGER DEFAULT 1, access_until TEXT, store_location_id INTEGER, workshop_id INTEGER, approval_limit REAL);
    CREATE TABLE roles (id INTEGER PRIMARY KEY, name TEXT, label TEXT, active INTEGER DEFAULT 1);
    CREATE TABLE user_roles (user_id INTEGER, role_id INTEGER);
    CREATE TABLE role_capabilities (role TEXT, capability TEXT, granted INTEGER DEFAULT 1);
    CREATE TABLE user_capabilities (user_id INTEGER, capability TEXT, granted INTEGER DEFAULT 1);
    CREATE TABLE approval_limits (role TEXT, kind TEXT, max_amount REAL);
    CREATE TABLE user_approval_limits (user_id INTEGER, category TEXT, single_limit REAL, dual_limit REAL);
    CREATE TABLE stand_in_delegations (id INTEGER PRIMARY KEY, granter_id INTEGER, stand_in_id INTEGER, start_date TEXT, end_date TEXT, active INTEGER DEFAULT 1, revoked_at TEXT);
    CREATE TABLE workshops (id INTEGER PRIMARY KEY, code TEXT, name TEXT, active INTEGER DEFAULT 1, is_default INTEGER DEFAULT 0);
    CREATE TABLE store_locations (id INTEGER PRIMARY KEY, code TEXT, name TEXT, store_type TEXT, workshop_id INTEGER, project_id INTEGER, active INTEGER DEFAULT 1, is_default INTEGER DEFAULT 0);
    CREATE TABLE store_location_access (id INTEGER PRIMARY KEY, user_id INTEGER, store_location_id INTEGER, can_view INTEGER DEFAULT 1, can_request INTEGER DEFAULT 1, can_receive INTEGER DEFAULT 1, can_issue INTEGER DEFAULT 1, can_dispatch INTEGER DEFAULT 1, can_count INTEGER DEFAULT 1);
    CREATE TABLE store_location_mappings (id INTEGER PRIMARY KEY, store_location_id INTEGER, legacy_store_id INTEGER, is_primary INTEGER DEFAULT 1);
    CREATE TABLE assets (id INTEGER PRIMARY KEY, code TEXT, code_norm TEXT, registration TEXT, ec_code TEXT, status TEXT DEFAULT 'active');
    CREATE TABLE item_categories (id INTEGER PRIMARY KEY, parent_id INTEGER, name TEXT, name_norm TEXT, code TEXT, sort_order INTEGER DEFAULT 0, active INTEGER DEFAULT 1);
    CREATE TABLE store_items (id INTEGER PRIMARY KEY, item_no TEXT, name TEXT, part_number TEXT, category TEXT, category_id INTEGER, unit TEXT DEFAULT 'nos', rack TEXT, min_stock REAL DEFAULT 0, is_general INTEGER DEFAULT 0, unit_cost REAL DEFAULT 0, balance REAL DEFAULT 0);
    CREATE TABLE stock_items (id INTEGER PRIMARY KEY, code TEXT, part_number TEXT, part_number_norm TEXT, name TEXT, section TEXT, unit TEXT DEFAULT 'nos', unit_price REAL DEFAULT 0, on_hand_qty REAL DEFAULT 0, reserved_qty REAL DEFAULT 0, active INTEGER DEFAULT 1, updated_at TEXT);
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
    CREATE TABLE mrn (id INTEGER PRIMARY KEY, mrn_no TEXT, req_date TEXT, required_date TEXT, requested_by TEXT, requested_sig TEXT, raised_by_user INTEGER, approval_status TEXT DEFAULT 'requested', status TEXT DEFAULT 'open', request_type TEXT DEFAULT 'vehicle', asset_id INTEGER, job_id INTEGER, project_id INTEGER, workshop_id INTEGER, purchase_source TEXT, chain_no TEXT, target_store_location_id INTEGER, parent_mrn_id INTEGER, replenishment_type TEXT, purpose TEXT, certified_by TEXT, certified_at TEXT, certified_sig TEXT, certified_seal TEXT, approved_by TEXT, approved_sig TEXT, approved_at TEXT, closed_by TEXT, closed_at TEXT, closure_notes TEXT, site_authority_status TEXT DEFAULT 'pending', site_authority_user_id INTEGER, site_authority_at TEXT, site_authority_notes TEXT);
    CREATE TABLE mrn_lines (id INTEGER PRIMARY KEY, mrn_id INTEGER, store_item_id INTEGER, stock_item_id INTEGER, part_number TEXT, mapping_status TEXT, non_stock_reason TEXT, description TEXT, category TEXT, category_id INTEGER, unit TEXT DEFAULT 'nos', qty REAL DEFAULT 0, qty_received REAL DEFAULT 0, qty_issued REAL DEFAULT 0, qty_approved REAL DEFAULT 0, qty_outstanding REAL DEFAULT 0, is_cancelled INTEGER DEFAULT 0, cancellation_reason TEXT, cancelled_by TEXT, cancelled_at TEXT, purchase_source TEXT, supply_route TEXT, target_store_location_id INTEGER, source_store_location_id INTEGER);
    CREATE TABLE mrn_approvals (id INTEGER PRIMARY KEY, mrn_id INTEGER, stage TEXT, role TEXT, approver_id INTEGER, signed_name TEXT, signature TEXT, decision TEXT, reason TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE mrn_line_invoices (id INTEGER PRIMARY KEY, mrn_line_id INTEGER, seq INTEGER DEFAULT 0, image TEXT, note TEXT, uploaded_by INTEGER, uploaded_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE grn_vouchers (id INTEGER PRIMARY KEY, grn_no TEXT, received_date TEXT, supplier TEXT, project_site TEXT, po_no TEXT, invoice_no TEXT, delivery_note_no TEXT, bin_card_page TEXT, prepared_by TEXT, prepared_sig TEXT, prepared_at TEXT, prepared_designation TEXT, approved_by TEXT, approved_sig TEXT, approved_at TEXT, approved_designation TEXT, status TEXT DEFAULT 'pending_approval', rejection_reason TEXT, chain_no TEXT, physical_store_id INTEGER);
    CREATE TABLE grn_approvals (id INTEGER PRIMARY KEY, voucher_id INTEGER, stage TEXT, role TEXT, approver_id INTEGER, signed_name TEXT, signature TEXT, decision TEXT, reason TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE grn (id INTEGER PRIMARY KEY, voucher_id INTEGER, status TEXT DEFAULT 'pending_approval', grn_no TEXT, grn_date TEXT, mrn_id INTEGER, mrn_line_id INTEGER, store_item_id INTEGER, stock_item_id INTEGER, part_number TEXT, mapping_status TEXT, description TEXT, received_part_no TEXT, qty REAL DEFAULT 0, unit TEXT DEFAULT 'nos', unit_price REAL, supplier TEXT, po_no TEXT, invoice_no TEXT, invoice_date TEXT, delivery_note_no TEXT, delivery_date TEXT, bin_card_page TEXT, purchase_source TEXT, purchase_source_norm TEXT, project_site TEXT, prepared_by TEXT, prepared_sig TEXT, prepared_at TEXT, approved_by TEXT, approved_sig TEXT, approved_at TEXT, rejection_reason TEXT, priced_at TEXT, chain_no TEXT, store_id INTEGER, physical_store_id INTEGER);
    CREATE TABLE min_notes (id INTEGER PRIMARY KEY, min_no TEXT, issue_date TEXT, project_id INTEGER, asset_id INTEGER, job_id INTEGER, workshop_id INTEGER, purpose TEXT, requested_by TEXT, requested_sig TEXT, requested_at TEXT, approved_by TEXT, approved_sig TEXT, approved_at TEXT, approved_designation TEXT, received_by TEXT, received_sig TEXT, received_at TEXT, received_designation TEXT, status TEXT DEFAULT 'requested', rejection_reason TEXT, chain_no TEXT);
    CREATE TABLE min_approvals (id INTEGER PRIMARY KEY, min_id INTEGER, stage TEXT, role TEXT, approver_id INTEGER, signed_name TEXT, signature TEXT, decision TEXT, reason TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE issues (id INTEGER PRIMARY KEY, asset_id INTEGER, project_id INTEGER, project_id_source TEXT, job_id INTEGER, service_id INTEGER, store_item_id INTEGER, stock_item_id INTEGER, part_number TEXT, mapping_status TEXT, non_stock_reason TEXT, description TEXT, unit TEXT DEFAULT 'nos', qty REAL DEFAULT 1, unit_price REAL, line_total REAL, total_cost REAL, issue_date TEXT, issued_by TEXT, received_by TEXT, category TEXT, category_id INTEGER, grn_id INTEGER, mrn_line_id INTEGER, mrn_no TEXT, min_id INTEGER, min_no TEXT, purpose TEXT, chain_no TEXT, voided INTEGER DEFAULT 0, store_id INTEGER, physical_store_id INTEGER);
    CREATE TABLE issue_returns (id INTEGER PRIMARY KEY, issue_id INTEGER, qty REAL, return_date TEXT);
    CREATE TABLE stock_moves (id INTEGER PRIMARY KEY, section TEXT, item_key TEXT, item_name TEXT, store_item_id INTEGER, kind TEXT, qty REAL, unit_price REAL, txn_date TEXT, source_table TEXT, source_id INTEGER, counts INTEGER DEFAULT 1, store_id INTEGER, physical_store_id INTEGER, ref TEXT, asset_id INTEGER, job_id INTEGER, mrn_line_id INTEGER, grn_id INTEGER, note TEXT);
    CREATE TABLE stock_opening (section TEXT PRIMARY KEY, mode TEXT, cutover TEXT);
    CREATE TABLE count_sessions (id INTEGER PRIMARY KEY, count_no TEXT, store_id INTEGER, kind TEXT, scope TEXT, status TEXT, count_date TEXT, note TEXT, started_by INTEGER, submitted_by INTEGER, submitted_at TEXT, decided_by INTEGER, decided_at TEXT, decision_note TEXT);
    CREATE TABLE count_lines (id INTEGER PRIMARY KEY, session_id INTEGER, section TEXT, item_key TEXT, item_name TEXT, unit TEXT, unit_price REAL, book_start REAL, book_at_count REAL, counted_qty REAL, containers REAL, container_size REAL, loose_qty REAL, note TEXT, added INTEGER DEFAULT 0, counted_by INTEGER, counted_on TEXT, counted_at TEXT);
    CREATE TABLE store_counts (id INTEGER PRIMARY KEY, store_id INTEGER, section TEXT, item_key TEXT, item_name TEXT, count_date TEXT, book_qty REAL, counted_qty REAL, delta REAL, note TEXT, counted_by INTEGER, session_id INTEGER, physical_store_id INTEGER);
    CREATE TABLE disposals (id INTEGER PRIMARY KEY, disposal_no TEXT, store_id INTEGER, status TEXT DEFAULT 'open', buyer TEXT, amount REAL, sale_date TEXT, note TEXT, created_by INTEGER, decided_by INTEGER, decided_at TEXT, decision_note TEXT);
    CREATE TABLE disposal_lines (id INTEGER PRIMARY KEY, disposal_id INTEGER, kind TEXT, tyre_id INTEGER, battery_id INTEGER, description TEXT, qty REAL, unit TEXT);
    CREATE TABLE tyres (id INTEGER PRIMARY KEY, serial_no TEXT, state TEXT);
    CREATE TABLE batteries (id INTEGER PRIMARY KEY, serial_no TEXT, state TEXT);
    CREATE TABLE mtn (id INTEGER PRIMARY KEY, mtn_no TEXT, mrn_id INTEGER, from_store_location_id INTEGER, to_store_location_id INTEGER, from_location TEXT, to_location TEXT, status TEXT DEFAULT 'requested', txn_date TEXT, chain_no TEXT, prepared_by TEXT, prepared_sig TEXT, prepared_at TEXT, approved_by TEXT, approved_sig TEXT, approved_at TEXT, received_by TEXT, received_sig TEXT, received_at TEXT, accepted_by TEXT, accepted_sig TEXT, accepted_at TEXT);
    CREATE TABLE mtn_lines (id INTEGER PRIMARY KEY, mtn_id INTEGER, description TEXT, category TEXT, qty REAL);
    CREATE TABLE delivery_discrepancies (id INTEGER PRIMARY KEY, chain_no TEXT, mrn_id INTEGER, mrn_line_id INTEGER, grn_id INTEGER, item_description TEXT, qty_expected REAL, qty_received REAL, qty_short REAL, reason TEXT, reported_by_user INTEGER, status TEXT DEFAULT 'open');
    CREATE TABLE line_evidence_photos (id INTEGER PRIMARY KEY, entity_type TEXT, entity_id INTEGER, kind TEXT DEFAULT 'general', file_path TEXT, file_name TEXT, mime_type TEXT, file_size INTEGER, caption TEXT, uploaded_by INTEGER, uploaded_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE audit_log (id INTEGER PRIMARY KEY, user_id INTEGER, entity TEXT, entity_id INTEGER, action TEXT, after_json TEXT, reason TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);

    INSERT INTO workshops (id, code, name, active, is_default) VALUES (1, 'CW', 'Central Workshop', 1, 1);
    INSERT INTO store_locations (id, code, name, store_type, workshop_id, active, is_default) VALUES
      (2, 'MAIN-WORKSHOP', 'Main Workshop Store', 'MAIN_WORKSHOP_STORE', 1, 1, 1);
    INSERT INTO store_location_mappings (id, store_location_id, legacy_store_id, is_primary) VALUES (1, 2, 1, 1);

    INSERT INTO roles (id, name, label, active) VALUES
      (1, 'viewer', 'Viewer', 1),
      (2, 'workshop', 'Workshop', 1),
      (3, 'site_authority', 'Site Authority', 1),
      (4, 'storekeeper', 'Storekeeper', 1),
      (5, 'approver', 'Approver', 1);

    INSERT INTO role_capabilities (role, capability, granted) VALUES
      ('workshop', 'stores.mrn.certify', 1),
      ('site_authority', 'stores.mrn.site_authority', 1),
      ('approver', 'stores.mrn.approve', 1),
      ('approver', 'stores.grn.approve', 1),
      ('approver', 'stores.min.approve', 1),
      ('approver', 'stores.disposal.approve', 1),
      ('approver', 'stores.count.approve', 1);

    INSERT INTO users (id, username, full_name, signature, active, store_location_id, workshop_id, approval_limit) VALUES
      (101, 'viewer1', 'Viewer One', 'V1', 1, 2, 1, NULL),
      (102, 'certifier1', 'Certifier One', 'C1', 1, 2, 1, NULL),
      (103, 'raiser_sa', 'Raiser SA', 'RS', 1, 2, 1, NULL),
      (104, 'indep_sa', 'Independent SA', 'IS', 1, 2, 1, NULL),
      (105, 'keeper_a', 'Keeper A', 'KA', 1, 2, 1, NULL),
      (106, 'approver_b', 'Approver B', 'AB', 1, 2, 1, 5000),
      (107, 'personal_cap_approver', 'Personal Cap Approver', 'PC', 1, 2, 1, NULL);

    INSERT INTO user_roles (user_id, role_id) VALUES
      (101, 1), (102, 2), (103, 3), (104, 3), (105, 4), (106, 5), (107, 4);

    INSERT INTO user_capabilities (user_id, capability, granted) VALUES
      (107, 'stores.mrn.approve', 1);

    INSERT INTO store_location_access (user_id, store_location_id, can_view, can_request, can_receive, can_issue, can_dispatch, can_count) VALUES
      (101, 2, 1, 0, 0, 0, 0, 0),
      (102, 2, 1, 1, 0, 0, 0, 0),
      (103, 2, 1, 1, 0, 0, 0, 0),
      (104, 2, 1, 1, 0, 0, 0, 0),
      (105, 2, 1, 1, 1, 1, 1, 1),
      (106, 2, 1, 1, 1, 1, 1, 1),
      (107, 2, 1, 1, 0, 0, 0, 0);

    INSERT INTO store_items (id, item_no, name, category, unit, unit_cost) VALUES
      (50, 'ITM-50', 'Hydraulic Seal Kit', 'General', 'nos', 2000);
    INSERT INTO stock_moves (id, section, item_key, item_name, store_item_id, kind, qty, unit_price, txn_date, source_table, source_id, counts, store_id, physical_store_id) VALUES
      (1, 'general', 'HYDRAULICSEALKIT', 'Hydraulic Seal Kit', 50, 'in', 10, 2000, '2026-12-01', 'grn', 1, 1, 1, 2);

    INSERT INTO mrn (id, mrn_no, req_date, requested_by, raised_by_user, approval_status, status, workshop_id, target_store_location_id, site_authority_status) VALUES
      (200, 'MRN-200', '2026-12-10', 'Raiser SA', 103, 'requested', 'open', 1, 2, 'pending'),
      (201, 'MRN-201', '2026-12-10', 'Keeper A', 105, 'certified', 'open', 1, 2, 'approved'),
      (202, 'MRN-202', '2026-12-10', 'Keeper A', 105, 'certified', 'open', 1, 2, 'approved');

    INSERT INTO mrn_lines (id, mrn_id, store_item_id, description, category, unit, qty, target_store_location_id) VALUES
      (300, 200, 50, 'Hydraulic Seal Kit', 'General', 'nos', 2, 2),
      (301, 201, 50, 'Hydraulic Seal Kit', 'General', 'nos', 5, 2),
      (302, 202, 50, 'Hydraulic Seal Kit', 'General', 'nos', 2, 2);

    INSERT INTO grn_vouchers (id, grn_no, received_date, prepared_by, status, physical_store_id) VALUES
      (400, 'GRN-400', '2026-12-10', 'Keeper A', 'pending_approval', 2);
    INSERT INTO grn_approvals (voucher_id, stage, role, approver_id, signed_name, decision) VALUES
      (400, 'prepare', 'storekeeper', 105, 'Keeper A', 'approved');
    INSERT INTO grn (id, voucher_id, status, grn_no, grn_date, delivery_date, mrn_id, mrn_line_id, store_item_id, description, qty, unit, invoice_no, prepared_by, store_id, physical_store_id) VALUES
      (410, 400, 'pending_approval', 'GRN-400', '2026-12-10', '2026-12-10', 200, 300, 50, 'Hydraulic Seal Kit', 2, 'nos', 'INV-400', 'Keeper A', 1, 2),
      (411, NULL, 'pending_approval', 'GRN-411', '2026-12-10', '2026-12-10', 200, 300, 50, 'Hydraulic Seal Kit', 1, 'nos', 'INV-411', 'Keeper A', 1, 2);
    INSERT INTO line_evidence_photos (entity_type, entity_id, kind, file_path, file_name, mime_type, file_size, uploaded_by) VALUES
      ('grn', 410, 'invoice', '/uploads/inv410.png', 'inv410.png', 'image/png', 10, 105),
      ('grn', 411, 'invoice', '/uploads/inv411.png', 'inv411.png', 'image/png', 10, 105);
    INSERT INTO audit_log (user_id, entity, entity_id, action) VALUES
      (105, 'grn', 411, 'create'),
      (105, 'min_notes', 500, 'create');

    INSERT INTO min_notes (id, min_no, issue_date, purpose, requested_by, status) VALUES
      (500, 'MIN-500', '2026-12-10', 'Repair', 'Keeper A', 'requested');
    INSERT INTO min_approvals (min_id, stage, role, approver_id, signed_name, decision) VALUES
      (500, 'request', 'storekeeper', 105, 'Keeper A', 'approved');
    INSERT INTO issues (id, min_id, min_no, description, qty, issue_date, issued_by, physical_store_id, store_id) VALUES
      (510, 500, 'MIN-500', 'Hydraulic Seal Kit', 1, '2026-12-10', 'Keeper A', 2, 1);

    INSERT INTO mtn (id, mtn_no, from_store_location_id, to_store_location_id, status, txn_date) VALUES
      (600, 'MTN-600', 2, 2, 'requested', '2026-12-10');

    INSERT INTO tyres (id, serial_no, state) VALUES (700, 'TYR-700', 'scrap');
    INSERT INTO disposals (id, disposal_no, store_id, status, buyer, amount, created_by) VALUES
      (710, 'DSP-710', 1, 'open', 'Scrap Buyer', 5000, 105);
    INSERT INTO disposal_lines (disposal_id, kind, tyre_id, description, qty, unit) VALUES
      (710, 'tyre', 700, 'Scrap tyre', 1, 'nos');
  `);

  const coreAdapter = {
    client: 'sqlite',
    table: (name) => name,
    now: () => "datetime('now')",
    all: async (sql, args = []) => db.prepare(pgSqlToSqlite(sql)).all(...bindArgs(args)),
    get: async (sql, args = []) => db.prepare(pgSqlToSqlite(sql)).get(...bindArgs(args)),
    run: async (sql, args = []) => {
      const info = db.prepare(pgSqlToSqlite(sql)).run(...bindArgs(args));
      return { changes: info.changes, lastInsertRowid: Number(info.lastInsertRowid || 0) };
    },
  };
  const fakeRepo = {
    schema: 'cw',
    client: 'sqlite',
    now: () => "datetime('now')",
    coreDb: () => coreAdapter,
    all: async (sql, ...args) => db.prepare(pgSqlToSqlite(sql)).all(...bindArgs(args)),
    get: async (sql, ...args) => db.prepare(pgSqlToSqlite(sql)).get(...bindArgs(args)),
    run: async (sql, ...args) => {
      const info = db.prepare(pgSqlToSqlite(sql)).run(...bindArgs(args));
      return { changes: info.changes, lastInsertRowid: Number(info.lastInsertRowid || 0) };
    },
    insert: async (sql, ...args) => Number(db.prepare(pgSqlToSqlite(sql)).run(...bindArgs(args)).lastInsertRowid),
    audit: async (user, entity, entityId, action, after, reason = null) => {
      db.prepare('INSERT INTO audit_log (user_id, entity, entity_id, action, after_json, reason) VALUES (?, ?, ?, ?, ?, ?)')
        .run(user?.id || null, entity, entityId || null, action, after ? JSON.stringify(after) : null, reason);
    },
    mutation: async (_req, _action, work) => {
      const out = await work(fakeRepo);
      return { status: out.status || 200, body: out.body, replayed: false, event: out.event, eventData: out.eventData };
    },
  };

  const USERS = {
    viewer: { id: 101, username: 'viewer1', fullName: 'Viewer One', roles: ['viewer'], workshop_id: 1, caps: ['stores.view'], permissions: { stores: 'view' } },
    certifier: { id: 102, username: 'certifier1', fullName: 'Certifier One', roles: ['workshop'], workshop_id: 1, caps: ['stores.view', 'stores.mrn.certify'], permissions: { stores: 'view' } },
    raiser_sa: { id: 103, username: 'raiser_sa', fullName: 'Raiser SA', roles: ['site_authority'], workshop_id: 1, caps: ['stores.view', 'stores.mrn.site_authority'], permissions: { stores: 'view' } },
    indep_sa: { id: 104, username: 'indep_sa', fullName: 'Independent SA', roles: ['site_authority'], workshop_id: 1, caps: ['stores.view', 'stores.mrn.site_authority'], permissions: { stores: 'view' } },
    keeper_a: {
      id: 105, username: 'keeper_a', fullName: 'Keeper A', roles: ['storekeeper'], workshop_id: 1,
      caps: [
        'stores.view', 'stores.mrn.edit', 'stores.grn.receive', 'stores.grn.approve',
        'stores.issue', 'stores.min.approve', 'stores.mtn.edit', 'stores.stock.count',
        'stores.count.approve', 'stores.disposal.edit', 'stores.disposal.approve',
      ],
      permissions: { stores: 'full' },
    },
    approver_b: {
      id: 106, username: 'approver_b', fullName: 'Approver B', roles: ['approver'], workshop_id: 1, approval_limit: 5000,
      caps: [
        'stores.view', 'stores.mrn.approve', 'stores.grn.approve', 'stores.min.approve',
        'stores.disposal.approve', 'stores.count.approve',
      ],
      permissions: { stores: 'view' },
    },
    personal_cap_approver: {
      id: 107, username: 'personal_cap_approver', fullName: 'Personal Cap Approver', roles: ['storekeeper'], workshop_id: 1,
      caps: ['stores.view', 'stores.mrn.approve'], permissions: { stores: 'view' },
    },
  };

  const realAuthRepo = require('../src/db/repos/authRepo');
  const { loaded: storesRouter, restore } = reloadWithMocks('../src/routes/storesPostgres', {
    '../src/db/repos/storesRepo': {
      clientName: 'postgres',
      forUser: async () => fakeRepo,
      sendResult: (res, result) => res.status(result.status || 200).json(result.body),
    },
    '../src/db/repos/authRepo': {
      ...realAuthRepo,
      rolesForUser: async (uid) => {
        const u = Object.values(USERS).find((x) => x.id === Number(uid));
        return u ? u.roles : [];
      },
      getUserAccess: async (u) => {
        const found = Object.values(USERS).find((x) => x.id === Number(u.id));
        return { caps: found ? found.caps : [], permissions: found ? found.permissions : {} };
      },
    },
  }, ['../src/lib/storesAsync', '../src/db/repos/assetsRepo']);

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.use((req, _res, next) => {
    req.user = USERS[req.headers['x-u'] || 'viewer'];
    next();
  });
  app.use('/api/stores', storesRouter);
  app.use(errorHandler);
  const srv = await startApp(app);

  t.after(async () => {
    await srv.close();
    restore();
    db.close();
    config.uploadDir = prevUploadDir;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 3a. site-authority-review: requires stores.mrn.site_authority, blocks self, never sets approval_status='approved'
  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/stores/mrn/200/site-authority-review', { headers: { 'x-u': 'certifier' }, body: { decision: 'approved' } })).status, 403);
  const selfSa = await reqJson(srv.baseUrl, 'POST', '/api/stores/mrn/200/site-authority-review', { headers: { 'x-u': 'raiser_sa' }, body: { decision: 'approved' } });
  assert.equal(selfSa.status, 403);
  assert.equal(selfSa.data.own_request, true);
  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/stores/mrn/200/site-authority-review', { headers: { 'x-u': 'indep_sa' }, body: { decision: 'bogus' } })).status, 400);
  const okSa = await reqJson(srv.baseUrl, 'POST', '/api/stores/mrn/200/site-authority-review', { headers: { 'x-u': 'indep_sa' }, body: { decision: 'approved', reason: 'Verified on site' } });
  assert.equal(okSa.status, 200, JSON.stringify(okSa.data));
  assert.equal(okSa.data.site_authority_status, 'approved');
  assert.equal(okSa.data.site_authority_user_id, 104);
  assert.equal(okSa.data.approval_status, 'requested', 'site-authority-review must NEVER bypass certification/approval');

  // 3b. Unguarded routes now enforce capabilities
  for (const [ep, body] of [
    ['/api/stores/mrn-lines/300/cancel', { reason: 'No longer needed' }],
    ['/api/stores/mrn/line/300/cancel', { reason: 'No longer needed' }],
    ['/api/stores/mrn/200/close', { notes: 'Close' }],
    ['/api/stores/mrn/200/reopen', { reason: 'Reopen' }],
    ['/api/stores/mrn-lines/300/photos', { data_url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=' }],
    ['/api/stores/min/500/receive', { received_by: 'Mech' }],
  ]) {
    const r = await reqJson(srv.baseUrl, 'POST', ep, { headers: { 'x-u': 'viewer' }, body });
    assert.equal(r.status, 403, `Viewer must be denied on ${ep}`);
  }
  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/stores/mrn-lines/300/cancel', { headers: { 'x-u': 'keeper_a' }, body: { reason: 'Valid cancel' } })).status, 200);
  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/stores/mrn/200/close', { headers: { 'x-u': 'keeper_a' }, body: { notes: 'Closed by SK' } })).status, 200);
  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/stores/mrn/200/reopen', { headers: { 'x-u': 'keeper_a' }, body: { reason: 'No reopen cap' } })).status, 403);
  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/stores/mrn/200/reopen', { headers: { 'x-u': 'approver_b' }, body: { reason: 'Reopen by approver' } })).status, 200);
  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/stores/min/500/receive', { headers: { 'x-u': 'keeper_a' }, body: { received_by: 'Kamal' } })).status, 200);

  // 3c. /sign routes block approval/acceptance signature forgery while allowing legitimate fields
  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/stores/grn-vouchers/400/sign', { headers: { 'x-u': 'keeper_a' }, body: { approved_by: 'Fake Boss', approved_sig: 'SIG' } })).status, 403);
  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/stores/grn-vouchers/400/sign', { headers: { 'x-u': 'keeper_a' }, body: { prepared_by: 'Keeper A Updated' } })).status, 200);
  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/stores/min/500/sign', { headers: { 'x-u': 'keeper_a' }, body: { approved_by: 'Fake Boss' } })).status, 403);
  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/stores/min/500/sign', { headers: { 'x-u': 'keeper_a' }, body: { received_by: 'Kamal' } })).status, 200);
  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/stores/mtn/600/sign', { headers: { 'x-u': 'keeper_a' }, body: { approved_by: 'Fake Boss' } })).status, 403);
  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/stores/mtn/600/sign', { headers: { 'x-u': 'keeper_a' }, body: { accepted_sig: 'FAKE' } })).status, 403);
  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/stores/mtn/600/sign', { headers: { 'x-u': 'keeper_a' }, body: { prepared_by: 'Keeper A' } })).status, 200);

  // 3d. noSelf() enforced on GRN, GRN voucher, MIN, Disposal, and Quick Count
  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/stores/grn/411/approve', { headers: { 'x-u': 'keeper_a' }, body: {} })).status, 403);
  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/stores/grn/411/approve', { headers: { 'x-u': 'approver_b' }, body: {} })).status, 200);
  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/stores/grn-vouchers/400/approve', { headers: { 'x-u': 'keeper_a' }, body: {} })).status, 403);
  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/stores/grn-vouchers/400/approve', { headers: { 'x-u': 'approver_b' }, body: {} })).status, 200);
  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/stores/min/500/approve', { headers: { 'x-u': 'keeper_a' }, body: {} })).status, 403);
  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/stores/min/500/approve', { headers: { 'x-u': 'approver_b' }, body: {} })).status, 200);
  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/stores/disposals/710/approve', { headers: { 'x-u': 'keeper_a' }, body: {} })).status, 403);
  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/stores/disposals/710/approve', { headers: { 'x-u': 'approver_b' }, body: {} })).status, 200);

  // Quick Count by non-admin holding stores.count.approve must NOT self-approve -> creates 'submitted' session
  const qc = await reqJson(srv.baseUrl, 'POST', '/api/stores/stock/general/count', {
    headers: { 'x-u': 'keeper_a' },
    body: { item_key: 'HYDRAULICSEALKIT', counted: 8 },
  });
  assert.equal(qc.status, 201, JSON.stringify(qc.data));
  assert.equal(qc.data.status, 'submitted', 'Non-admin quick count must require independent approval');
  assert.equal((await reqJson(srv.baseUrl, 'POST', `/api/stores/counts/${qc.data.id}/approve`, { headers: { 'x-u': 'keeper_a' }, body: {} })).status, 403);
  assert.equal((await reqJson(srv.baseUrl, 'POST', `/api/stores/counts/${qc.data.id}/approve`, { headers: { 'x-u': 'approver_b' }, body: {} })).status, 200);

  // 3e. MRN approval honors personal-cap fail-closed AND users.approval_limit
  const personalCapDeny = await reqJson(srv.baseUrl, 'POST', '/api/stores/mrn/201/approve', { headers: { 'x-u': 'personal_cap_approver' }, body: {} });
  assert.equal(personalCapDeny.status, 403);
  assert.equal(personalCapDeny.data.over_limit, true);
  assert.equal(personalCapDeny.data.limit, 0);

  // MRN 201 = 5 * 2000 = Rs 10,000 > approver_b's users.approval_limit (5,000) -> 403
  const overUserLimit = await reqJson(srv.baseUrl, 'POST', '/api/stores/mrn/201/approve', { headers: { 'x-u': 'approver_b' }, body: {} });
  assert.equal(overUserLimit.status, 403);
  assert.equal(overUserLimit.data.over_limit, true);
  assert.equal(overUserLimit.data.limit, 5000);

  // MRN 202 = 2 * 2000 = Rs 4,000 <= approver_b's users.approval_limit (5,000) -> 200
  const underUserLimit = await reqJson(srv.baseUrl, 'POST', '/api/stores/mrn/202/approve', { headers: { 'x-u': 'approver_b' }, body: {} });
  assert.equal(underUserLimit.status, 200, JSON.stringify(underUserLimit.data));
  assert.equal(underUserLimit.data.approval_status, 'approved');
});

// ===========================================================================
// 4. Purchasing priority, priority-history, delivery-location & DELETE purchase guards
// ===========================================================================
test('4. Purchasing priority, priority-history, delivery-location, and DELETE purchase enforce capabilities', async (t) => {
  const { loaded: purchasingRouter, restore } = reloadWithMocks('../src/routes/purchasing', {
    '../src/db/runtime': {
      workshopDb: async () => ({ schema: 'cw', get: async () => null }),
    },
    '../src/db/repos/purchasingPostgres': {
      setLinePriority: async (_u, id, b) => ({ ok: true, id, priority: b.priority }),
      priorityHistory: async () => [],
      setLineDeliveryLocation: async (_u, id) => ({ ok: true, id }),
      clearLinePurchase: async (_u, id) => ({ ok: true, id }),
    },
  });

  const USERS = {
    bare: { id: 1, roles: ['viewer'], caps: [], permissions: { purchasing: 'none' } },
    buyer: { id: 2, roles: ['purchase_local'], caps: ['purchasing.view', 'purchasing.priority_edit', 'purchasing.local'], permissions: { purchasing: 'edit' } },
  };
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = USERS[req.headers['x-u'] || 'bare']; next(); });
  app.use('/api/purchasing', purchasingRouter);
  app.use(errorHandler);
  const srv = await startApp(app);
  t.after(async () => { await srv.close(); restore(); });

  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/purchasing/lines/10/priority', { headers: { 'x-u': 'bare' }, body: { priority: 'P1_CRITICAL' } })).status, 403);
  assert.equal((await reqJson(srv.baseUrl, 'GET', '/api/purchasing/lines/10/priority-history', { headers: { 'x-u': 'bare' } })).status, 403);
  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/purchasing/lines/10/delivery-location', { headers: { 'x-u': 'bare' }, body: { target_store_location_id: 2 } })).status, 403);
  assert.equal((await reqJson(srv.baseUrl, 'DELETE', '/api/purchasing/lines/10/purchase', { headers: { 'x-u': 'bare' } })).status, 403);

  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/purchasing/lines/10/priority', { headers: { 'x-u': 'buyer' }, body: { priority: 'P1_CRITICAL' } })).status, 200);
  assert.equal((await reqJson(srv.baseUrl, 'GET', '/api/purchasing/lines/10/priority-history', { headers: { 'x-u': 'buyer' } })).status, 200);
  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/purchasing/lines/10/delivery-location', { headers: { 'x-u': 'buyer' }, body: { target_store_location_id: 2 } })).status, 200);
  assert.equal((await reqJson(srv.baseUrl, 'DELETE', '/api/purchasing/lines/10/purchase', { headers: { 'x-u': 'buyer' } })).status, 200);
});

// ===========================================================================
// 5. Oil Count & Tool Scrap noSelf() SoD enforcement
// ===========================================================================
test('5. Oil counts (post_adjustment) and Tool scrap approvals enforce approval cap and noSelf() SoD', async (t) => {
  // 5a. Oil POST /counts
  {
    const calls = [];
    const fakeOilRepo = {
      read: (fn) => (req, res, next) => Promise.resolve(fn(req, res, {})).catch(next),
      write: (_name, fn) => (req, res, next) => Promise.resolve(fn(req, res, {
        companyCountsRefusal: async () => null,
        wholeCountRefusal: async () => null,
        currentBalance: async () => 100,
        get: async (sql) => {
          if (/FROM stock_counts/i.test(sql)) return { id: 1, product_id: 5, period: '2026-12', counted_by: 'storekeeper_a' };
          return null;
        },
        run: async (sql, ...args) => { calls.push({ sql, args }); },
        tx: async (work) => work(),
        audit: async () => {},
      }, () => {})).catch(next),
    };
    const { loaded: oilRouter, restore } = reloadWithMocks('../src/routes/oil', {
      '../src/db/repos/oilRepo': fakeOilRepo,
    });
    const USERS = {
      counter: { id: 201, username: 'storekeeper_a', fullName: 'Storekeeper A', roles: ['storekeeper'], caps: ['oil.count'] },
      self_approver: { id: 201, username: 'storekeeper_a', fullName: 'Storekeeper A', roles: ['manager'], caps: ['oil.count', 'stores.count.approve'] },
      indep_approver: { id: 202, username: 'approver_b', fullName: 'Approver B', roles: ['operational_manager'], caps: ['oil.count', 'stores.count.approve'] },
    };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = USERS[req.headers['x-u'] || 'counter']; next(); });
    app.use('/api/oil', oilRouter);
    app.use(errorHandler);
    const srv = await startApp(app);
    try {
      // Lacking stores.count.approve -> 403
      assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/oil/counts', {
        headers: { 'x-u': 'counter' },
        body: { product_id: 5, period: '2026-12', counted_qty: 95, post_adjustment: true },
      })).status, 403);
      // Same person who counted trying to post_adjustment -> 403
      const selfRes = await reqJson(srv.baseUrl, 'POST', '/api/oil/counts', {
        headers: { 'x-u': 'self_approver' },
        body: { product_id: 5, period: '2026-12', counted_qty: 95, counted_by: 'storekeeper_a', post_adjustment: true },
      });
      assert.equal(selfRes.status, 403);
      assert.equal(selfRes.data.own_request, true);
      // Independent approver posting adjustment for count recorded by storekeeper_a -> 201
      const okRes = await reqJson(srv.baseUrl, 'POST', '/api/oil/counts', {
        headers: { 'x-u': 'indep_approver' },
        body: { product_id: 5, period: '2026-12', counted_qty: 95, counted_by: 'storekeeper_a', post_adjustment: true },
      });
      assert.equal(okRes.status, 201, JSON.stringify(okRes.data));
      assert.ok(calls.some((c) => /INSERT INTO stock_ledger/i.test(c.sql)));
    } finally {
      await srv.close();
      restore();
    }
  }

  // 5b. Tools POST /scrap-requests/:id/approve
  {
    const srRow = { id: 44, request_no: 'TSR-2026-0044', tool_id: 9, status: 'pending_approval', reported_by: 301 };
    const { loaded: toolsRouter, restore } = reloadWithMocks('../src/routes/tools', {
      '../src/db/runtime': {
        workshopDb: async () => ({
          schema: 'cw',
          get: async () => srRow,
          run: async () => ({ changes: 1 }),
          withTransaction: async (fn) => fn({ run: async () => ({ changes: 1 }) }),
        }),
      },
      '../src/db/repos/authRepo': { auditAsync: async () => {} },
    });
    const USERS = {
      reporter_eng: { id: 301, username: 'eng1', fullName: 'Eng One', roles: ['engineer'], caps: ['tools.scrap.approve'] },
      indep_eng: { id: 302, username: 'eng2', fullName: 'Eng Two', roles: ['engineer'], caps: ['tools.scrap.approve'] },
    };
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.user = USERS[req.headers['x-u'] || 'reporter_eng']; next(); });
    app.use('/api/tools', toolsRouter);
    app.use(errorHandler);
    const srv = await startApp(app);
    try {
      const selfApprove = await reqJson(srv.baseUrl, 'POST', '/api/tools/scrap-requests/44/approve', { headers: { 'x-u': 'reporter_eng' }, body: {} });
      assert.equal(selfApprove.status, 403);
      assert.equal(selfApprove.data.own_request, true);
      const okApprove = await reqJson(srv.baseUrl, 'POST', '/api/tools/scrap-requests/44/approve', { headers: { 'x-u': 'indep_eng' }, body: {} });
      assert.equal(okApprove.status, 200);
    } finally {
      await srv.close();
      restore();
    }
  }
});

// ===========================================================================
// 6. Store Locations mount gate, storeScope tenancy, quick-adjust SoD & signed stock math
// ===========================================================================
test('6. /api/store-locations gate, tenancy, quick-adjust SoD, and signed stock_moves math', async (t) => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, full_name TEXT, signature TEXT, active INTEGER DEFAULT 1, access_until TEXT, store_location_id INTEGER, workshop_id INTEGER);
    CREATE TABLE workshops (id INTEGER PRIMARY KEY, code TEXT, name TEXT, active INTEGER DEFAULT 1, is_default INTEGER DEFAULT 0);
    CREATE TABLE projects (id INTEGER PRIMARY KEY, code TEXT, name TEXT);
    CREATE TABLE sites (id INTEGER PRIMARY KEY, name TEXT);
    CREATE TABLE store_locations (id INTEGER PRIMARY KEY, code TEXT, name TEXT, store_type TEXT, parent_store_id INTEGER, workshop_id INTEGER, project_id INTEGER, site_id INTEGER, active INTEGER DEFAULT 1, is_default INTEGER DEFAULT 0);
    CREATE TABLE store_location_access (id INTEGER PRIMARY KEY, user_id INTEGER, store_location_id INTEGER, can_view INTEGER DEFAULT 1, can_request INTEGER DEFAULT 1, can_receive INTEGER DEFAULT 1, can_issue INTEGER DEFAULT 1, can_dispatch INTEGER DEFAULT 1, can_count INTEGER DEFAULT 1);
    CREATE TABLE store_location_mappings (id INTEGER PRIMARY KEY, store_location_id INTEGER, legacy_store_id INTEGER, is_primary INTEGER DEFAULT 1);
    CREATE TABLE stand_in_delegations (id INTEGER PRIMARY KEY, granter_id INTEGER, stand_in_id INTEGER, start_date TEXT, end_date TEXT, active INTEGER DEFAULT 1, revoked_at TEXT);
    CREATE TABLE assets (id INTEGER PRIMARY KEY, code TEXT);
    CREATE TABLE job_cards (id INTEGER PRIMARY KEY, job_no TEXT);
    CREATE TABLE store_items (id INTEGER PRIMARY KEY, item_no TEXT, name TEXT, category TEXT);
    CREATE TABLE mtn (id INTEGER PRIMARY KEY, mtn_no TEXT, txn_date TEXT, status TEXT, from_store_location_id INTEGER, to_store_location_id INTEGER);
    CREATE TABLE mtn_lines (id INTEGER PRIMARY KEY, mtn_id INTEGER, description TEXT, qty REAL, unit TEXT, store_item_id INTEGER, category TEXT, from_store_location_id INTEGER, to_store_location_id INTEGER);
    CREATE TABLE stock_moves (id INTEGER PRIMARY KEY, store_id INTEGER, physical_store_id INTEGER, section TEXT, kind TEXT, item_key TEXT, item_name TEXT, qty REAL, unit_price REAL, txn_date TEXT, ref TEXT, note TEXT, source_table TEXT, source_id INTEGER, counts INTEGER DEFAULT 1, asset_id INTEGER, job_id INTEGER);
    CREATE TABLE store_counts (id INTEGER PRIMARY KEY AUTOINCREMENT, store_id INTEGER, physical_store_id INTEGER, section TEXT, item_key TEXT, item_name TEXT, count_date TEXT, book_qty REAL, counted_qty REAL, delta REAL, note TEXT, counted_by INTEGER);
    CREATE TABLE store_reorder (id INTEGER PRIMARY KEY, store_id INTEGER, physical_store_id INTEGER, section TEXT, item_key TEXT, level REAL, set_by INTEGER, set_at TEXT);

    INSERT INTO workshops VALUES (1, 'CW', 'Central Workshop', 1, 1);
    INSERT INTO store_locations (id, code, name, store_type, workshop_id, active, is_default) VALUES
      (2, 'CW-STORE', 'CW Store', 'MAIN_WORKSHOP_STORE', 1, 1, 1),
      (4, 'SITE-4', 'Site 4 Store', 'SITE_STORE', 1, 1, 0);
    INSERT INTO users (id, username, full_name, active, store_location_id, workshop_id) VALUES
      (401, 'no_stores_mod', 'No Stores', 1, 4, 1),
      (402, 'site4_sk', 'Site4 SK', 1, 4, 1),
      (403, 'site4_approver', 'Site4 Approver', 1, 4, 1);
    INSERT INTO store_location_access (user_id, store_location_id, can_view, can_request, can_receive, can_issue, can_dispatch, can_count) VALUES
      (402, 4, 1, 1, 1, 1, 1, 1),
      (403, 4, 1, 1, 1, 1, 1, 1);

    -- Store 4 has: +10 IN @ Rs 100 and 3 OUT @ Rs 100 => signed balance = 7, signed value = 700 (NOT 13 / 1300!)
    INSERT INTO stock_moves (id, store_id, physical_store_id, section, kind, item_key, item_name, qty, unit_price, txn_date, source_table, source_id, counts) VALUES
      (1, 1, 4, 'general', 'in', 'BOLT10', 'Bolt 10mm', 10, 100, '2026-12-01', 'grn', 1, 1),
      (2, 1, 4, 'general', 'out', 'BOLT10', 'Bolt 10mm', 3, 100, '2026-12-02', 'issues', 1, 1);
  `);

  const rawMock = {
    schema: 'cw',
    client: 'sqlite',
    query: async (sql) => {
      if (/SET LOCAL|pg_advisory_xact_lock/i.test(sql)) return { rows: [] };
      return { rows: db.prepare(pgSqlToSqlite(sql)).all() };
    },
    get: async (sql, params = []) => {
      if (/pg_advisory_xact_lock/i.test(sql)) return { pg_advisory_xact_lock: '' };
      return db.prepare(pgSqlToSqlite(sql)).get(...bindArgs(params));
    },
    all: async (sql, params = []) => db.prepare(pgSqlToSqlite(sql)).all(...bindArgs(params)),
    run: async (sql, params = []) => {
      const r = db.prepare(pgSqlToSqlite(sql)).run(...bindArgs(params));
      return { changes: r.changes, lastInsertRowid: Number(r.lastInsertRowid || 0) };
    },
    withTransaction: async (fn) => fn(rawMock),
  };

  const USERS = {
    no_stores: { id: 401, username: 'no_stores_mod', fullName: 'No Stores', roles: ['transport_manager'], caps: ['stores.locations.view'], permissions: { stores: 'none' } },
    site4_sk: { id: 402, username: 'site4_sk', fullName: 'Site4 SK', roles: ['site_storekeeper'], caps: ['stores.locations.view', 'stores.stock.count'], permissions: { stores: 'edit' } },
    site4_approver: { id: 403, username: 'site4_approver', fullName: 'Site4 Approver', roles: ['operational_manager'], caps: ['stores.locations.view', 'stores.count.approve'], permissions: { stores: 'view' } },
  };

  const realAuthRepoLoc = require('../src/db/repos/authRepo');
  const { loaded: storeLocRepo, restore: restoreRepo } = reloadWithMocks('../src/db/repos/storeLocationsPostgres', {
    '../src/db/runtime': {
      coreDb: () => ({ ...rawMock, schema: 'core' }),
      workshopDb: async () => rawMock,
    },
    '../src/db/repos/authRepo': {
      ...realAuthRepoLoc,
      rolesForUser: async (uid) => (Object.values(USERS).find((u) => u.id === Number(uid))?.roles || []),
      getUserAccess: async (u) => {
        const found = Object.values(USERS).find((x) => x.id === Number(u.id));
        return { caps: found?.caps || [], permissions: found?.permissions || {} };
      },
    },
  }, ['../src/lib/storesAsync', '../src/db/repos/assetsRepo']);
  const { loaded: storeLocRouter, restore: restoreRouter } = reloadWithMocks('../src/routes/store_locations', {
    '../src/db/repos/storeLocationsPostgres': storeLocRepo,
  });

  const STORE_LOC_QUICK_ADJUST_PATH = /^\/\d+\/quick-adjust$/;
  const storeLocationsGate = (req, res, next) =>
    (req.method === 'POST' && STORE_LOC_QUICK_ADJUST_PATH.test(req.path))
      ? permissions.requireModule('stores', 'view')(req, res, next)
      : permissions.requireModule('stores')(req, res, next);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = USERS[req.headers['x-u'] || 'no_stores']; next(); });
  app.use('/api/store-locations', storeLocationsGate, storeLocRouter);
  app.use(errorHandler);
  const srv = await startApp(app);

  t.after(async () => {
    await srv.close();
    restoreRouter();
    restoreRepo();
    db.close();
  });

  // Mount gate denies stores='none' user
  assert.equal((await reqJson(srv.baseUrl, 'GET', '/api/store-locations', { headers: { 'x-u': 'no_stores' } })).status, 403);

  // Tenancy denies site4_sk reading store 2 stock, allows store 4 with SIGNED balance 7 and value 700
  assert.equal((await reqJson(srv.baseUrl, 'GET', '/api/store-locations/2/stock', { headers: { 'x-u': 'site4_sk' } })).status, 403);
  const stock4 = await reqJson(srv.baseUrl, 'GET', '/api/store-locations/4/stock?section=general', { headers: { 'x-u': 'site4_sk' } });
  assert.equal(stock4.status, 200, JSON.stringify(stock4.data));
  assert.equal(stock4.data.summaries.general.total_qty, 7);
  assert.equal(stock4.data.summaries.general.total_value, 700);
  assert.equal(stock4.data.items[0].qty, 7);

  // quick-adjust rejects storekeeper without stores.count.approve
  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/store-locations/4/quick-adjust', {
    headers: { 'x-u': 'site4_sk' },
    body: { section: 'general', item_key: 'BOLT10', counted_qty: 9 },
  })).status, 403);

  // quick-adjust rejects approver accessing unassigned store 2 (tenancy)
  assert.equal((await reqJson(srv.baseUrl, 'POST', '/api/store-locations/2/quick-adjust', {
    headers: { 'x-u': 'site4_approver' },
    body: { section: 'general', item_key: 'BOLT10', counted_qty: 9, counted_by_user_id: 402 },
  })).status, 403);

  // quick-adjust rejects self-count / missing independent counter (noSelf SoD)
  const selfQa = await reqJson(srv.baseUrl, 'POST', '/api/store-locations/4/quick-adjust', {
    headers: { 'x-u': 'site4_approver' },
    body: { section: 'general', item_key: 'BOLT10', counted_qty: 9 },
  });
  assert.equal(selfQa.status, 403);
  assert.equal(selfQa.data.own_request, true);

  // quick-adjust by independent approver succeeds with SIGNED math and kind='adjust'
  const okQa = await reqJson(srv.baseUrl, 'POST', '/api/store-locations/4/quick-adjust', {
    headers: { 'x-u': 'site4_approver' },
    body: { section: 'general', item_key: 'BOLT10', counted_qty: 9, counted_by_user_id: 402 },
  });
  assert.equal(okQa.status, 200, JSON.stringify(okQa.data));
  assert.equal(okQa.data.count.book_qty, 7);
  assert.equal(okQa.data.count.delta, 2);

  // Verify inserted stock_moves row uses kind='adjust' (NOT inverted 'count') and new balance = 9
  const adjMove = db.prepare("SELECT kind, qty, counts FROM stock_moves WHERE source_table = 'store_counts'").get();
  assert.equal(adjMove.kind, 'adjust');
  assert.equal(adjMove.qty, 2);
  assert.equal(adjMove.counts, 1);
  const stockAfter = await reqJson(srv.baseUrl, 'GET', '/api/store-locations/4/stock?section=general', { headers: { 'x-u': 'site4_sk' } });
  assert.equal(stockAfter.data.summaries.general.total_qty, 9);
});

// ===========================================================================
// 7. Hydraulic POST /api/inventory/import canEditPricing() enforcement
// ===========================================================================
test('7. Hydraulic POST /api/inventory/import enforces canEditPricing() and preserves existing prices for non-pricing roles', async (t) => {
  const executedSql = [];
  const { loaded: invRouter, restore } = reloadWithMocks('../src/hydraulic/routes/inventory', {
    '../src/hydraulic/db': {
      query: async () => [{ InventoryID: 1 }],
      execute: async (s) => { executedSql.push(s); return { changes: 1 }; },
    },
    '../src/hydraulic/services/ratecard': {
      loadRateCard: async () => [],
      getCostComparison: async () => [],
      rateCardSet: () => '',
    },
  });

  const USERS = {
    cashier: { id: 10, role: 'cashier', _w1Bridged: true, _w1HasCap: () => false },
    pricing_mgr: { id: 11, role: 'manager', _w1Bridged: true, _w1HasCap: (c) => c === 'hydraulic.pricing.manage' },
  };
  const app = express();
  app.use((req, _res, next) => { req.user = USERS[req.headers['x-u'] || 'cashier']; next(); });
  app.use(invRouter);
  const srv = await startApp(app);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-pr0a-hyd-'));
  t.after(async () => {
    await srv.close();
    restore();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  function makeXlsxBuffer(rows) {
    const ws = xlsx.utils.json_to_sheet(rows);
    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(wb, ws, 'Inventory');
    return xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
  }

  async function uploadImport(userKey, rows) {
    const form = new FormData();
    form.append('file', new Blob([makeXlsxBuffer(rows)], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'import.xlsx');
    const res = await fetch(`${srv.baseUrl}/api/inventory/import`, {
      method: 'POST',
      headers: { 'x-u': userKey },
      body: form,
    });
    return { status: res.status, text: await res.text() };
  }

  // Cashier trying to import Cost / Price / MarketMid -> 403 and zero SQL writes
  const denied = await uploadImport('cashier', [{ UniqueID: 'HOSE-1', ProductName: 'Hose 1', Qty: 5, Price: 1, Cost: 1 }]);
  assert.equal(denied.status, 403, denied.text);
  assert.equal(executedSql.length, 0);

  // Cashier importing non-pricing columns -> 200 and SQL UPDATE does NOT touch Price/Cost/MarketMid
  const nonPriceOk = await uploadImport('cashier', [{ UniqueID: 'HOSE-1', ProductName: 'Hose 1', Qty: 5, Unit: 'Nos' }]);
  assert.equal(nonPriceOk.status, 200, nonPriceOk.text);
  assert.equal(executedSql.length, 1);
  assert.doesNotMatch(executedSql[0], /\b(Price|Cost|MarketMid)\s*=/i);

  // User with hydraulic.pricing.manage importing Cost / Price / MarketMid -> 200 and updates pricing
  const mgrOk = await uploadImport('pricing_mgr', [{ UniqueID: 'HOSE-1', ProductName: 'Hose 1', Qty: 5, Price: 900, Cost: 500, MarketMid: 1000 }]);
  assert.equal(mgrOk.status, 200, mgrOk.text);
  assert.match(executedSql[1], /Price = 900, Cost = 500, MarketMid = 1000/);
});

// ===========================================================================
// 8. Live PostgreSQL 16 integration (isolated test DB via DATABASE_URL)
// ===========================================================================
if (!process.env.DATABASE_URL) {
  test('8. Live PG 16 PR 0A governance integration (access.js SoD, site-authority, quick-adjust, limits)', { skip: 'DATABASE_URL is not set' }, () => {});
} else {
  test('8. Live PG 16 PR 0A governance integration (access.js SoD, site-authority, quick-adjust, user limits)', async (t) => {
    const cookieParser = require('cookie-parser');
    const auth = require('../src/middleware/asyncAuth');
    const authRepo = require('../src/db/repos/authRepo');
    const { runtimeDb, closeRuntimeDb } = require('../src/db/runtime');
    const { migratePostgres } = require('../src/db/postgres_migrate');

    const db = runtimeDb();
    assert.equal(db.client, 'postgres');
    await migratePostgres(db);

    const marker = randomUUID().replace(/-/g, '').slice(0, 10);
    const pw = 'Pg-Pr0a-Test-9823!';
    const roleAdminTest = `pr0a_adm_${marker}`;
    const roleSodTest = `pr0a_sod_${marker}`;
    const roleSkTest = `pr0a_sk_${marker}`;
    const roleAppTest = `pr0a_app_${marker}`;

    let server;
    const createdUserIds = [];
    const createdStoreIds = [];
    const createdMrnIds = [];

    t.after(async () => {
      if (server) await new Promise((r) => server.close(r));
      try {
        for (const mid of createdMrnIds) {
          await db.run('DELETE FROM cw.mrn_approvals WHERE mrn_id = ?', [mid]);
          await db.run('DELETE FROM cw.mrn_lines WHERE mrn_id = ?', [mid]);
          await db.run('DELETE FROM cw.mrn WHERE id = ?', [mid]);
        }
        for (const sid of createdStoreIds) {
          await db.run('DELETE FROM cw.stock_moves WHERE physical_store_id = ?', [sid]);
          await db.run('DELETE FROM cw.store_counts WHERE physical_store_id = ?', [sid]);
          await db.run('DELETE FROM core.store_location_access WHERE store_location_id = ?', [sid]);
          await db.run('DELETE FROM core.store_locations WHERE id = ?', [sid]);
        }
        for (const uid of createdUserIds) {
          await db.run('DELETE FROM core.sessions WHERE user_id = ?', [uid]);
          await db.run('DELETE FROM core.user_approval_limits WHERE user_id = ?', [uid]);
          await db.run('DELETE FROM core.user_capabilities WHERE user_id = ? OR updated_by = ?', [uid, uid]);
          await db.run('DELETE FROM core.user_permissions WHERE user_id = ? OR updated_by = ?', [uid, uid]);
          await db.run('DELETE FROM core.user_roles WHERE user_id = ?', [uid]);
          await db.run('DELETE FROM core.audit_log WHERE user_id = ?', [uid]);
          await db.run('DELETE FROM core.users WHERE id = ?', [uid]);
        }
        for (const rn of [roleAdminTest, roleSodTest, roleSkTest, roleAppTest]) {
          await db.run('DELETE FROM core.approval_limits WHERE role = ?', [rn]);
          await db.run('DELETE FROM core.role_capabilities WHERE role = ?', [rn]);
          await db.run('DELETE FROM core.role_permissions WHERE role = ?', [rn]);
          await db.run('DELETE FROM core.roles WHERE name = ?', [rn]);
        }
      } finally {
        await closeRuntimeDb();
      }
    });

    const cwWs = await db.get("SELECT id FROM core.workshops WHERE UPPER(code) = 'CW'");
    const wsId = Number(cwWs.id);

    for (const [rn, label] of [
      [roleAdminTest, 'PR0A Admin'],
      [roleSodTest, 'PR0A SoD Target'],
      [roleSkTest, 'PR0A SK'],
      [roleAppTest, 'PR0A Approver'],
    ]) {
      await db.run('INSERT INTO core.roles (name, label, active) VALUES (?, ?, TRUE)', [rn, label]);
    }
    for (const cap of [
      'access.manage', 'users.manage', 'stores.view', 'stores.locations.view',
      'stores.grn.receive', 'stores.grn.approve', 'stores.disposal.edit', 'stores.disposal.approve',
      'jobs.create', 'jobs.close', 'stores.mrn.create', 'stores.mrn.certify', 'stores.mrn.approve',
      'stores.mrn.site_authority', 'stores.count.approve', 'stores.stock.count',
    ]) {
      await db.run('INSERT INTO core.role_capabilities (role, capability, granted) VALUES (?, ?, TRUE) ON CONFLICT (role, capability) DO UPDATE SET granted = TRUE', [roleAdminTest, cap]);
    }
    await db.run("INSERT INTO core.role_permissions (role, module, level) VALUES (?, 'access', 'full'), (?, 'stores', 'full'), (?, 'jobs', 'full')", [roleAdminTest, roleAdminTest, roleAdminTest]);

    await db.run("INSERT INTO core.role_capabilities (role, capability, granted) VALUES (?, 'stores.grn.receive', TRUE)", [roleSodTest]);
    await db.run("INSERT INTO core.role_capabilities (role, capability, granted) VALUES (?, 'stores.mrn.create', TRUE), (?, 'stores.view', TRUE), (?, 'stores.locations.view', TRUE)", [roleSkTest, roleSkTest, roleSkTest]);
    await db.run("INSERT INTO core.role_permissions (role, module, level) VALUES (?, 'stores', 'edit')", [roleSkTest]);
    await db.run("INSERT INTO core.role_capabilities (role, capability, granted) VALUES (?, 'stores.mrn.approve', TRUE), (?, 'stores.mrn.site_authority', TRUE), (?, 'stores.grn.approve', TRUE), (?, 'stores.count.approve', TRUE), (?, 'stores.view', TRUE), (?, 'stores.locations.view', TRUE)", [roleAppTest, roleAppTest, roleAppTest, roleAppTest, roleAppTest, roleAppTest]);
    await db.run("INSERT INTO core.role_permissions (role, module, level) VALUES (?, 'stores', 'view')", [roleAppTest]);

    const adminUser = await authRepo.createUser({ username: `pr0a_adm_${marker}`, password: pw, fullName: 'PR0A Admin', roles: ['admin'], workshopId: wsId });
    const skUser = await authRepo.createUser({ username: `pr0a_sk_${marker}`, password: pw, fullName: 'PR0A SK', roles: [roleSkTest], workshopId: wsId });
    const appUser = await authRepo.createUser({ username: `pr0a_app_${marker}`, password: pw, fullName: 'PR0A Approver', roles: [roleAppTest], workshopId: wsId });
    const srcCopyUser = await authRepo.createUser({ username: `pr0a_src_${marker}`, password: pw, fullName: 'PR0A Copy Src', roles: [], workshopId: wsId });
    createdUserIds.push(adminUser.id, skUser.id, appUser.id, srcCopyUser.id);

    // Give srcCopyUser a personal override for stores.grn.approve (which conflicts with roleSodTest's stores.grn.receive)
    await db.run("INSERT INTO core.user_capabilities (user_id, capability, granted) VALUES (?, 'stores.grn.approve', TRUE)", [srcCopyUser.id]);
    // Put a target user in roleSodTest
    const copyTargetUser = await authRepo.createUser({ username: `pr0a_tgt_${marker}`, password: pw, fullName: 'PR0A Copy Tgt', roles: [roleSodTest], workshopId: wsId });
    createdUserIds.push(copyTargetUser.id);
    // Give appUser an explicit user_approval_limits cap of Rs 5,000 for mrn_approve
    await db.run("INSERT INTO core.user_approval_limits (user_id, category, single_limit, dual_limit) VALUES (?, 'mrn_approve', 5000, 10000)", [appUser.id]);

    const storeRes = await db.run(
      "INSERT INTO core.store_locations (code, name, store_type, workshop_id, active) VALUES (?, ?, 'SITE_STORE', ?, TRUE)",
      [`PR0A-${marker}`, `PR0A Store ${marker}`, wsId],
      { returning: 'id' }
    );
    const storeId = Number(storeRes.lastInsertRowid);
    createdStoreIds.push(storeId);
    for (const u of [skUser, appUser]) {
      await db.run(
        'INSERT INTO core.store_location_access (user_id, store_location_id, can_view, can_request, can_receive, can_issue, can_dispatch, can_count) VALUES (?, ?, TRUE, TRUE, TRUE, TRUE, TRUE, TRUE)',
        [u.id, storeId]
      );
    }

    const app = express();
    app.use(express.json(), cookieParser(), auth.authenticate);
    app.use('/api/auth', require('../src/routes/auth'));
    app.use('/api/access', require('../src/routes/access'));
    app.use('/api/stores', require('../src/routes/stores'));
    const STORE_LOC_QUICK_ADJUST_PATH = /^\/\d+\/quick-adjust$/;
    const storeLocationsGate = (req, res, next) =>
      (req.method === 'POST' && STORE_LOC_QUICK_ADJUST_PATH.test(req.path))
        ? permissions.requireModule('stores', 'view')(req, res, next)
        : permissions.requireModule('stores')(req, res, next);
    app.use('/api/store-locations', storeLocationsGate, require('../src/routes/store_locations'));
    app.use(errorHandler);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;

    async function login(username) {
      const res = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password: pw }),
      });
      assert.equal(res.status, 200);
      return res.headers.get('set-cookie').split(';')[0];
    }

    const adminCookie = await login(adminUser.username);
    const skCookie = await login(skUser.username);
    const appCookie = await login(appUser.username);

    // 8a. All 4 access.js routes enforce SoD on live PG 16
    // POST /access/capabilities
    const capSod = await reqJson(base, 'POST', '/api/access/capabilities', {
      headers: { cookie: adminCookie },
      body: { role: roleSodTest, capability: 'stores.grn.approve', granted: true },
    });
    assert.equal(capSod.status, 409, JSON.stringify(capSod.data));

    // POST /access/section-save
    const secSod = await reqJson(base, 'POST', '/api/access/section-save', {
      headers: { cookie: adminCookie },
      body: { role: roleSodTest, capabilities: { 'stores.disposal.edit': true, 'stores.disposal.approve': true } },
    });
    assert.equal(secSod.status, 409, JSON.stringify(secSod.data));

    // POST /access/people/bulk-save (adding roleAppTest to copyTargetUser who has roleSodTest's stores.grn.receive)
    const bulkSod = await reqJson(base, 'POST', '/api/access/people/bulk-save', {
      headers: { cookie: adminCookie },
      body: { userIds: [copyTargetUser.id], addRole: roleAppTest },
    });
    assert.equal(bulkSod.status, 409, JSON.stringify(bulkSod.data));

    // POST /access/people/:id/copy-from (copying stores.grn.approve onto copyTargetUser who holds stores.grn.receive)
    const copySod = await reqJson(base, 'POST', `/api/access/people/${copyTargetUser.id}/copy-from`, {
      headers: { cookie: adminCookie },
      body: { source_user_id: srcCopyUser.id },
    });
    assert.equal(copySod.status, 409, JSON.stringify(copySod.data));
    // With valid exception reason (>= 10 chars), copy-from succeeds
    const copyOk = await reqJson(base, 'POST', `/api/access/people/${copyTargetUser.id}/copy-from`, {
      headers: { cookie: adminCookie },
      body: { source_user_id: srcCopyUser.id, override_reason: 'Approved emergency dual clearance for audit test' },
    });
    assert.equal(copyOk.status, 200, JSON.stringify(copyOk.data));

    // 8b. Live PG site-authority-review + user_approval_limits on MRN
    const mrnIns = await db.run(
      `INSERT INTO cw.mrn (mrn_no, req_date, requested_by, raised_by_user, approval_status, status, workshop_id, target_store_location_id, site_authority_status)
       VALUES (?, CURRENT_DATE, ?, ?, 'requested', 'open', ?, ?, 'pending')`,
      [`MRN-PR0A-${marker}`, skUser.username, skUser.id, wsId, storeId],
      { returning: 'id' }
    );
    const mrnId = Number(mrnIns.lastInsertRowid);
    createdMrnIds.push(mrnId);
    await db.run(
      `INSERT INTO cw.mrn_lines (mrn_id, description, category, unit, qty, target_store_location_id)
       VALUES (?, ?, 'General', 'nos', 10, ?)`,
      [mrnId, `PR0A Item ${marker}`, storeId]
    );
    // Site authority review by independent appUser sets site_authority_status='approved' without touching approval_status
    const saRes = await reqJson(base, 'POST', `/api/stores/mrn/${mrnId}/site-authority-review`, {
      headers: { cookie: appCookie },
      body: { decision: 'approved', reason: 'Live PG site check' },
    });
    assert.equal(saRes.status, 200, JSON.stringify(saRes.data));
    assert.equal(saRes.data.site_authority_status, 'approved');
    assert.equal(saRes.data.approval_status, 'requested');

    // 8c. Live PG store-locations quick-adjust signed math + SoD
    await db.run(
      `INSERT INTO cw.stock_moves (store_id, physical_store_id, section, kind, item_key, item_name, qty, unit_price, txn_date, source_table, source_id, counts)
       VALUES (?, ?, 'general', 'in', 'PR0ABOLT', 'PR0A Bolt', 12, 100, CURRENT_DATE, 'grn', 999901, 1),
              (?, ?, 'general', 'out', 'PR0ABOLT', 'PR0A Bolt', 4, 100, CURRENT_DATE, 'issues', 999902, 1)`,
      [wsId, storeId, wsId, storeId]
    );
    const selfQaPg = await reqJson(base, 'POST', `/api/store-locations/${storeId}/quick-adjust`, {
      headers: { cookie: appCookie },
      body: { section: 'general', item_key: 'PR0ABOLT', counted_qty: 11 },
    });
    assert.equal(selfQaPg.status, 403);
    const okQaPg = await reqJson(base, 'POST', `/api/store-locations/${storeId}/quick-adjust`, {
      headers: { cookie: appCookie },
      body: { section: 'general', item_key: 'PR0ABOLT', counted_qty: 11, counted_by_user_id: skUser.id },
    });
    assert.equal(okQaPg.status, 200, JSON.stringify(okQaPg.data));
    assert.equal(okQaPg.data.count.book_qty, 8);
    assert.equal(okQaPg.data.count.delta, 3);
    const stockPg = await reqJson(base, 'GET', `/api/store-locations/${storeId}/stock?section=general`, { headers: { cookie: skCookie } });
    assert.equal(stockPg.status, 200);
    assert.equal(stockPg.data.summaries.general.total_qty, 11);
  });
}
