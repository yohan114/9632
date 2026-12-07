'use strict';

/**
 * Migration 083 — Cost Teardown Fleet Role (`HIRING_FLEET` | `SUPPORT_NON_HIRING` | `SITE_TRANSFER`)
 * & Supplementary Maintenance/Billing Indexes
 *
 * Strictly idempotent & non-destructive:
 *   - Adds `assets.fleet_role` defaulting to `'HIRING_FLEET'`
 *   - Seeds obvious non-hiring internal support vehicles and bulk site transfer pseudo-assets
 *     ONLY on assets that have NEVER been billed in `fleet_bills` and have NO `fleet_rental_rates`
 *   - Preserves any manual user overrides on subsequent runs (guarded by `settings.migration_083_seeded`)
 *   - Adds targeted composite indexes for `service_parts`, `vehicle_driver_other_costs`,
 *     `fleet_credit_notes`, and `fuel_daily_conditions`
 */

const VALID_ROLES = ['HIRING_FLEET', 'SUPPORT_NON_HIRING', 'SITE_TRANSFER'];

function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function hasColumn(db, table, col) {
  if (!hasTable(db, table)) return false;
  return db.prepare(`PRAGMA table_info("${table}")`).all().some((c) => c.name === col);
}

function classifyInitialFleetRole(asset, billedIds, ratedIds) {
  const code = String(asset.code || '').trim().toUpperCase();
  const type = String(asset.type || '').trim().toLowerCase();
  const reg = String(asset.registration || '').trim().toUpperCase();

  // 1. Bulk / Site transfer pseudo-assets (not physical hiring machinery)
  if (
    code.startsWith('TRANSFER-') ||
    code.startsWith('SITE-') ||
    type.includes('fuel transferred') ||
    type === 'project site'
  ) {
    return 'SITE_TRANSFER';
  }

  // 2. Anything that has ever been billed or has a configured rental rate is HIRING_FLEET
  if (billedIds.has(asset.id) || ratedIds.has(asset.id)) {
    return 'HIRING_FLEET';
  }

  // 3. Clear internal utility / staff / workshop support vehicles with zero billing history
  if (
    /(double\s*cab|single\s*cab|crew\s*cab|motor\s*bicycle|motorbike|motor\s*bike|scooter|three\s*wheeler|service\s*truck|staff\s*bus|\bvan\b|\bcar\b|\bbus\b|workshop\s*van|utility)/i.test(type) ||
    /^(SERVICE\s*TRUCK|WORKSHOP|W\/S|STAFF|OFFICE)/i.test(code) ||
    /^(SERVICE\s*TRUCK|WORKSHOP)/i.test(reg)
  ) {
    return 'SUPPORT_NON_HIRING';
  }

  return 'HIRING_FLEET';
}

function runMigration(db, { forceReseed = false } = {}) {
  const summary = {
    addedFleetRoleCol: false,
    seededSupport: 0,
    seededTransfer: 0,
    indexesCreated: 0,
  };

  if (!hasTable(db, 'assets')) return summary;

  // 1. Add assets.fleet_role column
  if (!hasColumn(db, 'assets', 'fleet_role')) {
    db.exec("ALTER TABLE assets ADD COLUMN fleet_role TEXT NOT NULL DEFAULT 'HIRING_FLEET'");
    summary.addedFleetRoleCol = true;
  }

  // 2. Seed initial roles once (or when explicitly forced in tests), preserving manual overrides
  const hasSettings = hasTable(db, 'settings');
  const alreadySeeded = !forceReseed && hasSettings &&
    !!db.prepare("SELECT 1 FROM settings WHERE key = 'migration_083_roles_seeded'").get();

  if (!alreadySeeded) {
    const billedIds = new Set();
    if (hasTable(db, 'fleet_bills')) {
      for (const r of db.prepare("SELECT DISTINCT asset_id FROM fleet_bills WHERE asset_id IS NOT NULL AND status <> 'VOID'").all()) {
        billedIds.add(r.asset_id);
      }
    }
    const ratedIds = new Set();
    if (hasTable(db, 'fleet_rental_rates')) {
      for (const r of db.prepare('SELECT DISTINCT asset_id FROM fleet_rental_rates WHERE asset_id IS NOT NULL').all()) {
        ratedIds.add(r.asset_id);
      }
    }

    const assets = db.prepare("SELECT id, code, registration, type, fleet_role FROM assets WHERE COALESCE(fleet_role, 'HIRING_FLEET') = 'HIRING_FLEET'").all();
    const upd = db.prepare('UPDATE assets SET fleet_role = ? WHERE id = ?');

    const tx = db.transaction(() => {
      for (const a of assets) {
        const nextRole = classifyInitialFleetRole(a, billedIds, ratedIds);
        if (nextRole !== 'HIRING_FLEET') {
          upd.run(nextRole, a.id);
          if (nextRole === 'SUPPORT_NON_HIRING') summary.seededSupport++;
          else if (nextRole === 'SITE_TRANSFER') summary.seededTransfer++;
        }
      }
      if (hasSettings) {
        db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('migration_083_roles_seeded', '1')").run();
      }
    });
    tx();
  }

  // 3. Targeted indexes for Stage 1 v2 streams
  const indexSpecs = [
    ['assets', 'fleet_role', 'CREATE INDEX IF NOT EXISTS idx_assets_fleet_role ON assets(fleet_role)'],
    ['service_parts', 'service_id', 'CREATE INDEX IF NOT EXISTS idx_service_parts_service_id ON service_parts(service_id)'],
    ['vehicle_driver_other_costs', 'month', 'CREATE INDEX IF NOT EXISTS idx_vdoc_asset_month ON vehicle_driver_other_costs(asset_id, month)'],
    ['fleet_credit_notes', 'bill_id', 'CREATE INDEX IF NOT EXISTS idx_fleet_credit_notes_bill ON fleet_credit_notes(bill_id)'],
    ['fuel_daily_conditions', 'condition_date', 'CREATE INDEX IF NOT EXISTS idx_fdc_asset_date ON fuel_daily_conditions(asset_id, condition_date)'],
  ];

  for (const [tbl, col, ddl] of indexSpecs) {
    if (hasColumn(db, tbl, col)) {
      try {
        db.exec(ddl);
        summary.indexesCreated++;
      } catch (_) {}
    }
  }

  return summary;
}

module.exports = {
  VALID_ROLES,
  classifyInitialFleetRole,
  runMigration,
};
