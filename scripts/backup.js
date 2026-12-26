'use strict';

// Take a manual PostgreSQL 16+ logical backup now (same routine the scheduler uses):
// pg_dump --format=custom + SHA-256 checksum + recovery manifest + pg_restore --list TOC verify + tiered retention.
//   node scripts/backup.js

const config = require('../src/config');
const pgBackup = require('../src/lib/pg_backup');

async function run() {
  config.assertPostgresConfig();
  const res = await pgBackup.snapshotPg();
  console.log(`PostgreSQL backup written: ${res.dumpPath} (${(res.bytes / (1024 * 1024)).toFixed(2)} MB, sha256=${res.sha256.slice(0, 12)}...)`);
  if (res.mirror) {
    console.log(`Mirror (${res.mirror.dir}): ${res.mirror.ok ? 'ok' : `FAILED (${res.mirror.error})`}`);
  }
  console.log(`Retention: kept ${res.pruned.kept}, pruned ${res.pruned.removed}`);
  return 0;
}

run()
  .then((code) => process.exit(code))
  .catch((err) => {
    console.error('PostgreSQL backup failed:', err && err.message ? err.message : err);
    process.exit(1);
  });
