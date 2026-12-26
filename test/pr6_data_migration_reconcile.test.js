'use strict';

/**
 * PR 6: Historical Data Migration & Full Financial Reconciliation Test Suite
 *
 * Covers:
 *  1. Migration 004 (`004_pr6_schema_gap_parity.sql`) SQL validity via `splitSql`.
 *  2. Production topology discovery (standard 4-file MULTIDB + extra dynamic workshops +
 *     backup-file exclusion + monolithic DB detection & read-only `--auto-split`).
 *  3. Pre-flight read-only audit (`preflightAudit` + `auditKeysAndAttachments`): integrity_check,
 *     real vs `__fk_old_*` FK separation, unbalanced Hydraulic GL detection, key & upload scan.
 *  4. Hardened `convertValue` coercion (empty strings, float-like ints, strict booleans).
 *  5. Extended Phase 5 financial, stock, fuel, fleet, job-card, GRN/issue/MRN/MTN, and
 *     Hydraulic GL reconciliation (exact decimal parity + 1-cent mismatch detection).
 *  6. `verifyHydraulicIntegrityInPg` (GL double-entry balance + Labour Bill SHA-256 hash chain
 *     with PG `Date` TIMESTAMPTZ normalization + AES-256-GCM seal decrypt + tamper detection).
 *  7. `verifySequences` (non-collision check) & `remediateKnownOrphans` (logged remediation).
 *  8. Live PostgreSQL 16 migration + `verify-pg-cutover.js` end-to-end check (gated on `DATABASE_URL`).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const Database = require('better-sqlite3');

const { splitSql } = require('../src/db/postgres_migrate');
const migrator = require('../scripts/migrate-sqlite-to-pg');

function makeTempDir(prefix = 'wo-pr6-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

// ===========================================================================
// 1. Migration 004 SQL Validity
// ===========================================================================

test('004_pr6_schema_gap_parity.sql parses cleanly via splitSql and defines all gap tables & columns', () => {
  const sqlPath = path.resolve(__dirname, '../src/db/pg_migrations/004_pr6_schema_gap_parity.sql');
  const content = fs.readFileSync(sqlPath, 'utf8');
  const stmts = splitSql(content);
  assert.ok(stmts.length >= 10, `Expected >= 10 SQL statements, got ${stmts.length}`);
  assert.match(content, /CREATE TABLE IF NOT EXISTS core\.site_repair_imports/);
  assert.match(content, /CREATE TABLE IF NOT EXISTS core\.site_repair_entries/);
  assert.match(content, /CREATE TABLE IF NOT EXISTS core\.fabrication_categories/);
  assert.match(content, /ALTER TABLE core\.outsourcing_requests/);
  assert.match(content, /ALTER TABLE "hydraulic"\."Invoices"/);
  assert.match(content, /CREATE OR REPLACE FUNCTION public\.wo_ensure_workshop_pr6_parity/);
  assert.match(content, /SELECT public\.wo_ensure_workshop_pr6_parity\('cw'\)/);
  assert.match(content, /SELECT public\.wo_ensure_workshop_pr6_parity\('mtr'\)/);
});

// ===========================================================================
// 2. Topology Discovery & Extra Dynamic Workshops & Monolithic Detection
// ===========================================================================

test('sourceFiles discovers standard 4 DBs plus extra dynamic workshops while skipping backup files', () => {
  const dir = makeTempDir('wo-pr6-topo-');
  try {
    fs.mkdirSync(path.join(dir, 'workshops'), { recursive: true });
    for (const rel of [
      'core.db',
      'hydraulic.db',
      'workshops/CW.db',
      'workshops/MTR.db',
      'workshops/GAL.db',
      'workshops/CW.pre-merge.20261101.db',
      'workshops/MTR.backup.db',
    ]) {
      const db = new Database(path.join(dir, rel));
      db.close();
    }
    const found = migrator.sourceFiles(dir);
    assert.deepEqual(
      found.map((e) => e.schema),
      ['core', 'cw', 'mtr', 'gal', 'hydraulic']
    );
    assert.equal(found.find((e) => e.schema === 'gal').extraWorkshop, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveTopology detects monolithic SQLite layout and requires explicit --auto-split', () => {
  const dir = makeTempDir('wo-pr6-mono-');
  try {
    const monoFile = path.join(dir, 'workshopone.db');
    const db = new Database(monoFile);
    db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT)');
    db.close();

    const withoutSplit = migrator.resolveTopology(dir, { autoSplit: false });
    assert.equal(withoutSplit.topology, 'monolithic');
    assert.match(withoutSplit.error, /--auto-split/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 3. Pre-Flight Read-Only Audit (Integrity, FK separation, GL, Keys & Uploads)
// ===========================================================================

test('preflightAudit separates real orphan FKs from __fk_old_* artifacts, checks GL, keys & uploads', () => {
  const dir = makeTempDir('wo-pr6-pre-');
  const uploadsDir = path.join(dir, 'uploads');
  try {
    fs.mkdirSync(path.join(dir, 'workshops'), { recursive: true });
    fs.mkdirSync(path.join(uploadsDir, 'evidence'), { recursive: true });
    fs.writeFileSync(path.join(uploadsDir, 'evidence', 'ok.jpg'), 'fake-jpg');

    // Valid 64-hex keys
    fs.writeFileSync(path.join(dir, 'mfa.key'), crypto.randomBytes(32).toString('hex'));
    fs.writeFileSync(path.join(dir, 'hydraulic_labour_bill.key'), crypto.randomBytes(32).toString('hex'));

    // core.db with 1 real orphan FK in audit_log
    const core = new Database(path.join(dir, 'core.db'));
    core.exec(`
      PRAGMA foreign_keys = OFF;
      CREATE TABLE users (id INTEGER PRIMARY KEY, username TEXT);
      INSERT INTO users VALUES (1, 'admin');
      CREATE TABLE audit_log (id INTEGER PRIMARY KEY, user_id INTEGER REFERENCES users(id));
      INSERT INTO audit_log VALUES (1, 1), (2, 999);
      CREATE TABLE asset_images (id INTEGER PRIMARY KEY, url TEXT);
      INSERT INTO asset_images VALUES (1, '/uploads/evidence/ok.jpg'), (2, '/uploads/evidence/missing.jpg');
    `);
    core.close();

    // CW.db with legacy __fk_old_* rename artifact (should NOT count as real FK violation)
    const cw = new Database(path.join(dir, 'workshops/CW.db'));
    cw.exec(`
      PRAGMA foreign_keys = OFF;
      CREATE TABLE filter_stock_ledger (id INTEGER PRIMARY KEY, filter_id INTEGER REFERENCES "__fk_old_filter_stock"(id));
      INSERT INTO filter_stock_ledger VALUES (1, 10);
    `);
    cw.close();

    // MTR.db clean
    const mtr = new Database(path.join(dir, 'workshops/MTR.db'));
    mtr.exec('CREATE TABLE job_cards (id INTEGER PRIMARY KEY, total_cost REAL)');
    mtr.close();

    // hydraulic.db with balanced GL
    const hyd = new Database(path.join(dir, 'hydraulic.db'));
    hyd.exec(`
      CREATE TABLE JournalLines (LineID INTEGER PRIMARY KEY, JournalID INTEGER, Debit REAL, Credit REAL);
      INSERT INTO JournalLines VALUES (1, 1, 5000, 0), (2, 1, 0, 5000);
    `);
    hyd.close();

    const savedMfa = process.env.MFA_KEY_PATH;
    const savedLb = process.env.HYDRAULIC_LABOUR_BILL_KEY_PATH;
    delete process.env.MFA_KEY_PATH;
    delete process.env.HYDRAULIC_LABOUR_BILL_KEY_PATH;
    try {
      const report = migrator.preflightAudit(dir, { uploadsDir, keysDir: dir });
      assert.equal(report.topology, 'multidb');
      assert.equal(report.hasIntegrityFailures, false);
      assert.equal(report.totalRealFkViolations, 1);
      assert.equal(report.ok, false); // blocked because of 1 real orphan FK

      const coreRpt = report.databases.find((d) => d.schema === 'core');
      assert.equal(coreRpt.realForeignKeyViolations['audit_log -> users'], 1);

      const cwRpt = report.databases.find((d) => d.schema === 'cw');
      assert.equal(cwRpt.realForeignKeyViolationCount, 0);
      assert.equal(cwRpt.legacyRenameForeignKeyArtifacts['filter_stock_ledger -> __fk_old_filter_stock'], 1);

      const hydRpt = report.databases.find((d) => d.schema === 'hydraulic');
      assert.equal(hydRpt.hydraulicGl.unbalancedJournals, 0);
      assert.equal(hydRpt.hydraulicGl.debit, 5000);

      assert.equal(report.keys.every((k) => k.present && k.valid), true);
      assert.equal(report.attachments.referencedFiles, 2);
      assert.equal(report.attachments.presentOnDisk, 1);
      assert.equal(report.attachments.missingOnDisk, 1);
      assert.equal(report.attachments.missingSamples[0].ref, '/uploads/evidence/missing.jpg');
    } finally {
      if (savedMfa !== undefined) process.env.MFA_KEY_PATH = savedMfa;
      if (savedLb !== undefined) process.env.HYDRAULIC_LABOUR_BILL_KEY_PATH = savedLb;
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 4. Hardened convertValue Coercion
// ===========================================================================

test('convertValue handles empty strings, integer-like floats, dates, and strict booleans', () => {
  assert.equal(migrator.convertValue('', { data_type: 'bigint', udt_name: 'int8' }), null);
  assert.equal(migrator.convertValue('', { data_type: 'numeric', udt_name: 'numeric' }), null);
  assert.equal(migrator.convertValue('', { data_type: 'boolean', udt_name: 'bool' }), null);
  assert.equal(migrator.convertValue('42.00', { data_type: 'bigint', udt_name: 'int8' }), '42');
  assert.equal(migrator.convertValue(1, { data_type: 'boolean', udt_name: 'bool' }), true);
  assert.equal(migrator.convertValue('0', { data_type: 'boolean', udt_name: 'bool' }), false);
  assert.throws(() => migrator.convertValue('maybe', { data_type: 'boolean', udt_name: 'bool' }), /SQLite boolean/);
  assert.equal(migrator.convertValue('2026-12-25 10:20:30', { data_type: 'date', udt_name: 'date' }), '2026-12-25');
});

// ===========================================================================
// 5. Full Phase 5 Extended Financial, Stock, Fuel, Fleet & Hydraulic GL Reconciliation
// ===========================================================================

test('reconcile checks extended financial, stock, fuel, fleet, and Hydraulic GL aggregates with exact precision', async () => {
  const dir = makeTempDir('wo-pr6-rec-');
  try {
    fs.mkdirSync(path.join(dir, 'workshops'), { recursive: true });

    const core = new Database(path.join(dir, 'core.db'));
    core.exec(`
      CREATE TABLE fuel_tanks (id TEXT PRIMARY KEY, current_litres REAL);
      INSERT INTO fuel_tanks VALUES ('T1', 500.25);
      CREATE TABLE fuel_issues (id INTEGER PRIMARY KEY, litres REAL, total_cost_cents INTEGER);
      INSERT INTO fuel_issues VALUES (1, 100.5, 350000), (2, 49.5, 175000);
      CREATE TABLE fleet_bills (id INTEGER PRIMARY KEY, grand_total_cents INTEGER, paid_amount_cents INTEGER, breakdown_deduct_cents INTEGER);
      INSERT INTO fleet_bills VALUES (1, 1200000, 800000, 50000);
    `);
    core.close();

    const cw = new Database(path.join(dir, 'workshops/CW.db'));
    cw.exec(`
      CREATE TABLE fuel_tanks (id TEXT PRIMARY KEY, current_litres REAL);
      CREATE TABLE stock_moves (id INTEGER PRIMARY KEY, section TEXT, item_key TEXT, store_id INTEGER, physical_store_id INTEGER, counts INTEGER, kind TEXT, qty REAL);
      INSERT INTO stock_moves VALUES (1, 'parts', 'P1', 1, 2, 1, 'in', 10);
      CREATE TABLE stock_ledger (id INTEGER PRIMARY KEY, product_id INTEGER, store_id INTEGER, physical_store_id INTEGER, txn_date TEXT, voided INTEGER, balance_after REAL);
      INSERT INTO stock_ledger VALUES (1, 1, 1, 2, '2026-12-01', 0, 20.5);
      CREATE TABLE job_cards (id INTEGER PRIMARY KEY, total_cost REAL);
      INSERT INTO job_cards VALUES (1, 25000.50);
      CREATE TABLE job_labour (id INTEGER PRIMARY KEY, hours REAL, amount REAL);
      INSERT INTO job_labour VALUES (1, 4.5, 9000.00);
      CREATE TABLE grn (id INTEGER PRIMARY KEY, qty REAL, unit_price REAL);
      INSERT INTO grn VALUES (1, 5, 1200.50);
    `);
    cw.close();

    const hyd = new Database(path.join(dir, 'hydraulic.db'));
    hyd.exec(`
      CREATE TABLE Invoices (InvoiceID INTEGER PRIMARY KEY, GrandTotal REAL, AmountPaid REAL);
      INSERT INTO Invoices VALUES (1, 15000.25, 10000.00);
      CREATE TABLE Inventory (InventoryID INTEGER PRIMARY KEY, Qty REAL, Cost REAL);
      INSERT INTO Inventory VALUES (1, 4, 2500.50);
      CREATE TABLE JournalLines (LineID INTEGER PRIMARY KEY, JournalID INTEGER, Debit REAL, Credit REAL);
      INSERT INTO JournalLines VALUES (1, 1, 15000.25, 0), (2, 1, 0, 15000.25);
    `);
    hyd.close();

    // Fake PG client returning exact matching numbers for every extended metric
    let glCreditOverride = '1500025';
    const fakePg = {
      async query(sql) {
        if (sql.includes('COUNT(*)')) {
          if (sql.includes('"core"."fuel_issues"')) return { rows: [{ n: '2' }] };
          if (sql.includes('"hydraulic"."JournalLines"')) return { rows: [{ n: '2' }] };
          if (sql.includes('"cw"."fuel_tanks"')) return { rows: [{ n: '0' }] };
          return { rows: [{ n: '1' }] };
        }
        if (sql.includes('"core"."fuel_tanks"')) return { rows: [{ id: 'T1', total: '500250000' }] };
        if (sql.includes('"cw"."fuel_tanks"')) return { rows: [] };
        if (sql.includes('"core"."fuel_issues"') && sql.includes('"litres"')) return { rows: [{ total: '150000000' }] };
        if (sql.includes('"core"."fuel_issues"') && sql.includes('"total_cost_cents"')) return { rows: [{ total: '525000' }] };
        if (sql.includes('"core"."fleet_bills"') && sql.includes('"grand_total_cents"')) return { rows: [{ total: '1200000' }] };
        if (sql.includes('"core"."fleet_bills"') && sql.includes('"paid_amount_cents"')) return { rows: [{ total: '800000' }] };
        if (sql.includes('"core"."fleet_bills"') && sql.includes('"breakdown_deduct_cents"')) return { rows: [{ total: '50000' }] };
        if (sql.includes('"cw"."stock_moves"')) return { rows: [{ section: 'parts', item_key: 'P1', store_id: '1', physical_store_id: '2', total: '10000000' }] };
        if (sql.includes('"cw"."stock_ledger"')) return { rows: [{ product_id: '1', store_id: '1', physical_store_id: '2', total: '20500000' }] };
        if (sql.includes('"cw"."job_cards"')) return { rows: [{ total: '2500050' }] };
        if (sql.includes('"cw"."job_labour"') && sql.includes('"hours"')) return { rows: [{ total: '450' }] };
        if (sql.includes('"cw"."job_labour"') && sql.includes('"amount"')) return { rows: [{ total: '900000' }] };
        if (sql.includes('"cw"."grn"') && sql.includes('unit_price')) return { rows: [{ total: '600250' }] };
        if (sql.includes('"cw"."grn"')) return { rows: [{ total: '5000000' }] };
        if (sql.includes('"hydraulic"."Invoices"') && sql.includes('"GrandTotal"')) return { rows: [{ total: '1500025' }] };
        if (sql.includes('"hydraulic"."Invoices"') && sql.includes('"AmountPaid"')) return { rows: [{ total: '1000000' }] };
        if (sql.includes('"hydraulic"."Inventory"') && sql.includes('"Cost"')) return { rows: [{ total: '1000200' }] };
        if (sql.includes('"hydraulic"."Inventory"')) return { rows: [{ total: '4000000' }] };
        if (sql.includes('"hydraulic"."JournalLines"') && sql.includes('"Debit"')) return { rows: [{ total: '1500025' }] };
        if (sql.includes('"hydraulic"."JournalLines"') && sql.includes('"Credit"')) return { rows: [{ total: glCreditOverride }] };
        throw new Error(`Unexpected SQL: ${sql}`);
      },
    };

    const sources = [
      { file: path.join(dir, 'core.db'), schema: 'core' },
      { file: path.join(dir, 'workshops/CW.db'), schema: 'cw' },
      { file: path.join(dir, 'hydraulic.db'), schema: 'hydraulic' },
    ];

    const passRes = await migrator.reconcile(fakePg, sources);
    assert.deepEqual(passRes.mismatches, []);
    assert.ok(passRes.aggregates.length >= 16, `Expected >= 16 reconciled aggregates, got ${passRes.aggregates.length}`);

    // Introduce 1-cent mismatch on Hydraulic GL Credit -> MUST be caught!
    glCreditOverride = '1500024';
    const failRes = await migrator.reconcile(fakePg, sources);
    assert.equal(failRes.mismatches.length, 1);
    assert.equal(failRes.mismatches[0].metric, 'hydraulic_gl_total_credit_cents');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ===========================================================================
// 6. Post-Import Hydraulic GL Balance & Labour Bill Hash-Chain / AES Seal Check
// ===========================================================================

test('verifyHydraulicIntegrityInPg validates balanced GL, TIMESTAMPTZ hash chains, AES-256-GCM seals, and catches tampering', async () => {
  const key = crypto.randomBytes(32);
  const encrypt = (payload) => {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const jsonStr = JSON.stringify(payload);
    const enc = Buffer.concat([cipher.update(jsonStr, 'utf8'), cipher.final()]);
    return {
      sealedBlob: enc.toString('base64'),
      iv: iv.toString('hex'),
      tag: cipher.getAuthTag().toString('hex'),
      contentHash: crypto.createHash('sha256').update(jsonStr, 'utf8').digest('hex'),
    };
  };
  const decrypt = (blob, ivHex, tagHex) => {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return JSON.parse(Buffer.concat([decipher.update(Buffer.from(blob, 'base64')), decipher.final()]).toString('utf8'));
  };

  const items = [{ InvoiceID: 10, InvoiceNo: 'INV-10', InvoiceDate: '2026-12-01', Crimping: 5000, Welding: 0, Lathe: 0, Technical: 2500, LineTotal: 7500 }];
  const canon = JSON.stringify({ items: [{ invId: 10, invNo: 'INV-10', crimp: 5000, weld: 0, lathe: 0, tech: 2500, tot: 7500 }], total: 7500, count: 1 });
  const contentHash = crypto.createHash('sha256').update(canon, 'utf8').digest('hex');

  // Simulate SQLite-style timestamp stored into PG TIMESTAMPTZ (node-pg returns JS Date!)
  const atDate = new Date('2026-12-01T10:15:30.000Z');
  const atSqliteStr = '2026-12-01 10:15:30';
  const prevHash = '0'.repeat(64);
  const recordHash = crypto.createHash('sha256')
    .update(`${prevHash}:1:SYSTEM:GENERATE:admin:system:NONE:GENERATED:${atSqliteStr}:${contentHash}:init`, 'utf8')
    .digest('hex');

  const sealed = encrypt({ bill: { BillID: 1, BillNo: 'LB/2026/12/001' }, items });

  let mockBill = {
    BillID: 1, BillNo: 'LB/2026/12/001', Status: 'CLOSED', TotalAmount: 7500, JobCount: 1,
    ContentHash: contentHash, SealedBlob: sealed.sealedBlob, SealIV: sealed.iv, SealTag: sealed.tag, SealHash: sealed.contentHash,
  };
  let mockUnbalanced = [];

  const mockClient = {
    async query(sql) {
      if (sql.includes('JournalLines') && sql.includes('GROUP BY')) return { rows: mockUnbalanced };
      if (sql.includes('JournalLines')) return { rows: [{ journals: '1', lines: '2', debit_cents: '750000', credit_cents: '750000' }] };
      if (sql.includes('LabourBills')) return { rows: [mockBill] };
      if (sql.includes('LabourBillItems')) return { rows: items };
      if (sql.includes('LabourBillApprovals')) {
        return {
          rows: [{
            ApprovalID: 1, BillID: 1, Seq: 1, Stage: 'SYSTEM', Action: 'GENERATE',
            ActorID: 'admin', ActorRole: 'system', StatusFrom: 'NONE', StatusTo: 'GENERATED',
            SignedHash: contentHash, PrevHash: prevHash, RecordHash: recordHash, At: atDate, Note: 'init',
          }],
        };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };

  // 1. Clean bill + balanced GL passes (even with PG Date returned for SQLite-formatted At!)
  const okRes = await migrator.verifyHydraulicIntegrityInPg(mockClient, { decryptSealed: decrypt });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.labourBillsChecked, 1);
  assert.equal(okRes.sealedVerified, 1);

  // 2. Unbalanced GL journal detected
  mockUnbalanced = [{ journal_id: '9', debit_cents: '100', credit_cents: '99' }];
  const unbalRes = await migrator.verifyHydraulicIntegrityInPg(mockClient, { decryptSealed: decrypt });
  assert.equal(unbalRes.ok, false);
  assert.equal(unbalRes.errors[0].kind, 'hydraulic_gl_unbalanced');

  // 3. Tampered SealedBlob detected
  mockUnbalanced = [];
  mockBill = { ...mockBill, SealedBlob: Buffer.from('corrupt').toString('base64') };
  const tamperRes = await migrator.verifyHydraulicIntegrityInPg(mockClient, { decryptSealed: decrypt });
  assert.equal(tamperRes.ok, false);
  assert.equal(tamperRes.errors[0].kind, 'labour_bill_seal_decrypt_failed');
});

// ===========================================================================
// 7. Sequence Non-Collision Check & Logged Orphan Remediation
// ===========================================================================

test('verifySequences flags colliding sequences and passes properly advanced sequences', async () => {
  let lastValue = '100';
  let isCalled = true;
  const mockClient = {
    async query(sql) {
      if (sql.includes('pg_attribute')) return { rows: [{ schema: 'core', table_name: 'users', column_name: 'id' }] };
      if (sql.includes('pg_get_serial_sequence')) return { rows: [{ seq_name: 'core.users_id_seq' }] };
      if (sql.includes('MAX(')) return { rows: [{ max_id: '100' }] };
      if (sql.includes('last_value')) return { rows: [{ last_value: lastValue, is_called: isCalled }] };
      throw new Error(`Unexpected SQL: ${sql}`);
    },
  };

  // last_value=100, is_called=true -> nextVal=101 > 100 -> OK
  const okRes = await migrator.verifySequences(mockClient, ['core']);
  assert.equal(okRes.collisions.length, 0);

  // last_value=50, is_called=true -> nextVal=51 <= 100 -> COLLISION!
  lastValue = '50';
  const badRes = await migrator.verifySequences(mockClient, ['core']);
  assert.equal(badRes.collisions.length, 1);
  assert.equal(badRes.collisions[0].table, 'users');
});

test('remediateKnownOrphans logs every nullified audit_log user_id and removed dead store grant', async () => {
  const executed = [];
  const mockClient = {
    async query(sql) {
      executed.push(sql);
      if (sql.includes('SELECT COUNT(*)') && sql.includes('audit_log')) return { rows: [{ n: '15' }] };
      if (sql.includes('SELECT COUNT(*)') && sql.includes('store_location_access')) return { rows: [{ n: '2' }] };
      return { rows: [] };
    },
  };
  const log = await migrator.remediateKnownOrphans(mockClient);
  assert.equal(log.length, 2);
  assert.equal(log[0].table, 'audit_log');
  assert.equal(log[0].affectedRows, 15);
  assert.equal(log[1].table, 'store_location_access');
  assert.equal(log[1].affectedRows, 2);
  assert.ok(executed.some((s) => s.includes('UPDATE core.audit_log')));
  assert.ok(executed.some((s) => s.includes('DELETE FROM core.store_location_access')));
});

test('exactDecimalProduct eliminates IEEE-754 float drift (7.5 * 202.67 = 1520.03 exact)', () => {
  // In IEEE-754 binary64, 7.5 * 202.67 === 1520.0249999999999 (rounds down to 152002),
  // while exact NUMERIC arithmetic gives 1520.025 (rounds half-away-from-zero to 152003).
  assert.equal(migrator.exactDecimalProduct(7.5, 6, 202.67, 2, 2), 152003n);
  assert.equal(migrator.exactDecimalProduct(-7.5, 6, 202.67, 2, 2), -152003n);
  assert.equal(migrator.exactDecimalProduct(0, 6, 202.67, 2, 2), 0n);
  assert.equal(migrator.exactDecimalProduct('2.500000', 6, '10.01', 2, 2), 2503n);
});

// ===========================================================================
// 8. Live PostgreSQL 16 Verification (Runs on GitHub Actions postgres-16 CI)
// ===========================================================================

const hasLivePg = Boolean(process.env.DATABASE_URL && /^postgres(ql)?:\/\//i.test(process.env.DATABASE_URL));

test('PR 6 live PostgreSQL 16 integration: migration 004 schema parity & verify-pg-cutover.js', {
  skip: !hasLivePg && 'DATABASE_URL not set — runs on GitHub Actions postgres-16 CI',
}, async () => {
  process.env.DB_CLIENT = 'postgres';
  const { Pool } = require('pg');
  const { migratePostgres } = require('../src/db/postgres_migrate');
  const { createAdapter } = require('../src/db/adapter');
  const { verifyCutover } = require('../scripts/verify-pg-cutover');

  const adapter = createAdapter();
  try {
    await migratePostgres(adapter);

    // Verify migration 004 tables & columns exist in live PostgreSQL 16
    const tbls = await adapter.all(
      `SELECT table_schema, table_name FROM information_schema.tables
        WHERE (table_schema = 'core' AND table_name IN ('site_repair_imports', 'site_repair_entries', 'fabrication_categories'))
           OR (table_schema IN ('cw', 'mtr') AND table_name = 'job_other_costs')`
    );
    assert.equal(tbls.length, 5, 'Migration 004 tables must exist in live PG 16');

    const hydCol = await adapter.get(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'hydraulic' AND table_name = 'Invoices' AND column_name = 'W1ProjectID'`
    );
    assert.ok(hydCol, 'hydraulic.Invoices.W1ProjectID must exist after migration 004');
  } finally {
    await adapter.close();
  }

  // Run read-only verifyCutover against live PG 16
  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const report = await verifyCutover(pool, {});
    assert.equal(report.ok, true, `verifyCutover failed: ${JSON.stringify(report.errors)}`);
    assert.equal(report.sequences.collisions.length, 0);
    assert.equal(report.hydraulicIntegrity.ok, true);
  } finally {
    await pool.end();
  }
});
