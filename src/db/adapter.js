'use strict';
// @ts-check

const path = require('node:path');
const config = require('../config');

/** @typedef {{rows: object[], rowCount: number|null, command: string}} QueryResult */
/** @typedef {{query: (sql:string, params?:unknown[])=>Promise<QueryResult>, get:(sql:string, params?:unknown[])=>Promise<object|undefined>, all:(sql:string, params?:unknown[])=>Promise<object[]>, run:(sql:string, params?:unknown[], options?:{returning?:string})=>Promise<{changes:number,lastInsertRowid:number|bigint|null}>, withTransaction:<T>(fn:(tx:DbAdapter)=>Promise<T>)=>Promise<T>, table:(schema:string,name:string)=>string, withSchema:(schema:string)=>DbAdapter, now:()=>string, insertIgnore:(sql:string)=>string, close:()=>Promise<void>, client:string}} DbAdapter */

const SCHEMAS = new Set(['core', 'cw', 'mtr', 'hydraulic', 'public']);

function validateSchema(schema) {
  if (!SCHEMAS.has(String(schema).toLowerCase())) throw new Error(`Unsupported database schema: ${schema}`);
  return String(schema).toLowerCase();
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
    return adapter.client === 'postgres' ? `\"${validSchema}\".\"${name}\"` : String(name);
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

/** @param {string} sql */
function translatePlaceholders(sql) {
  let i = 0;
  let out = '';
  let quote = '';
  for (let p = 0; p < sql.length; p++) {
    const ch = sql[p];
    if (quote) {
      out += ch;
      if (ch === quote && sql[p - 1] !== '\\') quote = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { quote = ch; out += ch; continue; }
    if (ch === '?') out += `$${++i}`;
    else out += ch;
  }
  return out;
}

/** @param {string} databaseUrl */
function createPostgres(databaseUrl) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: databaseUrl, max: Number(process.env.PG_POOL_MAX) || 10, application_name: 'workshopone' });
  /** @param {string} sql @param {unknown[]} [params] */
  const query = async (sql, params = []) => pool.query(translatePlaceholders(translateDialect(sql, 'postgres')), params);
  /** @type {DbAdapter} */
  const adapter = {
    client: 'postgres', query,
    async get(sql, params = []) { return (await query(sql, params)).rows[0]; },
    async all(sql, params = []) { return (await query(sql, params)).rows; },
    async run(sql, params = [], options = {}) {
      const statement = options.returning && !/\bRETURNING\b/i.test(sql) ? `${sql.replace(/;\s*$/, '')} RETURNING ${options.returning}` : sql;
      const result = await query(statement, params);
      return { changes: result.rowCount || 0, lastInsertRowid: result.rows[0] && result.rows[0].id != null ? result.rows[0].id : null };
    },
    async withTransaction(fn) {
      const client = await pool.connect();
      /** @type {DbAdapter} */
      const tx = {
        client: 'postgres',
        async query(sql, params = []) { return client.query(translatePlaceholders(translateDialect(sql, 'postgres')), params); },
        async get(sql, params = []) { return (await tx.query(sql, params)).rows[0]; },
        async all(sql, params = []) { return (await tx.query(sql, params)).rows; },
        async run(sql, params = [], options = {}) {
          const statement = options.returning && !/\bRETURNING\b/i.test(sql) ? `${sql.replace(/;\s*$/, '')} RETURNING ${options.returning}` : sql;
          const result = await tx.query(statement, params);
          return { changes: result.rowCount || 0, lastInsertRowid: result.rows[0] && result.rows[0].id != null ? result.rows[0].id : null };
        },
        async withTransaction(inner) { return inner(tx); }, async close() {},
      };
      try { await client.query('BEGIN'); const result = await fn(addHelpers(tx)); await client.query('COMMIT'); return result; }
      catch (error) { await client.query('ROLLBACK'); throw error; }
      finally { client.release(); }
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
        return { changes: row ? 1 : 0, lastInsertRowid: row && row[options.returning] != null ? row[options.returning] : null };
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

module.exports = { createAdapter, translatePlaceholders, clientName };
