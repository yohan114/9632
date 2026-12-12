'use strict';

// ===========================================================================
// The Costing Engine (brief §7).
//   labour_cost   = Σ (daily_work.hours × labour_rate(mechanic, on job date))
//   material_cost = Σ (job_parts grn/issue: qty × unit_price)  — lubricants excluded, see below
//   oil_cost      = Σ (oil ledger issues to this job: qty × price on date)
//                 + Σ (job_parts that ARE lubricants: qty × unit_price)
//   general_cost  = Σ (general items issued to this job: qty × price)
//   external_cost = Σ (daily_work.external_value) + Σ (job_parts external repair)
//   field cost    = km driven by the field vehicle × the rate per km then (Stage 6, src/lib/field.js),
//                   stored inside other_cost so every place that adds the columns up still agrees
//   TOTAL_COST    = labour + material + oil + general + external + field
//
// Prices use the value effective on the transaction/job date (price history).
// Unpriced lines contribute 0 AND block closure (the §6 gate).
// A frozen snapshot is written on CLOSE so historical costs never shift.
// ===========================================================================

const get = (...args) => require('../db').get(...args);
const all = (...args) => require('../db').all(...args);
const run = (...args) => require('../db').run(...args);
const tx = (...args) => require('../db').tx(...args);
const mechanics = require('./mechanics');
const lubricants = require('./lubricants');
const money = require('./money');

/** Hourly rate effective for a mechanic on a given date (via the name resolver). */
function labourRateFor(mechanic, onDate) {
  if (!mechanic) return null;
  // Resolve any raw spelling to the canonical mechanic name (read-only).
  const name = mechanics.resolveMechanicName(mechanic);
  const row = get(
    `SELECT rate FROM labour_rates
      WHERE mechanic = ? AND effective_from <= ?
      ORDER BY effective_from DESC, id DESC LIMIT 1`,
    name,
    onDate || todayISO()
  );
  if (row) return row.rate;
  // fall back to the most recent rate regardless of date
  const any = get('SELECT rate FROM labour_rates WHERE mechanic = ? ORDER BY effective_from DESC, id DESC LIMIT 1', name);
  return any ? any.rate : null;
}

/** Unit price of a product effective on a date (price history, else latest). */
function productPriceOn(productId, onDate) {
  const row = get(
    `SELECT unit_price FROM product_prices
      WHERE product_id = ? AND effective_from <= ?
      ORDER BY effective_from DESC, id DESC LIMIT 1`,
    productId,
    onDate || todayISO()
  );
  if (row) return row.unit_price;
  const p = get('SELECT unit_price FROM products WHERE id = ?', productId);
  return p ? p.unit_price : null;
}

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Compute the five cost components for a job from the authoritative source
 * tables. Each source contributes to exactly one bucket (no double counting).
 */
function computeJobCost(jobId) {
  const job = get('SELECT * FROM job_cards WHERE id = ?', jobId);
  if (!job) { const e = new Error('Job not found'); e.status = 404; throw e; }
  const jobDate = (job.requested_at || todayISO()).slice(0, 10);

  // --- labour ---
  // Two models: SERVICE jobs carry a flat recorded labour amount (not hours×rate);
  // REPAIRS cost hourly. For repairs, each named mechanic in a crew is charged the
  // FULL hours at their own rate (owner's rule: 2 mechanics × 8h = 8h×r1 + 8h×r2),
  // so a crew of N summed over (row.hours × rate) yields hours × Σ(crew rates).
  const labourLines = [];
  let labourCents = 0;
  if (job.type === 'service') {
    labourCents = money.toCents(job.flat_labour != null ? job.flat_labour : 0);
    if (job.flat_labour != null) {
      labourLines.push({ mechanic: '(service flat charge)', hours: 0, rate: null, amount: job.flat_labour, work_date: jobDate, flat: true });
    }
  } else {
    // A daily-work entry may name a crew ("Buddhika, Krishna"); each named mechanic
    // is charged the FULL hours at their own rate (owner's rule, matches Daily Work view).
    for (const w of all('SELECT * FROM job_daily_work WHERE job_id = ? AND is_external = 0', jobId)) {
      const wd = (w.work_date || jobDate).slice(0, 10);
      const hrs = w.hours || 0;
      const names = mechanics.splitMechanics(w.mechanic);
      if (!names.length) { labourLines.push({ mechanic: w.mechanic, hours: hrs, rate: null, amount: 0, work_date: w.work_date }); continue; }
      for (const nm of names) {
        const rate = labourRateFor(nm, wd);
        const amount = rate != null ? money.multiply(hrs, rate) : 0;
        labourCents += money.toCents(amount);
        // Stage 6: travel to a field job is labour like any hour, marked so it can be shown apart.
        labourLines.push({ mechanic: nm, hours: hrs, rate, amount, work_date: w.work_date, travel: !!w.travel });
      }
    }
  }

  // --- material (ALL job_parts: grn/issue/general + external-REPAIR charges) ---
  // Owner (2026-07-27): an external REPAIR charge (job_parts is_external_repair / source 'external')
  // IS a real job cost and MUST count — it is distinct from the external WORK value below (the
  // owner's personally-tracked "external cost of our job"), which stays excluded. So every job_part
  // is summed here, including external-repair lines.
  let materialCents = 0;
  let outsideCents = 0; // the outside-repair charges inside material, shown apart on Ready to close
  // A LUBRICANT is oil cost wherever it was written down. Since the Oil section's own
  // Issue/Top-up was retired, a drum handed over on a job arrives here as a job_part like any
  // other part — so oil cost has to follow the ITEM, not the book it was recorded in, or the
  // Oil column would empty out into Material as the storekeeper moves to the Stores screen.
  // These lines are added to `oil` below instead; the total is unchanged either way.
  const lubeParts = [];
  // Includes stock issues booked to this job: POST /issues materialises each as a
  // source_type='issue' job_part (mirroring migrate/09), so they are already summed here
  // exactly once. (Counting the issues table again would double them.)
  for (const p of all(`SELECT * FROM job_parts WHERE job_id = ?`, jobId)) {
    if (p.unit_price == null) continue;
    if (lubricants.isLubricant(p.description, (p.created_at || jobDate || '').slice(0, 10))) { lubeParts.push(p); continue; }
    const amountCents = money.toCents(money.multiply(p.qty || 0, p.unit_price));
    materialCents += amountCents;
    if (p.is_external_repair || p.source_type === 'external') outsideCents += amountCents;
  }

  // --- oil (stock ledger issues to this job, plus lubricants issued through Stores) ---
  let oilCents = 0;
  for (const p of lubeParts) oilCents += money.toCents(money.multiply(p.qty || 0, p.unit_price));
  for (const l of all(`SELECT * FROM stock_ledger WHERE job_id = ? AND kind = 'issue'`, jobId)) {
    const qty = Math.abs(l.qty || 0);
    const price = l.unit_price != null ? l.unit_price : productPriceOn(l.product_id, (l.txn_date || jobDate).slice(0, 10));
    if (price != null) oilCents += money.toCents(money.multiply(qty, price));
  }

  // --- general (general item issues to this job) ---
  let generalCents = 0;
  for (const g of all(`
    SELECT t.*, si.unit_cost
      FROM general_item_txns t
      LEFT JOIN store_items si ON si.id = t.store_item_id
     WHERE t.job_id = ? AND t.txn_type = 'issue'
       AND (t.source_issue_id IS NULL OR NOT EXISTS (
         SELECT 1 FROM job_parts jp WHERE jp.source_type = 'issue' AND jp.source_id = t.source_issue_id
       ))
  `, jobId)) {
    const price = (g.unit_price != null && g.unit_price > 0) ? g.unit_price : (g.unit_cost || 0);
    generalCents += money.toCents(money.multiply(Math.abs(g.qty || 0), price));
  }

  // External WORK values are intentionally excluded; external REPAIR charges are in material.
  // --- field transport (Stage 6): km × the rate per km in force when they were entered ---
  const field = job.field && job.field_km > 0 && job.field_km_rate != null ? money.multiply(job.field_km, job.field_km_rate) : 0;
  const travel = labourLines.filter((l) => l.travel);

  // --- posted CCOM outsourcing invoices (vendor invoices linked via outsourcing_cost_links) ---
  let ccomCost = 0;
  try {
    const ccomRow = get(
      `SELECT COALESCE(SUM(ocl.amount), 0) AS ccom_cost
         FROM outsourcing_cost_links ocl
         JOIN outsourcing_requests orq ON orq.id = ocl.request_id
        WHERE orq.repair_job_id = ? AND ocl.posted_to_parent = 1`,
      jobId
    );
    ccomCost = Number(ccomRow && ccomRow.ccom_cost) || 0;
  } catch (_) {}

  // The external WORK value is deliberately EXCLUDED (owner's personal value): not added to the total.
  // External REPAIR charges sit inside material; posted CCOM outsourcing invoices sit inside external_cost.
  const labour = money.fromCents(labourCents);
  const material = money.fromCents(materialCents);
  const outside = money.fromCents(outsideCents);
  const oil = money.fromCents(oilCents);
  const general = money.fromCents(generalCents);
  const total = money.add(labour, material, oil, general, field, ccomCost);
  return {
    labour_cost: labour,
    material_cost: material,
    outside_cost: outside,
    oil_cost: oil,
    general_cost: general,
    external_cost: round2(ccomCost),
    field_cost: field,
    // Hours of the travel LINES (a crew of two travelling 2 h is 2 h on the road, charged twice).
    travel_hours: round2((get('SELECT COALESCE(SUM(hours),0) h FROM job_daily_work WHERE job_id = ? AND travel = 1 AND is_external = 0', jobId) || {}).h),
    travel_cost: money.fromCents(travel.reduce((sum, line) => sum + money.toCents(line.amount || 0), 0)),
    total_cost: round2(total),
    labourLines,
  };
}

/** Read-only reconciled cost view: computed components + the recorded-aware total
 *  and balancing other_cost that refreshJobTotals persists — without writing. Use
 *  this wherever a cost breakdown is shown so the displayed columns sum to the
 *  same total that is stored on the card. */
function fabricationCostExtra(jobId) {
  try {
    const job = get('SELECT type FROM job_cards WHERE id = ?', jobId);
    if (!job || job.type !== 'fabrication') return 0;
    const sheet = get("SELECT id, overhead_percentage FROM fabrication_costing_sheets WHERE job_id = ? AND status = 'approved'", jobId);
    if (!sheet) return 0;
    const adj = get("SELECT COALESCE(SUM(amount), 0) AS total FROM fabrication_costing_adjustments WHERE sheet_id = ?", sheet.id);
    const adjTotal = adj ? adj.total : 0;
    const c = computeJobCost(jobId);
    const subtotal = c.total_cost + adjTotal;
    const overhead = round2(subtotal * ((sheet.overhead_percentage || 0) / 100));
    return round2(adjTotal + overhead);
  } catch (e) {
    return 0;
  }
}

function reconciledCost(jobId) {
  const c = computeJobCost(jobId);
  const job = get('SELECT is_historical, recorded_cost, total_cost FROM job_cards WHERE id = ?', jobId);
  let total = historicalTotal(job, c.total_cost);
  const fabExtra = fabricationCostExtra(jobId);
  if (fabExtra > 0) total = round2(total + fabExtra);
  // other_cost carries the field transport (Stage 6) as well as any gap to a recorded total and approved fabrication extra.
  c.other_cost = round2(total - (c.total_cost - c.field_cost));
  c.total_cost = total;
  return c;
}

// Total to store for a job.
//   • Live jobs → the freshly computed component total.
//   • Historical jobs with a real recorded_cost (>0) → that imported/agreed total, frozen.
//   • Historical jobs with recorded_cost 0/NULL → the RECONSTRUCTED component total
//     (labour from the daily programme + parts + oil + general). Trusting the reconstruction is
//     deliberate (owner rule): daily-programme updates must actually drive the total, up or down.
//     We only fall back to the imported total_cost when there is nothing reconstructable
//     (computed 0), so a sparse c_job import never reads Rs 0.
function historicalTotal(job, computedTotal) {
  if (!job || !job.is_historical) return computedTotal;
  if (job.recorded_cost != null && job.recorded_cost > 0) return job.recorded_cost;
  return computedTotal > 0 ? computedTotal : (job.total_cost || 0);
}

/**
 * Closure gate (brief §6): a card may close only when EVERY consumed line is
 * fully documented and priced. Returns { ready, missing:[...], items:[...] }.
 * `missing` is the words; `items` the same things with their kind (see MISSING_KINDS), so a list
 * can group them and link each group to where it is fixed.
 */
const MISSING_KINDS = ['received', 'shelf', 'part_price', 'oil_price', 'general_price', 'service_labour', 'labour_rate', 'outside_value', 'no_work'];
function closureReadiness(jobId) {
  const items = [];
  const add = (text, kind) => items.push({ kind, text });
  const job = get('SELECT type, flat_labour, is_historical FROM job_cards WHERE id = ?', jobId);

  // every requested part has a GRN (MRN lines fully received, or cancelled / shortage settled)
  for (const l of all(
    `SELECT ml.*, m.mrn_no FROM mrn_lines ml JOIN mrn m ON m.id = ml.mrn_id WHERE m.job_id = ?`,
    jobId
  )) {
    if (l.is_cancelled) continue;

    let shortageSettled = false;
    try {
      const disc = get('SELECT status FROM delivery_discrepancies WHERE mrn_line_id = ? ORDER BY id DESC LIMIT 1', l.id);
      if (disc && ['resolved', 'written_off'].includes(disc.status)) shortageSettled = true;
    } catch {
      // table may not exist in lightweight mocks
    }

    const fulfilled = (l.qty_received || 0) >= (l.qty || 0) ||
      (shortageSettled && ((l.qty_received || 0) + (l.qty_short || 0)) >= (l.qty || 0));

    if (!fulfilled) {
      add(`MRN ${l.mrn_no}: "${l.description}" received ${l.qty_received || 0}/${l.qty} — awaiting GRN`, 'received');
    }
  }

  // open delivery shortages on linked MRNs
  try {
    const openDiscs = all(`
      SELECT d.id, d.item_description, d.qty_short, d.status, m.mrn_no
        FROM delivery_discrepancies d
        JOIN mrn m ON m.id = d.mrn_id
       WHERE m.job_id = ? AND d.status IN ('open', 'investigating')
    `, jobId);
    for (const d of openDiscs) {
      add(`Delivery shortage on MRN ${d.mrn_no || '—'}: "${d.item_description}" (${d.qty_short} short, status: ${d.status})`, 'received');
    }
  } catch {
    // graceful fallback
  }

  // every delivered shelf part must be issued to the job (or accounted for)
  for (const g of all(`
    SELECT g.id, g.description, (g.qty - COALESCE((SELECT SUM(i.qty) FROM issues i WHERE i.grn_id = g.id), 0)) AS unissued, m.mrn_no
      FROM grn g
      JOIN mrn m ON m.id = g.mrn_id
     WHERE m.job_id = ?
       AND (g.qty - COALESCE((SELECT SUM(i.qty) FROM issues i WHERE i.grn_id = g.id), 0)) > 0.001
  `, jobId)) {
    add(`Store shelf item "${g.description}" (${g.unissued} unissued from MRN ${g.mrn_no || '—'})`, 'shelf');
  }

  // every material / external part line priced
  for (const p of all('SELECT * FROM job_parts WHERE job_id = ?', jobId)) {
    if (p.unit_price == null) {
      add(`Part "${p.description || p.source_type}" awaiting price`, 'part_price');
    }
  }

  // every oil issue priced (either explicit or via price history)
  for (const l of all(`SELECT * FROM stock_ledger WHERE job_id = ? AND kind = 'issue'`, jobId)) {
    const price = l.unit_price != null ? l.unit_price : productPriceOn(l.product_id, l.txn_date);
    if (price == null) add(`Oil issue (product #${l.product_id}) awaiting price`, 'oil_price');
  }

  // every general issue priced
  for (const g of all(`SELECT * FROM general_item_txns WHERE job_id = ? AND txn_type = 'issue'`, jobId)) {
    if (g.unit_price == null) add(`General item issue #${g.id} awaiting price`, 'general_price');
  }

  // labour: services need a flat charge set; repairs need a rate per labour line
  if (job && job.type === 'service') {
    if (job.flat_labour == null) add('Service labour (flat charge) not set', 'service_labour');
  } else {
    for (const w of all('SELECT * FROM job_daily_work WHERE job_id = ? AND is_external = 0', jobId)) {
      // A cell may name a crew ("Buddhika, Krishna"); price each mechanic individually,
      // exactly as computeJobCost does — otherwise the combined string never resolves to a
      // rate and a fully-priced crew job is falsely blocked from closing.
      const names = mechanics.splitMechanics(w.mechanic);
      if (!names.length) { add(`Labour rate missing for mechanic "${w.mechanic || '(unnamed)'}"`, 'labour_rate'); continue; }
      for (const nm of names) {
        if (labourRateFor(nm, w.work_date) == null) add(`Labour rate missing for mechanic "${nm}"`, 'labour_rate');
      }
    }
  }

  // external repairs have a value
  for (const w of all('SELECT * FROM job_daily_work WHERE job_id = ? AND is_external = 1', jobId)) {
    if (w.external_value == null || w.external_value === '') {
      add(`External repair on ${w.work_date} awaiting value`, 'outside_value');
    }
  }

  // Work done is recorded (W2, while partial close is switched on). A service's work is its flat
  // labour, already required above; a repair needs at least one daily-work line. Live cards only:
  // imported history was never recorded this way and is not held to it.
  if (job && !job.is_historical && job.type !== 'service' && require('./jobstate').partialCloseEnabled()
      && !get('SELECT 1 x FROM job_daily_work WHERE job_id = ? LIMIT 1', jobId)) {
    add('No work done recorded — add the daily work', 'no_work');
  }

  return { ready: items.length === 0, missing: items.map((i) => i.text), items };
}

/** Recompute live totals on the job card and rebuild job_labour lines.
 *  A historical (imported) job keeps its RECORDED total when one exists (recorded_cost > 0);
 *  when it has no recorded total (recorded_cost 0/NULL) the computed component total is stored
 *  instead — so jobs whose only cost is reconstructed from items stop reading as Rs 0.
 *  other_cost balances any gap (recorded − Σcomponents) so the columns always sum to total_cost. */
function refreshJobTotals(jobId) {
  const c = computeJobCost(jobId);
  // asset_id is needed by the per-vehicle rollup below — omitting it made `if (job.asset_id)`
  // always false, so vehicle_monthly_costs.labour_cost never moved after the 015 backfill.
  const job = get('SELECT asset_id, is_historical, recorded_cost, total_cost FROM job_cards WHERE id = ?', jobId);
  let totalToStore = historicalTotal(job, c.total_cost); // historical: keep imported total, don't recompute to ~0
  const fabExtra = fabricationCostExtra(jobId);
  if (fabExtra > 0) totalToStore = round2(totalToStore + fabExtra);
  // Balancing bucket (recorded vs itemised) — and the field transport (Stage 6) and approved fabrication extra,
  // so the stored columns still add up to total_cost.
  const otherCost = round2(totalToStore - (c.total_cost - c.field_cost));
  tx(() => {
    // Months this job touched BEFORE the rebuild. Needed because the rollup below walks the
    // months in the new labour lines: if the last entry in a month is deleted, that month has
    // no new line to walk and its vehicle total would keep the old, now-wrong figure.
    const prevMonths = all(
      "SELECT DISTINCT substr(work_date,1,7) ym FROM job_labour WHERE job_id = ? AND work_date IS NOT NULL", jobId
    ).map((r) => r.ym);
    run('DELETE FROM job_labour WHERE job_id = ?', jobId);
    const stmt = require('../db').db.prepare(
      'INSERT INTO job_labour (job_id, mechanic, hours, rate, amount, work_date) VALUES (?, ?, ?, ?, ?, ?)'
    );
    for (const l of c.labourLines) stmt.run(jobId, l.mechanic, l.hours, l.rate, l.amount, l.work_date);
    run(
      `UPDATE job_cards
         SET labour_cost=?, material_cost=?, oil_cost=?, general_cost=?, external_cost=?, other_cost=?, total_cost=?,
             updated_at=datetime('now')
       WHERE id=?`,
      c.labour_cost, c.material_cost, c.oil_cost, c.general_cost, c.external_cost, otherCost, totalToStore, jobId
    );
    if (job && job.asset_id) {
      const dates = c.labourLines.map((l) => l.work_date).filter(Boolean);
      const ymSet = new Set([...dates.map((d) => d.slice(0, 7)), ...prevMonths]);
      for (const ym of ymSet) {
        const [yr, mo] = ym.split('-').map(Number);
        if (yr && mo) {
          const tot = get(
            `SELECT ROUND(COALESCE(SUM(jl.amount),0),2) v
               FROM job_labour jl JOIN job_cards j ON j.id = jl.job_id
              WHERE j.asset_id = ? AND substr(jl.work_date,1,7) = ?`,
            job.asset_id, ym
          ).v || 0;
          const ex = get('SELECT id FROM vehicle_monthly_costs WHERE asset_id = ? AND year = ? AND month = ?', job.asset_id, yr, mo);
          if (ex) {
            run(
              `UPDATE vehicle_monthly_costs
                 SET labour_cost = ?,
                     total_cost = ROUND(COALESCE(fuel_cost,0) + COALESCE(oil_cost,0) + COALESCE(filter_cost,0) + COALESCE(battery_cost,0) + COALESCE(parts_cost,0) + ?, 2),
                     updated_at = datetime('now')
               WHERE id = ?`,
              tot, tot, ex.id
            );
          } else if (tot > 0) {
            run(
              `INSERT INTO vehicle_monthly_costs (asset_id, year, month, labour_cost, total_cost, updated_at)
               VALUES (?, ?, ?, ?, ?, datetime('now'))`,
              job.asset_id, yr, mo, tot, tot
            );
          }
        }
      }
    }
  });
  return { ...c, other_cost: otherCost, total_cost: totalToStore };
}

/**
 * Absolutely recompute one vehicle-month's labour and parts in the rollup.
 *
 * Needed when a job MOVES between vehicles: the losing vehicle-month has to give the cost up
 * and the gaining one has to take it on, and neither can be done with the incremental "+= Δ"
 * upsert the issue paths use. Both components are recomputed from their defining source
 * (job_labour for labour, issues for parts) and total_cost is re-derived from every component,
 * so the table's total = Σ(components) invariant holds. Idempotent.
 */
function recalcVehicleMonth(assetId, year, month) {
  if (!assetId || !year || !month) return null;
  const ym = `${year}-${String(month).padStart(2, '0')}`;
  const labour = round2(get(
    `SELECT COALESCE(SUM(jl.amount),0) v FROM job_labour jl JOIN job_cards j ON j.id = jl.job_id
      WHERE j.asset_id = ? AND substr(jl.work_date,1,7) = ?`, assetId, ym).v);

  // Oil from stock_ledger for this asset and month
  const slOil = get(
    `SELECT COALESCE(SUM(ABS(sl.qty) * COALESCE(sl.unit_price, pr.unit_price, 0)), 0) v
       FROM stock_ledger sl JOIN products pr ON pr.id = sl.product_id
      WHERE sl.asset_id = ? AND substr(sl.txn_date,1,7) = ? AND sl.kind = 'issue'
        AND COALESCE(sl.voided,0) = 0 AND COALESCE(sl.consumer_type,'') <> 'service'`, assetId, ym).v;

  // Direct lubricant issues not in stock_ledger
  const issuesOil = get(
    `SELECT COALESCE(SUM(i.qty * COALESCE(i.unit_price, 0)), 0) v
       FROM issues i
      WHERE i.asset_id = ? AND substr(i.issue_date,1,7) = ?
        AND (LOWER(COALESCE(i.category,'')) LIKE '%lubric%' OR LOWER(COALESCE(i.category,'')) LIKE '%oil%')
        AND NOT EXISTS (SELECT 1 FROM stock_ledger sl WHERE sl.source_issue_id = i.id)`, assetId, ym).v;

  const oil = round2(slOil + issuesOil);

  // Parts brought back unused (Stage 6 return notes) come off the month of the issue they undo.
  const parts = round2(get(
    `SELECT COALESCE(SUM(qty * COALESCE(unit_price,0)),0)
          - COALESCE((SELECT SUM(r.qty * COALESCE(ir.unit_price,0)) FROM issue_returns r JOIN issues ir ON ir.id = r.issue_id
                       WHERE ir.asset_id = ? AND substr(ir.issue_date,1,7) = ?), 0) v
       FROM issues WHERE asset_id = ? AND substr(issue_date,1,7) = ?
        AND COALESCE(LOWER(category), '') NOT LIKE '%lubric%' AND COALESCE(LOWER(category), '') NOT LIKE '%oil%'`, assetId, ym, assetId, ym).v);

  const row = get('SELECT * FROM vehicle_monthly_costs WHERE asset_id = ? AND year = ? AND month = ?', assetId, year, month);

  let fuel = row ? Number(row.fuel_cost || 0) : 0;
  try {
    const fi = get(
      `SELECT COALESCE(SUM(
         CASE
           WHEN COALESCE(total_cost_cents, 0) > 0 THEN total_cost_cents / 100.0
           WHEN COALESCE(cost_cents, 0) > 0 THEN cost_cents / 100.0
           WHEN COALESCE(total_price, 0) > 0 THEN total_price
           WHEN COALESCE(fuel_price_cents, price_per_litre_cents, 0) > 0 THEN (COALESCE(litres, 0) * COALESCE(fuel_price_cents, price_per_litre_cents)) / 100.0
           ELSE COALESCE(litres, 0) * COALESCE(unit_price, 0)
         END
       ), 0) AS v
         FROM fuel_issues
        WHERE asset_id = ?
          AND substr(issue_date, 1, 7) = ?
          AND COALESCE(is_voided, voided, 0) = 0`,
      assetId, ym
    );
    fuel = round2(fi ? fi.v : 0);
  } catch (_) {
    // Stripped unit-test schemas without fuel_issues keep existing row.fuel_cost safely.
  }

  if (!row) {
    if (!labour && !parts && !oil && !fuel) return null;               // nothing to record
    run(`INSERT INTO vehicle_monthly_costs (asset_id, year, month, fuel_cost, labour_cost, parts_cost, oil_cost, total_cost, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
        assetId, year, month, fuel, labour, parts, oil, round2(fuel + labour + parts + oil));
    return { labour, parts, oil, fuel };
  }
  const others = ['filter_cost', 'battery_cost'].reduce((s, c) => s + (row[c] || 0), 0);
  run(`UPDATE vehicle_monthly_costs
          SET fuel_cost = ?, labour_cost = ?, parts_cost = ?, oil_cost = ?, total_cost = ?, updated_at = datetime('now')
        WHERE id = ?`, fuel, labour, parts, oil, round2(others + fuel + labour + parts + oil), row.id);
  return { labour, parts, oil, fuel };
}

function recalcFuelVehicleMonth(assetId, issueDate) {
  if (!assetId || !issueDate) return null;
  const ym = String(issueDate).trim().slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(ym)) return null;
  const [yr, mo] = ym.split('-').map(Number);
  if (!yr || !mo) return null;
  return recalcVehicleMonth(assetId, yr, mo);
}

/** Every (asset, year, month) a job's costs touch — the buckets to refresh when it moves. */
function vehicleMonthsForJob(jobId, assetId) {
  if (!assetId) return [];
  const months = new Set();
  for (const r of all("SELECT DISTINCT substr(work_date,1,7) ym FROM job_labour WHERE job_id = ? AND work_date IS NOT NULL", jobId)) months.add(r.ym);
  for (const r of all("SELECT DISTINCT substr(issue_date,1,7) ym FROM issues WHERE job_id = ? AND issue_date IS NOT NULL", jobId)) months.add(r.ym);
  return [...months].filter(Boolean).map((ym) => {
    const [y, m] = ym.split('-').map(Number);
    return { assetId, year: y, month: m };
  });
}

/** Freeze a cost snapshot (called on CLOSE). Historical costs never shift after. */
function snapshotJobCost(jobId) {
  const c = refreshJobTotals(jobId);
  run(
    `INSERT INTO job_costs (job_id, labour_cost, material_cost, oil_cost, general_cost, external_cost, total_cost)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    jobId, c.labour_cost, c.material_cost, c.oil_cost, c.general_cost, c.external_cost, c.total_cost
  );
  return c;
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/**
 * Standard project cost rollup across all job cards belonging to a project.
 * Locks the row schema across single project view and consolidated reports.
 * opts.ws: only one workshop's cards (or a list of workshops' — src/lib/scope.js wsSql).
 */
function projectCost(projectId, opts = {}) {
  const cost = get(
    `SELECT COALESCE(SUM(labour_cost),0) labour, COALESCE(SUM(material_cost),0) material,
            COALESCE(SUM(oil_cost),0) oil, COALESCE(SUM(general_cost),0) general,
            COALESCE(SUM(external_cost),0) external, COALESCE(SUM(total_cost),0) total
       FROM job_cards WHERE project_id = ?${require('./scope').wsSql('workshop_id', opts.ws)}`, projectId
  ) || { labour: 0, material: 0, oil: 0, general: 0, external: 0, total: 0 };
  return {
    labour: round2(cost.labour),
    material: round2(cost.material),
    oil: round2(cost.oil),
    general: round2(cost.general),
    external: round2(cost.external),
    total: round2(cost.total),
  };
}

/**
 * Consolidated project cost summary across all registered projects.
 */
function projectsCostSummary(opts = {}) {
  const projects = all('SELECT id, code, name FROM projects ORDER BY name');
  return projects.map((p) => {
    const c = projectCost(p.id, opts);
    return {
      project_id: p.id,
      project_code: p.code || '',
      project_name: p.name,
      ...c,
    };
  });
}

async function labourRateForAsync(repo, mechanic, onDate) {
  if (!mechanic) return null;

  const name = await mechanics.resolveMechanicNameAsync(repo, mechanic);
  const row = await repo.get(
    `SELECT rate FROM labour_rates
      WHERE mechanic = ? AND effective_from <= ?
      ORDER BY effective_from DESC, id DESC LIMIT 1`,
    name,
    onDate || todayISO()
  );
  if (row) return row.rate;

  const any = await repo.get('SELECT rate FROM labour_rates WHERE mechanic = ? ORDER BY effective_from DESC, id DESC LIMIT 1', name);
  return any ? any.rate : null;
}

async function productPriceOnAsync(repo, productId, onDate) {
  const row = await repo.get(
    `SELECT unit_price FROM product_prices
      WHERE product_id = ? AND effective_from <= ?
      ORDER BY effective_from DESC, id DESC LIMIT 1`,
    productId,
    onDate || todayISO()
  );
  if (row) return row.unit_price;
  const p = await repo.get('SELECT unit_price FROM products WHERE id = ?', productId);
  return p ? p.unit_price : null;
}

async function fabricationCostExtraAsync(repo, jobId, c) {
  try {
    const job = await repo.get('SELECT type FROM job_cards WHERE id = ?', jobId);
    if (!job || job.type !== 'fabrication') return 0;
    const sheet = await repo.get("SELECT id, overhead_percentage FROM fabrication_costing_sheets WHERE job_id = ? AND status = 'approved'", jobId);
    if (!sheet) return 0;
    const adj = await repo.get("SELECT COALESCE(SUM(amount), 0) AS total FROM fabrication_costing_adjustments WHERE sheet_id = ?", sheet.id);
    const adjTotal = Number(adj && adj.total) || 0;
    const subtotal = c.total_cost + adjTotal;
    const overhead = round2(subtotal * ((sheet.overhead_percentage || 0) / 100));
    return round2(adjTotal + overhead);
  } catch (e) {
    if (repo.client === 'postgres') throw e;
    return 0;
  }
}

async function computeJobCostAsync(repo, jobId) {
  const job = await repo.get('SELECT * FROM job_cards WHERE id = ?', jobId);
  if (!job) { const e = new Error('Job not found'); e.status = 404; throw e; }
  const jobDate = (job.requested_at || todayISO()).slice(0, 10);

  const labourLines = [];
  let labourCents = 0;
  if (job.type === 'service') {
    labourCents = money.toCents(job.flat_labour != null ? job.flat_labour : 0);
    if (job.flat_labour != null) {
      labourLines.push({ mechanic: '(service flat charge)', hours: 0, rate: null, amount: job.flat_labour, work_date: jobDate, flat: true });
    }
  } else {

    for (const w of await repo.all('SELECT * FROM job_daily_work WHERE job_id = ? AND is_external = FALSE', jobId)) {
      const wd = (w.work_date || jobDate).slice(0, 10);
      const hrs = w.hours || 0;
      const names = mechanics.splitMechanics(w.mechanic);
      if (!names.length) { labourLines.push({ mechanic: w.mechanic, hours: hrs, rate: null, amount: 0, work_date: w.work_date }); continue; }
      for (const nm of names) {
        const rate = await labourRateForAsync(repo, nm, wd);
        const amount = rate != null ? money.multiply(hrs, rate) : 0;
        labourCents += money.toCents(amount);

        labourLines.push({ mechanic: nm, hours: hrs, rate, amount, work_date: w.work_date, travel: !!w.travel });
      }
    }
  }

  let materialCents = 0;
  let outsideCents = 0; // the outside-repair charges inside material, shown apart on Ready to close

  const lubeParts = [];

  for (const p of await repo.all(`SELECT * FROM job_parts WHERE job_id = ?`, jobId)) {
    if (p.unit_price == null) continue;
    if (await lubricants.isLubricantAsync(repo, p.description, (p.created_at || jobDate || '').slice(0, 10))) { lubeParts.push(p); continue; }
    const amountCents = money.toCents(money.multiply(p.qty || 0, p.unit_price));
    materialCents += amountCents;
    if (p.is_external_repair || p.source_type === 'external') outsideCents += amountCents;
  }

  let oilCents = 0;
  for (const p of lubeParts) oilCents += money.toCents(money.multiply(p.qty || 0, p.unit_price));
  for (const l of await repo.all(`SELECT * FROM stock_ledger WHERE job_id = ? AND kind = 'issue'`, jobId)) {
    const qty = Math.abs(l.qty || 0);
    const price = l.unit_price != null ? l.unit_price : await productPriceOnAsync(repo, l.product_id, (l.txn_date || jobDate).slice(0, 10));
    if (price != null) oilCents += money.toCents(money.multiply(qty, price));
  }

  let generalCents = 0;
  for (const g of await repo.all(`
    SELECT t.*, si.unit_cost
      FROM general_item_txns t
      LEFT JOIN store_items si ON si.id = t.store_item_id
     WHERE t.job_id = ? AND t.txn_type = 'issue'
       AND (t.source_issue_id IS NULL OR NOT EXISTS (
         SELECT 1 FROM job_parts jp WHERE jp.source_type = 'issue' AND jp.source_id = t.source_issue_id
       ))
  `, jobId)) {
    const price = (g.unit_price != null && g.unit_price > 0) ? g.unit_price : (g.unit_cost || 0);
    generalCents += money.toCents(money.multiply(Math.abs(g.qty || 0), price));
  }

  const field = job.field && job.field_km > 0 && job.field_km_rate != null ? money.multiply(job.field_km, job.field_km_rate) : 0;
  const travel = labourLines.filter((l) => l.travel);

  let ccomCost = 0;
  try {
    const ccomRow = await repo.get(
      `SELECT COALESCE(SUM(ocl.amount), 0) AS ccom_cost
         FROM outsourcing_cost_links ocl
         JOIN outsourcing_requests orq ON orq.id = ocl.request_id
        WHERE orq.repair_job_id = ? AND ocl.posted_to_parent = TRUE`,
      jobId
    );
    ccomCost = Number(ccomRow && ccomRow.ccom_cost) || 0;
  } catch (err) { if (repo.client === 'postgres') throw err; }

  const labour = money.fromCents(labourCents);
  const material = money.fromCents(materialCents);
  const outside = money.fromCents(outsideCents);
  const oil = money.fromCents(oilCents);
  const general = money.fromCents(generalCents);
  const total = money.add(labour, material, oil, general, field, ccomCost);
  return {
    labour_cost: labour,
    material_cost: material,
    outside_cost: outside,
    oil_cost: oil,
    general_cost: general,
    external_cost: round2(ccomCost),
    field_cost: field,

    travel_hours: round2((await repo.get('SELECT COALESCE(SUM(hours),0) h FROM job_daily_work WHERE job_id = ? AND travel = 1 AND is_external = FALSE', jobId) || {}).h),
    travel_cost: money.fromCents(travel.reduce((sum, line) => sum + money.toCents(line.amount || 0), 0)),
    total_cost: round2(total),
    labourLines,
  };
}

async function reconciledCostAsync(repo, jobId, { fresh = false } = {}) {
  const job = await repo.get(`SELECT status, is_historical, recorded_cost, total_cost FROM job_cards WHERE id = ?`, jobId);
  if (!fresh && job?.status === 'CLOSED') {
    const snapshot = (await repo.get('SELECT snapshot_json FROM job_costs WHERE job_id = ? ORDER BY id DESC LIMIT 1', jobId))?.snapshot_json;
    // SQLite returns JSON text. PostgreSQL returns the decoded JSONB value.
    const cost = typeof snapshot === 'string' && snapshot ? JSON.parse(snapshot) : snapshot;
    if (cost && Number.isFinite(cost.total_cost) && Array.isArray(cost.labourLines)) return cost;
  }
  const c = await computeJobCostAsync(repo, jobId);
  let total = Number(historicalTotal(job, c.total_cost));
  const fabExtra = await fabricationCostExtraAsync(repo, jobId, c);
  if (fabExtra > 0) total = round2(total + fabExtra);

  c.other_cost = round2(total - (c.total_cost - c.field_cost));
  c.total_cost = total;
  return c;
}

async function closureReadinessAsync(repo, jobId) {
  const items = [];
  const add = (text, kind) => items.push({ kind, text });
  const job = await repo.get('SELECT type, flat_labour, is_historical FROM job_cards WHERE id = ?', jobId);

  for (const l of await repo.all(
    `SELECT ml.*, m.mrn_no FROM mrn_lines ml JOIN mrn m ON m.id = ml.mrn_id WHERE m.job_id = ?`,
    jobId
  )) {
    if (l.is_cancelled) continue;

    let shortageSettled = false;
    try {
      const disc = await repo.get('SELECT status FROM delivery_discrepancies WHERE mrn_line_id = ? ORDER BY id DESC LIMIT 1', l.id);
      if (disc && ['resolved', 'written_off'].includes(disc.status)) shortageSettled = true;
    } catch (err) {
      if (repo.client === 'postgres') throw err;
    }

    const fulfilled = (l.qty_received || 0) >= (l.qty || 0) ||
      (shortageSettled && ((l.qty_received || 0) + (l.qty_short || 0)) >= (l.qty || 0));

    if (!fulfilled) {
      add(`MRN ${l.mrn_no}: "${l.description}" received ${l.qty_received || 0}/${l.qty} — awaiting GRN`, 'received');
    }
  }

  try {
    const openDiscs = await repo.all(`
      SELECT d.id, d.item_description, d.qty_short, d.status, m.mrn_no
        FROM delivery_discrepancies d
        JOIN mrn m ON m.id = d.mrn_id
       WHERE m.job_id = ? AND d.status IN ('open', 'investigating')
    `, jobId);
    for (const d of openDiscs) {
      add(`Delivery shortage on MRN ${d.mrn_no || '—'}: "${d.item_description}" (${d.qty_short} short, status: ${d.status})`, 'received');
    }
  } catch (err) {
    if (repo.client === 'postgres') throw err;
  }

  for (const g of await repo.all(`
    SELECT g.id, g.description, (g.qty - COALESCE((SELECT SUM(i.qty) FROM issues i WHERE i.grn_id = g.id), 0)) AS unissued, m.mrn_no
      FROM grn g
      JOIN mrn m ON m.id = g.mrn_id
     WHERE m.job_id = ?
       AND (g.qty - COALESCE((SELECT SUM(i.qty) FROM issues i WHERE i.grn_id = g.id), 0)) > 0.001
  `, jobId)) {
    add(`Store shelf item "${g.description}" (${g.unissued} unissued from MRN ${g.mrn_no || '—'})`, 'shelf');
  }

  for (const p of await repo.all('SELECT * FROM job_parts WHERE job_id = ?', jobId)) {
    if (p.unit_price == null) {
      add(`Part "${p.description || p.source_type}" awaiting price`, 'part_price');
    }
  }

  for (const l of await repo.all(`SELECT * FROM stock_ledger WHERE job_id = ? AND kind = 'issue'`, jobId)) {
    const price = l.unit_price != null ? l.unit_price : await productPriceOnAsync(repo, l.product_id, l.txn_date);
    if (price == null) add(`Oil issue (product #${l.product_id}) awaiting price`, 'oil_price');
  }

  for (const g of await repo.all(`SELECT * FROM general_item_txns WHERE job_id = ? AND txn_type = 'issue'`, jobId)) {
    if (g.unit_price == null) add(`General item issue #${g.id} awaiting price`, 'general_price');
  }

  if (job && job.type === 'service') {
    if (job.flat_labour == null) add('Service labour (flat charge) not set', 'service_labour');
  } else {
    for (const w of await repo.all('SELECT * FROM job_daily_work WHERE job_id = ? AND is_external = FALSE', jobId)) {

      const names = mechanics.splitMechanics(w.mechanic);
      if (!names.length) { add(`Labour rate missing for mechanic "${w.mechanic || '(unnamed)'}"`, 'labour_rate'); continue; }
      for (const nm of names) {
        if (await labourRateForAsync(repo, nm, w.work_date) == null) add(`Labour rate missing for mechanic "${nm}"`, 'labour_rate');
      }
    }
  }

  for (const w of await repo.all('SELECT * FROM job_daily_work WHERE job_id = ? AND is_external = TRUE', jobId)) {
    if (w.external_value == null || w.external_value === '') {
      add(`External repair on ${w.work_date} awaiting value`, 'outside_value');
    }
  }

  if (job && !job.is_historical && job.type !== 'service' && (await require('./jobstate').partialCloseEnabledAsync(repo))
      && !await repo.get('SELECT 1 x FROM job_daily_work WHERE job_id = ? LIMIT 1', jobId)) {
    add('No work done recorded — add the daily work', 'no_work');
  }

  return { ready: items.length === 0, missing: items.map((i) => i.text), items };
}

async function refreshJobTotalsAsync(repo, jobId) {
  return repo.tx(async (repo) => {
    const c = await reconciledCostAsync(repo, jobId, { fresh: true });
    const job = await repo.get('SELECT asset_id FROM job_cards WHERE id = ?', jobId);
    const prevMonths = (await repo.all(
      "SELECT DISTINCT substr(CAST(work_date AS TEXT),1,7) ym FROM job_labour WHERE job_id = ? AND work_date IS NOT NULL", jobId
    )).map((r) => r.ym);
    await repo.run('DELETE FROM job_labour WHERE job_id = ?', jobId);
    for (const l of c.labourLines) await repo.run('INSERT INTO job_labour (job_id, mechanic, hours, rate, amount, work_date) VALUES (?, ?, ?, ?, ?, ?)',
      jobId, l.mechanic, l.hours, l.rate, l.amount, l.work_date);
    await repo.run(
      `UPDATE job_cards
         SET labour_cost=?, material_cost=?, oil_cost=?, general_cost=?, external_cost=?, other_cost=?, total_cost=?,
             updated_at=${repo.now()}
       WHERE id=?`,
      c.labour_cost, c.material_cost, c.oil_cost, c.general_cost, c.external_cost, c.other_cost, c.total_cost, jobId
    );
    if (job && job.asset_id) {
      const dates = c.labourLines.map((l) => l.work_date).filter(Boolean);
      const ymSet = new Set([...dates.map((d) => d.slice(0, 7)), ...prevMonths]);
      for (const ym of ymSet) {
        const [yr, mo] = ym.split('-').map(Number);
        if (yr && mo) {
          const tot = (await repo.get(
            `SELECT ROUND(COALESCE(SUM(jl.amount),0),2) v
               FROM job_labour jl JOIN job_cards j ON j.id = jl.job_id
              WHERE j.asset_id = ? AND substr(CAST(jl.work_date AS TEXT),1,7) = ?`,
            job.asset_id, ym
          )).v || 0;
          const ex = await repo.get('SELECT id FROM vehicle_monthly_costs WHERE asset_id = ? AND year = ? AND month = ?', job.asset_id, yr, mo);
          if (ex) {
            await repo.run(
              `UPDATE vehicle_monthly_costs
                 SET labour_cost = ?,
                     total_cost = ROUND(COALESCE(fuel_cost,0) + COALESCE(oil_cost,0) + COALESCE(filter_cost,0) + COALESCE(battery_cost,0) + COALESCE(parts_cost,0) + ?, 2),
                     updated_at = ${repo.now()}
               WHERE id = ?`,
              tot, tot, ex.id
            );
          } else if (tot > 0) {
            await repo.run(
              `INSERT INTO vehicle_monthly_costs (asset_id, year, month, labour_cost, total_cost, updated_at)
               VALUES (?, ?, ?, ?, ?, ${repo.now()})`,
              job.asset_id, yr, mo, tot, tot
            );
          }
        }
      }
    }
    return c;
  });
}

async function recalcVehicleMonthAsync(repo, assetId, year, month) {
  if (!assetId || !year || !month) return null;
  const ym = `${year}-${String(month).padStart(2, '0')}`;
  const labour = round2((await repo.get(
    `SELECT COALESCE(SUM(jl.amount),0) v FROM job_labour jl JOIN job_cards j ON j.id = jl.job_id
      WHERE j.asset_id = ? AND substr(CAST(jl.work_date AS TEXT),1,7) = ?`, assetId, ym)).v);

  const slOil = (await repo.get(
    `SELECT COALESCE(SUM(ABS(sl.qty) * COALESCE(sl.unit_price, pr.unit_price, 0)), 0) v
       FROM stock_ledger sl JOIN products pr ON pr.id = sl.product_id
      WHERE sl.asset_id = ? AND substr(CAST(sl.txn_date AS TEXT),1,7) = ? AND sl.kind = 'issue'
        AND COALESCE(sl.voided,FALSE) = FALSE AND COALESCE(sl.consumer_type,'') <> 'service'`, assetId, ym)).v;

  const issuesOil = (await repo.get(
    `SELECT COALESCE(SUM(i.qty * COALESCE(i.unit_price, 0)), 0) v
       FROM issues i
      WHERE i.asset_id = ? AND substr(CAST(i.issue_date AS TEXT),1,7) = ?
        AND (LOWER(COALESCE(i.category,'')) LIKE '%lubric%' OR LOWER(COALESCE(i.category,'')) LIKE '%oil%')
        AND NOT EXISTS (SELECT 1 FROM stock_ledger sl WHERE sl.source_issue_id = i.id)`, assetId, ym)).v;

  const oil = round2(slOil + issuesOil);

  const parts = round2((await repo.get(
    `SELECT COALESCE(SUM(qty * COALESCE(unit_price,0)),0)
          - COALESCE((SELECT SUM(r.qty * COALESCE(ir.unit_price,0)) FROM issue_returns r JOIN issues ir ON ir.id = r.issue_id
                       WHERE ir.asset_id = ? AND substr(CAST(ir.issue_date AS TEXT),1,7) = ?), 0) v
       FROM issues WHERE asset_id = ? AND substr(CAST(issue_date AS TEXT),1,7) = ?
        AND COALESCE(LOWER(category), '') NOT LIKE '%lubric%' AND COALESCE(LOWER(category), '') NOT LIKE '%oil%'`, assetId, ym, assetId, ym)).v);

  const row = await repo.get('SELECT * FROM vehicle_monthly_costs WHERE asset_id = ? AND year = ? AND month = ?', assetId, year, month);

  let fuel = row ? Number(row.fuel_cost || 0) : 0;
  try {
    const fi = await repo.get(
      `SELECT COALESCE(SUM(
         CASE
           WHEN COALESCE(total_cost_cents, 0) > 0 THEN total_cost_cents / 100.0
           WHEN COALESCE(cost_cents, 0) > 0 THEN cost_cents / 100.0
           WHEN COALESCE(total_price, 0) > 0 THEN total_price
           WHEN COALESCE(fuel_price_cents, price_per_litre_cents, 0) > 0 THEN (COALESCE(litres, 0) * COALESCE(fuel_price_cents, price_per_litre_cents)) / 100.0
           ELSE COALESCE(litres, 0) * COALESCE(unit_price, 0)
         END
       ), 0) AS v
         FROM fuel_issues
        WHERE asset_id = ?
          AND substr(CAST(issue_date AS TEXT),1,7) = ?
          AND COALESCE(is_voided, voided, FALSE) = FALSE`,
      assetId, ym
    );
    fuel = round2(fi ? fi.v : 0);
  } catch (err) {
    if (repo.client === 'postgres') throw err;
  }

  if (!row) {
    if (!labour && !parts && !oil && !fuel) return null;               // nothing to record
    await repo.run(`INSERT INTO vehicle_monthly_costs (asset_id, year, month, fuel_cost, labour_cost, parts_cost, oil_cost, total_cost, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${repo.now()})`,
        assetId, year, month, fuel, labour, parts, oil, round2(fuel + labour + parts + oil));
    return { labour, parts, oil, fuel };
  }
  const others = ['filter_cost', 'battery_cost'].reduce((s, c) => s + (row[c] || 0), 0);
  await repo.run(`UPDATE vehicle_monthly_costs
          SET fuel_cost = ?, labour_cost = ?, parts_cost = ?, oil_cost = ?, total_cost = ?, updated_at = ${repo.now()}
        WHERE id = ?`, fuel, labour, parts, oil, round2(others + fuel + labour + parts + oil), row.id);
  return { labour, parts, oil, fuel };
}

async function vehicleMonthsForJobAsync(repo, jobId, assetId) {
  if (!assetId) return [];
  const months = new Set();
  for (const r of await repo.all("SELECT DISTINCT substr(CAST(work_date AS TEXT),1,7) ym FROM job_labour WHERE job_id = ? AND work_date IS NOT NULL", jobId)) months.add(r.ym);
  for (const r of await repo.all("SELECT DISTINCT substr(CAST(issue_date AS TEXT),1,7) ym FROM issues WHERE job_id = ? AND issue_date IS NOT NULL", jobId)) months.add(r.ym);
  return [...months].filter(Boolean).map((ym) => {
    const [y, m] = ym.split('-').map(Number);
    return { assetId, year: y, month: m };
  });
}

async function snapshotJobCostAsync(repo, jobId) {
  return repo.tx(async (repo) => {
    const c = await refreshJobTotalsAsync(repo, jobId);
    await repo.run(
      `INSERT INTO job_costs (job_id, labour_cost, material_cost, oil_cost, general_cost, external_cost, total_cost, snapshot_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      jobId, c.labour_cost, c.material_cost, c.oil_cost, c.general_cost, c.external_cost, c.total_cost, JSON.stringify(c)
    );
    return c;
  });
}

module.exports = {
  productPriceOnAsync, computeJobCostAsync, reconciledCostAsync, closureReadinessAsync, refreshJobTotalsAsync, recalcVehicleMonthAsync, vehicleMonthsForJobAsync, snapshotJobCostAsync,
  labourRateFor,
  productPriceOn,
  computeJobCost,
  reconciledCost,
  closureReadiness,
  MISSING_KINDS,
  refreshJobTotals,
  snapshotJobCost,
  recalcVehicleMonth,
  recalcFuelVehicleMonth,
  vehicleMonthsForJob,
  projectCost,
  projectsCostSummary,
};

