'use strict';
// @ts-check

const config = require('../config');

/** @typedef {{rows: object[], rowCount: number|null, command: string}} QueryResult */
/** @typedef {{query: (sql:string, params?:unknown[])=>Promise<QueryResult>, get:(sql:string, params?:unknown[])=>Promise<object|undefined>, all:(sql:string, params?:unknown[])=>Promise<object[]>, run:(sql:string, params?:unknown[], options?:{returning?:string})=>Promise<{changes:number,lastInsertRowid:number|bigint|null}>, withTransaction:<T>(fn:(tx:DbAdapter)=>Promise<T>)=>Promise<T>, table:(schema:string,name:string)=>string, withSchema:(schema:string)=>DbAdapter, now:()=>string, insertIgnore:(sql:string)=>string, close:()=>Promise<void>, client:string, schema?:string, pool?:any}} DbAdapter */

const RESERVED_SCHEMAS = new Set(['information_schema', 'pg_catalog', 'pg_toast', 'pg_temp']);
const SCHEMA_IDENT_RE = /^[a-z][a-z0-9_]{0,62}$/;
const PG_DATE_OID = 1082;

/**
 * Configure node-postgres type parsers so PostgreSQL DATE (OID 1082) columns are
 * returned verbatim as canonical 'YYYY-MM-DD' strings instead of local-midnight JS Date
 * instances (which shift backwards by 1 day if formatted with .toISOString() under +05:30).
 * @param {{ types?: { setTypeParser?: (oid:number, fn:(val:string)=>string)=>void } }} [pgMod]
 */
function configurePgTypeParsers(pgMod) {
  const mod = pgMod || require('pg');
  if (mod && mod.types && typeof mod.types.setTypeParser === 'function') {
    mod.types.setTypeParser(PG_DATE_OID, (val) => val);
  }
}

try {
  configurePgTypeParsers();
} catch (_) {
  // Deferred until createPostgres() if pg is not yet installed.
}

/**
 * Format a date-only value as 'YYYY-MM-DD' using local calendar components for JS Date
 * objects so non-UTC timezones (e.g. Asia/Colombo) never shift a midnight Date by -1 day.
 * @param {unknown} value
 * @returns {string|null}
 */
function formatDateOnly(value) {
  if (value == null || value === '') return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
  }
  const s = String(value).trim();
  if (!s) return null;
  const iso = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  if (iso) return iso[1];
  const parsed = new Date(s);
  if (!Number.isNaN(parsed.getTime())) {
    return `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, '0')}-${String(parsed.getDate()).padStart(2, '0')}`;
  }
  return s.slice(0, 10);
}

// WorkshopOne is PostgreSQL 16+ only. Reject an explicit non-postgres DB_CLIENT immediately.
const rawEnvClient = process.env.DB_CLIENT != null ? String(process.env.DB_CLIENT).trim().toLowerCase() : '';
if (rawEnvClient && rawEnvClient !== 'postgres') {
  throw new Error(
    `WorkshopOne is PostgreSQL 16+ only. Unsupported DB_CLIENT="${process.env.DB_CLIENT}"; ` +
    'remove DB_CLIENT or set DB_CLIENT=postgres and configure DATABASE_URL.'
  );
}
const clientName = 'postgres';

/**
 * Normalize a workshop code or schema identifier into a safe lowercase PostgreSQL schema name.
 * Returns null if the input cannot be represented as a safe non-system identifier.
 * @param {unknown} raw
 * @returns {string|null}
 */
function normalizeSchemaCode(raw) {
  const trimmed = String(raw || '').trim().toLowerCase();
  if (!trimmed || !/^[a-z0-9][a-z0-9_-]*$/.test(trimmed)) return null;
  const cleaned = trimmed.replace(/-+/g, '_').replace(/^_+|_+$/g, '');
  if (!cleaned || !SCHEMA_IDENT_RE.test(cleaned)) return null;
  if (RESERVED_SCHEMAS.has(cleaned) || cleaned.startsWith('pg_')) return null;
  return cleaned;
}

/**
 * Validate a PostgreSQL schema identifier (core, public, hydraulic, cw, mtr, or dynamic workshop schemas).
 * Rejects SQL injection payloads and PostgreSQL system schemas.
 * @param {unknown} schema
 * @returns {string}
 */
function validateSchema(schema) {
  const value = String(schema || '').trim().toLowerCase();
  if (!SCHEMA_IDENT_RE.test(value) || RESERVED_SCHEMAS.has(value) || value.startsWith('pg_')) {
    throw new Error(`Unsupported database schema: ${schema}`);
  }
  return value;
}

function scopedAdapter(adapter, schema) {
  const selected = validateSchema(schema);
  return {
    ...adapter,
    schema: selected,
    pool: adapter.pool,
    query: (sql, params) => adapter.query(sql, params),
    get: (sql, params) => adapter.get(sql, params),
    all: (sql, params) => adapter.all(sql, params),
    run: (sql, params, options) => adapter.run(sql, params, options),
    table(name) { return adapter.table(selected, name); },
    withSchema(schemaName) { return adapter.withSchema(schemaName); },
    now: () => adapter.now(),
    insertIgnore: (sql) => adapter.insertIgnore(sql),
    withTransaction: (fn) => adapter.withTransaction((tx) => fn(scopedAdapter(tx, selected))),
  };
}

function addHelpers(adapter) {
  adapter.table = (schema, name) => {
    const validSchema = validateSchema(schema);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(name))) throw new Error(`Invalid table name: ${name}`);
    return `"${validSchema}"."${name}"`;
  };
  adapter.withSchema = (schema) => scopedAdapter(adapter, schema);
  adapter.now = () => 'NOW()';
  adapter.insertIgnore = (sql) => `${sql.replace(/;\s*$/, '')} ON CONFLICT DO NOTHING`;
  return adapter;
}

/**
 * Translate positional `?` placeholders into PostgreSQL `$1, $2, ...`
 * while preserving:
 *  - SQL-standard single-quoted strings with doubled quotes (`''`), including trailing backslashes
 *  - Double-quoted identifiers with doubled quotes (`""`) and backtick-quoted identifiers
 *  - PostgreSQL dollar-quoted strings (`$$...$$` and `$tag$...$tag$`)
 *  - Single-line (`-- ...`) and nested/standard block (`/* ... *\/`) comments
 * @param {string} sql
 * @returns {string}
 */
function translatePlaceholders(sql) {
  let i = 0;
  let out = '';
  let p = 0;
  const len = sql.length;

  while (p < len) {
    const ch = sql[p];
    const next = p + 1 < len ? sql[p + 1] : '';

    // Single-line SQL comment: -- ... \n
    if (ch === '-' && next === '-') {
      const nl = sql.indexOf('\n', p + 2);
      if (nl === -1) { out += sql.slice(p); break; }
      out += sql.slice(p, nl + 1);
      p = nl + 1;
      continue;
    }

    // Block SQL comment: /* ... */ (PostgreSQL supports nested block comments)
    if (ch === '/' && next === '*') {
      let depth = 1;
      let q = p + 2;
      while (q < len && depth > 0) {
        if (sql[q] === '/' && sql[q + 1] === '*') { depth++; q += 2; }
        else if (sql[q] === '*' && sql[q + 1] === '/') { depth--; q += 2; }
        else q++;
      }
      out += sql.slice(p, q);
      p = q;
      continue;
    }

    // Single-quoted literal, double-quoted identifier, or backtick-quoted identifier
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      const isEscapeStr = quote === "'" && p > 0 && (sql[p - 1] === 'E' || sql[p - 1] === 'e')
        && (p === 1 || !/[A-Za-z0-9_$]/.test(sql[p - 2]));
      let q = p + 1;
      while (q < len) {
        if (isEscapeStr && sql[q] === '\\' && q + 1 < len) {
          q += 2;
          continue;
        }
        if (sql[q] === quote) {
          if (sql[q + 1] === quote) {
            q += 2;
            continue;
          }
          q++;
          break;
        }
        q++;
      }
      out += sql.slice(p, q);
      p = q;
      continue;
    }

    // Dollar-quoted string: $$...$$ or $tag$...$tag$
    if (ch === '$') {
      const tagMatch = sql.slice(p).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/);
      if (tagMatch) {
        const tag = tagMatch[0];
        const closeIdx = sql.indexOf(tag, p + tag.length);
        if (closeIdx === -1) {
          out += sql.slice(p);
          break;
        }
        const end = closeIdx + tag.length;
        out += sql.slice(p, end);
        p = end;
        continue;
      }
    }

    if (ch === '?') {
      out += `$${++i}`;
      p++;
      continue;
    }

    out += ch;
    p++;
  }
  return out;
}

/**
 * Extract the returned primary key from a PostgreSQL INSERT/UPDATE ... RETURNING result.
 * @param {object|undefined} row
 * @param {string|undefined} returningExpr
 * @returns {number|bigint|null}
 */
function extractReturnedId(row, returningExpr) {
  if (!row || typeof row !== 'object') return null;
  if (returningExpr) {
    const clean = String(returningExpr).trim().replace(/^"+|"+$/g, '');
    if (clean && clean !== '*' && row[clean] != null) return row[clean];
    const lower = clean.toLowerCase();
    if (lower && row[lower] != null) return row[lower];
  }
  if (row.id != null) return row.id;
  const keys = Object.keys(row);
  if (keys.length === 1 && row[keys[0]] != null) return row[keys[0]];
  return null;
}

function envPositiveInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/**
 * Build a PostgreSQL transaction adapter with SAVEPOINT support for nested transactions.
 * Exposed for unit testing as well as production pool transactions.
 * @param {{ query: (sql:string, params?:unknown[])=>Promise<QueryResult> }} client
 */
function createPgTxAdapter(client) {
  let savepointSeq = 0;

  /** @type {DbAdapter} */
  const tx = {
    client: 'postgres',
    async query(sql, params = []) {
      return client.query(translatePlaceholders(sql), params);
    },
    async get(sql, params = []) { return (await tx.query(sql, params)).rows[0]; },
    async all(sql, params = []) { return (await tx.query(sql, params)).rows; },
    async run(sql, params = [], options = {}) {
      const statement = options.returning && !/\bRETURNING\b/i.test(sql)
        ? `${sql.replace(/;\s*$/, '')} RETURNING ${options.returning}`
        : sql;
      const result = await tx.query(statement, params);
      return {
        changes: result.rowCount || 0,
        lastInsertRowid: extractReturnedId(result.rows[0], options.returning),
      };
    },
    async withTransaction(inner) {
      const sp = `wo_sp_${++savepointSeq}`;
      await client.query(`SAVEPOINT ${sp}`);
      try {
        const value = await inner(tx);
        await client.query(`RELEASE SAVEPOINT ${sp}`);
        return value;
      } catch (error) {
        try { await client.query(`ROLLBACK TO SAVEPOINT ${sp}`); } catch (_) {}
        try { await client.query(`RELEASE SAVEPOINT ${sp}`); } catch (_) {}
        throw error;
      }
    },
    async close() {},
  };
  return addHelpers(tx);
}

/** @param {string} databaseUrl */
function createPostgres(databaseUrl) {
  const pgMod = require('pg');
  configurePgTypeParsers(pgMod);
  const { Pool } = pgMod;
  const statementTimeout = envPositiveInt('PG_STATEMENT_TIMEOUT_MS', 30000);
  const poolConfig = {
    connectionString: databaseUrl,
    max: envPositiveInt('PG_POOL_MAX', 20) || 20,
    connectionTimeoutMillis: envPositiveInt('PG_CONNECT_TIMEOUT_MS', 10000),
    idleTimeoutMillis: envPositiveInt('PG_IDLE_TIMEOUT_MS', 30000),
    application_name: process.env.PG_APPLICATION_NAME || 'workshopone',
  };
  if (statementTimeout > 0) {
    poolConfig.statement_timeout = statementTimeout;
    poolConfig.query_timeout = statementTimeout + 5000;
  }
  const pool = new Pool(poolConfig);
  pool.on('error', (err) => {
    console.error('[pg-pool] Unexpected error on idle PostgreSQL client:', err && err.message ? err.message : err);
  });

  /** @param {string} sql @param {unknown[]} [params] */
  const query = async (sql, params = []) => pool.query(translatePlaceholders(sql), params);
  /** @type {DbAdapter} */
  const adapter = {
    client: 'postgres',
    pool,
    query,
    async get(sql, params = []) { return (await query(sql, params)).rows[0]; },
    async all(sql, params = []) { return (await query(sql, params)).rows; },
    async run(sql, params = [], options = {}) {
      const statement = options.returning && !/\bRETURNING\b/i.test(sql)
        ? `${sql.replace(/;\s*$/, '')} RETURNING ${options.returning}`
        : sql;
      const result = await query(statement, params);
      return {
        changes: result.rowCount || 0,
        lastInsertRowid: extractReturnedId(result.rows[0], options.returning),
      };
    },
    async withTransaction(fn) {
      const client = await pool.connect();
      const tx = createPgTxAdapter(client);
      try {
        await client.query('BEGIN');
        const result = await fn(tx);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        try { await client.query('ROLLBACK'); } catch (_) {}
        throw error;
      } finally {
        client.release();
      }
    },
    async close() { await pool.end(); },
  };
  return addHelpers(adapter);
}

/**
 * Create the PostgreSQL 16+ database adapter.
 * Fails fast if DATABASE_URL is missing/invalid or DB_CLIENT is set to a non-postgres value.
 * @param {string} [overrideUrl]
 * @returns {DbAdapter}
 */
function createAdapter(overrideUrl) {
  const url = overrideUrl
    ? config.assertPostgresConfig({ ...process.env, DATABASE_URL: overrideUrl })
    : config.assertPostgresConfig(process.env);
  return createPostgres(url);
}

module.exports = {
  createAdapter,
  createPgTxAdapter,
  configurePgTypeParsers,
  formatDateOnly,
  extractReturnedId,
  translatePlaceholders,
  validateSchema,
  normalizeSchemaCode,
  clientName,
  PG_DATE_OID,
};
