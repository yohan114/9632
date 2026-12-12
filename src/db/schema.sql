-- ===========================================================================
-- WorkshopOne — unified schema
-- Edward & Christie (Pvt) Ltd — Central Work Shop, Badalgama
--
-- One database. The ASSET is the master key, the JOB CARD is the hub, every
-- part / litre / battery / labour-hour rolls up to COST.
--
-- Portability: standard SQL types only (no SQLite-only tricks) so the schema
-- ports cleanly to PostgreSQL. Dates are ISO-8601 TEXT. Money is REAL.
-- Normalisation of asset codes is done in app logic (lib/aliases), not via
-- SQLite-specific generated columns.
-- ===========================================================================

PRAGMA foreign_keys = ON;

-- ---------------------------------------------------------------------------
-- MASTER & REFERENCE
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS projects (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  code          TEXT UNIQUE,                 -- CEP-03, etc.
  name          TEXT NOT NULL,               -- "Iginimitiya Project"
  location      TEXT,
  name_norm     TEXT,                        -- normalised name for resolving project references
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sites (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id    INTEGER REFERENCES projects(id),
  name          TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- The canonical fleet register: one row per physical vehicle / machine.
CREATE TABLE IF NOT EXISTS assets (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  code               TEXT NOT NULL,          -- canonical, e.g. 28-4314
  code_norm          TEXT NOT NULL UNIQUE,   -- 284314 (uppercase, symbols stripped)
  registration       TEXT,
  ec_code            TEXT,
  brand              TEXT,
  type               TEXT,
  model_no           TEXT,
  capacity           TEXT,
  yom                TEXT,                    -- year of manufacture
  serial_no          TEXT,
  chassis_no         TEXT,
  engine_no          TEXT,
  asset_class        TEXT NOT NULL DEFAULT 'vehicle'
                       CHECK (asset_class IN ('plant','vehicle','generator','tool','machine','other')),
  home_project_id    INTEGER REFERENCES projects(id),
  current_project_id INTEGER REFERENCES projects(id),
  status             TEXT NOT NULL DEFAULT 'active'
                       CHECK (status IN ('active','idle','under_repair','decommissioned')),
  running_hours      REAL,                    -- for service-interval reminders
  running_km         REAL,                    -- vehicle odometer snapshot in km
  meter_updated_at   TEXT,                    -- latest synced meter reading timestamp
  in_register        INTEGER NOT NULL DEFAULT 0, -- 1 = from the fleet register; 0 = seen only in Stores/Jobs (review)
  legacy_fleet_id    INTEGER,                 -- source fleet_assets.id (old->new id map)
  notes              TEXT,
  created_at         TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at         TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_assets_code_norm ON assets(code_norm);
CREATE INDEX IF NOT EXISTS idx_assets_current_project ON assets(current_project_id);

-- The learning resolver: any raw text -> one asset. Unresolved rows are queued.
CREATE TABLE IF NOT EXISTS asset_aliases (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  raw_text     TEXT NOT NULL,
  raw_norm     TEXT NOT NULL,                 -- normalised form of raw_text
  asset_id     INTEGER REFERENCES assets(id) ON DELETE SET NULL,
  resolved     INTEGER NOT NULL DEFAULT 0,    -- 0 = pending human link
  hit_count    INTEGER NOT NULL DEFAULT 0,
  source       TEXT,                          -- which module/import created it
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (raw_norm)
);
CREATE INDEX IF NOT EXISTS idx_aliases_asset ON asset_aliases(asset_id);
CREATE INDEX IF NOT EXISTS idx_aliases_resolved ON asset_aliases(resolved);

-- ---------------------------------------------------------------------------
-- USERS, ROLES, SESSIONS, AUDIT
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS users (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  username             TEXT NOT NULL UNIQUE,
  password_hash        TEXT NOT NULL,
  full_name            TEXT,
  active               INTEGER NOT NULL DEFAULT 1,
  must_change_password INTEGER NOT NULL DEFAULT 0,  -- force a change on first login
  created_at           TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS roles (
  id    INTEGER PRIMARY KEY AUTOINCREMENT,
  name  TEXT NOT NULL UNIQUE,
  label TEXT
);

CREATE TABLE IF NOT EXISTS user_roles (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_id INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, role_id)
);

CREATE TABLE IF NOT EXISTS sessions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token       TEXT NOT NULL UNIQUE,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at  TEXT NOT NULL,
  ip          TEXT,
  user_agent  TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token);

CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     INTEGER REFERENCES users(id),
  entity      TEXT NOT NULL,                  -- 'job_card', 'asset', 'grn', ...
  entity_id   INTEGER,
  action      TEXT NOT NULL,                  -- 'create','update','delete','transition',...
  before_json TEXT,
  after_json  TEXT,
  reason      TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log(entity, entity_id);

CREATE TABLE IF NOT EXISTS stand_in_delegations (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  granter_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  stand_in_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  start_date      TEXT NOT NULL,          -- YYYY-MM-DD
  end_date        TEXT NOT NULL,          -- YYYY-MM-DD
  reason          TEXT NOT NULL,
  active          INTEGER NOT NULL DEFAULT 1,
  created_by      INTEGER NOT NULL REFERENCES users(id),
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  revoked_at      TEXT,
  revoked_by      INTEGER REFERENCES users(id),
  revoked_reason  TEXT
);
CREATE INDEX IF NOT EXISTS idx_delegations_stand_in ON stand_in_delegations(stand_in_id, active, start_date, end_date);
CREATE INDEX IF NOT EXISTS idx_delegations_granter ON stand_in_delegations(granter_id, active);

-- ---------------------------------------------------------------------------
-- STORES & INVENTORY  (MRN -> GRN -> Issue -> MTN + general items)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS store_items (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT NOT NULL,
  part_number  TEXT,
  category     TEXT,
  unit         TEXT DEFAULT 'nos',
  rack         TEXT,
  min_stock    REAL DEFAULT 0,
  is_general   INTEGER NOT NULL DEFAULT 0,    -- general consumable with running balance
  balance      REAL DEFAULT 0,                -- running balance for general items
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_store_items_part ON store_items(part_number);

-- Material Request Note (header)
CREATE TABLE IF NOT EXISTS mrn (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  mrn_no        TEXT NOT NULL UNIQUE,         -- continues existing seq (~167xxx)
  req_date      TEXT NOT NULL DEFAULT (date('now')),
  asset_id      INTEGER REFERENCES assets(id),
  project_id    INTEGER REFERENCES projects(id),
  job_id        INTEGER REFERENCES job_cards(id),
  purpose       TEXT,
  requested_by  TEXT,
  chain_no      TEXT,
  status        TEXT NOT NULL DEFAULT 'open'
                  CHECK (status IN ('open','partially_received','received','cancelled','closed')),
  closed_by     TEXT,
  closed_at     TEXT,
  closure_notes TEXT,
  site_authority_status TEXT NOT NULL DEFAULT 'approved'
                  CHECK (site_authority_status IN ('pending', 'approved', 'rejected')),
  site_authority_user_id INTEGER REFERENCES users(id),
  site_authority_at TEXT,
  site_authority_notes TEXT,
  parent_mrn_id INTEGER REFERENCES mrn(id),
  replenishment_type TEXT,
  from_store_location_id INTEGER REFERENCES store_locations(id),
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_mrn_asset ON mrn(asset_id);
CREATE INDEX IF NOT EXISTS idx_mrn_job ON mrn(job_id);

CREATE TABLE IF NOT EXISTS mrn_lines (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  mrn_id        INTEGER NOT NULL REFERENCES mrn(id) ON DELETE CASCADE,
  store_item_id INTEGER REFERENCES store_items(id),
  description   TEXT NOT NULL,
  qty           REAL NOT NULL DEFAULT 0,
  unit          TEXT DEFAULT 'nos',
  qty_received  REAL NOT NULL DEFAULT 0,
  qty_approved  REAL NOT NULL DEFAULT 0,
  qty_sent      REAL NOT NULL DEFAULT 0,
  qty_issued    REAL NOT NULL DEFAULT 0,
  qty_short     REAL NOT NULL DEFAULT 0,
  qty_outstanding REAL NOT NULL DEFAULT 0,
  local_issue_qty REAL NOT NULL DEFAULT 0,
  parent_mrn_line_id INTEGER REFERENCES mrn_lines(id),
  child_mrn_id  INTEGER REFERENCES mrn(id),
  child_mrn_line_id INTEGER REFERENCES mrn_lines(id),
  discrepancy_reason TEXT,
  is_cancelled  INTEGER DEFAULT 0,
  cancellation_reason TEXT,
  cancelled_by  TEXT,
  cancelled_at  TEXT,
  supply_route  TEXT DEFAULT 'main_store',   -- main_store | head_office | local_purchase | direct_delivery
  auto_mtn_id   INTEGER REFERENCES mtn(id),
  source_store_location_id INTEGER REFERENCES store_locations(id),
  route_assigned_by TEXT,
  route_assigned_at TEXT,
  route_assigned_reason TEXT,
  legacy_item_id INTEGER,                    -- source items.id (bridges receipts.itemId -> GRN)
  buying_priority TEXT DEFAULT 'P3_ROUTINE', -- P1_CRITICAL | P2_URGENT | P3_ROUTINE | P4_LOW
  priority_note   TEXT,
  priority_updated_at TEXT,
  priority_updated_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_mrn_lines_mrn ON mrn_lines(mrn_id);

CREATE TABLE IF NOT EXISTS mrn_line_priority_history (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  mrn_line_id   INTEGER NOT NULL REFERENCES mrn_lines(id) ON DELETE CASCADE,
  old_priority  TEXT,
  new_priority  TEXT NOT NULL,
  note          TEXT,
  changed_by    TEXT NOT NULL,
  changed_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_mrn_line_pri_hist ON mrn_line_priority_history(mrn_line_id);

-- Goods Received Note Vouchers (Doc. No. EC1.ST.FO.2:5:21.12)
CREATE TABLE IF NOT EXISTS grn_vouchers (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  grn_no           TEXT NOT NULL UNIQUE,
  chain_no         TEXT,
  received_date    TEXT NOT NULL DEFAULT (date('now')),
  supplier         TEXT,
  project_site     TEXT,
  po_no            TEXT,
  invoice_no       TEXT,
  delivery_note_no TEXT,
  bin_card_page    TEXT,
  prepared_by      TEXT,
  prepared_sig     TEXT,
  prepared_at      TEXT,
  prepared_designation TEXT,
  approved_by      TEXT,
  approved_sig     TEXT,
  approved_at      TEXT,
  approved_designation TEXT,
  status           TEXT NOT NULL DEFAULT 'pending_approval',
  rejection_reason TEXT,
  created_at       TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_grn_vouchers_no ON grn_vouchers(grn_no);

CREATE TABLE IF NOT EXISTS grn_approvals (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  voucher_id  INTEGER NOT NULL,
  stage       TEXT NOT NULL,          -- 'prepare' | 'approve'
  role        TEXT,
  approver_id INTEGER REFERENCES users(id),
  signed_name TEXT,
  signature   TEXT,
  decision    TEXT NOT NULL,          -- 'approved' | 'rejected'
  reason      TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_grn_approvals_voucher ON grn_approvals(voucher_id);

-- Goods Received Note — priced delivery against an MRN line.
CREATE TABLE IF NOT EXISTS grn (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  voucher_id     INTEGER REFERENCES grn_vouchers(id),
  grn_no         TEXT,
  chain_no       TEXT,
  mrn_id         INTEGER REFERENCES mrn(id),
  mrn_line_id    INTEGER REFERENCES mrn_lines(id),
  store_item_id  INTEGER REFERENCES store_items(id),
  description    TEXT,
  qty            REAL NOT NULL DEFAULT 0,
  unit           TEXT DEFAULT 'nos',
  unit_price     REAL,                        -- NULL = awaiting price (blocks job closure)
  supplier       TEXT,
  invoice_no     TEXT,
  invoice_date   TEXT,
  delivery_date  TEXT,
  po_no          TEXT,
  delivery_note_no TEXT,
  bin_card_page  TEXT,
  prepared_by    TEXT,
  prepared_sig   TEXT,
  prepared_at    TEXT,
  approved_by    TEXT,
  approved_sig   TEXT,
  approved_at    TEXT,
  status         TEXT DEFAULT 'received',
  project_site   TEXT,
  purchase_source TEXT,                       -- raw value (real data has 4 clean values + combos)
  purchase_source_norm TEXT,                  -- normalised bucket for cost-by-source reporting
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_grn_mrn ON grn(mrn_id);
-- Receipts are looked up per REQUEST LINE all over the stores views (search, pending, the
-- receive/price workspace, the job report). Without this each lookup scans the whole GRN
-- table, which made the Stores search take seconds.
CREATE INDEX IF NOT EXISTS idx_grn_line ON grn(mrn_line_id);
CREATE INDEX IF NOT EXISTS idx_grn_unpriced ON grn(mrn_line_id) WHERE unit_price IS NULL;
-- "The last price paid" for an item or a description (approval limits' MRN estimate, item search).
CREATE INDEX IF NOT EXISTS idx_grn_item ON grn(store_item_id, id);
CREATE INDEX IF NOT EXISTS idx_grn_desc ON grn(LOWER(TRIM(description)));
CREATE INDEX IF NOT EXISTS idx_mrn_lines_legacy ON mrn_lines(legacy_item_id);
CREATE INDEX IF NOT EXISTS idx_mrn_job ON mrn(job_id);
-- idx_jp_line / idx_dw_date live with job_parts and job_daily_work further down: this file is
-- executed top to bottom against an empty database, so an index cannot precede its table.

-- ---------------------------------------------------------------------------
-- Unified stock movements — one row per physical movement, whichever inventory
-- section it belongs to (oil / filter / battery / tyre / general).
--
-- Receiving a GRN was never adding to stock: 3,837 receipts existed and stock only
-- ever went down. This table is the single place a movement is recorded, so every
-- section can answer the same four questions: on order, received, issued, balance.
--
-- `source_table` + `source_id` point back at the record that caused the movement
-- (grn / issues / general_item_txns / stock_ledger / tyre_battery_issues …) so a
-- rebuild is idempotent — a movement is only ever written once per source row.
CREATE TABLE IF NOT EXISTS stock_moves (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  section       TEXT NOT NULL,              -- oil | filter | battery | tyre | general
  kind          TEXT NOT NULL,              -- in | out | opening | adjust
  item_key      TEXT NOT NULL,              -- normalised item identity within the section
  item_name     TEXT,                       -- readable description as recorded
  qty           REAL NOT NULL DEFAULT 0,    -- always positive; `kind` gives the direction
  unit_price    REAL,
  txn_date      TEXT,
  asset_id      INTEGER REFERENCES assets(id),
  job_id        INTEGER REFERENCES job_cards(id),
  mrn_line_id   INTEGER REFERENCES mrn_lines(id),
  store_item_id INTEGER REFERENCES store_items(id),
  ref           TEXT,                       -- MRN/GRN/MTN number, service job no, etc.
  note          TEXT,
  source_table  TEXT NOT NULL,
  source_id     INTEGER NOT NULL,
  -- 1 = counts toward the balance. Movements from before a section's cut-over are kept at 0:
  -- they stay fully visible as history without dragging the balance negative.
  grn_id        INTEGER REFERENCES grn(id),
  store_id      INTEGER REFERENCES workshops(id),
  physical_store_id INTEGER REFERENCES store_locations(id),
  counts        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  -- item_key is part of the key because ONE source row can move TWO DIFFERENT items: a service
  -- line that reads "JS-1030 & 278 607 989 916" fits two filters. Without it the second movement
  -- collided with the first and INSERT OR IGNORE dropped it in silence. A rebuild stays
  -- idempotent — the same source row always produces the same (source, kind, item) tuples.
  UNIQUE (source_table, source_id, kind, item_key)
);
CREATE INDEX IF NOT EXISTS idx_sm_section ON stock_moves(section, item_key);
CREATE INDEX IF NOT EXISTS idx_sm_date ON stock_moves(txn_date);
CREATE INDEX IF NOT EXISTS idx_sm_asset ON stock_moves(asset_id);
CREATE INDEX IF NOT EXISTS idx_sm_kind ON stock_moves(section, kind);
-- "How much of this delivery has already gone out" — asked once per row by the received-stock
-- panel in the issue form, so without this it re-scans the whole ledger per line.
CREATE INDEX IF NOT EXISTS idx_sm_mrn_line ON stock_moves(mrn_line_id);

-- Where each section's balance starts counting. Sections whose purchase history was
-- never captured in stores (filters, batteries) open from a cut-over date instead of
-- replaying history, which would otherwise show a large negative balance.
-- Every issuable item across all five sections, each with ONE unique code.
-- The row points back at whatever table owns it (products / store_items / filter_prices /
-- tyre_battery_prices) so the source systems keep working untouched and can be re-imported.
-- General stock keeps the codes it already has (ELE-0057, GEN-0245 — 1,874 of them, no
-- duplicates); the other sections get OIL- / FIL- / BAT- / TYR- prefixes on the same pattern.
CREATE TABLE IF NOT EXISTS stock_items (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  code         TEXT NOT NULL UNIQUE,       -- OIL-0001 | FIL-0001 | BAT-0001 | TYR-0001 | ELE-0057
  section      TEXT NOT NULL,              -- oil | filter | battery | tyre | general
  name         TEXT NOT NULL,
  part_no      TEXT,                       -- manufacturer / supplier number, when there is one
  item_key     TEXT NOT NULL,              -- ties the item to its stock_moves history
  unit         TEXT,
  unit_price   REAL,
  source_table TEXT NOT NULL,
  source_id    INTEGER,
  active       INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (section, item_key)
);
CREATE INDEX IF NOT EXISTS idx_si_section ON stock_items(section, active);
CREATE INDEX IF NOT EXISTS idx_si_name ON stock_items(name);
CREATE INDEX IF NOT EXISTS idx_si_part ON stock_items(part_no);

CREATE TABLE IF NOT EXISTS stock_opening (
  section    TEXT PRIMARY KEY,              -- oil | filter | battery | tyre | general
  mode       TEXT NOT NULL,                 -- history | cutover | count
  cutover    TEXT,                          -- YYYY-MM-DD when mode = cutover
  note       TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_grn_no ON grn(grn_no);

-- Material Issue Notes (Doc. No. EC1.ST.FO.04)
CREATE TABLE IF NOT EXISTS min_notes (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  min_no        TEXT NOT NULL UNIQUE,
  chain_no      TEXT,
  issue_date    TEXT NOT NULL DEFAULT (date('now')),
  project_id    INTEGER REFERENCES projects(id),
  asset_id      INTEGER REFERENCES assets(id),
  job_id        INTEGER REFERENCES job_cards(id),
  workshop_id   INTEGER REFERENCES workshops(id),
  purpose       TEXT,
  requested_by  TEXT,
  requested_sig TEXT,
  requested_at  TEXT,
  requested_designation TEXT,
  approved_by   TEXT,
  approved_sig  TEXT,
  approved_at   TEXT,
  approved_designation TEXT,
  received_by   TEXT,
  received_sig  TEXT,
  received_at   TEXT,
  received_designation TEXT,
  status        TEXT NOT NULL DEFAULT 'requested',
  rejection_reason TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_min_notes_no ON min_notes(min_no);
CREATE INDEX IF NOT EXISTS idx_min_notes_job ON min_notes(job_id);
CREATE INDEX IF NOT EXISTS idx_min_notes_asset ON min_notes(asset_id);

CREATE TABLE IF NOT EXISTS min_approvals (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  min_id      INTEGER NOT NULL,
  stage       TEXT NOT NULL,          -- 'request' | 'approve' | 'receive'
  role        TEXT,
  approver_id INTEGER REFERENCES users(id),
  signed_name TEXT,
  signature   TEXT,
  decision    TEXT NOT NULL,          -- 'approved' | 'rejected'
  reason      TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_min_approvals_min ON min_approvals(min_id);

-- Item / repair charge issued directly to an asset (Material Issue line).
CREATE TABLE IF NOT EXISTS issues (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  min_id        INTEGER REFERENCES min_notes(id),
  min_no        TEXT,
  chain_no      TEXT,
  asset_id      INTEGER REFERENCES assets(id),
  job_id        INTEGER REFERENCES job_cards(id),
  store_item_id INTEGER REFERENCES store_items(id),
  description   TEXT NOT NULL,
  qty           REAL NOT NULL DEFAULT 1,
  unit          TEXT DEFAULT 'nos',
  unit_price    REAL,                         -- NULL = awaiting price
  service_id    INTEGER REFERENCES service_jobs(id),
  issue_date    TEXT NOT NULL DEFAULT (date('now')),
  issued_by     TEXT,
  purpose       TEXT,
  mrn_line_id   INTEGER REFERENCES mrn_lines(id),
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_issues_asset ON issues(asset_id);
CREATE INDEX IF NOT EXISTS idx_issues_job ON issues(job_id);
-- idx_issues_min_id and idx_issues_min_no are NOT created here. min_id and min_no are columns the
-- MIN work added to `issues`, a table that already exists on any database built before it: the
-- CREATE TABLE above is then a no-op, the columns never appear, and indexing them here throws
-- "no such column: min_id" out of db.exec(schema) -- which is the very first thing migrate() does,
-- so the server will not start on an existing database at all. src/db/index.js adds the columns
-- with ensureColumn() and creates both indexes immediately after, which is the right order.
-- Anything indexing a column added to a pre-existing table belongs there, not here.

-- Material Transfer Note between locations / vehicles (Doc. No. EC1.ST.FO.05).
CREATE TABLE IF NOT EXISTS mtn (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  mtn_no         TEXT NOT NULL UNIQUE,        -- continues existing seq (~57xxx)
  chain_no       TEXT,
  mr_no          TEXT,                        -- Material Requisition reference
  txn_date       TEXT NOT NULL DEFAULT (date('now')),
  store_item_id  INTEGER REFERENCES store_items(id),
  description    TEXT,
  qty            REAL NOT NULL DEFAULT 0,
  from_location  TEXT,
  to_location    TEXT,
  from_asset_id  INTEGER REFERENCES assets(id),
  to_asset_id    INTEGER REFERENCES assets(id),
  transferred_by TEXT,
  received_by    TEXT,
  reason         TEXT,
  prepared_by    TEXT,
  prepared_sig   TEXT,
  prepared_at    TEXT,
  prepared_designation TEXT,
  approved_by    TEXT,
  approved_sig   TEXT,
  approved_at    TEXT,
  approved_designation TEXT,
  received_sig   TEXT,
  received_at    TEXT,
  received_designation TEXT,
  accepted_by    TEXT,
  accepted_sig   TEXT,
  accepted_at    TEXT,
  accepted_designation TEXT,
  from_store_location_id INTEGER REFERENCES store_locations(id),
  to_store_location_id   INTEGER REFERENCES store_locations(id),
  from_store_id  INTEGER REFERENCES workshops(id),
  to_store_id    INTEGER REFERENCES workshops(id),
  workshop_id    INTEGER REFERENCES workshops(id),
  status         TEXT DEFAULT 'draft',
  stock_synced_at TEXT,
  rejection_reason TEXT,
  mrn_id         INTEGER REFERENCES mrn(id),
  auto_generated INTEGER DEFAULT 0,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_mtn_no ON mtn(mtn_no);

CREATE TABLE IF NOT EXISTS mtn_approvals (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  mtn_id      INTEGER NOT NULL REFERENCES mtn(id) ON DELETE CASCADE,
  stage       TEXT NOT NULL,          -- 'prepare' | 'approve' | 'dispatch' | 'accept'
  role        TEXT,
  approver_id INTEGER REFERENCES users(id),
  signed_name TEXT,
  signature   TEXT,
  decision    TEXT NOT NULL,          -- 'approved' | 'rejected'
  reason      TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_mtn_approvals_mtn ON mtn_approvals(mtn_id);

-- The items on a transfer note. One note carries as many as the paper does; before this
-- existed the store faked it by suffixing the number (58631, 58631-2 … 58631-5 is ONE note
-- with five items), which is why 93 of the first 190 rows carry a -N.
--
-- from/to/reason repeat here because they genuinely vary line by line: transfer 64965 moved
-- three filters off three DIFFERENT machines to one mechanic, and 58605 carried a separate
-- invoice value per line. A line's own value wins; blank means "same as the note".
--
-- The mtn header keeps description/qty as a SUMMARY of these rows, maintained on write, so
-- everything that already reads a transfer as one line keeps working.
CREATE TABLE IF NOT EXISTS mtn_lines (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  mtn_id         INTEGER NOT NULL REFERENCES mtn(id) ON DELETE CASCADE,
  line_no        INTEGER NOT NULL DEFAULT 1,
  store_item_id  INTEGER REFERENCES store_items(id),
  description    TEXT,
  qty            REAL NOT NULL DEFAULT 0,
  qty_received   REAL,
  qty_short      REAL NOT NULL DEFAULT 0,
  discrepancy_reason TEXT,
  unit           TEXT,
  category       TEXT,
  category_id    INTEGER REFERENCES item_categories(id),
  from_location  TEXT,
  to_location    TEXT,
  from_asset_id  INTEGER REFERENCES assets(id),
  to_asset_id    INTEGER REFERENCES assets(id),
  from_store_id  INTEGER REFERENCES workshops(id),
  to_store_id    INTEGER REFERENCES workshops(id),
  from_store_location_id INTEGER REFERENCES store_locations(id),
  to_store_location_id   INTEGER REFERENCES store_locations(id),
  reason         TEXT,
  value          REAL DEFAULT 0,
  mr_no          TEXT,
  mrn_id         INTEGER REFERENCES mrn(id),
  mrn_line_id    INTEGER REFERENCES mrn_lines(id),
  remarks        TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_mtn_lines_mtn ON mtn_lines(mtn_id);

-- Step 4b: Delivery Discrepancies and Short Deliveries
CREATE TABLE IF NOT EXISTS delivery_discrepancies (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  chain_no            TEXT,
  mrn_id              INTEGER REFERENCES mrn(id),
  mrn_line_id         INTEGER REFERENCES mrn_lines(id),
  mtn_id              INTEGER REFERENCES mtn(id),
  mtn_line_id         INTEGER REFERENCES mtn_lines(id),
  grn_id              INTEGER REFERENCES grn(id),
  item_description    TEXT,
  qty_expected        REAL NOT NULL DEFAULT 0,
  qty_received        REAL NOT NULL DEFAULT 0,
  qty_short           REAL NOT NULL DEFAULT 0,
  reason              TEXT NOT NULL,
  status              TEXT NOT NULL DEFAULT 'open',
  reported_by         TEXT,
  reported_by_user    INTEGER REFERENCES users(id),
  reported_at         TEXT DEFAULT (datetime('now')),
  resolution_notes    TEXT,
  resolved_by         TEXT,
  resolved_at         TEXT,
  created_at          TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at          TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_discrepancies_status ON delivery_discrepancies(status);
CREATE INDEX IF NOT EXISTS idx_discrepancies_mrn ON delivery_discrepancies(mrn_id);

-- Step 5: Evidence Photos for Request Lines and Receipts (Off-DB File Storage)
CREATE TABLE IF NOT EXISTS line_evidence_photos (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  entity_type   TEXT NOT NULL,        -- 'mrn_line' | 'grn'
  entity_id     INTEGER NOT NULL,     -- mrn_lines.id or grn.id
  kind          TEXT NOT NULL DEFAULT 'general', -- 'worn_part' | 'nameplate' | 'delivery_goods' | 'damage_in_transit' | 'general'
  file_path     TEXT NOT NULL,        -- relative to uploads dir, e.g. 'evidence/mrn_line/...'
  file_name     TEXT NOT NULL,        -- original filename
  mime_type     TEXT NOT NULL,        -- 'image/jpeg', 'image/png', 'image/webp'
  file_size     INTEGER NOT NULL,     -- byte size on disk
  caption       TEXT,                 -- optional note/caption
  uploaded_by   INTEGER REFERENCES users(id),
  uploaded_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_evidence_photos_lookup ON line_evidence_photos(entity_type, entity_id);

-- Step 4b: Idempotency keys to prevent duplicate operations across stores workflows
CREATE TABLE IF NOT EXISTS idempotency_keys (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  key            TEXT NOT NULL UNIQUE,
  user_id        INTEGER,
  action         TEXT,
  status         TEXT DEFAULT 'pending',
  response_code  INTEGER,
  response_body  TEXT,
  created_at     TEXT DEFAULT CURRENT_TIMESTAMP,
  updated_at     TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_idempotency_key ON idempotency_keys(key);

-- Running-balance ledger for general consumables.
CREATE TABLE IF NOT EXISTS general_item_txns (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  store_item_id  INTEGER NOT NULL REFERENCES store_items(id),
  txn_type       TEXT NOT NULL CHECK (txn_type IN ('receipt','issue','opening','adjustment')),
  qty            REAL NOT NULL,               -- signed by convention: + receipt, - issue
  balance_after  REAL NOT NULL,
  asset_id       INTEGER REFERENCES assets(id),
  job_id         INTEGER REFERENCES job_cards(id),
  unit_price     REAL,
  ref            TEXT,
  mtn_id         INTEGER REFERENCES mtn(id),
  txn_date       TEXT NOT NULL DEFAULT (date('now')),
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_gen_txn_item ON general_item_txns(store_item_id);
CREATE INDEX IF NOT EXISTS idx_gen_txn_job ON general_item_txns(job_id);

-- ---------------------------------------------------------------------------
-- OIL & LUBRICANT STOCK BOOK
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS products (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  code          TEXT UNIQUE,
  name          TEXT NOT NULL,               -- CI4, HD46, HD68, 80W90, MP140, grease, diesel...
  sheet_name    TEXT,                         -- source key for matching oil_prices back to products
  unit          TEXT NOT NULL DEFAULT 'L',
  category      TEXT,                         -- engine_oil / hydraulic / gear / grease / fuel
  reorder_level REAL DEFAULT 0,
  unit_price    REAL,                         -- latest price (history in product_prices)
  sort_order    INTEGER,
  active        INTEGER NOT NULL DEFAULT 1,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- The oil stock ledger — keeps the running balance_after design (auditable).
CREATE TABLE IF NOT EXISTS stock_ledger (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id    INTEGER NOT NULL REFERENCES products(id),
  kind          TEXT NOT NULL CHECK (kind IN ('receipt','issue','opening','adjustment','transfer')),
  qty           REAL NOT NULL,               -- signed: + in, - out
  balance_after REAL NOT NULL,
  unit_price    REAL,                         -- price at time of txn
  asset_id      INTEGER REFERENCES assets(id),
  project_id    INTEGER REFERENCES projects(id),
  job_id        INTEGER REFERENCES job_cards(id),
  consumer      TEXT,                         -- free-text internal consumer if not an asset
  consumer_type TEXT,                         -- asset / project / unknown / internal (from source)
  mr_no         TEXT,                         -- cross-links to Stores MRN
  mtn_no        TEXT,                         -- cross-links to Stores MTN
  mtn_id        INTEGER REFERENCES mtn(id),
  voided        INTEGER NOT NULL DEFAULT 0,
  legacy_id     INTEGER,                      -- source transactions.id
  txn_date      TEXT NOT NULL DEFAULT (date('now')),
  note          TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ledger_product ON stock_ledger(product_id);
CREATE INDEX IF NOT EXISTS idx_ledger_asset ON stock_ledger(asset_id);
CREATE INDEX IF NOT EXISTS idx_ledger_job ON stock_ledger(job_id);
CREATE INDEX IF NOT EXISTS idx_ledger_date ON stock_ledger(txn_date);

-- Monthly physical stock count vs book, with variance. (product, period) unique.
CREATE TABLE IF NOT EXISTS stock_counts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id    INTEGER NOT NULL REFERENCES products(id),
  period        TEXT NOT NULL,               -- 'YYYY-MM'
  book_qty      REAL,
  counted_qty   REAL,
  variance      REAL,                         -- counted - book
  note          TEXT,
  counted_by    TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (product_id, period)
);

-- Price history so a job dated in March uses March's price.
CREATE TABLE IF NOT EXISTS product_prices (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id     INTEGER NOT NULL REFERENCES products(id),
  unit_price     REAL NOT NULL,
  effective_from TEXT NOT NULL DEFAULT (date('now')),
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_prices_product ON product_prices(product_id, effective_from);

-- ---------------------------------------------------------------------------
-- BATTERY LIFECYCLE (the TWO old systems merged into ONE)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS batteries (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  serial_no        TEXT NOT NULL UNIQUE,      -- one serial = one battery
  brand            TEXT,
  capacity_ah      REAL,
  condition        TEXT,                       -- raw (real: new/old/Expired/...)
  purchase_date    TEXT,
  warranty_date    TEXT,                       -- expiry / warranty end
  current_asset_id INTEGER REFERENCES assets(id),
  state            TEXT NOT NULL DEFAULT 'in_store', -- raw (real: In Store/Disposed/...)
  state_norm       TEXT,                       -- normalised: installed/in_store/handed_over/decommissioned
  photo_path       TEXT,
  created_at       TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_batteries_current ON batteries(current_asset_id);

-- What a lubricant is called everywhere else.
--
-- The oil book keeps 22 products with proper codes (OIL-0001…), but a drum of the same oil is
-- written differently on every piece of paper it touches: "Karosine Oil" in the oil ledger,
-- "Kerosine Oil" on the request, "HD 68 Oil Valvoline" on the receipt against "HD 68 Oil
-- (Valvoline)" in the book. Until these resolve to one product, a receipt and a top-up cannot
-- be recognised as the same delivery.
--
-- Same shape as asset_aliases / mechanic_aliases: an unrecognised spelling is RECORDED with
-- resolved = 0 rather than guessed at, so the owner decides what it is instead of the system
-- inventing a match. hit_count shows which unknowns are worth resolving first.
-- effective_from lets ONE name mean different products over time. The workshop bought HD-68
-- in Caltex and then in Valvoline, wrote both simply as "HD-68 Oil", and the two overlapped
-- for nine months — so a single mapping is wrong at one end of the book or the other.
-- '' means "since the beginning" (NOT null: SQLite counts NULLs as distinct in a UNIQUE
-- constraint, so ON CONFLICT would never fire and every save would add another row). A dated
-- row takes over from its date on, and '' sorts before every real date so the newest meaning
-- wins naturally. Three brands of 80W90 and three of 15W40 sit in the same catalogue, so this
-- will be needed again.
CREATE TABLE IF NOT EXISTS lubricant_aliases (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  raw_text       TEXT NOT NULL,
  raw_norm       TEXT NOT NULL,
  product_id     INTEGER REFERENCES products(id),
  effective_from TEXT NOT NULL DEFAULT '',   -- '' = has always meant this
  resolved       INTEGER NOT NULL DEFAULT 0,
  hit_count      INTEGER NOT NULL DEFAULT 0,
  source         TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (raw_norm, effective_from)
);
CREATE INDEX IF NOT EXISTS idx_lube_alias_norm ON lubricant_aliases(raw_norm);

-- Photographs of a battery — the serial plate, its condition on arrival, the damage behind a
-- warranty claim. A claim is argued with several pictures, so a battery holds up to six.
-- Stored as resized base64 data URLs like the e-signatures, so they travel with the backups
-- rather than living in a directory that has to be backed up separately.
--
-- batteries.photo_path stays as the COVER — the first of these — because the battery list and
-- its 📷 flag read a battery as having one photo. It is maintained from this table, never
-- written on its own.
CREATE TABLE IF NOT EXISTS battery_photos (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  battery_id  INTEGER NOT NULL REFERENCES batteries(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL DEFAULT 1,
  photo       TEXT NOT NULL,              -- data:image/...;base64,...
  note        TEXT,
  uploaded_by INTEGER REFERENCES users(id),
  uploaded_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_battery_photos ON battery_photos(battery_id, seq);

CREATE TABLE IF NOT EXISTS battery_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  battery_id    INTEGER NOT NULL REFERENCES batteries(id) ON DELETE CASCADE,
  event_type    TEXT NOT NULL,                 -- raw action (real: register/add/decommission/transfer/...)
  from_asset_id INTEGER REFERENCES assets(id),
  to_asset_id   INTEGER REFERENCES assets(id),
  reason        TEXT,
  mtn_ref       TEXT,                          -- e.g. MTN-57814
  photo_path    TEXT,
  user_id       INTEGER REFERENCES users(id),
  event_date    TEXT NOT NULL DEFAULT (date('now')),
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_batt_events_batt ON battery_events(battery_id);

-- ---------------------------------------------------------------------------
-- JOB CARD / WORK ORDER  (the hub) + costing
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS labour_rates (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  mechanic       TEXT NOT NULL,
  rate           REAL NOT NULL,               -- hourly rate
  effective_from TEXT NOT NULL DEFAULT (date('now')),
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_labour_mech ON labour_rates(mechanic, effective_from);

-- Canonical mechanic registry + resolver (mirrors assets / asset_aliases).
-- The source daily-work data spells the same person several ways
-- ("seetha" vs "Seethananda/seetha", "Vinod" vs "Vinod M") — the resolver maps
-- any raw spelling to one canonical mechanic so labour rates cost correctly.
CREATE TABLE IF NOT EXISTS mechanics (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,               -- canonical display name (matches labour_rates.mechanic)
  name_norm   TEXT NOT NULL UNIQUE,        -- uppercase, symbols stripped
  active      INTEGER NOT NULL DEFAULT 1,
  status      TEXT NOT NULL DEFAULT 'active', -- 'active' | 'resigned' | 'transferred'
  left_date   TEXT,                        -- YYYY-MM-DD
  left_reason TEXT,
  notes       TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS mechanic_aliases (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  raw_text    TEXT NOT NULL,
  raw_norm    TEXT NOT NULL UNIQUE,
  mechanic_id INTEGER REFERENCES mechanics(id) ON DELETE SET NULL,
  resolved    INTEGER NOT NULL DEFAULT 0,   -- 0 = pending human link
  hit_count   INTEGER NOT NULL DEFAULT 0,
  source      TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_mech_alias_mech ON mechanic_aliases(mechanic_id);
CREATE INDEX IF NOT EXISTS idx_mech_alias_resolved ON mechanic_aliases(resolved);

-- Standalone historical cost log from the Excel `job cost` sheet. Its numbers
-- are its OWN sequence (4-984) with 0/410 matches to C-job.ref or job_no, so it
-- is imported as a standalone log and NOT auto-linked to job_cards (job_id is
-- left NULL until a mapping is confirmed by the owner).
CREATE TABLE IF NOT EXISTS historical_job_costs (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  seq              TEXT,                    -- the sheet's own running number
  description      TEXT,
  spare_parts_cost REAL,
  external_cost    REAL,
  labour_cost      REAL,
  total_cost       REAL,
  raw_ref          TEXT,                    -- any ref text carried verbatim
  job_id           INTEGER REFERENCES job_cards(id),  -- intentionally NULL (no auto-link)
  note             TEXT,
  created_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS job_cards (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  job_no               TEXT NOT NULL UNIQUE,  -- YYYY/M/R/seq (repair) or YYYY/M/S/seq (service)
  ref                  TEXT,
  legacy_ref           TEXT,                  -- c_job "Ref." (e.g. 24-063)
  is_historical        INTEGER NOT NULL DEFAULT 0, -- imported history: keep recorded totals, don't recompute
  synthesized_no       INTEGER NOT NULL DEFAULT 0, -- job_no was generated (source had none)
  asset_id             INTEGER REFERENCES assets(id),
  project_id           INTEGER REFERENCES projects(id),
  site                 TEXT,
  type                 TEXT NOT NULL DEFAULT 'repair' CHECK (type IN ('repair','service','fabrication')),
  severity             TEXT CHECK (severity IN ('major','minor')),
  description          TEXT,
  status               TEXT NOT NULL DEFAULT 'REQUESTED'
                         CHECK (status IN ('REQUESTED','APPROVED_TRANSPORT','APPROVED_OPERATIONS',
                                           'IN_WORKSHOP','IN_PROGRESS','WORK_COMPLETE','PARTIALLY_CLOSED','CLOSED','REJECTED')),
  requested_by         TEXT,
  requested_by_user    INTEGER REFERENCES users(id),
  requested_at         TEXT NOT NULL DEFAULT (datetime('now')),
  approved_transport_at TEXT,
  approved_ops_at      TEXT,
  started_at           TEXT,
  completed_at         TEXT,
  closed_at            TEXT,
  -- Service jobs use a FLAT labour charge (not hours×rate). When set, costing
  -- uses this as labour_cost and does NOT run the hourly engine. Repairs leave
  -- it NULL and cost labour hourly (split across the crew).
  flat_labour          REAL,
  -- live running totals (a snapshot is frozen in job_costs on CLOSE)
  labour_cost          REAL DEFAULT 0,
  material_cost        REAL DEFAULT 0,
  oil_cost             REAL DEFAULT 0,
  general_cost         REAL DEFAULT 0,
  external_cost        REAL DEFAULT 0,
  total_cost           REAL DEFAULT 0,
  created_at           TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at           TEXT NOT NULL DEFAULT (datetime('now')),
  driver_name          TEXT,
  contact_no           TEXT,
  meter_reading        TEXT,
  fabrication_kind     TEXT,
  issue_store_location_id INTEGER REFERENCES store_locations(id)
);
CREATE INDEX IF NOT EXISTS idx_jobs_asset ON job_cards(asset_id);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON job_cards(status);
CREATE INDEX IF NOT EXISTS idx_jobs_project ON job_cards(project_id);

CREATE TABLE IF NOT EXISTS job_approvals (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id      INTEGER NOT NULL REFERENCES job_cards(id) ON DELETE CASCADE,
  role        TEXT NOT NULL CHECK (role IN ('transport_manager','operational_manager')),
  approver_id INTEGER REFERENCES users(id),
  signed_name TEXT,
  decision    TEXT NOT NULL CHECK (decision IN ('approved','rejected')),
  reason      TEXT,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_approvals_job ON job_approvals(job_id);

CREATE TABLE IF NOT EXISTS job_daily_work (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id        INTEGER NOT NULL REFERENCES job_cards(id) ON DELETE CASCADE,
  work_date     TEXT NOT NULL DEFAULT (date('now')),
  mechanic      TEXT,
  description   TEXT,
  hours         REAL NOT NULL DEFAULT 0,
  is_external   INTEGER NOT NULL DEFAULT 0,
  external_value REAL DEFAULT 0,
  outside_labour REAL,                        -- owner-entered outside labor value for this entry
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_daily_job ON job_daily_work(job_id);
-- The Daily Work day view and the monthly report both scan by date.
CREATE INDEX IF NOT EXISTS idx_dw_date ON job_daily_work(work_date);

-- Parts consumed by a job, each linked to its source document. Bridge to Stores/Oil.
CREATE TABLE IF NOT EXISTS job_parts (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id             INTEGER NOT NULL REFERENCES job_cards(id) ON DELETE CASCADE,
  source_type        TEXT NOT NULL CHECK (source_type IN ('grn','issue','oil','general','external','return')),
  source_id          INTEGER,               -- id in grn / issues / stock_ledger / general_item_txns
  description        TEXT,
  qty                REAL NOT NULL DEFAULT 1,
  unit_price         REAL,                   -- NULL = awaiting price (blocks closure)
  is_external_repair INTEGER NOT NULL DEFAULT 0,
  created_at         TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_job_parts_job ON job_parts(job_id);
-- idx_jp_line is created in db/index.js instead: mrn_line_id is added by ensureColumn, which
-- runs after this file, so on a fresh database the column does not exist yet here.

-- Computed labour lines (materialised from daily work × rate for the cost sheet).
CREATE TABLE IF NOT EXISTS job_labour (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id    INTEGER NOT NULL REFERENCES job_cards(id) ON DELETE CASCADE,
  mechanic  TEXT,
  hours     REAL NOT NULL DEFAULT 0,
  rate      REAL,
  amount    REAL,
  work_date TEXT
);
CREATE INDEX IF NOT EXISTS idx_job_labour_job ON job_labour(job_id);
-- The monthly report scopes a closed job's labour to the report month by work_date.
CREATE INDEX IF NOT EXISTS idx_jl_date ON job_labour(work_date);

-- ---------------------------------------------------------------------------
-- Daily reports: "Pending Parts" and the "Maintenance Summery" job record.
--
-- Both were kept as a hand-typed sheet per day (3HP/3LP/4HP… and 12/25/26). The narrative
-- columns — what was completed, what is still pending, the job's status, parts on order — are
-- the supervisor's words, not anything the system can derive, and they change little from one
-- day to the next. So they are stored against the JOB (or the request line) and carried forward
-- until edited, rather than retyped every morning.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS job_summary_notes (
  job_id            INTEGER PRIMARY KEY REFERENCES job_cards(id) ON DELETE CASCADE,
  completed_repairs TEXT,
  pending_repairs   TEXT,
  job_status        TEXT,          -- free text: Ongoing / No Technicians / sent to Colombo …
  spare_parts       TEXT,
  updated_at        TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by        INTEGER REFERENCES users(id)
);

-- A remark against a RECEIPT waiting for its price ("invoice chased 12/8", "supplier to confirm").
-- Keyed on the receipt rather than the request line, because one request can arrive in several
-- deliveries and each carries its own invoice.
CREATE TABLE IF NOT EXISTS receipt_price_notes (
  grn_id     INTEGER PRIMARY KEY REFERENCES grn(id) ON DELETE CASCADE,
  remarks    TEXT,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by INTEGER REFERENCES users(id)
);

CREATE TABLE IF NOT EXISTS pending_part_notes (
  mrn_line_id INTEGER PRIMARY KEY REFERENCES mrn_lines(id) ON DELETE CASCADE,
  remarks     TEXT,
  updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
  updated_by  INTEGER REFERENCES users(id)
);

-- One frozen copy per day per report. The day's sheet must still read the same next month even
-- though the underlying jobs have moved on, which is exactly what the hand-kept workbook did.
CREATE TABLE IF NOT EXISTS daily_report_snapshots (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  kind         TEXT NOT NULL,               -- 'pending_parts' | 'job_summary' | 'pending_price' | 'day_tally'
  report_date  TEXT NOT NULL,               -- YYYY-MM-DD
  workshop_id  INTEGER NOT NULL DEFAULT 0,  -- Stage 5: one workshop's copy; 0 = the whole company
  generated_at TEXT NOT NULL DEFAULT (datetime('now')),
  generated_by INTEGER REFERENCES users(id),
  row_count    INTEGER NOT NULL DEFAULT 0,
  payload      TEXT NOT NULL,               -- the rendered rows, as JSON
  UNIQUE(kind, report_date, workshop_id)
);
CREATE INDEX IF NOT EXISTS idx_daily_snap ON daily_report_snapshots(kind, workshop_id, report_date DESC);

-- Scanned service sheets attached to a service record.
--
-- The bytes live in the database, not beside it: a backup is a SQLite .backup() of the single
-- .db file and a restore swaps that file, so anything kept on disk would silently not be backed
-- up and would not come back after a restore. Held as a BLOB rather than base64 so the stored
-- size is the real file size.
CREATE TABLE IF NOT EXISTS service_attachments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  service_id  INTEGER NOT NULL REFERENCES service_jobs(id) ON DELETE CASCADE,
  filename    TEXT NOT NULL,
  mime        TEXT NOT NULL DEFAULT 'application/pdf',
  size_bytes  INTEGER NOT NULL,
  note        TEXT,
  data        BLOB NOT NULL,
  uploaded_by INTEGER REFERENCES users(id),
  uploaded_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_svc_attach ON service_attachments(service_id);

-- Per-asset × month cost rollup behind the dashboard and the per-vehicle cost report.
-- Also declared by migrate/015 (which additionally backfills it); repeated here because
-- costing.refreshJobTotals writes to it on every job cost change, so it has to exist on a
-- brand-new database too — not only on one that has had the 015 step run against it.
-- Invariant: total_cost = Σ(component columns). Every writer moves a component and the
-- total together.
CREATE TABLE IF NOT EXISTS vehicle_monthly_costs (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id     INTEGER NOT NULL REFERENCES assets(id),
  year         INTEGER NOT NULL,
  month        INTEGER NOT NULL,
  fuel_cost    REAL DEFAULT 0,
  oil_cost     REAL DEFAULT 0,
  filter_cost  REAL DEFAULT 0,
  battery_cost REAL DEFAULT 0,
  parts_cost   REAL DEFAULT 0,
  labour_cost  REAL DEFAULT 0,
  total_cost   REAL DEFAULT 0,
  updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(asset_id, year, month)
);
CREATE INDEX IF NOT EXISTS idx_vmc_period ON vehicle_monthly_costs(year, month);

-- Every reopen of a closed card, with the close it undid. Two jobs at once: the audit
-- record ("who reopened 2026/5/R/281 and why"), and the anchor that keeps the card in its
-- ORIGINAL cost-report month when it is closed again — prev_completed_at is copied to
-- job_cards.original_completed_at so a month already reported to the owner never changes.
CREATE TABLE IF NOT EXISTS job_reopens (
  id                INTEGER PRIMARY KEY,
  job_id            INTEGER NOT NULL REFERENCES job_cards(id),
  reopened_at       TEXT NOT NULL DEFAULT (datetime('now')),
  reopened_by       INTEGER REFERENCES users(id),
  reason            TEXT NOT NULL,
  prev_status       TEXT,
  prev_completed_at TEXT,
  prev_closed_at    TEXT,
  prev_total_cost   REAL,
  reclosed_at       TEXT
);
CREATE INDEX IF NOT EXISTS idx_job_reopens_job ON job_reopens(job_id);

-- Asking for a partly closed or closed card to be reopened (docs/WORKSHOPONE_PLAN.md §3.2, W2).
-- Anyone who may edit jobs asks, with a reason; someone holding jobs.reopen who is not the
-- requester approves or refuses. An approved request is carried out like a reopen and also
-- leaves its row in job_reopens.
CREATE TABLE IF NOT EXISTS job_reopen_requests (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id        INTEGER NOT NULL REFERENCES job_cards(id),
  requested_by  INTEGER REFERENCES users(id),
  requested_at  TEXT NOT NULL DEFAULT (datetime('now')),
  reason        TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','refused')),
  decided_by    INTEGER REFERENCES users(id),
  decided_at    TEXT,
  decision_note TEXT
);
CREATE INDEX IF NOT EXISTS idx_job_reopen_req_job ON job_reopen_requests(job_id);
CREATE INDEX IF NOT EXISTS idx_job_reopen_req_status ON job_reopen_requests(status);

-- Approval limits (Stage 1): the most money a role may sign off on its own, per kind of approval
-- (src/lib/approval_limits.js). No row = no limit, so nothing changes until an amount is set.
CREATE TABLE IF NOT EXISTS approval_limits (
  role        TEXT NOT NULL,
  kind        TEXT NOT NULL,
  max_amount  REAL NOT NULL CHECK (max_amount >= 0),
  updated_by  INTEGER REFERENCES users(id),
  updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (role, kind)
);

-- Frozen cost snapshot taken on CLOSE (historical costs never shift afterwards).
CREATE TABLE IF NOT EXISTS job_costs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id        INTEGER NOT NULL REFERENCES job_cards(id) ON DELETE CASCADE,
  labour_cost   REAL DEFAULT 0,
  material_cost REAL DEFAULT 0,
  oil_cost      REAL DEFAULT 0,
  general_cost  REAL DEFAULT 0,
  external_cost REAL DEFAULT 0,
  total_cost    REAL DEFAULT 0,
  snapshot_at   TEXT NOT NULL DEFAULT (datetime('now')),
  snapshot_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_job_costs_job ON job_costs(job_id);

-- Per-asset service template (filter costs, oil quantities). From "Muthur plant".
CREATE TABLE IF NOT EXISTS service_specs (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id          INTEGER REFERENCES assets(id),
  machine_label     TEXT,
  interval_hours    REAL,                     -- service every N running hours (NOT in source — owner sets it)
  filter_cost       REAL,                     -- total of the individual filters below
  diesel_filter     REAL,
  oil_filter        REAL,
  air_filter        REAL,
  trans_filter      REAL,
  hy_filter         REAL,
  oil_qty           REAL,
  hydraulic_qty     REAL,
  transmission_qty  REAL,
  expected_cost     REAL,
  notes             TEXT,
  created_at        TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_service_specs_asset ON service_specs(asset_id);

-- ---------------------------------------------------------------------------
-- SETTINGS (small key/value for runtime config that isn't env)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);

-- ---------------------------------------------------------------------------
-- TYRES & BATTERIES — request, approval, issue, and what came off
--
-- The register the workshop has kept since 2012 holds 4,305 tyre lines and
-- 1,781 battery lines, and its weakness is that the item was always free text:
-- 804 spellings of about 170 real tyre sizes, so a third of tyre issues never
-- reached a price. These tables put a picklist in front of the storekeeper so
-- the next ten years read better than the last ten.
--
-- The REQUEST is an ordinary MRN — same number, same certify/approve trail,
-- same inbox the managers already sign. Only the detail a tyre or battery
-- needs (which wheel, what the meter read, why, what came off) lives here.
-- ---------------------------------------------------------------------------

-- The catalogue. One row per thing that can be asked for: a tyre size in a
-- given type, or a battery rating. spec_key is what an old free-text line is
-- matched back to, so history and new requests meet on the same shelf.
CREATE TABLE IF NOT EXISTS tb_specs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT NOT NULL CHECK (kind IN ('tyre','battery')),
  size        TEXT,                       -- tyre only: "1000 X 20", normalised
  tyre_type   TEXT,                       -- ORIGINAL | CANVAS | RADIAL | DAG | ORIGINAL - RADIAL | …
  rating      TEXT,                       -- battery only: "95 Amp"
  label       TEXT NOT NULL,              -- what the storekeeper reads on the picklist
  spec_key    TEXT NOT NULL,              -- normalised join key
  unit_price  REAL,
  active      INTEGER NOT NULL DEFAULT 1,
  source      TEXT,                       -- where the row came from (workbook import, or a person)
  created_at  TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (kind, spec_key)
);
CREATE INDEX IF NOT EXISTS idx_tb_specs_kind ON tb_specs(kind, active);

-- The tyre/battery detail of one MRN line. The line itself (description, qty,
-- category) stays where every other requested item lives; this is what a wheel
-- or a battery needs on top of it.
CREATE TABLE IF NOT EXISTS tb_request_lines (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  mrn_line_id    INTEGER NOT NULL REFERENCES mrn_lines(id) ON DELETE CASCADE,
  kind           TEXT NOT NULL CHECK (kind IN ('tyre','battery')),
  spec_id        INTEGER REFERENCES tb_specs(id),
  asset_id       INTEGER REFERENCES assets(id),
  site           TEXT,
  position       TEXT,                    -- tyre: FL, FR, RL1, RR1, SPARE …
  km_reading     REAL,                    -- odometer or hour meter as found
  km_remark      TEXT,                    -- "NOT WORK" and the like, kept out of the number
  reason         TEXT NOT NULL,           -- worn, puncture, burst, no-crank, accident …
  priority       TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal','urgent','breakdown')),
  old_serial     TEXT,                    -- what is coming off, if it is known
  notes          TEXT,
  created_at     TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (mrn_line_id)
);
CREATE INDEX IF NOT EXISTS idx_tb_reqline_asset ON tb_request_lines(asset_id);

-- What came off the machine. A replacement is not finished until the old unit
-- is accounted for: an old battery has scrap value and an old tyre may still be
-- worth repairing or retreading. Where it genuinely cannot be returned (lost on
-- the road, taken by the supplier in exchange) that is recorded as an exception
-- with a reason, rather than left blank and forgotten.
CREATE TABLE IF NOT EXISTS tb_returns (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_id       INTEGER REFERENCES tyre_battery_issues(id) ON DELETE CASCADE,
  kind           TEXT NOT NULL CHECK (kind IN ('tyre','battery')),
  asset_id       INTEGER REFERENCES assets(id),
  serial_no      TEXT,
  condition      TEXT NOT NULL CHECK (condition IN
                   ('repairable','retreadable','reusable','warranty','scrap','not_returned')),
  exception_reason TEXT,                  -- required when condition = not_returned
  km_reading     REAL,
  returned_to    TEXT,                    -- which store took it in
  received_by    TEXT,
  notes          TEXT,
  return_date    TEXT NOT NULL DEFAULT (date('now')),
  created_at     TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tb_returns_issue ON tb_returns(issue_id);
CREATE INDEX IF NOT EXISTS idx_tb_returns_cond ON tb_returns(kind, condition);

-- ===========================================================================
-- FLEET VEHICLE & EQUIPMENT LUBRICANT CAPACITIES
-- ===========================================================================

-- Master capacity specifications per vehicle (from Fleet_Oil_Lubricant_Capacities.xlsx)
CREATE TABLE IF NOT EXISTS vehicle_lubricant_capacities (
  id                   INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id             INTEGER REFERENCES assets(id) ON DELETE SET NULL,
  sheet_id             INTEGER,                 -- original row ID (#) from the spreadsheet
  ec_no                TEXT,                    -- E&C vehicle code, e.g. AP-06, EX-14
  registration         TEXT,                    -- Vehicle registration number
  category             TEXT,                    -- Vehicle category (e.g. Asphalt Paver, Dump Truck)
  brand                TEXT,
  model                TEXT,
  year                 TEXT,
  engine_oil_l         REAL,
  engine_oil_grade     TEXT,
  gearbox_oil_l        REAL,
  gearbox_oil_grade    TEXT,
  diff_oil_l           REAL,
  diff_oil_grade       TEXT,
  front_axle_oil_l     REAL,
  hydraulic_oil_l      REAL,
  final_drive_oil_l    REAL,
  swing_oil_l          REAL,
  other_gearbox_oil_l  REAL,
  coolant_l            REAL,
  brake_fluid_l        REAL,
  engine_oil_basis     TEXT,                    -- Own record / Same model / Category median / Estimate
  engine_oil_records   INTEGER DEFAULT 0,
  notes                TEXT,
  updated_by           TEXT,
  created_at           TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at           TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_vlc_asset ON vehicle_lubricant_capacities(asset_id);
CREATE INDEX IF NOT EXISTS idx_vlc_ec ON vehicle_lubricant_capacities(ec_no);
CREATE INDEX IF NOT EXISTS idx_vlc_reg ON vehicle_lubricant_capacities(registration);
CREATE INDEX IF NOT EXISTS idx_vlc_cat ON vehicle_lubricant_capacities(category);


-- ---------------------------------------------------------------------------
-- MECHANIC ATTENDANCE and the DAILY TALLY (docs/WORKSHOPONE_PLAN.md §3.1, W1)
--
-- Each mechanic's on-time and off-time for the day. The hours they were at work
-- are checked against the hours booked on jobs in Daily Work (src/lib/attendance.js).
-- Attendance adds a check and a utilisation figure only — it never changes labour
-- cost, which stays booked hours × rate.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mechanic_attendance (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  mechanic_id     INTEGER NOT NULL REFERENCES mechanics(id),
  work_date       TEXT NOT NULL,              -- YYYY-MM-DD, the day the shift started
  time_in         TEXT,                       -- HH:MM (24 h)
  time_out        TEXT,                       -- HH:MM; earlier than time_in = an overnight shift
  break_minutes   INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL DEFAULT 'present'
                  CHECK (status IN ('present','absent','leave','half_day','holiday')),
  note            TEXT,                       -- e.g. "at site X"
  unbooked_reason TEXT,                       -- why some hours at work are not on a job
  recorded_by     INTEGER REFERENCES users(id),
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (mechanic_id, work_date)
);
CREATE INDEX IF NOT EXISTS idx_attendance_date ON mechanic_attendance(work_date);

-- A supervisor signs off a day once nobody is red. A signed-off day's attendance
-- AND daily work are locked until someone with attendance.unlock unlocks it with a
-- reason. One row per day — per workshop once the workshops are kept apart (Stage 4:
-- workshop_id; 0 = the whole company, as before). Every sign-off and unlock is also in audit_log.
CREATE TABLE IF NOT EXISTS workday_signoffs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  work_date     TEXT NOT NULL,
  workshop_id   INTEGER NOT NULL DEFAULT 0,
  signed_by     INTEGER REFERENCES users(id),
  signed_at     TEXT,
  unlocked_by   INTEGER REFERENCES users(id),
  unlocked_at   TEXT,
  unlock_reason TEXT,
  UNIQUE (work_date, workshop_id)
);

-- Workshops (multi-site Stage 2): a place that repairs vehicles, with its own mechanics and job
-- cards. Starts with one, Central Workshop — Badalgama, which every existing record belongs to.
-- A SITE is where a vehicle works: that is the projects list (and its sites), not this table.
-- Exactly one workshop is the default: new records with no workshop of their own take it.
CREATE TABLE IF NOT EXISTS workshops (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  code        TEXT NOT NULL UNIQUE,              -- short, e.g. CW
  name        TEXT NOT NULL UNIQUE,              -- "Central Workshop — Badalgama"
  place       TEXT,                              -- town or address
  is_default  INTEGER NOT NULL DEFAULT 0,
  active      INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Which workshop a mechanic belongs to, from a date. The row in force on a day is the one with
-- the latest from_date on or before it, so hours worked before a move stay with the old workshop.
CREATE TABLE IF NOT EXISTS mechanic_workshops (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  mechanic_id  INTEGER NOT NULL REFERENCES mechanics(id),
  workshop_id  INTEGER NOT NULL REFERENCES workshops(id),
  from_date    TEXT NOT NULL,                    -- YYYY-MM-DD
  set_by       INTEGER REFERENCES users(id),
  set_at       TEXT NOT NULL DEFAULT (datetime('now')),
  note         TEXT,
  UNIQUE (mechanic_id, from_date)
);
CREATE INDEX IF NOT EXISTS idx_mech_ws ON mechanic_workshops(mechanic_id, from_date);

-- ===========================================================================
-- PHYSICAL STORE LOCATIONS & HIERARCHY (Main Stores / Workshop Stores Plan, Phase 1)
-- ===========================================================================

CREATE TABLE IF NOT EXISTS store_locations (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  code             TEXT NOT NULL UNIQUE,              -- Stable uppercase code (e.g. 'MAIN-STORES', 'MAIN-WORKSHOP', 'SITE-GWS-WORKSHOP')
  name             TEXT NOT NULL,                     -- Human-readable name
  store_type       TEXT NOT NULL CHECK (store_type IN (
                     'MAIN_STORE',                    -- Central authority for site-store stock & purchasing
                     'SITE_STORE',                    -- General site materials store at project/site
                     'MAIN_WORKSHOP_STORE',           -- Central stock source for Site Workshop Stores
                     'SITE_WORKSHOP_STORE'            -- Workshop parts & consumables store for site workshop
                   )),
  parent_store_id  INTEGER REFERENCES store_locations(id),
  site_id          INTEGER REFERENCES sites(id),
  workshop_id      INTEGER REFERENCES workshops(id),
  active           INTEGER NOT NULL DEFAULT 1,
  is_default       INTEGER NOT NULL DEFAULT 0,
  opened_at        TEXT,
  closed_at        TEXT,
  notes            TEXT,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at       TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_store_locations_type ON store_locations(store_type);
CREATE INDEX IF NOT EXISTS idx_store_locations_parent ON store_locations(parent_store_id);
CREATE INDEX IF NOT EXISTS idx_store_locations_workshop ON store_locations(workshop_id);
CREATE INDEX IF NOT EXISTS idx_store_locations_site ON store_locations(site_id);

-- Explicit physical store user access grants (independent of workshop scope)
CREATE TABLE IF NOT EXISTS store_location_access (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id            INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  store_location_id  INTEGER NOT NULL REFERENCES store_locations(id) ON DELETE CASCADE,
  can_view           INTEGER NOT NULL DEFAULT 1,
  can_request        INTEGER NOT NULL DEFAULT 0,
  can_issue          INTEGER NOT NULL DEFAULT 0,
  can_receive        INTEGER NOT NULL DEFAULT 0,
  can_dispatch       INTEGER NOT NULL DEFAULT 0,
  can_count          INTEGER NOT NULL DEFAULT 0,
  created_at         TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(user_id, store_location_id)
);
CREATE INDEX IF NOT EXISTS idx_store_loc_access_user ON store_location_access(user_id);
CREATE INDEX IF NOT EXISTS idx_store_loc_access_store ON store_location_access(store_location_id);

-- Legacy compatibility bridge mapping between legacy store_id / workshop_id and store_locations
CREATE TABLE IF NOT EXISTS store_location_mappings (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  legacy_store_id    INTEGER NOT NULL UNIQUE,          -- Historical workshop.id used as store_id
  workshop_id        INTEGER REFERENCES workshops(id),
  store_location_id  INTEGER NOT NULL REFERENCES store_locations(id),
  is_primary         INTEGER NOT NULL DEFAULT 1,
  notes              TEXT,
  created_at         TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_store_loc_map_legacy ON store_location_mappings(legacy_store_id);
CREATE INDEX IF NOT EXISTS idx_store_loc_map_loc ON store_location_mappings(store_location_id);

-- Stage 4: a store per workshop (src/lib/stores.js). A store is known by the workshop that owns it.
-- A stock take: what was counted on the shelf of one store, against what the book said then. The
-- difference is the correction (an 'adjust' movement in stock_moves).
CREATE TABLE IF NOT EXISTS store_counts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id     INTEGER NOT NULL REFERENCES workshops(id),
  section      TEXT NOT NULL,
  item_key     TEXT NOT NULL,
  item_name    TEXT,
  count_date   TEXT NOT NULL,                    -- YYYY-MM-DD
  book_qty     REAL NOT NULL,
  counted_qty  REAL NOT NULL,
  delta        REAL NOT NULL,                    -- counted - book
  note         TEXT,
  counted_by   INTEGER REFERENCES users(id),
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_store_counts ON store_counts(store_id, section, item_key);

-- The level at which one store reorders an item. No row = no level set.
CREATE TABLE IF NOT EXISTS store_reorder (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  store_id            INTEGER NOT NULL REFERENCES workshops(id),
  physical_store_id   INTEGER REFERENCES store_locations(id),
  section             TEXT NOT NULL,
  item_key            TEXT NOT NULL,
  level               REAL NOT NULL,
  safety_stock        REAL DEFAULT 0,
  reorder_qty         REAL DEFAULT 0,
  avg_daily_demand    REAL DEFAULT 0,
  lead_time_days      INTEGER DEFAULT 7,
  auto_calc           INTEGER DEFAULT 1,
  last_calculated_at  TEXT,
  set_by              INTEGER REFERENCES users(id),
  set_at              TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (store_id, section, item_key)
);

-- Stage 6: parts handed over to a job and brought back unused (a return note). The stock goes back
-- into the store it left; the job stops carrying their cost.
CREATE TABLE IF NOT EXISTS issue_returns (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  issue_id     INTEGER NOT NULL REFERENCES issues(id),
  qty          REAL NOT NULL,
  return_date  TEXT NOT NULL,                    -- YYYY-MM-DD
  note         TEXT,
  store_id     INTEGER REFERENCES workshops(id),
  job_part_id  INTEGER REFERENCES job_parts(id), -- the negative line that takes the cost off a job, if any
  returned_by  INTEGER REFERENCES users(id),
  created_at   TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_issue_returns ON issue_returns(issue_id);

-- Stage 7: every move of a machine from one project or site to another. The machine's current
-- project (assets.current_project_id / current_site_id) is where the last move took it; the moves
-- say where it was on any day, so a month's availability is counted at the right site.
CREATE TABLE IF NOT EXISTS asset_moves (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id         INTEGER NOT NULL REFERENCES assets(id),
  move_date        TEXT NOT NULL,                  -- YYYY-MM-DD: at the new place from this day
  from_project_id  INTEGER REFERENCES projects(id),
  from_site_id     INTEGER REFERENCES sites(id),
  to_project_id    INTEGER REFERENCES projects(id),
  to_site_id       INTEGER REFERENCES sites(id),
  note             TEXT,
  moved_by         INTEGER REFERENCES users(id),
  created_at       TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_asset_moves ON asset_moves(asset_id, move_date);

-- Stage 7: a job card sent to another workshop — who sent it, from where to where, and why. The
-- whole card moves (its costs so far go with it, S7-D6); these rows are its history.
CREATE TABLE IF NOT EXISTS job_workshop_moves (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id            INTEGER NOT NULL REFERENCES job_cards(id) ON DELETE CASCADE,
  from_workshop_id  INTEGER REFERENCES workshops(id),
  to_workshop_id    INTEGER REFERENCES workshops(id),
  reason            TEXT NOT NULL,
  moved_by          INTEGER REFERENCES users(id),
  moved_at          TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_job_ws_moves ON job_workshop_moves(job_id);
CREATE INDEX IF NOT EXISTS idx_job_ws_moves_at ON job_workshop_moves(moved_at);

-- Stores plan, Part 2: a stock take is a count session in one store (src/lib/stock_count.js). Its
-- lines keep the book figure from the start (ST-D4) and from the moment each item was counted; the
-- corrections go into stock only when head office approves (ST-D5), as store_counts rows.
CREATE TABLE IF NOT EXISTS count_sessions (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  count_no       TEXT UNIQUE,                    -- ST-2026-0001
  store_id       INTEGER NOT NULL REFERENCES workshops(id),
  kind           TEXT NOT NULL,                  -- all | general | oil | filter | tyre | battery
  scope          TEXT NOT NULL DEFAULT 'full',   -- full (every item) | quick (one item, ST-D14)
  status         TEXT NOT NULL DEFAULT 'counting', -- counting | submitted | approved | cancelled
  count_date     TEXT NOT NULL,                  -- YYYY-MM-DD the count began
  note           TEXT,
  started_by     INTEGER REFERENCES users(id),
  started_at     TEXT NOT NULL DEFAULT (datetime('now')),
  submitted_by   INTEGER REFERENCES users(id),
  submitted_at   TEXT,
  decided_by     INTEGER REFERENCES users(id),
  decided_at     TEXT,
  decision_note  TEXT                            -- why it was sent back or cancelled
);
CREATE INDEX IF NOT EXISTS idx_count_sessions ON count_sessions(store_id, status);

CREATE TABLE IF NOT EXISTS count_lines (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id      INTEGER NOT NULL REFERENCES count_sessions(id) ON DELETE CASCADE,
  section         TEXT NOT NULL,
  item_key        TEXT NOT NULL,
  item_name       TEXT,
  unit            TEXT,
  unit_price      REAL,                          -- to value the difference
  book_start      REAL NOT NULL,                 -- the book when the count began
  book_at_count   REAL,                          -- the book when this item was counted
  counted_qty     REAL,                          -- NULL = not counted yet
  containers      REAL,                          -- lubricants (ST-D16): full drums or cans …
  container_size  REAL,                          -- … of this many litres each …
  loose_qty       REAL,                          -- … plus the part-used one, by dip reading
  note            TEXT,
  added           INTEGER NOT NULL DEFAULT 0,    -- found on the shelf, not on the list
  counted_by      INTEGER REFERENCES users(id),
  counted_on      TEXT,                          -- YYYY-MM-DD
  counted_at      TEXT,
  seen_count_id   INTEGER,                       -- the item's last correction (store_counts.id) when counted
  UNIQUE (session_id, section, item_key)
);
CREATE INDEX IF NOT EXISTS idx_count_lines ON count_lines(session_id);

-- Stores plan, Part 4: every tyre by its serial number, like the batteries (ST-D7). A tyre is fixed
-- to a vehicle and a wheel position when it is issued, and its story — fitted, taken off, repaired,
-- retreaded, claimed on warranty, scrapped, sold — is kept as events (src/lib/tb_units.js).
CREATE TABLE IF NOT EXISTS tyres (
  id                INTEGER PRIMARY KEY AUTOINCREMENT,
  serial_no         TEXT NOT NULL UNIQUE,
  spec_id           INTEGER REFERENCES tb_specs(id),
  brand             TEXT,
  state             TEXT NOT NULL DEFAULT 'in_store', -- in_store | installed | removed | repair | retread | warranty | scrap | lost | disposed
  current_asset_id  INTEGER REFERENCES assets(id),
  position          TEXT,                              -- FL, FR, RL1, RR1, SPARE … while fitted
  store_id          INTEGER REFERENCES workshops(id),
  warranty_date     TEXT,
  photo_path        TEXT,                              -- the cover: the first of tyre_photos
  created_at        TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tyres_asset ON tyres(current_asset_id, position);

CREATE TABLE IF NOT EXISTS tyre_photos (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tyre_id     INTEGER NOT NULL REFERENCES tyres(id) ON DELETE CASCADE,
  seq         INTEGER NOT NULL DEFAULT 1,
  photo       TEXT NOT NULL,              -- data:image/...;base64,...
  note        TEXT,
  uploaded_by INTEGER REFERENCES users(id),
  uploaded_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tyre_photos ON tyre_photos(tyre_id, seq);

CREATE TABLE IF NOT EXISTS tyre_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tyre_id       INTEGER NOT NULL REFERENCES tyres(id) ON DELETE CASCADE,
  event_type    TEXT NOT NULL,                 -- add | install | remove | repair | retread | warranty | scrap | lost | return | dispose
  from_asset_id INTEGER REFERENCES assets(id),
  to_asset_id   INTEGER REFERENCES assets(id),
  position      TEXT,
  km_reading    REAL,
  reason        TEXT,
  issue_id      INTEGER REFERENCES tyre_battery_issues(id),
  user_id       INTEGER REFERENCES users(id),
  event_date    TEXT NOT NULL DEFAULT (date('now')),
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tyre_events ON tyre_events(tyre_id);

-- Stores plan, Part 4: a disposal note — scrap tyres, scrap batteries, other scrap parts and waste
-- oil, sold or taken away. A manager approves it, with the buyer, the amount and the date (ST-D9);
-- the tyres and batteries on it are then disposed of in their registers.
CREATE TABLE IF NOT EXISTS disposals (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  disposal_no   TEXT UNIQUE,                   -- DN-2026-0001
  store_id      INTEGER REFERENCES workshops(id),
  status        TEXT NOT NULL DEFAULT 'open',  -- open | approved | cancelled
  buyer         TEXT,
  amount        REAL,                          -- what the buyer pays (Rs)
  sale_date     TEXT,                          -- YYYY-MM-DD it leaves the store
  note          TEXT,
  created_by    INTEGER REFERENCES users(id),
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  decided_by    INTEGER REFERENCES users(id),
  decided_at    TEXT,
  decision_note TEXT
);
CREATE INDEX IF NOT EXISTS idx_disposals ON disposals(status, store_id);

CREATE TABLE IF NOT EXISTS disposal_lines (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  disposal_id  INTEGER NOT NULL REFERENCES disposals(id) ON DELETE CASCADE,
  kind         TEXT NOT NULL CHECK (kind IN ('tyre','battery','part','waste_oil')),
  tyre_id      INTEGER REFERENCES tyres(id),
  battery_id   INTEGER REFERENCES batteries(id),
  description  TEXT,
  qty          REAL NOT NULL DEFAULT 1,
  unit         TEXT                            -- nos | L | kg
);
CREATE INDEX IF NOT EXISTS idx_disposal_lines ON disposal_lines(disposal_id);

-- Job cards plan, Part 2: why a card in the workshop is not being worked on (JC-D5). The newest row
-- given since the card was last worked on is its reason now; older ones are its history. "Waiting
-- for parts" is not stored: it is read from the Stores list (src/lib/jobs_flow.js).
CREATE TABLE IF NOT EXISTS job_hold_reasons (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id    INTEGER NOT NULL REFERENCES job_cards(id) ON DELETE CASCADE,
  reason    TEXT NOT NULL,          -- waiting_mechanic | waiting_parts | outside_repair | waiting_decision | vehicle_away | other
  note      TEXT,
  set_by    INTEGER REFERENCES users(id),
  set_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_job_hold_reasons ON job_hold_reasons(job_id, id);

-- ===========================================================================
-- Workshop Tools, Mechanic Toolboxes, Daily Store Issues & Scrap Workflow
-- ===========================================================================

CREATE TABLE IF NOT EXISTS workshop_tools (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  tool_code           TEXT UNIQUE NOT NULL,             -- e.g. TL-MECH-001, TL-COM-014
  name                TEXT NOT NULL,                    -- Tool title / description
  category            TEXT NOT NULL DEFAULT 'hand_tool',-- hand_tool, power_tool, pneumatic, measuring, lifting, welding, special
  type                TEXT NOT NULL DEFAULT 'common',   -- 'common' (shared workshop tool) | 'mechanic' (assigned toolbox)
  mechanic_id         INTEGER REFERENCES mechanics(id) ON DELETE SET NULL,
  mechanic_name       TEXT,                             -- Denormalized for display & history
  toolbox_name        TEXT,                             -- e.g. "Sunil's Heavy Tool Chest"
  brand               TEXT,                             -- e.g. Koken, Makita, Snap-on, Stanley
  model_no            TEXT,
  serial_no           TEXT,
  specifications      TEXT,
  workshop_id         INTEGER REFERENCES workshops(id) ON DELETE SET NULL,
  store_id            INTEGER,
  location            TEXT,                             -- Tool Crib / Locker / Bay
  purchase_date       TEXT,                             -- YYYY-MM-DD
  purchase_cost       REAL DEFAULT 0,
  replacement_cost    REAL DEFAULT 0,
  condition           TEXT NOT NULL DEFAULT 'good',     -- 'good', 'fair', 'worn', 'damaged', 'broken', 'scrapped'
  status              TEXT NOT NULL DEFAULT 'in_store', -- 'in_store', 'issued', 'in_use', 'damaged', 'pending_scrap', 'scrapped', 'missing'
  active              INTEGER NOT NULL DEFAULT 1,       -- 0 when scrapped
  notes               TEXT,
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tools_type ON workshop_tools(type, active);
CREATE INDEX IF NOT EXISTS idx_tools_mech ON workshop_tools(mechanic_id);
CREATE INDEX IF NOT EXISTS idx_tools_status ON workshop_tools(status);

CREATE TABLE IF NOT EXISTS tool_issue_logs (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  log_no              TEXT UNIQUE NOT NULL,             -- e.g. TIL-2026-0001
  tool_id             INTEGER NOT NULL REFERENCES workshop_tools(id),
  mechanic_id         INTEGER REFERENCES mechanics(id),
  issued_to_name      TEXT NOT NULL,                    -- Borrower name
  job_id              INTEGER REFERENCES job_cards(id), -- Optional job card link
  job_no              TEXT,
  issue_date          TEXT NOT NULL,                    -- YYYY-MM-DD
  issue_time          TEXT,                             -- HH:MM
  condition_out       TEXT NOT NULL DEFAULT 'good',
  issued_by           INTEGER NOT NULL REFERENCES users(id),
  issued_by_name      TEXT,
  purpose             TEXT,                             -- Task / purpose
  expected_return_date TEXT,
  return_date         TEXT,                             -- YYYY-MM-DD (NULL while out)
  return_time         TEXT,                             -- HH:MM
  condition_in        TEXT,                             -- 'good', 'fair', 'damaged', 'broken', 'missing'
  received_by         INTEGER REFERENCES users(id),
  received_by_name    TEXT,
  return_notes        TEXT,
  status              TEXT NOT NULL DEFAULT 'issued',   -- 'issued', 'returned', 'damaged_on_return', 'scrapped', 'lost'
  created_at          TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tool_logs_date ON tool_issue_logs(issue_date);
CREATE INDEX IF NOT EXISTS idx_tool_logs_status ON tool_issue_logs(status);

CREATE TABLE IF NOT EXISTS tool_scrap_requests (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  request_no          TEXT UNIQUE NOT NULL,             -- e.g. TSR-2026-0001
  tool_id             INTEGER NOT NULL REFERENCES workshop_tools(id),
  tool_code           TEXT NOT NULL,
  tool_name           TEXT NOT NULL,
  type                TEXT NOT NULL DEFAULT 'common',   -- 'common' | 'mechanic'
  mechanic_id         INTEGER REFERENCES mechanics(id),
  mechanic_name       TEXT,                             -- Specific mechanic whose tool broke
  damage_date         TEXT NOT NULL,                    -- YYYY-MM-DD
  damage_reason       TEXT NOT NULL,                    -- Cause of damage / breakage
  incident_description TEXT,
  reported_by         INTEGER NOT NULL REFERENCES users(id),
  reported_by_name    TEXT,
  reported_at         TEXT NOT NULL DEFAULT (datetime('now')),
  status              TEXT NOT NULL DEFAULT 'pending_approval', -- 'pending_approval', 'approved', 'rejected', 'under_repair'
  engineer_id         INTEGER REFERENCES users(id),     -- Engineer who reviewed
  engineer_name       TEXT,
  engineer_role       TEXT,                             -- "Mechanical Engineer" / "Assistant Engineer"
  engineer_decision   TEXT,                             -- 'approved', 'rejected', 'repair'
  engineer_remarks    TEXT,                             -- Technical assessment notes
  engineer_signature  TEXT,                             -- e-signature image or data URI
  decided_at          TEXT,
  scrap_date          TEXT,
  scrap_bin_ref       TEXT,                             -- e.g. "Scrap Yard Bin A"
  replacement_requested INTEGER NOT NULL DEFAULT 0,
  replacement_mrn_id  INTEGER,
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_tool_scrap_status ON tool_scrap_requests(status);

-- ---------------------------------------------------------------------------
-- VEHICLE DOCUMENTS & RENEWAL MONITORING (Operations Module)
-- ---------------------------------------------------------------------------

-- 1. Statutory & Company Document Type Catalog
CREATE TABLE IF NOT EXISTS vehicle_doc_types (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  code                TEXT NOT NULL UNIQUE,       -- 'cr', 'revenue_licence', 'insurance', 'emission', 'fitness', 'permit', 'company_doc'
  name                TEXT NOT NULL,              -- 'Certificate of Registration', 'Revenue Licence', etc.
  category            TEXT NOT NULL DEFAULT 'statutory', -- 'master' | 'statutory' | 'permit' | 'company'
  is_renewable        INTEGER NOT NULL DEFAULT 1, -- 0 for CR, 1 for RL/Insurance/Emission/Fitness
  is_master           INTEGER NOT NULL DEFAULT 0, -- 1 for CR (permanent vehicle identity master)
  default_remind_days INTEGER NOT NULL DEFAULT 30,-- Default reminder threshold (30 days / 1 month)
  applies_to_classes  TEXT,                       -- JSON array or NULL for all: '["vehicle", "plant"]'
  requires_fitness    INTEGER NOT NULL DEFAULT 0, -- Heavy / commercial vehicles flag
  sort_order          INTEGER NOT NULL DEFAULT 0,
  active              INTEGER NOT NULL DEFAULT 1,
  created_at          TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_vdoc_types_code ON vehicle_doc_types(code);

-- 2. Vehicle Document Container (Links document type to specific asset/vehicle)
CREATE TABLE IF NOT EXISTS vehicle_documents (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id            INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  doc_type_id         INTEGER NOT NULL REFERENCES vehicle_doc_types(id),
  is_required         INTEGER NOT NULL DEFAULT 1, -- 1 = required for this vehicle
  is_exempt           INTEGER NOT NULL DEFAULT 0, -- 1 = formally exempt (laid-up / off-road)
  exemption_reason    TEXT,
  exemption_date      TEXT,
  exemption_by        INTEGER REFERENCES users(id),
  current_version_id  INTEGER,                    -- Pointer to active, verified version in vehicle_doc_versions
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at          TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(asset_id, doc_type_id)
);
CREATE INDEX IF NOT EXISTS idx_vdocs_asset ON vehicle_documents(asset_id);
CREATE INDEX IF NOT EXISTS idx_vdocs_type ON vehicle_documents(doc_type_id);

-- 3. Document Versions (Immutable historical record of every issued certificate period)
CREATE TABLE IF NOT EXISTS vehicle_doc_versions (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id         INTEGER NOT NULL REFERENCES vehicle_documents(id) ON DELETE CASCADE,
  version_no          INTEGER NOT NULL DEFAULT 1,
  doc_number          TEXT NOT NULL,              -- Certificate / Licence / Policy number
  issuer_name         TEXT,                       -- DMT Western Province, SLIC, CleanCo, Laughs, etc.
  issue_date          TEXT NOT NULL,              -- YYYY-MM-DD
  valid_from          TEXT NOT NULL,              -- YYYY-MM-DD
  valid_until         TEXT NOT NULL,              -- YYYY-MM-DD (Statutory expiration date)
  valid_until_time    TEXT,                       -- Optional specific time (e.g. 23:59:59)
  cost_amount         REAL DEFAULT 0,             -- Statutory renewal fee / premium / test charge (Rs.)
  policy_type         TEXT,                       -- 'comprehensive', 'third_party', 'standard_test', etc.
  responsible_user_id INTEGER REFERENCES users(id),-- Action owner / assigned transport officer
  notes               TEXT,                       -- Exceptions, pending endorsements, failed test notes
  status              TEXT NOT NULL DEFAULT 'draft', -- 'draft' | 'pending_verification' | 'verified' | 'superseded' | 'cancelled'
  verified_by         INTEGER REFERENCES users(id),
  verified_at         TEXT,
  verification_notes  TEXT,
  created_by          INTEGER REFERENCES users(id),
  created_at          TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_vdoc_versions_doc ON vehicle_doc_versions(document_id);
CREATE INDEX IF NOT EXISTS idx_vdoc_versions_valid ON vehicle_doc_versions(valid_until);
CREATE INDEX IF NOT EXISTS idx_vdoc_versions_status ON vehicle_doc_versions(status);

-- 4. Document Attachments (PDF certificates, payment receipts, temporary cover notes)
CREATE TABLE IF NOT EXISTS vehicle_doc_attachments (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  version_id          INTEGER NOT NULL REFERENCES vehicle_doc_versions(id) ON DELETE CASCADE,
  kind                TEXT NOT NULL,              -- 'certificate', 'receipt', 'temporary_slip', 'application_ack', 'supporting'
  original_filename   TEXT NOT NULL,
  stored_filename     TEXT NOT NULL,
  file_path           TEXT NOT NULL,              -- Relative to storage root
  mime_type           TEXT NOT NULL,              -- 'application/pdf', 'image/jpeg', 'image/png'
  file_size           INTEGER NOT NULL,
  sha256              TEXT NOT NULL,
  uploaded_by         INTEGER REFERENCES users(id),
  uploaded_at         TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_vdoc_attachments_ver ON vehicle_doc_attachments(version_id);

-- 5. Renewal Tasks & Preparation Checklist (Work-in-progress renewal tracker)
CREATE TABLE IF NOT EXISTS vehicle_renewal_tasks (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id         INTEGER NOT NULL REFERENCES vehicle_documents(id) ON DELETE CASCADE,
  target_version_id   INTEGER REFERENCES vehicle_doc_versions(id),
  stage               TEXT NOT NULL DEFAULT 'not_started',
  -- 'not_started' | 'assigned' | 'preparing' | 'appointment_booked' | 'application_submitted' |
  -- 'awaiting_document' | 'pending_verification' | 'completed' | 'returned'
  assigned_to         INTEGER REFERENCES users(id),
  target_date         TEXT,                       -- Internal readiness target date before statutory expiry
  checklist_json      TEXT,                       -- Serialized JSON prerequisite checklist evaluation
  estimated_cost      REAL DEFAULT 0,
  actual_cost         REAL DEFAULT 0,
  temporary_receipt_no TEXT,
  completed_at        TEXT,
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at          TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_vrenewal_tasks_doc ON vehicle_renewal_tasks(document_id);
CREATE INDEX IF NOT EXISTS idx_vrenewal_tasks_stage ON vehicle_renewal_tasks(stage);
CREATE INDEX IF NOT EXISTS idx_vrenewal_tasks_assign ON vehicle_renewal_tasks(assigned_to);

-- 6. Notification & Delivery Log (Deduplicated audit trail for expiry reminders)
CREATE TABLE IF NOT EXISTS vehicle_doc_reminders (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  version_id          INTEGER NOT NULL REFERENCES vehicle_doc_versions(id) ON DELETE CASCADE,
  stage               TEXT NOT NULL,              -- '1_month', '14_days', '7_days', '3_days', '1_day', 'expiry_day', 'overdue'
  recipient_id        INTEGER NOT NULL REFERENCES users(id),
  channel             TEXT NOT NULL DEFAULT 'in_app', -- 'in_app', 'digest', 'email'
  sent_at             TEXT NOT NULL DEFAULT (datetime('now')),
  acknowledged_at     TEXT,
  UNIQUE(version_id, stage, recipient_id)
);
CREATE INDEX IF NOT EXISTS idx_vdoc_reminders_ver ON vehicle_doc_reminders(version_id);
CREATE INDEX IF NOT EXISTS idx_vdoc_reminders_stage ON vehicle_doc_reminders(stage);

-- Workshop Monthly Overheads (Daily Cost Reporting)
CREATE TABLE IF NOT EXISTS workshop_monthly_overheads (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  workshop_id         INTEGER NOT NULL DEFAULT 1,
  year_month          TEXT NOT NULL,
  electricity_cost    REAL NOT NULL DEFAULT 60000.0,
  internet_bill       REAL NOT NULL DEFAULT 5000.0,
  telephone_allowance REAL NOT NULL DEFAULT 13250.0,
  travelling_allowance REAL NOT NULL DEFAULT 0.0,
  other_expenses      REAL NOT NULL DEFAULT 5000.0,
  notes               TEXT,
  updated_by          INTEGER REFERENCES users(id),
  updated_at          TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(workshop_id, year_month)
);
CREATE INDEX IF NOT EXISTS idx_workshop_overheads_ym ON workshop_monthly_overheads(year_month);

-- ===========================================================================
-- Galagedara / Multi-Site Running Charts & Standard Fuel Consumption Rates
-- ===========================================================================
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

-- ---------------------------------------------------------------------------
-- Job Card Section-Wise Photo Inspections (Before Work & After Work)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS job_card_inspections (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  job_card_id  INTEGER NOT NULL REFERENCES job_cards(id) ON DELETE CASCADE,
  stage        TEXT NOT NULL CHECK (stage IN ('BEFORE_WORK', 'AFTER_WORK')),
  section      TEXT NOT NULL CHECK (section IN ('EXTERIOR', 'INTERIOR', 'ENGINE_MECHANICAL', 'HYDRAULIC', 'OIL_LEVELS', 'OTHER')),
  notes        TEXT,
  updated_by   INTEGER REFERENCES users(id),
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at   TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(job_card_id, stage, section)
);

CREATE TABLE IF NOT EXISTS job_card_inspection_photos (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  inspection_id   INTEGER REFERENCES job_card_inspections(id) ON DELETE SET NULL,
  job_card_id     INTEGER NOT NULL REFERENCES job_cards(id) ON DELETE CASCADE,
  stage           TEXT NOT NULL CHECK (stage IN ('BEFORE_WORK', 'AFTER_WORK')),
  section         TEXT NOT NULL CHECK (section IN ('EXTERIOR', 'INTERIOR', 'ENGINE_MECHANICAL', 'HYDRAULIC', 'OIL_LEVELS', 'OTHER')),
  file_path       TEXT NOT NULL,
  image_url       TEXT NOT NULL,
  file_name       TEXT NOT NULL,
  mime_type       TEXT NOT NULL,
  file_size       INTEGER NOT NULL DEFAULT 0,
  caption         TEXT,
  uploaded_by_id  INTEGER REFERENCES users(id),
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_jci_job_stage ON job_card_inspections(job_card_id, stage);
CREATE INDEX IF NOT EXISTS idx_jcip_job_stage_section ON job_card_inspection_photos(job_card_id, stage, section, created_at);

-- ---------------------------------------------------------------------------
-- Unique Part Numbers, Per-Store Live Balances & Immutable Stock Ledger
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS part_number_sequences (
  prefix     TEXT PRIMARY KEY,
  label      TEXT NOT NULL,
  last_seq   INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS stock_item_balances (
  stock_item_id INTEGER NOT NULL REFERENCES stock_items(id),
  store_id      INTEGER NOT NULL,
  on_hand_qty   REAL NOT NULL DEFAULT 0,
  reserved_qty  REAL NOT NULL DEFAULT 0,
  baseline_date TEXT,
  updated_at    TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (stock_item_id, store_id)
);

CREATE TABLE IF NOT EXISTS stock_transactions (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  txn_no          TEXT NOT NULL UNIQUE,
  stock_item_id   INTEGER NOT NULL REFERENCES stock_items(id),
  part_number     TEXT NOT NULL,
  store_id        INTEGER NOT NULL,
  txn_type        TEXT NOT NULL CHECK(txn_type IN (
                    'OPENING_BALANCE','GRN_IN','ISSUE_OUT','RETURN_IN',
                    'ADJUSTMENT','TRANSFER_IN','TRANSFER_OUT'
                  )),
  qty_delta       REAL NOT NULL,
  balance_before  REAL NOT NULL,
  balance_after   REAL NOT NULL,
  unit_cost       REAL,
  total_value     REAL,
  ref_type        TEXT,
  ref_id          INTEGER,
  ref_no          TEXT,
  job_id          INTEGER,
  asset_id        INTEGER,
  recipient_name  TEXT,
  notes           TEXT,
  created_by      INTEGER,
  created_by_name TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_stock_balances_store ON stock_item_balances(store_id, stock_item_id);
CREATE INDEX IF NOT EXISTS idx_stx_item_date ON stock_transactions(stock_item_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_stx_store_item ON stock_transactions(store_id, stock_item_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_stx_ref ON stock_transactions(ref_type, ref_id);
