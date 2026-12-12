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
  const pgConn = {
    client: 'postgres',
    dbPath: 'postgres://hydraulic',
    query: (sql, params = []) => runtimeDb().withSchema('hydraulic').all(sql, params),
    execute: (sql, params = []) => runtimeDb().withSchema('hydraulic').run(sql, params),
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
