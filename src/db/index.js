'use strict';

// PostgreSQL 16+ only entry point.
// Legacy synchronous SQLite helpers (get/all/run/tx) have been retired.
// Use async PostgreSQL repositories under src/db/repos/ and src/db/runtime.js.

const { migratePostgres } = require('./postgres_migrate');
const { runtimeDb } = require('./runtime');
const multidb = require('./multidb');

let _migrationPromise = null;

function migrate() {
  if (!_migrationPromise) {
    _migrationPromise = migratePostgres(runtimeDb()).catch((err) => {
      _migrationPromise = null;
      throw err;
    });
  }
  return _migrationPromise;
}

const syncUnavailable = (fn) => () => {
  throw new Error(
    `Legacy synchronous db.${fn}() has been removed. WorkshopOne is PostgreSQL 16+ only; ` +
    'use async repositories under src/db/repos/ or src/db/runtime.js.'
  );
};

module.exports = {
  db: null,
  rawDb: null,
  migrate,
  get: syncUnavailable('get'),
  all: syncUnavailable('all'),
  run: syncUnavailable('run'),
  tx: syncUnavailable('tx'),
  multidb,
};
