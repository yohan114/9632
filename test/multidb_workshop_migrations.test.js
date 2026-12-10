'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-multidb-migrations-'));
const sourceRoot = path.join(__dirname, '..', 'data');
const targetRoot = path.join(tmp, 'data');
const savedEnv = {
  DB_PATH: process.env.DB_PATH,
  MULTIDB: process.env.MULTIDB,
  BACKUP_DIR: process.env.BACKUP_DIR,
  BACKUP_INTERVAL_MINUTES: process.env.BACKUP_INTERVAL_MINUTES,
  NO_PORT: process.env.NO_PORT,
};
let dbModule;
let multidb;

function copyDatabase(relPath) {
  const source = path.join(sourceRoot, relPath);
  const target = path.join(targetRoot, relPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const db = new Database(source, { readonly: true, fileMustExist: true });
  return db.backup(target).then(() => {
    db.close();
    for (const suffix of ['-wal', '-shm']) {
      if (fs.existsSync(source + suffix)) fs.copyFileSync(source + suffix, target + suffix);
    }
  });
}

function latestSchema(db) {
  const hasTable = (name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const cols = (name) => new Set(db.prepare(`PRAGMA table_info("${name}")`).all().map((c) => c.name));
  assert.ok(hasTable('fuel_tank_transfers'));
  assert.ok(hasTable('meter_readings'));
  assert.ok(hasTable('job_card_inspections'));
  assert.ok(hasTable('job_card_inspection_photos'));
  assert.ok(cols('service_jobs').has('project_id'));
  for (const name of ['variance_litres', 'cost_cents', 'meter_fault_reason']) assert.ok(cols('fuel_issues').has(name), `fuel_issues.${name}`);
  for (const name of ['requested_channel', 'target_tank_id', 'meter_fault_reason']) assert.ok(cols('fuel_requests').has(name), `fuel_requests.${name}`);
  assert.ok(cols('fuel_prices').has('source'));
  assert.ok(cols('job_cards').has('project_id'));
}

test.before(async () => {
  process.env.DB_PATH = path.join(targetRoot, 'workshopone.db');
  process.env.MULTIDB = '1';
  process.env.BACKUP_DIR = path.join(tmp, 'backups');
  process.env.BACKUP_INTERVAL_MINUTES = '0';
  process.env.NO_PORT = '1';
  await Promise.all(['core.db', 'workshops/CW.db', 'workshops/MTR.db'].map(copyDatabase));
  for (const relPath of ['workshops/CW.db', 'workshops/MTR.db']) {
    const db = new Database(path.join(targetRoot, relPath));
    db.exec('DROP TABLE IF EXISTS schema_migrations');
    db.close();
  }
  dbModule = require('../src/db');
  multidb = require('../src/db/multidb');
});

test('MULTIDB upgrades 056-era workshop databases through migration 091 once', () => {
  assert.equal(multidb.isMultiDb(), true);
  dbModule.migrate();

  const cwPath = path.join(targetRoot, 'workshops/CW.db');
  const mtrPath = path.join(targetRoot, 'workshops/MTR.db');
  const firstRows = new Map();
  for (const file of [cwPath, mtrPath]) {
    const db = new Database(file, { readonly: true });
    latestSchema(db);
    const applied = db.prepare('SELECT migration_id FROM schema_migrations ORDER BY migration_id').all().map((r) => r.migration_id);
    assert.ok(applied.includes('091_job_card_inspections'));
    assert.ok(applied.includes('085_historical_site_attribution'));
    firstRows.set(file, {
      migrationCount: applied.length,
      jobCards: db.prepare('SELECT COUNT(*) AS count FROM job_cards').get().count,
      services: db.prepare('SELECT COUNT(*) AS count FROM service_jobs').get().count,
      issues: db.prepare('SELECT COUNT(*) AS count FROM fuel_issues').get().count,
      requests: db.prepare('SELECT COUNT(*) AS count FROM fuel_requests').get().count,
      rates: db.prepare('SELECT COUNT(*) AS count FROM fleet_rental_rates').get().count,
      drafts: db.prepare("SELECT COUNT(*) AS count FROM fleet_bills WHERE status = 'DRAFT'").get().count,
    });
    db.close();
  }

  dbModule.migrate();
  for (const file of [cwPath, mtrPath]) {
    const db = new Database(file, { readonly: true });
    latestSchema(db);
    const applied = db.prepare('SELECT COUNT(*) AS count FROM schema_migrations').get().count;
    assert.equal(applied, firstRows.get(file).migrationCount);
    assert.deepEqual({
      jobCards: db.prepare('SELECT COUNT(*) AS count FROM job_cards').get().count,
      services: db.prepare('SELECT COUNT(*) AS count FROM service_jobs').get().count,
      issues: db.prepare('SELECT COUNT(*) AS count FROM fuel_issues').get().count,
      requests: db.prepare('SELECT COUNT(*) AS count FROM fuel_requests').get().count,
      rates: db.prepare('SELECT COUNT(*) AS count FROM fleet_rental_rates').get().count,
      drafts: db.prepare("SELECT COUNT(*) AS count FROM fleet_bills WHERE status = 'DRAFT'").get().count,
    }, {
      jobCards: firstRows.get(file).jobCards,
      services: firstRows.get(file).services,
      issues: firstRows.get(file).issues,
      requests: firstRows.get(file).requests,
      rates: firstRows.get(file).rates,
      drafts: firstRows.get(file).drafts,
    });
    db.close();
  }
});

test.after(() => {
  try { dbModule && dbModule.db.close(); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
