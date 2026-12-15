'use strict';

/**
 * Guarded zero-code-deploy cleanup for omitted-summary `meter_faulty = 1` flags on fuel_issues.
 *
 * Clears `meter_faulty = 0, meter_fault_reason = NULL` ONLY on non-voided slips where:
 *   1. `meter_reading IS NOT NULL AND meter_reading > 1` (already backfilled from running charts)
 *   2. `meter_fault_reason` indicates an omitted monthly summary import (never physical "METER NOT WORK")
 * Optionally (`--include-transfers`) also clears false `meter_faulty = 1` on non-metered
 * bulk transfer / subcontractor buckets (`TRANSFER-%`, `SITE-WCP`, `ELS SUBCONTRACTOR`, `S&S SOLUTION`).
 *
 * Usage:
 *   node scripts/clear_backfilled_summary_faulty.js --db /opt/workshopone-unified/data/workshopone_merged.db --month 2026-11 --dry-run
 *   node scripts/clear_backfilled_summary_faulty.js --db /opt/workshopone-unified/data/workshopone_merged.db --month 2026-11 --apply
 *   node scripts/clear_backfilled_summary_faulty.js --db /opt/workshopone-unified/data/workshopone_merged.db --month 2026-11 --include-transfers --apply
 */

const Database = require('better-sqlite3');

function getArg(flag, fallback = null) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const dbPath = getArg('--db', process.env.DB_PATH || './data/workshopone.db');
const yearMonth = getArg('--month', '2026-11');
const apply = process.argv.includes('--apply');
const includeTransfers = process.argv.includes('--include-transfers');

const db = new Database(dbPath, { readonly: !apply });
if (apply) {
  db.pragma('busy_timeout = 10000');
}

const SUMMARY_WHERE = `
  COALESCE(is_voided, 0) = 0
  AND COALESCE(voided, 0) = 0
  AND COALESCE(meter_faulty, 0) = 1
  AND meter_reading IS NOT NULL
  AND meter_reading > 1
  AND substr(issue_date, 1, 7) = ?
  AND (
    LOWER(COALESCE(meter_fault_reason, '')) LIKE '%monthly summary workbook%'
    OR LOWER(COALESCE(meter_fault_reason, '')) LIKE '%daily meter reading omitted%'
    OR LOWER(COALESCE(meter_fault_reason, '')) LIKE '%meter reading omitted%'
  )
`;

const TRANSFER_WHERE = `
  COALESCE(is_voided, 0) = 0
  AND COALESCE(voided, 0) = 0
  AND COALESCE(meter_faulty, 0) = 1
  AND substr(issue_date, 1, 7) = ?
  AND (
    UPPER(COALESCE(asset_code, vehicle_ref, '')) LIKE 'TRANSFER-%'
    OR UPPER(COALESCE(asset_code, vehicle_ref, '')) IN ('SITE-WCP', 'ELS SUBCONTRACTOR', 'S&S SOLUTION')
  )
`;

const summaryPreview = db.prepare(`
  SELECT COUNT(*) AS slips, COUNT(DISTINCT COALESCE(asset_id, asset_code, vehicle_ref)) AS assets
    FROM fuel_issues
   WHERE ${SUMMARY_WHERE}
`).get(yearMonth);

const transferPreview = includeTransfers
  ? db.prepare(`
      SELECT COUNT(*) AS slips, COUNT(DISTINCT COALESCE(asset_code, vehicle_ref)) AS buckets
        FROM fuel_issues
       WHERE ${TRANSFER_WHERE}
    `).get(yearMonth)
  : { slips: 0, buckets: 0 };

const untouchedPhysical = db.prepare(`
  SELECT COUNT(*) AS slips
    FROM fuel_issues
   WHERE COALESCE(is_voided, 0) = 0
     AND COALESCE(voided, 0) = 0
     AND COALESCE(meter_faulty, 0) = 1
     AND LOWER(COALESCE(meter_fault_reason, '')) LIKE '%not work%'
`).get();

console.log(JSON.stringify({
  mode: apply ? 'APPLY' : 'DRY_RUN',
  dbPath,
  yearMonth,
  includeTransfers,
  summaryBackfilledToClear: summaryPreview,
  transferBucketsToClear: transferPreview,
  physicalBrokenMetersPreserved: untouchedPhysical.slips,
}, null, 2));

if (!apply) {
  console.log('Dry run only. Re-run with --apply after verifying a cold backup.');
  db.close();
  process.exit(0);
}

const runTx = db.transaction(() => {
  const r1 = db.prepare(`
    UPDATE fuel_issues
       SET meter_faulty = 0,
           meter_fault_reason = NULL,
           updated_at = datetime('now')
     WHERE ${SUMMARY_WHERE}
  `).run(yearMonth);

  let r2 = { changes: 0 };
  if (includeTransfers) {
    r2 = db.prepare(`
      UPDATE fuel_issues
         SET meter_faulty = 0,
             meter_fault_reason = NULL,
             updated_at = datetime('now')
       WHERE ${TRANSFER_WHERE}
    `).run(yearMonth);
  }
  return { summaryCleared: r1.changes, transfersCleared: r2.changes };
});

const result = runTx();
console.log('APPLIED:', JSON.stringify(result));
db.close();
