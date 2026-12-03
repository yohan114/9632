'use strict';

/**
 * Migration 081: Manual Request Date on Transport Fuel & Running Chart Requests
 *
 * 1. Adds nullable `request_date TEXT` (YYYY-MM-DD) column to `fuel_requests`,
 *    keeping `requested_at` as the immutable UTC audit submission timestamp.
 * 2. Backfills existing rows with the Sri Lanka Standard Time (+05:30) calendar
 *    date derived from `requested_at`.
 * 3. Adds index `idx_fuel_requests_date` on `fuel_requests(request_date DESC)`.
 *
 * Fully idempotent and safe to re-run on live production databases.
 */

function tableExists(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
}

function runMigration(db) {
  let addedColumn = false;
  let backfilledRows = 0;

  if (!tableExists(db, 'fuel_requests')) {
    return { addedColumn, backfilledRows };
  }

  const cols = new Set(db.prepare('PRAGMA table_info(fuel_requests)').all().map((c) => c.name));
  if (!cols.has('request_date')) {
    db.exec('ALTER TABLE fuel_requests ADD COLUMN request_date TEXT');
    addedColumn = true;
  }

  const info = db.prepare(`
    UPDATE fuel_requests
       SET request_date = COALESCE(
             substr(datetime(requested_at, '+5 hours', '+30 minutes'), 1, 10),
             substr(requested_at, 1, 10)
           )
     WHERE (request_date IS NULL OR TRIM(request_date) = '')
       AND requested_at IS NOT NULL
       AND TRIM(requested_at) != ''
  `).run();
  backfilledRows = info ? Number(info.changes || 0) : 0;

  db.exec('CREATE INDEX IF NOT EXISTS idx_fuel_requests_date ON fuel_requests(request_date DESC)');

  return { addedColumn, backfilledRows };
}

module.exports = { runMigration };
