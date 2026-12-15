'use strict';

/**
 * Migration 094 — Fix Cross-Swapped Fuel Consumption Bands on HEX-27 and HEX-39
 *
 * Migration 088 un-swapped the hourly rental rates for HEX-27 (HYUNDAI R230LM 23T)
 * and HEX-39 (Hyundai E55W 5.5T) while preserving fuel_cons_* columns, leaving
 * their consumption bands cross-swapped:
 *   - HEX-27 (R230LM 23T, identical to HEX-33): 4.5 / 6.2 / 8.4 -> 9.9 / 13.7 / 18.5 L/hr
 *   - HEX-39 (E55W 5.5T, identical to HEX-36):  9.9 / 13.7 / 18.5 -> 4.5 / 6.2 / 8.4 L/hr
 *
 * Idempotent & guarded: only updates rows still carrying the exact stale cross-swapped band.
 */

function runMigration(db) {
  const hasRates = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fleet_rental_rates'").get();
  const hasAssets = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'assets'").get();
  if (!hasRates || !hasAssets) return { updated: 0 };

  let updated = 0;

  const r27 = db.prepare(`
    UPDATE fleet_rental_rates
       SET fuel_cons_econ = 9.9,
           fuel_cons_typ = 13.7,
           fuel_cons_heavy = 18.5,
           fuel_cons_basis = 'hr',
           updated_at = datetime('now')
     WHERE asset_id IN (SELECT id FROM assets WHERE UPPER(TRIM(code)) = 'HEX-27')
       AND ABS(COALESCE(fuel_cons_typ, 0) - 6.2) < 0.05
  `).run();
  updated += r27.changes || 0;

  const r39 = db.prepare(`
    UPDATE fleet_rental_rates
       SET fuel_cons_econ = 4.5,
           fuel_cons_typ = 6.2,
           fuel_cons_heavy = 8.4,
           fuel_cons_basis = 'hr',
           updated_at = datetime('now')
     WHERE asset_id IN (SELECT id FROM assets WHERE UPPER(TRIM(code)) = 'HEX-39')
       AND ABS(COALESCE(fuel_cons_typ, 0) - 13.7) < 0.05
  `).run();
  updated += r39.changes || 0;

  return { updated };
}

module.exports = { runMigration };
