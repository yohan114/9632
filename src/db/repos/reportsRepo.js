'use strict';

const { clientName } = require('../adapter');
const { runtimeDb, coreDb, workshopDb } = require('../runtime');
const config = require('../../config');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');

const isPg = () => clientName === 'postgres';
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

  const pairs = await db.all(`
    SELECT sl.asset_id, sl.product_id, a.code AS asset_code, pr.name AS product_name, pr.unit
      FROM ${s}.stock_ledger sl
      JOIN core.assets a ON a.id = sl.asset_id
      JOIN core.products pr ON pr.id = sl.product_id
     WHERE sl.kind = 'issue' AND sl.asset_id IS NOT NULL AND sl.txn_date >= ?${f.sql}
     GROUP BY sl.asset_id, sl.product_id, a.code, pr.name, pr.unit
  `, [recentSince, ...f.params]);

  const out = [];
  for (const p of pairs) {
    const recent = await db.get(
      `SELECT COALESCE(SUM(ABS(sl.qty)), 0)::double precision AS q FROM ${s}.stock_ledger sl
        WHERE sl.asset_id = ? AND sl.product_id = ? AND sl.kind = 'issue' AND sl.txn_date >= ?${f.sql}`,
      [p.asset_id, p.product_id, recentSince, ...f.params]
    );
    const base = await db.get(
      `SELECT COALESCE(SUM(ABS(sl.qty)), 0)::double precision AS q, COUNT(*)::int AS n FROM ${s}.stock_ledger sl
        WHERE sl.asset_id = ? AND sl.product_id = ? AND sl.kind = 'issue' AND sl.txn_date >= ? AND sl.txn_date < ?${f.sql}`,
      [p.asset_id, p.product_id, baselineSince, recentSince, ...f.params]
    );
    if (!base || Number(base.n) < 1 || Number(base.q) <= 0) continue;
    const recentRate = Number(recent.q) / recentDays;
    const baseRate = Number(base.q) / baselineDays;
    if (recentRate > factor * baseRate) {
      out.push({
        asset_code: p.asset_code,
        product_name: p.product_name,
        unit: p.unit,
        recent_qty: round(recent.q),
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
  const duplicate_numbers = await db.all(
    `SELECT m.mrn_no, COUNT(*)::int AS c FROM ${s}.mrn m WHERE 1 = 1${f.sql} GROUP BY m.mrn_no HAVING COUNT(*) > 1`,
    f.params
  );
  const likely_double_entries = await db.all(`
    SELECT a.code AS asset_code, ml.description, ml.qty, m.req_date, COUNT(*)::int AS c,
           STRING_AGG(m.mrn_no, ',') AS mrn_nos
      FROM ${s}.mrn_lines ml
      JOIN ${s}.mrn m ON m.id = ml.mrn_id
      LEFT JOIN core.assets a ON a.id = m.asset_id
     WHERE 1 = 1${f.sql}
     GROUP BY m.asset_id, a.code, ml.description, ml.qty, m.req_date
    HAVING COUNT(*) > 1
  `, f.params);
  return { duplicate_numbers, likely_double_entries };
}

async function grnPriceSpikes(user, factor = config.anomalyPriceSpikeFactor, opts = {}) {
  const db = await workshopDb(user);
  const s = db.schema;
  const grnWs = `COALESCE((SELECT mx.workshop_id FROM ${s}.mrn mx WHERE mx.id = g.mrn_id), g.store_id)`;
  const f = wsFilterClause(grnWs, opts.ws);
  const grns = await db.all(
    `SELECT g.id, g.store_item_id, g.description, g.unit_price::double precision AS unit_price
       FROM ${s}.grn g WHERE g.unit_price IS NOT NULL${f.sql} ORDER BY g.id`,
    f.params
  );
  const out = [];
  for (const g of grns) {
    const base = g.store_item_id
      ? await db.get(
        `SELECT AVG(g.unit_price)::double precision AS avg, COUNT(*)::int AS n
           FROM ${s}.grn g WHERE g.store_item_id = ? AND g.unit_price IS NOT NULL AND g.id <> ?${f.sql}`,
        [g.store_item_id, g.id, ...f.params]
      )
      : await db.get(
        `SELECT AVG(g.unit_price)::double precision AS avg, COUNT(*)::int AS n
           FROM ${s}.grn g WHERE g.description = ? AND g.unit_price IS NOT NULL AND g.id <> ?${f.sql}`,
        [g.description, g.id, ...f.params]
      );
    if (!base || Number(base.n) < 1 || !Number(base.avg)) continue;
    if (Number(g.unit_price) > factor * Number(base.avg)) {
      out.push({
        grn_id: Number(g.id),
        item: g.description,
        unit_price: round(g.unit_price),
        baseline_avg: round(base.avg),
        ratio: round(Number(g.unit_price) / Number(base.avg)),
      });
    }
  }
  return out.sort((a, b) => b.ratio - a.ratio);
}

async function integrityCheck(user, opts = {}) {
  const db = await workshopDb(user);
  const s = db.schema;
  const issues = [];
  const add = (type, detail) => issues.push({ type, detail });
  const jf = wsFilterClause('jc.workshop_id', opts.ws);
  const oilWs = `COALESCE((SELECT jx.workshop_id FROM ${s}.job_cards jx WHERE jx.id = sl.job_id), sl.store_id)`;
  const sf = wsFilterClause(oilWs, opts.ws);

  for (const j of await db.all(
    `SELECT jc.id, jc.job_no FROM ${s}.job_cards jc
      WHERE jc.asset_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM core.assets a WHERE a.id = jc.asset_id)${jf.sql}`,
    jf.params
  )) add('orphan_job_asset', `Job ${j.job_no} references a missing asset`);

  for (const l of await db.all(
    `SELECT sl.id FROM ${s}.stock_ledger sl
      WHERE NOT EXISTS (SELECT 1 FROM core.products p WHERE p.id = sl.product_id)${sf.sql}`,
    sf.params
  )) add('orphan_ledger_product', `Stock ledger #${l.id} references a missing product`);

  for (const j of await db.all(
    `SELECT jc.job_no FROM ${s}.job_cards jc
      WHERE jc.status = 'CLOSED' AND NOT EXISTS (SELECT 1 FROM ${s}.job_costs c WHERE c.job_id = jc.id)${jf.sql}`,
    jf.params
  )) add('closed_without_snapshot', `Closed job ${j.job_no} has no cost snapshot`);

  if (opts.ws != null) return { issues, count: issues.length };

  for (const p of await coreDb().all('SELECT id, name FROM core.products')) {
    const rows = await db.all(
      `SELECT qty::double precision AS qty, balance_after::double precision AS balance_after
         FROM ${s}.stock_ledger WHERE product_id = ? ORDER BY id`,
      [p.id]
    );
    if (!rows.length) continue;
    let running = 0;
    for (const r of rows) running += Number(r.qty);
    const last = Number(rows[rows.length - 1].balance_after);
    if (Math.abs(running - last) > 0.001) {
      add('ledger_reconcile', `Product "${p.name}": running sum ${round(running)} ≠ last balance ${round(last)}`);
    }
  }
  return { issues, count: issues.length };
}

async function hydraulicAttentionDetails() {
  const empty = { pending_labour_bills: [], low_stock: [], recon_overlaps: [], pending_reclassifications: [] };
  if (!config.hydraulicEnabled) return empty;
  try {
    const hdb = runtimeDb().withSchema('hydraulic');
    const pending_labour_bills = await hdb.all(`
      SELECT "BillID", "BillNo", "Status", "JobCount", "TotalAmount", "CreatedAt", "CreatedBy"
        FROM "hydraulic"."LabourBills"
       WHERE "Status" <> 'CLOSED'
       ORDER BY "BillID" DESC
       LIMIT 30
    `);
    const low_stock = await hdb.all(`
      SELECT "InventoryID", "UniqueID", "ProductName", "SpecificationCode", "Qty", "ReorderLevel", "Unit"
        FROM "hydraulic"."Inventory"
       WHERE COALESCE("Qty", 0) <= COALESCE("ReorderLevel", 5)
       ORDER BY "Qty" ASC, "ProductName" ASC
       LIMIT 40
    `);
    const pending_reclassifications = await hdb.all(`
      SELECT "InvoiceID", "InvoiceNo", "InvoiceDate", "BilledToName", "GrandTotal"
        FROM "hydraulic"."Invoices"
       WHERE "Status" = 'Pending Approval'
       ORDER BY "InvoiceID" DESC
       LIMIT 20
    `);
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
  const expiring = await db.all(`
    SELECT b.*, a.code AS current_asset_code, a.code AS asset_code
      FROM ${s}.batteries b
      LEFT JOIN core.assets a ON a.id = b.current_asset_id
     WHERE b.warranty_date IS NOT NULL AND b.warranty_date >= ? AND b.warranty_date <= ?
       AND b.state <> 'decommissioned'${storeSql}
     ORDER BY b.warranty_date
  `, [today, targetDate, ...sp]);
  const idle_in_store = await db.all(
    `SELECT b.* FROM ${s}.batteries b WHERE b.state = 'in_store'${storeSql} ORDER BY b.serial_no`,
    sp
  );
  return { expiring, idle_in_store };
}

async function needsAttentionSummary(user, opts = {}) {
  const ws = opts.ws == null ? null : opts.ws;
  const [due, uc, dup, spikes, integ] = await Promise.all([
    serviceDue(),
    unusualConsumption(user, undefined, { ws }),
    duplicateMrn(user, { ws }),
    grnPriceSpikes(user, undefined, { ws }),
    integrityCheck(user, { ws }),
  ]);
  const db = await workshopDb(user);
  const s = db.schema;
  const wf = wsFilterClause('j.workshop_id', ws);
  const conflicts = await db.all(`
    SELECT j.asset_id, COUNT(*)::int AS c
      FROM ${s}.job_cards j
     WHERE j.asset_id IS NOT NULL AND j.status NOT IN ('CLOSED', 'REJECTED', 'PARTIALLY_CLOSED')${wf.sql}
     GROUP BY j.asset_id
    HAVING COUNT(*) > 1
  `, wf.params);
  const summary = {
    service_due: due.filter((r) => r.due).length,
    unusual_consumption: uc.length,
    duplicate_mrn: dup.duplicate_numbers.length + dup.likely_double_entries.length,
    grn_price_spikes: spikes.length,
    integrity_issues: integ.count,
    vehicle_conflicts: conflicts.length,
  };
  if (config.hydraulicEnabled) {
    const hyd = await hydraulicAttentionDetails();
    summary.hydraulic_labour_bills = hyd.pending_labour_bills.length;
    summary.hydraulic_low_stock = hyd.low_stock.length;
    summary.hydraulic_recon_overlaps = hyd.recon_overlaps.length;
  }
  return summary;
}

async function costByProject(user, opts = {}) {
  const db = await workshopDb(user);
  const s = db.schema;
  const f = wsFilterClause('j.workshop_id', opts.ws);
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
  const s = db.schema;
  const f = wsFilterClause('j.workshop_id', opts.ws);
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
  const s = db.schema;
  const f = wsFilterClause('j.workshop_id', opts.ws);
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

  const jobs_by_status = seesJobs
    ? await db.all(`SELECT j.status, COUNT(*)::int AS count FROM ${s}.job_cards j GROUP BY j.status`)
    : [];
  const awaiting = seesJobs
    ? (await db.all(`
        SELECT j.id, j.job_no, a.code AS asset_code
          FROM ${s}.job_cards j
          LEFT JOIN core.assets a ON a.id = j.asset_id
         WHERE j.status = 'WORK_COMPLETE'
         ORDER BY j.id DESC
      `)).map((j) => ({ ...j, missing_count: 0 }))
    : [];

  let low_stock_oil = [];
  if (sees('oil')) {
    const products = await coreDb().all('SELECT id, name, unit, reorder_level FROM core.products');
    for (const p of products) {
      const balRow = await db.get(
        `SELECT balance_after::double precision AS balance FROM ${s}.stock_ledger WHERE product_id = ? ORDER BY id DESC LIMIT 1`,
        [p.id]
      );
      const balance = balRow ? Number(balRow.balance) : 0;
      const reorder = Number(p.reorder_level) || 0;
      if (reorder > 0 && balance <= reorder) {
        low_stock_oil.push({ id: Number(p.id), name: p.name, unit: p.unit, balance, reorder_level: reorder });
      }
    }
  }

  const batteries_warranty = sees('batteries')
    ? (await warrantyRadar(user, 60)).expiring.map((b) => ({
      serial_no: b.serial_no,
      warranty_date: b.warranty_date,
      asset_code: b.asset_code,
    }))
    : [];

  const month_cost_by_project = sees('reports')
    ? await db.all(`
        SELECT COALESCE(p.name, '(unassigned)') AS project,
               COALESCE(SUM(j.total_cost), 0)::double precision AS total
          FROM ${s}.job_cards j
          LEFT JOIN core.projects p ON p.id = j.project_id
         WHERE TO_CHAR(j.requested_at, 'YYYY-MM') = TO_CHAR(CURRENT_TIMESTAMP, 'YYYY-MM')
         GROUP BY j.project_id, p.name
         ORDER BY total DESC
      `)
    : [];

  const open_jobs_count = seesJobs
    ? Number((await db.get(
      `SELECT COUNT(*)::int AS c FROM ${s}.job_cards j WHERE j.status NOT IN ('CLOSED', 'REJECTED', 'PARTIALLY_CLOSED')`
    ))?.c || 0)
    : null;

  const partly_closed = seesJobs
    ? (await db.all(`
        SELECT j.id, j.job_no, j.partial_closed_at, a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec
          FROM ${s}.job_cards j
          LEFT JOIN core.assets a ON a.id = j.asset_id
         WHERE j.status = 'PARTIALLY_CLOSED'
         ORDER BY j.partial_closed_at, j.id
      `)).map((j) => ({ ...j, missing_count: 0 }))
    : [];

  const closed_this_month_count = seesJobs
    ? Number((await db.get(
      `SELECT COUNT(*)::int AS c FROM ${s}.job_cards j
        WHERE j.status = 'CLOSED' AND TO_CHAR(j.closed_at, 'YYYY-MM') = TO_CHAR(CURRENT_TIMESTAMP, 'YYYY-MM')`
    ))?.c || 0)
    : null;

  const fieldRow = await db.get(`SELECT 1 AS x FROM ${s}.job_cards WHERE field = TRUE LIMIT 1`);
  let field_down = null;
  if (fieldRow) {
    const downRow = await db.get(
      `SELECT COUNT(*)::int AS c FROM ${s}.job_cards WHERE field = TRUE AND breakdown = TRUE AND status NOT IN ('CLOSED', 'REJECTED', 'WORK_COMPLETE')`
    );
    field_down = Number(downRow?.c || 0);
  }

  let hydraulic_summary = null;
  if (config.hydraulicEnabled && (isAdm || (sees('hydraulic') && (hasCap(user, 'hydraulic.view') || hasCap(user, 'hydraulic.report.operational'))))) {
    try {
      const hdb = runtimeDb().withSchema('hydraulic');
      const [jobsRow, invRow] = await Promise.all([
        hdb.get(`SELECT COUNT(*)::int AS open_jobs FROM "hydraulic"."JobCards" WHERE "Status" NOT IN ('invoiced', 'cancelled')`),
        hdb.get(`SELECT COUNT(*)::int AS invoices, COALESCE(SUM("GrandTotal"), 0)::double precision AS total_billed FROM "hydraulic"."Invoices" WHERE "Status" = 'Final'`),
      ]);
      hydraulic_summary = {
        open_jobs: Number(jobsRow?.open_jobs || 0),
        invoices: Number(invRow?.invoices || 0),
        total_billed: round(invRow?.total_billed || 0),
      };
    } catch (err) {
      rethrowIfPgSqlError(err);
    }
  }

  const needs_attention = sees('attention') ? await needsAttentionSummary(user, {}) : {};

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
