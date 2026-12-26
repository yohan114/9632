'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');
const Database = require('better-sqlite3');

const config = require('../src/config');
const secretbox = require('../src/lib/secretbox');
const { previewFuelRepricePg, applyFuelRepricePg } = require('../src/lib/fuel/async_reprice');
const { previewMergeAsync, executeMergeAsync } = require('../src/lib/asset_merge_pg');
const {
  getSecurityPosturePg,
  setRolesMfaPolicyPg,
  bulkDeactivateUsersPg,
  runVerifiedPgBackup,
} = require('../src/lib/security_audit_pg');

test('1. meters.js and fuel.js reprice routes use async fuelRepo.requireFuelAccess (zero sync fuel/scope)', () => {
  const metersSrc = fs.readFileSync(require.resolve('../src/routes/meters'), 'utf8');
  assert.doesNotMatch(metersSrc, /lib\/fuel\/scope/);
  assert.match(metersSrc, /fuelRepo\.requireFuelAccess/);

  const fuelSrc = fs.readFileSync(require.resolve('../src/routes/fuel'), 'utf8');
  assert.doesNotMatch(fuelSrc, /fuelScope\.requireFuelAccess/);
  assert.match(fuelSrc, /async_reprice/);
});

test('2. secretbox decouples default MFA key path from DB_PATH in PostgreSQL mode and round-trips AES-256-GCM', () => {
  const prevClient = config.dbClient;
  const prevKey = process.env.MFA_SECRET_KEY;
  const prevKeyPath = process.env.MFA_KEY_PATH;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-sb-'));
  try {
    delete process.env.MFA_SECRET_KEY;
    delete process.env.MFA_KEY_PATH;
    config.dbClient = 'postgres';
    assert.equal(secretbox.keyFile(), path.join(config.root, 'data', 'mfa.key'));

    process.env.MFA_KEY_PATH = path.join(tmp, 'custom-mfa.key');
    secretbox._reset();
    const sealed = secretbox.seal('JBSWY3DPEHPK3PXP');
    assert.match(sealed, /^v1:/);
    assert.equal(secretbox.open(sealed), 'JBSWY3DPEHPK3PXP');
    assert.equal(fs.existsSync(process.env.MFA_KEY_PATH), true);
  } finally {
    config.dbClient = prevClient;
    if (prevKey === undefined) delete process.env.MFA_SECRET_KEY; else process.env.MFA_SECRET_KEY = prevKey;
    if (prevKeyPath === undefined) delete process.env.MFA_KEY_PATH; else process.env.MFA_KEY_PATH = prevKeyPath;
    secretbox._reset();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. async_reprice previews and applies fuel tariff repricing, respects period locks, and refreshes DRAFT fleet bills only', async () => {
  const fuelIssues = [
    { id: 'fi-1', asset_id: 10, asset_code: 'EX-01', issue_date: '2026-11-05', fuel_type: 'AUTO_DIESEL', litres: 100, fuel_price_cents: 35000, price_per_litre_cents: 35000, total_cost_cents: 3500000, cost_cents: 3500000, is_voided: false, voided: false, is_manual: false, is_direct_billed: false, project_id: 1 },
    { id: 'fi-2', asset_id: 10, asset_code: 'EX-01', issue_date: '2026-11-06', fuel_type: 'AUTO_DIESEL', litres: 50, fuel_price_cents: 35000, price_per_litre_cents: 35000, total_cost_cents: 1750000, cost_cents: 1750000, is_voided: false, voided: false, is_manual: true, is_direct_billed: false, project_id: 1 },
    { id: 'fi-locked', asset_id: 11, asset_code: 'EX-02', issue_date: '2026-10-10', fuel_type: 'AUTO_DIESEL', litres: 20, fuel_price_cents: 35000, price_per_litre_cents: 35000, total_cost_cents: 700000, cost_cents: 700000, is_voided: false, voided: false, is_manual: false, is_direct_billed: false, project_id: 2 },
  ];
  const fleetBills = [
    { id: 'bill-draft', period_key: '2026-11', asset_id: 10, project_id: 1, status: 'DRAFT', billing_mode: 'WET', rental_amount_cents: 10000000, breakdown_deduct_cents: 0, fuel_litres: 100, fuel_cost_cents: 3500000, sscl_rate: 0.025, vat_rate: 0.18, grand_total_cents: 16328250 },
    { id: 'bill-final', period_key: '2026-11', asset_id: 10, project_id: 99, status: 'FINAL', billing_mode: 'WET', rental_amount_cents: 10000000, breakdown_deduct_cents: 0, fuel_litres: 100, fuel_cost_cents: 3500000, sscl_rate: 0.025, vat_rate: 0.18, grand_total_cents: 16328250 },
  ];
  const lineItems = [];

  const mockDb = {
    client: 'postgres',
    async all(sql, params = []) {
      if (/FROM core\.fuel_tanks/i.test(sql)) return [];
      if (/FROM core\.projects/i.test(sql)) return [{ id: 1, code: 'P1', name: 'Site 1' }];
      if (/FROM core\.fuel_issues/i.test(sql)) return fuelIssues.filter((fi) => !fi.is_voided && (!/is_direct_billed/i.test(sql) || !fi.is_direct_billed));
      if (/FROM core\.fleet_bills/i.test(sql)) {
        if (/status = 'DRAFT'/i.test(sql)) return fleetBills.filter((b) => b.status === 'DRAFT' && b.period_key === params[0]);
        return fleetBills;
      }
      return [];
    },
    async get(sql, params = []) {
      if (/FROM core\.fuel_prices/i.test(sql)) {
        return { price_per_litre_cents: 39000, effective_date: '2026-10-01', source: 'Ceypetco' };
      }
      if (/FROM core\.fleet_billing_period_locks/i.test(sql)) {
        return params[0] === '2026-10' ? { id: 1 } : undefined;
      }
      return undefined;
    },
    async run(sql, params = []) {
      if (/UPDATE core\.fuel_issues/i.test(sql)) {
        const fi = fuelIssues.find((x) => x.id === params[6]);
        if (fi) {
          fi.fuel_price_cents = params[0];
          fi.price_per_litre_cents = params[1];
          fi.total_cost_cents = params[3];
          fi.cost_cents = params[4];
        }
        return { changes: fi ? 1 : 0 };
      }
      if (/UPDATE core\.fleet_bills/i.test(sql)) {
        const b = fleetBills.find((x) => x.id === params[6]);
        if (b) {
          b.fuel_litres = params[0];
          b.fuel_cost_cents = params[1];
          b.subtotal_cents = params[2];
          b.sscl_cents = params[3];
          b.vat_cents = params[4];
          b.grand_total_cents = params[5];
        }
        return { changes: b ? 1 : 0 };
      }
      if (/UPDATE core\.fleet_bill_line_items/i.test(sql)) return { changes: 0 };
      if (/INSERT INTO core\.fleet_bill_line_items/i.test(sql)) { lineItems.push(params); return { changes: 1 }; }
      return { changes: 0 };
    },
    async withTransaction(fn) { return fn(mockDb); },
  };

  const prev = await previewFuelRepricePg({ fromDate: '2026-10-01', toDate: '2026-11-30', includeManual: false, db: mockDb });
  assert.equal(prev.eligibleCount, 1);
  assert.equal(prev.skippedManualCount, 1);
  assert.equal(prev.skippedLockedCount, 1);
  assert.equal(prev.deltaCostCents, 400000);
  assert.equal(prev.impactedDraftBillsCount, 1);
  assert.equal(prev.impactedFinalBillsCount, 1);

  const applied = await applyFuelRepricePg({ fromDate: '2026-10-01', toDate: '2026-11-30', includeManual: false, actorId: 1, db: mockDb });
  assert.equal(applied.repricedCount, 1);
  assert.equal(applied.draftBillsUpdated, 1);
  assert.equal(fuelIssues[0].total_cost_cents, 3900000);
  assert.equal(fuelIssues[1].total_cost_cents, 1750000, 'manual slip must remain untouched');
  assert.equal(fuelIssues[2].total_cost_cents, 700000, 'locked period slip must remain untouched');
  assert.equal(fleetBills[0].fuel_cost_cents, 5650000, 'DRAFT bill fuel cost refreshed');
  assert.equal(fleetBills[1].fuel_cost_cents, 3500000, 'FINAL bill must never be modified');
  assert.equal(lineItems.length, 1);
});

test('4. asset_merge_pg previews cross-schema references, enforces in_register guard, and executes atomic merge', async () => {
  const assets = new Map([
    [10, { id: 10, code: 'EX-01-TYPO', code_norm: 'EX01TYPO', registration: 'WP-1234', ec_code: null, in_register: 1, current_hours: 500, running_hours: 500, running_km: 12000 }],
    [20, { id: 20, code: 'EX-01', code_norm: 'EX01', registration: null, ec_code: 'EC-01', in_register: 1, current_hours: 300, running_hours: 300, running_km: 9000 }],
  ]);
  const updatedTables = [];
  const aliasesSaved = [];
  let deletedId = null;

  const mockDb = {
    client: 'postgres',
    withSchema() { return mockDb; },
    async query(sql, params = []) {
      if (/FROM core\.assets WHERE id =/i.test(sql)) {
        const a = assets.get(Number(params[0]));
        return {
          rows: a ? [a] : [],
          fields: a ? Object.keys(a).map((name) => ({ name, dataTypeID: typeof a[name] === 'number' ? 20 : 25 })) : [],
        };
      }
      return { rows: [], fields: [] };
    },
    async all(sql, params = []) {
      if (/FROM information_schema\.columns/i.test(sql)) {
        return [
          { table_schema: 'core', table_name: 'fuel_issues', column_name: 'asset_id' },
          { table_schema: 'core', table_name: 'fuel_issues', column_name: 'asset_code' },
          { table_schema: 'core', table_name: 'fleet_bills', column_name: 'asset_id' },
          { table_schema: 'core', table_name: 'asset_aliases', column_name: 'raw_norm' },
          { table_schema: 'cw', table_name: 'job_cards', column_name: 'asset_id' },
          { table_schema: 'mtr', table_name: 'job_cards', column_name: 'asset_id' },
          { table_schema: 'hydraulic', table_name: 'Machines', column_name: 'W1AssetID' },
        ];
      }
      if (/FROM pg_constraint/i.test(sql)) {
        return [{ table_schema: 'cw', table_name: 'job_cards', column_name: 'asset_id' }];
      }
      return [];
    },
    async get(sql, params = []) {
      if (/FROM core\.assets WHERE id =/i.test(sql)) return assets.get(Number(params[0]));
      if (/FROM "core"\."fuel_issues"/i.test(sql)) return { c: 3 };
      if (/FROM "cw"\."job_cards"/i.test(sql)) return { c: 2 };
      if (/FROM "mtr"\."job_cards"/i.test(sql)) return { c: 1 };
      if (/FROM "hydraulic"\."Machines"/i.test(sql)) return { c: 1 };
      if (/FROM core\.fleet_bills/i.test(sql)) return { dft: 1, fin: 0 };
      return { c: 0 };
    },
    async run(sql, params = []) {
      if (/^UPDATE "/i.test(sql)) {
        updatedTables.push(sql.match(/^UPDATE ([^\s]+)/)[1]);
        return { changes: 1 };
      }
      if (/UPDATE core\.assets/i.test(sql)) {
        const tgt = assets.get(20);
        tgt.registration = 'WP-1234';
        tgt.current_hours = 500;
        return { changes: 1 };
      }
      if (/INSERT INTO core\.asset_aliases/i.test(sql)) {
        aliasesSaved.push(params[1]);
        return { changes: 1 };
      }
      if (/DELETE FROM core\.assets/i.test(sql)) {
        deletedId = Number(params[0]);
        assets.delete(deletedId);
        return { changes: 1 };
      }
      return { changes: 0 };
    },
    async withTransaction(fn) { return fn(mockDb); },
  };

  const preview = await previewMergeAsync(10, 20, mockDb);
  assert.equal(preview.total_records, 7);
  assert.equal(preview.requires_registered_confirm, true);
  assert.equal(preview.counts_by_table['hydraulic.Machines.W1AssetID'], 1);
  assert.equal(preview.counts_by_table['mtr.job_cards.asset_id'], 1);

  // Guard blocks registered merge without explicit confirm_registered
  await assert.rejects(
    executeMergeAsync({ sourceId: 10, targetId: 20, user: { id: 1 }, reason: 'Duplicate entry', confirmRegistered: false, db: mockDb }),
    (err) => err.status === 409 && err.extra?.requires_registered_confirm === true
  );

  // Confirmed merge executes across all schemas, saves aliases, and removes duplicate
  const merged = await executeMergeAsync({ sourceId: 10, targetId: 20, user: { id: 1 }, reason: 'Confirmed duplicate', confirmRegistered: true, db: mockDb });
  assert.equal(merged.ok, true);
  assert.equal(deletedId, 10);
  assert.ok(updatedTables.includes('"hydraulic"."Machines"'));
  assert.ok(updatedTables.includes('"cw"."job_cards"'));
  assert.ok(updatedTables.includes('"mtr"."job_cards"'));
  assert.ok(aliasesSaved.includes('EX01TYPO'));
});

test('5. security_audit_pg reports honest backup status, enforces MFA self-lockout, revokes sessions, and protects last admin', async () => {
  const tmpBackupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-pg-bk-'));
  try {
    const roles = [
      { id: 1, name: 'admin', label: 'Administrator', is_system: true, active: true, require_mfa: 0 },
      { id: 2, name: 'manager', label: 'Manager', is_system: true, active: true, require_mfa: 0 },
    ];
    const users = [
      { id: 1, username: 'admin1', full_name: 'Admin One', active: true, must_change_password: 0, mfa_enabled: 0, access_until: null, created_at: '2026-01-01' },
      { id: 2, username: 'store', full_name: 'Seed Store', active: true, must_change_password: 0, mfa_enabled: 0, access_until: null, created_at: '2026-01-01' },
    ];
    const userRoles = [
      { user_id: 1, role_name: 'admin', role_label: 'Administrator', role_active: true, require_mfa: 0 },
      { user_id: 2, role_name: 'manager', role_label: 'Manager', role_active: true, require_mfa: 0 },
    ];
    let sessionsRevokedFor = [];

    const mockDb = {
      client: 'postgres',
      async all(sql, params = []) {
        if (/FROM core\.roles ORDER/i.test(sql)) return roles;
        if (/FROM core\.users ORDER/i.test(sql)) return users;
        if (/FROM core\.user_roles ur JOIN core\.roles r ON r\.id = ur\.role_id WHERE ur\.user_id/i.test(sql)) {
          return userRoles.filter((ur) => ur.user_id === Number(params[0])).map((ur) => ({ name: ur.role_name }));
        }
        if (/FROM core\.user_roles/i.test(sql)) return userRoles;
        if (/FROM core\.sessions/i.test(sql)) return [{ user_id: 1, cnt: 1, last_seen: '2026-12-26T00:00:00Z' }];
        if (/FROM core\.audit_log/i.test(sql)) return [{ user_id: 1, cnt: 5, last_at: '2026-12-26T00:00:00Z' }];
        return [];
      },
      async get(sql, params = []) {
        if (/FROM core\.roles WHERE name =/i.test(sql)) return roles.find((r) => r.name === params[0]);
        if (/SELECT COALESCE\(mfa_enabled/i.test(sql)) return users.find((u) => u.id === Number(params[0]));
        if (/FROM core\.users WHERE id =/i.test(sql)) return users.find((u) => u.id === Number(params[0]));
        if (/COUNT\(DISTINCT u\.id\)/i.test(sql)) return { c: 0 };
        if (/users_count/i.test(sql)) return { users_count: 2, tables_count: 478 };
        return undefined;
      },
      async run(sql, params = []) {
        if (/UPDATE core\.roles SET require_mfa/i.test(sql)) {
          const r = roles.find((x) => x.id === Number(params[1]));
          if (r) r.require_mfa = params[0];
          return { changes: 1 };
        }
        if (/UPDATE core\.users SET active = FALSE/i.test(sql)) {
          const u = users.find((x) => x.id === Number(params[0]));
          if (u) u.active = false;
          return { changes: 1 };
        }
        if (/DELETE FROM core\.sessions/i.test(sql)) {
          sessionsRevokedFor.push(Number(params[0]));
          return { changes: 2 };
        }
        return { changes: 1 };
      },
      async withTransaction(fn) { return fn(mockDb); },
    };

    const actor = { id: 1, roles: ['admin'] };
    const posture = await getSecurityPosturePg(actor, mockDb, { backupDir: tmpBackupDir });
    assert.equal(posture.summary.dormant_accounts_count, 1, 'store user with 0 sessions and 0 audits must be flagged dormant');
    assert.equal(posture.summary.default_seed_active_count, 1, 'store username must be flagged as default seed');
    assert.equal(posture.backup.ok, false, 'must NOT fake backup.ok = true when no PG backup exists');
    assert.ok(posture.checks.length >= 5, 'checks array must be populated');

    // Self-lockout MFA guard returns 409 without confirmSelfUnenrolled
    await assert.rejects(
      setRolesMfaPolicyPg(actor, ['admin'], true, { confirmSelfUnenrolled: false }, mockDb),
      (err) => err.status === 409 && err.extra?.requires_self_mfa_confirm === true
    );
    const mfaOk = await setRolesMfaPolicyPg(actor, ['admin'], true, { confirmSelfUnenrolled: true }, mockDb);
    assert.equal(mfaOk.ok, true);
    assert.ok(mfaOk.posture, 'must return updated posture for frontend redraw');

    // Bulk deactivate: rejects self (403), rejects short reason (400), revokes sessions on valid deactivation
    await assert.rejects(bulkDeactivateUsersPg(actor, [1], 'valid reason', mockDb), (err) => err.status === 403);
    await assert.rejects(bulkDeactivateUsersPg(actor, [2], 'no', mockDb), (err) => err.status === 400);
    const deact = await bulkDeactivateUsersPg(actor, [2], 'Deactivate unused seed account', mockDb);
    assert.equal(deact.ok, true);
    assert.equal(deact.deactivated[0].sessions_revoked, 2);
    assert.deepEqual(sessionsRevokedFor, [2]);
    assert.ok(deact.posture, 'must return updated posture for frontend redraw');

    // Backup verify: throws 503 when no dump exists and pg_dump is unavailable (never fakes green)
    await assert.rejects(
      runVerifiedPgBackup(actor, mockDb, { backupDir: tmpBackupDir, databaseUrl: null }),
      (err) => err.status === 503
    );

    // Backup verify succeeds honestly when a valid PGDMP custom-format dump exists
    const fakeDump = path.join(tmpBackupDir, 'workshopone-pg-2026-12-26.dump');
    fs.writeFileSync(fakeDump, Buffer.concat([Buffer.from('PGDMP'), Buffer.alloc(64, 1)]));
    const ver = await runVerifiedPgBackup(actor, mockDb, {
      backupDir: tmpBackupDir,
      databaseUrl: null,
      execFileFn: async () => ({ stdout: '1; 0 0 TABLE DATA core users\n2; 0 0 SCHEMA - core\n' }),
    });
    assert.equal(ver.ok, true);
    assert.equal(ver.verified, true);
    assert.equal(ver.verify.integrity, 'ok');
    assert.equal(ver.snapshot, 'workshopone-pg-2026-12-26.dump');
  } finally {
    fs.rmSync(tmpBackupDir, { recursive: true, force: true });
  }
});

test('6. storesPostgres registers 100% of stores.js routes (zero missing) and executes core PR 3 workflows end-to-end', async (t) => {
  const storesRouter = require('../src/routes/storesPostgres');
  const pgSet = new Set();
  for (const layer of storesRouter.stack) {
    if (!layer.route) continue;
    const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
    for (const p of paths) {
      for (const m of Object.keys(layer.route.methods)) {
        pgSet.add(`${m.toUpperCase()} ${p}`);
      }
    }
  }
  const storesSrc = fs.readFileSync(require.resolve('../src/routes/stores'), 'utf8');
  const missing = [];
  for (const line of storesSrc.split(/\r?\n/)) {
    const m = line.match(/\brouter\.(get|post|put|patch|delete)\s*\(\s*(['"`])([^'"`]+)\2/i);
    if (!m) continue;
    const key = `${m[1].toUpperCase()} ${m[3]}`;
    if (!pgSet.has(key)) missing.push(key);
  }
  assert.deepEqual(missing, [], `Missing Stores PG routes: ${missing.join(', ')}`);

  // End-to-end HTTP verification of newly ported PR 3 Stores endpoints on a PG-dialect SQLite harness
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-pr3-stores-'));
  const db = new Database(path.join(tmp, 'cw.db'));
  db.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT, full_name TEXT, active INTEGER DEFAULT 1, store_location_id INTEGER, workshop_id INTEGER);
    CREATE TABLE roles (id INTEGER PRIMARY KEY, name TEXT, active INTEGER DEFAULT 1);
    CREATE TABLE user_roles (user_id INTEGER, role_id INTEGER);
    CREATE TABLE role_capabilities (role TEXT, capability TEXT, granted INTEGER DEFAULT 1);
    CREATE TABLE approval_limits (role TEXT, kind TEXT, max_amount REAL);
    CREATE TABLE stand_in_delegations (id INTEGER PRIMARY KEY, granter_id INTEGER, stand_in_id INTEGER, start_date TEXT, end_date TEXT, active INTEGER DEFAULT 1, revoked_at TEXT);
    CREATE TABLE workshops (id INTEGER PRIMARY KEY, code TEXT, name TEXT, active INTEGER DEFAULT 1, is_default INTEGER DEFAULT 0);
    CREATE TABLE store_locations (id INTEGER PRIMARY KEY, code TEXT, name TEXT, store_type TEXT, workshop_id INTEGER, project_id INTEGER, active INTEGER DEFAULT 1, is_default INTEGER DEFAULT 0);
    CREATE TABLE store_location_access (id INTEGER PRIMARY KEY, user_id INTEGER, store_location_id INTEGER, can_view INTEGER DEFAULT 1, can_request INTEGER DEFAULT 1, can_receive INTEGER DEFAULT 1, can_issue INTEGER DEFAULT 1, can_dispatch INTEGER DEFAULT 1, can_count INTEGER DEFAULT 1);
    CREATE TABLE store_location_mappings (id INTEGER PRIMARY KEY, store_location_id INTEGER, legacy_store_id INTEGER, is_primary INTEGER DEFAULT 1);
    CREATE TABLE assets (id INTEGER PRIMARY KEY, code TEXT, registration TEXT, ec_code TEXT);
    CREATE TABLE projects (id INTEGER PRIMARY KEY, code TEXT, name TEXT);
    CREATE TABLE job_cards (id INTEGER PRIMARY KEY, job_no TEXT, asset_id INTEGER, project_id INTEGER, workshop_id INTEGER);
    CREATE TABLE item_categories (id INTEGER PRIMARY KEY, parent_id INTEGER, name TEXT, name_norm TEXT, active INTEGER DEFAULT 1, sort_order INTEGER DEFAULT 0);
    CREATE TABLE store_items (id INTEGER PRIMARY KEY, name TEXT, part_number TEXT, category TEXT, category_id INTEGER, unit TEXT DEFAULT 'nos', unit_cost REAL DEFAULT 0, balance REAL DEFAULT 0);
    CREATE TABLE stock_items (id INTEGER PRIMARY KEY, code TEXT, name TEXT, part_number TEXT, section TEXT, item_key TEXT, unit TEXT, unit_price REAL, source_table TEXT, source_id INTEGER, active INTEGER DEFAULT 1);
    CREATE TABLE mrn (id INTEGER PRIMARY KEY, mrn_no TEXT, req_date TEXT, asset_id INTEGER, project_id INTEGER, job_id INTEGER, requested_by TEXT, approval_status TEXT, status TEXT, purchase_source TEXT, chain_no TEXT, target_store_location_id INTEGER);
    CREATE TABLE mrn_lines (id INTEGER PRIMARY KEY, mrn_id INTEGER, description TEXT, category TEXT, category_id INTEGER, unit TEXT, qty REAL, qty_received REAL DEFAULT 0, purchase_source TEXT, is_cancelled INTEGER DEFAULT 0, part_number TEXT, supply_route TEXT);
    CREATE TABLE grn (id INTEGER PRIMARY KEY, grn_no TEXT, grn_date TEXT, delivery_date TEXT, mrn_id INTEGER, mrn_line_id INTEGER, store_item_id INTEGER, voucher_id INTEGER, description TEXT, unit TEXT, qty REAL, unit_price REAL, supplier TEXT, invoice_no TEXT, purchase_source TEXT, purchase_source_norm TEXT, physical_store_id INTEGER, status TEXT, chain_no TEXT);
    CREATE TABLE grn_vouchers (id INTEGER PRIMARY KEY, grn_no TEXT, received_date TEXT, supplier TEXT, invoice_no TEXT, physical_store_id INTEGER, status TEXT, prepared_by TEXT, prepared_sig TEXT, prepared_at TEXT, approved_by TEXT, approved_sig TEXT, approved_at TEXT, chain_no TEXT);
    CREATE TABLE issues (id INTEGER PRIMARY KEY, min_id INTEGER, asset_id INTEGER, job_id INTEGER, grn_id INTEGER, description TEXT, category TEXT, category_id INTEGER, unit TEXT, qty REAL, unit_price REAL, issue_date TEXT, issued_by TEXT, received_by TEXT, physical_store_id INTEGER, voided INTEGER DEFAULT 0);
    CREATE TABLE issue_returns (id INTEGER PRIMARY KEY, issue_id INTEGER, qty REAL);
    CREATE TABLE min_notes (id INTEGER PRIMARY KEY, min_no TEXT, issue_date TEXT, asset_id INTEGER, job_id INTEGER, status TEXT, requested_by TEXT, requested_sig TEXT, requested_at TEXT, approved_by TEXT, approved_sig TEXT, approved_at TEXT, received_by TEXT, received_sig TEXT, received_at TEXT);
    CREATE TABLE mtn (id INTEGER PRIMARY KEY, mtn_no TEXT, txn_date TEXT, description TEXT, category TEXT, qty REAL, from_store_location_id INTEGER, to_store_location_id INTEGER, from_place TEXT, to_place TEXT, status TEXT, mrn_id INTEGER, prepared_by TEXT, prepared_sig TEXT, prepared_at TEXT, approved_by TEXT, approved_sig TEXT, approved_at TEXT, received_by TEXT, received_sig TEXT, received_at TEXT, accepted_by TEXT, accepted_sig TEXT, accepted_at TEXT, chain_no TEXT, reason TEXT);
    CREATE TABLE mtn_lines (id INTEGER PRIMARY KEY, mtn_id INTEGER, description TEXT, category TEXT, category_id INTEGER, unit TEXT, qty REAL, qty_received REAL, remarks TEXT);
    CREATE TABLE stock_moves (id INTEGER PRIMARY KEY, section TEXT, item_key TEXT, item_name TEXT, store_item_id INTEGER, kind TEXT, qty REAL, unit_price REAL, txn_date TEXT, source_table TEXT, source_id INTEGER, counts INTEGER DEFAULT 1, store_id INTEGER, note TEXT);
    CREATE TABLE count_sessions (id INTEGER PRIMARY KEY, count_no TEXT, store_id INTEGER, kind TEXT, scope TEXT, status TEXT, count_date TEXT, note TEXT, started_by INTEGER, submitted_by INTEGER, submitted_at TEXT, decided_by INTEGER, decided_at TEXT, decision_note TEXT);
    CREATE TABLE count_lines (id INTEGER PRIMARY KEY, session_id INTEGER, section TEXT, item_key TEXT, item_name TEXT, unit TEXT, unit_price REAL, book_start REAL, book_at_count REAL, counted_qty REAL, containers REAL, container_size REAL, loose_qty REAL, note TEXT, added INTEGER DEFAULT 0, counted_by INTEGER, counted_on TEXT, counted_at TEXT);
    CREATE TABLE store_counts (id INTEGER PRIMARY KEY, store_id INTEGER, section TEXT, item_key TEXT, item_name TEXT, count_date TEXT, book_qty REAL, counted_qty REAL, delta REAL, note TEXT, counted_by INTEGER, session_id INTEGER);
    CREATE TABLE disposals (id INTEGER PRIMARY KEY, disposal_no TEXT, store_id INTEGER, status TEXT, buyer TEXT, amount REAL, sale_date TEXT, note TEXT, created_by INTEGER, decided_by INTEGER, decided_at TEXT, decision_note TEXT);
    CREATE TABLE disposal_lines (id INTEGER PRIMARY KEY, disposal_id INTEGER, kind TEXT, tyre_id INTEGER, battery_id INTEGER, description TEXT, qty REAL, unit TEXT);
    CREATE TABLE tyres (id INTEGER PRIMARY KEY, serial_no TEXT, state TEXT);
    CREATE TABLE batteries (id INTEGER PRIMARY KEY, serial_no TEXT, state TEXT);
    CREATE TABLE store_reorder (id INTEGER PRIMARY KEY, store_id INTEGER, section TEXT, item_key TEXT, level REAL, set_by INTEGER, set_at TEXT);
    CREATE TABLE delivery_discrepancies (id INTEGER PRIMARY KEY, mrn_id INTEGER, mtn_id INTEGER, item_description TEXT, qty_expected REAL, qty_received REAL, qty_short REAL, reason TEXT, status TEXT, resolution_notes TEXT, resolved_by TEXT, resolved_at TEXT, updated_at TEXT);
    CREATE TABLE vehicle_monthly_costs (id INTEGER PRIMARY KEY, asset_id INTEGER, year INTEGER, month INTEGER, parts_cost REAL, fuel_cost REAL, oil_cost REAL, filter_cost REAL, battery_cost REAL, labour_cost REAL, total_cost REAL);
    CREATE TABLE audit_log (id INTEGER PRIMARY KEY, user_id INTEGER, entity TEXT, entity_id INTEGER, action TEXT, after_json TEXT, reason TEXT);

    INSERT INTO users VALUES (1, 'admin', 'Admin User', 1, 2, 1), (2, 'sk1', 'Store Keeper', 1, 2, 1);
    INSERT INTO workshops VALUES (1, 'CW', 'Central Workshop', 1, 1);
    INSERT INTO store_locations VALUES (2, 'MAIN-WS', 'Main Workshop Store', 'MAIN_WORKSHOP_STORE', 1, NULL, 1, 1);
    INSERT INTO assets VALUES (10, 'EX-10', 'WP-EX-10', 'EC-10');
    INSERT INTO item_categories VALUES (1, NULL, 'Filters', 'filters', 1, 1), (2, NULL, 'Filter Old', 'filter old', 1, 2);
    INSERT INTO store_items VALUES (50, 'Hydraulic Filter', 'FLT-01', 'Filter Old', 2, 'nos', 1500, 10);
    INSERT INTO mrn VALUES (100, 'MRN-0001', '2026-12-01', 10, NULL, NULL, 'sk1', 'approved', 'open', 'local_purchase', 'CHN-2026-00001', 2);
    INSERT INTO mrn_lines VALUES (101, 100, 'Hydraulic Filter', 'Filter Old', 2, 'nos', 5, 2, 'local_purchase', 0, 'FLT-01', 'local_purchase');
    INSERT INTO grn VALUES (200, 'GRN-0001', '2026-12-02', '2026-12-02', 100, 101, 50, NULL, 'Hydraulic Filter', 'nos', 2, NULL, 'Lanka Filters', 'INV-1', 'local_purchase', 'local_purchase', 2, 'approved', 'CHN-2026-00001');
    INSERT INTO issues VALUES (300, NULL, 10, NULL, 200, 'Hydraulic Filter', 'Filter Old', 2, 'nos', 1, 1500, '2026-12-03', 'sk1', 'Mech', 2, 0);
    INSERT INTO mtn VALUES (400, 'MTN-0001', '2026-12-03', 'Hydraulic Filter', 'Filters', 1, 2, 2, 'CW', 'MTR', 'dispatched', 100, 'sk1', NULL, NULL, 'admin', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, 'CHN-2026-00001', 'Transfer');
    INSERT INTO stock_moves VALUES (1, 'filter', 'filter:hydraulic-filter', 'Hydraulic Filter', 50, 'in', 10, 1500, '2026-12-01', 'grn', 200, 1, 1, 'init');
    INSERT INTO tyres VALUES (700, 'TYR-SCRAP-1', 'scrap');
    INSERT INTO delivery_discrepancies VALUES (800, 100, 400, 'Hydraulic Filter', 5, 2, 3, 'Short shipped', 'open', NULL, NULL, NULL, NULL);
    INSERT INTO vehicle_monthly_costs VALUES (900, 10, 2026, 12, 1500, 0, 0, 0, 0, 0, 1500);
  `);

  const pgToSqlite = (sql) => String(sql)
    .replace(/\bcore\./gi, '')
    .replace(/\bILIKE\b/gi, 'LIKE')
    .replace(/::(int|integer|bigint|double precision|numeric|text|boolean)\b/gi, '')
    .replace(/\bNOW\(\)/gi, "datetime('now')")
    .replace(/\bIS NOT TRUE\b/gi, '= 0')
    .replace(/\bIS TRUE\b/gi, '= 1')
    .replace(/\bGREATEST\s*\(/gi, 'MAX(')
    .replace(/\bTRUE\b/g, '1')
    .replace(/\bFALSE\b/g, '0')
    .replace(/\bNULLS LAST\b/gi, '')
    .replace(/LEFT\(([^,]+),\s*(\d+)\)/gi, 'SUBSTR($1, 1, $2)')
    .replace(/(\w+)\s*~\s*\?/g, "$1 GLOB '*' AND ? IS NOT NULL");

  const bind = (args) => args.map((v) => (v === undefined ? null : (typeof v === 'boolean' ? (v ? 1 : 0) : v)));
  const makeRepo = () => {
    const repo = {
      schema: 'cw',
      client: 'sqlite',
      now: () => "datetime('now')",
      coreDb: () => ({
        get: async (s, p = []) => db.prepare(pgToSqlite(s)).get(...bind(p)),
        all: async (s, p = []) => db.prepare(pgToSqlite(s)).all(...bind(p)),
        run: async (s, p = []) => { const r = db.prepare(pgToSqlite(s)).run(...bind(p)); return { changes: r.changes, lastInsertRowid: r.lastInsertRowid }; },
      }),
      get: async (s, ...p) => db.prepare(pgToSqlite(s)).get(...bind(p)),
      all: async (s, ...p) => db.prepare(pgToSqlite(s)).all(...bind(p)),
      run: async (s, ...p) => { const r = db.prepare(pgToSqlite(s)).run(...bind(p)); return { changes: r.changes, lastInsertRowid: r.lastInsertRowid }; },
      insert: async (s, ...p) => Number(db.prepare(pgToSqlite(s)).run(...bind(p)).lastInsertRowid),
      mutation: async (_req, _act, work) => work(repo),
      audit: async (u, e, id, act, after, reason = null) => db.prepare('INSERT INTO audit_log (user_id, entity, entity_id, action, after_json, reason) VALUES (?, ?, ?, ?, ?, ?)').run(u?.id || null, e, id, act, JSON.stringify(after), reason),
    };
    return repo;
  };

  const storesRepoPath = require.resolve('../src/db/repos/storesRepo');
  const storesPgPath = require.resolve('../src/routes/storesPostgres');
  const extrasPath = require.resolve('../src/routes/storesPostgresExtras');
  const savedCache = new Map([
    [storesRepoPath, require.cache[storesRepoPath]],
    [storesPgPath, require.cache[storesPgPath]],
    [extrasPath, require.cache[extrasPath]],
  ]);

  let server;
  t.after(async () => {
    if (server) await new Promise((r) => server.close(r));
    db.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const [p, entry] of savedCache.entries()) {
      if (entry) require.cache[p] = entry; else delete require.cache[p];
    }
  });

  delete require.cache[storesPgPath];
  delete require.cache[extrasPath];
  require.cache[storesRepoPath] = {
    id: storesRepoPath,
    filename: storesRepoPath,
    loaded: true,
    exports: {
      clientName: 'postgres',
      forUser: async () => makeRepo(),
      sendResult: (res, result) => res.status(result.status || 200).json(result.body),
    },
  };

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    const asSk = req.headers['x-as'] === 'sk';
    req.user = asSk
      ? { id: 2, username: 'sk1', roles: ['storekeeper'], caps: ['stores.stock.count', 'stores.count.approve', 'stores.disposal.edit'], workshop_id: 1, activeStoreId: 2 }
      : { id: 1, username: 'admin', roles: ['admin'], caps: require('../src/lib/capabilities').ALL_KEYS, workshop_id: 1, isAllSitesMode: true };
    next();
  });
  app.use('/api/stores', require(storesPgPath));
  app.use((err, _req, res, _next) => res.status(err.status || 500).json({ error: err.message }));

  await new Promise((resolve) => { server = http.createServer(app).listen(0, '127.0.0.1', resolve); });
  const base = `http://127.0.0.1:${server.address().port}/api/stores`;
  const reqJson = async (method, urlPath, body, headers = {}) => {
    const r = await fetch(`${base}${urlPath}`, {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: r.status, text, json, contentType: r.headers.get('content-type') || '' };
  };

  // Categories usage + merge
  const usage = await reqJson('GET', '/categories/2/usage');
  assert.equal(usage.status, 200, usage.text);
  assert.equal(usage.json.store_items, 1);
  const merged = await reqJson('POST', '/categories/2/merge', { into_id: 1 });
  assert.equal(merged.status, 200, merged.text);
  assert.equal(merged.json.ok, true);
  assert.equal(db.prepare('SELECT category_id FROM store_items WHERE id = 50').get().category_id, 1);

  // Search + Excel export + supply routes + pipeline summary + awaiting-price summary + vehicle costs
  assert.equal((await reqJson('GET', '/search?q=Hydraulic')).json.length, 1);
  const srchXlsx = await reqJson('GET', '/search/export.xlsx');
  assert.equal(srchXlsx.status, 200);
  assert.match(srchXlsx.contentType, /spreadsheetml/);
  assert.equal((await reqJson('GET', '/supply-routes')).json.ceiling, 25000);
  assert.equal((await reqJson('GET', '/pipeline/summary')).json.awaiting_delivery, 1);
  assert.equal((await reqJson('GET', '/awaiting-price/summary')).json[0].count, 1);
  assert.equal((await reqJson('GET', '/vehicle-costs?asset_id=10')).json.monthly.length, 1);

  // Printable HTML sheets (CSP clean: zero inline onclick=)
  for (const p of ['/mrn/100/print.html', '/grn/200/print.html', '/issues/300/print.html', '/mtn/400/print.html', '/awaiting-price/print.html', '/pending/print.html']) {
    const r = await reqJson('GET', p);
    assert.equal(r.status, 200, `${p} failed: ${r.text}`);
    assert.match(r.contentType, /text\/html/);
    assert.doesNotMatch(r.text, /onclick=/i, `${p} must not emit inline onclick handlers`);
  }

  // Stock Count full workflow + SoD check + Excel export
  const cnt = await reqJson('POST', '/counts', { store_id: 1, kind: 'filter', note: 'Month end' }, { 'x-as': 'sk' });
  assert.equal(cnt.status, 201);
  assert.equal(cnt.json.lines.length, 1);
  const lineId = cnt.json.lines[0].id;
  assert.equal((await reqJson('PUT', `/counts/${cnt.json.id}/lines/${lineId}`, { counted_qty: 8 }, { 'x-as': 'sk' })).status, 200);
  assert.equal((await reqJson('POST', `/counts/${cnt.json.id}/submit`, {}, { 'x-as': 'sk' })).status, 200);
  // Non-admin cannot approve their own submitted stock count (403 SoD)
  assert.equal((await reqJson('POST', `/counts/${cnt.json.id}/approve`, {}, { 'x-as': 'sk' })).status, 403);
  // Admin approves -> posts variance (-2) into store_counts & stock_moves
  const cntApp = await reqJson('POST', `/counts/${cnt.json.id}/approve`, {});
  assert.equal(cntApp.status, 200);
  assert.equal(cntApp.json.status, 'approved');
  assert.equal(db.prepare('SELECT delta FROM store_counts WHERE session_id = ?').get(cnt.json.id).delta, -2);
  assert.equal((await reqJson('GET', `/counts/${cnt.json.id}/export.xlsx`)).status, 200);

  // Disposals full workflow (marks scrap tyre disposed)
  const disp = await reqJson('POST', '/disposals', { buyer: 'Scrap Co', amount: 5000, lines: [{ kind: 'tyre', tyre_id: 700, description: 'Old Tyre', qty: 1 }] });
  assert.equal(disp.status, 201);
  assert.equal((await reqJson('PUT', `/disposals/${disp.json.id}`, { buyer: 'Scrap Co Ltd', amount: 5500 })).status, 200);
  assert.equal((await reqJson('POST', `/disposals/${disp.json.id}/approve`, {})).status, 200);
  assert.equal(db.prepare('SELECT state FROM tyres WHERE id = 700').get().state, 'disposed');

  // Reorder level, discrepancy resolve, stock rebuild, stock-items sync
  assert.equal((await reqJson('PUT', '/stock/filter/level', { store_id: 1, item_key: 'filter:hydraulic-filter', level: 5 })).status, 200);
  assert.equal((await reqJson('GET', '/discrepancies/800')).json.qty_short, 3);
  assert.equal((await reqJson('PATCH', '/discrepancies/800', { status: 'resolved', resolution_notes: 'Credit note received' })).json.status, 'resolved');
  assert.equal((await reqJson('POST', '/stock/rebuild', {})).json.ok, true);
  assert.equal((await reqJson('POST', '/stock-items/sync', {})).json.synced, 1);
});

test('7. Live PostgreSQL 16 PR 3 verification: asset_merge introspection & security posture', {
  skip: process.env.DATABASE_URL ? false : 'Set DATABASE_URL to disposable PostgreSQL 16',
}, async (t) => {
  process.env.DB_CLIENT = 'postgres';
  const { runtimeDb, coreDb, closeRuntimeDb } = require('../src/db/runtime');
  const { migratePostgres } = require('../src/db/postgres_migrate');
  const { schemaIntrospectPg } = require('../src/lib/asset_merge_pg');
  const db = runtimeDb();
  t.after(async () => { await closeRuntimeDb(); });
  await migratePostgres(db);

  const intro = await schemaIntrospectPg(db);
  assert.ok(intro.targets.some((x) => x.schema === 'core' && x.table === 'fuel_issues' && x.col === 'asset_id'));
  assert.ok(intro.targets.some((x) => x.schema === 'cw' && x.table === 'job_cards' && x.col === 'asset_id'));
  assert.ok(intro.targets.some((x) => x.schema === 'mtr' && x.table === 'job_cards' && x.col === 'asset_id'));
  assert.ok(intro.targets.some((x) => x.schema === 'hydraulic' && x.table === 'Machines' && x.col === 'W1AssetID'));

  const posture = await getSecurityPosturePg({ id: 0, roles: ['admin'] }, coreDb());
  assert.ok(Array.isArray(posture.checks) && posture.checks.length >= 5);
  assert.equal(posture.backup.client, 'postgres');
});
