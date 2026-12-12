'use strict';

/**
 * Migration 093 — Workshop Overhead Vehicles (Fixed + Date-Range Rotating)
 *
 * Adds:
 *   1. workshop_fixed_vehicles     — permanent workshop fleet (seeded with LO-9810, FL-03, 28-4314)
 *   2. workshop_temp_vehicle_stays — day-by-day / date-range relief & rotating vehicles
 *
 * Both feed into Job Cost Report -> Sheet 10: Other Cost (Overheads) with live Fuel + Hire costs.
 */

function runMigration(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workshop_fixed_vehicles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workshop_id INTEGER NOT NULL DEFAULT 1,
      asset_id INTEGER NOT NULL,
      hire_rate_mode TEXT NOT NULL DEFAULT 'DRY',
      custom_monthly_hire_rs REAL,
      active INTEGER NOT NULL DEFAULT 1,
      effective_from TEXT,
      effective_to TEXT,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(workshop_id, asset_id)
    );
    CREATE INDEX IF NOT EXISTS idx_wfv_ws_active ON workshop_fixed_vehicles(workshop_id, active);

    CREATE TABLE IF NOT EXISTS workshop_temp_vehicle_stays (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workshop_id INTEGER NOT NULL DEFAULT 1,
      asset_id INTEGER NOT NULL,
      date_from TEXT NOT NULL,
      date_to TEXT NOT NULL,
      hire_rate_mode TEXT NOT NULL DEFAULT 'DAILY_DRY',
      manual_fuel_rs REAL,
      manual_hire_rs REAL,
      remarks TEXT,
      created_by INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_wtvs_ws_dates ON workshop_temp_vehicle_stays(workshop_id, date_from, date_to);
    CREATE INDEX IF NOT EXISTS idx_wtvs_asset_dates ON workshop_temp_vehicle_stays(asset_id, date_from, date_to);
  `);

  // Resolve default workshop ID (Central Workshop)
  const wsRow = db.prepare("SELECT id FROM workshops WHERE is_default = 1 ORDER BY id LIMIT 1").get();
  const defaultWsId = wsRow ? wsRow.id : 1;

  // Seed the 3 fixed workshop vehicles: LO-9810, FL-03, 28-4314 (idempotent via INSERT OR IGNORE)
  const seedSpecs = [
    { match: 'LO-9810', fallbackId: 232, mode: 'DRY', notes: 'Fixed workshop crew cab (LO-9810)' },
    { match: 'FL-03',   fallbackId: 384, mode: 'DRY', notes: 'Fixed workshop forklift (FL-03)' },
    { match: '28-4314', fallbackId: 199, mode: 'DRY', notes: 'Fixed workshop double cab (28-4314)' },
  ];

  const findAsset = db.prepare(`
    SELECT id FROM assets
     WHERE UPPER(COALESCE(registration, '')) = UPPER(?)
        OR UPPER(COALESCE(code, '')) = UPPER(?)
        OR UPPER(COALESCE(ec_code, '')) = UPPER(?)
     ORDER BY in_register DESC, id ASC
     LIMIT 1
  `);
  const insertFixed = db.prepare(`
    INSERT OR IGNORE INTO workshop_fixed_vehicles (workshop_id, asset_id, hire_rate_mode, active, notes)
    VALUES (?, ?, ?, 1, ?)
  `);

  let seeded = 0;
  for (const sp of seedSpecs) {
    const found = findAsset.get(sp.match, sp.match, sp.match);
    const assetId = found ? found.id : sp.fallbackId;
    if (assetId) {
      const res = insertFixed.run(defaultWsId, assetId, sp.mode, sp.notes);
      seeded += res.changes;
    }
  }

  return { seeded };
}

module.exports = { runMigration };
