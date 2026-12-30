'use strict';

/**
 * Unified Multi-Workshop Canonical Costing Service (PostgreSQL 16+ — Phase 3A).
 *
 * Single authoritative costing engine across all provisioned workshop schemas
 * (`cw`, `mtr`, and dynamically provisioned workshop schemas) + shared `core.*` tables.
 *
 * Guarantees:
 *  - PostgreSQL 16+ only (explicitly schema-qualified queries; zero SQLite / search_path reliance).
 *  - Integer-cent arithmetic via `src/lib/money.js` (zero floating-point drift).
 *  - Row-level `SELECT ... FOR UPDATE` on `<schema>.job_cards` + atomic
 *    `INSERT ... ON CONFLICT (job_id) DO UPDATE` on `<schema>.job_costs`
 *    (eliminating concurrent duplicate snapshot creation).
 *  - Strict voided-row exclusion across `issues`, `stock_ledger`, `fuel_issues`, `service_jobs`.
 *  - Exact 11-bucket `vehicle_monthly_costs` reconciliation with ZERO double-counting:
 *      total_cost === fuel_cost + oil_cost + filter_cost + battery_cost + parts_cost
 *                     + labour_cost + service_cost + tyre_cost + external_cost
 *                     + general_cost + other_cost
 *    (`service_filters` live solely in `service_cost` via `service_jobs.grand_total`,
 *     never double-counted in `filter_cost`).
 *  - Corrupted date quarantine guard (`year < 2000 || year > 2100` never creates phantom VMC rows).
 *  - Strict historical cost preservation: `recorded_cost > 0` is preserved verbatim;
 *    when `recorded_cost` is null or 0, live itemized sum is refreshed.
 *  - Feature-flagged read cutover via `USE_CANONICAL_COSTING` (strictly defaults to `false`).
 */

const money = require('../../lib/money');
const mechanics = require('../../lib/mechanics');
const lubricants = require('../../lib/lubricants');
const { validateSchema, formatDateOnly } = require('../../db/adapter');
const { listProvisionedWorkshopSchemas } = require('../../db/runtime');

const FORMULA_VERSION = 'phase3-canonical-v1';
const OPS_TIMEZONE = 'Asia/Colombo';
const VALID_YEAR_MIN = 2000;
const VALID_YEAR_MAX = 2100;

const VMC_BUCKETS = Object.freeze([
  'fuel_cost',
  'oil_cost',
  'filter_cost',
  'battery_cost',
  'parts_cost',
  'labour_cost',
  'service_cost',
  'tyre_cost',
  'external_cost',
  'general_cost',
  'other_cost',
]);

const NON_WORKSHOP_SCHEMAS = new Set(['core', 'public', 'hydraulic']);

function httpError(status, message, code = null) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

/**
 * Feature flag for canonical costing read cutover.
 * Defaults strictly to `false` unless explicitly enabled.
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
function isCanonicalCostingEnabled(env = process.env) {
  const raw = env && env.USE_CANONICAL_COSTING != null
    ? String(env.USE_CANONICAL_COSTING).trim().toLowerCase()
    : '';
  return raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on';
}

function isValidCostYear(year) {
  const y = Number(year);
  return Number.isInteger(y) && y >= VALID_YEAR_MIN && y <= VALID_YEAR_MAX;
}

function isValidYearMonth(year, month) {
  const m = Number(month);
  return isValidCostYear(year) && Number.isInteger(m) && m >= 1 && m <= 12;
}

/**
 * Timezone-safe YYYY-MM extractor (safe under both TZ=UTC and TZ=Asia/Colombo).
 */
function extractYearMonth(value) {
  const iso = formatDateOnly(value);
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const year = Number(iso.slice(0, 4));
  const month = Number(iso.slice(5, 7));
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) return null;
  return {
    year,
    month,
    ym: `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`,
    valid: isValidCostYear(year),
  };
}

function todayDateOnly() {
  return formatDateOnly(new Date());
}

/**
 * Validate and quote a workshop schema identifier (`cw`, `mtr`, dynamic workshops).
 */
function assertWorkshopSchema(schema) {
  const valid = validateSchema(schema);
  if (NON_WORKSHOP_SCHEMAS.has(valid)) {
    throw httpError(400, `Invalid workshop schema: ${schema}`, 'INVALID_WORKSHOP_SCHEMA');
  }
  return valid;
}

function qSchema(schema) {
  return `"${assertWorkshopSchema(schema)}"`;
}

/**
 * Resolve target workshop schemas (single schema, array of schemas, or 'all').
 */
async function resolveTargetSchemas(db, schemas = 'all', { forceRefresh = false } = {}) {
  if (Array.isArray(schemas)) {
    const unique = [];
    for (const s of schemas) {
      const valid = assertWorkshopSchema(s);
      if (!unique.includes(valid)) unique.push(valid);
    }
    return unique.sort();
  }
  if (typeof schemas === 'string' && schemas.trim().toLowerCase() !== 'all') {
    return [assertWorkshopSchema(schemas)];
  }
  const set = await listProvisionedWorkshopSchemas(db, { forceRefresh });
  return [...set].map(assertWorkshopSchema).sort();
}

/**
 * Historical job total policy (Decision #4):
 * - Non-historical jobs always use live `computedTotal`.
 * - Historical jobs with `recorded_cost > 0` strictly preserve `recorded_cost`.
 * - Historical jobs with `recorded_cost == null || <= 0` use `computedTotal` if > 0,
 *   else retain legacy lump-sum `job.total_cost`.
 */
function historicalTotal(job, computedTotal) {
  const live = money.round(computedTotal);
  if (!job || !job.is_historical) return live;
  if (job.recorded_cost != null && Number(job.recorded_cost) > 0) {
    return money.round(job.recorded_cost);
  }
  return live > 0 ? live : money.round(job.total_cost || 0);
}

/**
 * Sum all 11 canonical VMC buckets using integer-cent arithmetic.
 */
function sumVmcBuckets(row) {
  return money.add(
    row.fuel_cost,
    row.oil_cost,
    row.filter_cost,
    row.battery_cost,
    row.parts_cost,
    row.labour_cost,
    row.service_cost,
    row.tyre_cost,
    row.external_cost,
    row.general_cost,
    row.other_cost
  );
}

/**
 * Resolve lubricant/oil classification via `core.lubricant_aliases` (authoritative).
 */
async function isLubricantName(tx, text, onDate) {
  const norm = lubricants.normLube(text);
  if (!norm || norm.includes('COTTON')) return false;
  const day = formatDateOnly(onDate);
  const hit = day
    ? await tx.get(
      `SELECT resolved, product_id
         FROM core.lubricant_aliases
        WHERE raw_norm = ? AND effective_from <= ?
        ORDER BY effective_from DESC LIMIT 1`,
      [norm, day]
    )
    : await tx.get(
      `SELECT resolved, product_id
         FROM core.lubricant_aliases
        WHERE raw_norm = ?
        ORDER BY effective_from DESC LIMIT 1`,
      [norm]
    );
  if (hit) return Boolean(hit.resolved && hit.product_id);

  const fallbacks = [
    norm.includes('BREAKOIL') && norm.replace('BREAKOIL', 'BRAKEOIL'),
    norm.includes('COOLANT') && 'COOLANT',
    norm.includes('RUBBERGREASE') && 'RUBBERGREASE',
    (norm.includes('WD40') || norm.includes('WD040')) && 'WD40',
    norm.includes('CVGREASE') && 'CVGREASE',
    norm.includes('PETROLENGINEOIL') && 'PETROLENGINEOIL',
  ];
  for (const fallback of fallbacks) {
    if (!fallback) continue;
    const row = await tx.get(
      `SELECT resolved, product_id
         FROM core.lubricant_aliases
        WHERE raw_norm = ?
        ORDER BY effective_from DESC LIMIT 1`,
      [fallback]
    );
    if (row) return Boolean(row.resolved && row.product_id);
  }
  return false;
}

/**
 * Resolve canonical mechanic name in `<schema>.mechanics` / `<schema>.mechanic_aliases`.
 */
async function resolveMechanicName(tx, schema, raw) {
  const s = qSchema(schema);
  const norm = mechanics.normalizeMechanic(raw);
  if (!norm) return raw;
  const m = await tx.get(`SELECT name FROM ${s}.mechanics WHERE name_norm = ? LIMIT 1`, [norm]);
  if (m && m.name) return m.name;
  const a = await tx.get(
    `SELECT m.name
       FROM ${s}.mechanic_aliases ma
       JOIN ${s}.mechanics m ON m.id = ma.mechanic_id
      WHERE ma.raw_norm = ? AND ma.resolved = 1 AND ma.mechanic_id IS NOT NULL
      LIMIT 1`,
    [norm]
  );
  return a && a.name ? a.name : raw;
}

/**
 * Lookup effective-dated mechanic hourly rate in `<schema>.labour_rates`.
 */
async function labourRateFor(tx, schema, mechanic, onDate) {
  if (!mechanic) return null;
  const s = qSchema(schema);
  const canonical = await resolveMechanicName(tx, schema, mechanic);
  const day = formatDateOnly(onDate) || todayDateOnly();
  const row = await tx.get(
    `SELECT rate::double precision AS rate
       FROM ${s}.labour_rates
      WHERE mechanic = ? AND effective_from <= ?
      ORDER BY effective_from DESC, id DESC LIMIT 1`,
    [canonical, day]
  );
  if (row && row.rate != null) return Number(row.rate);
  const any = await tx.get(
    `SELECT rate::double precision AS rate
       FROM ${s}.labour_rates
      WHERE mechanic = ?
      ORDER BY effective_from DESC, id DESC LIMIT 1`,
    [canonical]
  );
  return any && any.rate != null ? Number(any.rate) : null;
}

/**
 * Lookup effective-dated oil/lubricant product price in `core.product_prices` / `core.products`.
 */
async function productPriceOn(tx, productId, onDate) {
  if (!productId) return null;
  const day = formatDateOnly(onDate) || todayDateOnly();
  const row = await tx.get(
    `SELECT unit_price::double precision AS unit_price
       FROM core.product_prices
      WHERE product_id = ? AND effective_from <= ?
      ORDER BY effective_from DESC, id DESC LIMIT 1`,
    [productId, day]
  );
  if (row && row.unit_price != null) return Number(row.unit_price);
  const p = await tx.get(
    `SELECT unit_price::double precision AS unit_price FROM core.products WHERE id = ? LIMIT 1`,
    [productId]
  );
  return p && p.unit_price != null ? Number(p.unit_price) : null;
}

/**
 * Resolve workshop_id scope clause for `core.outsourcing_requests` (CCOM).
 */
async function resolveCcomWorkshopScope(tx, schema, explicitWorkshopId = null) {
  const valid = assertWorkshopSchema(schema);
  let wsId = explicitWorkshopId != null ? Number(explicitWorkshopId) : null;
  if (!wsId) {
    const wsRow = await tx.get(
      `SELECT id::bigint AS id FROM core.workshops WHERE LOWER(code) = LOWER(?) LIMIT 1`,
      [valid]
    );
    if (wsRow && wsRow.id != null) wsId = Number(wsRow.id);
  }
  const isCw = valid === 'cw';
  if (wsId) {
    return {
      clause: isCw ? '(orq.workshop_id = ? OR orq.workshop_id IS NULL)' : 'orq.workshop_id = ?',
      params: [wsId],
      workshopId: wsId,
    };
  }
  return {
    clause: isCw ? 'orq.workshop_id IS NULL' : 'FALSE',
    params: [],
    workshopId: null,
  };
}

/**
 * Compute approved fabrication costing sheet adjustments + overhead in cents.
 */
async function fabricationCostExtra(tx, schema, job, baseTotal) {
  if (!job || job.type !== 'fabrication') return 0;
  const s = qSchema(schema);
  const sheet = await tx.get(
    `SELECT id::bigint AS id, COALESCE(overhead_percentage, 0)::double precision AS overhead_percentage
       FROM ${s}.fabrication_costing_sheets
      WHERE job_id = ? AND status = 'approved'
      LIMIT 1`,
    [job.id]
  );
  if (!sheet) return 0;
  const adj = await tx.get(
    `SELECT COALESCE(SUM(amount), 0)::double precision AS total
       FROM ${s}.fabrication_costing_adjustments
      WHERE sheet_id = ?`,
    [sheet.id]
  );
  const adjTotal = money.round(adj ? adj.total : 0);
  const subtotal = money.add(baseTotal, adjTotal);
  const overhead = money.percent(subtotal, Number(sheet.overhead_percentage) || 0);
  return money.add(adjTotal, overhead);
}

/**
 * Compute canonical cost breakdown for a single job card in a workshop schema.
 *
 * Pure read (does not mutate DB). Excludes voided `issues` and voided `stock_ledger` rows.
 */
async function computeJobCost(tx, schema, jobId, opts = {}) {
  const validSchema = assertWorkshopSchema(schema);
  const s = qSchema(validSchema);
  const unratedFallbackRate = opts.unratedFallbackRate != null ? Number(opts.unratedFallbackRate) : null;
  const preserveJobLabour = Boolean(opts.preserveJobLabour);

  const job = await tx.get(
    `SELECT j.*,
            TO_CHAR((j.requested_at AT TIME ZONE '${OPS_TIMEZONE}')::date, 'YYYY-MM-DD') AS requested_day
       FROM ${s}.job_cards j
      WHERE j.id = ?`,
    [jobId]
  );
  if (!job) throw httpError(404, `Job #${jobId} not found in schema ${validSchema}`, 'JOB_NOT_FOUND');

  const jobDate = job.requested_day || formatDateOnly(job.requested_at) || todayDateOnly();

  // 1. Labour (flat charge for service jobs; effective-dated daily work for repair/fabrication)
  const labourLines = [];
  let labourCents = 0;
  let travelHours = 0;
  let travelCents = 0;

  if (job.type === 'service') {
    const flat = job.flat_labour != null ? money.round(job.flat_labour) : 0;
    labourCents = money.toCents(flat);
    if (job.flat_labour != null) {
      labourLines.push({
        mechanic: '(service flat charge)',
        hours: 0,
        rate: null,
        amount: flat,
        work_date: jobDate,
        flat: true,
      });
    }
  } else if (preserveJobLabour) {
    const existingLabour = await tx.all(
      `SELECT id, work_date, mechanic, COALESCE(hours, 0)::double precision AS hours,
              rate::double precision AS rate, COALESCE(amount, 0)::double precision AS amount
         FROM ${s}.job_labour
        WHERE job_id = ?
        ORDER BY work_date ASC, id ASC`,
      [jobId]
    );
    for (const jl of existingLabour) {
      const wd = formatDateOnly(jl.work_date) || jobDate;
      const amt = money.round(jl.amount);
      labourCents += money.toCents(amt);
      labourLines.push({
        mechanic: jl.mechanic,
        hours: Number(jl.hours) || 0,
        rate: jl.rate != null ? Number(jl.rate) : null,
        amount: amt,
        work_date: wd,
        travel: false,
      });
    }
  } else {
    const dailyWork = await tx.all(
      `SELECT id, work_date, mechanic, COALESCE(hours, 0)::double precision AS hours, COALESCE(travel, 0) AS travel
         FROM ${s}.job_daily_work
        WHERE job_id = ? AND COALESCE(is_external, FALSE) = FALSE
        ORDER BY work_date ASC, id ASC`,
      [jobId]
    );
    for (const w of dailyWork) {
      const wd = formatDateOnly(w.work_date) || jobDate;
      const hrs = Number(w.hours) || 0;
      const isTravel = Boolean(Number(w.travel));
      if (isTravel) travelHours += hrs;
      const names = mechanics.splitMechanics(w.mechanic);
      if (!names.length) {
        labourLines.push({
          mechanic: w.mechanic,
          hours: hrs,
          rate: null,
          amount: 0,
          work_date: wd,
          travel: isTravel,
        });
        continue;
      }
      for (const nm of names) {
        const canonicalName = await resolveMechanicName(tx, validSchema, nm);
        const rate = await labourRateFor(tx, validSchema, canonicalName, wd);
        const effRate = rate != null ? rate : unratedFallbackRate;
        const amount = effRate != null ? money.multiply(hrs, effRate) : 0;
        const amtCents = money.toCents(amount);
        labourCents += amtCents;
        if (isTravel) travelCents += amtCents;
        labourLines.push({
          mechanic: canonicalName,
          hours: hrs,
          rate: effRate,
          amount,
          work_date: wd,
          travel: isTravel,
        });
      }
    }
  }

  // 2. Parts & Lubricant/Oil via job_parts (excluding any rows linked to voided issues)
  let materialCents = 0;
  let outsideCents = 0;
  let oilCents = 0;

  const jobParts = await tx.all(
    `SELECT p.id, p.source_type, p.source_id, p.description,
            COALESCE(p.qty, 0)::double precision AS qty,
            p.unit_price::double precision AS unit_price,
            COALESCE(p.is_external_repair, FALSE) AS is_external_repair,
            TO_CHAR((p.created_at AT TIME ZONE '${OPS_TIMEZONE}')::date, 'YYYY-MM-DD') AS created_day
       FROM ${s}.job_parts p
      WHERE p.job_id = ?
        AND NOT (
          p.source_type = 'issue'
          AND p.source_id IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM ${s}.issues i
             WHERE i.id = p.source_id AND COALESCE(i.voided, FALSE) = TRUE
          )
        )
      ORDER BY p.id ASC`,
    [jobId]
  );

  for (const p of jobParts) {
    if (p.unit_price == null) continue;
    const partDate = p.created_day || jobDate;
    const lineAmount = money.multiply(Number(p.qty) || 0, Number(p.unit_price));
    const lineCents = money.toCents(lineAmount);
    if (p.source_type === 'oil' || await isLubricantName(tx, p.description, partDate)) {
      oilCents += lineCents;
      continue;
    }
    materialCents += lineCents;
    if (p.is_external_repair || p.source_type === 'external') {
      outsideCents += lineCents;
    }
  }

  // 3. Direct Oil / Lubricant ledger issues (excluding voided entries)
  const oilLedger = await tx.all(
    `SELECT id, product_id, COALESCE(qty, 0)::double precision AS qty,
            unit_price::double precision AS unit_price, txn_date
       FROM ${s}.stock_ledger
      WHERE job_id = ?
        AND kind = 'issue'
        AND COALESCE(voided, FALSE) = FALSE
      ORDER BY id ASC`,
    [jobId]
  );
  for (const l of oilLedger) {
    const qty = Math.abs(Number(l.qty) || 0);
    const txnDate = formatDateOnly(l.txn_date) || jobDate;
    const price = l.unit_price != null ? Number(l.unit_price) : await productPriceOn(tx, l.product_id, txnDate);
    if (price != null) {
      oilCents += money.toCents(money.multiply(qty, price));
    }
  }

  // 4. General item transactions (deduplicated against job_parts and excluding voided issues)
  let generalCents = 0;
  const generalRows = await tx.all(
    `SELECT t.id, COALESCE(t.qty, 0)::double precision AS qty,
            t.unit_price::double precision AS unit_price,
            si.unit_cost::double precision AS store_unit_cost
       FROM ${s}.general_item_txns t
       LEFT JOIN ${s}.store_items si ON si.id = t.store_item_id
      WHERE t.job_id = ?
        AND t.txn_type = 'issue'
        AND (t.source_issue_id IS NULL OR NOT EXISTS (
          SELECT 1 FROM ${s}.job_parts jp
           WHERE jp.source_type = 'issue' AND jp.source_id = t.source_issue_id
        ))
        AND (t.source_issue_id IS NULL OR NOT EXISTS (
          SELECT 1 FROM ${s}.issues i
           WHERE i.id = t.source_issue_id AND COALESCE(i.voided, FALSE) = TRUE
        ))
      ORDER BY t.id ASC`,
    [jobId]
  );
  for (const g of generalRows) {
    const price = (g.unit_price != null && Number(g.unit_price) > 0)
      ? Number(g.unit_price)
      : (Number(g.store_unit_cost) || 0);
    generalCents += money.toCents(money.multiply(Math.abs(Number(g.qty) || 0), price));
  }

  // 5. Field km allowance
  const fieldCost = (job.field && Number(job.field_km) > 0 && job.field_km_rate != null)
    ? money.multiply(Number(job.field_km), Number(job.field_km_rate))
    : 0;

  // 6. Posted CCOM / Outsourcing costs scoped by workshop
  const ccomScope = await resolveCcomWorkshopScope(tx, validSchema, job.workshop_id);
  const ccomRow = await tx.get(
    `SELECT COALESCE(SUM(ocl.amount), 0)::double precision AS ccom_cost
       FROM core.outsourcing_cost_links ocl
       JOIN core.outsourcing_requests orq ON orq.id = ocl.request_id
      WHERE orq.repair_job_id = ?
        AND ocl.posted_to_parent = TRUE
        AND ${ccomScope.clause}`,
    [jobId, ...ccomScope.params]
  );
  const ccomCost = money.round(ccomRow ? ccomRow.ccom_cost : 0);

  const labourCost = money.fromCents(labourCents);
  const materialCost = money.fromCents(materialCents);
  const outsideCost = money.fromCents(outsideCents);
  const oilCost = money.fromCents(oilCents);
  const generalCost = money.fromCents(generalCents);

  // 7. Subtotal + Historical Total + Approved Fabrication Extra + Residual other_cost
  const rawTotal = money.add(labourCost, materialCost, oilCost, generalCost, fieldCost, ccomCost);
  const histBase = historicalTotal(job, rawTotal);
  const fabExtra = await fabricationCostExtra(tx, validSchema, job, rawTotal);
  const finalTotal = fabExtra > 0 ? money.add(histBase, fabExtra) : histBase;

  const fiveBucketSum = money.add(labourCost, materialCost, oilCost, generalCost, ccomCost);
  const otherCost = money.fromCents(money.toCents(finalTotal) - money.toCents(fiveBucketSum));

  return {
    workshop_schema: validSchema,
    job_id: Number(job.id),
    formula_version: FORMULA_VERSION,
    labour_cost: labourCost,
    material_cost: materialCost,
    outside_cost: outsideCost,
    oil_cost: oilCost,
    general_cost: generalCost,
    external_cost: ccomCost,
    field_cost: fieldCost,
    fabrication_extra: fabExtra,
    other_cost: otherCost,
    travel_hours: money.round(travelHours),
    travel_cost: money.fromCents(travelCents),
    total_cost: finalTotal,
    labourLines,
  };
}

/**
 * Retrieve canonical job cost (uses persisted snapshot for CLOSED jobs unless `fresh: true`).
 */
async function getJobCost(tx, schema, jobId, { fresh = false } = {}) {
  const validSchema = assertWorkshopSchema(schema);
  const s = qSchema(validSchema);
  const job = await tx.get(
    `SELECT id, status, is_historical, recorded_cost, total_cost FROM ${s}.job_cards WHERE id = ?`,
    [jobId]
  );
  if (!job) throw httpError(404, `Job #${jobId} not found in schema ${validSchema}`, 'JOB_NOT_FOUND');

  if (!fresh && job.status === 'CLOSED') {
    const snap = await tx.get(
      `SELECT labour_cost::double precision AS labour_cost,
              material_cost::double precision AS material_cost,
              oil_cost::double precision AS oil_cost,
              general_cost::double precision AS general_cost,
              external_cost::double precision AS external_cost,
              other_cost::double precision AS other_cost,
              total_cost::double precision AS total_cost,
              snapshot_json,
              formula_version
         FROM ${s}.job_costs
        WHERE job_id = ?
        ORDER BY id DESC LIMIT 1`,
      [jobId]
    );
    if (snap && snap.snapshot_json) {
      const parsed = typeof snap.snapshot_json === 'string'
        ? JSON.parse(snap.snapshot_json)
        : snap.snapshot_json;
      if (parsed && Number.isFinite(Number(parsed.total_cost)) && Array.isArray(parsed.labourLines)) {
        return {
          ...parsed,
          workshop_schema: validSchema,
          job_id: Number(job.id),
          other_cost: parsed.other_cost != null ? money.round(parsed.other_cost) : money.round(snap.other_cost),
          formula_version: parsed.formula_version || snap.formula_version || FORMULA_VERSION,
        };
      }
    }
  }
  return computeJobCost(tx, validSchema, jobId);
}

/**
 * Atomically upsert a single canonical `<schema>.job_costs` snapshot row.
 * Uses `ON CONFLICT (job_id) DO UPDATE` under `job_cards FOR UPDATE` lock, with a safe
 * pre-reconcile fallback ONLY if `UNIQUE (job_id)` is not yet attached on legacy duplicates.
 */
async function persistJobCostSnapshot(tx, schema, jobId, cost, { alreadyLocked = false, planSha256 = null } = {}) {
  const validSchema = assertWorkshopSchema(schema);
  const s = qSchema(validSchema);

  if (!alreadyLocked) {
    const locked = await tx.get(`SELECT id FROM ${s}.job_cards WHERE id = ? FOR UPDATE`, [jobId]);
    if (!locked) throw httpError(404, `Job #${jobId} not found in schema ${validSchema}`, 'JOB_NOT_FOUND');
  }

  const payload = JSON.stringify({
    ...cost,
    workshop_schema: validSchema,
    job_id: Number(jobId),
    formula_version: cost.formula_version || FORMULA_VERSION,
  });

  const upsertSql = `
    INSERT INTO ${s}.job_costs
      (job_id, labour_cost, material_cost, oil_cost, general_cost, external_cost, other_cost,
       total_cost, snapshot_at, snapshot_json, updated_at, formula_version)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP::text, ?::jsonb, CURRENT_TIMESTAMP, ?)
    ON CONFLICT (job_id) DO UPDATE SET
      labour_cost     = EXCLUDED.labour_cost,
      material_cost   = EXCLUDED.material_cost,
      oil_cost        = EXCLUDED.oil_cost,
      general_cost    = EXCLUDED.general_cost,
      external_cost   = EXCLUDED.external_cost,
      other_cost      = EXCLUDED.other_cost,
      total_cost      = EXCLUDED.total_cost,
      snapshot_at     = EXCLUDED.snapshot_at,
      snapshot_json   = EXCLUDED.snapshot_json,
      updated_at      = CURRENT_TIMESTAMP,
      formula_version = EXCLUDED.formula_version
    RETURNING id::bigint AS id
  `;
  const params = [
    jobId,
    money.round(cost.labour_cost),
    money.round(cost.material_cost),
    money.round(cost.oil_cost),
    money.round(cost.general_cost),
    money.round(cost.external_cost),
    money.round(cost.other_cost),
    money.round(cost.total_cost),
    payload,
    cost.formula_version || FORMULA_VERSION,
  ];

  // Use a SAVEPOINT so a 42P10 pre-reconcile fallback never aborts the outer transaction
  const sp = `sp_jc_upsert_${Number(jobId) || 0}`;
  await tx.query(`SAVEPOINT ${sp}`);
  try {
    const row = await tx.get(upsertSql, params);
    await tx.query(`RELEASE SAVEPOINT ${sp}`);
    return { id: Number(row.id), mode: 'upsert' };
  } catch (err) {
    if (!err || err.code !== '42P10') {
      await tx.query(`ROLLBACK TO SAVEPOINT ${sp}`).catch(() => {});
      throw err;
    }
    await tx.query(`ROLLBACK TO SAVEPOINT ${sp}`);
  }

  // Pre-reconcile fallback (locked via job_cards FOR UPDATE): archive extra duplicates, update winner or insert
  const existing = await tx.all(`SELECT id::bigint AS id FROM ${s}.job_costs WHERE job_id = ? ORDER BY id DESC`, [jobId]);
  if (existing.length > 1) {
    const keepId = Number(existing[0].id);
    const dropIds = existing.slice(1).map((r) => Number(r.id));
    await tx.run(
      `INSERT INTO core.job_costs_dedupe_archive
         (workshop_schema, original_id, job_id, labour_cost, material_cost, oil_cost, general_cost,
          external_cost, other_cost, total_cost, snapshot_at, snapshot_json, archive_reason, plan_sha256)
       SELECT ?, id, job_id, labour_cost, material_cost, oil_cost, general_cost,
              external_cost, COALESCE(other_cost, 0), total_cost, snapshot_at, snapshot_json, 'duplicate_dedupe', ?
         FROM ${s}.job_costs
        WHERE id = ANY(?::bigint[])
       ON CONFLICT (workshop_schema, original_id) DO NOTHING`,
      [validSchema, planSha256, dropIds]
    );
    await tx.run(`DELETE FROM ${s}.job_costs WHERE id = ANY(?::bigint[])`, [dropIds]);
    await tx.run(
      `UPDATE ${s}.job_costs
          SET labour_cost = ?, material_cost = ?, oil_cost = ?, general_cost = ?,
              external_cost = ?, other_cost = ?, total_cost = ?,
              snapshot_at = CURRENT_TIMESTAMP::text, snapshot_json = ?::jsonb,
              updated_at = CURRENT_TIMESTAMP, formula_version = ?
        WHERE id = ?`,
      [
        params[1], params[2], params[3], params[4],
        params[5], params[6], params[7],
        params[8], params[9], keepId,
      ]
    );
    return { id: keepId, mode: 'locked_fallback_deduped' };
  }
  if (existing.length === 1) {
    const keepId = Number(existing[0].id);
    await tx.run(
      `UPDATE ${s}.job_costs
          SET labour_cost = ?, material_cost = ?, oil_cost = ?, general_cost = ?,
              external_cost = ?, other_cost = ?, total_cost = ?,
              snapshot_at = CURRENT_TIMESTAMP::text, snapshot_json = ?::jsonb,
              updated_at = CURRENT_TIMESTAMP, formula_version = ?
        WHERE id = ?`,
      [
        params[1], params[2], params[3], params[4],
        params[5], params[6], params[7],
        params[8], params[9], keepId,
      ]
    );
    return { id: keepId, mode: 'locked_fallback_update' };
  }
  const inserted = await tx.get(
    `INSERT INTO ${s}.job_costs
       (job_id, labour_cost, material_cost, oil_cost, general_cost, external_cost, other_cost,
        total_cost, snapshot_at, snapshot_json, updated_at, formula_version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP::text, ?::jsonb, CURRENT_TIMESTAMP, ?)
     RETURNING id::bigint AS id`,
    params
  );
  return { id: Number(inserted.id), mode: 'locked_fallback_insert' };
}

/**
 * Losslessly archive & remove `<schema>.job_costs` snapshot row(s) for a reopened / non-closed job.
 */
async function clearJobCostSnapshot(tx, schema, jobId, { reason = 'reopen_cleared', planSha256 = null, alreadyLocked = false } = {}) {
  const validSchema = assertWorkshopSchema(schema);
  const s = qSchema(validSchema);

  if (!alreadyLocked) {
    await tx.get(`SELECT id FROM ${s}.job_cards WHERE id = ? FOR UPDATE`, [jobId]);
  }

  const archived = await tx.run(
    `INSERT INTO core.job_costs_dedupe_archive
       (workshop_schema, original_id, job_id, labour_cost, material_cost, oil_cost, general_cost,
        external_cost, other_cost, total_cost, snapshot_at, snapshot_json, archive_reason, plan_sha256)
     SELECT ?, id, job_id, labour_cost, material_cost, oil_cost, general_cost,
            external_cost, COALESCE(other_cost, 0), total_cost, snapshot_at, snapshot_json, ?, ?
       FROM ${s}.job_costs
      WHERE job_id = ?
     ON CONFLICT (workshop_schema, original_id) DO NOTHING`,
    [validSchema, reason, planSha256, jobId]
  );
  const deleted = await tx.run(`DELETE FROM ${s}.job_costs WHERE job_id = ?`, [jobId]);
  return { archived: Number(archived.changes || 0), deleted: Number(deleted.changes || 0) };
}

/**
 * Collect all valid (year in 2000..2100) asset-months affected by a job card.
 */
async function vehicleMonthsForJob(tx, schema, jobId, assetId) {
  if (!assetId) return [];
  const validSchema = assertWorkshopSchema(schema);
  const s = qSchema(validSchema);
  const seen = new Map();

  const addDate = (val) => {
    const ym = extractYearMonth(val);
    if (!ym || !ym.valid) return;
    if (!seen.has(ym.ym)) {
      seen.set(ym.ym, { assetId: Number(assetId), year: ym.year, month: ym.month, ym: ym.ym });
    }
  };

  const jobRow = await tx.get(
    `SELECT TO_CHAR((requested_at AT TIME ZONE '${OPS_TIMEZONE}')::date, 'YYYY-MM-DD') AS req_day,
            TO_CHAR((COALESCE(closed_at, completed_at, requested_at) AT TIME ZONE '${OPS_TIMEZONE}')::date, 'YYYY-MM-DD') AS eff_day,
            type,
            COALESCE(other_cost, 0)::double precision AS other_cost
       FROM ${s}.job_cards WHERE id = ?`,
    [jobId]
  );
  if (jobRow) {
    if (jobRow.type === 'service') addDate(jobRow.req_day);
    if (Number(jobRow.other_cost) !== 0) addDate(jobRow.eff_day);
  }

  for (const r of await tx.all(`SELECT DISTINCT work_date AS dt FROM ${s}.job_labour WHERE job_id = ? AND work_date IS NOT NULL`, [jobId])) {
    addDate(r.dt);
  }
  for (const r of await tx.all(`SELECT DISTINCT issue_date AS dt FROM ${s}.issues WHERE job_id = ? AND issue_date IS NOT NULL AND COALESCE(voided, FALSE) = FALSE`, [jobId])) {
    addDate(r.dt);
  }
  for (const r of await tx.all(`SELECT DISTINCT txn_date AS dt FROM ${s}.stock_ledger WHERE job_id = ? AND kind = 'issue' AND txn_date IS NOT NULL AND COALESCE(voided, FALSE) = FALSE`, [jobId])) {
    addDate(r.dt);
  }
  for (const r of await tx.all(`SELECT DISTINCT txn_date AS dt FROM ${s}.general_item_txns WHERE job_id = ? AND txn_type = 'issue' AND txn_date IS NOT NULL`, [jobId])) {
    addDate(r.dt);
  }
  for (const r of await tx.all(
    `SELECT DISTINCT TO_CHAR((COALESCE(p.created_at, j.completed_at, j.requested_at) AT TIME ZONE '${OPS_TIMEZONE}')::date, 'YYYY-MM-DD') AS dt
       FROM ${s}.job_parts p
       JOIN ${s}.job_cards j ON j.id = p.job_id
      WHERE p.job_id = ? AND p.source_type = 'external'`,
    [jobId]
  )) {
    addDate(r.dt);
  }
  for (const r of await tx.all(
    `SELECT DISTINCT COALESCE(ocl.invoice_date, (ocl.created_at AT TIME ZONE '${OPS_TIMEZONE}')::date) AS dt
       FROM core.outsourcing_cost_links ocl
       JOIN core.outsourcing_requests orq ON orq.id = ocl.request_id
      WHERE orq.repair_job_id = ? AND ocl.posted_to_parent = TRUE`,
    [jobId]
  )) {
    addDate(r.dt);
  }

  return [...seen.values()].sort((a, b) => a.ym.localeCompare(b.ym));
}

function defaultIncludeFuelForSchema(schema) {
  return assertWorkshopSchema(schema) === 'cw';
}

/**
 * Compute all 11 mutually exclusive VMC buckets for `(schema, assetId, year, month)`.
 * Pure read; does not mutate DB.
 *
 * Multi-workshop fuel ownership:
 *  - Shared `core.fuel_issues` defaults to `includeFuel = true` on primary schema `'cw'`
 *    and `includeFuel = false` on secondary schemas (`mtr`, dynamic) so fuel is never
 *    duplicated into secondary workshop schemas or double-counted in fleet rollups.
 *
 * Zero double-counting invariants:
 *  - `service_cost` = SUM(`service_jobs.grand_total`) for active services.
 *  - `filter_cost`  = standalone `filter_stock_ledger` issues ONLY (excludes `[SVC#%`, `%[REVERSED]%`,
 *                     and rows mirrored from active `issues` via `source_issue_id`).
 *                     `service_filters` are NEVER counted in both `filter_cost` and `service_cost`.
 *  - `oil_cost`     = non-voided, non-service `stock_ledger` + non-voided, non-service oil-category
 *                     `issues` not mirrored in `stock_ledger`.
 *  - `parts_cost`   = non-voided, non-service, non-oil `issues` minus `issue_returns` on those same issues.
 *  - `battery_cost` / `tyre_cost` = `tyre_battery_issues` partitioned strictly by `LOWER(kind)`.
 *  - `general_cost` = `general_item_txns` (`issue`) deduped against active `issues`.
 *  - `external_cost` = posted CCOM links (non-service, workshop-scoped) + manual `job_parts(source_type='external')`.
 *  - `other_cost`   = `job_cards.other_cost` (field km + approved fabrication extra + historical adjustment).
 *  - `fuel_cost`    = non-voided `core.fuel_issues` (handling both positive & negative fuel adjustments).
 *  - `total_cost`   = exact integer-cent sum of all 11 buckets.
 */
async function computeVehicleMonth(tx, schema, assetId, year, month, opts = {}) {
  const validSchema = assertWorkshopSchema(schema);
  const includeFuel = opts.includeFuel !== undefined ? Boolean(opts.includeFuel) : defaultIncludeFuelForSchema(validSchema);
  const s = qSchema(validSchema);
  const aid = Number(assetId);
  const yr = Number(year);
  const mo = Number(month);

  if (!aid || !isValidYearMonth(yr, mo)) {
    return {
      skipped: true,
      reason: !aid ? 'invalid_asset' : 'invalid_year_month',
      workshop_schema: validSchema,
      asset_id: aid || null,
      year: yr,
      month: mo,
    };
  }

  const ym = `${String(yr).padStart(4, '0')}-${String(mo).padStart(2, '0')}`;

  // 1. Labour
  const labRow = await tx.get(
    `SELECT COALESCE(SUM(jl.amount), 0)::double precision AS v
       FROM ${s}.job_labour jl
       JOIN ${s}.job_cards j ON j.id = jl.job_id
      WHERE j.asset_id = ? AND TO_CHAR(jl.work_date, 'YYYY-MM') = ?`,
    [aid, ym]
  );
  const labourCost = money.round(labRow ? labRow.v : 0);

  // 2. Oil (non-voided, non-service stock_ledger + non-mirrored oil-category issues)
  const slOilRow = await tx.get(
    `SELECT COALESCE(SUM(ABS(sl.qty) * COALESCE(sl.unit_price, pr.unit_price, 0)), 0)::double precision AS v
       FROM ${s}.stock_ledger sl
       LEFT JOIN core.products pr ON pr.id = sl.product_id
      WHERE sl.asset_id = ?
        AND TO_CHAR(sl.txn_date, 'YYYY-MM') = ?
        AND sl.kind = 'issue'
        AND COALESCE(sl.voided, FALSE) = FALSE
        AND COALESCE(sl.consumer_type, '') <> 'service'
        AND sl.service_id IS NULL`,
    [aid, ym]
  );
  const issOilRow = await tx.get(
    `SELECT COALESCE(SUM(i.qty * COALESCE(i.unit_price, 0)), 0)::double precision AS v
       FROM ${s}.issues i
      WHERE i.asset_id = ?
        AND TO_CHAR(i.issue_date, 'YYYY-MM') = ?
        AND COALESCE(i.voided, FALSE) = FALSE
        AND i.service_id IS NULL
        AND (LOWER(COALESCE(i.category, '')) LIKE '%lubric%' OR LOWER(COALESCE(i.category, '')) LIKE '%oil%')
        AND NOT EXISTS (SELECT 1 FROM ${s}.stock_ledger sl WHERE sl.source_issue_id = i.id)`,
    [aid, ym]
  );
  const oilCost = money.add(slOilRow ? slOilRow.v : 0, issOilRow ? issOilRow.v : 0);

  // 3. Parts (non-voided, non-service, non-oil issues minus returns on those same issues)
  const partsRow = await tx.get(
    `SELECT (
       COALESCE((
         SELECT SUM(i.qty * COALESCE(i.unit_price, 0))
           FROM ${s}.issues i
          WHERE i.asset_id = ?
            AND TO_CHAR(i.issue_date, 'YYYY-MM') = ?
            AND COALESCE(i.voided, FALSE) = FALSE
            AND i.service_id IS NULL
            AND LOWER(COALESCE(i.category, '')) NOT LIKE '%lubric%'
            AND LOWER(COALESCE(i.category, '')) NOT LIKE '%oil%'
       ), 0)
       -
       COALESCE((
         SELECT SUM(r.qty * COALESCE(ir.unit_price, 0))
           FROM ${s}.issue_returns r
           JOIN ${s}.issues ir ON ir.id = r.issue_id
          WHERE ir.asset_id = ?
            AND TO_CHAR(ir.issue_date, 'YYYY-MM') = ?
            AND COALESCE(ir.voided, FALSE) = FALSE
            AND ir.service_id IS NULL
            AND LOWER(COALESCE(ir.category, '')) NOT LIKE '%lubric%'
            AND LOWER(COALESCE(ir.category, '')) NOT LIKE '%oil%'
       ), 0)
     )::double precision AS v`,
    [aid, ym, aid, ym]
  );
  const partsCost = money.round(partsRow ? partsRow.v : 0);

  // 4. Fuel (shared core.fuel_issues; handles both positive issues & negative adjustments)
  let fuelCost = 0;
  if (includeFuel) {
    const fuelRow = await tx.get(
      `SELECT COALESCE(SUM(
         CASE
           WHEN COALESCE(total_cost_cents, 0) <> 0 THEN total_cost_cents / 100.0
           WHEN COALESCE(cost_cents, 0) <> 0 THEN cost_cents / 100.0
           WHEN COALESCE(total_price, 0) <> 0 THEN total_price
           WHEN COALESCE(fuel_price_cents, price_per_litre_cents, 0) <> 0
             THEN (COALESCE(litres, 0) * COALESCE(fuel_price_cents, price_per_litre_cents)) / 100.0
           ELSE COALESCE(litres, 0) * COALESCE(unit_price, 0)
         END
       ), 0)::double precision AS v
         FROM core.fuel_issues
        WHERE asset_id = ?
          AND TO_CHAR(issue_date, 'YYYY-MM') = ?
          AND COALESCE(is_voided, voided, FALSE) = FALSE`,
      [aid, ym]
    );
    fuelCost = money.round(fuelRow ? fuelRow.v : 0);
  }

  // 5. Service jobs (includes service_filters, service_oils, service_parts, labour_charge, sundry, external_service_charge)
  const svcRow = await tx.get(
    `SELECT COALESCE(SUM(grand_total), 0)::double precision AS v
       FROM ${s}.service_jobs
      WHERE asset_id = ?
        AND TO_CHAR(service_date, 'YYYY-MM') = ?
        AND COALESCE(status, 'ACTIVE') <> 'VOIDED'
        AND voided_at IS NULL`,
    [aid, ym]
  );
  const serviceCost = money.round(svcRow ? svcRow.v : 0);

  // 6. Standalone Filters ONLY (excludes [SVC#%] service mirrors, [REVERSED], and active issue mirrors)
  const filtRow = await tx.get(
    `SELECT COALESCE(SUM(ABS(fsl.qty) * COALESCE(fsl.unit_price, fs.unit_cost, 0)), 0)::double precision AS v
       FROM ${s}.filter_stock_ledger fsl
       LEFT JOIN ${s}.filter_stock fs ON fs.id = fsl.filter_id
      WHERE fsl.asset_id = ?
        AND TO_CHAR(fsl.txn_date, 'YYYY-MM') = ?
        AND fsl.kind = 'issue'
        AND COALESCE(fsl.note, '') NOT LIKE '[SVC#%'
        AND COALESCE(fsl.note, '') NOT LIKE '%[REVERSED]%'
        AND (fsl.source_issue_id IS NULL OR NOT EXISTS (
          SELECT 1 FROM ${s}.issues i
           WHERE i.id = fsl.source_issue_id AND COALESCE(i.voided, FALSE) = FALSE
        ))`,
    [aid, ym]
  );
  const filterCost = money.round(filtRow ? filtRow.v : 0);

  // 7 & 8. Batteries & Tyres (mutually exclusive by kind)
  const tbRow = await tx.get(
    `SELECT
       COALESCE(SUM(qty * COALESCE(unit_price, 0)) FILTER (WHERE LOWER(kind) = 'battery'), 0)::double precision AS bat_v,
       COALESCE(SUM(qty * COALESCE(unit_price, 0)) FILTER (WHERE LOWER(kind) = 'tyre'), 0)::double precision AS tyre_v
       FROM ${s}.tyre_battery_issues
      WHERE asset_id = ?
        AND TO_CHAR(issue_date, 'YYYY-MM') = ?`,
    [aid, ym]
  );
  const batteryCost = money.round(tbRow ? tbRow.bat_v : 0);
  const tyreCost = money.round(tbRow ? tbRow.tyre_v : 0);

  // 9. General items (deduplicated against active issues)
  const genRow = await tx.get(
    `SELECT COALESCE(SUM(ABS(g.qty) * CASE WHEN COALESCE(g.unit_price, 0) > 0 THEN g.unit_price ELSE COALESCE(si.unit_cost, 0) END), 0)::double precision AS v
       FROM ${s}.general_item_txns g
       LEFT JOIN ${s}.store_items si ON si.id = g.store_item_id
      WHERE g.asset_id = ?
        AND TO_CHAR(g.txn_date, 'YYYY-MM') = ?
        AND g.txn_type = 'issue'
        AND (g.source_issue_id IS NULL OR NOT EXISTS (
          SELECT 1 FROM ${s}.issues i
           WHERE i.id = g.source_issue_id AND COALESCE(i.voided, FALSE) = FALSE
        ))`,
    [aid, ym]
  );
  const generalCost = money.round(genRow ? genRow.v : 0);

  // 10. External / Outsourcing (posted CCOM non-service + manual external job_parts not backed by issues)
  const ccomScope = await resolveCcomWorkshopScope(tx, validSchema, null);
  const ccomRow = await tx.get(
    `SELECT COALESCE(SUM(ocl.amount), 0)::double precision AS v
       FROM core.outsourcing_cost_links ocl
       JOIN core.outsourcing_requests orq ON orq.id = ocl.request_id
       LEFT JOIN ${s}.job_cards j ON j.id = orq.repair_job_id
      WHERE ocl.posted_to_parent = TRUE
        AND orq.service_record_id IS NULL
        AND ${ccomScope.clause}
        AND COALESCE(orq.asset_id, j.asset_id) = ?
        AND TO_CHAR(COALESCE(ocl.invoice_date, (ocl.created_at AT TIME ZONE '${OPS_TIMEZONE}')::date), 'YYYY-MM') = ?`,
    [...ccomScope.params, aid, ym]
  );
  const extPartRow = await tx.get(
    `SELECT COALESCE(SUM(p.qty * COALESCE(p.unit_price, 0)), 0)::double precision AS v
       FROM ${s}.job_parts p
       JOIN ${s}.job_cards j ON j.id = p.job_id
      WHERE j.asset_id = ?
        AND p.source_type = 'external'
        AND p.unit_price IS NOT NULL
        AND TO_CHAR((COALESCE(p.created_at, j.completed_at, j.requested_at) AT TIME ZONE '${OPS_TIMEZONE}')::date, 'YYYY-MM') = ?`,
    [aid, ym]
  );
  const externalCost = money.add(ccomRow ? ccomRow.v : 0, extPartRow ? extPartRow.v : 0);

  // 11. Other job costs (field km + fabrication overhead/adjustments + historical recorded_cost delta)
  const otherRow = await tx.get(
    `SELECT COALESCE(SUM(COALESCE(j.other_cost, 0)), 0)::double precision AS v
       FROM ${s}.job_cards j
      WHERE j.asset_id = ?
        AND COALESCE(j.other_cost, 0) <> 0
        AND TO_CHAR((COALESCE(j.closed_at, j.completed_at, j.requested_at) AT TIME ZONE '${OPS_TIMEZONE}')::date, 'YYYY-MM') = ?`,
    [aid, ym]
  );
  const otherCost = money.round(otherRow ? otherRow.v : 0);

  const buckets = {
    workshop_schema: validSchema,
    asset_id: aid,
    year: yr,
    month: mo,
    ym,
    fuel_cost: fuelCost,
    oil_cost: oilCost,
    filter_cost: filterCost,
    battery_cost: batteryCost,
    parts_cost: partsCost,
    labour_cost: labourCost,
    service_cost: serviceCost,
    tyre_cost: tyreCost,
    external_cost: externalCost,
    general_cost: generalCost,
    other_cost: otherCost,
  };
  buckets.total_cost = sumVmcBuckets(buckets);
  return buckets;
}

/**
 * Atomically recompute and upsert `<schema>.vehicle_monthly_costs` for `(assetId, year, month)`.
 * Quarantines/skips invalid years (`year < 2000 || year > 2100`).
 */
async function recalcVehicleMonth(tx, schema, assetId, year, month, opts = {}) {
  const validSchema = assertWorkshopSchema(schema);
  const s = qSchema(validSchema);
  const includeFuel = opts.includeFuel !== undefined ? Boolean(opts.includeFuel) : defaultIncludeFuelForSchema(validSchema);
  const computed = await computeVehicleMonth(tx, validSchema, assetId, year, month, { includeFuel });
  if (computed.skipped) return computed;

  const hasAnyNonZero = VMC_BUCKETS.some((k) => money.toCents(computed[k]) !== 0);
  const existing = await tx.get(
    `SELECT id::bigint AS id FROM ${s}.vehicle_monthly_costs WHERE asset_id = ? AND year = ? AND month = ? LIMIT 1`,
    [computed.asset_id, computed.year, computed.month]
  );
  if (!existing && !hasAnyNonZero) {
    return { ...computed, persisted: false };
  }

  const row = await tx.get(
    `INSERT INTO ${s}.vehicle_monthly_costs
       (asset_id, year, month,
        fuel_cost, oil_cost, filter_cost, battery_cost, parts_cost, labour_cost,
        service_cost, tyre_cost, external_cost, general_cost, other_cost,
        total_cost, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT (asset_id, year, month) DO UPDATE SET
       fuel_cost     = EXCLUDED.fuel_cost,
       oil_cost      = EXCLUDED.oil_cost,
       filter_cost   = EXCLUDED.filter_cost,
       battery_cost  = EXCLUDED.battery_cost,
       parts_cost    = EXCLUDED.parts_cost,
       labour_cost   = EXCLUDED.labour_cost,
       service_cost  = EXCLUDED.service_cost,
       tyre_cost     = EXCLUDED.tyre_cost,
       external_cost = EXCLUDED.external_cost,
       general_cost  = EXCLUDED.general_cost,
       other_cost    = EXCLUDED.other_cost,
       total_cost    = EXCLUDED.total_cost,
       updated_at    = CURRENT_TIMESTAMP
     RETURNING id::bigint AS id`,
    [
      computed.asset_id,
      computed.year,
      computed.month,
      computed.fuel_cost,
      computed.oil_cost,
      computed.filter_cost,
      computed.battery_cost,
      computed.parts_cost,
      computed.labour_cost,
      computed.service_cost,
      computed.tyre_cost,
      computed.external_cost,
      computed.general_cost,
      computed.other_cost,
      computed.total_cost,
    ]
  );

  return { ...computed, id: Number(row.id), persisted: true };
}

/**
 * Atomically recompute and persist a job card's labour, totals, CLOSED snapshot (via ON CONFLICT),
 * and affected `vehicle_monthly_costs` rows under a `job_cards FOR UPDATE` lock.
 */
async function syncJobCost(dbOrTx, schema, jobId, opts = {}) {
  const validSchema = assertWorkshopSchema(schema);
  const s = qSchema(validSchema);
  const {
    inExistingTx = false,
    skipSnapshotSync = false,
    clearNonClosedSnapshot = false,
    clearReason = 'reopen_cleared',
    skipVmcSync = false,
    preserveJobLabour = false,
    includeFuel,
    planSha256 = null,
  } = opts;
  const effIncludeFuel = includeFuel !== undefined ? Boolean(includeFuel) : defaultIncludeFuelForSchema(validSchema);

  const runInside = async (tx) => {
    const job = await tx.get(
      `SELECT id::bigint AS id, asset_id::bigint AS asset_id, status,
              requested_at, completed_at, closed_at, COALESCE(other_cost, 0)::double precision AS prev_other_cost
         FROM ${s}.job_cards
        WHERE id = ?
        FOR UPDATE`,
      [jobId]
    );
    if (!job) throw httpError(404, `Job #${jobId} not found in schema ${validSchema}`, 'JOB_NOT_FOUND');

    const prevMonths = job.asset_id ? await vehicleMonthsForJob(tx, validSchema, jobId, job.asset_id) : [];

    const cost = await computeJobCost(tx, validSchema, jobId, { preserveJobLabour });

    // 1. Rebuild job_labour atomically inside lock (unless caller preserved existing job_labour rows)
    if (!preserveJobLabour) {
      await tx.run(`DELETE FROM ${s}.job_labour WHERE job_id = ?`, [jobId]);
      for (const l of cost.labourLines) {
        await tx.run(
          `INSERT INTO ${s}.job_labour (job_id, mechanic, hours, rate, amount, work_date)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [jobId, l.mechanic, l.hours, l.rate, l.amount, l.work_date]
        );
      }
    }

    // 2. Update job_cards denormalized totals
    await tx.run(
      `UPDATE ${s}.job_cards
          SET labour_cost = ?, material_cost = ?, oil_cost = ?, general_cost = ?,
              external_cost = ?, other_cost = ?, total_cost = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?`,
      [
        cost.labour_cost,
        cost.material_cost,
        cost.oil_cost,
        cost.general_cost,
        cost.external_cost,
        cost.other_cost,
        cost.total_cost,
        jobId,
      ]
    );

    // 3. Synchronize CLOSED snapshot atomically (or clear non-closed stale snapshot if requested)
    let snapshotResult = null;
    if (!skipSnapshotSync && job.status === 'CLOSED') {
      snapshotResult = await persistJobCostSnapshot(tx, validSchema, jobId, cost, {
        alreadyLocked: true,
        planSha256,
      });
    } else if (clearNonClosedSnapshot && job.status !== 'CLOSED') {
      snapshotResult = await clearJobCostSnapshot(tx, validSchema, jobId, {
        reason: clearReason,
        planSha256,
        alreadyLocked: true,
      });
    }

    // 4. Recompute all affected vehicle_monthly_costs months
    const refreshedVmc = [];
    if (!skipVmcSync && job.asset_id) {
      const nextMonths = await vehicleMonthsForJob(tx, validSchema, jobId, job.asset_id);
      const merged = new Map();
      for (const m of [...prevMonths, ...nextMonths]) merged.set(m.ym, m);
      for (const m of merged.values()) {
        const res = await recalcVehicleMonth(tx, validSchema, m.assetId, m.year, m.month, { includeFuel: effIncludeFuel });
        if (!res.skipped) refreshedVmc.push(res.ym);
      }
    }

    return {
      ...cost,
      status: job.status,
      snapshot: snapshotResult,
      refreshed_vmc_months: refreshedVmc,
    };
  };

  if (!inExistingTx && typeof dbOrTx.withTransaction === 'function') {
    return dbOrTx.withTransaction(runInside);
  }
  return runInside(dbOrTx);
}

/**
 * Rebuild `<schema>.job_labour` and sync all jobs touched in one YYYY-MM month
 * using CanonicalCostingService (replaces legacy partial month labour sync).
 */
async function syncMonthLabour(dbOrTx, schema, ym, { inExistingTx = false } = {}) {
  const validSchema = assertWorkshopSchema(schema);
  const s = qSchema(validSchema);
  if (!ym || !/^\d{4}-\d{2}$/.test(String(ym).slice(0, 7))) {
    return { ym: String(ym || ''), rows_inserted: 0, jobs_refreshed: 0 };
  }
  const monthKey = String(ym).slice(0, 7);

  const runInside = async (tx) => {
    const [oldJobs, dwJobs] = await Promise.all([
      tx.all(
        `SELECT DISTINCT job_id::bigint AS job_id
           FROM ${s}.job_labour
          WHERE TO_CHAR(work_date, 'YYYY-MM') = ? AND job_id IS NOT NULL`,
        [monthKey]
      ),
      tx.all(
        `SELECT DISTINCT job_id::bigint AS job_id
           FROM ${s}.job_daily_work
          WHERE TO_CHAR(work_date, 'YYYY-MM') = ?
            AND COALESCE(is_external, FALSE) = FALSE
            AND job_id IS NOT NULL`,
        [monthKey]
      ),
    ]);
    const jobIds = [...new Set([...oldJobs, ...dwJobs].map((r) => Number(r.job_id)).filter((n) => n > 0))].sort((a, b) => a - b);
    let rowsInserted = 0;
    for (const jid of jobIds) {
      const synced = await syncJobCost(tx, validSchema, jid, { inExistingTx: true });
      rowsInserted += (synced.labourLines || []).filter((l) => String(l.work_date || '').slice(0, 7) === monthKey).length;
    }
    return { ym: monthKey, rows_inserted: rowsInserted, jobs_refreshed: jobIds.length };
  };

  if (!inExistingTx && typeof dbOrTx.withTransaction === 'function') {
    return dbOrTx.withTransaction(runInside);
  }
  return runInside(dbOrTx);
}

/**
 * Multi-workshop reader for `vehicle_monthly_costs`.
 * When merging multiple schemas (`schemas: 'all'`), `fuel_cost` (sourced from shared
 * `core.fuel_issues`) is deduplicated per `(asset_id, year, month)` so fuel is never
 * double-counted across workshops.
 */
async function getVehicleMonthlyCosts(db, opts = {}) {
  const {
    schemas = 'all',
    assetId = null,
    year = null,
    month = null,
    fromYm = null,
    toYm = null,
  } = opts;
  const targetSchemas = await resolveTargetSchemas(db, schemas);
  const perSchemaRows = [];

  for (const schema of targetSchemas) {
    const s = qSchema(schema);
    const where = [];
    const params = [];
    if (assetId != null) { where.push('asset_id = ?'); params.push(Number(assetId)); }
    if (year != null) { where.push('year = ?'); params.push(Number(year)); }
    if (month != null) { where.push('month = ?'); params.push(Number(month)); }
    if (fromYm) { where.push(`(year * 100 + month) >= ?`); params.push(Number(fromYm.replace('-', ''))); }
    if (toYm) { where.push(`(year * 100 + month) <= ?`); params.push(Number(toYm.replace('-', ''))); }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const rows = await db.all(
      `SELECT asset_id::bigint AS asset_id, year::int AS year, month::int AS month,
              COALESCE(fuel_cost, 0)::double precision AS fuel_cost,
              COALESCE(oil_cost, 0)::double precision AS oil_cost,
              COALESCE(filter_cost, 0)::double precision AS filter_cost,
              COALESCE(battery_cost, 0)::double precision AS battery_cost,
              COALESCE(parts_cost, 0)::double precision AS parts_cost,
              COALESCE(labour_cost, 0)::double precision AS labour_cost,
              COALESCE(service_cost, 0)::double precision AS service_cost,
              COALESCE(tyre_cost, 0)::double precision AS tyre_cost,
              COALESCE(external_cost, 0)::double precision AS external_cost,
              COALESCE(general_cost, 0)::double precision AS general_cost,
              COALESCE(other_cost, 0)::double precision AS other_cost,
              COALESCE(total_cost, 0)::double precision AS total_cost
         FROM ${s}.vehicle_monthly_costs
         ${whereSql}
        ORDER BY year ASC, month ASC, asset_id ASC`,
      params
    );

    for (const r of rows) {
      perSchemaRows.push({
        workshop_schema: schema,
        asset_id: Number(r.asset_id),
        year: Number(r.year),
        month: Number(r.month),
        ym: `${String(r.year).padStart(4, '0')}-${String(r.month).padStart(2, '0')}`,
        fuel_cost: money.round(r.fuel_cost),
        oil_cost: money.round(r.oil_cost),
        filter_cost: money.round(r.filter_cost),
        battery_cost: money.round(r.battery_cost),
        parts_cost: money.round(r.parts_cost),
        labour_cost: money.round(r.labour_cost),
        service_cost: money.round(r.service_cost),
        tyre_cost: money.round(r.tyre_cost),
        external_cost: money.round(r.external_cost),
        general_cost: money.round(r.general_cost),
        other_cost: money.round(r.other_cost),
        total_cost: money.round(r.total_cost),
      });
    }
  }

  if (targetSchemas.length <= 1) {
    return {
      costing_source: 'canonical',
      formula_version: FORMULA_VERSION,
      schemas: targetSchemas,
      rows: perSchemaRows,
    };
  }

  // Merge across multiple workshop schemas per (asset_id, year, month) with deduplicated fuel_cost
  const merged = new Map();
  for (const r of perSchemaRows) {
    const key = `${r.asset_id}:${r.year}:${r.month}`;
    let acc = merged.get(key);
    if (!acc) {
      acc = {
        asset_id: r.asset_id,
        year: r.year,
        month: r.month,
        ym: r.ym,
        schemas: [],
        fuel_cost: 0,
        oil_cost: 0,
        filter_cost: 0,
        battery_cost: 0,
        parts_cost: 0,
        labour_cost: 0,
        service_cost: 0,
        tyre_cost: 0,
        external_cost: 0,
        general_cost: 0,
        other_cost: 0,
        total_cost: 0,
      };
      merged.set(key, acc);
    }
    acc.schemas.push(r.workshop_schema);
    // Shared core.fuel_issues must not be double-counted across workshop schemas
    if (money.toCents(r.fuel_cost) !== 0 && money.toCents(acc.fuel_cost) === 0) {
      acc.fuel_cost = r.fuel_cost;
    }
    for (const b of VMC_BUCKETS) {
      if (b === 'fuel_cost') continue;
      acc[b] = money.add(acc[b], r[b]);
    }
    acc.total_cost = sumVmcBuckets(acc);
  }

  const mergedRows = [...merged.values()].sort((a, b) =>
    (a.year - b.year) || (a.month - b.month) || (a.asset_id - b.asset_id)
  );
  return {
    costing_source: 'canonical',
    formula_version: FORMULA_VERSION,
    schemas: targetSchemas,
    rows: mergedRows,
  };
}

/**
 * Multi-workshop fleet & per-asset period summary built from canonical VMC.
 */
async function getFleetPeriodCosts(db, opts = {}) {
  const { schemas = 'all', fromYm = null, toYm = null, assetId = null } = opts;
  const vmc = await getVehicleMonthlyCosts(db, { schemas, fromYm, toYm, assetId });

  const totals = {
    fuel_cost: 0,
    oil_cost: 0,
    filter_cost: 0,
    battery_cost: 0,
    parts_cost: 0,
    labour_cost: 0,
    service_cost: 0,
    tyre_cost: 0,
    external_cost: 0,
    general_cost: 0,
    other_cost: 0,
    total_cost: 0,
  };
  const byAsset = new Map();

  for (const r of vmc.rows) {
    let a = byAsset.get(r.asset_id);
    if (!a) {
      a = {
        asset_id: r.asset_id,
        months: 0,
        fuel_cost: 0,
        oil_cost: 0,
        filter_cost: 0,
        battery_cost: 0,
        parts_cost: 0,
        labour_cost: 0,
        service_cost: 0,
        tyre_cost: 0,
        external_cost: 0,
        general_cost: 0,
        other_cost: 0,
        total_cost: 0,
      };
      byAsset.set(r.asset_id, a);
    }
    a.months++;
    for (const b of VMC_BUCKETS) {
      a[b] = money.add(a[b], r[b]);
      totals[b] = money.add(totals[b], r[b]);
    }
    a.total_cost = sumVmcBuckets(a);
  }
  totals.total_cost = sumVmcBuckets(totals);

  return {
    costing_source: 'canonical',
    formula_version: FORMULA_VERSION,
    schemas: vmc.schemas,
    fromYm,
    toYm,
    totals,
    byAsset,
    rows: vmc.rows,
  };
}

module.exports = {
  FORMULA_VERSION,
  VALID_YEAR_MIN,
  VALID_YEAR_MAX,
  VMC_BUCKETS,
  isCanonicalCostingEnabled,
  isValidCostYear,
  isValidYearMonth,
  extractYearMonth,
  assertWorkshopSchema,
  defaultIncludeFuelForSchema,
  resolveTargetSchemas,
  historicalTotal,
  sumVmcBuckets,
  isLubricantName,
  resolveMechanicName,
  labourRateFor,
  productPriceOn,
  fabricationCostExtra,
  computeJobCost,
  getJobCost,
  persistJobCostSnapshot,
  clearJobCostSnapshot,
  vehicleMonthsForJob,
  computeVehicleMonth,
  recalcVehicleMonth,
  syncJobCost,
  syncMonthLabour,
  getVehicleMonthlyCosts,
  getFleetPeriodCosts,
};
