'use strict';

/**
 * Migration 084 — Vehicle Service Data Module Upgrade & Double-Count Prevention Links
 *
 * Additive, idempotent migration on `service_jobs` and `stock_ledger`:
 *   1. Adds structured service fields to `service_jobs`:
 *      - performed_by_type ('INTERNAL_WORKSHOP' | 'EXTERNAL_VENDOR')
 *      - vendor_name, invoice_no
 *      - meter_unit ('KM' | 'HRS'), next_service_date
 *      - labour_mode ('PERCENT' | 'FIXED'), external_service_charge
 *      - notes, job_card_id (explicit dedup FK to job_cards)
 *      - status ('ACTIVE' | 'VOIDED'), voided_at, voided_by, void_reason, updated_at
 *   2. Adds explicit `service_id` FK column to `stock_ledger` and backfills it from
 *      existing 'Service record #<id>...' rows so service oil movements never double-count.
 *   3. Backfills `service_jobs.meter_unit` and `service_jobs.job_card_id` safely.
 *   4. Adds targeted indexes for fast Service CRUD filtering & Cost Teardown aggregation.
 */

function hasTable(db, name) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function getCols(db, table) {
  if (!hasTable(db, table)) return new Set();
  return new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map((c) => c.name));
}

function runMigration(db) {
  const result = {
    addedServiceCols: [],
    addedStockLedgerServiceId: false,
    backfilledStockLedgerServiceIds: 0,
    backfilledMeterUnits: 0,
    backfilledJobCardLinks: 0,
    indexesCreated: 0,
  };

  if (!hasTable(db, 'service_jobs')) return result;

  const execTx = db.transaction(() => {
    const svcCols = getCols(db, 'service_jobs');
    const desiredCols = [
      ['performed_by_type', "TEXT NOT NULL DEFAULT 'INTERNAL_WORKSHOP'"],
      ['vendor_name', 'TEXT'],
      ['invoice_no', 'TEXT'],
      ['meter_unit', 'TEXT'],
      ['next_service_date', 'TEXT'],
      ['labour_mode', "TEXT NOT NULL DEFAULT 'PERCENT'"],
      ['external_service_charge', 'REAL NOT NULL DEFAULT 0'],
      ['notes', 'TEXT'],
      ['job_card_id', 'INTEGER'],
      ['status', "TEXT NOT NULL DEFAULT 'ACTIVE'"],
      ['voided_at', 'TEXT'],
      ['voided_by', 'INTEGER'],
      ['void_reason', 'TEXT'],
      ['updated_at', 'TEXT'],
    ];

    for (const [col, def] of desiredCols) {
      if (!svcCols.has(col)) {
        db.exec(`ALTER TABLE service_jobs ADD COLUMN ${col} ${def}`);
        result.addedServiceCols.push(col);
      }
    }

    // Ensure normalized non-null defaults on pre-existing rows
    db.exec(`
      UPDATE service_jobs
         SET performed_by_type = COALESCE(NULLIF(TRIM(performed_by_type), ''), 'INTERNAL_WORKSHOP'),
             labour_mode = COALESCE(NULLIF(TRIM(labour_mode), ''), 'PERCENT'),
             external_service_charge = COALESCE(external_service_charge, 0),
             status = COALESCE(NULLIF(TRIM(status), ''), 'ACTIVE')
       WHERE performed_by_type IS NULL OR performed_by_type = ''
          OR labour_mode IS NULL OR labour_mode = ''
          OR external_service_charge IS NULL
          OR status IS NULL OR status = '';
    `);

    // Backfill meter_unit ('HRS' | 'KM') where inferable from existing text fields
    const hrsRes = db.prepare(`
      UPDATE service_jobs
         SET meter_unit = 'HRS'
       WHERE meter_unit IS NULL
         AND (
           LOWER(COALESCE(meter_reading, '')) LIKE '%hr%'
           OR LOWER(COALESCE(next_service_meter, '')) LIKE '%hr%'
           OR LOWER(COALESCE(service_type, '')) LIKE '%hr%'
         )
    `).run();
    const kmRes = db.prepare(`
      UPDATE service_jobs
         SET meter_unit = 'KM'
       WHERE meter_unit IS NULL
         AND (
           LOWER(COALESCE(meter_reading, '')) LIKE '%km%'
           OR LOWER(COALESCE(next_service_meter, '')) LIKE '%km%'
           OR LOWER(COALESCE(service_type, '')) LIKE '%km%'
         )
    `).run();
    result.backfilledMeterUnits = (hrsRes.changes || 0) + (kmRes.changes || 0);

    // Backfill job_card_id for service_jobs linked to service-type job_cards (by job_no or job_request_id)
    if (hasTable(db, 'job_cards')) {
      const jcByNo = db.prepare(`
        UPDATE service_jobs
           SET job_card_id = (
             SELECT jc.id FROM job_cards jc
              WHERE COALESCE(jc.status, '') <> 'REJECTED'
                AND UPPER(TRIM(jc.job_no)) = UPPER(TRIM(service_jobs.job_no))
              ORDER BY jc.id DESC LIMIT 1
           )
         WHERE job_card_id IS NULL
           AND job_no IS NOT NULL AND TRIM(job_no) <> ''
           AND EXISTS (
             SELECT 1 FROM job_cards jc
              WHERE COALESCE(jc.status, '') <> 'REJECTED'
                AND UPPER(TRIM(jc.job_no)) = UPPER(TRIM(service_jobs.job_no))
           )
      `).run();

      const jcByReq = db.prepare(`
        UPDATE service_jobs
           SET job_card_id = (
             SELECT jc.id FROM job_cards jc
              WHERE COALESCE(jc.status, '') <> 'REJECTED'
                AND jc.type = 'service'
                AND jc.job_request_id = service_jobs.job_request_id
              ORDER BY jc.id DESC LIMIT 1
           )
         WHERE job_card_id IS NULL
           AND job_request_id IS NOT NULL
           AND EXISTS (
             SELECT 1 FROM job_cards jc
              WHERE COALESCE(jc.status, '') <> 'REJECTED'
                AND jc.type = 'service'
                AND jc.job_request_id = service_jobs.job_request_id
           )
      `).run();
      result.backfilledJobCardLinks = (jcByNo.changes || 0) + (jcByReq.changes || 0);
    }

    // Add explicit service_id FK on stock_ledger and backfill from 'Service record #<id>...' notes
    if (hasTable(db, 'stock_ledger')) {
      const slCols = getCols(db, 'stock_ledger');
      if (!slCols.has('service_id')) {
        db.exec('ALTER TABLE stock_ledger ADD COLUMN service_id INTEGER');
        result.addedStockLedgerServiceId = true;
      }
      const slRows = db.prepare(`
        SELECT id, note FROM stock_ledger
         WHERE service_id IS NULL
           AND note LIKE 'Service record #%'
      `).all();
      const updSl = db.prepare('UPDATE stock_ledger SET service_id = ? WHERE id = ?');
      for (const r of slRows) {
        const m = /^Service record #(\d+)/.exec(String(r.note || ''));
        if (m) {
          updSl.run(Number(m[1]), r.id);
          result.backfilledStockLedgerServiceIds++;
        }
      }
    }

    // Create targeted performance & dedup indexes
    const indexDefs = [
      'CREATE INDEX IF NOT EXISTS idx_service_jobs_date_status ON service_jobs(service_date, status)',
      'CREATE INDEX IF NOT EXISTS idx_service_jobs_asset_date ON service_jobs(asset_id, service_date)',
      'CREATE INDEX IF NOT EXISTS idx_service_jobs_job_card_id ON service_jobs(job_card_id)',
      'CREATE INDEX IF NOT EXISTS idx_service_jobs_performed_by ON service_jobs(performed_by_type, service_date)',
      hasTable(db, 'stock_ledger')
        ? 'CREATE INDEX IF NOT EXISTS idx_stock_ledger_service_id ON stock_ledger(service_id)'
        : null,
    ].filter(Boolean);

    for (const sql of indexDefs) {
      db.exec(sql);
      result.indexesCreated++;
    }
  });

  execTx();
  return result;
}

module.exports = { runMigration };
