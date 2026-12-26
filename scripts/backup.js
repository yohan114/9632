'use strict';

// Take a manual DB snapshot now (same routine the scheduler uses).
// Supports both PostgreSQL 16+ (pg_dump + SHA-256 + TOC verify + tiered retention)
// and legacy SQLite snapshots.
//   node scripts/backup.js

const config = require('../src/config');
const isPg = config.dbClient === 'postgres' || Boolean(config.databaseUrl);

async function run() {
  if (isPg) {
    const pgBackup = require('../src/lib/pg_backup');
    const res = await pgBackup.snapshotPg();
    console.log(`PostgreSQL backup written: ${res.dumpPath} (${(res.bytes / (1024 * 1024)).toFixed(2)} MB, sha256=${res.sha256.slice(0, 12)}...)`);
    if (res.mirror) {
      console.log(`Mirror (${res.mirror.dir}): ${res.mirror.ok ? 'ok' : `FAILED (${res.mirror.error})`}`);
    }
    console.log(`Retention: kept ${res.pruned.kept}, pruned ${res.pruned.removed}`);
    return 0;
  }
  const { snapshot } = require('../src/lib/backup');
  const dest = await snapshot();
  if (dest) console.log('Backup written:', dest);
  return dest ? 0 : 1;
}

run()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error('Backup failed:', err && err.message ? err.message : err);
    process.exit(1);
  });
