'use strict';

/**
 * Migration 082: Cost Teardown Fleet Sections Master, Asset Section Links & Performance Indexes
 *
 * Strictly additive & idempotent (safe on re-run and on stripped unit-test schemas):
 *   1. Creates `fleet_sections` master table for operational section-wise financial rollups.
 *   2. Adds nullable `assets.section_id` FK -> `fleet_sections(id)` + index.
 *   3. Seeds canonical Edward & Christie operational fleet sections and deterministically
 *      backfills `assets.section_id` ONLY where currently NULL (preserving manual edits).
 *   4. Creates composite indexes across repairs, fuel, and hiring tables for fast
 *      monthly, yearly, and year-over-year Cost Teardown aggregations.
 */

const DEFAULT_SECTIONS = [
  { code: 'EARTHMOVING',      name: 'Earthmoving & Excavation',   sort_order: 10 },
  { code: 'COMPACTION',       name: 'Road & Compaction',          sort_order: 20 },
  { code: 'HEAVY_TRANSPORT',  name: 'Heavy Transport & Haulage',  sort_order: 30 },
  { code: 'CONCRETING',       name: 'Concreting & Batching',      sort_order: 40 },
  { code: 'BOWSERS',          name: 'Bowsers & Tankers',          sort_order: 50 },
  { code: 'LIGHT_VEHICLES',   name: 'Light Vehicles & Utility',   sort_order: 60 },
  { code: 'PLANT_GENERATORS', name: 'Generators & Static Plant',  sort_order: 70 },
  { code: 'GENERAL_OTHER',    name: 'Other / Unclassified',       sort_order: 90 },
];

function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function hasColumn(db, table, col) {
  if (!hasTable(db, table)) return false;
  return db.prepare(`PRAGMA table_info("${table}")`).all().some((c) => c.name === col);
}

function safeCreateIndex(db, table, requiredCols, sql) {
  if (!hasTable(db, table)) return false;
  const existing = new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map((c) => c.name));
  for (const col of requiredCols) {
    if (!existing.has(col)) return false;
  }
  db.exec(sql);
  return true;
}

/**
 * Deterministic section classifier for assets whose section_id is NULL.
 * Uses normalized type first, then canonical code/ec_code prefix, then asset_class.
 */
function classifyAssetSectionCode(asset) {
  const typeText = String(asset.type || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const catText = String(asset.category || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const combined = `${typeText} ${catText}`.trim();
  const codeRaw = String(asset.ec_code || asset.code || '').trim().toUpperCase();
  const pfx = codeRaw.includes('-') ? codeRaw.split('-')[0] : codeRaw.slice(0, 3);
  const cls = String(asset.asset_class || '').toLowerCase();

  // 1. Type / category keyword rules (highest fidelity)
  if (/\b(bowser|tanker)\b/.test(combined)) return 'BOWSERS';
  if (/\b(mixer|batching|concrete pump|self loader)\b/.test(combined)) return 'CONCRETING';
  if (/\b(excavator|grader|backhoe|jcb|skid\s*steer|wheel\s*loader|loader|dozer|bulldozer|breaker)\b/.test(combined)) return 'EARTHMOVING';
  if (/\b(roller|paver|asphalt|compactor|bitumen|milling|chip\s*spreader)\b/.test(combined)) return 'COMPACTION';
  if (/\b(dump\s*truck|tipper|lorry|trailer|low\s*bed|bed|prime\s*mover|boom\s*truck|crane|farm\s*tractor|tractor|cargo|carrier)\b/.test(combined)) return 'HEAVY_TRANSPORT';
  if (/\b(double\s*cab|single\s*cab|crew\s*cab|motor\s*bi|bike|scooter|van|car|jeep|suv|pickup|bus|three\s*wheel)\b/.test(combined)) return 'LIGHT_VEHICLES';
  if (/\b(generator|compressor|welding|crusher|plant|pump|lighting\s*tower|poker|vibrator|cutter|light\s*plant)\b/.test(combined)) return 'PLANT_GENERATORS';

  // 2. Canonical Edward & Christie fleet code prefix fallback
  if (['WB', 'DB', 'TB', 'BB'].includes(pfx)) return 'BOWSERS';
  if (['TM', 'SLM', 'CP', 'CB'].includes(pfx)) return 'CONCRETING';
  if (['HEX', 'EX', 'MG', 'LD', 'WL', 'BL', 'SL', 'DZ', 'JCB'].includes(pfx)) return 'EARTHMOVING';
  if (['VR', 'SR', 'PTR', 'PR', 'AP', 'CMP'].includes(pfx)) return 'COMPACTION';
  if (['DT', 'LO', 'LT', 'LB', 'LP', 'LN', 'PA', 'TR', 'BM', 'CR', 'PM', 'FT'].includes(pfx)) return 'HEAVY_TRANSPORT';
  if (['DC', 'SC', 'CC', 'MB', 'CAR', 'VAN', 'CAB'].includes(pfx)) return 'LIGHT_VEHICLES';
  if (['GE', 'GEN', 'AC', 'WG', 'CMP', 'WP'].includes(pfx)) return 'PLANT_GENERATORS';

  // 3. Asset class fallback
  if (cls === 'generator') return 'PLANT_GENERATORS';
  if (cls === 'machine') return 'EARTHMOVING';
  if (cls === 'plant') return 'PLANT_GENERATORS';
  if (cls === 'vehicle') return 'LIGHT_VEHICLES';
  return 'GENERAL_OTHER';
}

function runMigration(db) {
  const result = {
    createdTable: false,
    addedAssetSectionCol: false,
    seededSections: 0,
    backfilledAssets: 0,
    indexesCreated: 0,
  };

  if (!hasTable(db, 'fleet_sections')) {
    result.createdTable = true;
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS fleet_sections (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      code       TEXT NOT NULL UNIQUE,
      name       TEXT NOT NULL UNIQUE,
      sort_order INTEGER NOT NULL DEFAULT 100,
      active     INTEGER NOT NULL DEFAULT 1,
      notes      TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_fleet_sections_active ON fleet_sections(active, sort_order);
  `);

  const insSec = db.prepare(`
    INSERT OR IGNORE INTO fleet_sections (code, name, sort_order, active)
    VALUES (?, ?, ?, 1)
  `);
  for (const s of DEFAULT_SECTIONS) {
    const info = insSec.run(s.code, s.name, s.sort_order);
    if (info.changes > 0) result.seededSections += info.changes;
  }

  if (hasTable(db, 'assets') && !hasColumn(db, 'assets', 'section_id')) {
    db.exec('ALTER TABLE assets ADD COLUMN section_id INTEGER REFERENCES fleet_sections(id)');
    result.addedAssetSectionCol = true;
  }

  if (hasTable(db, 'assets') && hasColumn(db, 'assets', 'section_id')) {
    db.exec('CREATE INDEX IF NOT EXISTS idx_assets_section_id ON assets(section_id)');
    const secRows = db.prepare('SELECT id, code FROM fleet_sections').all();
    const secByCode = new Map(secRows.map((r) => [r.code, r.id]));
    const fallbackId = secByCode.get('GENERAL_OTHER') || (secRows[0] && secRows[0].id) || null;

    if (fallbackId) {
      const hasCat = hasColumn(db, 'assets', 'category');
      const unmapped = db.prepare(`
        SELECT id, code, ec_code, type, asset_class${hasCat ? ', category' : ''}
          FROM assets
         WHERE section_id IS NULL
      `).all();

      if (unmapped.length > 0) {
        const upd = db.prepare('UPDATE assets SET section_id = ? WHERE id = ? AND section_id IS NULL');
        const applyTx = db.transaction(() => {
          for (const a of unmapped) {
            const secCode = classifyAssetSectionCode(a);
            const secId = secByCode.get(secCode) || fallbackId;
            const info = upd.run(secId, a.id);
            if (info.changes > 0) result.backfilledAssets += info.changes;
          }
        });
        applyTx();
      }
    }
  }

  // Performance indexes for Cost Teardown monthly, yearly, and YoY queries
  const indexSpecs = [
    ['job_cards', ['asset_id', 'status', 'completed_at', 'requested_at'],
      'CREATE INDEX IF NOT EXISTS idx_ct_jc_asset_dates ON job_cards(asset_id, status, completed_at, requested_at)'],
    ['job_labour', ['job_id', 'work_date'],
      'CREATE INDEX IF NOT EXISTS idx_ct_jl_job_date ON job_labour(job_id, work_date)'],
    ['issues', ['asset_id', 'issue_date', 'voided', 'job_id'],
      'CREATE INDEX IF NOT EXISTS idx_ct_issues_asset_date ON issues(asset_id, issue_date, voided, job_id)'],
    ['stock_ledger', ['asset_id', 'kind', 'txn_date', 'voided'],
      'CREATE INDEX IF NOT EXISTS idx_ct_sl_asset_date ON stock_ledger(asset_id, kind, txn_date, voided)'],
    ['general_item_txns', ['asset_id', 'txn_type', 'txn_date'],
      'CREATE INDEX IF NOT EXISTS idx_ct_git_asset_date ON general_item_txns(asset_id, txn_type, txn_date)'],
    ['service_jobs', ['asset_id', 'service_date'],
      'CREATE INDEX IF NOT EXISTS idx_ct_sj_asset_date ON service_jobs(asset_id, service_date)'],
    ['tyre_battery_issues', ['asset_id', 'issue_date', 'kind'],
      'CREATE INDEX IF NOT EXISTS idx_ct_tbi_asset_date ON tyre_battery_issues(asset_id, issue_date, kind)'],
    ['fuel_issues', ['asset_id', 'issue_date', 'is_voided', 'voided'],
      'CREATE INDEX IF NOT EXISTS idx_ct_fi_asset_date ON fuel_issues(asset_id, issue_date, is_voided, voided)'],
    ['fleet_bills', ['period_key', 'asset_id', 'status'],
      'CREATE INDEX IF NOT EXISTS idx_ct_fb_period_asset ON fleet_bills(period_key, asset_id, status)'],
    ['fleet_bills', ['year', 'month', 'status', 'asset_id'],
      'CREATE INDEX IF NOT EXISTS idx_ct_fb_ym_status ON fleet_bills(year, month, status, asset_id)'],
    ['vehicle_hiring_revenue', ['month', 'asset_id'],
      'CREATE INDEX IF NOT EXISTS idx_ct_vhr_month_asset ON vehicle_hiring_revenue(month, asset_id)'],
  ];

  for (const [tbl, cols, sql] of indexSpecs) {
    if (safeCreateIndex(db, tbl, cols, sql)) result.indexesCreated++;
  }

  return result;
}

module.exports = {
  runMigration,
  DEFAULT_SECTIONS,
  classifyAssetSectionCode,
};
