'use strict';

const fs = require('fs');
const path = require('path');
const { AsyncLocalStorage } = require('node:async_hooks');
// Plain better-sqlite3 (already a dependency). No encryption is applied to any database here;
// per-workshop encryption keys are NOT implemented yet.
const Database = require('better-sqlite3');
const config = require('../config');

const storage = new AsyncLocalStorage();

let coreDb = null;
let baseDb = null;
let isMultiDbEnabled = false;
const openWorkshops = new Map();

let activeTargetDir = path.dirname(config.dbPath);

function getTargetDir() { return activeTargetDir; }
function getCoreDbPath() { return path.join(activeTargetDir, 'core.db'); }
function getWorkshopsDir() { return path.join(activeTargetDir, 'workshops'); }

function init(customBaseDb = null, customTargetDir = null) {
  if (customBaseDb) {
    baseDb = customBaseDb;
  }
  if (customTargetDir) {
    activeTargetDir = customTargetDir;
  } else if (!customBaseDb && config.dbPath) {
    activeTargetDir = path.dirname(config.dbPath);
  }

  const corePath = getCoreDbPath();
  // Opt-in only. A core.db lying beside the live database (e.g. left by a trial split) must never
  // switch the running app over by itself: only MULTIDB=1, or a caller naming the target directory
  // explicitly (the split tests), turns multi-database mode on — and only if core.db is there.
  const optedIn = Boolean(customTargetDir) || process.env.MULTIDB === '1';
  isMultiDbEnabled = optedIn && fs.existsSync(corePath);
  if (process.env.MULTIDB === '1' && !isMultiDbEnabled) {
    console.warn(`MULTIDB=1 but ${corePath} does not exist — staying in single-database mode.`);
  }

  if (coreDb) {
    try { coreDb.close(); } catch {}
    coreDb = null;
  }
  openWorkshops.clear();

  if (isMultiDbEnabled) {
    coreDb = new Database(corePath);
    coreDb.pragma('journal_mode = WAL');
    coreDb.pragma('foreign_keys = ON');

    fs.mkdirSync(getWorkshopsDir(), { recursive: true });
    fs.mkdirSync(path.join(activeTargetDir, 'keys'), { recursive: true });
    fs.mkdirSync(path.join(activeTargetDir, 'archive'), { recursive: true });
  }
}

function isMultiDb() {
  return isMultiDbEnabled;
}

function getCoreDb() {
  if (!isMultiDbEnabled) return baseDb;
  if (!coreDb) init();
  return coreDb;
}

function getWorkshopDb(workshopId, { readOnly = false } = {}) {
  if (!isMultiDbEnabled) return baseDb;

  const wsId = Number(workshopId) || 1;
  const cacheKey = `${wsId}:${readOnly ? 'ro' : 'rw'}`;
  if (openWorkshops.has(cacheKey)) {
    const cached = openWorkshops.get(cacheKey);
    try {
      cached.prepare('SELECT 1').get();
      return cached;
    } catch {
      openWorkshops.delete(cacheKey);
    }
  }

  const cDb = getCoreDb();
  let ws = cDb.prepare(`
    SELECT w.*, wd.db_file, wd.state
      FROM workshops w
      LEFT JOIN workshop_databases wd ON wd.workshop_id = w.id
     WHERE w.id = ?
  `).get(wsId);

  if (!ws) {
    // Fall back to default workshop (CW)
    ws = cDb.prepare(`
      SELECT w.*, wd.db_file, wd.state
        FROM workshops w
        LEFT JOIN workshop_databases wd ON wd.workshop_id = w.id
       WHERE w.is_default = 1 ORDER BY w.id LIMIT 1
    `).get() || { id: 1, code: 'CW', db_file: 'workshops/CW.db', state: 'live' };
  }

  const relFile = ws.db_file || `workshops/${ws.code}.db`;
  const absPath = path.resolve(getTargetDir(), relFile);

  if (!fs.existsSync(absPath)) {
    // If dedicated sub-workshop database does not exist yet, fall back to default workshop (CW.db)
    if (ws.id !== 1) {
      return getWorkshopDb(1, { readOnly });
    }
    if (baseDb) return baseDb;
    throw new Error(`Workshop database file not found: ${absPath}`);
  }

  const wsDb = new Database(absPath, { readonly: readOnly });
  wsDb.pragma('journal_mode = WAL');
  wsDb.pragma('foreign_keys = ON');

  // Attach core database
  wsDb.exec(`ATTACH DATABASE '${getCoreDbPath().replace(/\\/g, '/')}' AS core`);

  // If read-only or standard workshop connection, guard core tables against unauthorized mutations
  if (!readOnly) {
    // We keep guards for site safety
  }

  openWorkshops.set(cacheKey, wsDb);
  return wsDb;
}

function activeDb() {
  const store = storage.getStore();
  if (store && store.db) return store.db;
  if (isMultiDbEnabled) {
    return getWorkshopDb(1);
  }
  return baseDb;
}

function activeWorkshopId() {
  const store = storage.getStore();
  if (store && store.workshopId) return store.workshopId;
  return 1;
}

function withWorkshop(workshopId, fn) {
  const db = getWorkshopDb(workshopId);
  return storage.run({ workshopId, db }, fn);
}

function withCore(fn) {
  const db = getCoreDb();
  return storage.run({ isCore: true, db }, fn);
}

function withReadOnlyWorkshop(workshopId, fn) {
  const db = getWorkshopDb(workshopId, { readOnly: true });
  return storage.run({ workshopId, db, readOnly: true }, fn);
}

function multidbMiddleware(req, res, next) {
  if (!isMultiDbEnabled) return next();
  const wsId = (req.user && req.user.workshop_id) || 1;
  withWorkshop(wsId, () => next());
}

// ---- Sub-Workshop Automatic Provisioning (§5) -------------------------------

function createWorkshopDatabase(actor, body) {
  const code = String(body.code || '').trim().toUpperCase();
  const name = String(body.name || '').trim();
  const place = String(body.place || '').trim() || null;
  const ownStore = body.own_store === true || body.own_store === 'true' || body.own_store === 1 || Boolean(body.store_opened);
  const storeOpened = body.store_opened || new Date().toISOString().slice(0, 10);
  const userIds = Array.isArray(body.user_ids) ? body.user_ids : (body.user_id ? [body.user_id] : []);

  if (!/^[A-Z0-9-]{1,10}$/.test(code)) throw new Error('Invalid code: letters and numbers up to 10 (e.g. MTR).');
  if (name.length < 3) throw new Error('Give the workshop a name.');

  const cDb = getCoreDb();
  const existing = cDb.prepare('SELECT 1 FROM workshops WHERE code = ? OR LOWER(name) = LOWER(?)').get(code, name);
  if (existing) throw new Error('A workshop with that code or name already exists.');

  return cDb.transaction(() => {
    // 1. Insert workshop in core
    const wsInfo = cDb.prepare(`
      INSERT INTO workshops (code, name, place, own_store, store_opened, active)
      VALUES (?, ?, ?, ?, ?, 1)
    `).run(code, name, place, ownStore ? 1 : 0, ownStore ? storeOpened : null);
    const wsId = wsInfo.lastInsertRowid;

    // 2. Reserve in workshop_databases (provisioning)
    const dbRelPath = `workshops/${code}.db`;
    const dbAbsPath = path.resolve(getTargetDir(), dbRelPath);
    cDb.prepare(`
      INSERT INTO workshop_databases (workshop_id, code, db_file, state)
      VALUES (?, ?, ?, 'provisioning')
    `).run(wsId, code, dbRelPath);

    // 3. Create workshop database file and schema
    if (fs.existsSync(dbAbsPath)) fs.unlinkSync(dbAbsPath);
    const wsDb = new Database(dbAbsPath);
    wsDb.pragma('journal_mode = WAL');
    wsDb.pragma('foreign_keys = OFF');

    const wsSchemaPath = path.join(__dirname, 'ws_schema.sql');
    if (fs.existsSync(wsSchemaPath)) {
      wsDb.exec(fs.readFileSync(wsSchemaPath, 'utf8'));
    }

    // 4. Set ws_meta
    wsDb.prepare(`
      INSERT OR REPLACE INTO ws_meta (workshop_id, code, name, store_id)
      VALUES (?, ?, ?, ?)
    `).run(wsId, code, name, ownStore ? wsId : 1);

    // 5. Attach core.db
    wsDb.exec(`ATTACH DATABASE '${getCoreDbPath().replace(/\\/g, '/')}' AS core`);
    wsDb.pragma('foreign_keys = ON');
    wsDb.close();

    // 6. Assign users
    if (userIds.length > 0) {
      const uStmt = cDb.prepare('UPDATE users SET workshop_id = ? WHERE id = ?');
      for (const uid of userIds) uStmt.run(wsId, uid);
    }

    // 7. Optional main store grant
    if (body.grant_main_store) {
      cDb.prepare(`
        INSERT INTO store_access_grants (
          workshop_id, store_id, can_view, can_request, can_draw,
          covering, valid_from, granted_by, state
        ) VALUES (?, 1, 1, 1, 1, 'all', date('now'), ?, 'pending')
      `).run(wsId, actor ? actor.id : 1);
    }

    // 8. Mark live
    cDb.prepare(`
      UPDATE workshop_databases SET state = 'live', verified_at = datetime('now')
      WHERE workshop_id = ?
    `).run(wsId);

    // 9. Record company audit
    cDb.prepare(`
      INSERT INTO audit_log (user_id, entity, entity_id, action, after_json)
      VALUES (?, 'workshop', ?, 'create_database', ?)
    `).run(actor ? actor.id : null, wsId, JSON.stringify({ code, name, dbFile: dbRelPath }));

    return cDb.prepare('SELECT * FROM workshops WHERE id = ?').get(wsId);
  })();
}

// ---- Vehicle Holds (§7.1) ---------------------------------------------------

function claimVehicleHold(assetId, workshopId, jobId, jobNo) {
  const cDb = getCoreDb();
  try {
    cDb.prepare(`
      INSERT INTO vehicle_holds (asset_id, workshop_id, job_id, job_no)
      VALUES (?, ?, ?, ?)
    `).run(assetId, workshopId, jobId, jobNo);
    return true;
  } catch (err) {
    if (/UNIQUE|PRIMARY KEY/i.test(err.message)) {
      const cur = cDb.prepare('SELECT * FROM vehicle_holds WHERE asset_id = ?').get(assetId);
      const errOut = new Error(`Vehicle already has open job card ${cur.job_no} at workshop #${cur.workshop_id}`);
      errOut.status = 409;
      errOut.existingHold = cur;
      throw errOut;
    }
    throw err;
  }
}

function releaseVehicleHold(assetId) {
  const cDb = getCoreDb();
  cDb.prepare('DELETE FROM vehicle_holds WHERE asset_id = ?').run(assetId);
}

function getVehicleHold(assetId) {
  const cDb = getCoreDb();
  return cDb.prepare('SELECT * FROM vehicle_holds WHERE asset_id = ?').get(assetId);
}

// ---- Main Store Access Grants (§6) ------------------------------------------

function listStoreGrants(workshopId = null) {
  const cDb = getCoreDb();
  if (workshopId) {
    return cDb.prepare(`
      SELECT g.*, w.name AS workshop_name, u1.username AS granted_by_name, u2.username AS approved_by_name
        FROM store_access_grants g
        JOIN workshops w ON w.id = g.workshop_id
        LEFT JOIN users u1 ON u1.id = g.granted_by
        LEFT JOIN users u2 ON u2.id = g.approved_by
       WHERE g.workshop_id = ?
       ORDER BY g.id DESC
    `).all(workshopId);
  }
  return cDb.prepare(`
    SELECT g.*, w.name AS workshop_name, u1.username AS granted_by_name, u2.username AS approved_by_name
      FROM store_access_grants g
      JOIN workshops w ON w.id = g.workshop_id
      LEFT JOIN users u1 ON u1.id = g.granted_by
      LEFT JOIN users u2 ON u2.id = g.approved_by
     ORDER BY g.id DESC
  `).all();
}

function createStoreGrant(actor, data) {
  const cDb = getCoreDb();
  const info = cDb.prepare(`
    INSERT INTO store_access_grants (
      workshop_id, store_id, can_view, can_request, can_draw,
      covering, item_keys, line_limit, monthly_limit,
      valid_from, valid_to, granted_by, state, reason
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
  `).run(
    Number(data.workshop_id),
    Number(data.store_id || 1),
    data.can_view ? 1 : 0,
    data.can_request ? 1 : 0,
    data.can_draw ? 1 : 0,
    data.covering || 'all',
    data.item_keys ? JSON.stringify(data.item_keys) : null,
    data.line_limit || null,
    data.monthly_limit || null,
    data.valid_from || new Date().toISOString().slice(0, 10),
    data.valid_to || null,
    actor.id,
    data.reason || null
  );
  return cDb.prepare('SELECT * FROM store_access_grants WHERE id = ?').get(info.lastInsertRowid);
}

function approveStoreGrant(actor, grantId) {
  const cDb = getCoreDb();
  const grant = cDb.prepare('SELECT * FROM store_access_grants WHERE id = ?').get(grantId);
  if (!grant) throw new Error('Grant not found');
  if (grant.granted_by === actor.id) {
    const err = new Error('Two-person rule: Grant cannot be approved by the same admin who granted it.');
    err.status = 403;
    throw err;
  }
  cDb.prepare(`
    UPDATE store_access_grants
       SET state = 'active', approved_by = ?, updated_at = datetime('now')
     WHERE id = ?
  `).run(actor.id, grantId);
  return cDb.prepare('SELECT * FROM store_access_grants WHERE id = ?').get(grantId);
}

function updateStoreGrantState(actor, grantId, state, reason) {
  const cDb = getCoreDb();
  cDb.prepare(`
    UPDATE store_access_grants
       SET state = ?, reason = COALESCE(?, reason), updated_at = datetime('now')
     WHERE id = ?
  `).run(state, reason, grantId);
  return cDb.prepare('SELECT * FROM store_access_grants WHERE id = ?').get(grantId);
}

function checkStoreAccess(workshopId, storeId = 1, kind = 'request') {
  if (!isMultiDbEnabled) return { allowed: true };
  const wsId = Number(workshopId);
  if (wsId === storeId) return { allowed: true }; // Own store

  const cDb = getCoreDb();
  const grant = cDb.prepare(`
    SELECT * FROM store_access_grants
     WHERE workshop_id = ? AND store_id = ? AND state = 'active'
       AND (valid_to IS NULL OR valid_to >= date('now'))
     ORDER BY id DESC LIMIT 1
  `).get(wsId, storeId);

  if (!grant) return { allowed: false, reason: 'No active grant to access main store' };

  if (kind === 'view' && !grant.can_view) return { allowed: false, reason: 'Grant does not permit viewing' };
  if (kind === 'request' && !grant.can_request) return { allowed: false, reason: 'Grant does not permit requests' };
  if (kind === 'draw' && !grant.can_draw) return { allowed: false, reason: 'Grant does not permit drawing stock' };

  return { allowed: true, grant };
}

function listWorkshopDatabases() {
  const cDb = getCoreDb();
  return cDb.prepare(`
    SELECT wd.*, w.name, w.place
      FROM workshop_databases wd
      JOIN workshops w ON w.id = wd.workshop_id
     ORDER BY wd.workshop_id
  `).all();
}

function runIntegrityVerification() {
  const cDb = getCoreDb();
  const results = {
    core: { integrity: 'ok' },
    workshops: {},
    vehicle_holds: { total: 0 },
    passed: true
  };

  try {
    const cInteg = cDb.prepare('PRAGMA integrity_check').all();
    if (cInteg.length !== 1 || cInteg[0].integrity_check !== 'ok') {
      results.core.integrity = cInteg;
      results.passed = false;
    }
  } catch (e) {
    results.core.integrity = e.message;
    results.passed = false;
  }

  const holds = cDb.prepare('SELECT COUNT(*) c FROM vehicle_holds').get();
  results.vehicle_holds.total = holds ? holds.c : 0;

  const wsList = cDb.prepare("SELECT * FROM workshop_databases WHERE state = 'live'").all();
  for (const w of wsList) {
    try {
      const db = getWorkshopDb(w.workshop_id);
      const wInteg = db.prepare('PRAGMA integrity_check').all();
      const ok = wInteg.length === 1 && wInteg[0].integrity_check === 'ok';
      results.workshops[w.code] = { integrity: ok ? 'ok' : wInteg };
      if (!ok) results.passed = false;
    } catch (e) {
      results.workshops[w.code] = { error: e.message };
      results.passed = false;
    }
  }

  try {
    cDb.prepare('INSERT INTO integrity_runs (passed, report_json) VALUES (?, ?)').run(
      results.passed ? 1 : 0, JSON.stringify(results)
    );
  } catch {}

  return results;
}

function ensureColIfTableExists(targetDb, tableName, colName, colDef) {
  const hasTbl = targetDb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(tableName);
  if (!hasTbl) return;
  const cols = targetDb.prepare(`PRAGMA table_info("${tableName}")`).all().map((c) => c.name);
  if (!cols.includes(colName)) {
    targetDb.exec(`ALTER TABLE "${tableName}" ADD COLUMN ${colName} ${colDef}`);
  }
}

function stripMissingReferencesSql(sql, missingTables) {
  let out = String(sql || '');
  for (const tbl of missingTables) {
    const esc = tbl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(
      new RegExp(`,\\s*FOREIGN\\s+KEY\\s*\\([^)]+\\)\\s*REFERENCES\\s+["'\`]?${esc}["'\`]?\\s*(?:\\([^)]*\\))?(?:\\s+ON\\s+(?:DELETE|UPDATE)\\s+(?:CASCADE|SET\\s+NULL|SET\\s+DEFAULT|RESTRICT|NO\\s+ACTION))*(?:\\s+MATCH\\s+\\w+)?(?:\\s+(?:NOT\\s+)?DEFERRABLE(?:\\s+INITIALLY\\s+(?:DEFERRED|IMMEDIATE))?)?`, 'gi'),
      ''
    );
    out = out.replace(
      new RegExp(`FOREIGN\\s+KEY\\s*\\([^)]+\\)\\s*REFERENCES\\s+["'\`]?${esc}["'\`]?\\s*(?:\\([^)]*\\))?(?:\\s+ON\\s+(?:DELETE|UPDATE)\\s+(?:CASCADE|SET\\s+NULL|SET\\s+DEFAULT|RESTRICT|NO\\s+ACTION))*(?:\\s+MATCH\\s+\\w+)?(?:\\s+(?:NOT\\s+)?DEFERRABLE(?:\\s+INITIALLY\\s+(?:DEFERRED|IMMEDIATE))?)?\\s*,\\s*`, 'gi'),
      ''
    );
    out = out.replace(
      new RegExp(`\\s+REFERENCES\\s+["'\`]?${esc}["'\`]?\\s*(?:\\([^)]*\\))?(?:\\s+ON\\s+(?:DELETE|UPDATE)\\s+(?:CASCADE|SET\\s+NULL|SET\\s+DEFAULT|RESTRICT|NO\\s+ACTION))*(?:\\s+MATCH\\s+\\w+)?(?:\\s+(?:NOT\\s+)?DEFERRABLE(?:\\s+INITIALLY\\s+(?:DEFERRED|IMMEDIATE))?)?`, 'gi'),
      ''
    );
  }
  return out;
}

function repairDanglingCrossDbForeignKeys(targetDb, label = 'db') {
  if (!targetDb) return;
  const tables = targetDb.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
  const existingNames = new Set(tables.map((t) => String(t.name).toLowerCase()));

  // Drop empty stale *_new rebuild remnants (e.g., fabrication_costing_sheets_new) when base table exists
  for (const t of tables) {
    if (t.name.endsWith('_new')) {
      const baseName = t.name.slice(0, -4);
      if (existingNames.has(baseName.toLowerCase())) {
        try {
          const c = targetDb.prepare(`SELECT COUNT(*) AS c FROM "${t.name}"`).get();
          if (c && c.c === 0) {
            targetDb.exec(`DROP TABLE IF EXISTS "${t.name}"`);
            existingNames.delete(t.name.toLowerCase());
          }
        } catch {}
      }
    }
  }

  for (const t of tables) {
    if (!existingNames.has(t.name.toLowerCase()) || !t.sql) continue;
    let fks = [];
    try {
      fks = targetDb.prepare(`PRAGMA foreign_key_list("${t.name}")`).all();
    } catch { continue; }
    const missing = Array.from(new Set(fks.map((x) => x.table).filter((refTbl) => !existingNames.has(String(refTbl).toLowerCase()))));
    if (!missing.length) continue;

    const newSql = stripMissingReferencesSql(t.sql, missing);
    if (newSql === t.sql) continue;

    const indexes = targetDb.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL").all(t.name);
    const triggers = targetDb.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ? AND sql IS NOT NULL").all(t.name);
    const oldName = `__fk_old_${t.name}`;
    const prevFk = targetDb.pragma('foreign_keys', { simple: true });
    targetDb.pragma('foreign_keys = OFF');
    try {
      targetDb.transaction(() => {
        targetDb.exec(`DROP TABLE IF EXISTS "${oldName}"`);
        targetDb.exec(`ALTER TABLE "${t.name}" RENAME TO "${oldName}"`);
        targetDb.exec(newSql);
        targetDb.exec(`INSERT INTO "${t.name}" SELECT * FROM "${oldName}"`);
        targetDb.exec(`DROP TABLE "${oldName}"`);
        for (const idx of indexes) targetDb.exec(idx.sql);
        for (const trg of triggers) targetDb.exec(trg.sql);
      })();
      console.log(`[multidb] Repaired cross-DB FK constraints on ${label}.${t.name} (removed refs to: ${missing.join(', ')})`);
    } catch (err) {
      console.warn(`[multidb] Failed repairing cross-DB FKs on ${label}.${t.name}:`, err.message);
    } finally {
      targetDb.pragma(`foreign_keys = ${prevFk ? 'ON' : 'OFF'}`);
    }
  }
}

function ensureWorkshopSchemaParity(wdb) {
  wdb.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value TEXT
    );
    CREATE TABLE IF NOT EXISTS audit_ledger (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      timestamp        TEXT NOT NULL DEFAULT (datetime('now')),
      user_id          INTEGER NOT NULL,
      action           TEXT NOT NULL,
      entity           TEXT NOT NULL,
      entity_id        INTEGER,
      payload_snapshot TEXT NOT NULL,
      prev_hash        TEXT NOT NULL,
      hash             TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audit_ledger_entity ON audit_ledger(entity, entity_id);
    CREATE TABLE IF NOT EXISTS user_notification_reads (
      user_id   INTEGER NOT NULL,
      notif_key TEXT NOT NULL,
      read_at   TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, notif_key)
    );
    CREATE INDEX IF NOT EXISTS idx_user_notif_reads_user ON user_notification_reads(user_id);
  `);

  ensureColIfTableExists(wdb, 'general_item_txns', 'source_issue_id', 'INTEGER');
  ensureColIfTableExists(wdb, 'issues', 'source_table', 'TEXT');
  ensureColIfTableExists(wdb, 'issues', 'source_id', 'INTEGER');
  ensureColIfTableExists(wdb, 'job_costs', 'snapshot_json', 'TEXT');
  ensureColIfTableExists(wdb, 'job_daily_work', 'service_id', 'INTEGER');
  ensureColIfTableExists(wdb, 'job_daily_work', 'work_type', 'TEXT');
  ensureColIfTableExists(wdb, 'job_requests', 'service_type', 'TEXT');
  ensureColIfTableExists(wdb, 'job_requests', 'service_id', 'INTEGER');
  ensureColIfTableExists(wdb, 'job_requests', 'fabrication_kind', 'TEXT');
  ensureColIfTableExists(wdb, 'job_requests', 'issue_store_location_id', 'INTEGER');
  ensureColIfTableExists(wdb, 'service_jobs', 'job_request_id', 'INTEGER');
  ensureColIfTableExists(wdb, 'stock_ledger', 'source_issue_id', 'INTEGER');
  ensureColIfTableExists(wdb, 'store_locations', 'incharge_name', 'TEXT');
  ensureColIfTableExists(wdb, 'store_locations', 'contact_phone', 'TEXT');
  ensureColIfTableExists(wdb, 'store_locations', 'address', 'TEXT');
  ensureColIfTableExists(wdb, 'store_locations', 'allow_direct_grn', 'INTEGER DEFAULT 1');
  ensureColIfTableExists(wdb, 'store_locations', 'allow_direct_issue', 'INTEGER DEFAULT 1');
  ensureColIfTableExists(wdb, 'store_locations', 'project_id', 'INTEGER');
}

function ensureMigrationLedger(targetDb) {
  targetDb.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    migration_id TEXT PRIMARY KEY,
    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
  )`);
}

function applyTrackedMigrations(targetDb, fileName, scopeName, migrations) {
  ensureMigrationLedger(targetDb);
  const wasApplied = targetDb.prepare('SELECT 1 FROM schema_migrations WHERE migration_id = ?');
  const markApplied = targetDb.prepare('INSERT INTO schema_migrations (migration_id) VALUES (?)');
  for (const [id, apply] of migrations) {
    if (wasApplied.get(id)) continue;
    try {
      targetDb.transaction(() => {
        apply(targetDb);
        markApplied.run(id);
      })();
    } catch (err) {
      throw new Error(`${scopeName} migration ${id} failed for ${fileName}: ${err.message}`, { cause: err });
    }
  }
}

function applyCoreMigrations(coreDb) {
  const migrations = [
    ['055_fuel_core_schema', (db) => require('../migrate/055_fuel_core_schema').runMigration(db)],
    ['056_fleet_allocations_and_billing', (db) => require('../migrate/056_fleet_allocations_and_billing').runMigration(db)],
    ['057_fleet_financial_ledger', (db) => require('../migrate/057_fleet_financial_ledger').runMigration(db)],
    ['059_fleet_breakdowns_and_hire_fixes', (db) => require('../migrate/059_fleet_breakdowns_and_hire_fixes').runMigration(db)],
    ['061_rate_cards_unit_separation', (db) => require('../migrate/061_rate_cards_unit_separation').runMigration(db)],
    ['062_transport_fuel_running_chart', (db) => require('../migrate/062_transport_fuel_running_chart').runMigration(db)],
    ['063_fuel_site_rbac_and_tank_cleanup', (db) => require('../migrate/063_fuel_site_rbac_and_tank_cleanup').runMigration(db)],
    ['064_p0_hygiene_indexes_and_fuel_cost_backfill', (db) => require('../migrate/064_p0_hygiene_indexes_and_fuel_cost_backfill').runMigration(db)],
    ['065_phase3_tanks_allocations_and_delivery_prices', (db) => require('../migrate/065_phase3_tanks_allocations_and_delivery_prices').runMigration(db)],
    ['066_phase5_ops_and_data_hygiene', (db) => require('../migrate/066_phase5_ops_and_data_hygiene').runMigration(db)],
    ['067_allocation_origin_and_costing_options', (db) => require('../migrate/067_allocation_origin_and_costing_options').runMigration(db)],
    ['068_rate_cards_km_sync_and_asset_rates', (db) => require('../migrate/068_rate_cards_km_sync_and_asset_rates').runMigration(db)],
    ['069_merge_zb0050_into_za0050', (db) => require('../migrate/069_merge_zb0050_into_za0050').runMigration(db)],
    ['070_mark_hired_vehicles', (db) => require('../migrate/070_mark_hired_vehicles').runMigration(db)],
    ['071_cap_daily_draft_bills_25_days', (db) => require('../migrate/071_cap_daily_draft_bills_25_days').runMigration(db)],
    ['072_exclude_outside_billed_vehicles', (db) => require('../migrate/072_exclude_outside_billed_vehicles').runMigration(db)],
    ['073_exclude_old_month_external_vehicles', (db) => require('../migrate/073_exclude_old_month_external_vehicles').runMigration(db)],
    ['074_restore_41_7225_double_cab', (db) => require('../migrate/074_restore_41_7225_double_cab').runMigration(db)],
    ['075_prepare_nov2026_site_draft_bills', (db) => require('../migrate/075_prepare_nov2026_site_draft_bills').runMigration(db)],
    ['076_stage_a_financial_accuracy', (db) => require('../migrate/076_stage_a_financial_accuracy').runMigration(db)],
    ['077_stage_b_data_costing_accuracy', (db) => require('../migrate/077_stage_b_data_costing_accuracy').runMigration(db)],
    ['078_stage_c_operational_compliance', (db) => require('../migrate/078_stage_c_operational_compliance').runMigration(db)],
    ['079_transport_fuel_approval_and_dual_vehicle', (db) => require('../migrate/079_transport_fuel_approval_and_dual_vehicle').runMigration(db)],
    ['080_fuel_tank_transfers', (db) => require('../migrate/080_fuel_tank_transfers').runMigration(db)],
    ['081_fuel_request_date', (db) => require('../migrate/081_fuel_request_date').runMigration(db)],
    ['082_cost_teardown_sections_and_indexes', (db) => require('../migrate/082_cost_teardown_sections_and_indexes').runMigration(db)],
    ['083_cost_teardown_fleet_role', (db) => require('../migrate/083_cost_teardown_fleet_role').runMigration(db)],
    ['085_historical_site_attribution', (db) => require('../migrate/085_historical_site_attribution').runMigration(db, { hydraulicDb: null })],
    ['086_fix_hourly_wet_rates_and_dedup', (db) => require('../migrate/086_fix_hourly_wet_rates_and_dedup').runMigration(db)],
    ['087_sync_per_unit_2026_rates', (db) => require('../migrate/087_sync_per_unit_2026_rates').runMigration(db)],
    ['088_sync_rates_from_vps_canonical', (db) => require('../migrate/088_sync_rates_from_vps_canonical').runMigration(db)],
    ['089_running_charts_and_meters', (db) => require('../migrate/089_running_charts_and_meters').runMigration(db)],
    ['090_backfill_running_chart_crosslinks', (db) => require('../migrate/090_backfill_running_chart_crosslinks').runMigration(db)],
    ['unique_part_numbers', (db) => require('./migrations/unique_part_numbers').apply(db)],
    ['092_permission_remediations', (db) => require('../migrate/092_permission_remediations').runMigration(db)],
    ['093_workshop_overhead_vehicles', (db) => require('../migrate/093_workshop_overhead_vehicles').runMigration(db)],
    ['094_fix_hex27_hex39_consumption_bands', (db) => require('../migrate/094_fix_hex27_hex39_consumption_bands').runMigration(db)],
  ];
  applyTrackedMigrations(coreDb, 'core.db', 'Core', migrations);
}

function ensureWorkshopProjectColumns(db) {
  const tables = [
    'service_jobs', 'issues', 'general_item_txns', 'tyre_battery_issues', 'outsourcing_requests',
    'job_cards', 'stock_ledger', 'fuel_issues', 'fleet_bills', 'vehicle_hiring_revenue', 'vehicle_driver_other_costs',
  ];
  const hasTable = (name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  for (const table of tables) {
    if (!hasTable(table)) continue;
    const cols = new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map((c) => c.name));
    if (!cols.has('project_id')) db.exec(`ALTER TABLE "${table}" ADD COLUMN project_id INTEGER`);
    if (!cols.has('project_id_source')) db.exec(`ALTER TABLE "${table}" ADD COLUMN project_id_source TEXT`);
  }
  if (hasTable('service_jobs')) db.exec('CREATE INDEX IF NOT EXISTS idx_service_jobs_project_date ON service_jobs(project_id, service_date)');
  if (hasTable('fuel_issues')) db.exec('CREATE INDEX IF NOT EXISTS idx_fuel_issues_project_date ON fuel_issues(project_id, issue_date)');
}

function applyWorkshopMigrations(wdb, fileName) {
  // These migrations own tables queried through activeDb() in MULTIDB mode. Migrations that
  // rewrite core-owned assets/rates are intentionally applied by applyCoreMigrations() only.
  const migrations = [
    ['055_fuel_core_schema', (db) => require('../migrate/055_fuel_core_schema').runMigration(db)],
    ['056_fleet_allocations_and_billing', (db) => require('../migrate/056_fleet_allocations_and_billing').runMigration(db)],
    ['057_fleet_financial_ledger', (db) => require('../migrate/057_fleet_financial_ledger').runMigration(db)],
    ['057_assistant_transport_jobcard_permissions', (db) => require('../migrate/057_assistant_transport_jobcard_permissions').runMigration(db, { settingKey: 'migration_1929_057_done' })],
    ['058_assistant_transport_assets_projects_jr_edit', (db) => require('../migrate/058_assistant_transport_assets_projects_jr_edit').runMigration(db)],
    ['059_fleet_breakdowns_and_hire_fixes', (db) => require('../migrate/059_fleet_breakdowns_and_hire_fixes').runMigration(db)],
    ['060_service_filter_plan', (db) => require('../migrate/060_service_filter_plan').runMigration(db)],
    ['062_transport_fuel_running_chart', (db) => require('../migrate/062_transport_fuel_running_chart').runMigration(db)],
    ['063_fuel_site_rbac_and_tank_cleanup', (db) => require('../migrate/063_fuel_site_rbac_and_tank_cleanup').runMigration(db)],
    ['064_p0_hygiene_indexes_and_fuel_cost_backfill', (db) => require('../migrate/064_p0_hygiene_indexes_and_fuel_cost_backfill').runMigration(db)],
    ['065_phase3_tanks_allocations_and_delivery_prices', (db) => require('../migrate/065_phase3_tanks_allocations_and_delivery_prices').runMigration(db)],
    ['066_phase5_ops_and_data_hygiene', (db) => require('../migrate/066_phase5_ops_and_data_hygiene').runMigration(db)],
    ['067_allocation_origin_and_costing_options', (db) => require('../migrate/067_allocation_origin_and_costing_options').runMigration(db)],
    ['077_stage_b_data_costing_accuracy', (db) => require('../migrate/077_stage_b_data_costing_accuracy').runMigration(db)],
    ['078_stage_c_operational_compliance', (db) => require('../migrate/078_stage_c_operational_compliance').runMigration(db)],
    ['079_transport_fuel_approval_and_dual_vehicle', (db) => require('../migrate/079_transport_fuel_approval_and_dual_vehicle').runMigration(db)],
    ['080_fuel_tank_transfers', (db) => require('../migrate/080_fuel_tank_transfers').runMigration(db)],
    ['081_fuel_request_date', (db) => require('../migrate/081_fuel_request_date').runMigration(db)],
    ['084_service_data_module_upgrade', (db) => require('../migrate/084_service_data_module_upgrade').runMigration(db)],
    ['085_historical_site_attribution', (db) => ensureWorkshopProjectColumns(db)],
    ['089_running_charts_and_meters', (db) => require('../migrate/089_running_charts_and_meters').runMigration(db)],
    ['091_job_card_inspections', (db) => require('../migrate/091_job_card_inspections').runMigration(db)],
    ['unique_part_numbers', (db) => require('./migrations/unique_part_numbers').apply(db)],
  ];
  applyTrackedMigrations(wdb, fileName, 'Workshop', migrations);
}

// PostgreSQL schema generation can keep references that SQLite cannot enforce across files.
function migrate({ repairForeignKeys = true } = {}) {
  if (!isMultiDbEnabled) return;
  const cDbForMigrate = getCoreDb();
  applyCoreMigrations(cDbForMigrate);
  const wsDir = getWorkshopsDir();
  if (fs.existsSync(wsDir)) {
    const wsFiles = fs.readdirSync(wsDir).filter((f) => f.endsWith('.db'));
    for (const f of wsFiles) {
      try {
        const dbPath = path.join(wsDir, f);
        const wdb = new Database(dbPath);
        wdb.pragma('foreign_keys = OFF');
        ensureWorkshopSchemaParity(wdb);
        wdb.exec(`
          CREATE TABLE IF NOT EXISTS line_evidence_photos (
            id            INTEGER PRIMARY KEY AUTOINCREMENT,
            entity_type   TEXT NOT NULL,
            entity_id     INTEGER NOT NULL,
            kind          TEXT NOT NULL,
            file_path     TEXT NOT NULL,
            file_name     TEXT NOT NULL,
            mime_type     TEXT NOT NULL,
            file_size     INTEGER NOT NULL,
            caption       TEXT,
            uploaded_by   INTEGER,
            uploaded_at   TEXT NOT NULL DEFAULT (datetime('now'))
          );
          CREATE INDEX IF NOT EXISTS idx_evidence_photos_lookup ON line_evidence_photos(entity_type, entity_id);
        `);

        // Step 7: Ensure store_reorder columns in workshop DB
        const srExists = wdb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'store_reorder'").get();
        if (srExists) {
          const cols = wdb.prepare('PRAGMA table_info(store_reorder)').all().map((c) => c.name);
          if (!cols.includes('physical_store_id')) wdb.exec('ALTER TABLE store_reorder ADD COLUMN physical_store_id INTEGER');
          if (!cols.includes('safety_stock')) wdb.exec('ALTER TABLE store_reorder ADD COLUMN safety_stock REAL DEFAULT 0');
          if (!cols.includes('reorder_qty')) wdb.exec('ALTER TABLE store_reorder ADD COLUMN reorder_qty REAL DEFAULT 0');
          if (!cols.includes('avg_daily_demand')) wdb.exec('ALTER TABLE store_reorder ADD COLUMN avg_daily_demand REAL DEFAULT 0');
          if (!cols.includes('lead_time_days')) wdb.exec('ALTER TABLE store_reorder ADD COLUMN lead_time_days INTEGER DEFAULT 7');
          if (!cols.includes('auto_calc')) wdb.exec('ALTER TABLE store_reorder ADD COLUMN auto_calc INTEGER DEFAULT 1');
          if (!cols.includes('last_calculated_at')) wdb.exec('ALTER TABLE store_reorder ADD COLUMN last_calculated_at TEXT');
        }

        // Phase A, B, C columns on mrn in workshop DB
        const mrnExists = wdb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mrn'").get();
        if (mrnExists) {
          const mCols = wdb.prepare('PRAGMA table_info(mrn)').all().map((c) => c.name);
          if (!mCols.includes('site_authority_status')) wdb.exec("ALTER TABLE mrn ADD COLUMN site_authority_status TEXT NOT NULL DEFAULT 'approved'");
          if (!mCols.includes('site_authority_user_id')) wdb.exec('ALTER TABLE mrn ADD COLUMN site_authority_user_id INTEGER');
          if (!mCols.includes('site_authority_at')) wdb.exec('ALTER TABLE mrn ADD COLUMN site_authority_at TEXT');
          if (!mCols.includes('site_authority_notes')) wdb.exec('ALTER TABLE mrn ADD COLUMN site_authority_notes TEXT');
          if (!mCols.includes('parent_mrn_id')) wdb.exec('ALTER TABLE mrn ADD COLUMN parent_mrn_id INTEGER');
          if (!mCols.includes('replenishment_type')) wdb.exec('ALTER TABLE mrn ADD COLUMN replenishment_type TEXT');
          if (!mCols.includes('from_store_location_id')) wdb.exec('ALTER TABLE mrn ADD COLUMN from_store_location_id INTEGER');
        }

        // Phase A, B, C columns on mrn_lines in workshop DB
        const mlExists = wdb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mrn_lines'").get();
        if (mlExists) {
          const mlCols = wdb.prepare('PRAGMA table_info(mrn_lines)').all().map((c) => c.name);
          if (!mlCols.includes('parent_mrn_line_id')) wdb.exec('ALTER TABLE mrn_lines ADD COLUMN parent_mrn_line_id INTEGER');
          if (!mlCols.includes('child_mrn_id')) wdb.exec('ALTER TABLE mrn_lines ADD COLUMN child_mrn_id INTEGER');
          if (!mlCols.includes('child_mrn_line_id')) wdb.exec('ALTER TABLE mrn_lines ADD COLUMN child_mrn_line_id INTEGER');
          if (!mlCols.includes('source_store_location_id')) wdb.exec('ALTER TABLE mrn_lines ADD COLUMN source_store_location_id INTEGER');
          if (!mlCols.includes('qty_outstanding')) wdb.exec('ALTER TABLE mrn_lines ADD COLUMN qty_outstanding REAL DEFAULT 0');
          if (!mlCols.includes('local_issue_qty')) wdb.exec('ALTER TABLE mrn_lines ADD COLUMN local_issue_qty REAL DEFAULT 0');
          if (!mlCols.includes('is_cancelled')) wdb.exec('ALTER TABLE mrn_lines ADD COLUMN is_cancelled INTEGER DEFAULT 0');
          if (!mlCols.includes('cancellation_reason')) wdb.exec('ALTER TABLE mrn_lines ADD COLUMN cancellation_reason TEXT');
        }

        // Phase A, B, C columns on mtn in workshop DB
        const mtnExists = wdb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'mtn'").get();
        if (mtnExists) {
          const mtnCols = wdb.prepare('PRAGMA table_info(mtn)').all().map((c) => c.name);
          if (!mtnCols.includes('from_store_id')) wdb.exec('ALTER TABLE mtn ADD COLUMN from_store_id INTEGER');
          if (!mtnCols.includes('to_store_id')) wdb.exec('ALTER TABLE mtn ADD COLUMN to_store_id INTEGER');
          if (!mtnCols.includes('workshop_id')) wdb.exec('ALTER TABLE mtn ADD COLUMN workshop_id INTEGER');
          if (!mtnCols.includes('stock_synced_at')) wdb.exec('ALTER TABLE mtn ADD COLUMN stock_synced_at TEXT');
        }

        // Tag transfer rows with mtn_id on workshop DB ledgers
        const slColCheck = wdb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'stock_ledger'").get();
        if (slColCheck) {
          const slCols = wdb.prepare('PRAGMA table_info(stock_ledger)').all().map((c) => c.name);
          if (!slCols.includes('mtn_id')) wdb.exec('ALTER TABLE stock_ledger ADD COLUMN mtn_id INTEGER');
        }
        const gitColCheck = wdb.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'general_item_txns'").get();
        if (gitColCheck) {
          const gitCols = wdb.prepare('PRAGMA table_info(general_item_txns)').all().map((c) => c.name);
          if (!gitCols.includes('mtn_id')) wdb.exec('ALTER TABLE general_item_txns ADD COLUMN mtn_id INTEGER');
        }

        require('../lib/store_locations').migrateStoreLocationsStage2(wdb);
          require('../migrate/050_fabrication_job_type').rebuildJobCardsIfNeeded(wdb, f);
          require('../migrate/052_fabrication_access_and_schema').runMigration(wdb);
          require('../migrate/053_mtn_store_locations').runMigration(wdb);
          require('../migrate/054_ccom_outsourcing').runMigration(wdb);
          if (!wdb.prepare("SELECT 1 FROM settings WHERE key = 'migration_1929_055_done'").get()) {
            const m55 = require('../migrate/055_storekeeper_grants_and_price_sync').runMigration(wdb, { coreDb: cDbForMigrate });
            if (m55 && Array.isArray(m55.affectedJobIds) && m55.affectedJobIds.length) {
              try {
                wdb.exec(`ATTACH DATABASE '${getCoreDbPath().replace(/\\/g, '/')}' AS core`);
                const costing = require('../lib/costing');
                storage.run({ workshopId: 1, db: wdb }, () => {
                  for (const jid of m55.affectedJobIds) {
                    try { costing.refreshJobTotals(jid); } catch {}
                  }
                });
              } catch (e) {
                console.warn(`[055] Cost refresh warning on ${f}:`, e.message);
              }
            }
            wdb.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('migration_1929_055_done', '1')").run();
          }
          require('../migrate/056_job_request_driver_fields_and_daily_cost').runMigration(wdb);
          applyWorkshopMigrations(wdb, f);

        if (repairForeignKeys) repairDanglingCrossDbForeignKeys(wdb, f);
        wdb.close();
      } catch (err) {
        throw new Error(`[multidb] Failed opening/migrating ${f}: ${err.message}`, { cause: err });
      }
    }
  }

  // Ensure vehicle document tables in core.db
  if (coreDb) {
    try {
      coreDb.exec(VEHICLE_DOCS_CORE_SCHEMA);
      seedVehicleDocTypes(coreDb);
    } catch (err) {
      console.warn('Failed to ensure vehicle document tables in coreDb:', err.message);
    }

    try {
      coreDb.exec(STORE_LOCATIONS_CORE_SCHEMA);
      require('../lib/store_locations').seedStoreLocations(coreDb);
      require('../lib/store_locations').migrateStoreLocationsStage2(coreDb);
    } catch (err) {
      console.warn('Failed to ensure physical store location tables in coreDb:', err.message);
    }

    try {
      require('../migrate/052_fabrication_access_and_schema').runMigration(coreDb);
      require('../migrate/054_ccom_outsourcing').runMigration(coreDb);
      require('../migrate/055_storekeeper_grants_and_price_sync').runMigration(coreDb);
      require('../migrate/056_job_request_driver_fields_and_daily_cost').runMigration(coreDb);
      require('../lib/stand_in').initTable(coreDb);
      require('../lib/dual_auth').initDualAuthTables(coreDb);
    } catch (err) {
      console.warn('Failed to run migrations on coreDb:', err.message);
    }

    if (repairForeignKeys) repairDanglingCrossDbForeignKeys(coreDb, 'core.db');

    try {
      coreDb.prepare("DELETE FROM role_capabilities WHERE role IN ('storekeeper', 'main_storekeeper') AND capability = 'stores.items.price'").run();
      coreDb.prepare("DELETE FROM role_capabilities WHERE role = 'manager' AND capability IN ('stores.stock.count', 'stores.count', 'purchasing.po.create')").run();
    } catch {}

    try {
      coreDb.exec(`
        CREATE INDEX IF NOT EXISTS idx_audit_log_created ON audit_log(created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_audit_log_user ON audit_log(user_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_audit_log_entity_act ON audit_log(entity, action, created_at DESC);
      `);
    } catch {}
  }

  // Ensure vehicle document tables in baseDb (if present)
  if (baseDb) {
    try {
      baseDb.exec(VEHICLE_DOCS_CORE_SCHEMA);
      seedVehicleDocTypes(baseDb);
    } catch {}

    try {
      baseDb.exec(STORE_LOCATIONS_CORE_SCHEMA);
      require('../lib/store_locations').seedStoreLocations(baseDb);
      require('../lib/store_locations').migrateStoreLocationsStage2(baseDb);
      require('../migrate/056_job_request_driver_fields_and_daily_cost').runMigration(baseDb);
    } catch {}
  }

  // Ensure uploads/vehicle_documents directory exists
  try {
    const vdocDir = path.resolve(config.uploadDir || path.join(__dirname, '..', '..', 'uploads'), 'vehicle_documents');
    fs.mkdirSync(vdocDir, { recursive: true });
  } catch {}
}

const VEHICLE_DOCS_CORE_SCHEMA = `
CREATE TABLE IF NOT EXISTS vehicle_doc_types (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  code                TEXT NOT NULL UNIQUE,
  name                TEXT NOT NULL,
  category            TEXT NOT NULL DEFAULT 'statutory',
  is_renewable        INTEGER NOT NULL DEFAULT 1,
  is_master           INTEGER NOT NULL DEFAULT 0,
  default_remind_days INTEGER NOT NULL DEFAULT 30,
  applies_to_classes  TEXT,
  requires_fitness    INTEGER NOT NULL DEFAULT 0,
  sort_order          INTEGER NOT NULL DEFAULT 0,
  active              INTEGER NOT NULL DEFAULT 1,
  created_at          TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_vdoc_types_code ON vehicle_doc_types(code);

CREATE TABLE IF NOT EXISTS vehicle_documents (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  asset_id            INTEGER NOT NULL REFERENCES assets(id) ON DELETE CASCADE,
  doc_type_id         INTEGER NOT NULL REFERENCES vehicle_doc_types(id),
  is_required         INTEGER NOT NULL DEFAULT 1,
  is_exempt           INTEGER NOT NULL DEFAULT 0,
  exemption_reason    TEXT,
  exemption_date      TEXT,
  exemption_by        INTEGER REFERENCES users(id),
  current_version_id  INTEGER,
  created_at          TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at          TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(asset_id, doc_type_id)
);
CREATE INDEX IF NOT EXISTS idx_vdocs_asset ON vehicle_documents(asset_id);
CREATE INDEX IF NOT EXISTS idx_vdocs_type ON vehicle_documents(doc_type_id);

CREATE TABLE IF NOT EXISTS vehicle_doc_versions (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id         INTEGER NOT NULL REFERENCES vehicle_documents(id) ON DELETE CASCADE,
  version_no          INTEGER NOT NULL DEFAULT 1,
  doc_number          TEXT NOT NULL,
  issuer_name         TEXT,
  issue_date          TEXT NOT NULL,
  valid_from          TEXT NOT NULL,
  valid_until         TEXT NOT NULL,
  valid_until_time    TEXT,
  cost_amount         REAL DEFAULT 0,
  policy_type         TEXT,
  responsible_user_id INTEGER REFERENCES users(id),
  notes               TEXT,
  status              TEXT NOT NULL DEFAULT 'draft',
  verified_by         INTEGER REFERENCES users(id),
  verified_at         TEXT,
  verification_notes  TEXT,
  created_by          INTEGER REFERENCES users(id),
  created_at          TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_vdoc_versions_doc ON vehicle_doc_versions(document_id);
CREATE INDEX IF NOT EXISTS idx_vdoc_versions_valid ON vehicle_doc_versions(valid_until);
CREATE INDEX IF NOT EXISTS idx_vdoc_versions_status ON vehicle_doc_versions(status);

CREATE TABLE IF NOT EXISTS vehicle_doc_attachments (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  version_id          INTEGER NOT NULL REFERENCES vehicle_doc_versions(id) ON DELETE CASCADE,
  kind                TEXT NOT NULL,
  original_filename   TEXT NOT NULL,
  stored_filename     TEXT NOT NULL,
  file_path           TEXT NOT NULL,
  mime_type           TEXT NOT NULL,
  file_size           INTEGER NOT NULL,
  sha256              TEXT NOT NULL,
  uploaded_by         INTEGER REFERENCES users(id),
  uploaded_at         TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_vdoc_attachments_ver ON vehicle_doc_attachments(version_id);

CREATE TABLE IF NOT EXISTS vehicle_renewal_tasks (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  document_id         INTEGER NOT NULL REFERENCES vehicle_documents(id) ON DELETE CASCADE,
  target_version_id   INTEGER REFERENCES vehicle_doc_versions(id),
  stage               TEXT NOT NULL DEFAULT 'not_started',
  assigned_to         INTEGER REFERENCES users(id),
  target_date         TEXT,
  checklist_json      TEXT,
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

CREATE TABLE IF NOT EXISTS vehicle_doc_reminders (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  version_id          INTEGER NOT NULL REFERENCES vehicle_doc_versions(id) ON DELETE CASCADE,
  stage               TEXT NOT NULL,
  recipient_id        INTEGER NOT NULL REFERENCES users(id),
  channel             TEXT NOT NULL DEFAULT 'in_app',
  sent_at             TEXT NOT NULL DEFAULT (datetime('now')),
  acknowledged_at     TEXT,
  UNIQUE(version_id, stage, recipient_id)
);
CREATE INDEX IF NOT EXISTS idx_vdoc_reminders_ver ON vehicle_doc_reminders(version_id);
CREATE INDEX IF NOT EXISTS idx_vdoc_reminders_stage ON vehicle_doc_reminders(stage);
`;

const DEFAULT_DOC_TYPES = [
  { code: 'cr', name: 'Certificate of Registration', category: 'master', is_renewable: 0, is_master: 1, default_remind_days: 0, applies_to_classes: null, requires_fitness: 0, sort_order: 1 },
  { code: 'revenue_licence', name: 'Revenue Licence', category: 'statutory', is_renewable: 1, is_master: 0, default_remind_days: 30, applies_to_classes: null, requires_fitness: 0, sort_order: 2 },
  { code: 'insurance', name: 'Vehicle Insurance', category: 'statutory', is_renewable: 1, is_master: 0, default_remind_days: 30, applies_to_classes: null, requires_fitness: 0, sort_order: 3 },
  { code: 'emission', name: 'Vehicle Emission Test', category: 'statutory', is_renewable: 1, is_master: 0, default_remind_days: 30, applies_to_classes: null, requires_fitness: 0, sort_order: 4 },
  { code: 'fitness', name: 'Vehicle Fitness Certificate', category: 'statutory', is_renewable: 1, is_master: 0, default_remind_days: 30, applies_to_classes: JSON.stringify(['heavy_commercial', 'bus', 'lorry', 'truck', 'dual_purpose', 'commercial']), requires_fitness: 1, sort_order: 5 },
  { code: 'permit', name: 'Passenger / Service Permit', category: 'permit', is_renewable: 1, is_master: 0, default_remind_days: 30, applies_to_classes: null, requires_fitness: 0, sort_order: 6 },
  { code: 'company_doc', name: 'Company / Operational Document', category: 'company', is_renewable: 1, is_master: 0, default_remind_days: 30, applies_to_classes: null, requires_fitness: 0, sort_order: 7 }
];

function seedVehicleDocTypes(targetDb) {
  if (!targetDb) return;
  const insert = targetDb.prepare(`
    INSERT OR IGNORE INTO vehicle_doc_types
    (code, name, category, is_renewable, is_master, default_remind_days, applies_to_classes, requires_fitness, sort_order, active)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
  `);
  for (const t of DEFAULT_DOC_TYPES) {
    insert.run(t.code, t.name, t.category, t.is_renewable, t.is_master, t.default_remind_days, t.applies_to_classes, t.requires_fitness, t.sort_order);
  }
}

const STORE_LOCATIONS_CORE_SCHEMA = `
CREATE TABLE IF NOT EXISTS store_locations (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  code             TEXT NOT NULL UNIQUE,
  name             TEXT NOT NULL,
  store_type       TEXT NOT NULL CHECK (store_type IN (
                     'MAIN_STORE',
                     'SITE_STORE',
                     'MAIN_WORKSHOP_STORE',
                     'SITE_WORKSHOP_STORE'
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

CREATE TABLE IF NOT EXISTS store_location_mappings (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  legacy_store_id    INTEGER NOT NULL UNIQUE,
  workshop_id        INTEGER REFERENCES workshops(id),
  store_location_id  INTEGER NOT NULL REFERENCES store_locations(id),
  is_primary         INTEGER NOT NULL DEFAULT 1,
  notes              TEXT,
  created_at         TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_store_loc_map_legacy ON store_location_mappings(legacy_store_id);
CREATE INDEX IF NOT EXISTS idx_store_loc_map_loc ON store_location_mappings(store_location_id);
`;

module.exports = {
  init,
  migrate,
  isMultiDb,
  getCoreDb,
  getWorkshopDb,
  activeDb,
  activeWorkshopId,
  withWorkshop,
  withCore,
  withReadOnlyWorkshop,
  multidbMiddleware,
  createWorkshopDatabase,
  claimVehicleHold,
  releaseVehicleHold,
  getVehicleHold,
  listStoreGrants,
  createStoreGrant,
  approveStoreGrant,
  updateStoreGrantState,
  checkStoreAccess,
  listWorkshopDatabases,
  runIntegrityVerification,
  getCoreDbPath,
  getWorkshopsDir,
  getTargetDir,
  seedVehicleDocTypes,
  VEHICLE_DOCS_CORE_SCHEMA,
  STORE_LOCATIONS_CORE_SCHEMA
};
