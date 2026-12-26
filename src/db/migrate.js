'use strict';
const fs = require('node:fs');
const config = require('../config');

if (process.env.DB_CLIENT === 'postgres' || process.env.DATABASE_URL) {
  const { createAdapter } = require('./adapter');
  const { migratePostgres } = require('./postgres_migrate');
  const adapter = createAdapter();
  migratePostgres(adapter)
    .then((result) => console.log(`PostgreSQL schema applied (${result.statements} statements; ${result.version}).`))
    .catch((error) => { console.error(error); process.exitCode = 1; })
    .finally(() => adapter.close().catch(() => {}));
} else {
  if (process.argv.includes('--reset')) {
    for (const suffix of ['', '-shm', '-wal']) { try { fs.unlinkSync(config.dbPath + suffix); } catch {} }
    console.log('Removed existing database file.');
  }
  const { migrate } = require('./index');
  migrate();
  console.log('Schema applied to', config.dbPath);
}
