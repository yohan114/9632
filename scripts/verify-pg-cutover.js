'use strict';

/**
 * Read-Only PostgreSQL 16 Cutover Verification & Financial Sign-Off CLI.
 *
 * Verifies an imported PostgreSQL database without mutating a single row:
 *   1. Schema & row-count reconciliation against read-only SQLite source copies (when `--source` is supplied).
 *   2. Full decimal-exact financial, stock, fuel, fleet, MRN/GRN/MTN, job-card, labour, and Hydraulic GL reconciliation.
 *   3. Foreign-key constraint audit across all schemas.
 *   4. Identity sequence non-collision verification (`nextval > MAX(id)`).
 *   5. Hydraulic General Ledger double-entry balance (`SUM(Debit) = SUM(Credit)` per JournalID)
 *      and Hydraulic Labour Bills SHA-256 hash-chain + AES-256-GCM seal verification.
 *   6. Encryption key (`mfa.key`, `hydraulic_labour_bill.key`) and `uploads/` attachment inventory.
 *
 * Usage:
 *   DATABASE_URL=postgresql://... node scripts/verify-pg-cutover.js [--source=./data] [--uploads=./uploads] [--migration-report=migration_report.json] [--report=cutover_signoff.json]
 */

const fs = require('node:fs');
const path = require('node:path');
const { Pool } = require('pg');
const {
  resolveTopology,
  reconcile,
  verifySequences,
  verifyForeignKeys,
  verifyHydraulicIntegrityInPg,
  auditKeysAndAttachments,
} = require('./migrate-sqlite-to-pg');

async function verifyCutover(pool, opts = {}) {
  const schemas = ['core', 'cw', 'mtr', 'hydraulic', 'public'];
  const result = {
    ok: true,
    verifiedAt: new Date().toISOString(),
    reconciliation: null,
    expectedPostImportDeltas: [],
    foreignKeys: null,
    sequences: null,
    hydraulicIntegrity: null,
    keysAndAttachments: null,
    errors: [],
  };

  let topo = null;
  if (opts.source) {
    topo = resolveTopology(opts.source, { autoSplit: Boolean(opts.autoSplit), hydraulicFile: opts.hydraulicFile });
    if (topo.error) {
      result.ok = false;
      result.errors.push(topo.error);
      return result;
    }
    for (const s of topo.sources) {
      if (!schemas.includes(s.schema)) schemas.push(s.schema);
    }
  }

  const client = await pool.connect();
  try {
    // 1. Optional SQLite <-> PG row count & aggregate reconciliation
    if (topo && topo.sources.length) {
      const targetTables = (await client.query(
        `SELECT schemaname AS schema, tablename AS table
           FROM pg_tables
          WHERE schemaname = ANY($1)
            AND NOT (schemaname = 'public' AND tablename = 'schema_migrations')
          ORDER BY schemaname, tablename`,
        [schemas]
      )).rows;
      result.reconciliation = await reconcile(client, topo.sources, targetTables);

      // Account for deterministic post-import transforms applied by migrate-sqlite-to-pg.js
      // after initial raw row reconciliation:
      //   1. seedWorkshopCatalogue(): copies core.store_items into empty workshop store_items tables.
      //   2. Opt-in --remediate-orphans DELETE entries documented in --migration-report.
      const remediationDeletes = new Map();
      if (opts.migrationReportPath && fs.existsSync(opts.migrationReportPath)) {
        try {
          const migReport = JSON.parse(fs.readFileSync(opts.migrationReportPath, 'utf8'));
          for (const entry of (migReport.remediationLog || [])) {
            if (/^DELETE\b/i.test(String(entry.action || '')) && Number(entry.affectedRows) > 0) {
              const key = `${entry.schema}.${entry.table}`;
              remediationDeletes.set(key, (remediationDeletes.get(key) || 0) + Number(entry.affectedRows));
            }
          }
        } catch (repErr) {
          result.ok = false;
          result.errors.push(`Failed reading migration report ${opts.migrationReportPath}: ${repErr.message}`);
        }
      }

      const coreStoreItemsRow = (result.reconciliation.rowCounts || []).find(
        (r) => r.schema === 'core' && r.table === 'store_items'
      );
      const coreStoreItemsCount = coreStoreItemsRow && coreStoreItemsRow.sqlite === coreStoreItemsRow.postgres
        ? coreStoreItemsRow.postgres
        : null;

      const remainingMismatches = [];
      for (const m of result.reconciliation.mismatches) {
        if (
          m.kind === 'row_count' &&
          m.table === 'store_items' &&
          !['core', 'public', 'hydraulic'].includes(m.schema) &&
          m.sqlite === 0 &&
          coreStoreItemsCount != null &&
          m.postgres === coreStoreItemsCount
        ) {
          result.expectedPostImportDeltas.push({
            ...m,
            reason: 'workshop store_items seeded identically from core.store_items via seedWorkshopCatalogue',
          });
          continue;
        }
        const remKey = `${m.schema}.${m.table}`;
        if (
          m.kind === 'row_count' &&
          remediationDeletes.has(remKey) &&
          m.sqlite - remediationDeletes.get(remKey) === m.postgres
        ) {
          result.expectedPostImportDeltas.push({
            ...m,
            remediatedDeletedRows: remediationDeletes.get(remKey),
            reason: 'exact match after documented --remediate-orphans deletion in migration_report.json',
          });
          continue;
        }
        remainingMismatches.push(m);
      }
      result.reconciliation.mismatches = remainingMismatches;

      if (result.reconciliation.mismatches.length > 0) {
        result.ok = false;
        result.errors.push(`Reconciliation mismatches: ${result.reconciliation.mismatches.length}`);
      }
      result.keysAndAttachments = auditKeysAndAttachments(topo.sources, {
        sourceDir: topo.sourceDir,
        uploadsDir: opts.uploadsDir,
        keysDir: opts.keysDir,
      });
    }

    // 2. Foreign-key verification
    try {
      result.foreignKeys = await verifyForeignKeys(client, schemas);
    } catch (fkErr) {
      result.ok = false;
      result.foreignKeys = { ok: false, error: fkErr.message };
      result.errors.push(fkErr.message);
    }

    // 3. Identity sequence non-collision check
    result.sequences = await verifySequences(client, schemas);
    if (result.sequences.collisions.length > 0) {
      result.ok = false;
      result.errors.push(`Sequence collisions detected: ${result.sequences.collisions.length}`);
    }

    // 4. Hydraulic GL double-entry & Labour Bill hash-chain/seal check
    result.hydraulicIntegrity = await verifyHydraulicIntegrityInPg(client);
    if (!result.hydraulicIntegrity.ok) {
      result.ok = false;
      result.errors.push(`Hydraulic integrity errors: ${result.hydraulicIntegrity.errors.length}`);
    }

    return result;
  } finally {
    client.release();
    if (topo) topo.cleanup();
  }
}

async function main(argv = process.argv.slice(2)) {
  const argVal = (prefix) => argv.find((a) => a.startsWith(prefix))?.slice(prefix.length);
  const source = argVal('--source=') || process.env.SQLITE_SOURCE || null;
  const uploadsDir = argVal('--uploads=');
  const migrationReportPath = argVal('--migration-report=') || null;
  const reportPath = argVal('--report=');
  const autoSplit = argv.includes('--auto-split');

  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is required');
  }

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const report = await verifyCutover(pool, { source, uploadsDir, migrationReportPath, autoSplit });
    if (reportPath) {
      fs.mkdirSync(path.dirname(path.resolve(reportPath)), { recursive: true });
      fs.writeFileSync(path.resolve(reportPath), JSON.stringify(report, null, 2));
    }
    console.log(JSON.stringify(report, null, 2));
    return report.ok ? 0 : 1;
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((err) => {
    console.error(err.stack || err);
    process.exitCode = 1;
  });
}

module.exports = { verifyCutover, main };
