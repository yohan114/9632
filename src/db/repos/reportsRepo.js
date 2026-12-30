'use strict';

const { runtimeDb, coreDb, workshopDb } = require('../runtime');
const config = require('../../config');
const money = require('../../lib/money');
const CanonicalCostingService = require('../../services/costing/CanonicalCostingService');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');

const isPg = () => true;
const round = (n) => Math.round((Number(n) || 0) * 100) / 100;
const daysAgoISO = (n) => new Date(Date.now() - n * 86400 * 1000).toISOString().slice(0, 10);

function wsFilterClause(col, ws) {
  if (ws == null) return { sql: '', params: [] };
  const list = (Array.isArray(ws) ? ws : [ws]).map(Number).filter(Number.isFinite);
  if (!list.length) return { sql: '', params: [] };
  if (list.length === 1) return { sql: ` AND ${col} = ?`, params: [list[0]] };
  return { sql: ` AND ${col} IN (${list.map(() => '?').join(',')})`, params: list };
}

async function serviceDue() {
  const rows = await coreDb().all(`
    SELECT ss.asset_id, ss.machine_label, ss.interval_hours, ss.expected_cost,
           a.code AS asset_code, a.running_hours, p.name AS project_name
      FROM core.service_specs ss
      JOIN core.assets a ON a.id = ss.asset_id
      LEFT JOIN core.projects p ON p.id = a.current_project_id
     WHERE ss.interval_hours IS NOT NULL AND ss.interval_hours > 0
  `);
  return rows
    .map((r) => {
      const rh = Number(r.running_hours) || 0;
      const ih = Number(r.interval_hours) || 0;
      const over = rh - ih;
      return {
        asset_id: Number(r.asset_id),
        asset_code: r.asset_code,
        machine_label: r.machine_label,
        project: r.project_name,
        running_hours: rh,
        interval_hours: ih,
        due: rh >= ih,
        overdue_by: over > 0 ? round(over) : 0,
        hours_remaining: over < 0 ? round(-over) : 0,
        expected_cost: r.expected_cost == null ? null : Number(r.expected_cost),
      };
    })
    .sort((a, b) => (b.due ? 1 : 0) - (a.due ? 1 : 0) || b.overdue_by - a.overdue_by || a.hours_remaining - b.hours_remaining);
}

async function unusualConsumption(user, factor = config.anomalyConsumptionFactor, opts = {}) {
  const db = await workshopDb(user);
  const s = db.schema;
  const oilWs = `COALESCE((SELECT jx.workshop_id FROM ${s}.job_cards jx WHERE jx.id = sl.job_id), sl.store_id)`;
  const f = wsFilterClause(oilWs, opts.ws);
  const recentDays = 30;
  const baselineDays = config.forecastWindowDays;
  const recentSince = daysAgoISO(recentDays);
  const baselineSince = daysAgoISO(recentDays + baselineDays);

  const rows = await db.all(`
    WITH agg AS (
      SELECT sl.asset_id, sl.product_id, a.code AS asset_code, pr.name AS product_name, pr.unit,
             COALESCE(SUM(CASE WHEN sl.txn_date >= ? THEN ABS(sl.qty) ELSE 0 END), 0)::double precision AS recent_q,
             COALESCE(SUM(CASE WHEN sl.txn_date < ? THEN ABS(sl.qty) ELSE 0 END), 0)::double precision AS base_q,
             COUNT(*) FILTER (WHERE sl.txn_date < ?)::int AS base_n
        FROM ${s}.stock_ledger sl
        JOIN core.assets a ON a.id = sl.asset_id
        JOIN core.products pr ON pr.id = sl.product_id
       WHERE sl.kind = 'issue' AND sl.asset_id IS NOT NULL AND sl.txn_date >= ?${f.sql}
       GROUP BY sl.asset_id, sl.product_id, a.code, pr.name, pr.unit
    )
    SELECT asset_code, product_name, unit, recent_q, base_q, base_n
      FROM agg
     WHERE recent_q > 0 AND base_n >= 1 AND base_q > 0
  `, [recentSince, recentSince, recentSince, baselineSince, ...f.params]);

  const out = [];
  for (const r of rows) {
    const recentRate = Number(r.recent_q) / recentDays;
    const baseRate = Number(r.base_q) / baselineDays;
    if (recentRate > factor * baseRate) {
      out.push({
        asset_code: r.asset_code,
        product_name: r.product_name,
        unit: r.unit,
        recent_qty: round(r.recent_q),
        recent_rate: round(recentRate),
        baseline_rate: round(baseRate),
        ratio: round(recentRate / baseRate),
      });
    }
  }
  return out.sort((a, b) => b.ratio - a.ratio);
}

async function duplicateMrn(user, opts = {}) {
  const db = await workshopDb(user);
  const s = db.schema;
  const f = wsFilterClause('m.workshop_id', opts.ws);
  const [duplicate_numbers, likely_double_entries] = await Promise.all([
    db.all(
      `SELECT m.mrn_no, COUNT(*)::int AS c FROM ${s}.mrn m WHERE 1 = 1${f.sql} GROUP BY m.mrn_no HAVING COUNT(*) > 1`,
      f.params
    ),
    db.all(`
      SELECT a.code AS asset_code, ml.description, ml.qty, m.req_date, COUNT(*)::int AS c,
             STRING_AGG(m.mrn_no, ',') AS mrn_nos
        FROM ${s}.mrn_lines ml
        JOIN ${s}.mrn m ON m.id = ml.mrn_id
        LEFT JOIN core.assets a ON a.id = m.asset_id
       WHERE 1 = 1${f.sql}
       GROUP BY m.asset_id, a.code, ml.description, ml.qty, m.req_date
      HAVING COUNT(*) > 1
    `, f.params),
  ]);
  return { duplicate_numbers, likely_double_entries };
}

async function grnPriceSpikes(user, factor = config.anomalyPriceSpikeFactor, opts = {}) {
  const db = await workshopDb(user);
  const s = db.schema;
  const grnWs = `COALESCE((SELECT mx.workshop_id FROM ${s}.mrn mx WHERE mx.id = g.mrn_id), g.store_id)`;
  const f = wsFilterClause(grnWs, opts.ws);
  const rows = await db.all(`
    WITH priced AS (
      SELECT g.id, g.store_item_id, g.description, g.unit_price::double precision AS unit_price
        FROM ${s}.grn g
       WHERE g.unit_price IS NOT NULL${f.sql}
    ),
    stats AS (
      SELECT id, store_item_id, description, unit_price,
             SUM(unit_price) OVER (PARTITION BY store_item_id) AS item_sum,
             COUNT(*) OVER (PARTITION BY store_item_id) AS item_cnt,
             SUM(unit_price) OVER (PARTITION BY description) AS desc_sum,
             COUNT(*) OVER (PARTITION BY description) AS desc_cnt
        FROM priced
    ),
    scored AS (
      SELECT id, description, unit_price,
             CASE
               WHEN store_item_id IS NOT NULL AND store_item_id <> 0 AND item_cnt > 1
                 THEN (item_sum - unit_price) / (item_cnt - 1)
               WHEN (store_item_id IS NULL OR store_item_id = 0) AND description IS NOT NULL AND desc_cnt > 1
                 THEN (desc_sum - unit_price) / (desc_cnt - 1)
               ELSE NULL
             END AS baseline_avg
        FROM stats
    )
    SELECT id, description, unit_price, baseline_avg
      FROM scored
     WHERE baseline_avg IS NOT NULL AND baseline_avg > 0 AND unit_price > ? * baseline_avg
     ORDER BY (unit_price / baseline_avg) DESC, id ASC
  `, [...f.params, Number(factor)]);

  return rows.map((r) => ({
    grn_id: Number(r.id),
    item: r.description,
    unit_price: round(r.unit_price),
    baseline_avg: round(r.baseline_avg),
    ratio: round(Number(r.unit_price) / Number(r.baseline_avg)),
  }));
}

async function integrityCheck(user, opts = {}) {
  const db = await workshopDb(user);
  const s = db.schema;
  const issues = [];
  const add = (type, detail) => issues.push({ type, detail });
  const jf = wsFilterClause('jc.workshop_id', opts.ws);
  const oilWs = `COALESCE((SELECT jx.workshop_id FROM ${s}.job_cards jx WHERE jx.id = sl.job_id), sl.store_id)`;
  const sf = wsFilterClause(oilWs, opts.ws);

  const [orphanJobs, orphanLedger, closedNoSnap, reconcileRows] = await Promise.all([
    db.all(
      `SELECT jc.id, jc.job_no FROM ${s}.job_cards jc
        WHERE jc.asset_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM core.assets a WHERE a.id = jc.asset_id)${jf.sql}`,
      jf.params
    ),
    db.all(
      `SELECT sl.id FROM ${s}.stock_ledger sl
        WHERE NOT EXISTS (SELECT 1 FROM core.products p WHERE p.id = sl.product_id)${sf.sql}`,
      sf.params
    ),
    db.all(
      `SELECT jc.job_no FROM ${s}.job_cards jc
        WHERE jc.status = 'CLOSED' AND NOT EXISTS (SELECT 1 FROM ${s}.job_costs c WHERE c.job_id = jc.id)${jf.sql}`,
      jf.params
    ),
    opts.ws == null
      ? db.all(`
          WITH agg AS (
            SELECT product_id,
                   SUM(qty)::double precision AS running_sum,
                   (ARRAY_AGG(balance_after::double precision ORDER BY id DESC))[1] AS last_balance
              FROM ${s}.stock_ledger
             GROUP BY product_id
          )
          SELECT p.name, agg.running_sum, agg.last_balance
            FROM agg
            JOIN core.products p ON p.id = agg.product_id
           WHERE ABS(agg.running_sum - agg.last_balance) > 0.001
        `)
      : Promise.resolve([]),
  ]);

  for (const j of orphanJobs) add('orphan_job_asset', `Job ${j.job_no} references a missing asset`);
  for (const l of orphanLedger) add('orphan_ledger_product', `Stock ledger #${l.id} references a missing product`);
  for (const j of closedNoSnap) add('closed_without_snapshot', `Closed job ${j.job_no} has no cost snapshot`);
  for (const r of reconcileRows) {
    add('ledger_reconcile', `Product "${r.name}": running sum ${round(r.running_sum)} ≠ last balance ${round(r.last_balance)}`);
  }
  return { issues, count: issues.length };
}

async function hydraulicAttentionDetails() {
  const empty = { pending_labour_bills: [], low_stock: [], recon_overlaps: [], pending_reclassifications: [] };
  if (!config.hydraulicEnabled) return empty;
  try {
    const hdb = runtimeDb().withSchema('hydraulic');
    const [pending_labour_bills, low_stock, pending_reclassifications] = await Promise.all([
      hdb.all(`
        SELECT "BillID", "BillNo", "Status", "JobCount", "TotalAmount", "CreatedAt", "CreatedBy"
          FROM "hydraulic"."LabourBills"
         WHERE "Status" <> 'CLOSED'
         ORDER BY "BillID" DESC
         LIMIT 30
      `),
      hdb.all(`
        SELECT "InventoryID", "UniqueID", "ProductName", "SpecificationCode", "Qty", "ReorderLevel", "Unit"
          FROM "hydraulic"."Inventory"
         WHERE COALESCE("Qty", 0) <= COALESCE("ReorderLevel", 5)
         ORDER BY "Qty" ASC, "ProductName" ASC
         LIMIT 40
      `),
      hdb.all(`
        SELECT "InvoiceID", "InvoiceNo", "InvoiceDate", "BilledToName", "GrandTotal"
          FROM "hydraulic"."Invoices"
         WHERE "Status" = 'Pending Approval'
         ORDER BY "InvoiceID" DESC
         LIMIT 20
      `),
    ]);
    return { pending_labour_bills, low_stock, recon_overlaps: [], pending_reclassifications };
  } catch (err) {
    rethrowIfPgSqlError(err);
    return empty;
  }
}

async function warrantyRadar(user, daysAhead = 60, opts = {}) {
  const db = await workshopDb(user);
  const s = db.schema;
  const today = new Date().toISOString().slice(0, 10);
  const targetDate = new Date(Date.now() + daysAhead * 86400 * 1000).toISOString().slice(0, 10);
  const storeSql = opts.store ? ' AND COALESCE(b.store_id, 1) = ?' : '';
  const sp = opts.store ? [Number(opts.store)] : [];
  const [expiring, idle_in_store] = await Promise.all([
    db.all(`
      SELECT b.*, a.code AS current_asset_code, a.code AS asset_code
        FROM ${s}.batteries b
        LEFT JOIN core.assets a ON a.id = b.current_asset_id
       WHERE b.warranty_date IS NOT NULL AND b.warranty_date >= ? AND b.warranty_date <= ?
         AND b.state <> 'decommissioned'${storeSql}
       ORDER BY b.warranty_date
    `, [today, targetDate, ...sp]),
    db.all(
      `SELECT b.* FROM ${s}.batteries b WHERE b.state = 'in_store'${storeSql} ORDER BY b.serial_no`,
      sp
    ),
  ]);
  return { expiring, idle_in_store };
}

async function needsAttentionSummary(user, opts = {}) {
  const ws = opts.ws == null ? null : opts.ws;
  const db = await workshopDb(user);
  const s = db.schema;
  const wf = wsFilterClause('j.workshop_id', ws);
  const [due, uc, dup, spikes, integ, conflicts, hyd] = await Promise.all([
    serviceDue(),
    unusualConsumption(user, undefined, { ws }),
    duplicateMrn(user, { ws }),
    grnPriceSpikes(user, undefined, { ws }),
    integrityCheck(user, { ws }),
    db.all(`
      SELECT j.asset_id, COUNT(*)::int AS c
        FROM ${s}.job_cards j
       WHERE j.asset_id IS NOT NULL AND j.status NOT IN ('CLOSED', 'REJECTED', 'PARTIALLY_CLOSED')${wf.sql}
       GROUP BY j.asset_id
      HAVING COUNT(*) > 1
    `, wf.params),
    config.hydraulicEnabled ? hydraulicAttentionDetails() : Promise.resolve(null),
  ]);
  const summary = {
    service_due: due.filter((r) => r.due).length,
    unusual_consumption: uc.length,
    duplicate_mrn: dup.duplicate_numbers.length + dup.likely_double_entries.length,
    grn_price_spikes: spikes.length,
    integrity_issues: integ.count,
    vehicle_conflicts: conflicts.length,
  };
  if (hyd) {
    summary.hydraulic_labour_bills = hyd.pending_labour_bills.length;
    summary.hydraulic_low_stock = hyd.low_stock.length;
    summary.hydraulic_recon_overlaps = hyd.recon_overlaps.length;
  }
  return summary;
}

async function costByProject(user, opts = {}) {
  const db = await workshopDb(user);
  const core = coreDb();
  const s = db.schema;
  const f = wsFilterClause('j.workshop_id', opts.ws);
  if (CanonicalCostingService.isCanonicalCostingEnabled()) {
    const schemas = opts.ws == null ? await CanonicalCostingService.resolveTargetSchemas(core, 'all') : [s];
    const nested = await Promise.all(schemas.map((sc) => core.all(`
      SELECT j.project_id, COALESCE(p.name, '(unassigned)') AS project,
             COALESCE(SUM(COALESCE(jc.labour_cost, j.labour_cost, 0)), 0)::double precision AS labour,
             COALESCE(SUM(COALESCE(jc.material_cost, j.material_cost, 0)), 0)::double precision AS material,
             COALESCE(SUM(COALESCE(jc.oil_cost, j.oil_cost, 0)), 0)::double precision AS oil,
             COALESCE(SUM(COALESCE(jc.general_cost, j.general_cost, 0)), 0)::double precision AS general,
             COALESCE(SUM(COALESCE(jc.external_cost, j.external_cost, 0)), 0)::double precision AS external,
             COALESCE(SUM(COALESCE(jc.other_cost, j.other_cost, 0)), 0)::double precision AS other,
             COALESCE(SUM(COALESCE(jc.total_cost, j.total_cost, 0)), 0)::double precision AS total,
             COUNT(*)::int AS job_count
        FROM "${sc}".job_cards j
        LEFT JOIN "${sc}".job_costs jc ON jc.job_id = j.id
        LEFT JOIN core.projects p ON p.id = j.project_id
       WHERE COALESCE(j.status, '') <> 'REJECTED'${f.sql}
       GROUP BY j.project_id, p.name
    `, f.params)));
    const merged = new Map();
    for (const rows of nested) {
      for (const r of rows) {
        const key = `${r.project_id ?? 'null'}:${r.project}`;
        const acc = merged.get(key) || { project_id: r.project_id, project: r.project, labour: 0, material: 0, oil: 0, general: 0, external: 0, other: 0, total: 0, job_count: 0 };
        acc.labour = money.add(acc.labour, r.labour);
        acc.material = money.add(acc.material, r.material);
        acc.oil = money.add(acc.oil, r.oil);
        acc.general = money.add(acc.general, r.general);
        acc.external = money.add(acc.external, r.external);
        acc.other = money.add(acc.other, r.other);
        acc.total = money.add(acc.total, r.total);
        acc.job_count += Number(r.job_count || 0);
        merged.set(key, acc);
      }
    }
    return [...merged.values()].sort((a, b) => b.total - a.total);
  }
  return db.all(`
    SELECT j.project_id, COALESCE(p.name, '(unassigned)') AS project,
           COALESCE(SUM(j.labour_cost), 0)::double precision AS labour,
           COALESCE(SUM(j.material_cost), 0)::double precision AS material,
           COALESCE(SUM(j.oil_cost), 0)::double precision AS oil,
           COALESCE(SUM(j.general_cost), 0)::double precision AS general,
           COALESCE(SUM(j.external_cost), 0)::double precision AS external,
           COALESCE(SUM(j.other_cost), 0)::double precision AS other,
           COALESCE(SUM(j.total_cost), 0)::double precision AS total,
           COUNT(*)::int AS job_count
      FROM ${s}.job_cards j
      LEFT JOIN core.projects p ON p.id = j.project_id
     WHERE 1 = 1${f.sql}
     GROUP BY j.project_id, p.name
     ORDER BY total DESC
  `, f.params);
}

async function costByAsset(user, opts = {}) {
  const db = await workshopDb(user);
  const core = coreDb();
  const s = db.schema;
  const f = wsFilterClause('j.workshop_id', opts.ws);
  if (CanonicalCostingService.isCanonicalCostingEnabled()) {
    const schemas = opts.ws == null ? await CanonicalCostingService.resolveTargetSchemas(core, 'all') : [s];
    const nested = await Promise.all(schemas.map((sc) => core.all(`
      SELECT j.asset_id, a.code AS asset_code,
             COALESCE(SUM(COALESCE(jc.labour_cost, j.labour_cost, 0)), 0)::double precision AS labour,
             COALESCE(SUM(COALESCE(jc.material_cost, j.material_cost, 0)), 0)::double precision AS material,
             COALESCE(SUM(COALESCE(jc.oil_cost, j.oil_cost, 0)), 0)::double precision AS oil,
             COALESCE(SUM(COALESCE(jc.general_cost, j.general_cost, 0)), 0)::double precision AS general,
             COALESCE(SUM(COALESCE(jc.external_cost, j.external_cost, 0)), 0)::double precision AS external,
             COALESCE(SUM(COALESCE(jc.other_cost, j.other_cost, 0)), 0)::double precision AS other,
             COALESCE(SUM(COALESCE(jc.total_cost, j.total_cost, 0)), 0)::double precision AS total,
             COUNT(*)::int AS job_count
        FROM "${sc}".job_cards j
        LEFT JOIN "${sc}".job_costs jc ON jc.job_id = j.id
        LEFT JOIN core.assets a ON a.id = j.asset_id
       WHERE COALESCE(j.status, '') <> 'REJECTED'${f.sql}
       GROUP BY j.asset_id, a.code
    `, f.params)));
    const merged = new Map();
    for (const rows of nested) {
      for (const r of rows) {
        const key = `${r.asset_id ?? 'null'}:${r.asset_code ?? ''}`;
        const acc = merged.get(key) || { asset_id: r.asset_id, asset_code: r.asset_code, labour: 0, material: 0, oil: 0, general: 0, external: 0, other: 0, total: 0, job_count: 0 };
        acc.labour = money.add(acc.labour, r.labour);
        acc.material = money.add(acc.material, r.material);
        acc.oil = money.add(acc.oil, r.oil);
        acc.general = money.add(acc.general, r.general);
        acc.external = money.add(acc.external, r.external);
        acc.other = money.add(acc.other, r.other);
        acc.total = money.add(acc.total, r.total);
        acc.job_count += Number(r.job_count || 0);
        merged.set(key, acc);
      }
    }
    return [...merged.values()].sort((a, b) => b.total - a.total);
  }
  return db.all(`
    SELECT j.asset_id, a.code AS asset_code,
           COALESCE(SUM(j.labour_cost), 0)::double precision AS labour,
           COALESCE(SUM(j.material_cost), 0)::double precision AS material,
           COALESCE(SUM(j.oil_cost), 0)::double precision AS oil,
           COALESCE(SUM(j.general_cost), 0)::double precision AS general,
           COALESCE(SUM(j.external_cost), 0)::double precision AS external,
           COALESCE(SUM(j.other_cost), 0)::double precision AS other,
           COALESCE(SUM(j.total_cost), 0)::double precision AS total,
           COUNT(*)::int AS job_count
      FROM ${s}.job_cards j
      LEFT JOIN core.assets a ON a.id = j.asset_id
     WHERE 1 = 1${f.sql}
     GROUP BY j.asset_id, a.code
     ORDER BY total DESC
  `, f.params);
}

async function costBySite(user, opts = {}) {
  const db = await workshopDb(user);
  const core = coreDb();
  const s = db.schema;
  const f = wsFilterClause('j.workshop_id', opts.ws);
  if (CanonicalCostingService.isCanonicalCostingEnabled()) {
    const schemas = opts.ws == null ? await CanonicalCostingService.resolveTargetSchemas(core, 'all') : [s];
    const nested = await Promise.all(schemas.map((sc) => core.all(`
      SELECT COALESCE(NULLIF(TRIM(j.site), ''), '(no site)') AS site,
             COALESCE(SUM(COALESCE(jc.labour_cost, j.labour_cost, 0)), 0)::double precision AS labour,
             COALESCE(SUM(COALESCE(jc.material_cost, j.material_cost, 0)), 0)::double precision AS material,
             COALESCE(SUM(COALESCE(jc.oil_cost, j.oil_cost, 0)), 0)::double precision AS oil,
             COALESCE(SUM(COALESCE(jc.general_cost, j.general_cost, 0)), 0)::double precision AS general,
             COALESCE(SUM(COALESCE(jc.external_cost, j.external_cost, 0)), 0)::double precision AS external,
             COALESCE(SUM(COALESCE(jc.other_cost, j.other_cost, 0)), 0)::double precision AS other,
             COALESCE(SUM(COALESCE(jc.total_cost, j.total_cost, 0)), 0)::double precision AS total,
             COUNT(*)::int AS jobs
        FROM "${sc}".job_cards j
        LEFT JOIN "${sc}".job_costs jc ON jc.job_id = j.id
       WHERE COALESCE(j.status, '') <> 'REJECTED'${f.sql}
       GROUP BY COALESCE(NULLIF(TRIM(j.site), ''), '(no site)')
    `, f.params)));
    const merged = new Map();
    for (const rows of nested) {
      for (const r of rows) {
        const acc = merged.get(r.site) || { site: r.site, labour: 0, material: 0, oil: 0, general: 0, external: 0, other: 0, total: 0, jobs: 0 };
        acc.labour = money.add(acc.labour, r.labour);
        acc.material = money.add(acc.material, r.material);
        acc.oil = money.add(acc.oil, r.oil);
        acc.general = money.add(acc.general, r.general);
        acc.external = money.add(acc.external, r.external);
        acc.other = money.add(acc.other, r.other);
        acc.total = money.add(acc.total, r.total);
        acc.jobs += Number(r.jobs || 0);
        merged.set(r.site, acc);
      }
    }
    return [...merged.values()].sort((a, b) => b.total - a.total);
  }
  return db.all(`
    SELECT COALESCE(NULLIF(TRIM(j.site), ''), '(no site)') AS site,
           COALESCE(SUM(j.labour_cost), 0)::double precision AS labour,
           COALESCE(SUM(j.material_cost), 0)::double precision AS material,
           COALESCE(SUM(j.oil_cost), 0)::double precision AS oil,
           COALESCE(SUM(j.general_cost), 0)::double precision AS general,
           COALESCE(SUM(j.external_cost), 0)::double precision AS external,
           COALESCE(SUM(j.other_cost), 0)::double precision AS other,
           COALESCE(SUM(j.total_cost), 0)::double precision AS total,
           COUNT(*)::int AS jobs
      FROM ${s}.job_cards j
     WHERE 1 = 1${f.sql}
     GROUP BY COALESCE(NULLIF(TRIM(j.site), ''), '(no site)')
     ORDER BY total DESC
  `, f.params);
}

async function costBySource(user, opts = {}) {
  const db = await workshopDb(user);
  const s = db.schema;
  const grnWs = `COALESCE((SELECT mx.workshop_id FROM ${s}.mrn mx WHERE mx.id = g.mrn_id), g.store_id)`;
  const f = wsFilterClause(grnWs, opts.ws);
  return db.all(`
    SELECT CASE
             WHEN g.purchase_source_norm IN ('head_office', 'direct_purchase', 'mixed') THEN 'Head Office'
             WHEN g.purchase_source_norm IN ('local_purchase', 'local_store') THEN 'Local Purchase'
             ELSE '(unspecified)'
           END AS purchase_source,
           COALESCE(SUM(g.qty * g.unit_price), 0)::double precision AS total,
           COUNT(*)::int AS lines
      FROM ${s}.grn g
      LEFT JOIN ${s}.mrn m ON m.id = g.mrn_id
     WHERE g.unit_price IS NOT NULL${f.sql}
     GROUP BY 1
     ORDER BY total DESC
  `, f.params);
}

async function dashboard(req) {
  const user = req.user;
  const db = await workshopDb(user);
  const s = db.schema;
  const permissions = require('../../lib/permissions');
  const { hasCap } = require('../../lib/auth');
  const sees = (section) => permissions.meets(permissions.effectiveLevel(user, section), 'view');
  const seesJobs = sees('jobs');
  const isAdm = user && Array.isArray(user.roles) && user.roles.includes('admin');
  const canSeeHydraulic = config.hydraulicEnabled && (isAdm || (sees('hydraulic') && (hasCap(user, 'hydraulic.view') || hasCap(user, 'hydraulic.report.operational'))));
  const ym = new Date().toISOString().slice(0, 7);

  const fetchHydraulicSummary = async () => {
    if (!canSeeHydraulic) return null;
    try {
      const hdb = runtimeDb().withSchema('hydraulic');
      const [jobsRow, invMonthRows, invAllRow, lbRow, stockRow, reconRow] = await Promise.all([
        hdb.get(`SELECT COUNT(*)::int AS open_jobs FROM "hydraulic"."JobCards" WHERE "Status" NOT IN ('invoiced', 'cancelled')`),
        hdb.all(`
          SELECT COALESCE("IsInternal", 0)::int AS is_internal,
                 COUNT(*)::int AS cnt,
                 COALESCE(SUM("GrandTotal"), 0)::double precision AS total
            FROM "hydraulic"."Invoices"
           WHERE UPPER(COALESCE("Status", '')) IN ('FINALIZED', 'FINAL')
             AND SUBSTRING(COALESCE("InvoiceDate", '') FROM 1 FOR 7) = ?
           GROUP BY COALESCE("IsInternal", 0)
        `, [ym]),
        hdb.get(`SELECT COUNT(*)::int AS invoices, COALESCE(SUM("GrandTotal"), 0)::double precision AS total_billed FROM "hydraulic"."Invoices" WHERE UPPER(COALESCE("Status", '')) IN ('FINALIZED', 'FINAL')`),
        hdb.get(`SELECT COUNT(*)::int AS cnt, COALESCE(SUM("TotalAmount"), 0)::double precision AS total FROM "hydraulic"."LabourBills" WHERE "Status" <> 'CLOSED'`),
        hdb.get(`
          SELECT COUNT(*)::int AS sku_count,
                 COUNT(*) FILTER (WHERE COALESCE("Qty", 0) <= COALESCE("ReorderLevel", 5))::int AS low_count
            FROM "hydraulic"."Inventory"
        `),
        hdb.get(`
          SELECT COUNT(*)::int AS pending
            FROM "hydraulic"."Invoices"
           WHERE COALESCE("IsInternal", 0) = 1
             AND UPPER(COALESCE("Status", '')) IN ('FINALIZED', 'FINAL')
             AND COALESCE("W1CostStatus", 'PENDING_REVIEW') = 'PENDING_REVIEW'
        `),
      ]);
      const extM = invMonthRows.find((r) => Number(r.is_internal) === 0) || { cnt: 0, total: 0 };
      const intM = invMonthRows.find((r) => Number(r.is_internal) === 1) || { cnt: 0, total: 0 };
      return {
        monthKey: ym,
        monthExternalRevenue: round(extM.total),
        monthExternalInvoices: Number(extM.cnt || 0),
        monthInternalWorkValue: round(intM.total),
        monthInternalInvoices: Number(intM.cnt || 0),
        pendingLabourBillsCount: Number(lbRow?.cnt || 0),
        pendingLabourBillsAmount: round(lbRow?.total || 0),
        lowStockCount: Number(stockRow?.low_count || 0),
        inventorySkuCount: Number(stockRow?.sku_count || 0),
        reconciliation: { pending: Number(reconRow?.pending || 0) },
        open_jobs: Number(jobsRow?.open_jobs || 0),
        invoices: Number(invAllRow?.invoices || 0),
        total_billed: round(invAllRow?.total_billed || 0),
      };
    } catch (err) {
      rethrowIfPgSqlError(err);
      return null;
    }
  };

  const [
    jobs_by_status,
    awaitingRows,
    lowOilRows,
    warrantyData,
    month_cost_by_project,
    openJobsRow,
    partlyClosedRows,
    closedMonthRow,
    fieldStatsRow,
    hydraulic_summary,
    needs_attention,
  ] = await Promise.all([
    seesJobs
      ? db.all(`SELECT j.status, COUNT(*)::int AS count FROM ${s}.job_cards j GROUP BY j.status`)
      : Promise.resolve([]),
    seesJobs
      ? db.all(`
          SELECT j.id, j.job_no, a.code AS asset_code
            FROM ${s}.job_cards j
            LEFT JOIN core.assets a ON a.id = j.asset_id
           WHERE j.status = 'WORK_COMPLETE'
           ORDER BY j.id DESC
        `)
      : Promise.resolve([]),
    sees('oil')
      ? db.all(`
          SELECT p.id, p.name, p.unit,
                 COALESCE(p.reorder_level, 0)::double precision AS reorder_level,
                 COALESCE(sl.balance_after, 0)::double precision AS balance
            FROM core.products p
            LEFT JOIN LATERAL (
              SELECT balance_after
                FROM ${s}.stock_ledger
               WHERE product_id = p.id
               ORDER BY id DESC
               LIMIT 1
            ) sl ON TRUE
           WHERE COALESCE(p.reorder_level, 0) > 0
             AND COALESCE(sl.balance_after, 0) <= COALESCE(p.reorder_level, 0)
           ORDER BY p.id
        `)
      : Promise.resolve([]),
    sees('batteries')
      ? warrantyRadar(user, 60)
      : Promise.resolve({ expiring: [] }),
    sees('reports')
      ? db.all(`
          SELECT COALESCE(p.name, '(unassigned)') AS project,
                 COALESCE(SUM(j.total_cost), 0)::double precision AS total
            FROM ${s}.job_cards j
            LEFT JOIN core.projects p ON p.id = j.project_id
           WHERE TO_CHAR(j.requested_at, 'YYYY-MM') = TO_CHAR(CURRENT_TIMESTAMP, 'YYYY-MM')
           GROUP BY j.project_id, p.name
           ORDER BY total DESC
        `)
      : Promise.resolve([]),
    seesJobs
      ? db.get(`SELECT COUNT(*)::int AS c FROM ${s}.job_cards j WHERE j.status NOT IN ('CLOSED', 'REJECTED', 'PARTIALLY_CLOSED')`)
      : Promise.resolve(null),
    seesJobs
      ? db.all(`
          SELECT j.id, j.job_no, j.partial_closed_at, a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec
            FROM ${s}.job_cards j
            LEFT JOIN core.assets a ON a.id = j.asset_id
           WHERE j.status = 'PARTIALLY_CLOSED'
           ORDER BY j.partial_closed_at, j.id
        `)
      : Promise.resolve([]),
    seesJobs
      ? db.get(`SELECT COUNT(*)::int AS c FROM ${s}.job_cards j WHERE j.status = 'CLOSED' AND TO_CHAR(j.closed_at, 'YYYY-MM') = TO_CHAR(CURRENT_TIMESTAMP, 'YYYY-MM')`)
      : Promise.resolve(null),
    db.get(`
      SELECT COUNT(*) FILTER (WHERE field = TRUE)::int AS has_field,
             COUNT(*) FILTER (WHERE field = TRUE AND breakdown = TRUE AND status NOT IN ('CLOSED', 'REJECTED', 'WORK_COMPLETE'))::int AS field_down
        FROM ${s}.job_cards
    `),
    fetchHydraulicSummary(),
    sees('attention') ? needsAttentionSummary(user, {}) : Promise.resolve({}),
  ]);

  const awaiting = awaitingRows.map((j) => ({ ...j, missing_count: 0 }));
  const low_stock_oil = lowOilRows.map((p) => ({
    id: Number(p.id),
    name: p.name,
    unit: p.unit,
    balance: Number(p.balance),
    reorder_level: Number(p.reorder_level),
  }));
  const batteries_warranty = (warrantyData.expiring || []).map((b) => ({
    serial_no: b.serial_no,
    warranty_date: b.warranty_date,
    asset_code: b.asset_code,
  }));
  const open_jobs_count = seesJobs ? Number(openJobsRow?.c || 0) : null;
  const partly_closed = partlyClosedRows.map((j) => ({ ...j, missing_count: 0 }));
  const closed_this_month_count = seesJobs ? Number(closedMonthRow?.c || 0) : null;
  const field_down = Number(fieldStatsRow?.has_field || 0) > 0 ? Number(fieldStatsRow?.field_down || 0) : null;

  return {
    jobs_by_status,
    awaiting_price: awaiting,
    low_stock_oil,
    batteries_warranty,
    month_cost_by_project,
    open_jobs_count,
    closed_this_month_count,
    partly_closed,
    ready_to_close: seesJobs ? 0 : null,
    attendance_today: null,
    field_down,
    hydraulic_summary,
    needs_attention,
  };
}

async function wsFile(ws) {
  if (!ws) return '';
  const row = await coreDb().get('SELECT code FROM core.workshops WHERE id = ?', [Number(ws)]);
  return row && row.code ? '-' + row.code : '';
}

module.exports = {
  isPg,
  serviceDue,
  unusualConsumption,
  duplicateMrn,
  grnPriceSpikes,
  integrityCheck,
  hydraulicAttentionDetails,
  warrantyRadar,
  needsAttentionSummary,
  costByProject,
  costByAsset,
  costBySite,
  costBySource,
  dashboard,
  wsFile,
};
