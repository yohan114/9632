'use strict';
// @ts-check

const path = require('node:path');
const config = require('../config');

/** @typedef {{rows: object[], rowCount: number|null, command: string}} QueryResult */
/** @typedef {{query: (sql:string, params?:unknown[])=>Promise<QueryResult>, get:(sql:string, params?:unknown[])=>Promise<object|undefined>, all:(sql:string, params?:unknown[])=>Promise<object[]>, run:(sql:string, params?:unknown[])=>Promise<{changes:number,lastInsertRowid:number|bigint|null}>, withTransaction:<T>(fn:(tx:DbAdapter)=>Promise<T>)=>Promise<T>, close:()=>Promise<void>, client:string}} DbAdapter */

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
  const query = async (sql, params = []) => pool.query(translatePlaceholders(sql), params);
  /** @type {DbAdapter} */
  const adapter = {
    client: 'postgres', query,
    async get(sql, params = []) { return (await query(sql, params)).rows[0]; },
    async all(sql, params = []) { return (await query(sql, params)).rows; },
    async run(sql, params = []) { const result = await query(sql, params); return { changes: result.rowCount || 0, lastInsertRowid: result.rows[0] && result.rows[0].id != null ? result.rows[0].id : null }; },
    async withTransaction(fn) {
      const client = await pool.connect();
      /** @type {DbAdapter} */
      const tx = {
        client: 'postgres',
        async query(sql, params = []) { return client.query(translatePlaceholders(sql), params); },
        async get(sql, params = []) { return (await tx.query(sql, params)).rows[0]; },
        async all(sql, params = []) { return (await tx.query(sql, params)).rows; },
        async run(sql, params = []) { const result = await tx.query(sql, params); return { changes: result.rowCount || 0, lastInsertRowid: result.rows[0] && result.rows[0].id != null ? result.rows[0].id : null }; },
        async withTransaction(inner) { return inner(tx); }, async close() {},
      };
      try { await client.query('BEGIN'); const result = await fn(tx); await client.query('COMMIT'); return result; }
      catch (error) { await client.query('ROLLBACK'); throw error; }
      finally { client.release(); }
    },
    async close() { await pool.end(); },
  };
  return adapter;
}

/** @param {string} dbPath */
function createSqlite(dbPath) {
  const Database = require('better-sqlite3');
  const db = new Database(dbPath);
  db.pragma('foreign_keys = ON');
  /** @param {string} sql @param {unknown[]} [params] */
  const query = async (sql, params = []) => {
    const stmt = db.prepare(sql);
    if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql)) return { rows: stmt.all(...params), rowCount: null, command: 'SELECT' };
    const result = stmt.run(...params);
    return { rows: [], rowCount: result.changes, command: result.changes ? 'UPDATE' : 'INSERT' };
  };
  /** @type {DbAdapter} */
  const adapter = {
    client: 'sqlite', query,
    async get(sql, params = []) { return db.prepare(sql).get(...params); },
    async all(sql, params = []) { return db.prepare(sql).all(...params); },
    async run(sql, params = []) { const result = db.prepare(sql).run(...params); return { changes: result.changes, lastInsertRowid: result.lastInsertRowid }; },
    async withTransaction(fn) {
      db.exec('BEGIN IMMEDIATE');
      try { const value = await fn(adapter); db.exec('COMMIT'); return value; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    },
    async close() { db.close(); },
  };
  return adapter;
}

/** @returns {DbAdapter} */
function createAdapter() {
  if (clientName === 'postgres') {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL is required when DB_CLIENT=postgres');
    return createPostgres(url);
  }
  return createSqlite(path.resolve(config.root, process.env.DB_PATH || './data/workshopone_merged.db'));
}

module.exports = { createAdapter, translatePlaceholders, clientName };
