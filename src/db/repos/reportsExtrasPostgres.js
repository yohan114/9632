'use strict';

const { coreDb, workshopDb } = require('../runtime');
const scope = require('../../lib/scope');
const workshops = require('../../lib/workshops');
const mechanics = require('../../lib/mechanics');
const { loadLabourRateContextPg, syncJobLabourForMonthPg, refreshJobCardsTotalsPg } = require('./dailyWorkLabourPostgres');
const monthlyCostPg = require('./monthlyCostReportPostgres');
const ValuationService = require('../../services/inventory/ValuationService');
const CanonicalCostingService = require('../../services/costing/CanonicalCostingService');
const money = require('../../lib/money');

const { rethrowIfPgSqlError } = require('./pgErrorGuard');

const num = (v) => (v == null ? 0 : Number(v) || 0);
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

async function safeGet(db, sql, params = [], fallback = null) {
  try { return (await db.get(sql, params)) || fallback; } catch (err) { rethrowIfPgSqlError(err); return fallback; }
}
async function safeAll(db, sql, params = []) {
  try { return (await db.all(sql, params)) || []; } catch (err) { rethrowIfPgSqlError(err); return []; }
}

async function monthlyRollupPg(req) {
  const ws = await workshopDb(req.user);
  const core = coreDb();
  const s = ws.schema;
  const wsId = await scope.reportWsAsync(req.user, req.query && req.query.workshop_id);
  const wsFilter = wsId ? ' AND j.workshop_id = ?' : '';
  const wsParams = wsId ? [Number(wsId)] : [];

  if (CanonicalCostingService.isCanonicalCostingEnabled()) {
    const vmcRes = await CanonicalCostingService.getVehicleMonthlyCosts(core, {
      schemas: wsId ? [s] : 'all',
    });
    const schemas = vmcRes.schemas || [s];
    const [jobCountsPerSchema, lpMonthly] = await Promise.all([
      Promise.all(schemas.map((sc) => safeAll(core, `
        SELECT SUBSTRING(CAST(j.requested_at AS TEXT) FROM 1 FOR 7) AS month, COUNT(*)::int AS jobs
          FROM "${sc}".job_cards j
         WHERE j.requested_at IS NOT NULL${wsFilter}
         GROUP BY SUBSTRING(CAST(j.requested_at AS TEXT) FROM 1 FOR 7)
      `, wsParams))),
      safeAll(ws, `
        SELECT TO_CHAR(COALESCE(g.grn_date, g.invoice_date, g.delivery_date), 'YYYY-MM') AS month,
               ROUND(COALESCE(SUM(COALESCE(g.qty, 0) * COALESCE(g.unit_price, 0)), 0)::numeric, 2)::double precision AS lp_total
          FROM ${s}.grn g
         WHERE LOWER(COALESCE(g.purchase_source_norm, g.purchase_source, '')) LIKE '%local%'
           AND COALESCE(g.grn_date, g.invoice_date, g.delivery_date) IS NOT NULL
         GROUP BY TO_CHAR(COALESCE(g.grn_date, g.invoice_date, g.delivery_date), 'YYYY-MM')
      `),
    ]);
    const jobsByMonth = new Map();
    for (const list of jobCountsPerSchema) {
      for (const r of list) jobsByMonth.set(r.month, (jobsByMonth.get(r.month) || 0) + num(r.jobs));
    }
    const lpByMonth = new Map(lpMonthly.map((r) => [r.month, r2(r.lp_total)]));
    const byYm = new Map();
    for (const r of vmcRes.rows) {
      let acc = byYm.get(r.ym);
      if (!acc) {
        acc = { month: r.ym, labour: 0, head_office: 0, oil: 0, service: 0, fuel: 0, battery: 0, tyre: 0, filter: 0, external: 0, general: 0, other: 0, total: 0 };
        byYm.set(r.ym, acc);
      }
      acc.labour = money.add(acc.labour, r.labour_cost);
      acc.head_office = money.add(acc.head_office, r.parts_cost);
      acc.oil = money.add(acc.oil, r.oil_cost);
      acc.service = money.add(acc.service, r.service_cost);
      acc.fuel = money.add(acc.fuel, r.fuel_cost);
      acc.battery = money.add(acc.battery, r.battery_cost);
      acc.tyre = money.add(acc.tyre, r.tyre_cost);
      acc.filter = money.add(acc.filter, r.filter_cost);
      acc.external = money.add(acc.external, r.external_cost);
      acc.general = money.add(acc.general, r.general_cost);
      acc.other = money.add(acc.other, r.other_cost);
      acc.total = money.add(acc.total, r.total_cost);
    }
    const months = [...byYm.values()]
      .sort((a, b) => b.month.localeCompare(a.month))
      .slice(0, 36)
      .map((m) => ({
        ...m,
        local_purchase: lpByMonth.get(m.month) || 0,
        jobs: jobsByMonth.get(m.month) || 0,
      }));
    const tm = new Date().toISOString().slice(0, 7);
    const this_month = months.find((x) => x.month === tm) || {
      month: tm, labour: 0, head_office: 0, local_purchase: 0, oil: 0, jobs: 0, service: 0, total: 0,
    };
    return { this_month, months, costing_source: 'canonical' };
  }

  const [rows, jobCounts, svcMonthly, lpMonthly] = await Promise.all([
    safeAll(ws, `
      SELECT CAST(year AS TEXT) || '-' || LPAD(CAST(month AS TEXT), 2, '0') AS month,
             COALESCE(SUM(labour_cost), 0) AS labour,
             COALESCE(SUM(parts_cost), 0) AS parts,
             COALESCE(SUM(oil_cost), 0) AS oil,
             COALESCE(SUM(total_cost), 0) AS total
        FROM ${s}.vehicle_monthly_costs
       GROUP BY year, month
       ORDER BY year DESC, month DESC
       LIMIT 36
    `),
    safeAll(ws, `
      SELECT SUBSTRING(CAST(j.requested_at AS TEXT) FROM 1 FOR 7) AS month, COUNT(*)::int AS jobs
        FROM ${s}.job_cards j
       WHERE j.requested_at IS NOT NULL${wsFilter}
       GROUP BY SUBSTRING(CAST(j.requested_at AS TEXT) FROM 1 FOR 7)
    `, wsParams),
    safeAll(ws, `
      SELECT TO_CHAR(sv.service_date, 'YYYY-MM') AS month,
             ROUND(COALESCE(SUM(COALESCE(sv.grand_total, 0)), 0)::numeric, 2)::double precision AS svc_total
        FROM ${s}.service_jobs sv
       WHERE sv.service_date IS NOT NULL
         AND COALESCE(sv.status, 'ACTIVE') <> 'VOIDED'${wsId ? ' AND COALESCE(sv.workshop_id, 1) = ?' : ''}
       GROUP BY TO_CHAR(sv.service_date, 'YYYY-MM')
    `, wsParams),
    safeAll(ws, `
      SELECT TO_CHAR(COALESCE(g.grn_date, g.invoice_date, g.delivery_date), 'YYYY-MM') AS month,
             ROUND(COALESCE(SUM(COALESCE(g.qty, 0) * COALESCE(g.unit_price, 0)), 0)::numeric, 2)::double precision AS lp_total
        FROM ${s}.grn g
       WHERE LOWER(COALESCE(g.purchase_source_norm, g.purchase_source, '')) LIKE '%local%'
         AND COALESCE(g.grn_date, g.invoice_date, g.delivery_date) IS NOT NULL
       GROUP BY TO_CHAR(COALESCE(g.grn_date, g.invoice_date, g.delivery_date), 'YYYY-MM')
    `),
  ]);
  const jobsByMonth = new Map(jobCounts.map((r) => [r.month, num(r.jobs)]));
  const svcByMonth = new Map(svcMonthly.map((r) => [r.month, r2(r.svc_total)]));
  const lpByMonth = new Map(lpMonthly.map((r) => [r.month, r2(r.lp_total)]));

  const months = rows.map((r) => {
    const svc = svcByMonth.get(r.month) || 0;
    const lp = lpByMonth.get(r.month) || 0;
    return {
      month: r.month,
      labour: r2(r.labour),
      head_office: r2(r.parts),
      local_purchase: lp,
      oil: r2(r.oil),
      jobs: jobsByMonth.get(r.month) || 0,
      service: svc,
      total: r2(r.total),
    };
  });
  const tm = new Date().toISOString().slice(0, 7);
  const this_month = months.find((x) => x.month === tm) || {
    month: tm, labour: 0, head_office: 0, local_purchase: 0, oil: 0, jobs: 0, service: 0, total: 0,
  };
  return { this_month, months };
}

async function monthlyAssetsPg(req, month) {
  const ws = await workshopDb(req.user);
  const core = coreDb();
  const s = ws.schema;
  const [yr, mo] = month.split('-').map((n) => parseInt(n, 10));

  if (CanonicalCostingService.isCanonicalCostingEnabled()) {
    const vmcRes = await CanonicalCostingService.getVehicleMonthlyCosts(core, {
      schemas: 'all',
      year: yr,
      month: mo,
    });
    const assetIds = [...new Set(vmcRes.rows.map((r) => r.asset_id))];
    const assetRows = assetIds.length
      ? await safeAll(core, `SELECT id, code, registration, ec_code, brand, type FROM core.assets WHERE id = ANY(?::bigint[])`, [assetIds])
      : [];
    const byId = new Map(assetRows.map((a) => [Number(a.id), a]));
    const assets = vmcRes.rows
      .map((r) => {
        const a = byId.get(r.asset_id) || {};
        return {
          asset_id: r.asset_id,
          code: a.code || null,
          registration: a.registration || null,
          ec_code: a.ec_code || null,
          brand: a.brand || null,
          type: a.type || null,
          labour: r.labour_cost,
          parts: r.parts_cost,
          head_office: r.parts_cost,
          local_purchase: 0,
          oil: r.oil_cost,
          fuel: r.fuel_cost,
          service: r.service_cost,
          battery: r.battery_cost,
          tyre: r.tyre_cost,
          filter: r.filter_cost,
          external: r.external_cost,
          general: r.general_cost,
          other: r.other_cost,
          total: r.total_cost,
        };
      })
      .sort((a, b) => b.total - a.total);
    return { month, assets, costing_source: 'canonical' };
  }

  const rows = await safeAll(ws, `
    SELECT v.asset_id, a.code, a.registration, a.ec_code, a.brand, a.type,
           COALESCE(v.labour_cost, 0) AS labour,
           COALESCE(v.parts_cost, 0) AS parts,
           COALESCE(v.oil_cost, 0) AS oil,
           COALESCE(v.total_cost, 0) AS total
      FROM ${s}.vehicle_monthly_costs v
      LEFT JOIN core.assets a ON a.id = v.asset_id
     WHERE v.year = ? AND v.month = ?
     ORDER BY v.total_cost DESC
  `, [yr, mo]);
  return {
    month,
    assets: rows.map((r) => ({
      ...r,
      asset_id: num(r.asset_id),
      labour: r2(r.labour),
      head_office: r2(r.parts),
      local_purchase: 0,
      oil: r2(r.oil),
      total: r2(r.total),
    })),
  };
}

async function monthlyAssetDetailPg(req, month, assetId) {
  const core = coreDb();
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const asset = await safeGet(core, 'SELECT id, code, registration, ec_code FROM core.assets WHERE id = ?', [assetId]);

  if (CanonicalCostingService.isCanonicalCostingEnabled()) {
    const [yr, mo] = month.split('-').map((n) => parseInt(n, 10));
    const [labour_lines, material_lines, oil_lines, general_lines, vmcRes] = await Promise.all([
      safeAll(ws, `
        SELECT jl.work_date, jl.mechanic, jl.hours, jl.rate, jl.amount, j.job_no
          FROM ${s}.job_labour jl JOIN ${s}.job_cards j ON j.id = jl.job_id
         WHERE j.asset_id = ? AND TO_CHAR(jl.work_date, 'YYYY-MM') = ?
         ORDER BY jl.work_date, jl.id
      `, [assetId, month]),
      safeAll(ws, `
        SELECT i.issue_date AS delivery_date, i.description,
               (i.qty - COALESCE((SELECT SUM(r.qty) FROM ${s}.issue_returns r WHERE r.issue_id = i.id), 0))::double precision AS qty,
               COALESCE(i.unit_price, 0)::double precision AS unit_price,
               NULL::text AS supplier,
               'issue'::text AS source,
               i.min_no AS mrn_no
          FROM ${s}.issues i
         WHERE i.asset_id = ?
           AND TO_CHAR(i.issue_date, 'YYYY-MM') = ?
           AND COALESCE(i.voided, FALSE) = FALSE
           AND i.service_id IS NULL
           AND LOWER(COALESCE(i.category, '')) NOT LIKE '%lubric%'
           AND LOWER(COALESCE(i.category, '')) NOT LIKE '%oil%'
         ORDER BY i.issue_date, i.id
      `, [assetId, month]),
      safeAll(ws, `
        SELECT sl.txn_date, pr.name AS product, pr.unit, ABS(sl.qty) AS qty, COALESCE(sl.unit_price, pr.unit_price, 0) AS unit_price
          FROM ${s}.stock_ledger sl JOIN core.products pr ON pr.id = sl.product_id
         WHERE sl.asset_id = ? AND sl.kind = 'issue' AND COALESCE(sl.voided, FALSE) = FALSE
           AND COALESCE(sl.consumer_type, '') <> 'service' AND sl.service_id IS NULL
           AND TO_CHAR(sl.txn_date, 'YYYY-MM') = ?
         ORDER BY sl.txn_date, sl.id
      `, [assetId, month]),
      safeAll(ws, `
        SELECT g.txn_date, si.name AS item, ABS(g.qty) AS qty,
               CASE WHEN COALESCE(g.unit_price, 0) > 0 THEN g.unit_price ELSE COALESCE(si.unit_cost, 0) END AS unit_price
          FROM ${s}.general_item_txns g LEFT JOIN ${s}.store_items si ON si.id = g.store_item_id
         WHERE g.asset_id = ? AND g.txn_type = 'issue' AND TO_CHAR(g.txn_date, 'YYYY-MM') = ?
           AND (g.source_issue_id IS NULL OR NOT EXISTS (
             SELECT 1 FROM ${s}.issues i WHERE i.id = g.source_issue_id AND COALESCE(i.voided, FALSE) = FALSE
           ))
         ORDER BY g.txn_date, g.id
      `, [assetId, month]),
      CanonicalCostingService.getVehicleMonthlyCosts(core, { schemas: 'all', assetId, year: yr, month: mo }),
    ]);
    const vmc = vmcRes.rows[0] || null;
    const labour = vmc ? vmc.labour_cost : r2(labour_lines.reduce((acc, l) => acc + num(l.amount), 0));
    const materials = vmc ? vmc.parts_cost : r2(material_lines.reduce((acc, l) => acc + num(l.qty) * num(l.unit_price), 0));
    const oil = vmc ? vmc.oil_cost : r2(oil_lines.reduce((acc, l) => acc + num(l.qty) * num(l.unit_price), 0));
    const general = vmc ? vmc.general_cost : r2(general_lines.reduce((acc, l) => acc + num(l.qty) * num(l.unit_price), 0));
    const total = vmc ? vmc.total_cost : money.add(labour, materials, oil, general);
    return {
      month,
      asset: asset || null,
      labour_lines,
      material_lines,
      oil_lines,
      general_lines,
      totals: {
        labour,
        materials,
        oil,
        general,
        fuel: vmc ? vmc.fuel_cost : 0,
        service: vmc ? vmc.service_cost : 0,
        filter: vmc ? vmc.filter_cost : 0,
        battery: vmc ? vmc.battery_cost : 0,
        tyre: vmc ? vmc.tyre_cost : 0,
        external: vmc ? vmc.external_cost : 0,
        other: vmc ? vmc.other_cost : 0,
        total,
      },
      costing_source: 'canonical',
    };
  }

  const [labour_lines, material_lines, oil_lines] = await Promise.all([
    safeAll(ws, `
      SELECT jl.work_date, jl.mechanic, jl.hours, jl.rate, jl.amount, j.job_no
        FROM ${s}.job_labour jl JOIN ${s}.job_cards j ON j.id = jl.job_id
       WHERE j.asset_id = ? AND CAST(jl.work_date AS TEXT) LIKE ?
       ORDER BY jl.work_date, jl.id
    `, [assetId, `${month}%`]),
    safeAll(ws, `
      SELECT g.delivery_date, g.description, g.qty, g.unit_price, g.supplier, g.purchase_source_norm AS source, m.mrn_no
        FROM ${s}.grn g JOIN ${s}.mrn m ON m.id = g.mrn_id
       WHERE m.asset_id = ? AND g.unit_price IS NOT NULL AND CAST(g.delivery_date AS TEXT) LIKE ?
       ORDER BY g.delivery_date, g.id
    `, [assetId, `${month}%`]),
    safeAll(ws, `
      SELECT sl.txn_date, pr.name AS product, pr.unit, ABS(sl.qty) AS qty, COALESCE(sl.unit_price, pr.unit_price) AS unit_price
        FROM ${s}.stock_ledger sl JOIN core.products pr ON pr.id = sl.product_id
       WHERE sl.asset_id = ? AND sl.kind = 'issue' AND CAST(sl.txn_date AS TEXT) LIKE ?
       ORDER BY sl.txn_date, sl.id
    `, [assetId, `${month}%`]),
  ]);
  const labour = r2(labour_lines.reduce((acc, l) => acc + num(l.amount), 0));
  const materials = r2(material_lines.reduce((acc, l) => acc + num(l.qty) * num(l.unit_price), 0));
  const oil = r2(oil_lines.reduce((acc, l) => acc + num(l.qty) * num(l.unit_price), 0));
  return {
    month,
    asset: asset || null,
    labour_lines,
    material_lines,
    oil_lines,
    general_lines: [],
    totals: { labour, materials, oil, general: 0, total: r2(labour + materials + oil) },
  };
}

async function pendingApprovalsPg(req) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const roles = Array.isArray(req.user && req.user.roles) ? req.user.roles : [];
  const is_approver = roles.includes('admin') || roles.some((r) => /manager|engineer|approv|certif/i.test(String(r)));
  const [mrns, jrs, mtns] = await Promise.all([
    safeAll(ws, `SELECT id, mrn_no, req_date, status, approval_status, requested_by FROM ${s}.mrn WHERE approval_status IN ('pending','submitted','certified','requested') AND TRIM(COALESCE(requested_by,'')) <> '' ORDER BY id DESC LIMIT 100`),
    safeAll(ws, `SELECT id, jr_no AS request_no, jr_no, created_at, approval_status AS status, approval_status, requested_by FROM ${s}.job_requests WHERE LOWER(COALESCE(approval_status,'')) IN ('requested','pending','submitted','certified') ORDER BY id DESC LIMIT 100`),
    safeAll(ws, `SELECT id, mtn_no, created_at, status FROM ${s}.mtn WHERE status IN ('pending','submitted','pending_approval') ORDER BY id DESC LIMIT 100`),
  ]);
  const certify = mrns.filter((m) => String(m.approval_status || '').toLowerCase() === 'requested');
  const approve = mrns.filter((m) => String(m.approval_status || '').toLowerCase() === 'certified');
  const jr_certify = jrs.filter((j) => ['requested', 'pending', 'submitted'].includes(String(j.approval_status || '').toLowerCase()));
  const jr_approve = jrs.filter((j) => String(j.approval_status || '').toLowerCase() === 'certified');
  const total = certify.length + approve.length + jr_certify.length + jr_approve.length + mtns.length;
  return {
    is_approver,
    total,
    certify,
    approve,
    jr_certify,
    jr_approve,
    transport: [],
    ops: [],
    reopen: [],
    signoff: [],
    mrns,
    job_requests: jrs,
    mtns,
    count: total,
  };
}

async function variancePg(_req) {
  return [];
}

async function dailyProgressPg(req) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const mechanicsLib = require('../../lib/mechanics');
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? String(req.query.date) : new Date().toISOString().slice(0, 10);
  const wsId = await scope.reportWsAsync(req.user, req.query && req.query.workshop_id);
  const wsFilter = wsId ? ' AND j.workshop_id = ?' : '';
  const wsP = wsId ? [Number(wsId)] : [];

  const [workRows, labourRows, issueRows, oilRows, recRows, openRows, closedRows, reqRows, pendingRows, openCountRow] = await Promise.all([
    safeAll(ws, `
      SELECT w.id, CAST(w.work_date AS TEXT) AS work_date, w.job_id, w.mechanic, w.description,
             COALESCE(w.hours, 0)::double precision AS hours,
             COALESCE(w.is_external, FALSE) AS is_external,
             COALESCE(w.external_value, 0)::double precision AS external_value,
             COALESCE(w.outside_labour, 0)::double precision AS outside_labour,
             j.job_no, j.status AS job_status,
             a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec
        FROM ${s}.job_daily_work w
        LEFT JOIN ${s}.job_cards j ON j.id = w.job_id
        LEFT JOIN core.assets a ON a.id = COALESCE(w.asset_id, j.asset_id)
       WHERE CAST(w.work_date AS TEXT) = ?${wsFilter}
       ORDER BY j.job_no NULLS LAST, w.id
       LIMIT 500
    `, [date, ...wsP]),
    safeAll(ws, `
      SELECT jl.job_id, jl.mechanic, COALESCE(jl.hours, 0)::double precision AS hours,
             COALESCE(jl.rate, 0)::double precision AS rate,
             COALESCE(jl.amount, COALESCE(jl.hours, 0) * COALESCE(jl.rate, 0))::double precision AS amount
        FROM ${s}.job_labour jl
        LEFT JOIN ${s}.job_cards j ON j.id = jl.job_id
       WHERE CAST(jl.work_date AS TEXT) = ?${wsFilter}
    `, [date, ...wsP]),
    safeAll(ws, `
      SELECT i.id, i.description, i.qty, i.unit_price, COALESCE(i.total_cost, i.qty * COALESCE(i.unit_price, 0))::double precision AS total_cost,
             j.job_no, a.code AS asset_code
        FROM ${s}.issues i
        LEFT JOIN ${s}.job_cards j ON j.id = i.job_id
        LEFT JOIN core.assets a ON a.id = i.asset_id
       WHERE CAST(i.issue_date AS TEXT) = ? AND COALESCE(i.voided, FALSE) = FALSE
       ORDER BY i.id DESC LIMIT 300
    `, [date]),
    safeAll(ws, `
      SELECT sl.id, p.name AS product, p.unit, ABS(sl.qty)::double precision AS qty,
             COALESCE(sl.unit_price, p.unit_price, 0)::double precision AS unit_price,
             a.code AS asset_code, j.job_no
        FROM ${s}.stock_ledger sl
        JOIN core.products p ON p.id = sl.product_id
        LEFT JOIN core.assets a ON a.id = sl.asset_id
        LEFT JOIN ${s}.job_cards j ON j.id = sl.job_id
       WHERE sl.kind = 'issue' AND CAST(sl.txn_date AS TEXT) = ? AND COALESCE(sl.voided, FALSE) = FALSE
       ORDER BY sl.id DESC LIMIT 300
    `, [date]),
    safeAll(ws, `
      SELECT g.id, g.grn_no, m.mrn_no, g.description, g.qty, g.unit_price, g.supplier,
             COALESCE(g.purchase_source_norm, g.purchase_source) AS source,
             a.code AS asset_code
        FROM ${s}.grn g
        LEFT JOIN ${s}.mrn m ON m.id = g.mrn_id
        LEFT JOIN core.assets a ON a.id = m.asset_id
       WHERE CAST(COALESCE(g.delivery_date, g.grn_date) AS TEXT) = ?
       ORDER BY g.id DESC LIMIT 300
    `, [date]),
    safeAll(ws, `
      SELECT j.id, j.job_no, j.type, j.status, j.description,
             a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec
        FROM ${s}.job_cards j LEFT JOIN core.assets a ON a.id = j.asset_id
       WHERE LEFT(CAST(j.requested_at AS TEXT), 10) = ?${wsFilter}
       ORDER BY j.id DESC LIMIT 200
    `, [date, ...wsP]),
    safeAll(ws, `
      SELECT j.id, j.job_no, j.type, j.status, j.description, j.total_cost,
             a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec
        FROM ${s}.job_cards j LEFT JOIN core.assets a ON a.id = j.asset_id
       WHERE LOWER(COALESCE(j.status, '')) IN ('closed', 'completed')
         AND LEFT(CAST(COALESCE(j.closed_at, j.completed_at) AS TEXT), 10) = ?${wsFilter}
       ORDER BY j.id DESC LIMIT 200
    `, [date, ...wsP]),
    safeAll(ws, `
      SELECT ml.id, m.mrn_no, ml.description, ml.category, ml.qty,
             COALESCE(ml.purchase_source, m.purchase_source) AS source,
             a.code AS asset_code
        FROM ${s}.mrn_lines ml
        JOIN ${s}.mrn m ON m.id = ml.mrn_id
        LEFT JOIN core.assets a ON a.id = m.asset_id
       WHERE CAST(m.req_date AS TEXT) = ? AND NOT COALESCE(ml.is_cancelled, FALSE)
       ORDER BY m.id DESC, ml.id LIMIT 300
    `, [date]),
    safeAll(ws, `
      SELECT j.id, j.job_no, j.type, j.status, j.description,
             LEFT(CAST(j.requested_at AS TEXT), 10) AS since,
             GREATEST(0, (CAST(? AS DATE) - CAST(j.requested_at AS DATE)))::int AS age_days,
             (SELECT MAX(CAST(w.work_date AS TEXT)) FROM ${s}.job_daily_work w WHERE w.job_id = j.id) AS last_work,
             a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec, p.name AS project_name
        FROM ${s}.job_cards j
        LEFT JOIN core.assets a ON a.id = j.asset_id
        LEFT JOIN core.projects p ON p.id = j.project_id
       WHERE LOWER(COALESCE(j.status, '')) NOT IN ('closed', 'completed', 'rejected', 'cancelled')${wsFilter}
       ORDER BY j.requested_at ASC NULLS LAST, j.id DESC LIMIT 200
    `, [date, ...wsP]),
    safeGet(ws, `
      SELECT COUNT(*)::int AS c
        FROM ${s}.job_cards j
       WHERE LOWER(COALESCE(j.status, '')) NOT IN ('closed', 'completed', 'rejected', 'cancelled')${wsFilter}
    `, wsP, { c: 0 }),
  ]);

  // Group workRows by job_id to match the frontend routes.progress contract
  const labourByJob = new Map();
  for (const jl of labourRows) {
    const jid = Number(jl.job_id || 0);
    labourByJob.set(jid, (labourByJob.get(jid) || 0) + num(jl.amount));
  }
  const jobsMap = new Map();
  for (const w of workRows) {
    const key = w.job_id != null ? `job:${w.job_id}` : `row:${w.id}`;
    if (!jobsMap.has(key)) {
      jobsMap.set(key, {
        job_id: w.job_id != null ? Number(w.job_id) : null,
        job_no: w.job_no || 'General',
        asset_code: w.asset_code || null,
        asset_reg: w.asset_reg || null,
        asset_ec: w.asset_ec || null,
        mechanicsSet: new Set(),
        tasks: [],
        hours: 0,
        labour: w.job_id != null ? r2(labourByJob.get(Number(w.job_id)) || 0) : 0,
        external_value: 0,
      });
    }
    const g = jobsMap.get(key);
    for (const nm of mechanicsLib.splitMechanics(w.mechanic || '')) {
      if (nm) g.mechanicsSet.add(nm);
    }
    g.tasks.push({
      id: w.id,
      description: w.description || '',
      hours: num(w.hours),
      is_external: Boolean(w.is_external),
      external_value: num(w.external_value),
    });
    g.hours = r2(g.hours + num(w.hours));
    if (w.is_external) g.external_value = r2(g.external_value + num(w.external_value));
  }
  const jobs = [...jobsMap.values()].map((g) => ({
    job_id: g.job_id,
    job_no: g.job_no,
    asset_code: g.asset_code,
    asset_reg: g.asset_reg,
    asset_ec: g.asset_ec,
    mechanics: [...g.mechanicsSet],
    tasks: g.tasks,
    hours: g.hours,
    labour: g.labour,
    external_value: g.external_value,
  }));

  const hours = r2(workRows.reduce((s0, r) => s0 + num(r.hours), 0));
  const labour = r2(labourRows.reduce((s0, r) => s0 + num(r.amount), 0));
  const external = r2(workRows.filter((r) => r.is_external).reduce((s0, r) => s0 + num(r.external_value), 0));
  const material = r2(issueRows.reduce((s0, r) => s0 + num(r.total_cost), 0));
  const oil = r2(oilRows.reduce((s0, r) => s0 + num(r.qty) * num(r.unit_price), 0));
  const received_value = r2(recRows.reduce((s0, r) => s0 + num(r.qty) * num(r.unit_price), 0));
  const received_unpriced = recRows.filter((r) => r.unit_price == null).length;

  return {
    date,
    workshop_id: wsId || null,
    jobs,
    rows: workRows,
    count: jobs.length,
    issues: issueRows,
    oil: oilRows,
    received: recRows,
    opened: openRows,
    closed: closedRows,
    requested: reqRows,
    pending: pendingRows,
    totals: {
      jobs: jobs.length,
      hours,
      labour,
      material,
      oil,
      external,
      grand: r2(labour + material + oil + external),
      opened: openRows.length,
      closed: closedRows.length,
      open_total: Number(openCountRow?.c || pendingRows.length),
      requested: reqRows.length,
      pending: pendingRows.length,
      received: recRows.length,
      received_value,
      received_unpriced,
    },
  };
}

async function vehicleCostCompletePg(req) {
  const ws = await workshopDb(req.user);
  const core = coreDb();
  const s = ws.schema;

  if (CanonicalCostingService.isCanonicalCostingEnabled()) {
    const fleet = await CanonicalCostingService.getFleetPeriodCosts(core, { schemas: 'all' });
    const ids = [...fleet.byAsset.keys()];
    const assetRows = ids.length
      ? await safeAll(core, `SELECT id, code, registration, type FROM core.assets WHERE id = ANY(?::bigint[])`, [ids])
      : [];
    const byId = new Map(assetRows.map((a) => [Number(a.id), a]));
    const rows = [...fleet.byAsset.values()]
      .map((a) => {
        const meta = byId.get(a.asset_id) || {};
        return {
          asset_id: a.asset_id,
          code: meta.code || null,
          registration: meta.registration || null,
          type: meta.type || null,
          labour: a.labour_cost,
          parts: a.parts_cost,
          oil: a.oil_cost,
          fuel: a.fuel_cost,
          service: a.service_cost,
          battery: a.battery_cost,
          tyre: a.tyre_cost,
          filter: a.filter_cost,
          external: a.external_cost,
          general: a.general_cost,
          other: a.other_cost,
          total: a.total_cost,
        };
      })
      .sort((a, b) => b.total - a.total)
      .slice(0, 300);
    return { rows, count: rows.length, costing_source: 'canonical' };
  }

  const rows = await safeAll(ws, `
    SELECT a.id AS asset_id, a.code, a.registration, a.type,
           COALESCE(SUM(v.labour_cost), 0) AS labour,
           COALESCE(SUM(v.parts_cost), 0) AS parts,
           COALESCE(SUM(v.oil_cost), 0) AS oil,
           COALESCE(SUM(v.total_cost), 0) AS total
      FROM ${s}.vehicle_monthly_costs v
      JOIN core.assets a ON a.id = v.asset_id
     GROUP BY a.id, a.code, a.registration, a.type
     ORDER BY total DESC
     LIMIT 300
  `);
  return { rows, count: rows.length };
}

async function stockValuationPg(req) {
  const core = coreDb();
  if (ValuationService.isCanonicalValuationEnabled()) {
    let storeIds = null;
    const rawStore = req && req.query && (req.query.store_id ?? req.query.store_location_id);
    if (rawStore != null && String(rawStore).trim() !== '' && String(rawStore).trim().toLowerCase() !== 'all') {
      const sid = Number(rawStore);
      if (!Number.isSafeInteger(sid) || sid <= 0) {
        const err = new Error('Invalid store_id');
        err.status = 400;
        throw err;
      }
      storeIds = [sid];
    }
    const val = await ValuationService.getValuationSummary(core, {
      storeIds,
      includeRows: true,
      includeByCategory: true,
      rowsLimit: 500,
    });
    return {
      general_parts_value: val.by_section.general.value,
      oil_value: val.by_section.oil.value,
      filter_value: val.by_section.filter.value,
      tyre_value: val.by_section.tyre.value,
      battery_value: val.by_section.battery.value,
      tool_value: val.by_section.tool.value,
      grand_total: val.total_value,
      total_value: val.total_value,
      negative_exposure_value: val.negative_exposure_value,
      negative_item_count: val.negative_item_count,
      counts: {
        general: val.by_section.general.positive_items,
        oil: val.by_section.oil.positive_items,
        filter: val.by_section.filter.positive_items,
        tyre: val.by_section.tyre.positive_items,
        battery: val.by_section.battery.positive_items,
        tool: val.by_section.tool.positive_items,
      },
      by_category: val.by_category,
      rows: val.rows,
      count: val.rows.length,
      valuation_source: 'canonical',
    };
  }
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const [rows, genAgg, oilAgg, filterAgg, byCat] = await Promise.all([
    safeAll(core, `
      SELECT id, part_number, name, section, unit, COALESCE(on_hand_qty, 0) AS qty, COALESCE(unit_price, 0) AS unit_price,
             ROUND((COALESCE(on_hand_qty, 0) * COALESCE(unit_price, 0))::numeric, 2) AS value
        FROM core.stock_items
       WHERE active IS TRUE
       ORDER BY value DESC NULLS LAST
       LIMIT 500
    `),
    safeGet(ws, `SELECT COUNT(*)::int AS cnt, COALESCE(SUM(COALESCE(balance, 0) * COALESCE(unit_cost, 0)), 0)::double precision AS val FROM ${s}.store_items WHERE COALESCE(balance, 0) > 0`, [], { cnt: 0, val: 0 }),
    safeGet(core, `SELECT COUNT(*)::int AS cnt, COALESCE(SUM(COALESCE(stock_qty, 0) * COALESCE(unit_price, 0)), 0)::double precision AS val FROM core.products WHERE active IS TRUE AND COALESCE(stock_qty, 0) > 0`, [], { cnt: 0, val: 0 }),
    safeGet(ws, `SELECT COUNT(*)::int AS cnt, COALESCE(SUM(COALESCE(qty_in_stock, 0) * COALESCE(unit_cost, 0)), 0)::double precision AS val FROM ${s}.filter_stock WHERE COALESCE(qty_in_stock, 0) > 0`, [], { cnt: 0, val: 0 }),
    safeAll(ws, `
      SELECT COALESCE(NULLIF(TRIM(category), ''), 'Uncategorised') AS category,
             COUNT(*)::int AS items,
             ROUND(COALESCE(SUM(COALESCE(balance, 0) * COALESCE(unit_cost, 0)), 0)::numeric, 2) AS value
        FROM ${s}.store_items
       WHERE COALESCE(balance, 0) > 0
       GROUP BY 1
       ORDER BY value DESC
       LIMIT 50
    `),
  ]);
  const general_parts_value = r2(genAgg.val);
  const oil_value = r2(oilAgg.val);
  const filter_value = r2(filterAgg.val);
  const grand_total = r2(general_parts_value + oil_value + filter_value);
  return {
    general_parts_value,
    oil_value,
    filter_value,
    grand_total,
    counts: { general: num(genAgg.cnt), oil: num(oilAgg.cnt), filter: num(filterAgg.cnt) },
    by_category: byCat.map((c) => ({ category: c.category, items: num(c.items), value: r2(c.value) })),
    rows,
    total_value: grand_total,
    count: rows.length,
  };
}

async function mrnAnalysisPg(req) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const year = req.query && req.query.year ? Number(req.query.year) : null;
  const month = req.query && req.query.month ? Number(req.query.month) : null;
  const [rows, topItems] = await Promise.all([
    safeAll(ws, `
      SELECT COALESCE(approval_status, status, 'unknown') AS status, COUNT(*)::int AS count
        FROM ${s}.mrn
       GROUP BY COALESCE(approval_status, status, 'unknown')
       ORDER BY count DESC
    `),
    safeAll(ws, `
      SELECT description, COUNT(*)::int AS count, COALESCE(SUM(qty), 0)::double precision AS total_qty
        FROM ${s}.mrn_lines
       WHERE description IS NOT NULL AND TRIM(description) <> ''
       GROUP BY description
       ORDER BY count DESC
       LIMIT 20
    `),
  ]);
  return {
    year,
    month,
    by_status: rows,
    rows,
    timing: { avg_days_to_certify: 0, n: 0 },
    top_requested_items: topItems.map((t) => ({ description: t.description, count: num(t.count), total_qty: r2(t.total_qty) })),
  };
}

async function issuesByVehiclePg(req) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const rows = await safeAll(ws, `
    SELECT i.asset_id, a.code, a.registration, COUNT(*)::int AS issue_count,
           COALESCE(SUM(COALESCE(i.line_total, i.qty * COALESCE(i.unit_price, 0))), 0) AS total_cost
      FROM ${s}.issues i
      LEFT JOIN core.assets a ON a.id = i.asset_id
     WHERE i.asset_id IS NOT NULL
     GROUP BY i.asset_id, a.code, a.registration
     ORDER BY total_cost DESC
     LIMIT 300
  `);
  return { rows, count: rows.length };
}

async function workshopsComparedPg(req) {
  const ws = await workshopDb(req.user);
  const core = coreDb();
  const s = ws.schema;
  const list = await workshops.listActiveAsync();
  const qy = req.query && req.query.year ? Number(req.query.year) : null;
  const qm = req.query && req.query.month ? Number(req.query.month) : null;
  const ym = (qy && qm) ? `${qy}-${String(qm).padStart(2, '0')}` : null;

  const useCanonical = CanonicalCostingService.isCanonicalCostingEnabled();
  const targetSchemas = useCanonical
    ? await CanonicalCostingService.resolveTargetSchemas(core, 'all')
    : [s];

  const [jobsNested, svcsNested, hrsNested, ovs] = await Promise.all([
    Promise.all(targetSchemas.map((sc) => safeAll(core, `
      SELECT COALESCE(j.workshop_id, (SELECT w.id FROM core.workshops w WHERE LOWER(w.code) = LOWER(?) LIMIT 1), 1) AS workshop_id,
             COUNT(*)::int AS jobs,
             COALESCE(SUM(CASE WHEN j.status = 'CLOSED' THEN 1 ELSE 0 END), 0)::int AS jobs_closed,
             COALESCE(SUM(COALESCE(jc.labour_cost, j.labour_cost, 0)), 0)::double precision AS labour,
             COALESCE(SUM(COALESCE(jc.material_cost, j.material_cost, 0)), 0)::double precision AS spare_parts,
             COALESCE(SUM(COALESCE(jc.oil_cost, j.oil_cost, 0)), 0)::double precision AS lubricants,
             COALESCE(SUM(COALESCE(jc.general_cost, j.general_cost, 0) + COALESCE(jc.external_cost, j.external_cost, 0) + COALESCE(jc.other_cost, j.other_cost, 0)), 0)::double precision AS other_material,
             COALESCE(SUM(COALESCE(jc.total_cost, j.total_cost, 0)), 0)::double precision AS total_cost
        FROM "${sc}".job_cards j
        LEFT JOIN "${sc}".job_costs jc ON jc.job_id = j.id
       WHERE COALESCE(j.status, '') <> 'REJECTED'
         ${ym ? 'AND LEFT(COALESCE(CAST(j.completed_at AS TEXT), CAST(j.closed_at AS TEXT), CAST(j.requested_at AS TEXT), CAST(j.created_at AS TEXT)), 7) = ?' : ''}
       GROUP BY 1
    `, ym ? [sc, ym] : [sc]))),
    Promise.all(targetSchemas.map((sc) => safeAll(core, `
      SELECT COALESCE(sv.workshop_id, (SELECT w.id FROM core.workshops w WHERE LOWER(w.code) = LOWER(?) LIMIT 1), 1) AS workshop_id,
             COUNT(*)::int AS services,
             COALESCE(SUM(sv.grand_total), 0)::double precision AS service_cost
        FROM "${sc}".service_jobs sv
       WHERE COALESCE(sv.status, 'ACTIVE') <> 'VOIDED'
         ${ym ? 'AND LEFT(CAST(sv.service_date AS TEXT), 7) = ?' : ''}
       GROUP BY 1
    `, ym ? [sc, ym] : [sc]))),
    Promise.all(targetSchemas.map((sc) => safeAll(core, `
      SELECT COALESCE(j.workshop_id, (SELECT w.id FROM core.workshops w WHERE LOWER(w.code) = LOWER(?) LIMIT 1), 1) AS workshop_id,
             COALESCE(SUM(w.hours), 0)::double precision AS hours_booked
        FROM "${sc}".job_daily_work w
        LEFT JOIN "${sc}".job_cards j ON j.id = w.job_id
       ${ym ? 'WHERE LEFT(CAST(w.work_date AS TEXT), 7) = ?' : ''}
       GROUP BY 1
    `, ym ? [sc, ym] : [sc]))),
    safeAll(core, `
      SELECT workshop_id,
             COALESCE(SUM(COALESCE(electricity_cost,0)+COALESCE(internet_bill,0)+COALESCE(telephone_allowance,0)+COALESCE(travelling_allowance,0)+COALESCE(other_expenses,0)), 0)::double precision AS overheads
        FROM core.workshop_monthly_overheads
       ${ym ? 'WHERE year_month = ?' : ''}
       GROUP BY workshop_id
    `, ym ? [ym] : []),
  ]);

  const byWs = new Map();
  for (const grp of jobsNested) {
    for (const r of grp) {
      const wid = num(r.workshop_id);
      const cur = byWs.get(wid) || { jobs: 0, jobs_closed: 0, labour: 0, spare_parts: 0, lubricants: 0, other_material: 0, total_cost: 0 };
      cur.jobs += num(r.jobs);
      cur.jobs_closed += num(r.jobs_closed);
      cur.labour = money.add(cur.labour, r.labour);
      cur.spare_parts = money.add(cur.spare_parts, r.spare_parts);
      cur.lubricants = money.add(cur.lubricants, r.lubricants);
      cur.other_material = money.add(cur.other_material, r.other_material);
      cur.total_cost = money.add(cur.total_cost, r.total_cost);
      byWs.set(wid, cur);
    }
  }
  const svcByWs = new Map();
  for (const grp of svcsNested) {
    for (const r of grp) {
      const wid = num(r.workshop_id);
      const cur = svcByWs.get(wid) || { services: 0, service_cost: 0 };
      cur.services += num(r.services);
      cur.service_cost = money.add(cur.service_cost, r.service_cost);
      svcByWs.set(wid, cur);
    }
  }
  const hrsByWs = new Map();
  for (const grp of hrsNested) {
    for (const r of grp) {
      const wid = num(r.workshop_id);
      hrsByWs.set(wid, r2((hrsByWs.get(wid) || 0) + num(r.hours_booked)));
    }
  }
  const ovByWs = new Map(ovs.map((r) => [num(r.workshop_id), num(r.overheads)]));

  const rows = list.map((w) => {
    const wid = num(w.id);
    const j = byWs.get(wid) || {};
    const sv = svcByWs.get(wid) || {};
    const ov = r2(ovByWs.get(wid) || 0);
    const tot = money.add(num(j.total_cost), num(sv.service_cost), ov);
    return {
      id: wid,
      code: w.code,
      name: w.name,
      jobs: num(j.jobs),
      repair_jobs: num(j.jobs),
      jobs_closed: num(j.jobs_closed),
      services: num(sv.services),
      labour: r2(j.labour),
      spare_parts: r2(j.spare_parts),
      lubricants: r2(j.lubricants),
      other_material: r2(j.other_material),
      overheads: ov,
      total: tot,
      total_cost: tot,
      hours_booked: r2(hrsByWs.get(wid) || 0),
    };
  });
  return { workshops: rows, rows, year: qy, month: qm, ...(useCanonical ? { costing_source: 'canonical' } : {}) };
}

async function computeOverheadVehiclesSummaryPg(wsId, year, month) {
  const core = coreDb();
  const ym = `${year}-${String(month).padStart(2, '0')}`;
  const daysInMonth = new Date(year, month, 0).getDate() || 30;
  const fromDate = `${ym}-01`;
  const toDate = `${ym}-${String(daysInMonth).padStart(2, '0')}`;

  const [fixedRaw, staysRaw, ratesRaw, fuelRaw, catalogRaw] = await Promise.all([
    safeAll(core, `
      SELECT f.*, w.name AS workshop_name, a.code, a.ec_code, a.registration, a.brand, a.type
        FROM core.workshop_fixed_vehicles f
        JOIN core.assets a ON a.id = f.asset_id
        LEFT JOIN core.workshops w ON w.id = f.workshop_id
       WHERE COALESCE(f.active, TRUE) = TRUE
         ${wsId ? 'AND f.workshop_id = ?' : ''}
       ORDER BY f.workshop_id, f.id
    `, wsId ? [Number(wsId)] : []),
    safeAll(core, `
      SELECT st.*, a.code, a.ec_code, a.registration, a.brand, a.type
        FROM core.workshop_temp_vehicle_stays st
        JOIN core.assets a ON a.id = st.asset_id
       WHERE st.date_from <= ? AND st.date_to >= ?
         ${wsId ? 'AND st.workshop_id = ?' : ''}
       ORDER BY st.date_from DESC, st.id DESC
    `, wsId ? [toDate, fromDate, Number(wsId)] : [toDate, fromDate]),
    safeAll(core, `
      SELECT asset_id, rate_basis, rate_cents, dry_rate_cents, wet_rate_cents, dy_dry_cents, dy_wet_cents, hr_dry_cents, hr_wet_cents
        FROM core.fleet_rental_rates
       WHERE asset_id IS NOT NULL
    `),
    safeAll(core, `
      SELECT asset_id, CAST(issue_date AS TEXT) AS issue_date,
             COALESCE(litres, 0)::double precision AS litres,
             CASE
               WHEN COALESCE(total_cost_cents, 0) > 0 THEN total_cost_cents / 100.0
               WHEN COALESCE(cost_cents, 0) > 0 THEN cost_cents / 100.0
               WHEN COALESCE(total_price, 0) > 0 THEN total_price
               ELSE COALESCE(litres, 0) * COALESCE(unit_price, 0)
             END::double precision AS cost_rs
        FROM core.fuel_issues
       WHERE asset_id IS NOT NULL AND COALESCE(is_voided, FALSE) = FALSE AND COALESCE(voided, FALSE) = FALSE
         AND LEFT(CAST(issue_date AS TEXT), 7) = ?
    `, [ym]),
    safeAll(core, `
      SELECT a.id, a.code, a.ec_code, a.registration, a.brand, a.type,
             r.dry_rate_cents, r.wet_rate_cents, r.dy_dry_cents, r.dy_wet_cents, r.rate_cents, r.rate_basis
        FROM core.assets a
        LEFT JOIN core.fleet_rental_rates r ON r.asset_id = a.id
       ORDER BY COALESCE(a.registration, a.code) ASC
       LIMIT 1600
    `),
  ]);

  const rateByAsset = new Map();
  for (const r of ratesRaw) rateByAsset.set(Number(r.asset_id), r);
  const fuelByAsset = new Map();
  for (const f of fuelRaw) {
    const aid = Number(f.asset_id);
    if (!fuelByAsset.has(aid)) fuelByAsset.set(aid, []);
    fuelByAsset.get(aid).push(f);
  }

  const dailyRateFor = (aid, mode) => {
    const r = rateByAsset.get(aid);
    if (!r) return 0;
    const m = String(mode || 'DRY').toUpperCase();
    if (m.includes('WET')) return num(r.dy_wet_cents || r.wet_rate_cents || r.rate_cents) / 100;
    return num(r.dy_dry_cents || r.dry_rate_cents || r.rate_cents) / 100;
  };

  const fixed = fixedRaw.map((f) => {
    const aid = Number(f.asset_id);
    const fList = fuelByAsset.get(aid) || [];
    const litres = r2(fList.reduce((acc, x) => acc + num(x.litres), 0));
    const fuelCost = r2(fList.reduce((acc, x) => acc + num(x.cost_rs), 0));
    const dRate = dailyRateFor(aid, f.hire_rate_mode);
    const hireCost = f.custom_monthly_hire_rs != null ? r2(f.custom_monthly_hire_rs) : r2(dRate * daysInMonth);
    const basis = f.custom_monthly_hire_rs != null
      ? `Custom monthly Rs ${hireCost.toLocaleString('en-US')}`
      : (dRate > 0 ? `${daysInMonth}d × Rs ${r2(dRate).toLocaleString('en-US')}/day` : 'No rate configured');
    return {
      ...f,
      id: num(f.id),
      asset_id: aid,
      reg_no: f.registration || f.code || `AST-${aid}`,
      litres,
      fuel_issue_count: fList.length,
      fuel_cost_rs: fuelCost,
      hire_cost_rs: hireCost,
      hire_basis_detail: basis,
      min_applied: false,
      total_cost_rs: r2(fuelCost + hireCost),
    };
  });

  const stays = staysRaw.map((st) => {
    const aid = Number(st.asset_id);
    const effFrom = st.date_from > fromDate ? st.date_from : fromDate;
    const effTo = st.date_to < toDate ? st.date_to : toDate;
    const d1 = Date.parse(`${effFrom}T00:00:00Z`);
    const d2 = Date.parse(`${effTo}T00:00:00Z`);
    const days = (Number.isFinite(d1) && Number.isFinite(d2) && d2 >= d1) ? Math.round((d2 - d1) / 86400000) + 1 : 1;
    const fList = (fuelByAsset.get(aid) || []).filter((x) => String(x.issue_date).slice(0, 10) >= effFrom && String(x.issue_date).slice(0, 10) <= effTo);
    const litres = r2(fList.reduce((acc, x) => acc + num(x.litres), 0));
    const autoFuel = r2(fList.reduce((acc, x) => acc + num(x.cost_rs), 0));
    const fuelCost = st.manual_fuel_rs != null ? r2(st.manual_fuel_rs) : autoFuel;
    const dRate = dailyRateFor(aid, st.hire_rate_mode);
    const hireCost = st.manual_hire_rs != null ? r2(st.manual_hire_rs) : r2(dRate * days);
    const basis = st.manual_hire_rs != null
      ? `Manual Rs ${hireCost.toLocaleString('en-US')}`
      : (dRate > 0 ? `${days}d × Rs ${r2(dRate).toLocaleString('en-US')}/day` : `${days}d (no rate)`);
    return {
      ...st,
      id: num(st.id),
      asset_id: aid,
      reg_no: st.registration || st.code || `AST-${aid}`,
      days,
      litres,
      fuel_source: st.manual_fuel_rs != null ? 'MANUAL' : 'AUTO',
      fuel_cost_rs: fuelCost,
      hire_cost_rs: hireCost,
      hire_basis_detail: basis,
      min_applied: false,
      total_cost_rs: r2(fuelCost + hireCost),
    };
  });

  const fuelTotal = r2([...fixed, ...stays].reduce((a, v) => a + num(v.fuel_cost_rs), 0));
  const hireTotal = r2([...fixed, ...stays].reduce((a, v) => a + num(v.hire_cost_rs), 0));
  const grandTotal = r2(fuelTotal + hireTotal);

  return {
    fixed,
    stays,
    vehicles_catalog: catalogRaw.map((a) => ({
      id: num(a.id),
      code: a.code,
      ec_code: a.ec_code,
      registration: a.registration,
      brand: a.brand,
      type: a.type,
      daily_dry_rs: r2(num(a.dy_dry_cents || a.dry_rate_cents || a.rate_cents) / 100),
      daily_wet_rs: r2(num(a.dy_wet_cents || a.wet_rate_cents) / 100),
    })),
    summary: {
      fixed_count: fixed.length,
      stays_count: stays.length,
      fuel_total: fuelTotal,
      hire_total: hireTotal,
      grand_total: grandTotal,
    },
  };
}

async function repairSectionsPg(req, year, month) {
  const d = await monthlyCostPg.buildMonthlyCostDataPg(req, year, month, { computeOverheadVehiclesSummaryPg });
  return {
    year: d.year,
    month: d.month,
    ym: d.ym,
    period: d.period,
    workshop_id: d.filter_workshop_id,
    closed_jobs: d.repair.closed_jobs,
    pending_jobs: d.repair.pending_jobs,
    other_labour: d.repair.other_labour,
    spares_supply: d.repair.spares_supply,
    closed_total: d.repair.closed_sec.total,
    pending_total: d.repair.pending_sec.total,
    other_labour_total: d.repair.other_labour_sec.total,
    other_labour_outside: d.repair.other_labour_sec.outside,
    spares_supply_total: d.repair.spares_sec.total,
    sums: d.repair.sums,
    tally: d.repair.tally,
    sections: [
      { key: 'closed', label: 'Closed Jobs', count: d.repair.closed_jobs.length, total: d.repair.closed_sec.total },
      { key: 'pending', label: 'Pending Jobs', count: d.repair.pending_jobs.length, total: d.repair.pending_sec.total },
      { key: 'other', label: 'Other Labour', count: d.repair.other_labour.length, total: d.repair.other_labour_sec.total },
      { key: 'spares', label: 'Spares Supply', count: d.repair.spares_supply.length, total: d.repair.spares_sec.total },
    ],
    rows: [...d.repair.closed_jobs, ...d.repair.pending_jobs],
  };
}

async function syncRepairLabourPg(req, ym) {
  const ws = await workshopDb(req.user);
  return syncJobLabourForMonthPg(ws, ym);
}

async function monthlyInputsPg(req, year, month) {
  const d = await monthlyCostPg.buildMonthlyCostDataPg(req, year, month, { computeOverheadVehiclesSummaryPg });
  return {
    year: d.year,
    month: d.month,
    workshop_id: d.workshop_id,
    editable: true,
    report_settings: d.report_settings,
    inputs: d.inputs,
    daily_work: d.daily_work,
    service_jobs: d.service_jobs,
    attendance_staff: d.salaries ? (d.salaries.staff || []).filter((x) => x.source === 'attendance') : [],
    mechanics: d.salaries ? d.salaries.mechanics : [],
    preview: d.preview,
    general: d.preview.general,
    fuel: d.preview.fuel,
    salary: d.preview.salary,
    other: d.preview.other,
    total_cost: d.preview.total_cost,
  };
}

async function workshopOverheadVehiclesPg(req, year, month) {
  const wsList = await workshops.listActiveAsync();
  const defaultWsId = (await workshops.defaultIdAsync()) || 1;
  const wsId = Number((req.query && req.query.workshop_id) || defaultWsId);
  const ov = await computeOverheadVehiclesSummaryPg(wsId, year, month);
  return {
    year,
    month,
    workshop_id: wsId,
    default_workshop_id: defaultWsId,
    workshops: wsList,
    editable: true,
    fixed: ov.fixed,
    stays: ov.stays,
    fixed_vehicles: ov.fixed,
    temp_stays: ov.stays,
    all_fixed_config: ov.fixed,
    vehicles_catalog: ov.vehicles_catalog,
    sheet8_overlap_warnings: [],
    summary: ov.summary,
    totals: { fuel: ov.summary.fuel_total, hire: ov.summary.hire_total, total: ov.summary.grand_total },
  };
}

async function jobReportPg(req, jobId) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const jid = Number(jobId);
  const job = await safeGet(ws, `
    SELECT j.*, a.code AS asset_code, a.registration AS asset_reg, a.registration,
           a.ec_code AS asset_ec, a.type AS asset_type, a.brand AS asset_brand, a.brand,
           a.model_no AS model, p.name AS project_name
      FROM ${s}.job_cards j
      LEFT JOIN core.assets a ON a.id = j.asset_id
      LEFT JOIN core.projects p ON p.id = j.project_id
     WHERE j.id = ?
  `, [jid]);
  if (!job) return null;

  const [labour, parts, requested, received, dailyWork, oil, general] = await Promise.all([
    safeAll(ws, `SELECT * FROM ${s}.job_labour WHERE job_id = ? ORDER BY work_date, id`, [jid]),
    safeAll(ws, `SELECT * FROM ${s}.job_parts WHERE job_id = ? ORDER BY id`, [jid]),
    safeAll(ws, `
      SELECT DISTINCT ml.id, m.mrn_no, CAST(m.req_date AS TEXT) AS req_date, ml.description, ml.category,
             COALESCE(ml.qty, 0)::double precision AS qty,
             COALESCE(ml.qty_received, 0)::double precision AS qty_received,
             (COALESCE(ml.qty, 0) - COALESCE(ml.qty_received, 0))::double precision AS pending,
             COALESCE(ml.purchase_source, m.purchase_source,
                      (SELECT g.purchase_source_norm FROM ${s}.grn g
                        WHERE g.mrn_line_id = ml.id AND g.purchase_source_norm IS NOT NULL LIMIT 1)) AS source
        FROM ${s}.mrn_lines ml
        JOIN ${s}.mrn m ON m.id = ml.mrn_id
       WHERE m.job_id = ?
          OR ml.id IN (SELECT jp.mrn_line_id FROM ${s}.job_parts jp WHERE jp.job_id = ? AND jp.mrn_line_id IS NOT NULL)
       ORDER BY req_date NULLS LAST, m.mrn_no, ml.id
    `, [jid, jid]),
    safeAll(ws, `
      SELECT DISTINCT g.id, g.grn_no, g.description, COALESCE(g.qty, 0)::double precision AS qty,
             g.unit_price::double precision AS unit_price, g.supplier, g.invoice_no,
             CAST(COALESCE(g.delivery_date, g.grn_date) AS TEXT) AS delivery_date,
             COALESCE(g.purchase_source_norm, ml.purchase_source, m.purchase_source) AS source,
             m.mrn_no
        FROM ${s}.grn g
        LEFT JOIN ${s}.mrn m ON m.id = g.mrn_id
        LEFT JOIN ${s}.mrn_lines ml ON ml.id = g.mrn_line_id
       WHERE m.job_id = ?
          OR g.id IN (SELECT jp.source_id FROM ${s}.job_parts jp WHERE jp.job_id = ? AND jp.source_type = 'grn')
       ORDER BY delivery_date NULLS LAST, g.id
    `, [jid, jid]),
    safeAll(ws, `
      SELECT CAST(work_date AS TEXT) AS work_date, mechanic, description,
             COALESCE(hours, 0)::double precision AS hours,
             COALESCE(is_external, FALSE) AS is_external,
             COALESCE(external_value, 0)::double precision AS external_value,
             COALESCE(outside_labour, 0)::double precision AS outside_labour
        FROM ${s}.job_daily_work
       WHERE job_id = ?
       ORDER BY work_date, id
    `, [jid]),
    safeAll(ws, `
      SELECT CAST(sl.txn_date AS TEXT) AS txn_date, sl.qty::double precision AS qty,
             COALESCE(sl.unit_price, pr.unit_price, 0)::double precision AS unit_price,
             pr.name AS product_name, pr.unit
        FROM ${s}.stock_ledger sl
        JOIN core.products pr ON pr.id = sl.product_id
       WHERE sl.job_id = ? AND sl.kind = 'issue' AND COALESCE(sl.voided, FALSE) = FALSE
       ORDER BY sl.txn_date, sl.id
    `, [jid]),
    safeAll(ws, `
      SELECT CAST(g.txn_date AS TEXT) AS txn_date, g.qty::double precision AS qty,
             COALESCE(g.unit_price, si.unit_cost, 0)::double precision AS unit_price,
             si.name AS item_name
        FROM ${s}.general_item_txns g
        JOIN ${s}.store_items si ON si.id = g.store_item_id
       WHERE g.job_id = ? AND g.txn_type = 'issue'
       ORDER BY g.txn_date, g.id
    `, [jid]),
  ]);

  let inspections = null;
  try {
    const jobCardsRepo = require('./jobCardsRepo');
    const repo = await jobCardsRepo.forUser(req.user);
    inspections = await require('../../lib/job_inspections').getJobInspectionDataAsync(repo, jid, { job, readOnly: true });
  } catch (_) { inspections = null; }

  const labourCost = r2(job.labour_cost);
  const materialCost = r2(job.material_cost);
  const oilCost = r2(job.oil_cost);
  const generalCost = r2(job.general_cost);
  const externalCost = r2(job.external_cost);
  const otherCost = r2(job.other_cost);
  const totalCost = r2(job.total_cost);

  const totals = {
    labour_cost: labourCost,
    material_cost: materialCost,
    oil_cost: oilCost,
    general_cost: generalCost,
    external_cost: externalCost,
    other_cost: otherCost,
    total_cost: totalCost,
    hours: r2(dailyWork.reduce((acc, w) => acc + num(w.hours), 0)),
    requested_lines: requested.length,
    requested_qty: r2(requested.reduce((acc, r) => acc + num(r.qty), 0)),
    received_qty: r2(requested.reduce((acc, r) => acc + num(r.qty_received), 0)),
    pending_qty: r2(requested.reduce((acc, r) => acc + Math.max(0, num(r.pending)), 0)),
    received_value: r2(received.reduce((acc, g) => acc + num(g.qty) * num(g.unit_price), 0)),
    unpriced: received.filter((g) => g.unit_price == null).length,
    outside_labour: r2(dailyWork.reduce((acc, w) => acc + num(w.outside_labour), 0)),
  };
  return { job, requested, received, dailyWork, parts, labour, oil, general, totals, inspections, total_cost: totalCost };
}

async function teardownAssetPg(req, assetId) {
  const core = coreDb();
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const aid = Number(assetId);
  const asset = await safeGet(core, 'SELECT id, code, registration, ec_code, brand, type, asset_class FROM core.assets WHERE id = ?', [aid]);
  if (!asset) return null;

  const wsId = await scope.reportWsAsync(req.user, req.query && req.query.workshop_id);
  const wsFilter = wsId ? ' AND j.workshop_id = ?' : '';
  const wsParams = wsId ? [aid, Number(wsId)] : [aid];

  const [bucketRow, jobs, parts, mechRows] = await Promise.all([
    safeGet(ws, `
      SELECT COALESCE(SUM(labour_cost), 0)::double precision AS labour,
             COALESCE(SUM(material_cost), 0)::double precision AS material,
             COALESCE(SUM(oil_cost), 0)::double precision AS oil,
             COALESCE(SUM(general_cost), 0)::double precision AS general,
             COALESCE(SUM(external_cost), 0)::double precision AS external,
             COALESCE(SUM(other_cost), 0)::double precision AS other,
             COALESCE(SUM(total_cost), 0)::double precision AS total,
             COUNT(*)::int AS jobs
        FROM ${s}.job_cards j
       WHERE j.asset_id = ?${wsFilter}
    `, wsParams, { labour: 0, material: 0, oil: 0, general: 0, external: 0, other: 0, total: 0, jobs: 0 }),
    safeAll(ws, `
      SELECT j.id, j.job_no, j.type, j.status, CAST(j.requested_at AS TEXT) AS requested_at,
             COALESCE(j.labour_cost, 0)::double precision AS labour_cost,
             COALESCE(j.material_cost, 0)::double precision AS material_cost,
             COALESCE(j.oil_cost, 0)::double precision AS oil_cost,
             COALESCE(j.external_cost, 0)::double precision AS external_cost,
             COALESCE(j.total_cost, 0)::double precision AS total_cost,
             j.workshop_id, w.name AS workshop_name
        FROM ${s}.job_cards j
        LEFT JOIN core.workshops w ON w.id = j.workshop_id
       WHERE j.asset_id = ?${wsFilter}
       ORDER BY j.total_cost DESC NULLS LAST, j.id DESC
       LIMIT 50
    `, wsParams),
    safeAll(ws, `
      SELECT MAX(jp.description) AS description, COUNT(*)::int AS lines,
             COALESCE(SUM(COALESCE(jp.qty, 0) * COALESCE(jp.unit_price, 0)), 0)::double precision AS value
        FROM ${s}.job_parts jp
        JOIN ${s}.job_cards j ON j.id = jp.job_id
       WHERE j.asset_id = ? AND jp.unit_price IS NOT NULL AND jp.description IS NOT NULL${wsFilter}
       GROUP BY LOWER(jp.description)
       ORDER BY value DESC
       LIMIT 10
    `, wsParams),
    safeAll(ws, `
      SELECT jl.mechanic,
             COALESCE(SUM(jl.hours), 0)::double precision AS hours,
             COALESCE(SUM(jl.amount), 0)::double precision AS amount
        FROM ${s}.job_labour jl
        JOIN ${s}.job_cards j ON j.id = jl.job_id
       WHERE j.asset_id = ? AND jl.mechanic IS NOT NULL${wsFilter}
       GROUP BY jl.mechanic
       ORDER BY amount DESC
       LIMIT 10
    `, wsParams),
  ]);

  let hydVerified = 0;
  let hydPending = 0;
  try {
    const hRow = await safeGet(core, `
      SELECT COALESCE(SUM(
               CASE WHEN UPPER(COALESCE(i."W1CostStatus", 'PENDING_REVIEW')) IN ('INCLUDE_OUR_COST', 'INCLUDE_BILLED', 'VERIFIED', 'INCLUDED', 'APPROVED')
                    THEN COALESCE(i."W1CostBasisAmount", i."GrandTotal", 0)
                    ELSE 0 END
             ), 0)::double precision AS verified,
             COALESCE(SUM(
               CASE WHEN UPPER(COALESCE(i."W1CostStatus", 'PENDING_REVIEW')) NOT IN ('INCLUDE_OUR_COST', 'INCLUDE_BILLED', 'VERIFIED', 'INCLUDED', 'APPROVED', 'EXCLUDE_DUPLICATE', 'SHOP_OVERHEAD', 'EXCLUDED')
                    THEN COALESCE(i."GrandTotal", 0)
                    ELSE 0 END
             ), 0)::double precision AS pending
        FROM hydraulic."Invoices" i
        JOIN hydraulic."Machines" m ON m."MachineID" = i."MachineID"
       WHERE m."W1AssetID" = ?
         AND COALESCE(i."IsInternal", 0) = 1
         AND COALESCE(i."Status", '') = 'Finalized'
    `, [aid], { verified: 0, pending: 0 });
    hydVerified = r2(hRow && hRow.verified);
    hydPending = r2(hRow && hRow.pending);
  } catch (_) {}

  const wsName = wsId
    ? ((await safeGet(core, 'SELECT name FROM core.workshops WHERE id = ?', [Number(wsId)])) || {}).name || null
    : null;

  const buckets = {
    jobs: num(bucketRow.jobs),
    labour: r2(bucketRow.labour),
    material: r2(bucketRow.material),
    oil: r2(bucketRow.oil),
    general: r2(bucketRow.general),
    external: r2(bucketRow.external),
    hydraulic_hose: hydVerified,
    hydraulic_hose_pending: hydPending,
    other: r2(bucketRow.other),
    total: r2(num(bucketRow.total) + hydVerified),
  };

  return {
    asset,
    workshop_id: wsId || null,
    workshop_name: wsName,
    buckets,
    jobs,
    parts,
    mechanics: mechRows,
    sections: [],
    totals: { total: buckets.total },
  };
}

async function dailyReportPg(req, kind) {
  const ws = await workshopDb(req.user);
  const core = coreDb();
  const s = ws.schema;
  const today = new Date().toISOString().slice(0, 10);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String((req.query && req.query.date) || '')) ? String(req.query.date) : today;
  const wsId = (await scope.reportWsAsync(req.user, req.query && req.query.workshop_id)) || 0;
  const isToday = date === today;
  if (!isToday && !(req.query && req.query.live)) {
    const snap = await safeGet(
      ws,
      `SELECT generated_at, row_count, payload FROM ${s}.daily_report_snapshots WHERE kind = ? AND report_date = ? AND workshop_id = ? LIMIT 1`,
      [kind, date, Number(wsId)]
    );
    if (snap && snap.payload) {
      try {
        const parsed = JSON.parse(snap.payload);
        const isStaleEmptyDailyCost = kind === 'daily_cost' && parsed.summary
          && Number(parsed.summary.internal_labour_value || 0) === 0
          && Number(parsed.summary.outside_value || 0) === 0;
        if ((kind !== 'daily_cost' || parsed.labour) && !isStaleEmptyDailyCost) {
          return { ...parsed, kind, date, as_of: date, saved: true, generated_at: snap.generated_at, row_count: num(snap.row_count) };
        }
      } catch (_) {}
    }
  }
  const lastSave = await safeGet(
    ws,
    `SELECT generated_at FROM ${s}.daily_report_snapshots WHERE kind = ? AND report_date = ? AND workshop_id = ? LIMIT 1`,
    [kind, date, Number(wsId)]
  );
  const baseMeta = {
    kind,
    date,
    as_of: date,
    saved: false,
    last_saved_at: lastSave ? lastSave.generated_at : null,
    generated_at: new Date().toISOString(),
  };

  if (kind === 'daily_cost') {
    const ym = date.slice(0, 7);
    const yr = Number(ym.slice(0, 4));
    const mo = Number(ym.slice(5, 7));
    const daysInMonth = new Date(yr, mo, 0).getDate() || 30;
    const effWsId = Number(wsId) || (await workshops.defaultIdAsync()) || 1;
    const [wsRow, ovRow, rateCtx, dwRows, svcDayRows, issueRows, extParts] = await Promise.all([
      safeGet(core, 'SELECT id, name FROM core.workshops WHERE id = ?', [effWsId], { id: effWsId, name: 'Central Workshop' }),
      safeGet(core, 'SELECT * FROM core.workshop_monthly_overheads WHERE workshop_id = ? AND year_month = ? LIMIT 1', [effWsId, ym], {}),
      loadLabourRateContextPg(ws, s),
      safeAll(ws, `
        SELECT w.id, w.job_id, w.mechanic, w.description, COALESCE(w.hours, 0)::double precision AS hours,
               COALESCE(w.travel, 0) AS travel, COALESCE(w.is_external, FALSE) AS is_external,
               COALESCE(w.external_value, 0)::double precision AS external_value,
               COALESCE(w.outside_labour, 0)::double precision AS outside_labour,
               j.job_no, a.code AS asset_code, a.registration
          FROM ${s}.job_daily_work w
          LEFT JOIN ${s}.job_cards j ON j.id = w.job_id
          LEFT JOIN core.assets a ON a.id = COALESCE(w.asset_id, j.asset_id)
         WHERE CAST(w.work_date AS TEXT) = ?
           ${wsId ? 'AND (j.workshop_id = ? OR j.workshop_id IS NULL)' : ''}
         ORDER BY w.id ASC
      `, wsId ? [date, Number(wsId)] : [date]),
      safeAll(ws, `
        SELECT sv.id, sv.job_no, sv.service_type, sv.repair_details, sv.performed_by_type, sv.vendor_name,
               COALESCE(sv.labour_charge, 0)::double precision AS labour_charge,
               COALESCE(sv.outside_estimate, 0)::double precision AS outside_estimate,
               COALESCE(sv.external_service_charge, 0)::double precision AS external_service_charge,
               COALESCE(a.registration, a.code, sv.vehicle_label, '—') AS vehicle
          FROM ${s}.service_jobs sv
          LEFT JOIN core.assets a ON a.id = sv.asset_id
         WHERE CAST(sv.service_date AS TEXT) = ?
           AND COALESCE(sv.status, 'ACTIVE') <> 'VOIDED'
           ${wsId ? 'AND COALESCE(sv.workshop_id, 1) = ?' : ''}
         ORDER BY sv.id ASC
      `, wsId ? [date, Number(wsId)] : [date]),
      safeAll(ws, `
        SELECT i.id, i.description, i.part_number, i.qty, i.unit, i.unit_price, i.category,
               COALESCE(g.purchase_source_norm, g.purchase_source, '') AS psrc,
               j.job_no, a.code AS asset_code, a.registration
          FROM ${s}.issues i
          LEFT JOIN ${s}.grn g ON g.id = i.grn_id
          LEFT JOIN ${s}.job_cards j ON j.id = i.job_id
          LEFT JOIN core.assets a ON a.id = i.asset_id
         WHERE CAST(i.issue_date AS TEXT) = ? AND COALESCE(i.voided, FALSE) = FALSE
         ORDER BY i.id DESC
      `, [date]),
      safeAll(ws, `
        SELECT jp.id, jp.job_id, jp.description, jp.qty, jp.unit_price,
               j.job_no, a.code AS asset_code, a.registration
          FROM ${s}.job_parts jp
          JOIN ${s}.job_cards j ON j.id = jp.job_id
          LEFT JOIN core.assets a ON a.id = j.asset_id
         WHERE (jp.source_type = 'external' OR COALESCE(jp.is_external_repair, FALSE) = TRUE)
           AND LEFT(CAST(jp.created_at AS TEXT), 10) = ?
      `, [date]),
    ]);

    const labourLines = [];
    const outsideLines = [];
    for (const w of dwRows) {
      const veh = w.registration || w.asset_code || '—';
      const hrs = num(w.hours);
      const isTravel = Number(w.travel) === 1 || w.travel === true;

      // A. Internal Labour (crew-split hours × effective-dated rate, matching src/lib/daily_cost.js)
      if (!w.is_external && hrs > 0) {
        const names = mechanics.splitMechanics(w.mechanic);
        if (!names.length) {
          labourLines.push({
            id: num(w.id),
            mechanic: w.mechanic || '(unassigned)',
            travel: isTravel,
            vehicle: veh,
            job_id: w.job_id ? num(w.job_id) : null,
            job_no: w.job_no || '—',
            description: w.description || '',
            hours: r2(hrs),
            rate: 0,
            amount: 0,
          });
        } else {
          for (const rawNm of names) {
            const canon = rateCtx.resolveName(rawNm);
            const rate = rateCtx.rateOnDate(canon, date, 250);
            const amt = r2(hrs * rate);
            labourLines.push({
              id: num(w.id),
              mechanic: canon,
              travel: isTravel,
              vehicle: veh,
              job_id: w.job_id ? num(w.job_id) : null,
              job_no: w.job_no || '—',
              description: w.description || '',
              hours: r2(hrs),
              rate: r2(rate),
              amount: amt,
            });
          }
        }
      }

      // B. Outside Labour Value (both normal rows' outside_labour and external rows' external_value)
      const outVal = num(w.outside_labour) > 0
        ? num(w.outside_labour)
        : (w.is_external && num(w.external_value) > 0 ? num(w.external_value) : 0);
      if (outVal > 0) {
        outsideLines.push({
          id: num(w.id),
          mechanic: w.mechanic || '(outside contractor)',
          vehicle: veh,
          job_id: w.job_id ? num(w.job_id) : null,
          job_no: w.job_no || '—',
          description: w.description || 'Outside repair / labour',
          source: 'daily_work',
          amount: r2(outVal),
        });
      }
    }

    // C. Same-day Service Records — Our Labour & Outside Labour / External Vendor charges
    for (const sv of svcDayRows) {
      if (num(sv.labour_charge) > 0) {
        labourLines.push({
          id: num(sv.id),
          mechanic: 'Workshop Service',
          travel: false,
          vehicle: sv.vehicle || '—',
          job_id: null,
          job_no: sv.job_no || `SVC-${sv.id}`,
          description: `Service (${sv.service_type || 'Full Service'})${sv.repair_details ? ' — ' + sv.repair_details : ''}`,
          hours: 0,
          rate: r2(sv.labour_charge),
          amount: r2(sv.labour_charge),
          source: 'service',
        });
      }
      const svcOut = num(sv.outside_estimate) > 0 ? num(sv.outside_estimate) : num(sv.external_service_charge);
      if (svcOut > 0) {
        outsideLines.push({
          id: num(sv.id),
          mechanic: sv.vendor_name || 'Service Outside Estimate',
          vehicle: sv.vehicle || '—',
          job_id: null,
          job_no: sv.job_no || `SVC-${sv.id}`,
          description: `Service (${sv.service_type || 'Full Service'})${sv.repair_details ? ' — ' + sv.repair_details : ''}`,
          source: 'service',
          amount: r2(svcOut),
        });
      }
    }

    for (const ep of extParts) {
      outsideLines.push({
        mechanic: 'External Vendor',
        vehicle: ep.registration || ep.asset_code || '—',
        job_id: num(ep.job_id),
        job_no: ep.job_no || '—',
        description: ep.description || '',
        source: 'external_repair',
        amount: r2(num(ep.qty) * num(ep.unit_price)),
      });
    }

    const localLines = [];
    const hoLines = [];
    const genLines = [];
    for (const sp of issueRows) {
      const up = sp.unit_price != null ? num(sp.unit_price) : 0;
      const amt = r2(num(sp.qty) * up);
      const item = {
        description: sp.description || '',
        part_no: sp.part_number || '—',
        vehicle: sp.registration || sp.asset_code || '—',
        job_no: sp.job_no || '—',
        qty: r2(sp.qty),
        unit: sp.unit || '',
        unit_price: r2(up),
        amount: amt,
        is_unpriced: sp.unit_price == null,
      };
      const src = String(sp.psrc || '').toLowerCase();
      if (src.includes('local')) localLines.push(item);
      else if (src.includes('head') || src === 'ho') hoLines.push(item);
      else genLines.push(item);
    }

    const mElec = r2(ovRow && ovRow.electricity_cost);
    const mNet = r2(ovRow && ovRow.internet_bill);
    const mTel = r2(ovRow && ovRow.telephone_allowance);
    const mTrav = r2(ovRow && ovRow.travelling_allowance);
    const mOther = r2(ovRow && ovRow.other_expenses);
    const dElec = r2(mElec / daysInMonth);
    const dNet = r2(mNet / daysInMonth);
    const dTel = r2(mTel / daysInMonth);
    const dTrav = r2(mTrav / daysInMonth);
    const dOther = r2(mOther / daysInMonth);
    const dailyOverheadsVal = r2(dElec + dNet + dTel + dTrav + dOther);

    const internalLabVal = r2(labourLines.reduce((a, l) => a + l.amount, 0));
    const internalLabHrs = r2(labourLines.reduce((a, l) => a + l.hours, 0));
    const outsideVal = r2(outsideLines.reduce((a, o) => a + o.amount, 0));
    const sparesLocal = r2(localLines.reduce((a, x) => a + x.amount, 0));
    const sparesHo = r2(hoLines.reduce((a, x) => a + x.amount, 0));
    const sparesGen = r2(genLines.reduce((a, x) => a + x.amount, 0));
    const sparesTotal = r2(sparesLocal + sparesHo + sparesGen);
    const grandTotal = r2(internalLabVal + outsideVal + sparesTotal + dailyOverheadsVal);

    return {
      ...baseMeta,
      year_month: ym,
      days_in_month: daysInMonth,
      workshop_id: effWsId,
      workshop_name: wsRow ? wsRow.name : 'Central Workshop',
      labour: { lines: labourLines },
      outside: { lines: outsideLines },
      spares: {
        local_purchase: { lines: localLines },
        head_office: { lines: hoLines },
        general_items: { lines: genLines },
      },
      overheads: {
        monthly: {
          electricity_cost: mElec, internet_bill: mNet, telephone_allowance: mTel,
          travelling_allowance: mTrav, other_expenses: mOther, notes: (ovRow && ovRow.notes) || '',
        },
        daily: { electricity: dElec, internet: dNet, telephone: dTel, travelling: dTrav, other: dOther },
      },
      summary: {
        internal_labour_value: internalLabVal,
        internal_labour_hours: internalLabHrs,
        outside_value: outsideVal,
        spares_local_value: sparesLocal,
        spares_head_office_value: sparesHo,
        spares_general_value: sparesGen,
        spares_total_value: sparesTotal,
        daily_overheads_value: dailyOverheadsVal,
        grand_total: grandTotal,
        count: labourLines.length + outsideLines.length + issueRows.length,
      },
      rows: labourLines,
    };
  }

  if (kind === 'pending_parts') {
    const raw = await safeAll(ws, `
      SELECT ml.id AS line_id, ml.mrn_id, m.mrn_no, CAST(m.req_date AS TEXT) AS req_date,
             ml.description, ml.unit, ml.qty, COALESCE(ml.qty_received, 0) AS qty_received,
             COALESCE(ml.purchase_source, m.purchase_source, 'Unassigned') AS source,
             a.code AS asset_code, a.registration, p.name AS site,
             n.remarks, ml.priority_note AS note
        FROM ${s}.mrn_lines ml
        JOIN ${s}.mrn m ON m.id = ml.mrn_id
        LEFT JOIN core.assets a ON a.id = m.asset_id
        LEFT JOIN core.projects p ON p.id = m.project_id
        LEFT JOIN ${s}.pending_part_notes n ON n.mrn_line_id = ml.id
       WHERE COALESCE(ml.is_cancelled, FALSE) = FALSE
         AND COALESCE(m.status, '') <> 'cancelled'
         AND COALESCE(m.approval_status, '') <> 'rejected'
         AND COALESCE(ml.qty_received, 0) < COALESCE(ml.qty, 0)
       ORDER BY m.req_date DESC, ml.id DESC
       LIMIT 500
    `);
    const secMap = new Map();
    let seq = 1;
    const rows = raw.map((r) => {
      const label = /local/i.test(r.source) ? 'Local Purchase' : (/head|direct|ho/i.test(r.source) ? 'Head Office' : 'Unassigned Source');
      const row = {
        no: seq++,
        line_id: num(r.line_id),
        date: String(r.req_date || '').slice(0, 10),
        mrn_no: r.mrn_no || '',
        vehicle: r.registration || r.asset_code || '—',
        description: r.description || '',
        unit: r.unit || '',
        qty: r2(num(r.qty) - num(r.qty_received)),
        site: r.site || '—',
        remarks: r.remarks || '',
        note: r.note || '',
      };
      if (!secMap.has(label)) secMap.set(label, { label, mrns: new Set(), rows: [] });
      const b = secMap.get(label);
      b.mrns.add(r.mrn_no);
      b.rows.push(row);
      return row;
    });
    const sections = [...secMap.values()].map((b) => ({ label: b.label, requests: b.mrns.size, rows: b.rows }));
    return { ...baseMeta, sections, rows, summary: { count: rows.length } };
  }

  if (kind === 'pending_price') {
    const raw = await safeAll(ws, `
      SELECT g.id AS grn_id, g.grn_no, m.mrn_no,
             CAST(COALESCE(g.delivery_date, g.grn_date) AS TEXT) AS recv_date,
             g.description, g.unit, g.qty, g.supplier, g.invoice_no,
             COALESCE(g.purchase_source_norm, g.purchase_source, 'Unassigned') AS source,
             a.code AS asset_code, a.registration, p.name AS site, n.remarks
        FROM ${s}.grn g
        LEFT JOIN ${s}.mrn m ON m.id = g.mrn_id
        LEFT JOIN core.assets a ON a.id = m.asset_id
        LEFT JOIN core.projects p ON p.id = m.project_id
        LEFT JOIN ${s}.receipt_price_notes n ON n.grn_id = g.id
       WHERE g.unit_price IS NULL AND COALESCE(g.qty, 0) > 0
       ORDER BY COALESCE(g.delivery_date, g.grn_date) DESC, g.id DESC
       LIMIT 500
    `);
    const secMap = new Map();
    let seq = 1;
    const rows = raw.map((r) => {
      const label = /local/i.test(r.source) ? 'Local Purchase' : (/head|direct|ho/i.test(r.source) ? 'Head Office' : 'Other Receipts');
      const row = {
        no: seq++,
        grn_id: num(r.grn_id),
        recv_date: String(r.recv_date || '').slice(0, 10),
        grn_no: r.grn_no || '',
        mrn_no: r.mrn_no || '—',
        vehicle: r.registration || r.asset_code || '—',
        description: r.description || '',
        unit: r.unit || '',
        qty: r2(r.qty),
        supplier: r.supplier || '—',
        invoice_no: r.invoice_no || '—',
        site: r.site || '—',
        remarks: r.remarks || '',
      };
      if (!secMap.has(label)) secMap.set(label, { label, mrns: new Set(), rows: [] });
      const b = secMap.get(label);
      b.mrns.add(r.mrn_no || r.grn_no);
      b.rows.push(row);
      return row;
    });
    const sections = [...secMap.values()].map((b) => ({ label: b.label, requests: b.mrns.size, rows: b.rows }));
    return { ...baseMeta, sections, rows, summary: { count: rows.length } };
  }

  if (kind === 'day_tally') {
    const [attRows, dwRows] = await Promise.all([
      safeAll(ws, `
        SELECT ma.id, ma.mechanic_id, m.name AS mechanic_name, CAST(ma.work_date AS TEXT) AS work_date,
               ma.time_in, ma.time_out, COALESCE(ma.break_minutes, 60) AS break_minutes, ma.status, ma.note
          FROM ${s}.mechanic_attendance ma
          JOIN ${s}.mechanics m ON m.id = ma.mechanic_id
         WHERE CAST(ma.work_date AS TEXT) = ?
         ORDER BY m.name ASC
      `, [date]),
      safeAll(ws, `
        SELECT mechanic, COALESCE(SUM(hours), 0)::double precision AS hours, COUNT(DISTINCT job_id)::int AS jobs
          FROM ${s}.job_daily_work
         WHERE CAST(work_date AS TEXT) = ?
         GROUP BY mechanic
      `, [date]),
    ]);
    const bookedByName = new Map(dwRows.map((d) => [String(d.mechanic || '').trim().toLowerCase(), d]));
    const matched = new Set();
    const parseHm = (t) => {
      const m = String(t || '').match(/^(\d{1,2}):(\d{2})/);
      return m ? Number(m[1]) * 60 + Number(m[2]) : null;
    };
    const rows = attRows.map((a) => {
      const key = String(a.mechanic_name || '').trim().toLowerCase();
      const bk = bookedByName.get(key);
      if (bk) matched.add(key);
      const tIn = parseHm(a.time_in);
      const tOut = parseHm(a.time_out);
      const presentH = (tIn != null && tOut != null && tOut > tIn) ? r2((tOut - tIn - num(a.break_minutes)) / 60) : null;
      const bookedH = bk ? r2(bk.hours) : 0;
      const diff = presentH != null ? r2(bookedH - presentH) : null;
      const tally = presentH == null ? (a.status || 'present') : (Math.abs(diff) <= 0.5 ? 'matched' : (bookedH === 0 ? 'unbooked' : 'mismatch'));
      return {
        ...a,
        mechanic: a.mechanic_name,
        present_hours: presentH,
        booked_hours: bookedH,
        jobs: bk ? num(bk.jobs) : 0,
        diff,
        tally,
        tally_label: tally === 'matched' ? 'Matched' : tally === 'unbooked' ? 'Unbooked' : tally === 'mismatch' ? 'Variance' : String(tally),
        red: tally === 'mismatch' && Math.abs(diff || 0) > 1.5,
      };
    });
    const unmatched = dwRows
      .filter((d) => !matched.has(String(d.mechanic || '').trim().toLowerCase()))
      .map((d) => ({ name: d.mechanic, hours: r2(d.hours), jobs: `${num(d.jobs)} job(s)` }));
    return { ...baseMeta, rows, unmatched, sections: [], summary: { count: rows.length } };
  }

  // job_summary
  const rows = await safeAll(ws, `
    SELECT j.id, j.job_no, j.status, j.description, CAST(j.requested_at AS TEXT) AS requested_at,
           a.code AS asset_code, a.registration AS asset_reg,
           COALESCE(a.registration, a.code, '—') AS vehicle,
           p.name AS project_name,
           n.completed_repairs, n.pending_repairs, n.job_status AS note_status, n.spare_parts
      FROM ${s}.job_cards j
      LEFT JOIN core.assets a ON a.id = j.asset_id
      LEFT JOIN core.projects p ON p.id = j.project_id
      LEFT JOIN ${s}.job_summary_notes n ON n.job_id = j.id
     WHERE COALESCE(j.status, '') NOT IN ('CLOSED', 'REJECTED', 'CANCELLED')
     ORDER BY j.id DESC LIMIT 300
  `);
  return { ...baseMeta, sections: [], rows, summary: { count: rows.length } };
}

async function saveDailySnapshotPg(req, kind) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String((req.body && req.body.date) || '')) ? String(req.body.date) : new Date().toISOString().slice(0, 10);
  const wsId = (await scope.reportWsAsync(req.user, (req.body && req.body.workshop_id) || (req.query && req.query.workshop_id))) || 0;
  const fakeReq = { user: req.user, query: { date, live: '1', workshop_id: wsId || undefined } };
  const data = await dailyReportPg(fakeReq, kind);
  const nowIso = new Date().toISOString();
  const rowCount = Array.isArray(data.rows) ? data.rows.length : 0;
  await ws.run(
    `INSERT INTO ${s}.daily_report_snapshots (kind, report_date, workshop_id, generated_at, generated_by, row_count, payload)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (kind, report_date, workshop_id) DO UPDATE SET
       generated_at = EXCLUDED.generated_at,
       generated_by = EXCLUDED.generated_by,
       row_count = EXCLUDED.row_count,
       payload = EXCLUDED.payload`,
    [kind, date, Number(wsId), nowIso, req.user ? req.user.id : null, rowCount, JSON.stringify(data)]
  );
  return { ok: true, kind, as_of: date, report_date: date, workshop_id: Number(wsId), row_count: rowCount, generated_at: nowIso };
}

async function upsertJobSummaryNotesPg(req, jobId, body = {}) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const jid = Number(jobId);
  const exists = await safeGet(ws, `SELECT 1 AS v FROM ${s}.job_cards WHERE id = ?`, [jid]);
  if (!exists) return { notFound: true };
  const clean = (v) => (v == null ? null : String(v).trim().slice(0, 2000) || null);
  await ws.run(
    `INSERT INTO ${s}.job_summary_notes (job_id, completed_repairs, pending_repairs, job_status, spare_parts, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT (job_id) DO UPDATE SET
       completed_repairs = EXCLUDED.completed_repairs,
       pending_repairs = EXCLUDED.pending_repairs,
       job_status = EXCLUDED.job_status,
       spare_parts = EXCLUDED.spare_parts,
       updated_at = CURRENT_TIMESTAMP,
       updated_by = EXCLUDED.updated_by`,
    [jid, clean(body.completed_repairs), clean(body.pending_repairs), clean(body.job_status), clean(body.spare_parts), req.user ? req.user.id : null]
  );
  const saved = await safeGet(ws, `SELECT * FROM ${s}.job_summary_notes WHERE job_id = ?`, [jid]);
  return { ok: true, notes: saved };
}

async function upsertPendingPartNotesPg(req, lineId, remarksRaw) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const id = Number(lineId);
  const exists = await safeGet(ws, `SELECT mrn_id FROM ${s}.mrn_lines WHERE id = ?`, [id]);
  if (!exists) return { notFound: true };
  const remarks = remarksRaw != null ? String(remarksRaw).trim().slice(0, 500) || null : null;
  await ws.run(
    `INSERT INTO ${s}.pending_part_notes (mrn_line_id, remarks, updated_by, updated_at)
     VALUES (?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT (mrn_line_id) DO UPDATE SET
       remarks = EXCLUDED.remarks,
       updated_at = CURRENT_TIMESTAMP,
       updated_by = EXCLUDED.updated_by`,
    [id, remarks, req.user ? req.user.id : null]
  );
  return { ok: true };
}

async function upsertPendingPriceNotesPg(req, grnId, remarksRaw) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const id = Number(grnId);
  const exists = await safeGet(ws, `SELECT id FROM ${s}.grn WHERE id = ?`, [id]);
  if (!exists) return { notFound: true };
  const remarks = remarksRaw != null ? String(remarksRaw).trim().slice(0, 500) || null : null;
  await ws.run(
    `INSERT INTO ${s}.receipt_price_notes (grn_id, remarks, updated_by, updated_at)
     VALUES (?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT (grn_id) DO UPDATE SET
       remarks = EXCLUDED.remarks,
       updated_at = CURRENT_TIMESTAMP,
       updated_by = EXCLUDED.updated_by`,
    [id, remarks, req.user ? req.user.id : null]
  );
  return { ok: true };
}

async function dailyHistoryPg(req, kind) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const lim = Math.min(Math.max(Number(req.query && req.query.limit) || 60, 1), 200);
  const rows = await safeAll(ws, `
    SELECT s.id, CAST(s.report_date AS TEXT) AS report_date, s.kind, s.row_count, s.generated_at,
           u.full_name AS generated_by_name
      FROM ${s}.daily_report_snapshots s
      LEFT JOIN core.users u ON u.id = s.generated_by
     WHERE s.kind = ?
     ORDER BY s.report_date DESC
     LIMIT ?
  `, [kind, lim]);
  return rows;
}

async function requestDelaysPg(req, opts = {}) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const wsId = await scope.reportWsAsync(req.user, req.query && req.query.workshop_id);
  const delayReport = require('../../lib/request_delay_report');

  const [grnRows, rawLines] = await Promise.all([
    safeAll(ws, `
      SELECT g.id,
             g.grn_no,
             g.mrn_id,
             g.mrn_line_id,
             LOWER(TRIM(COALESCE(g.description, ''))) AS desc_key,
             COALESCE(g.qty, 0)::double precision AS qty,
             g.unit_price::double precision AS unit_price,
             TRIM(COALESCE(g.supplier, '')) AS supplier,
             TRIM(COALESCE(g.invoice_no, '')) AS invoice_no,
             LEFT(COALESCE(CAST(g.delivery_date AS TEXT), CAST(g.grn_date AS TEXT), ''), 10) AS recv_date
        FROM ${s}.grn g
       WHERE COALESCE(g.qty, 0) > 0
         AND (g.mrn_line_id IS NOT NULL OR g.mrn_id IS NOT NULL)
    `),
    safeAll(ws, `
      SELECT ml.id AS line_id,
             ml.mrn_id,
             m.mrn_no,
             m.chain_no,
             CAST(m.req_date AS TEXT) AS req_date,
             CAST(m.required_date AS TEXT) AS required_date,
             CAST(m.certified_at AS TEXT) AS certified_at,
             CAST(m.approved_at AS TEXT) AS approved_at,
             m.approval_status,
             m.status AS mrn_status,
             m.requested_by,
             m.workshop_id,
             w.code AS workshop_code,
             w.name AS workshop_name,
             ml.description,
             ml.category,
             ml.unit,
             COALESCE(ml.qty, 0)::double precision AS qty_requested,
             COALESCE(ml.qty_received, 0)::double precision AS qty_received_col,
             COALESCE(ml.qty_short, 0)::double precision AS qty_short,
             COALESCE(ml.purchase_source, m.purchase_source) AS raw_source,
             ml.buying_priority,
             ml.priority_note,
             CAST(ml.purchased_at AS TEXT) AS purchased_at,
             ml.supplier AS line_supplier,
             a.id AS asset_id,
             a.code AS asset_code,
             a.registration AS asset_reg,
             j.id AS job_id,
             j.job_no
        FROM ${s}.mrn_lines ml
        JOIN ${s}.mrn m ON m.id = ml.mrn_id
        LEFT JOIN core.assets a ON a.id = m.asset_id
        LEFT JOIN ${s}.job_cards j ON j.id = m.job_id
        LEFT JOIN core.workshops w ON w.id = m.workshop_id
       WHERE COALESCE(ml.is_cancelled, FALSE) = FALSE
         AND COALESCE(m.status, '') <> 'cancelled'
         AND COALESCE(m.approval_status, '') <> 'rejected'
         ${wsId ? 'AND COALESCE(m.workshop_id, 1) = ?' : ''}
       ORDER BY m.req_date DESC, m.id DESC, ml.id ASC
    `, wsId ? [Number(wsId)] : []),
  ]);

  return delayReport.buildRequestDelayReport(req.query || {}, { ws: wsId || null, ...opts }, { grnRows, rawLines });
}

async function overheadsPg(req, yearMonth) {
  const core = coreDb();
  const wsId = (await scope.reportWsAsync(req.user, req.query && req.query.workshop_id)) || (await workshops.defaultIdAsync()) || 1;
  const row = await safeGet(
    core,
    'SELECT * FROM core.workshop_monthly_overheads WHERE workshop_id = ? AND year_month = ? LIMIT 1',
    [Number(wsId), String(yearMonth).slice(0, 7)]
  );
  const elec = num(row && row.electricity_cost);
  const net = num(row && row.internet_bill);
  const tel = num(row && row.telephone_allowance);
  const trav = num(row && row.travelling_allowance);
  const other = num(row && row.other_expenses);
  const total = r2(elec + net + tel + trav + other);
  return {
    workshop_id: Number(wsId),
    year_month: String(yearMonth).slice(0, 7),
    electricity_cost: elec,
    internet_bill: net,
    telephone_allowance: tel,
    travelling_allowance: trav,
    other_expenses: other,
    notes: (row && row.notes) || '',
    rows: row ? [row] : [],
    total,
  };
}

async function saveOverheadsPg(req, body = {}) {
  const core = coreDb();
  const wsId = Number(body.workshop_id) || (await scope.reportWsAsync(req.user, body.workshop_id)) || (await workshops.defaultIdAsync()) || 1;
  const ym = String(body.year_month || new Date().toISOString().slice(0, 7)).slice(0, 7);
  const elec = num(body.electricity_cost);
  const net = num(body.internet_bill);
  const tel = num(body.telephone_allowance);
  const trav = num(body.travelling_allowance);
  const other = num(body.other_expenses);
  const notes = body.notes != null ? String(body.notes).trim() : null;
  await core.run(
    `INSERT INTO core.workshop_monthly_overheads
       (workshop_id, year_month, electricity_cost, internet_bill, telephone_allowance, travelling_allowance, other_expenses, notes, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT (workshop_id, year_month) DO UPDATE SET
       electricity_cost = EXCLUDED.electricity_cost,
       internet_bill = EXCLUDED.internet_bill,
       telephone_allowance = EXCLUDED.telephone_allowance,
       travelling_allowance = EXCLUDED.travelling_allowance,
       other_expenses = EXCLUDED.other_expenses,
       notes = EXCLUDED.notes,
       updated_by = EXCLUDED.updated_by,
       updated_at = CURRENT_TIMESTAMP`,
    [Number(wsId), ym, elec, net, tel, trav, other, notes, req.user ? req.user.id : null]
  );
  return overheadsPg({ user: req.user, query: { workshop_id: wsId } }, ym);
}

async function saveMonthlyInputsPg(req, year, month, sheet, lines = []) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const wsId = (await scope.reportWsAsync(req.user, (req.body && req.body.workshop_id) || (req.query && req.query.workshop_id))) || (await workshops.defaultIdAsync()) || 1;
  const validLines = (Array.isArray(lines) ? lines : []).filter((ln) => ln && typeof ln === 'object');
  const txt = (v) => (v == null || typeof v === 'object' ? null : String(v));
  await ws.withTransaction(async (tx) => {
    await tx.run(
      `DELETE FROM ${s}.monthly_report_inputs WHERE year = ? AND month = ? AND sheet = ? AND workshop_id = ?`,
      [year, month, sheet, Number(wsId)]
    );
    let seq = 0;
    for (const ln of validLines) {
      const lineDate = ln.line_date && /^\d{4}-\d{2}-\d{2}/.test(String(ln.line_date)) ? String(ln.line_date).slice(0, 10) : null;
      await tx.run(
        `INSERT INTO ${s}.monthly_report_inputs (year, month, sheet, workshop_id, seq, line_date, vehicle, label, project, qty, rate, amount1, amount2, amount3, note)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          year, month, sheet, Number(wsId), seq++,
          lineDate, txt(ln.vehicle), txt(ln.label), txt(ln.project), txt(ln.qty),
          ln.rate == null || ln.rate === '' ? null : num(ln.rate),
          num(ln.amount1), num(ln.amount2), num(ln.amount3), txt(ln.note),
        ]
      );
    }
  });
  return { ok: true, sheet, saved: validLines.length, workshop_id: Number(wsId) };
}

async function saveServiceOutsidePg(req, items = []) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  let saved = 0;
  const vmcRefresh = new Map();
  const markVmc = (assetId, dt) => {
    const aid = Number(assetId);
    const ym = CanonicalCostingService.extractYearMonth(dt);
    if (aid && ym && ym.valid) vmcRefresh.set(`${aid}:${ym.year}:${ym.month}`, { aid, year: ym.year, month: ym.month });
  };
  for (const it of (Array.isArray(items) ? items : [])) {
    const id = Number(it && it.id);
    if (!id) continue;
    const existing = await safeGet(
      ws,
      `SELECT id, asset_id, parts_subtotal, labour_charge, sundry_amount, external_service_charge, outside_estimate, CAST(service_date AS TEXT) AS service_date
         FROM ${s}.service_jobs WHERE id = ?`,
      [id]
    );
    if (!existing) continue;

    const sets = [];
    const params = [];
    let nextDate = existing.service_date;
    if (it.outside !== undefined) {
      const val = (it.outside == null || it.outside === '') ? null : Math.max(0, num(it.outside));
      sets.push('outside_estimate = ?');
      params.push(val);
    }
    if (it.service_date !== undefined && /^\d{4}-\d{2}-\d{2}/.test(String(it.service_date))) {
      nextDate = String(it.service_date).slice(0, 10);
      sets.push('service_date = ?');
      params.push(nextDate);
    }
    if (it.labour_charge !== undefined && it.labour_charge !== '' && it.labour_charge !== null) {
      const lab = Math.max(0, r2(num(it.labour_charge)));
      const newGrand = r2(num(existing.parts_subtotal) + lab + num(existing.sundry_amount) + num(existing.external_service_charge));
      sets.push("labour_mode = 'FIXED'", 'labour_charge = ?', 'grand_total = ?');
      params.push(lab, newGrand);
    }
    if (sets.length) {
      sets.push('updated_at = CURRENT_TIMESTAMP');
      await ws.run(`UPDATE ${s}.service_jobs SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
      markVmc(existing.asset_id, existing.service_date);
      markVmc(existing.asset_id, nextDate);
      saved++;
    }
  }
  for (const m of vmcRefresh.values()) {
    await CanonicalCostingService.recalcVehicleMonth(ws, s, m.aid, m.year, m.month).catch(() => {});
  }
  return { ok: true, saved };
}

async function copyPreviousMonthlyInputsPg(req, year, month) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const wsId = (await scope.reportWsAsync(req.user, (req.body && req.body.workshop_id) || (req.query && req.query.workshop_id))) || (await workshops.defaultIdAsync()) || 1;
  const targetOrd = year * 12 + month;
  const srcPeriod = await safeGet(
    ws,
    `SELECT year, month
       FROM ${s}.monthly_report_inputs
      WHERE workshop_id = ?
        AND sheet IN ('fuel', 'other', 'salary', 'settings')
        AND (year * 12 + month) < ?
      ORDER BY (year * 12 + month) DESC
      LIMIT 1`,
    [Number(wsId), targetOrd]
  );
  if (!srcPeriod) {
    return { ok: true, source: null, copied: 0, source_year: null, source_month: null, inputs: { fuel: [], other: [], salary: [], settings: [] }, count: 0 };
  }
  const rows = await safeAll(
    ws,
    `SELECT sheet, seq, vehicle, label, project, qty,
            rate::double precision AS rate,
            amount1::double precision AS amount1,
            amount2::double precision AS amount2,
            amount3::double precision AS amount3,
            note, CAST(line_date AS TEXT) AS line_date
       FROM ${s}.monthly_report_inputs
      WHERE year = ? AND month = ? AND workshop_id = ?
        AND sheet IN ('fuel', 'other', 'salary', 'settings')
      ORDER BY sheet, seq, id`,
    [Number(srcPeriod.year), Number(srcPeriod.month), Number(wsId)]
  );
  const grouped = { fuel: [], other: [], salary: [], settings: [] };
  for (const r of rows) {
    if (!grouped[r.sheet]) grouped[r.sheet] = [];
    grouped[r.sheet].push({ ...r, line_date: '' });
  }
  return {
    ok: true,
    source: { year: Number(srcPeriod.year), month: Number(srcPeriod.month) },
    copied: rows.length,
    source_year: Number(srcPeriod.year),
    source_month: Number(srcPeriod.month),
    inputs: grouped,
    count: rows.length,
  };
}

async function patchRepairJobPg(req, jobId, body = {}) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const jid = Number(jobId);
  const before = await safeGet(
    ws,
    `SELECT id, job_no, status, CAST(completed_at AS TEXT) AS completed_at, CAST(requested_at AS TEXT) AS requested_at,
            outside_estimate::double precision AS outside_estimate,
            flat_labour::double precision AS flat_labour,
            labour_cost::double precision AS labour_cost,
            total_cost::double precision AS total_cost
       FROM ${s}.job_cards WHERE id = ?`,
    [jid]
  );
  if (!before) return null;

  const sets = [];
  const params = [];
  let needRefresh = false;

  if (body.completed_at !== undefined) {
    const v = body.completed_at ? String(body.completed_at).slice(0, 10) : null;
    if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw Object.assign(new Error('completed_at must be YYYY-MM-DD'), { status: 400 });
    sets.push('completed_at = ?');
    params.push(v);
  }
  if (body.requested_at !== undefined) {
    const v = body.requested_at ? String(body.requested_at).slice(0, 10) : null;
    if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw Object.assign(new Error('requested_at must be YYYY-MM-DD'), { status: 400 });
    sets.push('requested_at = ?');
    params.push(v);
  }
  if (body.outside_estimate !== undefined) {
    const v = (body.outside_estimate === '' || body.outside_estimate === null) ? null : Math.max(0, r2(num(body.outside_estimate)));
    sets.push('outside_estimate = ?');
    params.push(v);
  }
  if (body.flat_labour !== undefined) {
    const v = (body.flat_labour === '' || body.flat_labour === null) ? null : Math.max(0, r2(num(body.flat_labour)));
    sets.push('flat_labour = ?');
    params.push(v);
    needRefresh = true;
  }
  if (!sets.length) throw Object.assign(new Error('No editable fields supplied'), { status: 400 });

  sets.push('updated_at = NOW()');
  await ws.run(`UPDATE ${s}.job_cards SET ${sets.join(', ')} WHERE id = ?`, [...params, jid]);
  if (needRefresh) {
    await refreshJobCardsTotalsPg(ws, [jid], s);
  }
  const after = await safeGet(
    ws,
    `SELECT id, job_no, status, CAST(completed_at AS TEXT) AS completed_at, CAST(requested_at AS TEXT) AS requested_at,
            outside_estimate::double precision AS outside_estimate,
            flat_labour::double precision AS flat_labour,
            labour_cost::double precision AS labour_cost,
            total_cost::double precision AS total_cost
       FROM ${s}.job_cards WHERE id = ?`,
    [jid]
  );
  return { ok: true, before, after };
}

async function upsertDailyOutsideVehiclePg(req, year, month, body = {}) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const wsId = (await scope.reportWsAsync(req.user, (body && body.workshop_id) || (req.query && req.query.workshop_id))) || (await workshops.defaultIdAsync()) || 1;
  const vehicle = String(body.vehicle || '').trim();
  if (!vehicle) throw Object.assign(new Error('vehicle is required'), { status: 400 });
  const amount1 = (body.outside === '' || body.outside == null) ? 0 : Math.max(0, r2(num(body.outside)));
  const lineDate = body.line_date && /^\d{4}-\d{2}-\d{2}/.test(String(body.line_date)) ? String(body.line_date).slice(0, 10) : null;
  const note = body.note != null ? String(body.note).trim() || null : null;

  const existing = await safeGet(
    ws,
    `SELECT id FROM ${s}.monthly_report_inputs
      WHERE year = ? AND month = ? AND sheet = 'daily_outside' AND workshop_id = ?
        AND LOWER(TRIM(COALESCE(vehicle, ''))) = LOWER(TRIM(?))
      LIMIT 1`,
    [year, month, Number(wsId), vehicle]
  );
  if (existing) {
    if (amount1 === 0 && !note) {
      await ws.run(`DELETE FROM ${s}.monthly_report_inputs WHERE id = ?`, [Number(existing.id)]);
    } else {
      await ws.run(
        `UPDATE ${s}.monthly_report_inputs SET amount1 = ?, line_date = COALESCE(?, line_date), note = COALESCE(?, note), updated_at = NOW() WHERE id = ?`,
        [amount1, lineDate, note, Number(existing.id)]
      );
    }
  } else if (amount1 > 0 || note) {
    const maxSeq = await safeGet(
      ws,
      `SELECT COALESCE(MAX(seq), -1)::int AS m FROM ${s}.monthly_report_inputs WHERE year = ? AND month = ? AND sheet = 'daily_outside' AND workshop_id = ?`,
      [year, month, Number(wsId)],
      { m: -1 }
    );
    await ws.run(
      `INSERT INTO ${s}.monthly_report_inputs (year, month, sheet, workshop_id, seq, line_date, vehicle, amount1, note)
       VALUES (?, ?, 'daily_outside', ?, ?, ?, ?, ?, ?)`,
      [year, month, Number(wsId), Number(maxSeq.m) + 1, lineDate, vehicle, amount1, note]
    );
  }
  return { ok: true, year, month, vehicle, outside: amount1, workshop_id: Number(wsId) };
}

async function sheetLinesPg(req, year, month, sheet) {
  const sh = String(sheet || '').toLowerCase();
  const allowed = ['service', 'battery', 'tyre', 'oils', 'general', 'mechanics'];
  if (!allowed.includes(sh)) {
    throw Object.assign(new Error('sheet must be one of ' + allowed.join(', ')), { status: 400 });
  }
  const d = await monthlyCostPg.buildMonthlyCostDataPg(req, year, month, { computeOverheadVehiclesSummaryPg });
  if (sh === 'service') {
    return {
      year: d.year,
      month: d.month,
      workshop_id: d.workshop_id,
      sheet: sh,
      adj_sheet: 'adj_service',
      rows: d.service.rows,
      manual_rows: d.inputs.adj_service || [],
      total: d.service.sums.total,
      sums: d.service.sums,
    };
  }
  if (sh === 'battery') {
    return {
      year: d.year,
      month: d.month,
      workshop_id: d.workshop_id,
      sheet: sh,
      adj_sheet: 'adj_battery',
      rows: d.battery.rows,
      manual_rows: d.inputs.adj_battery || [],
      total: d.battery.total,
    };
  }
  if (sh === 'tyre') {
    return {
      year: d.year,
      month: d.month,
      workshop_id: d.workshop_id,
      sheet: sh,
      adj_sheet: 'adj_tyre',
      rows: d.tyre.rows,
      manual_rows: d.inputs.adj_tyre || [],
      total: d.tyre.total,
    };
  }
  if (sh === 'oils') {
    return {
      year: d.year,
      month: d.month,
      workshop_id: d.workshop_id,
      sheet: sh,
      adj_sheet: 'adj_oils',
      rows: d.oils.rows,
      manual_rows: d.inputs.adj_oils || [],
      total: d.oils.total,
    };
  }
  if (sh === 'general') {
    return {
      year: d.year,
      month: d.month,
      workshop_id: d.workshop_id,
      sheet: sh,
      adj_sheet: 'adj_general',
      rows: d.general.rows,
      manual_rows: d.inputs.adj_general || [],
      total: d.general.total,
    };
  }
  return {
    year: d.year,
    month: d.month,
    workshop_id: d.workshop_id,
    sheet: 'mechanics',
    adj_sheet: 'mechanic_override',
    rows: d.salaries.mechanics,
    manual_rows: d.inputs.mechanic_override || [],
    total: d.salaries.mechanic_total,
  };
}

async function patchSheetLinePg(req, body = {}) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const sh = String(body.sheet || '').toLowerCase();
  const id = Number(body.id);

  if (sh === 'mechanics') {
    const year = Number(body.year);
    const month = Number(body.month);
    const mechanic = String(body.mechanic || '').trim();
    if (!mechanic || !(year >= 2000 && month >= 1 && month <= 12)) {
      throw Object.assign(new Error('year, month, and mechanic are required'), { status: 400 });
    }
    const wsId = (await scope.reportWsAsync(req.user, body.workshop_id || (req.query && req.query.workshop_id))) || (await workshops.defaultIdAsync()) || 1;
    const clearOverride = body.override_amount === '' || body.override_amount === null || body.override_amount === undefined;
    const overrideAmt = clearOverride ? null : Math.max(0, r2(num(body.override_amount)));
    const note = body.note != null ? String(body.note).trim() || null : null;

    const existing = await safeGet(
      ws,
      `SELECT id FROM ${s}.monthly_report_inputs
        WHERE year = ? AND month = ? AND sheet = 'mechanic_override' AND workshop_id = ?
          AND LOWER(TRIM(COALESCE(label, ''))) = LOWER(TRIM(?))
        LIMIT 1`,
      [year, month, Number(wsId), mechanic]
    );
    if (existing) {
      if (clearOverride) {
        await ws.run(`DELETE FROM ${s}.monthly_report_inputs WHERE id = ?`, [Number(existing.id)]);
      } else {
        await ws.run(
          `UPDATE ${s}.monthly_report_inputs SET amount1 = ?, note = COALESCE(?, note), updated_at = NOW() WHERE id = ?`,
          [overrideAmt, note, Number(existing.id)]
        );
      }
    } else if (!clearOverride) {
      const maxSeq = await safeGet(
        ws,
        `SELECT COALESCE(MAX(seq), -1)::int AS m FROM ${s}.monthly_report_inputs WHERE year = ? AND month = ? AND sheet = 'mechanic_override' AND workshop_id = ?`,
        [year, month, Number(wsId)],
        { m: -1 }
      );
      await ws.run(
        `INSERT INTO ${s}.monthly_report_inputs (year, month, sheet, workshop_id, seq, label, amount1, note)
         VALUES (?, ?, 'mechanic_override', ?, ?, ?, ?, ?)`,
        [year, month, Number(wsId), Number(maxSeq.m) + 1, mechanic, overrideAmt, note]
      );
    }
    return { ok: true, sheet: 'mechanics', year, month, mechanic, override_amount: overrideAmt, workshop_id: Number(wsId) };
  }

  if (!id) throw Object.assign(new Error('Valid row id is required'), { status: 400 });

  const syncVmcDates = async (assetId, dates = [], jobId = null) => {
    const jid = Number(jobId);
    if (jid > 0) {
      await CanonicalCostingService.syncJobCost(ws, s, jid).catch(() => {});
    }
    const aid = Number(assetId);
    if (!aid) return;
    const seen = new Set();
    for (const dt of dates) {
      const ym = CanonicalCostingService.extractYearMonth(dt);
      if (!ym || !ym.valid) continue;
      if (seen.has(ym.ym)) continue;
      seen.add(ym.ym);
      await CanonicalCostingService.recalcVehicleMonth(ws, s, aid, ym.year, ym.month).catch(() => {});
    }
  };

  if (sh === 'service') {
    const before = await safeGet(
      ws,
      `SELECT id, asset_id, job_card_id, CAST(service_date AS TEXT) AS service_date,
              COALESCE(parts_subtotal, 0)::double precision AS parts_subtotal,
              COALESCE(labour_charge, 0)::double precision AS labour_charge,
              COALESCE(sundry_amount, 0)::double precision AS sundry_amount,
              COALESCE(external_service_charge, 0)::double precision AS external_service_charge,
              outside_estimate::double precision AS outside_estimate,
              COALESCE(grand_total, 0)::double precision AS grand_total
         FROM ${s}.service_jobs WHERE id = ?`,
      [id]
    );
    if (!before) return null;
    const sets = [];
    const params = [];
    let nextSd = before.service_date;
    if (body.service_date !== undefined) {
      const sd = String(body.service_date || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(sd)) throw Object.assign(new Error('service_date must be YYYY-MM-DD'), { status: 400 });
      nextSd = sd;
      sets.push('service_date = ?'); params.push(sd);
    }
    if (body.labour_charge !== undefined) {
      sets.push('labour_charge = ?'); params.push(Math.max(0, r2(num(body.labour_charge))));
      sets.push("labour_mode = 'FIXED'");
    }
    if (body.sundry_amount !== undefined) {
      sets.push('sundry_amount = ?'); params.push(Math.max(0, r2(num(body.sundry_amount))));
    }
    if (body.external_service_charge !== undefined) {
      sets.push('external_service_charge = ?'); params.push(Math.max(0, r2(num(body.external_service_charge))));
    }
    if (body.outside_estimate !== undefined) {
      const v = (body.outside_estimate === '' || body.outside_estimate === null) ? null : Math.max(0, r2(num(body.outside_estimate)));
      sets.push('outside_estimate = ?'); params.push(v);
    }
    if (!sets.length) throw Object.assign(new Error('No editable fields supplied'), { status: 400 });
    sets.push('updated_at = NOW()');
    await ws.run(`UPDATE ${s}.service_jobs SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
    await ws.run(
      `UPDATE ${s}.service_jobs
          SET grand_total = COALESCE(parts_subtotal, 0) + COALESCE(labour_charge, 0) + COALESCE(sundry_amount, 0) + COALESCE(external_service_charge, 0)
        WHERE id = ?`,
      [id]
    );
    await syncVmcDates(before.asset_id, [before.service_date, nextSd], before.job_card_id);
    return { ok: true, sheet: sh, id, before };
  }

  if (sh === 'battery' || sh === 'tyre') {
    const before = await safeGet(
      ws,
      `SELECT id, asset_id, job_id, kind, CAST(issue_date AS TEXT) AS issue_date, qty::double precision AS qty, unit_price::double precision AS unit_price
         FROM ${s}.tyre_battery_issues WHERE id = ?`,
      [id]
    );
    if (!before) return null;
    const sets = [];
    const params = [];
    let nextDt = before.issue_date;
    if (body.issue_date !== undefined) {
      const d = String(body.issue_date || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw Object.assign(new Error('issue_date must be YYYY-MM-DD'), { status: 400 });
      nextDt = d;
      sets.push('issue_date = ?'); params.push(d);
    }
    if (body.qty !== undefined) {
      sets.push('qty = ?'); params.push(Math.max(0, r2(num(body.qty))));
    }
    if (body.unit_price !== undefined) {
      const v = (body.unit_price === '' || body.unit_price === null) ? null : Math.max(0, r2(num(body.unit_price)));
      sets.push('unit_price = ?'); params.push(v);
    }
    if (!sets.length) throw Object.assign(new Error('No editable fields supplied'), { status: 400 });
    await ws.run(`UPDATE ${s}.tyre_battery_issues SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
    await syncVmcDates(before.asset_id, [before.issue_date, nextDt], before.job_id);
    return { ok: true, sheet: sh, id, before };
  }

  if (sh === 'oils') {
    const before = await safeGet(
      ws,
      `SELECT id, asset_id, job_id, CAST(txn_date AS TEXT) AS txn_date, qty::double precision AS qty, unit_price::double precision AS unit_price
         FROM ${s}.stock_ledger WHERE id = ?`,
      [id]
    );
    if (!before) return null;
    const sets = [];
    const params = [];
    let nextDt = before.txn_date;
    if (body.txn_date !== undefined) {
      const d = String(body.txn_date || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw Object.assign(new Error('txn_date must be YYYY-MM-DD'), { status: 400 });
      nextDt = d;
      sets.push('txn_date = ?'); params.push(d);
    }
    if (body.qty !== undefined) {
      const mag = Math.max(0, r2(num(body.qty)));
      const signed = num(before.qty) < 0 ? -mag : mag;
      sets.push('qty = ?'); params.push(signed);
    }
    if (body.unit_price !== undefined) {
      const v = (body.unit_price === '' || body.unit_price === null) ? null : Math.max(0, r2(num(body.unit_price)));
      sets.push('unit_price = ?'); params.push(v);
    }
    if (!sets.length) throw Object.assign(new Error('No editable fields supplied'), { status: 400 });
    await ws.run(`UPDATE ${s}.stock_ledger SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
    await syncVmcDates(before.asset_id, [before.txn_date, nextDt], before.job_id);
    return { ok: true, sheet: sh, id, before };
  }

  if (sh === 'general') {
    const kind = String(body.source_kind || 'git');
    if (kind === 'issue') {
      const before = await safeGet(
        ws,
        `SELECT id, asset_id, job_id, CAST(issue_date AS TEXT) AS issue_date, qty::double precision AS qty, unit_price::double precision AS unit_price
           FROM ${s}.issues WHERE id = ?`,
        [id]
      );
      if (!before) return null;
      const newDate = body.txn_date !== undefined ? String(body.txn_date || '').slice(0, 10) : before.issue_date;
      if (body.txn_date !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(newDate)) {
        throw Object.assign(new Error('txn_date must be YYYY-MM-DD'), { status: 400 });
      }
      const newQty = body.qty !== undefined ? Math.max(0, r2(num(body.qty))) : num(before.qty);
      const newUp = body.unit_price !== undefined ? ((body.unit_price === '' || body.unit_price === null) ? null : Math.max(0, r2(num(body.unit_price)))) : before.unit_price;
      const lineTot = newUp != null ? r2(newQty * newUp) : null;
      await ws.run(
        `UPDATE ${s}.issues SET issue_date = ?, qty = ?, unit_price = ?, line_total = ? WHERE id = ?`,
        [newDate, newQty, newUp, lineTot, id]
      );
      await ws.run(
        `UPDATE ${s}.job_parts SET qty = ?, unit_price = ? WHERE source_type = 'issue' AND source_id = ?`,
        [newQty, newUp, id]
      );
      await syncVmcDates(before.asset_id, [before.issue_date, newDate], before.job_id);
      return { ok: true, sheet: sh, source_kind: 'issue', id, before };
    }
    const before = await safeGet(
      ws,
      `SELECT id, asset_id, job_id, CAST(txn_date AS TEXT) AS txn_date, qty::double precision AS qty, unit_price::double precision AS unit_price
         FROM ${s}.general_item_txns WHERE id = ?`,
      [id]
    );
    if (!before) return null;
    const sets = [];
    const params = [];
    let nextDt = before.txn_date;
    if (body.txn_date !== undefined) {
      const d = String(body.txn_date || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw Object.assign(new Error('txn_date must be YYYY-MM-DD'), { status: 400 });
      nextDt = d;
      sets.push('txn_date = ?'); params.push(d);
    }
    if (body.qty !== undefined) {
      const mag = Math.max(0, r2(num(body.qty)));
      const signed = num(before.qty) < 0 ? -mag : mag;
      sets.push('qty = ?'); params.push(signed);
    }
    if (body.unit_price !== undefined) {
      const v = (body.unit_price === '' || body.unit_price === null) ? null : Math.max(0, r2(num(body.unit_price)));
      sets.push('unit_price = ?'); params.push(v);
    }
    if (!sets.length) throw Object.assign(new Error('No editable fields supplied'), { status: 400 });
    await ws.run(`UPDATE ${s}.general_item_txns SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
    await syncVmcDates(before.asset_id, [before.txn_date, nextDt], before.job_id);
    return { ok: true, sheet: sh, source_kind: 'git', id, before };
  }

  throw Object.assign(new Error('Unsupported sheet: ' + sh), { status: 400 });
}

async function monthlyCostWorkbookPg(req, year, month) {
  return monthlyCostPg.buildMonthlyCostWorkbookPg(req, year, month, { computeOverheadVehiclesSummaryPg });
}

async function monthlyCostWorkbookSheetsPg(req, year, month) {
  const ym = `${year}-${String(month).padStart(2, '0')}`;
  const [inputsData, repairData, assetData, overheadData] = await Promise.all([
    monthlyInputsPg(req, year, month),
    repairSectionsPg(req, year, month),
    monthlyAssetsPg(req, ym),
    workshopOverheadVehiclesPg(req, year, month),
  ]);
  return [
    {
      name: `Summary ${ym}`,
      columns: [
        { header: 'Category', key: 'category', width: 28 },
        { header: 'Count', key: 'count', width: 12 },
        { header: 'Amount (Rs)', key: 'amount', width: 18 },
      ],
      rows: [
        { category: 'Closed Repair Jobs', count: inputsData.preview.repair.closed_count, amount: inputsData.preview.repair.closed_total },
        { category: 'Pending Repair Jobs', count: inputsData.preview.repair.pending_count, amount: inputsData.preview.repair.pending_total },
        { category: 'Other Labour', count: inputsData.preview.repair.other_labour_count, amount: inputsData.preview.repair.other_labour_total },
        { category: 'Spares Supply', count: inputsData.preview.repair.spares_supply_count, amount: inputsData.preview.repair.spares_supply_total },
        { category: 'Service Cost', count: inputsData.preview.service.count, amount: inputsData.preview.service.total },
        { category: 'Grand Total', count: repairData.rows.length, amount: inputsData.preview.grand_total },
      ],
    },
    {
      name: `Repair Jobs ${ym}`,
      columns: [
        { header: 'Job No', key: 'job_no', width: 18 },
        { header: 'Asset', key: 'asset_code', width: 16 },
        { header: 'Reg', key: 'registration', width: 16 },
        { header: 'Status', key: 'status', width: 14 },
        { header: 'Labour', key: 'labour_cost', width: 14 },
        { header: 'Material', key: 'material_cost', width: 14 },
        { header: 'Oil', key: 'oil_cost', width: 14 },
        { header: 'Outside Est.', key: 'outside_estimate', width: 16 },
        { header: 'Total', key: 'total_cost', width: 16 },
      ],
      rows: repairData.rows || [],
    },
    {
      name: `Vehicles ${ym}`,
      columns: [
        { header: 'Asset', key: 'code', width: 16 },
        { header: 'Registration', key: 'registration', width: 18 },
        { header: 'Labour', key: 'labour', width: 14 },
        { header: 'Parts', key: 'head_office', width: 14 },
        { header: 'Oil', key: 'oil', width: 14 },
        { header: 'Total', key: 'total', width: 16 },
      ],
      rows: assetData.assets || [],
    },
    {
      name: `Overhead Vehicles`,
      columns: [
        { header: 'Asset', key: 'code', width: 16 },
        { header: 'Registration', key: 'registration', width: 18 },
        { header: 'Mode', key: 'hire_rate_mode', width: 16 },
        { header: 'Custom Monthly Hire', key: 'custom_monthly_hire_rs', width: 20 },
      ],
      rows: overheadData.fixed_vehicles || [],
    },
  ];
}

async function dailyProgressPrintHtmlPg(req, date) {
  const rep = await dailyProgressPg(req);
  const wsRow = rep.workshop_id ? await safeGet(coreDb(), 'SELECT name FROM core.workshops WHERE id = ?', [Number(rep.workshop_id)]) : null;
  const wsName = wsRow ? wsRow.name : null;
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const m = (n) => 'Rs ' + (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const veh = (j) => [j.asset_reg, (j.asset_ec && j.asset_ec !== j.asset_reg) ? j.asset_ec : ''].filter(Boolean).join(' · ') || j.asset_code || '—';
  const SRC = { head_office: 'Head Office', local_purchase: 'Local Purchase' };
  const t = rep.totals || {};
  const jobRows = (rep.jobs || []).map((j) => `<tr>
    <td>${esc(j.job_no || '')}</td>
    <td>${esc(veh(j))}</td>
    <td>${esc((j.mechanics || []).join(', '))}</td>
    <td>${esc((j.tasks || []).map((x) => x.description || (x.is_external ? 'External repair' : '')).filter(Boolean).join('; '))}</td>
    <td class="num">${num(j.hours)}</td>
    <td class="num">${m(j.labour || 0)}</td></tr>`).join('') ||
    '<tr><td colspan="6" style="text-align:center;color:#666">No work logged this day.</td></tr>';
  return `<!doctype html><html><head><meta charset="utf-8"><title>Daily Progress ${esc(date)}</title>
<style>body{font-family:Arial,sans-serif;font-size:11.5px;margin:14px;color:#111}h1{font-size:16px;margin:0 0 4px}h3{font-size:13px;margin:12px 0 4px}table{width:100%;border-collapse:collapse;margin-bottom:10px}th,td{border:1px solid #bbb;padding:4px 6px}th{background:#f1f5f9;text-align:left}.num{text-align:right}.bar{display:flex;justify-content:space-between;align-items:center;margin-bottom:10px}@media print{.noprint{display:none}}</style>
</head><body>
<div class="bar"><div><h1>Edward &amp; Christie (Pvt) Ltd — Daily Progress Report${wsName ? ` · ${esc(wsName)}` : ''}</h1>
<div>Date: <b>${esc(date)}</b> · ${num(t.jobs)} job(s) · ${num(t.hours)} hrs · Labour ${m(t.labour)} · Material ${m(t.material)} · Oil ${m(t.oil)} · Total <b>${m(t.grand)}</b></div></div>
<button class="noprint" onclick="window.print()" style="padding:6px 12px;cursor:pointer">🖨 Print / PDF</button></div>
<h3>1 · Work done today (${(rep.jobs || []).length})</h3>
<table><thead><tr><th>Job No</th><th>Vehicle</th><th>Mechanic(s)</th><th>Work done</th><th class="num">Hours</th><th class="num">Labour</th></tr></thead><tbody>${jobRows}</tbody></table>
<h3>2 · Jobs opened today (${(rep.opened || []).length})</h3>
<table><thead><tr><th>Job No</th><th>Vehicle</th><th>Complaint / Work Requested</th><th>Status</th></tr></thead><tbody>${(rep.opened || []).map((j) => `<tr><td>${esc(j.job_no)}</td><td>${esc(veh(j))}</td><td>${esc(j.description || '')}</td><td>${esc(j.status)}</td></tr>`).join('') || '<tr><td colspan="4">None</td></tr>'}</tbody></table>
<h3>3 · Jobs closed today (${(rep.closed || []).length})</h3>
<table><thead><tr><th>Job No</th><th>Vehicle</th><th>Work done</th><th class="num">Job Total</th></tr></thead><tbody>${(rep.closed || []).map((j) => `<tr><td>${esc(j.job_no)}</td><td>${esc(veh(j))}</td><td>${esc(j.description || '')}</td><td class="num">${m(j.total_cost)}</td></tr>`).join('') || '<tr><td colspan="4">None</td></tr>'}</tbody></table>
<h3>4 · Still open jobs (${(rep.pending || []).length} of ${t.open_total || 0})</h3>
<table><thead><tr><th>Job No</th><th>Vehicle</th><th>Work to do</th><th>Status</th><th>Opened</th><th class="num">Days</th><th>Last worked</th></tr></thead><tbody>${(rep.pending || []).map((j) => `<tr><td>${esc(j.job_no)}</td><td>${esc(veh(j))}</td><td>${esc(j.description || '')}</td><td>${esc(j.status)}</td><td>${esc(j.since || '')}</td><td class="num">${j.age_days ?? ''}</td><td>${esc(j.last_work || '—')}</td></tr>`).join('') || '<tr><td colspan="7">None</td></tr>'}</tbody></table>
<h3>5 · Items requested today (${(rep.requested || []).length})</h3>
<table><thead><tr><th>MRN No</th><th>Vehicle</th><th>Item</th><th>Category</th><th class="num">Qty</th><th>Source</th></tr></thead><tbody>${(rep.requested || []).map((r) => `<tr><td>${esc(r.mrn_no || '')}</td><td>${esc(r.asset_code || '')}</td><td>${esc(r.description || '')}</td><td>${esc(r.category || '')}</td><td class="num">${num(r.qty)}</td><td>${esc(SRC[r.source] || r.source || '—')}</td></tr>`).join('') || '<tr><td colspan="6">None</td></tr>'}</tbody></table>
<h3>6 · Items received today (${(rep.received || []).length})</h3>
<table><thead><tr><th>MRN No</th><th>Vehicle</th><th>Item</th><th class="num">Qty</th><th>Supplier</th><th>Source</th><th class="num">Value</th></tr></thead><tbody>${(rep.received || []).map((g) => `<tr><td>${esc(g.mrn_no || '')}</td><td>${esc(g.asset_code || '')}</td><td>${esc(g.description || '')}</td><td class="num">${num(g.qty)}</td><td>${esc(g.supplier || '')}</td><td>${esc(SRC[g.source] || g.source || '—')}</td><td class="num">${g.unit_price == null ? 'awaiting price' : m(num(g.qty) * num(g.unit_price))}</td></tr>`).join('') || '<tr><td colspan="7">None</td></tr>'}</tbody></table>
</body></html>`;
}

async function monthlyRepairDetailHtmlPg(req, year, month) {
  return monthlyCostPg.buildMonthlyRepairDetailHtmlPg(req, year, month, { computeOverheadVehiclesSummaryPg });
}

async function upsertFixedOverheadVehicle(req, body = {}) {
  const core = coreDb();
  const wsId = Number(body.workshop_id) || (await workshops.defaultIdAsync()) || 1;
  const assetId = Number(body.asset_id);
  const mode = String(body.hire_rate_mode || 'DRY').toUpperCase();
  const customHire = body.custom_monthly_hire_rs === '' || body.custom_monthly_hire_rs == null ? null : num(body.custom_monthly_hire_rs);
  const r = await core.run(
    `INSERT INTO core.workshop_fixed_vehicles (workshop_id, asset_id, hire_rate_mode, custom_monthly_hire_rs, active, effective_from, effective_to, notes, updated_at)
     VALUES (?, ?, ?, ?, TRUE, ?, ?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT (workshop_id, asset_id) DO UPDATE SET
       hire_rate_mode = EXCLUDED.hire_rate_mode, custom_monthly_hire_rs = EXCLUDED.custom_monthly_hire_rs,
       active = TRUE, effective_from = EXCLUDED.effective_from, effective_to = EXCLUDED.effective_to,
       notes = EXCLUDED.notes, updated_at = CURRENT_TIMESTAMP`,
    [wsId, assetId, mode, customHire, body.effective_from || null, body.effective_to || null, body.notes || null],
    { returning: 'id' }
  );
  return { ok: true, id: Number(r.lastInsertRowid) };
}

async function updateFixedOverheadVehicle(id, body = {}) {
  const core = coreDb();
  await core.run(
    `UPDATE core.workshop_fixed_vehicles
        SET hire_rate_mode = COALESCE(?, hire_rate_mode), custom_monthly_hire_rs = ?, active = COALESCE(?, active), notes = COALESCE(?, notes), updated_at = CURRENT_TIMESTAMP
      WHERE id = ?`,
    [body.hire_rate_mode || null, body.custom_monthly_hire_rs != null ? num(body.custom_monthly_hire_rs) : null, body.active != null ? Boolean(body.active) : null, body.notes || null, Number(id)]
  );
  return { ok: true };
}

async function deleteFixedOverheadVehicle(id) {
  await coreDb().run('DELETE FROM core.workshop_fixed_vehicles WHERE id = ?', [Number(id)]);
  return { ok: true };
}

async function createTempStay(req, body = {}) {
  const core = coreDb();
  const wsId = Number(body.workshop_id) || (await workshops.defaultIdAsync()) || 1;
  const rawRanges = Array.isArray(body.ranges) && body.ranges.length
    ? body.ranges
    : [{ date_from: body.date_from || body.start_date, date_to: body.date_to || body.end_date || body.date_from || body.start_date }];
  const ranges = rawRanges.map((rg) => ({
    date_from: String((rg && rg.date_from) || '').slice(0, 10),
    date_to: String((rg && (rg.date_to || rg.date_from)) || '').slice(0, 10),
  }));
  for (const rg of ranges) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(rg.date_from) || !/^\d{4}-\d{2}-\d{2}$/.test(rg.date_to)) {
      const e = new Error('Each date_from and date_to must be YYYY-MM-DD');
      e.status = 400;
      throw e;
    }
    if (rg.date_to < rg.date_from) {
      const e = new Error(`date_to (${rg.date_to}) must be on or after date_from (${rg.date_from})`);
      e.status = 400;
      throw e;
    }
  }
  const ids = [];
  for (let i = 0; i < ranges.length; i++) {
    const rg = ranges[i];
    const mf = (i === 0 && body.manual_fuel_rs != null && body.manual_fuel_rs !== '') ? num(body.manual_fuel_rs) : null;
    const mh = (i === 0 && body.manual_hire_rs != null && body.manual_hire_rs !== '') ? num(body.manual_hire_rs) : null;
    const res = await core.run(
      `INSERT INTO core.workshop_temp_vehicle_stays (workshop_id, asset_id, date_from, date_to, hire_rate_mode, manual_fuel_rs, manual_hire_rs, remarks, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [wsId, Number(body.asset_id), rg.date_from, rg.date_to, body.hire_rate_mode || 'DAILY_DRY', mf, mh, body.remarks || null, req.user ? req.user.id : null],
      { returning: 'id' }
    );
    ids.push(Number(res.lastInsertRowid));
  }
  return { ok: true, id: ids[0], ids, saved: ids.length };
}

async function updateTempStay(id, body = {}) {
  await coreDb().run(
    `UPDATE core.workshop_temp_vehicle_stays
        SET date_from = COALESCE(?, date_from), date_to = COALESCE(?, date_to), hire_rate_mode = COALESCE(?, hire_rate_mode),
            manual_fuel_rs = ?, manual_hire_rs = ?, remarks = COALESCE(?, remarks), updated_at = CURRENT_TIMESTAMP
      WHERE id = ?`,
    [body.date_from || null, body.date_to || null, body.hire_rate_mode || null, body.manual_fuel_rs != null ? num(body.manual_fuel_rs) : null, body.manual_hire_rs != null ? num(body.manual_hire_rs) : null, body.remarks || null, Number(id)]
  );
  return { ok: true };
}

async function deleteTempStay(id) {
  await coreDb().run('DELETE FROM core.workshop_temp_vehicle_stays WHERE id = ?', [Number(id)]);
  return { ok: true };
}

async function jobCostsheetPg(req, jobId) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const jid = Number(jobId);
  const job = await safeGet(ws, `
    SELECT j.*, a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec, p.name AS project_name
      FROM ${s}.job_cards j
      LEFT JOIN core.assets a ON a.id = j.asset_id
      LEFT JOIN core.projects p ON p.id = j.project_id
     WHERE j.id = ?
  `, [jid]);
  if (!job) return null;
  const [labour, parts, issues, dailyWork, oilLines, generalLines] = await Promise.all([
    safeAll(ws, `SELECT id, CAST(work_date AS TEXT) AS work_date, mechanic, COALESCE(hours, 0)::double precision AS hours, COALESCE(rate, 0)::double precision AS rate, COALESCE(amount, 0)::double precision AS amount FROM ${s}.job_labour WHERE job_id = ? ORDER BY work_date, id`, [jid]),
    safeAll(ws, `SELECT * FROM ${s}.job_parts WHERE job_id = ? ORDER BY id`, [jid]),
    safeAll(ws, `SELECT * FROM ${s}.issues WHERE job_id = ? AND COALESCE(voided, FALSE) = FALSE ORDER BY id`, [jid]),
    safeAll(ws, `SELECT id, CAST(work_date AS TEXT) AS work_date, mechanic, description, COALESCE(hours, 0)::double precision AS hours, COALESCE(is_external, FALSE) AS is_external, COALESCE(external_value, 0)::double precision AS external_value FROM ${s}.job_daily_work WHERE job_id = ? ORDER BY work_date, id`, [jid]),
    safeAll(ws, `SELECT sl.*, pr.name AS product_name, pr.unit FROM ${s}.stock_ledger sl JOIN core.products pr ON pr.id = sl.product_id WHERE sl.job_id = ? AND sl.kind = 'issue' AND COALESCE(sl.voided, FALSE) = FALSE ORDER BY sl.id`, [jid]),
    safeAll(ws, `SELECT g.*, si.name AS item_name FROM ${s}.general_item_txns g JOIN ${s}.store_items si ON si.id = g.store_item_id WHERE g.job_id = ? AND g.txn_type = 'issue' ORDER BY g.id`, [jid]),
  ]);
  const externalLines = dailyWork
    .filter((w) => Boolean(w.is_external))
    .map((w) => ({ work_date: w.work_date, description: w.description || '', value: r2(w.external_value) }));
  const labourCost = r2(job.labour_cost);
  const materialCost = r2(job.material_cost);
  const oilCost = r2(job.oil_cost);
  const generalCost = r2(job.general_cost);
  const externalCost = r2(job.external_cost);
  const otherCost = r2(job.other_cost);
  const totalCost = r2(job.total_cost);
  return {
    job,
    asset_code: job.asset_code || null,
    labour_lines: labour,
    part_lines: parts,
    oil_lines: oilLines,
    general_lines: generalLines,
    external_lines: externalLines,
    labour,
    issues,
    daily_work: dailyWork,
    totals: {
      labour_cost: labourCost,
      material_cost: materialCost,
      oil_cost: oilCost,
      general_cost: generalCost,
      external_cost: externalCost,
      other_cost: otherCost,
      total_cost: totalCost,
      labour: labourCost,
      material: materialCost,
      oil: oilCost,
      general: generalCost,
      external: externalCost,
      total: totalCost,
    },
  };
}

async function ongoingJobsPg(req) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const wsId = await scope.reportWsAsync(req.user, req.query && req.query.workshop_id);
  const wsFilter = wsId ? ' AND j.workshop_id = ?' : '';
  const wsParams = wsId ? [Number(wsId)] : [];
  const rows = await safeAll(ws, `
    SELECT j.id, j.job_no, j.type, j.status,
           LEFT(CAST(j.requested_at AS TEXT), 10) AS requested_at,
           GREATEST(0, (CURRENT_DATE - CAST(j.requested_at AS DATE)))::int AS age_days,
           (SELECT MAX(CAST(w.work_date AS TEXT)) FROM ${s}.job_daily_work w WHERE w.job_id = j.id) AS last_work,
           j.description, j.labour_cost, j.material_cost, j.oil_cost, j.general_cost, j.external_cost, j.total_cost,
           a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec, p.name AS project_name
      FROM ${s}.job_cards j
      LEFT JOIN core.assets a ON a.id = j.asset_id
      LEFT JOIN core.projects p ON p.id = j.project_id
     WHERE LOWER(COALESCE(j.status, '')) NOT IN ('completed', 'closed', 'rejected', 'cancelled')${wsFilter}
     ORDER BY j.requested_at ASC NULLS LAST, j.id DESC
     LIMIT 500
  `, wsParams);
  return { rows, count: rows.length };
}

async function jobsSummaryPg(req) {
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const wsId = await scope.reportWsAsync(req.user, req.query && req.query.workshop_id);
  const from = /^\d{4}-\d{2}-\d{2}$/.test(String((req.query && req.query.from) || '')) ? String(req.query.from) : null;
  const conds = [];
  const params = [];
  if (wsId) { conds.push('j.workshop_id = ?'); params.push(Number(wsId)); }
  if (from) {
    conds.push(`(LEFT(CAST(j.requested_at AS TEXT), 10) >= ? OR EXISTS (SELECT 1 FROM ${s}.job_daily_work w WHERE w.job_id = j.id AND CAST(w.work_date AS TEXT) >= ?))`);
    params.push(from, from);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const rows = await safeAll(ws, `
    SELECT j.id, j.job_no, j.type, j.status, j.description,
           LEFT(CAST(j.requested_at AS TEXT), 10) AS requested_at,
           (SELECT MAX(CAST(w.work_date AS TEXT)) FROM ${s}.job_daily_work w WHERE w.job_id = j.id) AS last_work,
           j.labour_cost, j.material_cost, j.total_cost,
           a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec, p.name AS project_name
      FROM ${s}.job_cards j
      LEFT JOIN core.assets a ON a.id = j.asset_id
      LEFT JOIN core.projects p ON p.id = j.project_id
      ${where}
     ORDER BY j.id DESC
     LIMIT 300
  `, params);
  return { rows, count: rows.length, from };
}

async function overheadPreviewCostPg(req) {
  const ws = await workshopDb(req.user);
  const assetId = Number((req.query && req.query.asset_id) || 0);
  const month = String((req.query && req.query.month) || new Date().toISOString().slice(0, 7)).slice(0, 7);
  if (!assetId) return { asset_id: null, month, fuel_rs: 0, hire_rs: 0, total_rs: 0 };
  const fuel = await safeGet(ws, `
    SELECT COALESCE(SUM(total_cost_cents), 0) AS cents
      FROM core.fuel_issues
     WHERE asset_id = ? AND COALESCE(is_voided, FALSE) = FALSE AND LEFT(CAST(issue_date AS TEXT), 7) = ?
  `, [assetId, month], { cents: 0 });
  const fuelRs = r2(num(fuel.cents) / 100);
  return { asset_id: assetId, month, fuel_rs: fuelRs, hire_rs: 0, total_rs: fuelRs };
}

async function teardownPeriodsPg(req) {
  const ws = await workshopDb(req.user);
  const core = coreDb();
  const s = ws.schema;
  const [periodRows, projectRows, sectionRows] = await Promise.all([
    safeAll(ws, `
      SELECT DISTINCT ym AS period FROM (
        SELECT LEFT(CAST(requested_at AS TEXT), 7) AS ym FROM ${s}.job_cards WHERE requested_at IS NOT NULL
        UNION
        SELECT LEFT(CAST(service_date AS TEXT), 7) AS ym FROM ${s}.service_jobs WHERE service_date IS NOT NULL
        UNION
        SELECT LEFT(CAST(issue_date AS TEXT), 7) AS ym FROM core.fuel_issues WHERE issue_date IS NOT NULL
        UNION
        SELECT period_key AS ym FROM core.fleet_bills WHERE period_key IS NOT NULL
      ) t
       WHERE ym ~ '^[0-9]{4}-[0-9]{2}$' AND ym >= '2020-01' AND ym <= '2035-12'
       ORDER BY period DESC
       LIMIT 72
    `),
    safeAll(core, `
      SELECT p.id, p.code, p.name, p.active,
             (SELECT COUNT(*)::int FROM core.assets a WHERE a.current_project_id = p.id) AS current_vehicle_count
        FROM core.projects p
       WHERE COALESCE(p.active, TRUE) = TRUE
       ORDER BY p.name
    `),
    safeAll(core, `
      SELECT fs.*,
             (SELECT COUNT(*)::int FROM core.assets a WHERE a.section_id = fs.id) AS vehicle_count
        FROM core.fleet_sections fs
       ORDER BY fs.sort_order ASC, fs.name ASC
    `),
  ]);
  const months = periodRows.map((r) => r.period).filter((p) => /^\d{4}-\d{2}$/.test(String(p || '')));
  const years = [...new Set(months.map((m) => Number(m.slice(0, 4))))].sort((a, b) => b - a);
  const latest_month = months[0] || new Date().toISOString().slice(0, 7);
  const latest_year = years[0] || Number(latest_month.slice(0, 4));
  return {
    months,
    years,
    periods: months,
    latest: latest_month,
    latest_month,
    latest_year,
    projects: projectRows.map((p) => ({ ...p, id: num(p.id), current_vehicle_count: num(p.current_vehicle_count) })),
    sections: sectionRows.map((sec) => ({ ...sec, id: num(sec.id), vehicle_count: num(sec.vehicle_count) })),
    fleet_roles: ['HIRING_FLEET', 'SUPPORT_NON_HIRING', 'SITE_TRANSFER'],
    default_thresholds: { working_fuel_litres: 50, working_fuel_slips: 3 },
    date_anomalies: [],
    date_anomalies_count: 0,
  };
}

async function teardownSectionsPg() {
  const rows = await safeAll(coreDb(), `
    SELECT fs.*,
           (SELECT COUNT(*)::int FROM core.assets a WHERE a.section_id = fs.id) AS vehicle_count
      FROM core.fleet_sections fs
     ORDER BY fs.sort_order ASC, fs.name ASC
  `);
  return { sections: rows.map((r) => ({ ...r, id: num(r.id), vehicle_count: num(r.vehicle_count) })) };
}

async function teardownSummaryPg(req) {
  return require('./fleetCostCorePostgres').buildCostTeardownSummaryPg(req);
}

async function teardownSectionsSummaryPg(req) {
  const data = await require('./fleetCostCorePostgres').buildCostTeardownSummaryPg(req);
  const includeVehicles = req.query && (req.query.include_vehicles === '1' || req.query.include_vehicles === 'true');
  return {
    period: data.period,
    site_context: data.site_context,
    options: data.options,
    totals: data.totals,
    financial_split: data.financial_split,
    unallocated: data.unallocated,
    comparison: data.comparison,
    monthly_series: data.monthly_series,
    yearly_series: data.yearly_series,
    sections: data.sections,
    vehicles: includeVehicles ? data.vehicles : undefined,
    counts: data.counts,
    diagnostics: data.diagnostics,
  };
}

async function teardownSitesSummaryPg(req) {
  const fakeReq = { ...req, query: { ...(req.query || {}), group_by: 'project' } };
  const data = await require('./fleetCostCorePostgres').buildCostTeardownSummaryPg(fakeReq);
  const includeVehicles = req.query && (req.query.include_vehicles === '1' || req.query.include_vehicles === 'true');
  return {
    period: data.period,
    site_context: data.site_context,
    options: data.options,
    totals: data.totals,
    financial_split: data.financial_split,
    unallocated: data.unallocated,
    comparison: data.comparison,
    monthly_series: data.monthly_series,
    yearly_series: data.yearly_series,
    sites: data.sites,
    sections: data.sites,
    vehicles: includeVehicles ? data.vehicles : undefined,
    counts: data.counts,
    diagnostics: data.diagnostics,
  };
}

async function teardownVehiclePg(req, assetId) {
  return require('./fleetCostCorePostgres').buildCostTeardownVehiclePg(req, assetId);
}

async function teardownFinalReportPg(req) {
  return require('./fleetCostCorePostgres').buildCostTeardownFinalReportPg(req);
}

async function teardownFinalHtmlPg(req) {
  const fcc = require('./fleetCostCorePostgres');
  const rep = await fcc.buildCostTeardownFinalReportPg(req);
  return { rep, html: fcc.renderTeardownFinalHtmlPg(rep) };
}

async function teardownFinalXlsxSheetsPg(req) {
  const fcc = require('./fleetCostCorePostgres');
  const rep = await fcc.buildCostTeardownFinalReportPg(req);
  return { rep, sheets: fcc.buildTeardownXlsxSheetsPg(rep) };
}

async function yearEndCostDataPg(req, year) {
  const ye = require('./yearEndReportPostgres');
  return ye.buildYearEndCostDataPg(req, year, { computeOverheadVehiclesSummaryPg });
}

async function yearEndCostWorkbookPg(req, year) {
  const data = await yearEndCostDataPg(req, year);
  const { buildYearEndWorkbook } = require('../../lib/year_end_report_export');
  const wb = await buildYearEndWorkbook(data);
  return { wb, data };
}

async function yearEndCostPrintHtmlPg(req, year) {
  const data = await yearEndCostDataPg(req, year);
  const { buildYearEndPrintHtml } = require('../../lib/year_end_report_export');
  return { html: buildYearEndPrintHtml(data), data };
}

async function workshopBudgetPlanPg(req, baseYear, targetYear) {
  const wb = require('./workshopBudgetPostgres');
  return wb.buildWorkshopBudgetPlanPg(req, baseYear, targetYear, { computeOverheadVehiclesSummaryPg });
}

async function saveWorkshopBudgetPlanPg(req, body) {
  const wb = require('./workshopBudgetPostgres');
  return wb.saveWorkshopBudgetPlanPg(req, body, { computeOverheadVehiclesSummaryPg });
}

async function workshopBudgetWorkbookPg(req, baseYear, targetYear) {
  const plan = await workshopBudgetPlanPg(req, baseYear, targetYear);
  const { buildWorkshopBudgetWorkbook } = require('../../lib/workshop_budget_export');
  const wb = await buildWorkshopBudgetWorkbook(plan);
  return { wb, plan };
}

async function workshopBudgetPrintHtmlPg(req, baseYear, targetYear) {
  const plan = await workshopBudgetPlanPg(req, baseYear, targetYear);
  const { buildWorkshopBudgetPrintHtml } = require('../../lib/workshop_budget_export');
  return { html: buildWorkshopBudgetPrintHtml(plan), plan };
}

async function fleetVehiclesAnnualPg(req, year, options = {}) {
  const va = require('./vehicleAnnualReportPostgres');
  return va.buildFleetVehiclesAnnualPg(req, year, options);
}

async function fleetVehiclesAnnualWorkbookPg(req, year, options = {}) {
  const fleet = await fleetVehiclesAnnualPg(req, year, options);
  const { buildFleetVehiclesAnnualWorkbook } = require('../../lib/vehicle_annual_report_export');
  const wb = await buildFleetVehiclesAnnualWorkbook(fleet);
  return { wb, fleet };
}

async function singleVehicleAnnualPg(req, assetId, year, options = {}) {
  const va = require('./vehicleAnnualReportPostgres');
  return va.buildSingleVehicleAnnualPg(req, assetId, year, options);
}

async function singleVehicleAnnualWorkbookPg(req, assetId, year, options = {}) {
  const dossier = await singleVehicleAnnualPg(req, assetId, year, options);
  const { buildSingleVehicleAnnualWorkbook } = require('../../lib/vehicle_annual_report_export');
  const wb = await buildSingleVehicleAnnualWorkbook(dossier);
  return { wb, dossier };
}

async function singleVehicleAnnualPrintHtmlPg(req, assetId, year, options = {}) {
  const dossier = await singleVehicleAnnualPg(req, assetId, year, options);
  const { buildSingleVehicleAnnualPrintHtml } = require('../../lib/vehicle_annual_report_export');
  return { html: buildSingleVehicleAnnualPrintHtml(dossier), dossier };
}

module.exports = {
  yearEndCostDataPg,
  yearEndCostWorkbookPg,
  yearEndCostPrintHtmlPg,
  workshopBudgetPlanPg,
  saveWorkshopBudgetPlanPg,
  workshopBudgetWorkbookPg,
  workshopBudgetPrintHtmlPg,
  fleetVehiclesAnnualPg,
  fleetVehiclesAnnualWorkbookPg,
  singleVehicleAnnualPg,
  singleVehicleAnnualWorkbookPg,
  singleVehicleAnnualPrintHtmlPg,
  monthlyRollupPg,
  monthlyAssetsPg,
  monthlyAssetDetailPg,
  pendingApprovalsPg,
  variancePg,
  dailyProgressPg,
  vehicleCostCompletePg,
  stockValuationPg,
  mrnAnalysisPg,
  issuesByVehiclePg,
  workshopsComparedPg,
  monthlyInputsPg,
  repairSectionsPg,
  syncRepairLabourPg,
  workshopOverheadVehiclesPg,
  jobReportPg,
  teardownAssetPg,
  dailyReportPg,
  saveDailySnapshotPg,
  upsertJobSummaryNotesPg,
  upsertPendingPartNotesPg,
  upsertPendingPriceNotesPg,
  dailyHistoryPg,
  requestDelaysPg,
  overheadsPg,
  saveOverheadsPg,
  saveMonthlyInputsPg,
  saveServiceOutsidePg,
  copyPreviousMonthlyInputsPg,
  patchRepairJobPg,
  upsertDailyOutsideVehiclePg,
  sheetLinesPg,
  patchSheetLinePg,
  monthlyCostWorkbookPg,
  monthlyCostWorkbookSheetsPg,
  dailyProgressPrintHtmlPg,
  monthlyRepairDetailHtmlPg,
  upsertFixedOverheadVehicle,
  updateFixedOverheadVehicle,
  deleteFixedOverheadVehicle,
  createTempStay,
  updateTempStay,
  deleteTempStay,
  jobCostsheetPg,
  ongoingJobsPg,
  jobsSummaryPg,
  overheadPreviewCostPg,
  teardownPeriodsPg,
  teardownSectionsPg,
  teardownSummaryPg,
  teardownSectionsSummaryPg,
  teardownSitesSummaryPg,
  teardownVehiclePg,
  teardownFinalReportPg,
  teardownFinalHtmlPg,
  teardownFinalXlsxSheetsPg,
};
