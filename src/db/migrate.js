'use strict';

// PostgreSQL 16+ schema migration CLI:
//   npm run migrate
//   node src/db/migrate.js

const config = require('../config');
const { createAdapter } = require('./adapter');
const { migratePostgres } = require('./postgres_migrate');

async function main() {
  config.assertPostgresConfig();
  const adapter = createAdapter();
  try {
    const result = await migratePostgres(adapter);
    const applied = Array.isArray(result.appliedMigrations) && result.appliedMigrations.length
      ? `; newly applied: ${result.appliedMigrations.join(', ')}`
      : '';
    console.log(`PostgreSQL schema applied (${result.statements} baseline statements; ${result.version}${applied}).`);
  } finally {
    await adapter.close().catch(() => {});
  }
}

main().catch((error) => {
  console.error('[migrate] Failed:', error && error.message ? error.message : error);
  process.exit(1);
});
