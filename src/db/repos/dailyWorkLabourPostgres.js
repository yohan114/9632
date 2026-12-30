'use strict';

/**
 * Shared PostgreSQL labour calculation & job_labour / job_cards sync helper.
 * Mirrors src/lib/mechanics.js (splitMechanics + resolveMechanicName + dated labour_rates)
 * and src/routes/dailywork.js (labourFor) using single-batch PG queries (zero N+1 loops).
 */

const mechanics = require('../../lib/mechanics');
const CanonicalCostingService = require('../../services/costing/CanonicalCostingService');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');

function isPgAdapter(db) {
  return Boolean(db && db.client === 'postgres' && typeof db.get === 'function' && typeof db.query === 'function');
}

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const normMech = (str) => mechanics.normalizeMechanic(str);

/**
 * Convert a PG date / Date / ISO timestamp value into a clean YYYY-MM-DD string
 * using Asia/Colombo timezone if it is a JS Date instance (pg driver converts DATE
 * to local midnight JS Date, which `.toISOString()` shifts back 1 day in +05:30).
 */
function toIsoDate(val) {
  if (!val) return '';
  if (val instanceof Date) {
    if (Number.isNaN(val.getTime())) return '';
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(val);
  }
  const s = String(val).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const d = new Date(s);
  if (!Number.isNaN(d.getTime())) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Colombo' }).format(d);
  }
  return s.slice(0, 10);
}

/**
 * Load mechanics, aliases, and effective-dated labour_rates in a single parallel batch.
 * Accepts either a wrapped db (with search_path already set, schema optional) or raw workshopDb (with db.schema).
 */
async function loadLabourRateContextPg(db, schemaOverride = null) {
  const s = schemaOverride || (db && db.schema) || 'cw';
  const runAll = (sql, params = []) => {
    if (typeof db.all === 'function') {
      // operationsRepo uses db.all(sql, paramsArray), batchAPostgres uses db.all(sql, ...params)
      return params.length ? db.all(sql, params) : db.all(sql);
    }
    return db.query(sql, params).then((r) => r.rows);
  };

  const [mechRows, aliasRows, rateRows] = await Promise.all([
    runAll(`SELECT id, name, name_norm, status, COALESCE(active, TRUE) AS active, CAST(left_date AS TEXT) AS left_date, left_reason FROM ${s}.mechanics`),
    runAll(`SELECT raw_norm, mechanic_id FROM ${s}.mechanic_aliases WHERE mechanic_id IS NOT NULL AND COALESCE(resolved, 1) = 1`),
    runAll(`SELECT mechanic, rate::double precision AS rate, COALESCE(effective_from, '') AS effective_from, id FROM ${s}.labour_rates ORDER BY effective_from DESC, id DESC`),
  ]);

  const mechById = new Map();
  const mechByNorm = new Map();
  const mechStatusByName = new Map();
  for (const m of mechRows) {
    const id = Number(m.id);
    const name = String(m.name || '').trim();
    if (!name) continue;
    const norm = m.name_norm || normMech(name);
    mechById.set(id, name);
    if (norm) mechByNorm.set(norm, name);
    mechStatusByName.set(name, {
      status: m.status || 'active',
      active: m.active ? 1 : 0,
      left_date: m.left_date || null,
      left_reason: m.left_reason || null,
    });
  }
  for (const al of aliasRows) {
    const canon = mechById.get(Number(al.mechanic_id));
    if (canon && al.raw_norm && !mechByNorm.has(al.raw_norm)) {
      mechByNorm.set(al.raw_norm, canon);
    }
  }

  const resolveName = (raw) => {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return '';
    return mechByNorm.get(normMech(trimmed)) || trimmed;
  };

  // Rates indexed by BOTH exact canonical mechanic name and normalized name (newest effective_from first)
  const ratesByNorm = new Map();
  for (const rr of rateRows) {
    const canon = resolveName(rr.mechanic);
    const k = normMech(canon);
    if (!k) continue;
    if (!ratesByNorm.has(k)) ratesByNorm.set(k, []);
    ratesByNorm.get(k).push({
      rate: Number(rr.rate) || 0,
      from: String(rr.effective_from || '').slice(0, 10),
    });
  }

  const currentRate = (rawName) => {
    const canon = resolveName(rawName);
    const list = ratesByNorm.get(normMech(canon));
    return list && list.length ? list[0].rate : null;
  };

  const rateOnDate = (rawName, workDate, fallbackRate = null) => {
    const canon = resolveName(rawName);
    const list = ratesByNorm.get(normMech(canon));
    if (!list || !list.length) return fallbackRate;
    const d = toIsoDate(workDate);
    if (!d) return list[0].rate;
    for (const item of list) {
      if (!item.from || item.from <= d) return item.rate;
    }
    return fallbackRate != null ? fallbackRate : list[list.length - 1].rate;
  };

  return {
    schema: s,
    mechStatusByName,
    resolveName,
    currentRate,
    rateOnDate,
  };
}

/**
 * Compute labour cost for a single daily-work line (matching src/routes/dailywork.js labourFor).
 * Each named mechanic in a crew worked the full line hours: cost = hours × Σ(rate_i).
 */
function computeEntryLabour(ctx, entry, { useDateRate = false, fallbackRate = null } = {}) {
  if (entry && entry.is_external) {
    return { labour_cost: 0, crew: 0, rated: 0, unrated: [] };
  }
  const names = mechanics.splitMechanics(entry && entry.mechanic);
  if (!names.length) {
    return { labour_cost: 0, crew: 0, rated: 0, unrated: [] };
  }
  const hours = Number(entry.hours) || 0;
  const dateStr = toIsoDate(entry.work_date);
  let cost = 0;
  let rated = 0;
  const unrated = [];
  for (const raw of names) {
    const canon = ctx.resolveName(raw);
    const rate = useDateRate
      ? ctx.rateOnDate(canon, dateStr, fallbackRate)
      : (ctx.currentRate(canon) ?? fallbackRate);
    if (rate == null) {
      unrated.push(raw);
    } else {
      cost += hours * rate;
      rated += 1;
    }
  }
  return {
    labour_cost: r2(cost),
    crew: names.length,
    rated,
    unrated,
  };
}

/**
 * Refresh labour_cost, external_cost (CCOM-only, matching src/lib/costing.js), and total_cost
 * on job_cards for the given job IDs without wiping CCOM costs or double-counting external job_parts
 * (which are already included in material_cost).
 */
async function refreshJobCardsTotalsPg(db, jobIds, schemaOverride = null) {
  const s = schemaOverride || (db && db.schema) || 'cw';
  const ids = [...new Set((jobIds || []).map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0))];
  if (!ids.length) return 0;

  if (isPgAdapter(db)) {
    for (const jid of ids) {
      try {
        await CanonicalCostingService.syncJobCost(db, s, jid, {
          inExistingTx: !db.pool,
          preserveJobLabour: true,
        });
      } catch (err) {
        if (err && err.code === 'JOB_NOT_FOUND') continue;
        rethrowIfPgSqlError(err);
        throw err;
      }
    }
    return ids.length;
  }

  const execRun = async (sql, params) => {
    if (typeof db.run === 'function') {
      return db.run(sql, params);
    }
    return db.query(sql, params);
  };

  const isCwSchema = String(s).toLowerCase() === 'cw';
  const ccomWsCond = isCwSchema
    ? '(orq.workshop_id = j.workshop_id OR orq.workshop_id IS NULL OR j.workshop_id IS NULL)'
    : 'orq.workshop_id = j.workshop_id';

  for (const jid of ids) {
    try {
      await execRun(`
        UPDATE ${s}.job_cards j
           SET labour_cost = COALESCE((
                 SELECT CASE
                   WHEN COALESCE(j.flat_labour, 0) > 0 THEN j.flat_labour
                   ELSE ROUND(COALESCE(SUM(jl.amount), 0)::numeric, 2)
                 END
                   FROM ${s}.job_labour jl
                  WHERE jl.job_id = j.id
               ), 0),
               external_cost = COALESCE((
                 SELECT ROUND(COALESCE(SUM(ocl.amount), 0)::numeric, 2)
                   FROM core.outsourcing_cost_links ocl
                   JOIN core.outsourcing_requests orq ON orq.id = ocl.request_id
                  WHERE orq.repair_job_id = j.id
                    AND COALESCE(ocl.posted_to_parent, FALSE) = TRUE
                    AND ${ccomWsCond}
               ), 0),
               updated_at = NOW()
         WHERE j.id = ?
      `, [jid]);

      await execRun(`
        UPDATE ${s}.job_cards
           SET total_cost = ROUND((
                 COALESCE(labour_cost, 0) + COALESCE(material_cost, 0) +
                 COALESCE(oil_cost, 0) + COALESCE(general_cost, 0) +
                 COALESCE(external_cost, 0) + COALESCE(other_cost, 0)
               )::numeric, 2)
         WHERE id = ?
      `, [jid]);
    } catch (err) {
      rethrowIfPgSqlError(err);
      throw err;
    }
  }
  return ids.length;
}

/**
 * Rebuild cw.job_labour for one YYYY-MM month from cw.job_daily_work using effective-dated
 * rates (fallback Rs 250/hr, matching SQLite mechanics.syncJobLabourForMonth), then refresh
 * affected cw.job_cards totals.
 */
async function syncJobLabourForMonthPg(rawWorkshopDb, ym) {
  if (!ym || !/^\d{4}-\d{2}$/.test(String(ym).slice(0, 7))) {
    return { ym, rows_inserted: 0, jobs_refreshed: 0 };
  }
  const monthKey = String(ym).slice(0, 7);
  const s = (rawWorkshopDb && rawWorkshopDb.schema) || 'cw';
  if (isPgAdapter(rawWorkshopDb)) {
    return CanonicalCostingService.syncMonthLabour(rawWorkshopDb, s, monthKey, {
      inExistingTx: !rawWorkshopDb.pool,
    });
  }
  const ctx = await loadLabourRateContextPg(rawWorkshopDb, s);

  const affectedJobIds = new Set();
  let rowsInserted = 0;

  const doWork = async (tx) => {
    const oldJobs = await tx.all(
      `SELECT DISTINCT job_id FROM ${s}.job_labour WHERE TO_CHAR(work_date, 'YYYY-MM') = ? AND job_id IS NOT NULL`,
      [monthKey]
    );
    for (const r of oldJobs) if (r.job_id) affectedJobIds.add(Number(r.job_id));

    await tx.run(`DELETE FROM ${s}.job_labour WHERE TO_CHAR(work_date, 'YYYY-MM') = ?`, [monthKey]);

    const dwRows = await tx.all(
      `SELECT w.id, w.job_id, CAST(w.work_date AS TEXT) AS work_date, w.mechanic, w.hours
         FROM ${s}.job_daily_work w
        WHERE TO_CHAR(w.work_date, 'YYYY-MM') = ?
          AND COALESCE(w.is_external, FALSE) = FALSE
        ORDER BY w.work_date, w.id`,
      [monthKey]
    );

    const inserts = [];
    for (const w of dwRows) {
      const hrs = Number(w.hours) || 0;
      if (!(hrs > 0)) continue;
      const names = mechanics.splitMechanics(w.mechanic);
      if (!names.length) continue;
      const dateStr = toIsoDate(w.work_date);
      if (!dateStr) continue;
      if (w.job_id) affectedJobIds.add(Number(w.job_id));

      for (const rawName of names) {
        const canonical = ctx.resolveName(rawName);
        const rate = ctx.rateOnDate(canonical, dateStr, 250);
        const amt = r2(hrs * rate);
        inserts.push([w.job_id ? Number(w.job_id) : null, dateStr, canonical, hrs, rate, amt]);
      }
    }

    // Batch insert in chunks of 100 rows for speed
    const CHUNK = 100;
    for (let i = 0; i < inserts.length; i += CHUNK) {
      const slice = inserts.slice(i, i + CHUNK);
      const placeholders = slice.map(() => '(?, ?, ?, ?, ?, ?)').join(', ');
      const flat = [];
      for (const row of slice) flat.push(...row);
      await tx.run(
        `INSERT INTO ${s}.job_labour (job_id, work_date, mechanic, hours, rate, amount) VALUES ${placeholders}`,
        flat
      );
      rowsInserted += slice.length;
    }

    if (affectedJobIds.size > 0) {
      await refreshJobCardsTotalsPg(tx, [...affectedJobIds], s);
    }
  };

  if (typeof rawWorkshopDb.withTransaction === 'function') {
    await rawWorkshopDb.withTransaction(async (tx) => {
      await tx.query(`SET LOCAL search_path TO ${s}, core, public`);
      await doWork(tx);
    });
  } else {
    await doWork(rawWorkshopDb);
  }

  return {
    ym: monthKey,
    rows_inserted: rowsInserted,
    jobs_refreshed: affectedJobIds.size,
  };
}

module.exports = {
  toIsoDate,
  loadLabourRateContextPg,
  computeEntryLabour,
  refreshJobCardsTotalsPg,
  syncJobLabourForMonthPg,
};
