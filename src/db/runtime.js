'use strict';

const path = require('node:path');
const { createAdapter, clientName, normalizeSchemaCode } = require('./adapter');

let coreSqlite;
let coreSqlitePath;

// The split SQLite app stores identities and access rules in core.db. Keep an independent
// adapter connection so async transactions cannot absorb work from a legacy sync caller.
function coreDb() {
  if (clientName === 'sqlite') {
    const split = require('./multidb');
    if (split.isMultiDb()) {
      const file = split.getCoreDbPath();
      if (file !== coreSqlitePath) {
        if (coreSqlite) throw new Error('Close the runtime database before switching SQLite databases');
        coreSqlite = createAdapter(file);
        coreSqlitePath = file;
      }
      return coreSqlite.withSchema('core');
    }
  }
  return runtimeDb().withSchema('core');
}

let adapter;
const workshopSqlite = new Map();
let provisionedWorkshopSchemas = null;
let provisionedSchemasCheckedAt = 0;
const SCHEMA_CACHE_TTL_MS = 60_000;

function invalidateSchemaCache() {
  provisionedWorkshopSchemas = null;
  provisionedSchemasCheckedAt = 0;
}

async function listProvisionedWorkshopSchemas(db, { forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && provisionedWorkshopSchemas && (now - provisionedSchemasCheckedAt) < SCHEMA_CACHE_TTL_MS) {
    return provisionedWorkshopSchemas;
  }
  const rows = await db.all(
    `SELECT DISTINCT table_schema
       FROM information_schema.tables
      WHERE table_name = 'job_cards'
        AND table_schema NOT IN ('core', 'public', 'hydraulic', 'information_schema')
        AND table_schema NOT LIKE 'pg_%'
      ORDER BY table_schema`
  );
  provisionedWorkshopSchemas = new Set(rows.map((r) => String(r.table_schema).toLowerCase()));
  provisionedSchemasCheckedAt = now;
  return provisionedWorkshopSchemas;
}

function defaultProvisionedSchema(schemas) {
  if (schemas.has('cw')) return 'cw';
  const first = schemas.values().next().value;
  return first || 'cw';
}

/**
 * Resolve the PostgreSQL schema name for a user's active workshop.
 * - Routes directly to any provisioned workshop schema (e.g. cw, mtr, gws, cep3, or newly provisioned workshops).
 * - For active workshops without a dedicated schema yet (e.g. GWS / CEP3 sharing CW), checks
 *   core.workshop_databases mapping or falls back to the default provisioned workshop schema (cw),
 *   matching legacy MultiDB fallback without locking active users out with HTTP 403.
 * - Rejects unknown, inactive, or explicitly disabled workshops with HTTP 403.
 */
async function resolveWorkshopSchema(user, db = runtimeDb()) {
  const core = db.withSchema('core');
  const id = user?.activeWorkshopId || user?.workshop_id;

  if (!id) {
    let schemas = await listProvisionedWorkshopSchemas(db);
    try {
      const defRow = await core.get(
        'SELECT code FROM core.workshops WHERE is_default = TRUE AND COALESCE(active, TRUE) = TRUE ORDER BY id LIMIT 1'
      );
      const defCode = normalizeSchemaCode(defRow?.code);
      if (defCode && schemas.has(defCode)) return defCode;
    } catch (_) {}
    return defaultProvisionedSchema(schemas);
  }

  const row = await core.get('SELECT id, code, active FROM core.workshops WHERE id = ?', [id]);
  if (!row || row.active === false || row.active === 0) {
    throw Object.assign(new Error('Workshop database is not available'), { status: 403 });
  }

  const candidate = normalizeSchemaCode(row.code);
  let schemas = await listProvisionedWorkshopSchemas(db);
  if (candidate && !schemas.has(candidate)) {
    // Refresh once in case a workshop schema was provisioned after startup
    schemas = await listProvisionedWorkshopSchemas(db, { forceRefresh: true });
  }
  if (candidate && schemas.has(candidate)) return candidate;

  // Check explicit workshop_databases mapping (if present) before shared default fallback
  try {
    const mapping = await core.get(
      'SELECT db_file, state FROM core.workshop_databases WHERE workshop_id = ? LIMIT 1',
      [row.id]
    );
    if (mapping) {
      const state = String(mapping.state || '').trim().toLowerCase();
      if (state === 'disabled' || state === 'offline' || state === 'archived') {
        throw Object.assign(new Error('Workshop database is not available'), { status: 403 });
      }
      if (mapping.db_file) {
        const stem = normalizeSchemaCode(path.basename(String(mapping.db_file), path.extname(String(mapping.db_file))));
        if (stem && schemas.has(stem)) return stem;
      }
    }
  } catch (err) {
    if (err && err.status === 403) throw err;
  }

  // Fallback to default provisioned workshop schema (mirrors MultiDB CW.db sharing for GWS/CEP3)
  try {
    const defRow = await core.get(
      'SELECT code FROM core.workshops WHERE is_default = TRUE AND COALESCE(active, TRUE) = TRUE ORDER BY id LIMIT 1'
    );
    const defCode = normalizeSchemaCode(defRow?.code);
    if (defCode && schemas.has(defCode)) return defCode;
  } catch (_) {}

  const fallback = defaultProvisionedSchema(schemas);
  if (!schemas.size || schemas.has(fallback)) return fallback;
  throw Object.assign(new Error('Workshop database is not available'), { status: 403 });
}

async function workshopDb(user) {
  if (clientName === 'postgres') {
    const db = runtimeDb();
    const schema = await resolveWorkshopSchema(user, db);
    return db.withSchema(schema);
  }
  const split = require('./multidb');
  if (!split.isMultiDb()) return runtimeDb().withSchema('core');
  const file = split.activeDb().name;
  const core = split.getCoreDbPath();
  if (file === core) return coreDb();
  const key = JSON.stringify([file, core]);
  if (!workshopSqlite.has(key)) workshopSqlite.set(key, createAdapter(file, core));
  return workshopSqlite.get(key).withSchema('cw');
}

function runtimeDb() {
  if (!adapter) adapter = createAdapter();
  return adapter;
}

async function closeRuntimeDb() {
  const current = [adapter, coreSqlite, ...workshopSqlite.values()].filter(Boolean);
  workshopSqlite.clear();
  adapter = undefined;
  coreSqlite = undefined;
  coreSqlitePath = undefined;
  invalidateSchemaCache();
  await Promise.all(current.map((connection) => connection.close()));
}

module.exports = {
  runtimeDb,
  coreDb,
  workshopDb,
  closeRuntimeDb,
  resolveWorkshopSchema,
  invalidateSchemaCache,
};
