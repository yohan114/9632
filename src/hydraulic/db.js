'use strict';

/**
 * Hydraulic Subsystem Data Layer — SQLite via better-sqlite3.
 *
 * Keeps the Hydraulic Hose Repair & Smart Billing database in its own dedicated
 * SQLite file (default: ./data/hydraulic.db) inside the unified WorkshopOne :1949
 * server so its 57 tables, 7 DB-level immutability triggers, double-entry General
 * Ledger, and custom Now() local-time UDF stay cleanly isolated with zero schema
 * collisions against workshopone_merged.db.
 */

const fs = require('fs');
const path = require('path');
const config = require('../config');
const { clientName } = require('../db/adapter');

if (clientName === 'postgres') {
  const { runtimeDb } = require('../db/runtime');

  let metaPromise = null;
  async function loadHydraulicMeta() {
    if (!metaPromise) {
      metaPromise = (async () => {
        const db = runtimeDb();
        const rows = await db.all(
          `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'hydraulic'`
        );
        const tables = new Map();
        const columns = new Map();
        const exactColumns = new Set();
        for (const r of rows) {
          tables.set(String(r.table_name).toLowerCase(), String(r.table_name));
          columns.set(String(r.column_name).toLowerCase(), String(r.column_name));
          exactColumns.add(String(r.column_name));
        }
        return { tables, columns, exactColumns };
      })().catch((err) => {
        metaPromise = null;
        throw err;
      });
    }
    return metaPromise;
  }

  function translateHydraulicSql(sql, meta) {
    let out = String(sql || '')
      .replace(/\bNow\s*\(\s*\)/gi, 'NOW()')
      .replace(/\bdatetime\(\s*'now'\s*(?:,\s*'localtime'\s*)?\)/gi, 'NOW()')
      .replace(/\bdate\(\s*'now'\s*(?:,\s*'localtime'\s*)?\)/gi, 'CURRENT_DATE')
      .replace(/\bIFNULL\s*\(/gi, 'COALESCE(')
      .replace(/\bstrftime\s*\(\s*'%Y-%m'\s*,\s*([^)]+)\)/gi, "TO_CHAR(CAST($1 AS TIMESTAMP), 'YYYY-MM')")
      .replace(/\bstrftime\s*\(\s*'%Y-%m-%d'\s*,\s*([^)]+)\)/gi, "TO_CHAR(CAST($1 AS TIMESTAMP), 'YYYY-MM-DD')");

    const KEYWORDS = new Set([
      'select', 'from', 'where', 'join', 'left', 'right', 'inner', 'outer', 'cross', 'on', 'as', 'and', 'or', 'not',
      'in', 'is', 'null', 'true', 'false', 'order', 'by', 'group', 'having', 'limit', 'offset', 'asc', 'desc',
      'distinct', 'case', 'when', 'then', 'else', 'end', 'count', 'sum', 'avg', 'min', 'max', 'coalesce', 'round',
      'cast', 'like', 'ilike', 'between', 'exists', 'union', 'all', 'insert', 'into', 'values', 'update', 'set',
      'delete', 'create', 'table', 'if', 'returning', 'conflict', 'do', 'nothing', 'now', 'current_date',
      'current_timestamp', 'to_char', 'timestamp', 'numeric', 'text', 'integer', 'bigint', 'double', 'precision',
      'date', 'substr', 'substring', 'upper', 'lower', 'trim', 'length', 'abs', 'replace', 'nullif', 'with',
    ]);

    // Tokenize skipping single-quoted strings and double-quoted identifiers
    const tableCtx = new Set(['from', 'join', 'into', 'update']);
    let res = '';
    let i = 0;
    let prevWord = '';
    let afterDot = false;
    while (i < out.length) {
      const ch = out[i];
      if (ch === "'" || ch === '"') {
        const q = ch;
        let j = i + 1;
        while (j < out.length) {
          if (out[j] === q) {
            if (out[j + 1] === q) { j += 2; continue; }
            j++;
            break;
          }
          j++;
        }
        res += out.slice(i, j);
        afterDot = false;
        i = j;
        continue;
      }
      if (/[A-Za-z_]/.test(ch)) {
        let j = i + 1;
        while (j < out.length && /[A-Za-z0-9_]/.test(out[j])) j++;
        const tok = out.slice(i, j);
        const low = tok.toLowerCase();
        const nextCh = out[j];
        if (!afterDot && tableCtx.has(prevWord) && meta.tables.has(low)) {
          res += `"hydraulic"."${meta.tables.get(low)}"`;
        } else if (!afterDot && nextCh === '.' && meta.tables.has(low)) {
          res += `"${meta.tables.get(low)}"`;
        } else if (afterDot && meta.columns.has(low)) {
          res += `"${meta.exactColumns.has(tok) ? tok : meta.columns.get(low)}"`;
        } else if (!KEYWORDS.has(low) && nextCh !== '(' && nextCh !== '.' && meta.columns.has(low) && !meta.tables.has(low)) {
          res += `"${meta.exactColumns.has(tok) ? tok : meta.columns.get(low)}"`;
        } else {
          res += tok;
        }
        prevWord = low;
        afterDot = false;
        i = j;
        continue;
      }
      if (ch === '.') afterDot = true;
      else if (!/\s/.test(ch)) {
        afterDot = false;
        if (ch !== '(') prevWord = '';
      }
      res += ch;
      i++;
    }
    return res;
  }

  const pgConn = {
    client: 'postgres',
    dbPath: 'postgres://hydraulic',
    async query(sql, params = []) {
      const meta = await loadHydraulicMeta();
      const translated = translateHydraulicSql(sql, meta);
      return runtimeDb().withSchema('hydraulic').all(translated, params);
    },
    async execute(sql, params = []) {
      const meta = await loadHydraulicMeta();
      const translated = translateHydraulicSql(sql, meta);
      return runtimeDb().withSchema('hydraulic').run(translated, params);
    },
    close: () => {},
    _db: null,
  };
  module.exports = pgConn;
} else {
  const Database = require('better-sqlite3');

  const DB_PATH = process.env.HYDRAULIC_DB
    ? path.resolve(process.env.HYDRAULIC_DB)
    : config.hydraulicDbPath;

  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

  const db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  db.pragma('foreign_keys = ON');

  function pad2(n) { return String(n).padStart(2, '0'); }
  db.function('Now', () => {
    const d = new Date();
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ` +
      `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  });

  function runSql(sql) {
    const stmt = db.prepare(sql);
    return stmt.reader ? stmt.all() : stmt.run();
  }

  const connection = {
    client: 'sqlite',
    dbPath: DB_PATH,
    query: (sql) => new Promise((resolve, reject) => {
      try { resolve(runSql(sql)); } catch (e) { reject(e); }
    }),
    execute: (sql) => new Promise((resolve, reject) => {
      try { resolve(runSql(sql)); } catch (e) { reject(e); }
    }),
    close: () => {
      try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (_) {}
      try { if (db.open) db.close(); } catch (_) {}
    },
    /** Underlying better-sqlite3 handle (for transactions / pragmas / online backup). */
    _db: db,
  };

  module.exports = connection;
}
