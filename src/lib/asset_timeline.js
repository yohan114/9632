'use strict';

const { all } = require('../db');
const { reaches } = require('./permissions');
const { hasCap } = require('./auth');
const scope = require('./scope');
const fuelScope = require('./fuel/scope');

function assetTimeline(id, user) {
  const entries = [];
  const totals = { job: 0, issue: 0, oil: 0, fuel: 0, hydraulic: 0 };
  function add(kind, row, description, cost = null, count = true) {
    entries.push({ kind, id: row.id, ref: row.ref, date: row.date, description, cost, battery_id: row.battery_id });
    if (cost != null && count) totals[kind] += cost;
  }
  if (reaches(user, 'jobs')) {
    for (const r of all('SELECT id, job_no AS ref, requested_at AS date, description, status, workshop_id, total_cost FROM job_cards WHERE asset_id = ?', id)) {
      if (scope.mayReach(user, r.workshop_id) || scope.mayRead(user, r.workshop_id, 'job')) add('job', r, r.description || r.status, r.total_cost);
    }
  }
  if (reaches(user, 'stores')) {
    const storeId = !user.isAllSitesMode && user.activeStoreId;
    for (const r of all(`SELECT id, issue_date AS date, description, qty, unit_price, job_id FROM issues
      WHERE asset_id = ? ${storeId ? 'AND physical_store_id = ?' : ''}`, id, ...(storeId ? [storeId] : []))) {
      add('issue', { ...r, ref: `Issue #${r.id}` }, `${r.description} × ${r.qty}`, r.unit_price == null ? null : r.qty * r.unit_price, !r.job_id);
    }
  }
  if (reaches(user, 'oil')) {
    const store = scope.storeFilter(user, 'sl.store_id');
    for (const r of all(`SELECT sl.id, sl.txn_date AS date, sl.kind AS ref, sl.qty, sl.unit_price, sl.job_id, p.name, p.unit
      FROM stock_ledger sl JOIN products p ON p.id = sl.product_id
      WHERE sl.asset_id = ? AND COALESCE(sl.voided, 0) = 0 ${store.sql ? `AND ${store.sql}` : ''}`, id, ...store.params)) {
      add('oil', r, `${r.name} · ${Math.abs(r.qty)} ${r.unit}`, r.ref === 'issue' && r.unit_price != null ? Math.abs(r.qty) * r.unit_price : null, !r.job_id);
    }
  }
  if (reaches(user, 'batteries')) {
    const store = scope.storeFilter(user, 'b.store_id');
    for (const r of all(`SELECT e.id, e.battery_id, e.event_date AS date, e.event_type, e.reason, e.mtn_ref, b.serial_no AS ref
      FROM battery_events e JOIN batteries b ON b.id = e.battery_id
      WHERE (e.from_asset_id = ? OR e.to_asset_id = ?) ${store.sql ? `AND ${store.sql}` : ''}`, id, id, ...store.params)) {
      add('battery', r, [r.event_type, r.reason, r.mtn_ref].filter(Boolean).join(' · '));
    }
  }
  if (reaches(user, 'fuel') && hasCap(user, 'fuel.view', 'fuel.console.view', 'fuel.issue')) {
    for (const r of all('SELECT * FROM fuel_issues WHERE asset_id = ? AND COALESCE(is_voided, 0) = 0 AND COALESCE(voided, 0) = 0', id)) {
      try { fuelScope.assertIssueInScope(user, r); } catch (error) { if (error.status === 403) continue; throw error; }
      const cents = r.total_cost_cents ?? r.cost_cents;
      add('fuel', { id: r.id, ref: r.issue_no, date: r.issue_date },
        `${r.litres} L ${r.fuel_type || r.fuel_kind}${r.meter_reading == null ? '' : ` · ${r.meter_reading} ${r.meter_type}`}`,
        cents == null ? r.total_price ?? null : cents / 100);
    }
    if (!fuelScope.getFuelScope(user).scoped) for (const r of all(`SELECT id, reading_date AS date, meter_reading, meter_type
      FROM fuel_meter_readings WHERE asset_id = ? AND COALESCE(source, '') <> 'FUEL_ISSUE'`, id)) {
      add('meter', { ...r, ref: 'Meter reading' }, `${r.meter_reading} ${r.meter_type}`);
    }
  }
  if (require('../config').hydraulicEnabled && hasCap(user, 'hydraulic.invoice.read', 'hydraulic.view')) {
    const history = require('../hydraulic/assetBridge').getInternalCostsForAsset(id);
    for (const r of history.invoices) {
      const cost = r.W1CostBasisAmount ?? (r.W1CostStatus === 'INCLUDE_OUR_COST' ? r.OurCostTotal || r.GrandTotal : r.GrandTotal);
      add('hydraulic', { id: r.InvoiceID, ref: r.InvoiceNo, date: r.InvoiceDate }, 'Hydraulic hose repair', cost,
        !r.W1JobCardID && ['INCLUDE_OUR_COST', 'INCLUDE_BILLED'].includes(r.W1CostStatus));
    }
  }
  entries.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  return { entries, totals: { ...totals, total: Object.values(totals).reduce((sum, cost) => sum + cost, 0) } };
}

module.exports = assetTimeline;
