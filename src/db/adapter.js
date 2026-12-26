'use strict';
// @ts-check

const path = require('node:path');
const config = require('../config');

/** @typedef {{rows: object[], rowCount: number|null, command: string}} QueryResult */
/** @typedef {{query: (sql:string, params?:unknown[])=>Promise<QueryResult>, get:(sql:string, params?:unknown[])=>Promise<object|undefined>, all:(sql:string, params?:unknown[])=>Promise<object[]>, run:(sql:string, params?:unknown[], options?:{returning?:string})=>Promise<{changes:number,lastInsertRowid:number|bigint|null}>, withTransaction:<T>(fn:(tx:DbAdapter)=>Promise<T>)=>Promise<T>, table:(schema:string,name:string)=>string, withSchema:(schema:string)=>DbAdapter, now:()=>string, insertIgnore:(sql:string)=>string, close:()=>Promise<void>, client:string, schema?:string}} DbAdapter */

const RESERVED_SCHEMAS = new Set(['information_schema', 'pg_catalog', 'pg_toast', 'pg_temp']);
const SCHEMA_IDENT_RE = /^[a-z][a-z0-9_]{0,62}$/;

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
  const qualify = (sql) => adapter.client === 'postgres'
    ? sql
    : sql.replace(new RegExp(`\\b${selected}\\.`, 'gi'), '');
  return {
    ...adapter,
    schema: selected,
    query: (sql, params) => adapter.query(qualify(sql), params),
    get: (sql, params) => adapter.get(qualify(sql), params),
    all: (sql, params) => adapter.all(qualify(sql), params),
    run: (sql, params, options) => adapter.run(qualify(sql), params, options),
    table(name) { return adapter.table(selected, name); },
    withSchema(schemaName) { return adapter.withSchema(schemaName); },
    now: () => adapter.now(),
    insertIgnore: (sql) => adapter.insertIgnore(sql),
    withTransaction: (fn) => adapter.withTransaction((tx) => fn(scopedAdapter(tx, selected))),
  };
}

function translateDialect(sql, client) {
  let statement = client === 'postgres'
    ? sql.replace(/\bdatetime\(\s*'now'\s*\)/gi, 'NOW()')
    : sql.replace(/\bNOW\(\)/gi, "datetime('now')");
  if (client === 'postgres' && /^\s*INSERT\s+OR\s+IGNORE\s+INTO\b/i.test(statement)) {
    statement = statement.replace(/^\s*INSERT\s+OR\s+IGNORE\s+INTO\b/i, (prefix) => prefix.replace(/OR\s+IGNORE\s+/i, ''));
    if (!/\bON\s+CONFLICT\b/i.test(statement)) {
      const semicolon = /;\s*$/.test(statement);
      statement = statement.replace(/;\s*$/, '');
      statement += ' ON CONFLICT DO NOTHING' + (semicolon ? ';' : '');
    }
  }
  return statement;
}

function addHelpers(adapter) {
  adapter.table = (schema, name) => {
    const validSchema = validateSchema(schema);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(name))) throw new Error(`Invalid table name: ${name}`);
    return adapter.client === 'postgres' ? `"${validSchema}"."${name}"` : String(name);
  };
  adapter.withSchema = (schema) => scopedAdapter(adapter, schema);
  adapter.now = () => adapter.client === 'postgres' ? 'NOW()' : "datetime('now')";
  adapter.insertIgnore = (sql) => adapter.client === 'postgres'
    ? `${sql.replace(/;\s*$/, '')} ON CONFLICT DO NOTHING`
    : sql.replace(/^\s*INSERT\s+INTO\b/i, 'INSERT OR IGNORE INTO');
  return adapter;
}

const clientName = String(process.env.DB_CLIENT || (process.env.DATABASE_URL ? 'postgres' : 'sqlite')).toLowerCase();
if (!['sqlite', 'postgres'].includes(clientName)) throw new Error(`Unsupported DB_CLIENT: ${clientName}`);

/**
 * Translate SQLite-style `?` positional placeholders into PostgreSQL `$1, $2, ...`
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
      // Check for PostgreSQL E'...' escape string literal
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
            // SQL-standard doubled quote escape ('' or "")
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
      return client.query(translatePlaceholders(translateDialect(sql, 'postgres')), params);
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
  const { Pool } = require('pg');
  const statementTimeout = envPositiveInt('PG_STATEMENT_TIMEOUT_MS', 30000);
  const poolConfig = {
    connectionString: databaseUrl,
    max: envPositiveInt('PG_POOL_MAX', 10) || 10,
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
  const query = async (sql, params = []) => pool.query(translatePlaceholders(translateDialect(sql, 'postgres')), params);
  /** @type {DbAdapter} */
  const adapter = {
    client: 'postgres', query,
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

/** @param {string} dbPath @param {string} [corePath] */
function createSqlite(dbPath, corePath) {
  const Database = require('better-sqlite3');
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');
  if (corePath) db.prepare('ATTACH DATABASE ? AS core').run(corePath);
  /** @param {string} sql @param {unknown[]} [params] */
  const query = async (sql, params = []) => {
    sql = translateDialect(sql, 'sqlite');
    const stmt = db.prepare(sql);
    if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql)) return { rows: stmt.all(...params), rowCount: null, command: 'SELECT' };
    const result = stmt.run(...params);
    return { rows: [], rowCount: result.changes, command: result.changes ? 'UPDATE' : 'INSERT' };
  };
  /** @type {DbAdapter} */
  const txAdapter = {
    client: 'sqlite', query,
    async get(sql, params = []) { return db.prepare(translateDialect(sql, 'sqlite')).get(...params); },
    async all(sql, params = []) { return db.prepare(translateDialect(sql, 'sqlite')).all(...params); },
    async run(sql, params = [], options = {}) {
      let statement = translateDialect(sql, 'sqlite');
      if (options.returning && !/\bRETURNING\b/i.test(sql)) statement = `${sql.replace(/;\s*$/, '')} RETURNING ${options.returning}`;
      const stmt = db.prepare(statement);
      if (options.returning) {
        const row = stmt.get(...params);
        return { changes: row ? 1 : 0, lastInsertRowid: extractReturnedId(row, options.returning) };
      }
      const result = stmt.run(...params);
      return { changes: result.changes, lastInsertRowid: result.lastInsertRowid };
    },
    async withTransaction(fn) { return fn(txAdapter); },
    async close() {},
  };
  addHelpers(txAdapter);

  // Other requests must never run on this connection inside a suspended transaction.
  let tail = Promise.resolve();
  const enqueue = (fn) => {
    const result = tail.then(fn);
    tail = result.then(() => undefined, () => undefined);
    return result;
  };
  return addHelpers({
    ...txAdapter,
    query: (...args) => enqueue(() => txAdapter.query(...args)),
    get: (...args) => enqueue(() => txAdapter.get(...args)),
    all: (...args) => enqueue(() => txAdapter.all(...args)),
    run: (...args) => enqueue(() => txAdapter.run(...args)),
    withTransaction: (fn) => enqueue(async () => {
      db.exec('BEGIN IMMEDIATE');
      try { const value = await fn(txAdapter); db.exec('COMMIT'); return value; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    }),
    close: () => enqueue(() => db.close()),
  });
}

/** @param {string} [sqlitePath] @param {string} [corePath] @returns {DbAdapter} */
function createAdapter(sqlitePath = config.dbPath, corePath) {
  if (clientName === 'postgres') {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL is required when DB_CLIENT=postgres');
    return createPostgres(url);
  }
  return createSqlite(path.resolve(config.root, sqlitePath), corePath);
}

module.exports = {
  createAdapter,
  createPgTxAdapter,
  extractReturnedId,
  translatePlaceholders,
  validateSchema,
  normalizeSchemaCode,
  clientName,
};
