'use strict';

const RUNNING_CHARTS_DDL = `
CREATE TABLE IF NOT EXISTS standard_fuel_rates (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  fleet_kind      TEXT NOT NULL CHECK (fleet_kind IN ('VEHICLE', 'MACHINE')),
  type_name       TEXT NOT NULL,
  type_norm       TEXT NOT NULL,
  rule_operator   TEXT NOT NULL CHECK (rule_operator IN ('MIN_KM_PER_L', 'MAX_L_PER_HR', 'MAX_L_PER_DAY')),
  threshold_value REAL,
  unit            TEXT NOT NULL,
  prepared_by     TEXT,
  decided_by      TEXT,
  effective_from  TEXT NOT NULL DEFAULT '2026-10-01',
  active          INTEGER NOT NULL DEFAULT 1,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(fleet_kind, type_norm)
);

CREATE TABLE IF NOT EXISTS running_chart_imports (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id          INTEGER NOT NULL REFERENCES projects(id),
  year_month          TEXT NOT NULL,
  sheet_kind          TEXT NOT NULL CHECK (sheet_kind IN ('COMPANY_MACHINE', 'HIRE_VEHICLE', 'MIXED')),
  filename            TEXT NOT NULL,
  file_sha256         TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'COMMITTED' CHECK (status IN ('PREVIEW', 'COMMITTED', 'SUPERSEDED')),
  summary_totals_json TEXT,
  reconciliation_json TEXT,
  notes               TEXT,
  imported_by         INTEGER REFERENCES users(id),
  imported_at         TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_rc_imports_proj_ym ON running_chart_imports(project_id, year_month, sheet_kind, status);
CREATE INDEX IF NOT EXISTS idx_rc_imports_sha ON running_chart_imports(file_sha256);

CREATE TABLE IF NOT EXISTS running_chart_entries (
  id                     INTEGER PRIMARY KEY AUTOINCREMENT,
  import_id              INTEGER NOT NULL REFERENCES running_chart_imports(id) ON DELETE CASCADE,
  project_id             INTEGER NOT NULL REFERENCES projects(id),
  asset_id               INTEGER REFERENCES assets(id),
  raw_vehicle_label      TEXT NOT NULL,
  sheet_vehicle_type     TEXT,
  ownership_tag          TEXT CHECK (ownership_tag IN ('COMPANY', 'HIRE')),
  year_month             TEXT NOT NULL,
  entry_date             TEXT NOT NULL,
  ref_no                 INTEGER,
  r_chart_no             TEXT,
  run_status             TEXT NOT NULL DEFAULT 'RUNNING',
  start_meter            REAL,
  end_meter              REAL,
  worked_units           REAL,
  unit_type              TEXT NOT NULL CHECK (unit_type IN ('KM', 'HOURS')),
  start_time_raw         TEXT,
  end_time_raw           TEXT,
  clock_hours            REAL,
  normalized_clock_hours REAL,
  fuel_issue_meter       REAL,
  fuel_litres            REAL NOT NULL DEFAULT 0,
  fuel_rate              REAL,
  oil_15w40_l            REAL NOT NULL DEFAULT 0,
  oil_ds40_l             REAL NOT NULL DEFAULT 0,
  oil_hydraulic_l        REAL NOT NULL DEFAULT 0,
  oil_gear_l             REAL NOT NULL DEFAULT 0,
  adblue_l               REAL NOT NULL DEFAULT 0,
  oil_diff_l             REAL NOT NULL DEFAULT 0,
  grease_kg              REAL NOT NULL DEFAULT 0,
  remarks                TEXT,
  service_meter_hint     REAL,
  flags_json             TEXT,
  corrected_start_meter  REAL,
  corrected_end_meter    REAL,
  corrected_worked_units REAL,
  corrected_clock_hours  REAL,
  correction_note        TEXT,
  corrected_by           INTEGER REFERENCES users(id),
  corrected_at           TEXT,
  import_key             TEXT NOT NULL,
  created_at             TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at             TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(import_id, import_key)
);

CREATE INDEX IF NOT EXISTS idx_rc_entries_proj_ym ON running_chart_entries(project_id, year_month);
CREATE INDEX IF NOT EXISTS idx_rc_entries_asset_date ON running_chart_entries(asset_id, entry_date);
CREATE INDEX IF NOT EXISTS idx_rc_entries_chart_no ON running_chart_entries(r_chart_no);
CREATE INDEX IF NOT EXISTS idx_rc_entries_import_key ON running_chart_entries(import_key);

CREATE TABLE IF NOT EXISTS running_chart_monthly_summaries (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  import_id             INTEGER NOT NULL REFERENCES running_chart_imports(id) ON DELETE CASCADE,
  project_id            INTEGER NOT NULL REFERENCES projects(id),
  asset_id              INTEGER REFERENCES assets(id),
  raw_vehicle_label     TEXT NOT NULL,
  sheet_vehicle_type    TEXT,
  ownership_tag         TEXT CHECK (ownership_tag IN ('COMPANY', 'HIRE')),
  year_month            TEXT NOT NULL,
  sheet_kind            TEXT NOT NULL CHECK (sheet_kind IN ('COMPANY_MACHINE', 'HIRE_VEHICLE', 'MIXED')),
  working_days          REAL,
  sheet_worked_units    REAL,
  sheet_clock_hours     REAL,
  sheet_fuel_litres     REAL,
  sheet_consumption     REAL,
  hire_rate_hour        REAL,
  hire_rate_day         REAL,
  hire_amount           REAL,
  fuel_rate             REAL,
  fuel_cost             REAL,
  total_amount          REAL,
  driver_name           TEXT,
  oil_15w40_l           REAL NOT NULL DEFAULT 0,
  oil_ds40_l            REAL NOT NULL DEFAULT 0,
  oil_hydraulic_l       REAL NOT NULL DEFAULT 0,
  oil_gear_l            REAL NOT NULL DEFAULT 0,
  adblue_l              REAL NOT NULL DEFAULT 0,
  oil_diff_l            REAL NOT NULL DEFAULT 0,
  grease_kg             REAL NOT NULL DEFAULT 0,
  computed_worked_units REAL,
  coherent_worked_units REAL,
  computed_clock_hours  REAL,
  computed_fuel_litres  REAL,
  variance_notes_json   TEXT,
  standard_rate_status  TEXT NOT NULL DEFAULT 'NO_STANDARD',
  created_at            TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(import_id, sheet_kind, raw_vehicle_label)
);

CREATE INDEX IF NOT EXISTS idx_rc_summaries_proj_ym ON running_chart_monthly_summaries(project_id, year_month, sheet_kind);
CREATE INDEX IF NOT EXISTS idx_rc_summaries_asset ON running_chart_monthly_summaries(asset_id, year_month);
`;

function normTypeName(name) {
  return String(name || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim();
}

const PREPARED_BY = 'Mr.M.R.Wasantha (Internal Auditor)';
const DECIDED_BY = 'Mr.Sameera (Mechanical Engineer)';

const SEED_STANDARD_RATES = [
  ['VEHICLE', '5 CUB TIPPER(10 WHEEL)( DISTANCE TRAVEL)', 'MIN_KM_PER_L', 3, 'KM/L'],
  ['VEHICLE', '5 CUB TIPPER(10 WHEEL)(SHORT DISTANCE)', 'MIN_KM_PER_L', 2, 'KM/L'],
  ['VEHICLE', '3 CUBE- 4 CUBE  TIPPERS', 'MIN_KM_PER_L', 3.5, 'KM/L'],
  ['VEHICLE', '2 CUB TIPPER', 'MIN_KM_PER_L', 5, 'KM/L'],
  ['VEHICLE', '1 CUBE TIPPER', 'MIN_KM_PER_L', 5, 'KM/L'],
  ['VEHICLE', 'BITUMEN DISTRIBUITORS', 'MIN_KM_PER_L', 6, 'KM/L'],
  ['VEHICLE', 'DIESEL BOUSER (single cab)', 'MIN_KM_PER_L', 6, 'KM/L'],
  ['VEHICLE', 'BED-LAYLAND- LM 5566', 'MIN_KM_PER_L', 3, 'KM/L'],
  ['VEHICLE', 'BED-LY-1614 AND OTHER BEDS', 'MIN_KM_PER_L', 2.5, 'KM/L'],
  ['VEHICLE', 'TRUCK MIXTURE', 'MIN_KM_PER_L', 3, 'KM/L'],
  ['VEHICLE', 'DEMO BATTA', 'MIN_KM_PER_L', 10, 'KM/L'],
  ['VEHICLE', 'CREW CAB (PA NUMBERS)', 'MIN_KM_PER_L', 12, 'KM/L'],
  ['VEHICLE', 'CREW CAB(PA  JMC)', 'MIN_KM_PER_L', 14, 'KM/L'],
  ['VEHICLE', 'CREW CAB (40- ....)', 'MIN_KM_PER_L', 10, 'KM/L'],
  ['VEHICLE', 'CREW CAB( DOUBLE WHEEL)', 'MIN_KM_PER_L', 8, 'KM/L'],
  ['VEHICLE', 'DOUBLE CAB', 'MIN_KM_PER_L', 10, 'KM/L'],
  ['VEHICLE', 'SINGLE CAB (BOLERO)', 'MIN_KM_PER_L', 12, 'KM/L'],
  ['VEHICLE', 'SINGLE CAB (TATA)', 'MIN_KM_PER_L', 12, 'KM/L'],
  ['VEHICLE', 'VAN (51-7158)', 'MIN_KM_PER_L', 12, 'KM/L'],
  ['MACHINE', 'TRACTOR', 'MAX_L_PER_DAY', 5, 'L/DAY'],
  ['MACHINE', 'LODER', 'MAX_L_PER_HR', 7, 'L/Hr'],
  ['MACHINE', 'MOTOR GRADER (230)', 'MAX_L_PER_HR', 6, 'L/Hr'],
  ['MACHINE', 'MOTOR GRADER(330)', 'MAX_L_PER_HR', 8, 'L/Hr'],
  ['MACHINE', 'BOB CAT(130/450)', 'MAX_L_PER_HR', 5, 'L/Hr'],
  ['MACHINE', '4 TON /5 TON ROLLER (NORMAL)', 'MAX_L_PER_HR', 4, 'L/Hr'],
  ['MACHINE', '4TON /5 TON ROLLER (DYNAPAC))', 'MAX_L_PER_HR', 3.5, 'L/Hr'],
  ['MACHINE', '8 TON ROLLERS(CAT)', 'MAX_L_PER_HR', 6, 'L/Hr'],
  ['MACHINE', '10 TON ROLLER(DOUBLE DRUM)', 'MAX_L_PER_HR', 8, 'L/Hr'],
  ['MACHINE', '10 TON ROLLERS(VOLVO)(SINGLE DRUM)', 'MAX_L_PER_HR', 10, 'L/Hr'],
  ['MACHINE', 'JCB(OLD)', 'MAX_L_PER_HR', 4.5, 'L/Hr'],
  ['MACHINE', 'JCB( NEW) (FULL AC))', 'MAX_L_PER_HR', 6, 'L/Hr'],
  ['MACHINE', 'CAR MIXTURE', 'MAX_L_PER_HR', 7, 'L/Hr'],
  ['MACHINE', 'EXCAVATOR-40', 'MAX_L_PER_HR', 3, 'L/Hr'],
  ['MACHINE', 'EXCAVATOR-60', 'MAX_L_PER_HR', 5, 'L/Hr'],
  ['MACHINE', 'EXCAVATOR-100/120', 'MAX_L_PER_HR', 6, 'L/Hr'],
  ['MACHINE', 'EXCAVATOR-200/220', 'MAX_L_PER_HR', 10, 'L/Hr'],
  ['MACHINE', 'EXCAVATOR-330', 'MAX_L_PER_HR', 16, 'L/Hr'],
  ['MACHINE', 'CREAN', 'MAX_L_PER_HR', null, 'L/Hr'],
  ['MACHINE', 'GENERATOR 500 KV', 'MAX_L_PER_HR', 30, 'L/Hr'],
  ['MACHINE', 'GENERATOR 200-400  KV', 'MAX_L_PER_HR', 22, 'L/Hr'],
  ['MACHINE', 'GENERATOR 75KV', 'MAX_L_PER_HR', 3.5, 'L/Hr'],
  ['MACHINE', 'GENERATOR 40-60 KV', 'MAX_L_PER_HR', 3, 'L/Hr'],
  ['MACHINE', 'GENERATOR 20-25 KV', 'MAX_L_PER_HR', 2, 'L/Hr'],
].map(([fleet_kind, type_name, rule_operator, threshold_value, unit]) => ({
  fleet_kind,
  type_name,
  type_norm: normTypeName(type_name),
  rule_operator,
  threshold_value,
  unit,
  prepared_by: PREPARED_BY,
  decided_by: DECIDED_BY,
}));

const ROLE_SECTION_DEFAULTS = {
  storekeeper: 'view',
  main_storekeeper: 'view',
  fabrication_officer: 'none',
  site_storekeeper: 'add',
  transport_manager: 'full',
  assistant_transport_manager: 'edit',
  transport_assistant_manager: 'edit',
  transport_assistant: 'edit',
  operational_manager: 'full',
  manager: 'full',
  workshop: 'edit',
  fuel_officer: 'edit',
  pump_operator: 'none',
  fuel_requester: 'none',
  accountant: 'view',
  hydraulic_cashier: 'none',
  hydraulic_ho_accounts: 'none',
  hydraulic_ws_accounts: 'none',
  hydraulic_executive: 'none',
  purchase_head_office: 'none',
  purchase_local: 'none',
  viewer: 'view',
  engineer: 'view',
  assistant_engineer: 'view',
};

const ROLE_CAP_DEFAULTS = {
  'fuel.readings.record': [
    'operational_manager', 'manager', 'transport_manager', 'assistant_transport_manager',
    'transport_assistant_manager', 'transport_assistant', 'workshop', 'site_storekeeper',
    'storekeeper', 'fuel_officer',
  ],
  'running_charts.view': [
    'operational_manager', 'manager', 'transport_manager', 'assistant_transport_manager',
    'transport_assistant_manager', 'transport_assistant', 'workshop', 'fuel_officer',
    'site_storekeeper', 'storekeeper', 'main_storekeeper', 'engineer', 'assistant_engineer',
    'viewer', 'accountant',
  ],
  'running_charts.import': [
    'operational_manager', 'manager', 'transport_manager', 'assistant_transport_manager',
    'transport_assistant_manager', 'transport_assistant', 'workshop', 'fuel_officer',
    'site_storekeeper',
  ],
  'running_charts.correct': [
    'operational_manager', 'manager', 'transport_manager', 'assistant_transport_manager',
    'transport_assistant_manager', 'transport_assistant', 'workshop', 'fuel_officer',
  ],
  'running_charts.verify': [
    'operational_manager', 'manager', 'transport_manager',
  ],
  'running_charts.export': [
    'operational_manager', 'manager', 'transport_manager', 'assistant_transport_manager',
    'transport_assistant_manager', 'transport_assistant', 'workshop', 'fuel_officer',
    'site_storekeeper', 'storekeeper', 'main_storekeeper', 'engineer', 'assistant_engineer',
    'viewer', 'accountant',
  ],
};

function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

/**
 * Migration 089: Running Charts (CEP-03F / Multi-Site) tables, Standard Fuel Rates seed,
 * asset running_km / meter_updated_at columns, and idempotent RBAC defaults.
 */
function runMigration(targetDb) {
  if (!targetDb || typeof targetDb.exec !== 'function') {
    throw new Error('089_running_charts_and_meters.runMigration requires a SQLite db handle');
  }

  targetDb.exec(RUNNING_CHARTS_DDL);

  let colsAdded = 0;
  if (hasTable(targetDb, 'assets')) {
    const assetCols = new Set(targetDb.prepare('PRAGMA table_info(assets)').all().map((c) => c.name));
    if (!assetCols.has('running_km')) {
      targetDb.exec('ALTER TABLE assets ADD COLUMN running_km REAL');
      colsAdded++;
    }
    if (!assetCols.has('meter_updated_at')) {
      targetDb.exec('ALTER TABLE assets ADD COLUMN meter_updated_at TEXT');
      colsAdded++;
    }
  }

  let ratesSeeded = 0;
  const insertRate = targetDb.prepare(`
    INSERT OR IGNORE INTO standard_fuel_rates
      (fleet_kind, type_name, type_norm, rule_operator, threshold_value, unit, prepared_by, decided_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const r of SEED_STANDARD_RATES) {
    const res = insertRate.run(
      r.fleet_kind,
      r.type_name,
      r.type_norm,
      r.rule_operator,
      r.threshold_value,
      r.unit,
      r.prepared_by,
      r.decided_by
    );
    ratesSeeded += res.changes || 0;
  }

  const hasRoles = hasTable(targetDb, 'roles');
  const hasSettings = hasTable(targetDb, 'settings');
  const alreadyDone = hasSettings
    ? targetDb.prepare("SELECT value FROM settings WHERE key = 'migration_089_done'").get()
    : null;

  let permsSeeded = 0;
  if (hasRoles && !alreadyDone) {
    if (hasTable(targetDb, 'role_permissions')) {
      const insertPerm = targetDb.prepare(`
        INSERT OR IGNORE INTO role_permissions (role, module, level)
        VALUES (?, 'running_charts', ?)
      `);
      for (const [role, level] of Object.entries(ROLE_SECTION_DEFAULTS)) {
        permsSeeded += insertPerm.run(role, level).changes || 0;
      }
      permsSeeded += targetDb.prepare(`
        UPDATE role_permissions
           SET level = 'edit'
         WHERE module = 'fuel_readings'
           AND role IN ('assistant_transport_manager', 'transport_assistant_manager', 'transport_assistant')
           AND level IN ('none', 'view')
      `).run().changes || 0;
    }

    if (hasTable(targetDb, 'role_capabilities')) {
      const allRoles = Object.keys(ROLE_SECTION_DEFAULTS);
      const insertCap = targetDb.prepare(`
        INSERT OR IGNORE INTO role_capabilities (role, capability, granted, updated_at)
        VALUES (?, ?, ?, datetime('now'))
      `);
      const upgradeCap = targetDb.prepare(`
        UPDATE role_capabilities SET granted = 1, updated_at = datetime('now')
         WHERE role = ? AND capability = ? AND granted = 0
      `);
      for (const [cap, grantedRoles] of Object.entries(ROLE_CAP_DEFAULTS)) {
        const allowSet = new Set(grantedRoles);
        for (const role of allRoles) {
          permsSeeded += insertCap.run(role, cap, allowSet.has(role) ? 1 : 0).changes || 0;
          if (cap === 'fuel.readings.record' && allowSet.has(role)) {
            permsSeeded += upgradeCap.run(role, cap).changes || 0;
          }
        }
      }
    }

    if (hasSettings) {
      targetDb.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('migration_089_done', '1')").run();
    }
  }

  return { colsAdded, ratesSeeded, permsSeeded };
}

module.exports = {
  runMigration,
  SEED_STANDARD_RATES,
  normTypeName,
};
