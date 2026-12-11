'use strict';

const { coreDb, workshopDb, runtimeDb } = require('../db/runtime');
const { readAll, readOne } = require('../db/repos/assetsRepo');
const { reaches } = require('./permissions');
const { hasCap } = require('./auth');

async function postgresFuelAccess(db, user) {
  const project = user?.project_id ?? null;
  const tank = user?.bulk_tank_id;
  const strict = user?.roles?.some((role) => ['pump_operator', 'fuel_requester'].includes(role))
    || ['SITE_OPERATOR', 'WORKSHOP_FUEL'].includes(user?.fuel_role);
  if (user?.roles?.includes('admin') || (!strict && (hasCap(user, 'fuel.all_sites') || (project == null && !tank)))) return null;
  const table = db.table('fuel_tanks');
  const assigned = tank ? await readOne(db, `SELECT project_id FROM ${table} WHERE id = ? AND active = TRUE`, [tank]) : null;
  const projectId = project ?? assigned?.project_id ?? null;
  const tanks = tank ? [String(tank)] : projectId == null ? [] :
    (await readAll(db, `SELECT id FROM ${table} WHERE project_id = ? AND active = TRUE`, [projectId])).map((row) => String(row.id));
  return (row) => {
    const issueTank = row.source_tank_id || row.bulk_tank_id;
    const issueProject = row.target_project_id || row.project_id || row.source_project_id;
    if (tanks.length && issueTank) return tanks.includes(String(issueTank));
    if (projectId == null) return false;
    return issueProject == null ? !tanks.length : Number(issueProject) === projectId;
  };
}

async function hydraulicInvoices(id, pg) {
  if (!pg) return require('../hydraulic/assetBridge').getInternalCostsForAsset(id).invoices;
  const db = runtimeDb().withSchema('hydraulic');
  return readAll(db, `SELECT i."InvoiceID", i."InvoiceNo", SUBSTR(i."InvoiceDate", 1, 10) AS "InvoiceDate",
      i."W1CostBasisAmount", i."W1CostStatus", i."W1JobCardID", i."GrandTotal",
      ROUND(COALESCE((SELECT SUM(COALESCE(ii."UnitCostAtBilling", 0) * COALESCE(ii."Qty", 0))
        FROM ${db.table('InvoiceItems')} ii WHERE ii."InvoiceID" = i."InvoiceID"), 0), 2) AS "OurCostTotal"
    FROM ${db.table('Invoices')} i JOIN ${db.table('Machines')} m ON m."MachineID" = i."MachineID"
    WHERE m."W1AssetID" = ? AND COALESCE(i."IsInternal", 0) = 1 AND UPPER(i."Status") = 'FINALIZED'
    ORDER BY i."InvoiceDate" DESC, i."InvoiceID" DESC`, [id]);
}

async function assetTimeline(id, user) {
  const db = await workshopDb(user);
  const core = coreDb();
  const pg = db.client === 'postgres';
  const table = db.table;
  const all = (sql, ...params) => readAll(db, sql, params);
  const notVoided = (name) => pg ? `NOT COALESCE(${name}, FALSE)` : `COALESCE(${name}, 0) = 0`;
  const storeFilter = (column) => require('../db/repos/batteriesRepo').storeFilter(user, column);
  const entries = [];
  const totals = { job: 0, issue: 0, oil: 0, fuel: 0, hydraulic: 0 };
  function add(kind, row, description, cost = null, count = true) {
    entries.push({ kind, id: row.id, ref: row.ref, date: row.date, description, cost, battery_id: row.battery_id });
    if (cost != null && count) totals[kind] += cost;
  }
  if (reaches(user, 'jobs')) {
    const scope = await require('./asset_places').scopeFor(user, core);
    for (const r of await all(`SELECT id, job_no AS ref, requested_at AS date, description, status, workshop_id, total_cost
      FROM ${table('job_cards')} WHERE asset_id = ?`, id)) {
      if (scope.mayReadJob(r.workshop_id)) add('job', r, r.description || r.status, r.total_cost);
    }
  }
  if (reaches(user, 'stores')) {
    const storeId = !user.isAllSitesMode && user.activeStoreId;
    for (const r of await all(`SELECT id, issue_date AS date, description, qty, unit_price, job_id FROM ${table('issues')}
      WHERE asset_id = ? ${storeId ? 'AND physical_store_id = ?' : ''}`, id, ...(storeId ? [storeId] : []))) {
      add('issue', { ...r, ref: `Issue #${r.id}` }, `${r.description} × ${r.qty}`, r.unit_price == null ? null : r.qty * r.unit_price, !r.job_id);
    }
  }
  if (reaches(user, 'oil')) {
    const store = await storeFilter('sl.store_id');
    for (const r of await all(`SELECT sl.id, sl.txn_date AS date, sl.kind AS ref, sl.qty, sl.unit_price, sl.job_id, p.name, p.unit
      FROM ${table('stock_ledger')} sl JOIN ${core.table('products')} p ON p.id = sl.product_id
      WHERE sl.asset_id = ? AND ${notVoided('sl.voided')} ${store.sql ? `AND ${store.sql}` : ''}`, id, ...store.params)) {
      add('oil', r, `${r.name} · ${Math.abs(r.qty)} ${r.unit}`, r.ref === 'issue' && r.unit_price != null ? Math.abs(r.qty) * r.unit_price : null, !r.job_id);
    }
  }
  if (reaches(user, 'batteries')) {
    const store = await storeFilter('b.store_id');
    for (const r of await all(`SELECT e.id, e.battery_id, e.event_date AS date, e.event_type, e.reason, e.mtn_ref, b.serial_no AS ref
      FROM ${table('battery_events')} e JOIN ${table('batteries')} b ON b.id = e.battery_id
      WHERE (e.from_asset_id = ? OR e.to_asset_id = ?) ${store.sql ? `AND ${store.sql}` : ''}`, id, id, ...store.params)) {
      add('battery', r, [r.event_type, r.reason, r.mtn_ref].filter(Boolean).join(' · '));
    }
  }
  if (reaches(user, 'fuel') && hasCap(user, 'fuel.view', 'fuel.console.view', 'fuel.issue')) {
    const fuelScope = pg ? null : require('./fuel/scope');
    const canReadIssue = pg ? await postgresFuelAccess(db, user) : null;
    for (const r of await all(`SELECT * FROM ${table('fuel_issues')} WHERE asset_id = ? AND ${notVoided('is_voided')} AND ${notVoided('voided')}`, id)) {
      if (canReadIssue && !canReadIssue(r)) continue;
      if (fuelScope) try { fuelScope.assertIssueInScope(user, r); } catch (error) { if (error.status === 403) continue; throw error; }
      const cents = r.total_cost_cents ?? r.cost_cents;
      add('fuel', { id: r.id, ref: r.issue_no, date: r.issue_date },
        `${r.litres} L ${r.fuel_type || r.fuel_kind}${r.meter_reading == null ? '' : ` · ${r.meter_reading} ${r.meter_type}`}`,
        cents == null ? r.total_price ?? null : cents / 100);
    }
    if (!canReadIssue && !fuelScope?.getFuelScope(user).scoped) for (const r of await all(`SELECT id, reading_date AS date, meter_reading, meter_type
      FROM ${table('fuel_meter_readings')} WHERE asset_id = ? AND COALESCE(source, '') <> 'FUEL_ISSUE'`, id)) {
      add('meter', { ...r, ref: 'Meter reading' }, `${r.meter_reading} ${r.meter_type}`);
    }
  }
  if (require('../config').hydraulicEnabled && hasCap(user, 'hydraulic.invoice.read', 'hydraulic.view')) {
    for (const r of await hydraulicInvoices(id, pg)) {
      const cost = r.W1CostBasisAmount ?? (r.W1CostStatus === 'INCLUDE_OUR_COST' ? r.OurCostTotal || r.GrandTotal : r.GrandTotal);
      add('hydraulic', { id: r.InvoiceID, ref: r.InvoiceNo, date: r.InvoiceDate }, 'Hydraulic hose repair', cost,
        !r.W1JobCardID && ['INCLUDE_OUR_COST', 'INCLUDE_BILLED'].includes(r.W1CostStatus));
    }
  }
  entries.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  return { entries, totals: { ...totals, total: Object.values(totals).reduce((sum, cost) => sum + cost, 0) } };
}

module.exports = assetTimeline;
