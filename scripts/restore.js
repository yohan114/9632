'use strict';

// Verify or restore a PostgreSQL 16+ custom-format backup snapshot (.dump).
//
//   node scripts/restore.js --verify [dump-path|--latest]   (default; non-destructive)
//   node scripts/restore.js --verify --scratch-url postgresql://... [dump-path|--latest]
//   node scripts/restore.js --replace --yes [dump-path|--latest]
//
// --verify   verifies SHA-256 checksum, PGDMP archive header, pg_restore --list TOC, and
//            (when --scratch-url or PG_VERIFY_DATABASE_URL is configured) performs a live
//            restore rehearsal into a disposable scratch database.
// --replace  restores the dump into DATABASE_URL using pg_restore --clean --single-transaction.
//            Requires --yes. STOP THE SERVER before running --replace.

const fs = require('fs');
const config = require('../src/config');
const pgBackup = require('../src/lib/pg_backup');

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const valueOf = (f) => {
  const i = args.indexOf(f);
  return i >= 0 ? args[i + 1] : null;
};

async function main() {
  config.assertPostgresConfig();

  const positional = args.find((a, idx) => {
    if (a.startsWith('--')) return false;
    const prev = idx > 0 ? args[idx - 1] : '';
    return prev !== '--scratch-url' && prev !== '--into';
  });
  const dumpPath = (positional && fs.existsSync(positional)) ? positional : null;
  const scratchDatabaseUrl = valueOf('--scratch-url') || config.pgVerifyDatabaseUrl || null;

  if (has('--replace')) {
    const latest = pgBackup.listPgDumps(config.backupDir)[0];
    const targetDump = dumpPath || (latest && latest.full);
    if (!targetDump) {
      console.error('No PostgreSQL dump snapshot found in', config.backupDir);
      process.exit(1);
    }
    const res = await pgBackup.restorePgBackup({
      dumpPath: targetDump,
      confirmYes: has('--yes'),
    });
    console.log(
      `PostgreSQL database restored from ${res.restored} ` +
      `(pre-verified TOC=${res.preCheck.tocEntries} entries). Restart the server.`
    );
    return;
  }

  // Default: --verify (non-destructive)
  const verdict = await pgBackup.verifyPgBackup({
    dumpPath,
    backupDir: config.backupDir,
    scratchDatabaseUrl,
  });
  console.log(
    `PostgreSQL Restore VERIFIED: ${verdict.snapshot} ` +
    `(${verdict.tocEntries} TOC entries, checksum=${verdict.checksumVerified ? 'verified' : 'no-sidecar'}, method=${verdict.method})`
  );
  if (verdict.scratchRehearsal) {
    console.log(
      `  Scratch rehearsal OK: ${verdict.scratchRehearsal.tablesCount} tables, ` +
      `${verdict.scratchRehearsal.usersCount} users`
    );
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('\n  POSTGRESQL RESTORE CHECK FAILED:', err && err.message ? err.message : err, '\n');
    process.exit(1);
  });
