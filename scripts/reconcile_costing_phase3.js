#!/usr/bin/env node
'use strict';

/**
 * Phase 3A Canonical Costing Reconciliation Tool (PostgreSQL 16+ Multi-Workshop).
 *
 * Default mode is STRICT READ-ONLY (`--dry-run`):
 *   node scripts/reconcile_costing_phase3.js [--dry-run] [--schemas cw,mtr] [--out ./reconcile-out] [--include-fuzzy-grn-prices]
 *
 * Executes every dry-run query strictly inside `BEGIN TRANSACTION READ ONLY; ... ROLLBACK;`,
 * produces a deterministic plan + `plan_sha256`, writes optional CSV/JSON review packs, and
 * NEVER modifies any database row.
 *
 * Gated write mode requires BOTH a matching SHA-256 from an audited dry-run AND explicit
 * confirmation that a fresh verified backup was taken:
 *   node scripts/reconcile_costing_phase3.js --apply --confirm-plan <64-hex-sha256> --backup-verified [--schemas cw,mtr] [--include-fuzzy-grn-prices]
 *
 * Guarantees:
 *   - Lossless deduplication: every superseded duplicate or stale non-closed `job_costs` row is
 *     archived into `core.job_costs_dedupe_archive` before removal and `UNIQUE (job_id)` enforcement.
 *   - Deterministic-only price backfill by default (`direct_mrn_line_grn` & `canonical_wac`),
 *     strictly excluding voided `issues`; fuzzy description-only GRN matches are exported to CSV
 *     for accountant review and NEVER applied unless `--include-fuzzy-grn-prices` is explicitly set.
 *   - Historical preservation: `recorded_cost > 0` is preserved verbatim; when `recorded_cost = 0`,
 *     live itemized totals are refreshed and all `CLOSED` jobs receive a canonical `job_costs` snapshot.
 *   - Corrupted dates (`year < 2000 || year > 2100`) are quarantined & reported — never creating
 *     phantom `vehicle_monthly_costs` rows.
 *   - Recomputes `plan_sha256` inside a SERIALIZABLE transaction and aborts with zero writes on drift.
 *   - Runs in-transaction post-apply parity assertions before COMMIT.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const money = require('../src/lib/money');
const CanonicalCostingService = require('../src/services/costing/CanonicalCostingService');

const OPS_TIMEZONE = 'Asia/Colombo';
const VALID_YEAR_MIN = CanonicalCostingService.VALID_YEAR_MIN;
const VALID_YEAR_MAX = CanonicalCostingService.VALID_YEAR_MAX;

const r2 = (v) => money.round(v);
const q = (schema) => `"${CanonicalCostingService.assertWorkshopSchema(schema)}"`;

function csvEscape(value) {
  if (value == null) return '';
  const s = String(value);
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

function toCsv(headers, rows) {
  return [
    headers.join(','),
    ...rows.map((row) => headers.map((h) => csvEscape(row[h])).join(',')),
  ].join('\n') + '\n';
}

/**
 * Deterministic SHA-256 over the full multi-workshop plan actions (excludes volatile timestamps).
 */
function computePlanSha256(plan) {
  const canonicalPayload = {
    schema_version: plan.schema_version,
    include_fuzzy_grn_prices: Boolean(plan.include_fuzzy_grn_prices),
    schemas: plan.schemas,
    by_schema: Object.fromEntries(
      plan.schemas.map((schema) => {
        const b = plan.by_schema[schema];
        return [schema, {
          missing_unique_constraint: b.missing_unique_constraint,
          duplicate_job_costs: b.duplicate_job_costs,
          stale_non_closed_snapshots: b.stale_non_closed_snapshots,
          missing_job_parts: b.missing_job_parts,
          deterministic_price_backfills: b.deterministic_price_backfills,
          fuzzy_grn_price_review: b.fuzzy_grn_price_review,
          job_sync_targets: b.job_sync_targets,
          vmc_updates: b.vmc_updates,
          quarantined_dates: b.quarantined_dates,
        }];
      })
    ),
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonicalPayload)).digest('hex');
}

async function hasJobCostsUniqueConstraint(tx, schema) {
  const valid = CanonicalCostingService.assertWorkshopSchema(schema);
  const row = await tx.get(
    `SELECT 1 AS ok
       FROM pg_constraint c
       JOIN pg_class cl ON cl.oid = c.conrelid
       JOIN pg_namespace n ON n.oid = cl.relnamespace
      WHERE n.nspname = ?
        AND cl.relname = 'job_costs'
        AND c.contype = 'u'
        AND (
          SELECT array_agg(a.attname::text ORDER BY k.ord)
            FROM unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
            JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
        ) = ARRAY['job_id']::text[]
      LIMIT 1`,
    [valid]
  );
  return Boolean(row && row.ok);
}

async function collectSchemaPlan(tx, schema, { includeFuzzyGrnPrices = false } = {}) {
  const validSchema = CanonicalCostingService.assertWorkshopSchema(schema);
  const s = q(validSchema);

  // -------------------------------------------------------------------------
  // 1. Duplicate job_costs, stale non-closed snapshots, and UNIQUE constraint status
  // -------------------------------------------------------------------------
  const hasUnique = await hasJobCostsUniqueConstraint(tx, validSchema);

  const dupRows = await tx.all(
    `SELECT job_id::bigint AS job_id,
            COUNT(*)::int AS row_count,
            MAX(id)::bigint AS keep_id,
            ARRAY_AGG(id::bigint ORDER BY id ASC) AS all_ids,
            MIN(COALESCE(total_cost, 0))::double precision AS min_total,
            MAX(COALESCE(total_cost, 0))::double precision AS max_total
       FROM ${s}.job_costs
      GROUP BY job_id
     HAVING COUNT(*) > 1
      ORDER BY job_id ASC`
  );
  const duplicateJobCosts = dupRows.map((r) => {
    const keepId = Number(r.keep_id);
    const allIds = (r.all_ids || []).map(Number);
    const archiveIds = allIds.filter((id) => id !== keepId);
    const minTotal = r2(r.min_total);
    const maxTotal = r2(r.max_total);
    return {
      job_id: Number(r.job_id),
      row_count: Number(r.row_count),
      keep_id: keepId,
      archive_ids: archiveIds,
      min_total: minTotal,
      max_total: maxTotal,
      spread_lkr: r2(maxTotal - minTotal),
    };
  });

  const staleRows = await tx.all(
    `SELECT jc.id::bigint AS snapshot_id,
            jc.job_id::bigint AS job_id,
            j.job_no,
            j.status,
            COALESCE(jc.total_cost, 0)::double precision AS total_cost
       FROM ${s}.job_costs jc
       JOIN ${s}.job_cards j ON j.id = jc.job_id
      WHERE j.status <> 'CLOSED'
      ORDER BY jc.job_id ASC, jc.id ASC`
  );
  const staleNonClosedSnapshots = staleRows.map((r) => ({
    snapshot_id: Number(r.snapshot_id),
    job_id: Number(r.job_id),
    job_no: r.job_no || null,
    status: r.status,
    total_cost: r2(r.total_cost),
  }));

  // -------------------------------------------------------------------------
  // 2. Active job-linked issues missing corresponding job_parts rows
  // -------------------------------------------------------------------------
  const missingPartRows = await tx.all(
    `SELECT i.id::bigint AS issue_id,
            i.job_id::bigint AS job_id,
            j.job_no,
            j.status AS job_status,
            i.mrn_line_id::bigint AS mrn_line_id,
            i.grn_id::bigint AS grn_id,
            i.stock_item_id::bigint AS stock_item_id,
            i.description,
            COALESCE(i.qty, 0)::double precision AS qty,
            i.unit_price::double precision AS unit_price,
            i.issue_date::text AS issue_date
       FROM ${s}.issues i
       JOIN ${s}.job_cards j ON j.id = i.job_id
      WHERE i.job_id IS NOT NULL
        AND COALESCE(i.voided, FALSE) = FALSE
        AND NOT EXISTS (
          SELECT 1 FROM ${s}.job_parts jp
           WHERE jp.job_id = i.job_id AND jp.source_type = 'issue' AND jp.source_id = i.id
        )
        AND NOT (
          i.mrn_line_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM ${s}.job_parts jp
             WHERE jp.job_id = i.job_id AND jp.mrn_line_id = i.mrn_line_id
          )
        )
        AND NOT (
          i.grn_id IS NOT NULL AND EXISTS (
            SELECT 1 FROM ${s}.job_parts jp
             WHERE jp.job_id = i.job_id AND jp.source_type = 'grn' AND jp.source_id = i.grn_id
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM ${s}.general_item_txns g WHERE g.source_issue_id = i.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM ${s}.stock_ledger sl WHERE sl.source_issue_id = i.id
        )
      ORDER BY i.id ASC`
  );
  const missingJobParts = missingPartRows.map((r) => {
    const qty = Number(r.qty) || 0;
    const up = r.unit_price != null ? r2(r.unit_price) : null;
    return {
      issue_id: Number(r.issue_id),
      job_id: Number(r.job_id),
      job_no: r.job_no || null,
      job_status: r.job_status,
      mrn_line_id: r.mrn_line_id != null ? Number(r.mrn_line_id) : null,
      grn_id: r.grn_id != null ? Number(r.grn_id) : null,
      stock_item_id: r.stock_item_id != null ? Number(r.stock_item_id) : null,
      description: r.description || null,
      qty,
      unit_price: up,
      direct_lkr: up != null ? money.multiply(qty, up) : 0,
      issue_date: r.issue_date || null,
    };
  });

  // Track voided issues that still have job_parts (for audit visibility — strictly excluded from backfill)
  const voidedJpRow = await tx.get(
    `SELECT COUNT(*)::int AS cnt
       FROM ${s}.job_parts jp
       JOIN ${s}.issues i ON jp.source_type = 'issue' AND jp.source_id = i.id
      WHERE COALESCE(i.voided, FALSE) = TRUE`
  );
  const voidedIssueJobPartsExcluded = Number(voidedJpRow ? voidedJpRow.cnt : 0);

  // -------------------------------------------------------------------------
  // 3. Zero-cost job_parts & active job-linked issues price backfill
  //    Deterministic: (a) direct GRN via grn_id or mrn_line_id, (b) canonical WAC
  //    Fuzzy: description-only latest non-rejected GRN (review CSV only by default)
  // -------------------------------------------------------------------------
  const zeroCostRows = await tx.all(
    `WITH canonical_wac AS (
       SELECT st.id AS stock_item_id,
              COALESCE(
                NULLIF((SELECT MAX(sb.wac_unit_cost) FROM core.stock_item_balances sb WHERE sb.stock_item_id = st.id AND sb.wac_unit_cost > 0), 0),
                NULLIF(st.default_wac_unit_cost, 0),
                0
              )::double precision AS wac_price
         FROM core.stock_items st
     ),
     jp_candidates AS (
       SELECT 'job_parts'::text AS target_table,
              jp.id::bigint AS row_id,
              jp.job_id::bigint AS job_id,
              j.job_no,
              j.status AS job_status,
              CASE WHEN jp.source_type = 'issue' THEN jp.source_id::bigint ELSE NULL END AS linked_issue_id,
              jp.description,
              COALESCE(jp.qty, 0)::double precision AS qty,
              COALESCE(jp.unit_price, 0)::double precision AS current_unit_price,
              COALESCE(
                (SELECT g.unit_price::double precision FROM ${s}.grn g
                  WHERE i.grn_id IS NOT NULL AND g.id = i.grn_id
                    AND g.unit_price IS NOT NULL AND g.unit_price > 0
                    AND LOWER(COALESCE(g.status, '')) <> 'rejected'
                  LIMIT 1),
                (SELECT g.unit_price::double precision FROM ${s}.grn g
                  WHERE COALESCE(jp.mrn_line_id, i.mrn_line_id) IS NOT NULL
                    AND g.mrn_line_id = COALESCE(jp.mrn_line_id, i.mrn_line_id)
                    AND g.unit_price IS NOT NULL AND g.unit_price > 0
                    AND LOWER(COALESCE(g.status, '')) <> 'rejected'
                  ORDER BY g.id DESC LIMIT 1)
              ) AS direct_grn_price,
              COALESCE(
                NULLIF(cw_direct.wac_price, 0),
                NULLIF(cw_si.wac_price, 0)
              ) AS canonical_wac_price,
              (SELECT g.unit_price::double precision FROM ${s}.grn g
                WHERE NULLIF(TRIM(jp.description), '') IS NOT NULL
                  AND LOWER(TRIM(g.description)) = LOWER(TRIM(jp.description))
                  AND g.unit_price IS NOT NULL AND g.unit_price > 0
                  AND LOWER(COALESCE(g.status, '')) <> 'rejected'
                ORDER BY g.id DESC LIMIT 1) AS fuzzy_grn_price
         FROM ${s}.job_parts jp
         JOIN ${s}.job_cards j ON j.id = jp.job_id
         LEFT JOIN ${s}.issues i ON jp.source_type = 'issue' AND jp.source_id = i.id
         LEFT JOIN ${s}.mrn_lines ml ON ml.id = COALESCE(jp.mrn_line_id, i.mrn_line_id)
         LEFT JOIN ${s}.store_items si ON si.id = ml.store_item_id
         LEFT JOIN canonical_wac cw_direct ON cw_direct.stock_item_id = i.stock_item_id
         LEFT JOIN canonical_wac cw_si ON cw_si.stock_item_id = si.stock_item_id
        WHERE COALESCE(jp.unit_price, 0) <= 0
          AND COALESCE(jp.qty, 0) <> 0
          AND jp.source_type <> 'return'
          AND NOT (jp.source_type = 'issue' AND i.id IS NOT NULL AND COALESCE(i.voided, FALSE) = TRUE)
     ),
     issue_only_candidates AS (
       SELECT 'issues'::text AS target_table,
              i.id::bigint AS row_id,
              i.job_id::bigint AS job_id,
              j.job_no,
              j.status AS job_status,
              i.id::bigint AS linked_issue_id,
              i.description,
              COALESCE(i.qty, 0)::double precision AS qty,
              COALESCE(i.unit_price, 0)::double precision AS current_unit_price,
              COALESCE(
                (SELECT g.unit_price::double precision FROM ${s}.grn g
                  WHERE i.grn_id IS NOT NULL AND g.id = i.grn_id
                    AND g.unit_price IS NOT NULL AND g.unit_price > 0
                    AND LOWER(COALESCE(g.status, '')) <> 'rejected'
                  LIMIT 1),
                (SELECT g.unit_price::double precision FROM ${s}.grn g
                  WHERE i.mrn_line_id IS NOT NULL AND g.mrn_line_id = i.mrn_line_id
                    AND g.unit_price IS NOT NULL AND g.unit_price > 0
                    AND LOWER(COALESCE(g.status, '')) <> 'rejected'
                  ORDER BY g.id DESC LIMIT 1)
              ) AS direct_grn_price,
              COALESCE(
                NULLIF(cw_direct.wac_price, 0),
                NULLIF(cw_si.wac_price, 0)
              ) AS canonical_wac_price,
              (SELECT g.unit_price::double precision FROM ${s}.grn g
                WHERE NULLIF(TRIM(i.description), '') IS NOT NULL
                  AND LOWER(TRIM(g.description)) = LOWER(TRIM(i.description))
                  AND g.unit_price IS NOT NULL AND g.unit_price > 0
                  AND LOWER(COALESCE(g.status, '')) <> 'rejected'
                ORDER BY g.id DESC LIMIT 1) AS fuzzy_grn_price
         FROM ${s}.issues i
         JOIN ${s}.job_cards j ON j.id = i.job_id
         LEFT JOIN ${s}.mrn_lines ml ON ml.id = i.mrn_line_id
         LEFT JOIN ${s}.store_items si ON si.id = ml.store_item_id
         LEFT JOIN canonical_wac cw_direct ON cw_direct.stock_item_id = i.stock_item_id
         LEFT JOIN canonical_wac cw_si ON cw_si.stock_item_id = si.stock_item_id
        WHERE i.job_id IS NOT NULL
          AND COALESCE(i.voided, FALSE) = FALSE
          AND COALESCE(i.unit_price, 0) <= 0
          AND COALESCE(i.qty, 0) > 0
          AND NOT EXISTS (
            SELECT 1 FROM ${s}.job_parts jp
             WHERE jp.source_type = 'issue' AND jp.source_id = i.id AND COALESCE(jp.unit_price, 0) <= 0
          )
     )
     SELECT * FROM jp_candidates
     UNION ALL
     SELECT * FROM issue_only_candidates
     ORDER BY target_table ASC, row_id ASC`
  );

  const deterministicPriceBackfills = [];
  const fuzzyGrnPriceReview = [];

  for (const r of zeroCostRows) {
    const qty = Number(r.qty) || 0;
    const directGrn = r.direct_grn_price != null && Number(r.direct_grn_price) > 0 ? r2(r.direct_grn_price) : null;
    const wacPrice = r.canonical_wac_price != null && Number(r.canonical_wac_price) > 0 ? r2(r.canonical_wac_price) : null;
    const fuzzyGrn = r.fuzzy_grn_price != null && Number(r.fuzzy_grn_price) > 0 ? r2(r.fuzzy_grn_price) : null;

    if (directGrn != null || wacPrice != null) {
      const source = directGrn != null ? 'direct_mrn_line_grn' : 'canonical_wac';
      const proposed = directGrn != null ? directGrn : wacPrice;
      deterministicPriceBackfills.push({
        target_table: r.target_table,
        row_id: Number(r.row_id),
        job_id: Number(r.job_id),
        job_no: r.job_no || null,
        job_status: r.job_status,
        linked_issue_id: r.linked_issue_id != null ? Number(r.linked_issue_id) : null,
        description: r.description || null,
        qty,
        current_unit_price: r2(r.current_unit_price),
        proposed_unit_price: proposed,
        price_source: source,
        impact_lkr: money.multiply(qty, proposed),
      });
    } else if (fuzzyGrn != null) {
      fuzzyGrnPriceReview.push({
        target_table: r.target_table,
        row_id: Number(r.row_id),
        job_id: Number(r.job_id),
        job_no: r.job_no || null,
        job_status: r.job_status,
        linked_issue_id: r.linked_issue_id != null ? Number(r.linked_issue_id) : null,
        description: r.description || null,
        qty,
        current_unit_price: r2(r.current_unit_price),
        proposed_unit_price: fuzzyGrn,
        price_source: 'fuzzy_grn_description',
        impact_lkr: money.multiply(qty, fuzzyGrn),
        will_apply: Boolean(includeFuzzyGrnPrices),
      });
    }
  }

  // -------------------------------------------------------------------------
  // 4. Job card & CLOSED snapshot drift detection (Decision #4 strictly honored)
  // -------------------------------------------------------------------------
  const touchedJobIds = new Set();
  for (const d of duplicateJobCosts) touchedJobIds.add(d.job_id);
  for (const m of missingJobParts) touchedJobIds.add(m.job_id);
  for (const b of deterministicPriceBackfills) touchedJobIds.add(b.job_id);
  if (includeFuzzyGrnPrices) {
    for (const f of fuzzyGrnPriceReview) touchedJobIds.add(f.job_id);
  }

  const allJobs = await tx.all(
    `SELECT j.id::bigint AS id,
            j.job_no,
            j.status,
            COALESCE(j.is_historical, FALSE) AS is_historical,
            j.recorded_cost::double precision AS recorded_cost,
            COALESCE(j.labour_cost, 0)::double precision AS jc_labour,
            COALESCE(j.material_cost, 0)::double precision AS jc_material,
            COALESCE(j.oil_cost, 0)::double precision AS jc_oil,
            COALESCE(j.general_cost, 0)::double precision AS jc_general,
            COALESCE(j.external_cost, 0)::double precision AS jc_external,
            COALESCE(j.other_cost, 0)::double precision AS jc_other,
            COALESCE(j.total_cost, 0)::double precision AS jc_total,
            snap.id::bigint AS snap_id,
            snap.labour_cost::double precision AS snap_labour,
            snap.material_cost::double precision AS snap_material,
            snap.oil_cost::double precision AS snap_oil,
            snap.general_cost::double precision AS snap_general,
            snap.external_cost::double precision AS snap_external,
            snap.other_cost::double precision AS snap_other,
            snap.total_cost::double precision AS snap_total,
            snap.formula_version AS snap_formula_version
       FROM ${s}.job_cards j
       LEFT JOIN LATERAL (
         SELECT id, labour_cost, material_cost, oil_cost, general_cost, external_cost, other_cost, total_cost, formula_version
           FROM ${s}.job_costs
          WHERE job_id = j.id
          ORDER BY id DESC LIMIT 1
       ) snap ON TRUE
      ORDER BY j.id ASC`
  );

  // Set-based quick pre-filter of candidate jobs with live delta OR missing closed snapshot OR touched
  const liveSumRows = await tx.all(
    `SELECT j.id::bigint AS id,
            CASE WHEN j.type = 'service' THEN COALESCE(j.flat_labour, 0)
                 ELSE COALESCE((SELECT SUM(l.amount) FROM ${s}.job_labour l WHERE l.job_id = j.id), 0)
            END::double precision AS sum_jl,
            COALESCE((SELECT COUNT(*) FROM ${s}.job_daily_work w WHERE w.job_id = j.id AND COALESCE(w.is_external, FALSE) = FALSE), 0)::int AS dw_cnt,
            COALESCE((SELECT COUNT(*) FROM ${s}.job_labour l WHERE l.job_id = j.id), 0)::int AS jl_cnt,
            COALESCE((SELECT SUM(p.qty * COALESCE(p.unit_price, 0))
                        FROM ${s}.job_parts p
                       WHERE p.job_id = j.id
                         AND NOT (p.source_type = 'issue' AND p.source_id IS NOT NULL AND EXISTS (
                           SELECT 1 FROM ${s}.issues i WHERE i.id = p.source_id AND COALESCE(i.voided, FALSE) = TRUE
                         ))), 0)::double precision AS sum_jp,
            COALESCE((SELECT SUM(ABS(sl.qty) * COALESCE(sl.unit_price, pr.unit_price, 0))
                        FROM ${s}.stock_ledger sl
                        LEFT JOIN core.products pr ON pr.id = sl.product_id
                       WHERE sl.job_id = j.id AND sl.kind = 'issue' AND COALESCE(sl.voided, FALSE) = FALSE), 0)::double precision AS sum_sl,
            COALESCE((SELECT SUM(ABS(g.qty) * CASE WHEN COALESCE(g.unit_price,0) > 0 THEN g.unit_price ELSE COALESCE(si.unit_cost,0) END)
                        FROM ${s}.general_item_txns g
                        LEFT JOIN ${s}.store_items si ON si.id = g.store_item_id
                       WHERE g.job_id = j.id AND g.txn_type = 'issue'
                         AND (g.source_issue_id IS NULL OR NOT EXISTS (
                           SELECT 1 FROM ${s}.job_parts jp WHERE jp.source_type = 'issue' AND jp.source_id = g.source_issue_id
                         ))), 0)::double precision AS sum_gen,
            CASE WHEN COALESCE(j.field, FALSE) THEN COALESCE(j.field_km, 0) * COALESCE(j.field_km_rate, 0) ELSE 0 END::double precision AS field_amt,
            EXISTS (SELECT 1 FROM ${s}.fabrication_costing_sheets f WHERE f.job_id = j.id AND f.status = 'approved') AS has_fab,
            EXISTS (SELECT 1 FROM core.outsourcing_cost_links ocl JOIN core.outsourcing_requests orq ON orq.id = ocl.request_id WHERE orq.repair_job_id = j.id AND ocl.posted_to_parent = TRUE) AS has_ccom
       FROM ${s}.job_cards j`
  );
  const liveMap = new Map(liveSumRows.map((r) => [Number(r.id), r]));

  const jobSyncTargets = [];
  for (const j of allJobs) {
    const id = Number(j.id);
    const lv = liveMap.get(id);
    const isClosed = j.status === 'CLOSED';
    const missingClosedSnap = isClosed && j.snap_id == null;
    const snapStaleFormula = isClosed && j.snap_id != null && j.snap_formula_version !== CanonicalCostingService.FORMULA_VERSION;
    const quickSum = lv ? money.add(lv.sum_jl, lv.sum_jp, lv.sum_sl, lv.sum_gen, lv.field_amt) : 0;
    const quickExpected = CanonicalCostingService.historicalTotal(
      { is_historical: j.is_historical, recorded_cost: j.recorded_cost, total_cost: j.jc_total },
      quickSum
    );
    const needsFullCheck = touchedJobIds.has(id)
      || missingClosedSnap
      || snapStaleFormula
      || (lv && (lv.has_fab || lv.has_ccom || (lv.dw_cnt > 0 && lv.jl_cnt === 0)))
      || Math.abs(r2(j.jc_total) - quickExpected) > 0.005
      || (isClosed && j.snap_id != null && Math.abs(r2(j.snap_total) - r2(j.jc_total)) > 0.005)
      || Math.abs(r2(j.jc_total) - money.add(j.jc_labour, j.jc_material, j.jc_oil, j.jc_general, j.jc_external, j.jc_other)) > 0.005;

    if (!needsFullCheck) continue;

    const live = await CanonicalCostingService.computeJobCost(tx, validSchema, id);
    const jobCardDrifts = Math.abs(r2(j.jc_labour) - live.labour_cost) > 0.005
      || Math.abs(r2(j.jc_material) - live.material_cost) > 0.005
      || Math.abs(r2(j.jc_oil) - live.oil_cost) > 0.005
      || Math.abs(r2(j.jc_general) - live.general_cost) > 0.005
      || Math.abs(r2(j.jc_external) - live.external_cost) > 0.005
      || Math.abs(r2(j.jc_other) - live.other_cost) > 0.005
      || Math.abs(r2(j.jc_total) - live.total_cost) > 0.005;

    const snapDrifts = isClosed && (
      j.snap_id == null
      || j.snap_formula_version !== CanonicalCostingService.FORMULA_VERSION
      || Math.abs(r2(j.snap_labour) - live.labour_cost) > 0.005
      || Math.abs(r2(j.snap_material) - live.material_cost) > 0.005
      || Math.abs(r2(j.snap_oil) - live.oil_cost) > 0.005
      || Math.abs(r2(j.snap_general) - live.general_cost) > 0.005
      || Math.abs(r2(j.snap_external) - live.external_cost) > 0.005
      || Math.abs(r2(j.snap_other) - live.other_cost) > 0.005
      || Math.abs(r2(j.snap_total) - live.total_cost) > 0.005
    );

    if (jobCardDrifts || snapDrifts || touchedJobIds.has(id)) {
      jobSyncTargets.push({
        job_id: id,
        job_no: j.job_no || null,
        status: j.status,
        is_historical: Boolean(j.is_historical),
        recorded_cost: j.recorded_cost != null ? r2(j.recorded_cost) : null,
        stored_job_total: r2(j.jc_total),
        stored_snapshot_total: j.snap_id != null ? r2(j.snap_total) : null,
        live_total_before_backfill: live.total_cost,
        job_card_drifts: jobCardDrifts,
        snapshot_drifts: snapDrifts,
        missing_closed_snapshot: missingClosedSnap,
        touched_by_backfill: touchedJobIds.has(id),
        delta_vs_job_card_lkr: r2(live.total_cost - r2(j.jc_total)),
        delta_vs_snapshot_lkr: j.snap_id != null ? r2(live.total_cost - r2(j.snap_total)) : null,
      });
    }
  }

  // -------------------------------------------------------------------------
  // 5. Quarantined corrupted dates (year < 2000 || year > 2100)
  // -------------------------------------------------------------------------
  const includeFuel = CanonicalCostingService.defaultIncludeFuelForSchema(validSchema);
  const fuelQuarantineUnion = includeFuel
    ? `UNION ALL
         SELECT 'core.fuel_issues', id::text, asset_id, issue_date, EXTRACT(YEAR FROM issue_date)::int
           FROM core.fuel_issues WHERE issue_date IS NOT NULL AND COALESCE(is_voided, voided, FALSE) = FALSE`
    : '';
  const quarantinedRows = await tx.all(
    `SELECT src, row_id::text AS row_id, asset_id::bigint AS asset_id, raw_date::text AS raw_date, yr::int AS yr
       FROM (
         SELECT 'issues' AS src, id::text AS row_id, asset_id, issue_date AS raw_date, EXTRACT(YEAR FROM issue_date)::int AS yr
           FROM ${s}.issues WHERE issue_date IS NOT NULL AND COALESCE(voided, FALSE) = FALSE
         UNION ALL
         SELECT 'stock_ledger', id::text, asset_id, txn_date, EXTRACT(YEAR FROM txn_date)::int
           FROM ${s}.stock_ledger WHERE txn_date IS NOT NULL AND kind = 'issue' AND COALESCE(voided, FALSE) = FALSE
         UNION ALL
         SELECT 'job_labour', l.id::text, j.asset_id, l.work_date, EXTRACT(YEAR FROM l.work_date)::int
           FROM ${s}.job_labour l JOIN ${s}.job_cards j ON j.id = l.job_id WHERE l.work_date IS NOT NULL
         UNION ALL
         SELECT 'service_jobs', id::text, asset_id, service_date, EXTRACT(YEAR FROM service_date)::int
           FROM ${s}.service_jobs WHERE service_date IS NOT NULL AND COALESCE(status, 'ACTIVE') <> 'VOIDED' AND voided_at IS NULL
         UNION ALL
         SELECT 'tyre_battery_issues', id::text, asset_id, issue_date, EXTRACT(YEAR FROM issue_date)::int
           FROM ${s}.tyre_battery_issues WHERE issue_date IS NOT NULL
         UNION ALL
         SELECT 'general_item_txns', id::text, asset_id, txn_date, EXTRACT(YEAR FROM txn_date)::int
           FROM ${s}.general_item_txns WHERE txn_date IS NOT NULL AND txn_type = 'issue'
         UNION ALL
         SELECT 'filter_stock_ledger', id::text, asset_id, txn_date, EXTRACT(YEAR FROM txn_date)::int
           FROM ${s}.filter_stock_ledger WHERE txn_date IS NOT NULL AND kind = 'issue'
         ${fuelQuarantineUnion}
       ) q
      WHERE yr < ? OR yr > ?
      ORDER BY src ASC, row_id ASC`,
    [VALID_YEAR_MIN, VALID_YEAR_MAX]
  );
  const quarantinedDates = quarantinedRows.map((r) => ({
    source: r.src,
    row_id: r.row_id,
    asset_id: r.asset_id != null ? Number(r.asset_id) : null,
    raw_date: r.raw_date,
    year: Number(r.yr),
  }));

  // -------------------------------------------------------------------------
  // 6. Full 11-bucket VMC drift audit (valid years 2000..2100 only)
  // -------------------------------------------------------------------------
  const ccomScopeRow = await tx.get(
    `SELECT id::bigint AS id FROM core.workshops WHERE LOWER(code) = LOWER(?) LIMIT 1`,
    [validSchema]
  );
  const wsId = ccomScopeRow && ccomScopeRow.id != null ? Number(ccomScopeRow.id) : null;
  const isCw = validSchema === 'cw';
  const ccomClause = wsId
    ? (isCw ? '(orq.workshop_id = ? OR orq.workshop_id IS NULL)' : 'orq.workshop_id = ?')
    : (isCw ? 'orq.workshop_id IS NULL' : 'FALSE');
  const ccomParams = wsId ? [wsId] : [];

  const vmcDiffRows = await tx.all(
    `WITH
       lab AS (
         SELECT j.asset_id, EXTRACT(YEAR FROM l.work_date)::int AS yr, EXTRACT(MONTH FROM l.work_date)::int AS mo,
                ROUND(COALESCE(SUM(l.amount), 0)::numeric, 2) AS amt
           FROM ${s}.job_labour l JOIN ${s}.job_cards j ON j.id = l.job_id
          WHERE j.asset_id IS NOT NULL AND l.work_date IS NOT NULL
            AND EXTRACT(YEAR FROM l.work_date) BETWEEN ? AND ?
          GROUP BY 1,2,3
       ),
       iss_parts AS (
         SELECT i.asset_id, EXTRACT(YEAR FROM i.issue_date)::int AS yr, EXTRACT(MONTH FROM i.issue_date)::int AS mo,
                ROUND(COALESCE(SUM(i.qty * COALESCE(i.unit_price, 0)), 0)::numeric, 2) AS amt
           FROM ${s}.issues i
          WHERE i.asset_id IS NOT NULL AND i.issue_date IS NOT NULL
            AND COALESCE(i.voided, FALSE) = FALSE AND i.service_id IS NULL
            AND LOWER(COALESCE(i.category, '')) NOT LIKE '%lubric%'
            AND LOWER(COALESCE(i.category, '')) NOT LIKE '%oil%'
            AND EXTRACT(YEAR FROM i.issue_date) BETWEEN ? AND ?
          GROUP BY 1,2,3
       ),
       ret_parts AS (
         SELECT ir.asset_id, EXTRACT(YEAR FROM ir.issue_date)::int AS yr, EXTRACT(MONTH FROM ir.issue_date)::int AS mo,
                ROUND(COALESCE(SUM(r.qty * COALESCE(ir.unit_price, 0)), 0)::numeric, 2) AS amt
           FROM ${s}.issue_returns r JOIN ${s}.issues ir ON ir.id = r.issue_id
          WHERE ir.asset_id IS NOT NULL AND ir.issue_date IS NOT NULL
            AND COALESCE(ir.voided, FALSE) = FALSE AND ir.service_id IS NULL
            AND LOWER(COALESCE(ir.category, '')) NOT LIKE '%lubric%'
            AND LOWER(COALESCE(ir.category, '')) NOT LIKE '%oil%'
            AND EXTRACT(YEAR FROM ir.issue_date) BETWEEN ? AND ?
          GROUP BY 1,2,3
       ),
       oil AS (
         SELECT asset_id, yr, mo, ROUND(COALESCE(SUM(amt), 0)::numeric, 2) AS amt FROM (
           SELECT sl.asset_id, EXTRACT(YEAR FROM sl.txn_date)::int AS yr, EXTRACT(MONTH FROM sl.txn_date)::int AS mo,
                  ABS(sl.qty) * COALESCE(sl.unit_price, pr.unit_price, 0) AS amt
             FROM ${s}.stock_ledger sl LEFT JOIN core.products pr ON pr.id = sl.product_id
            WHERE sl.asset_id IS NOT NULL AND sl.txn_date IS NOT NULL AND sl.kind = 'issue'
              AND COALESCE(sl.voided, FALSE) = FALSE AND COALESCE(sl.consumer_type, '') <> 'service'
              AND sl.service_id IS NULL
              AND EXTRACT(YEAR FROM sl.txn_date) BETWEEN ? AND ?
           UNION ALL
           SELECT i.asset_id, EXTRACT(YEAR FROM i.issue_date)::int AS yr, EXTRACT(MONTH FROM i.issue_date)::int AS mo,
                  i.qty * COALESCE(i.unit_price, 0) AS amt
             FROM ${s}.issues i
            WHERE i.asset_id IS NOT NULL AND i.issue_date IS NOT NULL
              AND COALESCE(i.voided, FALSE) = FALSE AND i.service_id IS NULL
              AND (LOWER(COALESCE(i.category, '')) LIKE '%lubric%' OR LOWER(COALESCE(i.category, '')) LIKE '%oil%')
              AND NOT EXISTS (SELECT 1 FROM ${s}.stock_ledger sl WHERE sl.source_issue_id = i.id)
              AND EXTRACT(YEAR FROM i.issue_date) BETWEEN ? AND ?
         ) x GROUP BY 1,2,3
       ),
       fuel AS (
         SELECT asset_id, EXTRACT(YEAR FROM issue_date)::int AS yr, EXTRACT(MONTH FROM issue_date)::int AS mo,
                ROUND(COALESCE(SUM(
                  CASE
                    WHEN COALESCE(total_cost_cents, 0) <> 0 THEN total_cost_cents / 100.0
                    WHEN COALESCE(cost_cents, 0) <> 0 THEN cost_cents / 100.0
                    WHEN COALESCE(total_price, 0) <> 0 THEN total_price
                    WHEN COALESCE(fuel_price_cents, price_per_litre_cents, 0) <> 0
                      THEN (COALESCE(litres, 0) * COALESCE(fuel_price_cents, price_per_litre_cents)) / 100.0
                    ELSE COALESCE(litres, 0) * COALESCE(unit_price, 0)
                  END
                ), 0)::numeric, 2) AS amt
           FROM core.fuel_issues
          WHERE ${includeFuel ? 'TRUE' : 'FALSE'}
            AND asset_id IS NOT NULL AND issue_date IS NOT NULL
            AND COALESCE(is_voided, voided, FALSE) = FALSE
            AND EXTRACT(YEAR FROM issue_date) BETWEEN ? AND ?
          GROUP BY 1,2,3
       ),
       svc AS (
         SELECT asset_id, EXTRACT(YEAR FROM service_date)::int AS yr, EXTRACT(MONTH FROM service_date)::int AS mo,
                ROUND(COALESCE(SUM(grand_total), 0)::numeric, 2) AS amt
           FROM ${s}.service_jobs
          WHERE asset_id IS NOT NULL AND service_date IS NOT NULL
            AND COALESCE(status, 'ACTIVE') <> 'VOIDED' AND voided_at IS NULL
            AND EXTRACT(YEAR FROM service_date) BETWEEN ? AND ?
          GROUP BY 1,2,3
       ),
       filt AS (
         SELECT fsl.asset_id, EXTRACT(YEAR FROM fsl.txn_date)::int AS yr, EXTRACT(MONTH FROM fsl.txn_date)::int AS mo,
                ROUND(COALESCE(SUM(ABS(fsl.qty) * COALESCE(fsl.unit_price, fs.unit_cost, 0)), 0)::numeric, 2) AS amt
           FROM ${s}.filter_stock_ledger fsl LEFT JOIN ${s}.filter_stock fs ON fs.id = fsl.filter_id
          WHERE fsl.asset_id IS NOT NULL AND fsl.txn_date IS NOT NULL AND fsl.kind = 'issue'
            AND COALESCE(fsl.note, '') NOT LIKE '[SVC#%'
            AND COALESCE(fsl.note, '') NOT LIKE '%[REVERSED]%'
            AND (fsl.source_issue_id IS NULL OR NOT EXISTS (
              SELECT 1 FROM ${s}.issues i WHERE i.id = fsl.source_issue_id AND COALESCE(i.voided, FALSE) = FALSE
            ))
            AND EXTRACT(YEAR FROM fsl.txn_date) BETWEEN ? AND ?
          GROUP BY 1,2,3
       ),
       tb AS (
         SELECT asset_id, EXTRACT(YEAR FROM issue_date)::int AS yr, EXTRACT(MONTH FROM issue_date)::int AS mo,
                ROUND(COALESCE(SUM(qty * COALESCE(unit_price, 0)) FILTER (WHERE LOWER(kind) = 'battery'), 0)::numeric, 2) AS bat_amt,
                ROUND(COALESCE(SUM(qty * COALESCE(unit_price, 0)) FILTER (WHERE LOWER(kind) = 'tyre'), 0)::numeric, 2) AS tyre_amt
           FROM ${s}.tyre_battery_issues
          WHERE asset_id IS NOT NULL AND issue_date IS NOT NULL
            AND EXTRACT(YEAR FROM issue_date) BETWEEN ? AND ?
          GROUP BY 1,2,3
       ),
       gen AS (
         SELECT g.asset_id, EXTRACT(YEAR FROM g.txn_date)::int AS yr, EXTRACT(MONTH FROM g.txn_date)::int AS mo,
                ROUND(COALESCE(SUM(ABS(g.qty) * CASE WHEN COALESCE(g.unit_price, 0) > 0 THEN g.unit_price ELSE COALESCE(si.unit_cost, 0) END), 0)::numeric, 2) AS amt
           FROM ${s}.general_item_txns g LEFT JOIN ${s}.store_items si ON si.id = g.store_item_id
          WHERE g.asset_id IS NOT NULL AND g.txn_date IS NOT NULL AND g.txn_type = 'issue'
            AND (g.source_issue_id IS NULL OR NOT EXISTS (
              SELECT 1 FROM ${s}.issues i WHERE i.id = g.source_issue_id AND COALESCE(i.voided, FALSE) = FALSE
            ))
            AND EXTRACT(YEAR FROM g.txn_date) BETWEEN ? AND ?
          GROUP BY 1,2,3
       ),
       ext AS (
         SELECT asset_id, yr, mo, ROUND(COALESCE(SUM(amt), 0)::numeric, 2) AS amt FROM (
           SELECT COALESCE(orq.asset_id, j.asset_id) AS asset_id,
                  EXTRACT(YEAR FROM COALESCE(ocl.invoice_date, (ocl.created_at AT TIME ZONE '${OPS_TIMEZONE}')::date))::int AS yr,
                  EXTRACT(MONTH FROM COALESCE(ocl.invoice_date, (ocl.created_at AT TIME ZONE '${OPS_TIMEZONE}')::date))::int AS mo,
                  ocl.amount AS amt
             FROM core.outsourcing_cost_links ocl
             JOIN core.outsourcing_requests orq ON orq.id = ocl.request_id
             LEFT JOIN ${s}.job_cards j ON j.id = orq.repair_job_id
            WHERE ocl.posted_to_parent = TRUE AND orq.service_record_id IS NULL
              AND ${ccomClause}
              AND COALESCE(orq.asset_id, j.asset_id) IS NOT NULL
              AND EXTRACT(YEAR FROM COALESCE(ocl.invoice_date, (ocl.created_at AT TIME ZONE '${OPS_TIMEZONE}')::date)) BETWEEN ? AND ?
           UNION ALL
           SELECT j.asset_id,
                  EXTRACT(YEAR FROM (COALESCE(p.created_at, j.completed_at, j.requested_at) AT TIME ZONE '${OPS_TIMEZONE}')::date)::int AS yr,
                  EXTRACT(MONTH FROM (COALESCE(p.created_at, j.completed_at, j.requested_at) AT TIME ZONE '${OPS_TIMEZONE}')::date)::int AS mo,
                  p.qty * COALESCE(p.unit_price, 0) AS amt
             FROM ${s}.job_parts p JOIN ${s}.job_cards j ON j.id = p.job_id
            WHERE j.asset_id IS NOT NULL AND p.source_type = 'external' AND p.unit_price IS NOT NULL
              AND EXTRACT(YEAR FROM (COALESCE(p.created_at, j.completed_at, j.requested_at) AT TIME ZONE '${OPS_TIMEZONE}')::date) BETWEEN ? AND ?
         ) x GROUP BY 1,2,3
       ),
       oth AS (
         SELECT j.asset_id,
                EXTRACT(YEAR FROM (COALESCE(j.closed_at, j.completed_at, j.requested_at) AT TIME ZONE '${OPS_TIMEZONE}')::date)::int AS yr,
                EXTRACT(MONTH FROM (COALESCE(j.closed_at, j.completed_at, j.requested_at) AT TIME ZONE '${OPS_TIMEZONE}')::date)::int AS mo,
                ROUND(COALESCE(SUM(COALESCE(j.other_cost, 0)), 0)::numeric, 2) AS amt
           FROM ${s}.job_cards j
          WHERE j.asset_id IS NOT NULL AND COALESCE(j.other_cost, 0) <> 0
            AND EXTRACT(YEAR FROM (COALESCE(j.closed_at, j.completed_at, j.requested_at) AT TIME ZONE '${OPS_TIMEZONE}')::date) BETWEEN ? AND ?
          GROUP BY 1,2,3
       ),
       all_keys AS (
         SELECT asset_id, year::int AS yr, month::int AS mo FROM ${s}.vehicle_monthly_costs WHERE year BETWEEN ? AND ?
         UNION SELECT asset_id, yr, mo FROM lab
         UNION SELECT asset_id, yr, mo FROM iss_parts
         UNION SELECT asset_id, yr, mo FROM ret_parts
         UNION SELECT asset_id, yr, mo FROM oil
         UNION SELECT asset_id, yr, mo FROM fuel
         UNION SELECT asset_id, yr, mo FROM svc
         UNION SELECT asset_id, yr, mo FROM filt
         UNION SELECT asset_id, yr, mo FROM tb
         UNION SELECT asset_id, yr, mo FROM gen
         UNION SELECT asset_id, yr, mo FROM ext
         UNION SELECT asset_id, yr, mo FROM oth
       )
     SELECT k.asset_id::bigint AS asset_id, k.yr::int AS year, k.mo::int AS month,
            (v.id IS NOT NULL) AS has_row,
            COALESCE(v.fuel_cost, 0)::double precision AS cur_fuel,
            COALESCE(v.oil_cost, 0)::double precision AS cur_oil,
            COALESCE(v.filter_cost, 0)::double precision AS cur_filter,
            COALESCE(v.battery_cost, 0)::double precision AS cur_battery,
            COALESCE(v.parts_cost, 0)::double precision AS cur_parts,
            COALESCE(v.labour_cost, 0)::double precision AS cur_labour,
            COALESCE(v.service_cost, 0)::double precision AS cur_service,
            COALESCE(v.tyre_cost, 0)::double precision AS cur_tyre,
            COALESCE(v.external_cost, 0)::double precision AS cur_external,
            COALESCE(v.general_cost, 0)::double precision AS cur_general,
            COALESCE(v.other_cost, 0)::double precision AS cur_other,
            COALESCE(v.total_cost, 0)::double precision AS cur_total,
            COALESCE(fuel.amt, 0)::double precision AS prop_fuel,
            COALESCE(oil.amt, 0)::double precision AS prop_oil,
            COALESCE(filt.amt, 0)::double precision AS prop_filter,
            COALESCE(tb.bat_amt, 0)::double precision AS prop_battery,
            ROUND((COALESCE(iss_parts.amt, 0) - COALESCE(ret_parts.amt, 0))::numeric, 2)::double precision AS prop_parts,
            COALESCE(lab.amt, 0)::double precision AS prop_labour,
            COALESCE(svc.amt, 0)::double precision AS prop_service,
            COALESCE(tb.tyre_amt, 0)::double precision AS prop_tyre,
            COALESCE(ext.amt, 0)::double precision AS prop_external,
            COALESCE(gen.amt, 0)::double precision AS prop_general,
            COALESCE(oth.amt, 0)::double precision AS prop_other
       FROM all_keys k
       LEFT JOIN ${s}.vehicle_monthly_costs v ON v.asset_id = k.asset_id AND v.year = k.yr AND v.month = k.mo
       LEFT JOIN lab ON lab.asset_id = k.asset_id AND lab.yr = k.yr AND lab.mo = k.mo
       LEFT JOIN iss_parts ON iss_parts.asset_id = k.asset_id AND iss_parts.yr = k.yr AND iss_parts.mo = k.mo
       LEFT JOIN ret_parts ON ret_parts.asset_id = k.asset_id AND ret_parts.yr = k.yr AND ret_parts.mo = k.mo
       LEFT JOIN oil ON oil.asset_id = k.asset_id AND oil.yr = k.yr AND oil.mo = k.mo
       LEFT JOIN fuel ON fuel.asset_id = k.asset_id AND fuel.yr = k.yr AND fuel.mo = k.mo
       LEFT JOIN svc ON svc.asset_id = k.asset_id AND svc.yr = k.yr AND svc.mo = k.mo
       LEFT JOIN filt ON filt.asset_id = k.asset_id AND filt.yr = k.yr AND filt.mo = k.mo
       LEFT JOIN tb ON tb.asset_id = k.asset_id AND tb.yr = k.yr AND tb.mo = k.mo
       LEFT JOIN gen ON gen.asset_id = k.asset_id AND gen.yr = k.yr AND gen.mo = k.mo
       LEFT JOIN ext ON ext.asset_id = k.asset_id AND ext.yr = k.yr AND ext.mo = k.mo
       LEFT JOIN oth ON oth.asset_id = k.asset_id AND oth.yr = k.yr AND oth.mo = k.mo
      ORDER BY k.yr ASC, k.mo ASC, k.asset_id ASC`,
    [
      VALID_YEAR_MIN, VALID_YEAR_MAX, // lab
      VALID_YEAR_MIN, VALID_YEAR_MAX, // iss_parts
      VALID_YEAR_MIN, VALID_YEAR_MAX, // ret_parts
      VALID_YEAR_MIN, VALID_YEAR_MAX, // oil sl
      VALID_YEAR_MIN, VALID_YEAR_MAX, // oil iss
      VALID_YEAR_MIN, VALID_YEAR_MAX, // fuel
      VALID_YEAR_MIN, VALID_YEAR_MAX, // svc
      VALID_YEAR_MIN, VALID_YEAR_MAX, // filt
      VALID_YEAR_MIN, VALID_YEAR_MAX, // tb
      VALID_YEAR_MIN, VALID_YEAR_MAX, // gen
      ...ccomParams,
      VALID_YEAR_MIN, VALID_YEAR_MAX, // ext ccom
      VALID_YEAR_MIN, VALID_YEAR_MAX, // ext job_parts
      VALID_YEAR_MIN, VALID_YEAR_MAX, // oth
      VALID_YEAR_MIN, VALID_YEAR_MAX, // vmc all_keys
    ]
  );

  const vmcUpdates = [];
  let vmcAbsDriftCents = 0;
  for (const r of vmcDiffRows) {
    const prop = {
      fuel_cost: r2(r.prop_fuel),
      oil_cost: r2(r.prop_oil),
      filter_cost: r2(r.prop_filter),
      battery_cost: r2(r.prop_battery),
      parts_cost: r2(r.prop_parts),
      labour_cost: r2(r.prop_labour),
      service_cost: r2(r.prop_service),
      tyre_cost: r2(r.prop_tyre),
      external_cost: r2(r.prop_external),
      general_cost: r2(r.prop_general),
      other_cost: r2(r.prop_other),
    };
    prop.total_cost = CanonicalCostingService.sumVmcBuckets(prop);
    const hasAnyProp = CanonicalCostingService.VMC_BUCKETS.some((k) => money.toCents(prop[k]) !== 0);
    if (!r.has_row && !hasAnyProp) continue;

    const differs = !r.has_row
      || Math.abs(r2(r.cur_fuel) - prop.fuel_cost) > 0.005
      || Math.abs(r2(r.cur_oil) - prop.oil_cost) > 0.005
      || Math.abs(r2(r.cur_filter) - prop.filter_cost) > 0.005
      || Math.abs(r2(r.cur_battery) - prop.battery_cost) > 0.005
      || Math.abs(r2(r.cur_parts) - prop.parts_cost) > 0.005
      || Math.abs(r2(r.cur_labour) - prop.labour_cost) > 0.005
      || Math.abs(r2(r.cur_service) - prop.service_cost) > 0.005
      || Math.abs(r2(r.cur_tyre) - prop.tyre_cost) > 0.005
      || Math.abs(r2(r.cur_external) - prop.external_cost) > 0.005
      || Math.abs(r2(r.cur_general) - prop.general_cost) > 0.005
      || Math.abs(r2(r.cur_other) - prop.other_cost) > 0.005
      || Math.abs(r2(r.cur_total) - prop.total_cost) > 0.005;

    if (!differs) continue;
    const curTotal = r2(r.cur_total);
    const delta = r2(prop.total_cost - curTotal);
    vmcAbsDriftCents += Math.abs(money.toCents(delta));
    vmcUpdates.push({
      asset_id: Number(r.asset_id),
      year: Number(r.year),
      month: Number(r.month),
      has_existing_row: Boolean(r.has_row),
      current_total: curTotal,
      proposed_total: prop.total_cost,
      delta_lkr: delta,
      proposed: prop,
    });
  }

  return {
    workshop_schema: validSchema,
    missing_unique_constraint: !hasUnique,
    duplicate_job_costs: duplicateJobCosts,
    stale_non_closed_snapshots: staleNonClosedSnapshots,
    missing_job_parts: missingJobParts,
    voided_issue_job_parts_excluded: voidedIssueJobPartsExcluded,
    deterministic_price_backfills: deterministicPriceBackfills,
    fuzzy_grn_price_review: fuzzyGrnPriceReview,
    job_sync_targets: jobSyncTargets,
    vmc_updates: vmcUpdates,
    quarantined_dates: quarantinedDates,
    summary: {
      missing_unique_constraint: !hasUnique,
      duplicate_job_costs_jobs: duplicateJobCosts.length,
      duplicate_job_costs_extra_rows: duplicateJobCosts.reduce((sum, d) => sum + d.archive_ids.length, 0),
      stale_non_closed_snapshots: staleNonClosedSnapshots.length,
      missing_job_parts: missingJobParts.length,
      missing_job_parts_lkr: r2(missingJobParts.reduce((sum, m) => sum + m.direct_lkr, 0)),
      voided_issue_job_parts_excluded: voidedIssueJobPartsExcluded,
      deterministic_price_backfills: deterministicPriceBackfills.length,
      deterministic_price_backfills_lkr: r2(deterministicPriceBackfills.reduce((sum, b) => sum + b.impact_lkr, 0)),
      fuzzy_grn_price_review: fuzzyGrnPriceReview.length,
      fuzzy_grn_price_review_lkr: r2(fuzzyGrnPriceReview.reduce((sum, f) => sum + f.impact_lkr, 0)),
      job_sync_targets: jobSyncTargets.length,
      missing_closed_snapshots: jobSyncTargets.filter((j) => j.missing_closed_snapshot).length,
      vmc_updates: vmcUpdates.length,
      vmc_missing_rows: vmcUpdates.filter((v) => !v.has_existing_row).length,
      vmc_abs_drift_lkr: money.fromCents(vmcAbsDriftCents),
      quarantined_dates: quarantinedDates.length,
    },
  };
}

async function collectPlanFromTx(tx, { schemas = 'all', includeFuzzyGrnPrices = false } = {}) {
  const targetSchemas = await CanonicalCostingService.resolveTargetSchemas(tx, schemas, { forceRefresh: true });
  const bySchema = {};
  const totals = {
    schemas: targetSchemas.length,
    missing_unique_constraints: 0,
    duplicate_job_costs_jobs: 0,
    duplicate_job_costs_extra_rows: 0,
    stale_non_closed_snapshots: 0,
    missing_job_parts: 0,
    missing_job_parts_lkr: 0,
    voided_issue_job_parts_excluded: 0,
    deterministic_price_backfills: 0,
    deterministic_price_backfills_lkr: 0,
    fuzzy_grn_price_review: 0,
    fuzzy_grn_price_review_lkr: 0,
    job_sync_targets: 0,
    missing_closed_snapshots: 0,
    vmc_updates: 0,
    vmc_missing_rows: 0,
    vmc_abs_drift_lkr: 0,
    quarantined_dates: 0,
  };

  for (const schema of targetSchemas) {
    const sp = await collectSchemaPlan(tx, schema, { includeFuzzyGrnPrices });
    bySchema[schema] = sp;
    const sm = sp.summary;
    if (sm.missing_unique_constraint) totals.missing_unique_constraints++;
    totals.duplicate_job_costs_jobs += sm.duplicate_job_costs_jobs;
    totals.duplicate_job_costs_extra_rows += sm.duplicate_job_costs_extra_rows;
    totals.stale_non_closed_snapshots += sm.stale_non_closed_snapshots;
    totals.missing_job_parts += sm.missing_job_parts;
    totals.missing_job_parts_lkr = money.add(totals.missing_job_parts_lkr, sm.missing_job_parts_lkr);
    totals.voided_issue_job_parts_excluded += sm.voided_issue_job_parts_excluded;
    totals.deterministic_price_backfills += sm.deterministic_price_backfills;
    totals.deterministic_price_backfills_lkr = money.add(totals.deterministic_price_backfills_lkr, sm.deterministic_price_backfills_lkr);
    totals.fuzzy_grn_price_review += sm.fuzzy_grn_price_review;
    totals.fuzzy_grn_price_review_lkr = money.add(totals.fuzzy_grn_price_review_lkr, sm.fuzzy_grn_price_review_lkr);
    totals.job_sync_targets += sm.job_sync_targets;
    totals.missing_closed_snapshots += sm.missing_closed_snapshots;
    totals.vmc_updates += sm.vmc_updates;
    totals.vmc_missing_rows += sm.vmc_missing_rows;
    totals.vmc_abs_drift_lkr = money.add(totals.vmc_abs_drift_lkr, sm.vmc_abs_drift_lkr);
    totals.quarantined_dates += sm.quarantined_dates;
  }

  const plan = {
    schema_version: 'phase3a-costing-reconcile-v1',
    generated_at: new Date().toISOString(),
    include_fuzzy_grn_prices: Boolean(includeFuzzyGrnPrices),
    schemas: targetSchemas,
    summary: totals,
    by_schema: bySchema,
  };
  plan.plan_sha256 = computePlanSha256(plan);
  return plan;
}

/**
 * Strictly read-only dry-run plan builder.
 * Runs inside `BEGIN TRANSACTION READ ONLY; ... ROLLBACK;` unless `inExistingTx: true`.
 */
async function buildReconciliationPlan(db, options = {}) {
  const { inExistingTx = false, schemas = 'all', includeFuzzyGrnPrices = false } = options;
  if (inExistingTx) {
    return collectPlanFromTx(db, { schemas, includeFuzzyGrnPrices });
  }
  let plan;
  const sentinel = Symbol('READ_ONLY_ROLLBACK');
  try {
    await db.withTransaction(async (tx) => {
      await tx.query('SET TRANSACTION READ ONLY');
      plan = await collectPlanFromTx(tx, { schemas, includeFuzzyGrnPrices });
      throw sentinel;
    });
  } catch (err) {
    if (err !== sentinel) throw err;
  }
  return plan;
}

/**
 * Gated atomic apply of an approved Phase 3A costing reconciliation plan.
 * Executes inside a SERIALIZABLE transaction, verifies `plan_sha256` live, applies
 * all approved steps with lossless archival, enforces `UNIQUE (job_id)`, and asserts
 * zero post-apply parity drift before COMMIT.
 */
async function applyReconciliationPlan(db, options = {}) {
  const {
    confirmPlanSha256,
    backupVerified = false,
    schemas = 'all',
    includeFuzzyGrnPrices = false,
  } = options;

  if (!backupVerified) {
    const err = new Error('Refusing --apply without --backup-verified confirmation.');
    err.code = 'BACKUP_NOT_VERIFIED';
    throw err;
  }
  const expectedSha = String(confirmPlanSha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expectedSha)) {
    const err = new Error('Refusing --apply without a valid 64-character --confirm-plan <sha256>.');
    err.code = 'INVALID_CONFIRM_PLAN';
    throw err;
  }

  return db.withTransaction(async (tx) => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');
    const livePlan = await buildReconciliationPlan(tx, {
      inExistingTx: true,
      schemas,
      includeFuzzyGrnPrices,
    });
    if (livePlan.plan_sha256 !== expectedSha) {
      const err = new Error(
        `Plan hash mismatch (live=${livePlan.plan_sha256}, confirmed=${expectedSha}). Re-run --dry-run to review live changes before applying.`
      );
      err.code = 'PLAN_HASH_MISMATCH';
      err.live_plan_sha256 = livePlan.plan_sha256;
      throw err;
    }

    const result = {
      plan_sha256: livePlan.plan_sha256,
      include_fuzzy_grn_prices: Boolean(includeFuzzyGrnPrices),
      schemas: livePlan.schemas,
      by_schema: {},
    };

    for (const schema of livePlan.schemas) {
      const sp = livePlan.by_schema[schema];
      const s = q(schema);
      const stats = {
        archived_duplicate_job_costs: 0,
        archived_stale_non_closed_snapshots: 0,
        unique_constraint_enforced: false,
        inserted_missing_job_parts: 0,
        backfilled_deterministic_prices: 0,
        backfilled_fuzzy_grn_prices: 0,
        synced_jobs: 0,
        rebuilt_vmc_rows: 0,
        quarantined_dates_skipped: sp.quarantined_dates.length,
      };

      // 1a. Archive and deduplicate duplicate job_costs rows (lossless)
      for (const grp of sp.duplicate_job_costs) {
        if (!grp.archive_ids.length) continue;
        const arch = await tx.run(
          `INSERT INTO core.job_costs_dedupe_archive
             (workshop_schema, original_id, job_id, labour_cost, material_cost, oil_cost, general_cost,
              external_cost, other_cost, total_cost, snapshot_at, snapshot_json, archive_reason, plan_sha256)
           SELECT ?, id, job_id, labour_cost, material_cost, oil_cost, general_cost,
                  external_cost, COALESCE(other_cost, 0), total_cost, snapshot_at, snapshot_json, 'duplicate_dedupe', ?
             FROM ${s}.job_costs
            WHERE id = ANY(?::bigint[])
           ON CONFLICT (workshop_schema, original_id) DO NOTHING`,
          [schema, livePlan.plan_sha256, grp.archive_ids]
        );
        await tx.run(`DELETE FROM ${s}.job_costs WHERE id = ANY(?::bigint[])`, [grp.archive_ids]);
        stats.archived_duplicate_job_costs += Number(arch.changes || grp.archive_ids.length);
      }

      // 1b. Archive and clear stale job_costs on non-closed jobs
      const staleJobIds = [...new Set(sp.stale_non_closed_snapshots.map((x) => x.job_id))];
      for (const jobId of staleJobIds) {
        const cleared = await CanonicalCostingService.clearJobCostSnapshot(tx, schema, jobId, {
          reason: 'non_closed_stale',
          planSha256: livePlan.plan_sha256,
        });
        stats.archived_stale_non_closed_snapshots += cleared.deleted;
      }

      // 1c. Enforce UNIQUE (job_id) on <schema>.job_costs
      await tx.query('SELECT public.wo_ensure_workshop_009_costing($1)', [schema]);
      stats.unique_constraint_enforced = await hasJobCostsUniqueConstraint(tx, schema);
      if (!stats.unique_constraint_enforced) {
        throw new Error(`Post-dedupe constraint failure: UNIQUE (job_id) could not be enforced on ${schema}.job_costs`);
      }

      // 2. Insert missing job_parts rows for orphaned active job-linked issues
      const jobsToSync = new Set(sp.job_sync_targets.map((t) => t.job_id));
      for (const m of sp.missing_job_parts) {
        const ins = await tx.run(
          `INSERT INTO ${s}.job_parts (job_id, source_type, source_id, mrn_line_id, description, qty, unit_price, is_external_repair)
           SELECT ?, 'issue', ?, ?, ?, ?, ?, FALSE
            WHERE NOT EXISTS (
              SELECT 1 FROM ${s}.job_parts jp
               WHERE jp.job_id = ? AND jp.source_type = 'issue' AND jp.source_id = ?
            )`,
          [m.job_id, m.issue_id, m.mrn_line_id, m.description, m.qty, m.unit_price, m.job_id, m.issue_id]
        );
        if (Number(ins.changes || 0) > 0) {
          stats.inserted_missing_job_parts++;
          jobsToSync.add(m.job_id);
        }
      }

      // 3. Apply approved zero-cost price backfills (deterministic always; fuzzy ONLY with explicit opt-in)
      const applyBackfillRow = async (b) => {
        if (b.target_table === 'job_parts') {
          const upd = await tx.run(
            `UPDATE ${s}.job_parts SET unit_price = ? WHERE id = ? AND COALESCE(unit_price, 0) <= 0`,
            [b.proposed_unit_price, b.row_id]
          );
          if (b.linked_issue_id) {
            await tx.run(
              `UPDATE ${s}.issues SET unit_price = ? WHERE id = ? AND COALESCE(voided, FALSE) = FALSE AND COALESCE(unit_price, 0) <= 0`,
              [b.proposed_unit_price, b.linked_issue_id]
            );
          }
          if (Number(upd.changes || 0) > 0) jobsToSync.add(b.job_id);
          return Number(upd.changes || 0) > 0;
        }
        // issues row (sync any newly inserted or existing unpriced job_parts row for that issue too)
        const updIss = await tx.run(
          `UPDATE ${s}.issues SET unit_price = ? WHERE id = ? AND COALESCE(voided, FALSE) = FALSE AND COALESCE(unit_price, 0) <= 0`,
          [b.proposed_unit_price, b.row_id]
        );
        await tx.run(
          `UPDATE ${s}.job_parts SET unit_price = ? WHERE source_type = 'issue' AND source_id = ? AND COALESCE(unit_price, 0) <= 0`,
          [b.proposed_unit_price, b.row_id]
        );
        if (Number(updIss.changes || 0) > 0) jobsToSync.add(b.job_id);
        return Number(updIss.changes || 0) > 0;
      };

      for (const b of sp.deterministic_price_backfills) {
        if (await applyBackfillRow(b)) stats.backfilled_deterministic_prices++;
      }
      if (includeFuzzyGrnPrices) {
        for (const f of sp.fuzzy_grn_price_review) {
          if (await applyBackfillRow(f)) stats.backfilled_fuzzy_grn_prices++;
        }
      }

      // 4. Sync all drifted / backfilled / un-snapshotted jobs via CanonicalCostingService
      const extraVmcMonths = new Map();
      for (const jobId of [...jobsToSync].sort((a, b) => a - b)) {
        const jRow = await tx.get(`SELECT asset_id::bigint AS asset_id FROM ${s}.job_cards WHERE id = ?`, [jobId]);
        if (jRow && jRow.asset_id) {
          const prevMonths = await CanonicalCostingService.vehicleMonthsForJob(tx, schema, jobId, Number(jRow.asset_id));
          for (const m of prevMonths) extraVmcMonths.set(`${m.assetId}:${m.year}:${m.month}`, m);
        }
        await CanonicalCostingService.syncJobCost(tx, schema, jobId, {
          inExistingTx: true,
          skipVmcSync: true,
          planSha256: livePlan.plan_sha256,
        });
        stats.synced_jobs++;
        if (jRow && jRow.asset_id) {
          const nextMonths = await CanonicalCostingService.vehicleMonthsForJob(tx, schema, jobId, Number(jRow.asset_id));
          for (const m of nextMonths) extraVmcMonths.set(`${m.assetId}:${m.year}:${m.month}`, m);
        }
      }

      // 5. Rebuild all drifted / missing / backfill-affected VMC rows (valid years 2000..2100 only)
      const vmcTargets = new Map();
      for (const v of sp.vmc_updates) {
        vmcTargets.set(`${v.asset_id}:${v.year}:${v.month}`, { assetId: v.asset_id, year: v.year, month: v.month });
      }
      for (const [k, m] of extraVmcMonths.entries()) {
        vmcTargets.set(k, m);
      }

      for (const m of [...vmcTargets.values()].sort((a, b) => (a.year - b.year) || (a.month - b.month) || (a.assetId - b.assetId))) {
        const res = await CanonicalCostingService.recalcVehicleMonth(tx, schema, m.assetId, m.year, m.month);
        if (!res.skipped && res.persisted) stats.rebuilt_vmc_rows++;
      }

      // 6. In-transaction post-apply parity assertions before COMMIT
      const dupLeft = await tx.get(
        `SELECT COUNT(*)::int AS cnt FROM (
           SELECT job_id FROM ${s}.job_costs GROUP BY job_id HAVING COUNT(*) > 1
         ) x`
      );
      if (Number(dupLeft?.cnt || 0) > 0) {
        throw new Error(`Post-apply parity failure (${schema}): ${dupLeft.cnt} duplicate job_costs groups remain`);
      }

      const staleLeft = await tx.get(
        `SELECT COUNT(*)::int AS cnt
           FROM ${s}.job_costs jc JOIN ${s}.job_cards j ON j.id = jc.job_id
          WHERE j.status <> 'CLOSED'`
      );
      if (Number(staleLeft?.cnt || 0) > 0) {
        throw new Error(`Post-apply parity failure (${schema}): ${staleLeft.cnt} non-closed jobs still have job_costs snapshots`);
      }

      const missingClosedLeft = await tx.get(
        `SELECT COUNT(*)::int AS cnt
           FROM ${s}.job_cards j
          WHERE j.status = 'CLOSED'
            AND NOT EXISTS (SELECT 1 FROM ${s}.job_costs jc WHERE jc.job_id = j.id)`
      );
      if (Number(missingClosedLeft?.cnt || 0) > 0) {
        throw new Error(`Post-apply parity failure (${schema}): ${missingClosedLeft.cnt} CLOSED jobs still lack job_costs snapshots`);
      }

      const vmcSumMismatch = await tx.get(
        `SELECT COUNT(*)::int AS cnt
           FROM ${s}.vehicle_monthly_costs
          WHERE ABS(
            COALESCE(total_cost, 0) - (
              COALESCE(fuel_cost, 0) + COALESCE(oil_cost, 0) + COALESCE(filter_cost, 0) +
              COALESCE(battery_cost, 0) + COALESCE(parts_cost, 0) + COALESCE(labour_cost, 0) +
              COALESCE(service_cost, 0) + COALESCE(tyre_cost, 0) + COALESCE(external_cost, 0) +
              COALESCE(general_cost, 0) + COALESCE(other_cost, 0)
            )
          ) > 0.01`
      );
      if (Number(vmcSumMismatch?.cnt || 0) > 0) {
        throw new Error(`Post-apply parity failure (${schema}): ${vmcSumMismatch.cnt} VMC rows fail 11-bucket sum parity`);
      }

      result.by_schema[schema] = stats;
    }

    return result;
  });
}

function writePlanArtifacts(plan, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const tag = plan.plan_sha256.slice(0, 12);

  const jsonPath = path.join(outDir, `phase3_costing_plan_${tag}.json`);
  fs.writeFileSync(jsonPath, JSON.stringify(plan, null, 2), 'utf8');

  const dupRows = [];
  const missingPartRows = [];
  const detRows = [];
  const fuzzyRows = [];
  const jobRows = [];
  const vmcRows = [];
  const quarantineRows = [];

  for (const schema of plan.schemas) {
    const b = plan.by_schema[schema];
    for (const r of b.duplicate_job_costs) {
      dupRows.push({ workshop_schema: schema, ...r, archive_ids: r.archive_ids.join('|') });
    }
    for (const r of b.missing_job_parts) {
      missingPartRows.push({ workshop_schema: schema, ...r });
    }
    for (const r of b.deterministic_price_backfills) {
      detRows.push({ workshop_schema: schema, ...r });
    }
    for (const r of b.fuzzy_grn_price_review) {
      fuzzyRows.push({ workshop_schema: schema, ...r });
    }
    for (const r of b.job_sync_targets) {
      jobRows.push({ workshop_schema: schema, ...r });
    }
    for (const r of b.vmc_updates) {
      vmcRows.push({
        workshop_schema: schema,
        asset_id: r.asset_id,
        year: r.year,
        month: r.month,
        has_existing_row: r.has_existing_row,
        current_total: r.current_total,
        proposed_total: r.proposed_total,
        delta_lkr: r.delta_lkr,
        ...r.proposed,
      });
    }
    for (const r of b.quarantined_dates) {
      quarantineRows.push({ workshop_schema: schema, ...r });
    }
  }

  const files = {
    jsonPath,
    dupesCsvPath: path.join(outDir, `phase3_job_costs_dupes_${tag}.csv`),
    missingPartsCsvPath: path.join(outDir, `phase3_missing_job_parts_${tag}.csv`),
    deterministicPricesCsvPath: path.join(outDir, `phase3_deterministic_price_backfill_${tag}.csv`),
    fuzzyGrnReviewCsvPath: path.join(outDir, `phase3_fuzzy_grn_review_${tag}.csv`),
    jobDriftsCsvPath: path.join(outDir, `phase3_job_drifts_${tag}.csv`),
    vmcDiffCsvPath: path.join(outDir, `phase3_vmc_diff_${tag}.csv`),
    quarantinedDatesCsvPath: path.join(outDir, `phase3_quarantined_dates_${tag}.csv`),
  };

  fs.writeFileSync(files.dupesCsvPath, toCsv(
    ['workshop_schema', 'job_id', 'row_count', 'keep_id', 'archive_ids', 'min_total', 'max_total', 'spread_lkr'],
    dupRows
  ), 'utf8');
  fs.writeFileSync(files.missingPartsCsvPath, toCsv(
    ['workshop_schema', 'issue_id', 'job_id', 'job_no', 'job_status', 'mrn_line_id', 'grn_id', 'stock_item_id', 'description', 'qty', 'unit_price', 'direct_lkr', 'issue_date'],
    missingPartRows
  ), 'utf8');
  fs.writeFileSync(files.deterministicPricesCsvPath, toCsv(
    ['workshop_schema', 'target_table', 'row_id', 'job_id', 'job_no', 'job_status', 'linked_issue_id', 'description', 'qty', 'current_unit_price', 'proposed_unit_price', 'price_source', 'impact_lkr'],
    detRows
  ), 'utf8');
  fs.writeFileSync(files.fuzzyGrnReviewCsvPath, toCsv(
    ['workshop_schema', 'target_table', 'row_id', 'job_id', 'job_no', 'job_status', 'linked_issue_id', 'description', 'qty', 'current_unit_price', 'proposed_unit_price', 'price_source', 'impact_lkr', 'will_apply'],
    fuzzyRows
  ), 'utf8');
  fs.writeFileSync(files.jobDriftsCsvPath, toCsv(
    ['workshop_schema', 'job_id', 'job_no', 'status', 'is_historical', 'recorded_cost', 'stored_job_total', 'stored_snapshot_total', 'live_total_before_backfill', 'job_card_drifts', 'snapshot_drifts', 'missing_closed_snapshot', 'touched_by_backfill', 'delta_vs_job_card_lkr', 'delta_vs_snapshot_lkr'],
    jobRows
  ), 'utf8');
  fs.writeFileSync(files.vmcDiffCsvPath, toCsv(
    ['workshop_schema', 'asset_id', 'year', 'month', 'has_existing_row', 'current_total', 'proposed_total', 'delta_lkr', 'fuel_cost', 'oil_cost', 'filter_cost', 'battery_cost', 'parts_cost', 'labour_cost', 'service_cost', 'tyre_cost', 'external_cost', 'general_cost', 'other_cost', 'total_cost'],
    vmcRows
  ), 'utf8');
  fs.writeFileSync(files.quarantinedDatesCsvPath, toCsv(
    ['workshop_schema', 'source', 'row_id', 'asset_id', 'raw_date', 'year'],
    quarantineRows
  ), 'utf8');

  return files;
}

function parseCliArgs(argv) {
  const args = {
    dryRun: true,
    apply: false,
    confirmPlan: null,
    backupVerified: false,
    includeFuzzyGrnPrices: false,
    schemas: 'all',
    outDir: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') { args.apply = true; args.dryRun = false; }
    else if (a === '--dry-run') { args.dryRun = true; args.apply = false; }
    else if (a === '--backup-verified') { args.backupVerified = true; }
    else if (a === '--include-fuzzy-grn-prices') { args.includeFuzzyGrnPrices = true; }
    else if (a === '--confirm-plan' && argv[i + 1]) { args.confirmPlan = argv[++i]; }
    else if (a === '--out' && argv[i + 1]) { args.outDir = argv[++i]; }
    else if (a === '--schemas' && argv[i + 1]) {
      const raw = argv[++i].trim();
      args.schemas = raw.toLowerCase() === 'all' ? 'all' : raw.split(',').map((x) => x.trim()).filter(Boolean);
    }
  }
  return args;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const { runtimeDb, closeRuntimeDb } = require('../src/db/runtime');
  const db = runtimeDb();
  try {
    if (opts.apply) {
      const result = await applyReconciliationPlan(db, {
        confirmPlanSha256: opts.confirmPlan,
        backupVerified: opts.backupVerified,
        schemas: opts.schemas,
        includeFuzzyGrnPrices: opts.includeFuzzyGrnPrices,
      });
      console.log(JSON.stringify({ mode: 'apply', ok: true, result }, null, 2));
    } else {
      const plan = await buildReconciliationPlan(db, {
        schemas: opts.schemas,
        includeFuzzyGrnPrices: opts.includeFuzzyGrnPrices,
      });
      const artifacts = opts.outDir ? writePlanArtifacts(plan, opts.outDir) : null;
      console.log(JSON.stringify({
        mode: 'dry-run',
        plan_sha256: plan.plan_sha256,
        include_fuzzy_grn_prices: plan.include_fuzzy_grn_prices,
        schemas: plan.schemas,
        summary: plan.summary,
        artifacts,
      }, null, 2));
    }
  } finally {
    await closeRuntimeDb();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[reconcile_costing_phase3] ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  buildReconciliationPlan,
  computePlanSha256,
  applyReconciliationPlan,
  writePlanArtifacts,
  parseCliArgs,
};
