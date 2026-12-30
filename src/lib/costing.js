'use strict';

// ===========================================================================
// The Costing Engine (PostgreSQL 16+ async).
// ===========================================================================

const mechanics = require('./mechanics');
const lubricants = require('./lubricants');
const money = require('./money');
const CanonicalCostingService = require('../services/costing/CanonicalCostingService');

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const todayISO = () => new Date().toISOString().slice(0, 10);

function isPgCostingRepo(repo) {
  return Boolean(
    repo
    && repo.client === 'postgres'
    && repo.rawDb
    && typeof repo.rawDb.get === 'function'
    && typeof repo.schema === 'string'
    && !['core', 'public', 'hydraulic'].includes(repo.schema.toLowerCase())
  );
}

const MISSING_KINDS = [
  'received', 'shelf', 'part_price', 'oil_price', 'general_price',
  'service_labour', 'labour_rate', 'outside_value', 'no_work',
];

function historicalTotal(job, computedTotal) {
  if (!job || !job.is_historical) return computedTotal;
  if (job.recorded_cost != null && job.recorded_cost > 0) return job.recorded_cost;
  return computedTotal > 0 ? computedTotal : (job.total_cost || 0);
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
  const job = await repo.get('SELECT type FROM job_cards WHERE id = ?', jobId);
  if (!job || job.type !== 'fabrication') return 0;
  const sheet = await repo.get("SELECT id, overhead_percentage FROM fabrication_costing_sheets WHERE job_id = ? AND status = 'approved'", jobId);
  if (!sheet) return 0;
  const adj = await repo.get('SELECT COALESCE(SUM(amount), 0) AS total FROM fabrication_costing_adjustments WHERE sheet_id = ?', sheet.id);
  const adjTotal = Number(adj && adj.total) || 0;
  const subtotal = c.total_cost + adjTotal;
  const overhead = round2(subtotal * ((sheet.overhead_percentage || 0) / 100));
  return round2(adjTotal + overhead);
}

async function computeJobCostAsync(repo, jobId) {
  if (isPgCostingRepo(repo)) {
    return CanonicalCostingService.computeJobCost(repo.rawDb, repo.schema, jobId);
  }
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
  let outsideCents = 0;
  const lubeParts = [];

  for (const p of await repo.all('SELECT * FROM job_parts WHERE job_id = ?', jobId)) {
    if (p.unit_price == null) continue;
    if (await lubricants.isLubricantAsync(repo, p.description, (p.created_at || jobDate || '').slice(0, 10))) { lubeParts.push(p); continue; }
    const amountCents = money.toCents(money.multiply(p.qty || 0, p.unit_price));
    materialCents += amountCents;
    if (p.is_external_repair || p.source_type === 'external') outsideCents += amountCents;
  }

  let oilCents = 0;
  for (const p of lubeParts) oilCents += money.toCents(money.multiply(p.qty || 0, p.unit_price));
  for (const l of await repo.all("SELECT * FROM stock_ledger WHERE job_id = ? AND kind = 'issue'", jobId)) {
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

  let jobWsId = job.workshop_id != null ? Number(job.workshop_id) : null;
  if (!jobWsId && repo.schema) {
    try {
      const wsRow = await repo.get('SELECT id FROM workshops WHERE LOWER(code) = LOWER(?) LIMIT 1', repo.schema);
      if (wsRow && wsRow.id != null) jobWsId = Number(wsRow.id);
    } catch (_) {}
  }
  const isCwSchema = !repo.schema || String(repo.schema).toLowerCase() === 'cw';
  const ccomWsClause = jobWsId
    ? (isCwSchema ? 'AND (orq.workshop_id = ? OR orq.workshop_id IS NULL)' : 'AND orq.workshop_id = ?')
    : (isCwSchema ? 'AND orq.workshop_id IS NULL' : 'AND FALSE');
  const ccomParams = jobWsId ? [jobId, jobWsId] : [jobId];
  let ccomRow;
  try {
    ccomRow = await repo.get(
      `SELECT COALESCE(SUM(ocl.amount), 0) AS ccom_cost
         FROM outsourcing_cost_links ocl
         JOIN outsourcing_requests orq ON orq.id = ocl.request_id
        WHERE orq.repair_job_id = ? AND ocl.posted_to_parent = TRUE ${ccomWsClause}`,
      ...ccomParams
    );
  } catch (err) {
    if (repo.client === 'postgres' || !/no such column/i.test(String(err && err.message))) {
      throw err;
    }
    ccomRow = await repo.get(
      `SELECT COALESCE(SUM(ocl.amount), 0) AS ccom_cost
         FROM outsourcing_cost_links ocl
         JOIN outsourcing_requests orq ON orq.id = ocl.request_id
        WHERE orq.repair_job_id = ? AND ocl.posted_to_parent = TRUE`,
      jobId
    );
  }
  const ccomCost = Number(ccomRow && ccomRow.ccom_cost) || 0;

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
  if (isPgCostingRepo(repo)) {
    return CanonicalCostingService.getJobCost(repo.rawDb, repo.schema, jobId, { fresh });
  }
  const job = await repo.get('SELECT status, is_historical, recorded_cost, total_cost FROM job_cards WHERE id = ?', jobId);
  if (!fresh && job?.status === 'CLOSED') {
    const snapshot = (await repo.get('SELECT snapshot_json FROM job_costs WHERE job_id = ? ORDER BY id DESC LIMIT 1', jobId))?.snapshot_json;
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
    'SELECT ml.*, m.mrn_no FROM mrn_lines ml JOIN mrn m ON m.id = ml.mrn_id WHERE m.job_id = ?',
    jobId
  )) {
    if (l.is_cancelled) continue;

    let shortageSettled = false;
    const disc = await repo.get('SELECT status FROM delivery_discrepancies WHERE mrn_line_id = ? ORDER BY id DESC LIMIT 1', l.id);
    if (disc && ['resolved', 'written_off'].includes(disc.status)) shortageSettled = true;

    const fulfilled = (l.qty_received || 0) >= (l.qty || 0) ||
      (shortageSettled && ((l.qty_received || 0) + (l.qty_short || 0)) >= (l.qty || 0));

    if (!fulfilled) {
      add(`MRN ${l.mrn_no}: "${l.description}" received ${l.qty_received || 0}/${l.qty} — awaiting GRN`, 'received');
    }
  }

  const openDiscs = await repo.all(`
    SELECT d.id, d.item_description, d.qty_short, d.status, m.mrn_no
      FROM delivery_discrepancies d
      JOIN mrn m ON m.id = d.mrn_id
     WHERE m.job_id = ? AND d.status IN ('open', 'investigating')
  `, jobId);
  for (const d of openDiscs) {
    add(`Delivery shortage on MRN ${d.mrn_no || '—'}: "${d.item_description}" (${d.qty_short} short, status: ${d.status})`, 'received');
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

  for (const l of await repo.all("SELECT * FROM stock_ledger WHERE job_id = ? AND kind = 'issue'", jobId)) {
    const price = l.unit_price != null ? l.unit_price : await productPriceOnAsync(repo, l.product_id, l.txn_date);
    if (price == null) add(`Oil issue (product #${l.product_id}) awaiting price`, 'oil_price');
  }

  for (const g of await repo.all("SELECT * FROM general_item_txns WHERE job_id = ? AND txn_type = 'issue'", jobId)) {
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

async function persistJobCostSnapshotAsync(repo, jobId, c) {
  if (isPgCostingRepo(repo)) {
    return CanonicalCostingService.persistJobCostSnapshot(repo.rawDb, repo.schema, jobId, c);
  }
  await repo.run('DELETE FROM job_costs WHERE job_id = ?', jobId);
  await repo.run(
    `INSERT INTO job_costs (job_id, labour_cost, material_cost, oil_cost, general_cost, external_cost, total_cost, snapshot_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    jobId, c.labour_cost, c.material_cost, c.oil_cost, c.general_cost, c.external_cost, c.total_cost, JSON.stringify(c)
  );
}

async function refreshJobTotalsAsync(repo, jobId, { skipSnapshotSync = false } = {}) {
  if (isPgCostingRepo(repo)) {
    return CanonicalCostingService.syncJobCost(repo.rawDb, repo.schema, jobId, {
      inExistingTx: !repo.rawDb.pool,
      skipSnapshotSync,
    });
  }
  return repo.tx(async (repo) => {
    const c = await reconciledCostAsync(repo, jobId, { fresh: true });
    const job = await repo.get('SELECT asset_id, status FROM job_cards WHERE id = ?', jobId);
    const prevMonths = (await repo.all(
      'SELECT DISTINCT substr(CAST(work_date AS TEXT),1,7) ym FROM job_labour WHERE job_id = ? AND work_date IS NOT NULL', jobId
    )).map((r) => r.ym);
    await repo.run('DELETE FROM job_labour WHERE job_id = ?', jobId);
    for (const l of c.labourLines) {
      await repo.run(
        'INSERT INTO job_labour (job_id, mechanic, hours, rate, amount, work_date) VALUES (?, ?, ?, ?, ?, ?)',
        jobId, l.mechanic, l.hours, l.rate, l.amount, l.work_date
      );
    }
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
    if (!skipSnapshotSync && job && job.status === 'CLOSED') {
      try {
        await persistJobCostSnapshotAsync(repo, jobId, c);
      } catch (err) {
        if (repo.client === 'postgres' || !/no such column|has no column/i.test(String(err && err.message))) {
          throw err;
        }
        await repo.run('DELETE FROM job_costs WHERE job_id = ?', jobId);
        await repo.run('INSERT INTO job_costs (job_id, snapshot_json) VALUES (?, ?)', jobId, JSON.stringify(c));
      }
    }
    return c;
  });
}

async function recalcVehicleMonthAsync(repo, assetId, year, month) {
  if (!assetId || !year || !month) return null;
  if (isPgCostingRepo(repo)) {
    const res = await CanonicalCostingService.recalcVehicleMonth(repo.rawDb, repo.schema, assetId, year, month);
    if (!res || res.skipped) return null;
    return { ...res, labour: res.labour_cost, parts: res.parts_cost, oil: res.oil_cost, fuel: res.fuel_cost };
  }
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
  const fuel = round2(fi ? fi.v : 0);

  if (!row) {
    if (!labour && !parts && !oil && !fuel) return null;
    await repo.run(
      `INSERT INTO vehicle_monthly_costs (asset_id, year, month, fuel_cost, labour_cost, parts_cost, oil_cost, total_cost, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${repo.now()})`,
      assetId, year, month, fuel, labour, parts, oil, round2(fuel + labour + parts + oil)
    );
    return { labour, parts, oil, fuel };
  }
  const others = ['filter_cost', 'battery_cost'].reduce((s, c) => s + (row[c] || 0), 0);
  await repo.run(
    `UPDATE vehicle_monthly_costs
        SET fuel_cost = ?, labour_cost = ?, parts_cost = ?, oil_cost = ?, total_cost = ?, updated_at = ${repo.now()}
      WHERE id = ?`,
    fuel, labour, parts, oil, round2(others + fuel + labour + parts + oil), row.id
  );
  return { labour, parts, oil, fuel };
}

async function vehicleMonthsForJobAsync(repo, jobId, assetId) {
  if (!assetId) return [];
  if (isPgCostingRepo(repo)) {
    return CanonicalCostingService.vehicleMonthsForJob(repo.rawDb, repo.schema, jobId, assetId);
  }
  const months = new Set();
  for (const r of await repo.all('SELECT DISTINCT substr(CAST(work_date AS TEXT),1,7) ym FROM job_labour WHERE job_id = ? AND work_date IS NOT NULL', jobId)) months.add(r.ym);
  for (const r of await repo.all('SELECT DISTINCT substr(CAST(issue_date AS TEXT),1,7) ym FROM issues WHERE job_id = ? AND issue_date IS NOT NULL', jobId)) months.add(r.ym);
  return [...months].filter(Boolean).map((ym) => {
    const [y, m] = ym.split('-').map(Number);
    return { assetId, year: y, month: m };
  });
}

async function snapshotJobCostAsync(repo, jobId) {
  if (isPgCostingRepo(repo)) {
    return repo.tx(async (txRepo) => {
      const c = await CanonicalCostingService.syncJobCost(txRepo.rawDb, txRepo.schema, jobId, {
        inExistingTx: true,
        skipSnapshotSync: true,
      });
      await CanonicalCostingService.persistJobCostSnapshot(txRepo.rawDb, txRepo.schema, jobId, c, {
        alreadyLocked: true,
      });
      return c;
    });
  }
  return repo.tx(async (repo) => {
    const c = await refreshJobTotalsAsync(repo, jobId, { skipSnapshotSync: true });
    await persistJobCostSnapshotAsync(repo, jobId, c);
    return c;
  });
}

module.exports = {
  MISSING_KINDS,
  labourRateForAsync,
  productPriceOnAsync,
  computeJobCostAsync,
  reconciledCostAsync,
  closureReadinessAsync,
  refreshJobTotalsAsync,
  recalcVehicleMonthAsync,
  vehicleMonthsForJobAsync,
  snapshotJobCostAsync,
};
