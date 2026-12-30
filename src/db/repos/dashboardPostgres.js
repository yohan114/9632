'use strict';

const { coreDb, workshopDb } = require('../runtime');
const jobstate = require('../../lib/jobstate');
const CanonicalCostingService = require('../../services/costing/CanonicalCostingService');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');

const num = (v) => (v == null ? 0 : Number(v) || 0);

async function safeGet(db, sql, params = [], fallback = null) {
  try {
    return (await db.get(sql, params)) || fallback;
  } catch (err) {
    rethrowIfPgSqlError(err);
    return fallback;
  }
}

async function safeAll(db, sql, params = []) {
  try {
    return (await db.all(sql, params)) || [];
  } catch (err) {
    rethrowIfPgSqlError(err);
    return [];
  }
}

async function getNotifications(user) {
  const core = coreDb();
  const ws = await workshopDb(user);
  const s = ws.schema;

  const seenRows = await safeAll(core, 'SELECT "key" FROM core.user_seen_marks WHERE user_id = ?', [user.id]);
  const seen = new Set(seenRows.map((r) => String(r.key)));

  const [pendingJr, pendingMrn, pendingMtn, pendingFuel] = await Promise.all([
    safeAll(ws, `SELECT id, jr_no, approval_status, created_at FROM ${s}.job_requests WHERE LOWER(COALESCE(approval_status,'')) IN ('requested','pending','submitted') ORDER BY id DESC LIMIT 15`),
    safeAll(ws, `SELECT id, mrn_no, status, req_date FROM ${s}.mrn WHERE status IN ('pending','submitted','certified') ORDER BY id DESC LIMIT 15`),
    safeAll(ws, `SELECT id, mtn_no, status, created_at FROM ${s}.mtn WHERE status IN ('pending','dispatched','in_transit') ORDER BY id DESC LIMIT 15`),
    safeAll(core, `SELECT id, fuel_issue_id, correction_type, requested_at FROM core.fuel_corrections WHERE status = 'PENDING' ORDER BY requested_at DESC LIMIT 10`),
  ]);

  const items = [];
  for (const r of pendingJr) {
    const key = `jr:${r.id}:${r.approval_status}`;
    items.push({
      key,
      category: 'jobs',
      severity: 'info',
      title: `Job Request ${r.jr_no || '#' + r.id}`,
      message: `Status: ${r.approval_status}`,
      link: '#/jobrequests',
      created_at: r.created_at || null,
      read: seen.has(key),
    });
  }
  for (const r of pendingMrn) {
    const key = `mrn:${r.id}:${r.status}`;
    items.push({
      key,
      category: 'stores',
      severity: 'info',
      title: `MRN ${r.mrn_no || '#' + r.id}`,
      message: `Status: ${r.status}`,
      link: '#/stores',
      created_at: r.req_date || null,
      read: seen.has(key),
    });
  }
  for (const r of pendingMtn) {
    const key = `mtn:${r.id}:${r.status}`;
    items.push({
      key,
      category: 'stores',
      severity: 'info',
      title: `MTN ${r.mtn_no || '#' + r.id}`,
      message: `Status: ${r.status}`,
      link: '#/stores',
      created_at: r.created_at || null,
      read: seen.has(key),
    });
  }
  for (const r of pendingFuel) {
    const key = `fuel_corr:${r.id}`;
    items.push({
      key,
      category: 'fuel',
      severity: 'warning',
      title: `Fuel Correction (${r.correction_type || 'edit'})`,
      message: `Pending review for issue ${r.fuel_issue_id || ''}`,
      link: '#/fuel',
      created_at: r.requested_at || null,
      read: seen.has(key),
    });
  }

  const unread = items.filter((i) => !i.read).length;
  const counts_by_category = {};
  for (const it of items) {
    if (!it.read) counts_by_category[it.category] = (counts_by_category[it.category] || 0) + 1;
  }

  return {
    items,
    notifications: items,
    badge_count: unread,
    unread_count: unread,
    total_unread: unread,
    total_count: items.length,
    total_actionable: items.length,
    actionable_unread: unread,
    authorities: Array.isArray(user && user.roles) ? user.roles : [],
    counts: {
      all: items.length,
      unread,
      approvals: items.filter((i) => i.category === 'jobs').length,
      approvals_unread: items.filter((i) => i.category === 'jobs' && !i.read).length,
      certifications: 0,
      certifications_unread: 0,
      status_updates: items.filter((i) => i.category === 'fuel').length,
      status_updates_unread: items.filter((i) => i.category === 'fuel' && !i.read).length,
      transfers_ops: items.filter((i) => i.category === 'stores').length,
      transfers_ops_unread: items.filter((i) => i.category === 'stores' && !i.read).length,
    },
    counts_by_category,
    generated_at: new Date().toISOString(),
  };
}

async function getNavBadges(user) {
  const core = coreDb();
  const ws = await workshopDb(user);
  const s = ws.schema;

  const [jr, mrn, mtn, fuelCorr] = await Promise.all([
    safeGet(ws, `SELECT COUNT(*)::int AS n FROM ${s}.job_requests WHERE LOWER(COALESCE(approval_status,'')) IN ('requested','pending','submitted')`, [], { n: 0 }),
    safeGet(ws, `SELECT COUNT(*)::int AS n FROM ${s}.mrn WHERE status IN ('pending','submitted','certified')`, [], { n: 0 }),
    safeGet(ws, `SELECT COUNT(*)::int AS n FROM ${s}.mtn WHERE status IN ('pending','dispatched','in_transit')`, [], { n: 0 }),
    safeGet(core, `SELECT COUNT(*)::int AS n FROM core.fuel_corrections WHERE status = 'PENDING'`, [], { n: 0 }),
  ]);

  const badges = {
    job_requests: num(jr.n),
    stores: num(mrn.n) + num(mtn.n),
    fuel: num(fuelCorr.n),
    jobs: 0,
    purchasing: 0,
    hydraulic: 0,
    access: 0,
  };
  badges.total = Object.values(badges).reduce((a, b) => a + b, 0);
  return { badges, ...badges };
}

async function markNotificationsRead(userId, keys) {
  const core = coreDb();
  let marked = 0;
  for (const raw of keys || []) {
    const key = String(raw || '').trim();
    if (!key) continue;
    try {
      await core.run(
        `INSERT INTO core.user_seen_marks (user_id, "key", seen_at)
         VALUES (?, ?, CURRENT_TIMESTAMP::text)
         ON CONFLICT (user_id, "key") DO UPDATE SET seen_at = CURRENT_TIMESTAMP::text`,
        [userId, key]
      );
      marked++;
    } catch (err) {
      rethrowIfPgSqlError(err);
    }
  }
  return marked;
}

async function getDashboardOverview(user) {
  const core = coreDb();
  const ws = await workshopDb(user);
  const s = ws.schema;
  const today = new Date().toISOString().slice(0, 10);
  const yr = Number(today.slice(0, 4));
  const mo = Number(today.slice(5, 7));
  const ym = `${yr}-${String(mo).padStart(2, '0')}`;
  const useCanonical = CanonicalCostingService.isCanonicalCostingEnabled();

  const [
    activeJobsRow,
    pendingReqRow,
    vehiclesInWsRow,
    todaysIssueRow,
    monthlyCostRow,
    statusRows,
    recentAudit,
  ] = await Promise.all([
    safeGet(ws, `SELECT COUNT(*)::int AS n FROM ${s}.job_cards WHERE ${jobstate.openSql()}`, [], { n: 0 }),
    safeGet(ws, `SELECT COUNT(*)::int AS n FROM ${s}.job_requests WHERE LOWER(COALESCE(approval_status,'')) IN ('requested','pending','submitted')`, [], { n: 0 }),
    safeGet(ws, `SELECT COUNT(DISTINCT asset_id)::int AS n FROM ${s}.job_cards WHERE asset_id IS NOT NULL AND ${jobstate.openSql()}`, [], { n: 0 }),
    safeGet(ws, `SELECT COALESCE(SUM(COALESCE(line_total, qty * COALESCE(unit_price, 0))), 0) AS total FROM ${s}.issues WHERE COALESCE(voided, FALSE) = FALSE AND CAST(issue_date AS TEXT) LIKE ?`, [`${today}%`], { total: 0 }),
    useCanonical
      ? CanonicalCostingService.getFleetPeriodCosts(core, { schemas: 'all', fromYm: ym, toYm: ym }).then((f) => ({ total: f.totals.total_cost }))
      : safeGet(ws, `SELECT COALESCE(SUM(total_cost), 0) AS total FROM ${s}.vehicle_monthly_costs WHERE year = ? AND month = ?`, [yr, mo], { total: 0 }),
    safeAll(ws, `SELECT COALESCE(status, 'unknown') AS status, COUNT(*)::int AS count FROM ${s}.job_cards GROUP BY status ORDER BY count DESC`),
    safeAll(core, `SELECT a.id, a.entity, a.entity_id, a.action, a.created_at, u.username, u.full_name
      FROM core.audit_log a LEFT JOIN core.users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT 15`),
  ]);

  return {
    ...(useCanonical ? { costing_source: 'canonical' } : {}),
    active_jobs: num(activeJobsRow.n),
    pending_requests: num(pendingReqRow.n),
    vehicles_in_workshop: num(vehiclesInWsRow.n),
    low_stock_items: 0,
    low_oil_stock: 0,
    low_filter_stock: 0,
    todays_issue_cost: Math.round(num(todaysIssueRow.total) * 100) / 100,
    monthly_cost_total: Math.round(num(monthlyCostRow.total) * 100) / 100,
    job_status_breakdown: statusRows.map((r) => ({ status: r.status, count: num(r.count) })),
    top_5_cost_vehicles: [],
    monthly_cost_trend: [],
    recent_activity: recentAudit.map((r) => ({
      id: num(r.id),
      entity: r.entity,
      entity_id: r.entity_id,
      action: r.action,
      username: r.username || null,
      full_name: r.full_name || null,
      user: r.full_name || r.username || 'System',
      created_at: r.created_at,
    })),
    stock_alerts: [],
    generated_at: new Date().toISOString(),
  };
}

async function getWorkflowMonitor(user) {
  const ov = await getDashboardOverview(user);
  const roles = Array.isArray(user && user.roles) ? user.roles : [];
  const isApprover = roles.includes('admin') || roles.some((r) => /manager|engineer|approv|certif/i.test(String(r)));
  const statusMap = new Map((ov.job_status_breakdown || []).map((r) => [String(r.status || '').toUpperCase(), num(r.count)]));
  return {
    kpis: {
      active_jobs: ov.active_jobs,
      vehicles_in_workshop: ov.vehicles_in_workshop,
      total_pending: ov.pending_requests,
      monthly_cost_total: ov.monthly_cost_total,
      low_stock_total: 0,
      on_hold_total: 0,
      field_down: 0,
    },
    jobs_pipeline: {
      steps: [
        { key: 'requested', label: 'Requested', count: ov.pending_requests },
        { key: 'workshop', label: 'In Workshop', count: ov.active_jobs },
        { key: 'done', label: 'Work Complete', count: statusMap.get('WORK_COMPLETE') || 0 },
        { key: 'closed', label: 'Closed', count: statusMap.get('CLOSED') || 0 },
      ],
      workshop: { worked_today: 0, waiting_parts: 0, idle_3: 0, not_started: 0 },
      finishing: { ready: statusMap.get('WORK_COMPLETE') || 0, partly_closed: statusMap.get('PARTIALLY_CLOSED') || 0 },
    },
    stores_pipeline: {
      steps: [],
      today: { received: 0, issued: 0, transfers_week: 0 },
      shelf: { unpriced_receipts: 0, low_stock: 0, old_units_due: { tyre: 0, battery: 0 } },
    },
    mechanics_pulse: null,
    privilege_profile: { roles, approver_badges: [] },
    approvals_process: {
      is_approver: isApprover,
      inflow: [],
      authorizations: [],
      warehouse: [],
      compliance: [],
      total_pending: ov.pending_requests,
    },
    on_hold: null,
    user_scope: null,
    generated_at: ov.generated_at,
  };
}

async function getStoresControls(user) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const [incomingMtn, pendingRequests] = await Promise.all([
    safeAll(ws, `SELECT id, mtn_no, status, created_at FROM ${s}.mtn WHERE status IN ('dispatched','in_transit') ORDER BY id DESC LIMIT 25`),
    safeAll(ws, `SELECT id, mrn_no, status, req_date FROM ${s}.mrn WHERE status IN ('pending','submitted','approved') ORDER BY id DESC LIMIT 25`),
  ]);
  return {
    active_store: null,
    is_main_store: true,
    permissions: user.permissions || {},
    incoming_mtn: incomingMtn,
    outgoing_in_transit: [],
    ready_to_dispatch: [],
    pending_requests: pendingRequests,
    goods_to_receive: [],
    todays_issues: [],
    low_stock: [],
    summary_counts: {
      incoming_mtn: incomingMtn.length,
      outgoing_in_transit: 0,
      ready_to_dispatch: 0,
      pending_requests: pendingRequests.length,
      goods_to_receive: 0,
      todays_issues: 0,
      low_stock: 0,
    },
  };
}

async function getLiveStats(user) {
  const ov = await getDashboardOverview(user);
  return {
    active_jobs: ov.active_jobs,
    pending_requests: ov.pending_requests,
    low_stock_alerts: 0,
    todays_cost: ov.todays_issue_cost,
    monthly_cost: ov.monthly_cost_total,
  };
}

async function getMasterSummary(user) {
  const core = coreDb();
  const ws = await workshopDb(user);
  const s = ws.schema;
  const today = new Date().toISOString().slice(0, 10);
  const monthStart = today.slice(0, 7) + '-01';
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));

  const [assetCounts, openJobsRow, todayFuel, monthFuel, monthBilling, lowTanks, pendingCorr, unpricedIssues, overdueMrns, unresolvedAliases, latestFuelPrice, missingDocs] = await Promise.all([
    safeGet(core, `
      SELECT COUNT(*)::int AS total_assets,
             SUM(CASE WHEN COALESCE(in_register, 0) = 1 THEN 1 ELSE 0 END)::int AS registered_assets,
             SUM(CASE WHEN UPPER(COALESCE(status, 'ACTIVE')) = 'ACTIVE' THEN 1 ELSE 0 END)::int AS active_assets
        FROM core.assets
    `, [], { total_assets: 0, registered_assets: 0, active_assets: 0 }),
    safeGet(ws, `SELECT COUNT(*)::int AS count FROM ${s}.job_cards WHERE ${jobstate.openSql()}`, [], { count: 0 }),
    safeGet(core, `SELECT COUNT(*)::int AS count, COALESCE(SUM(litres), 0) AS litres, COALESCE(SUM(total_cost_cents), 0) AS cost_cents FROM core.fuel_issues WHERE is_voided IS NOT TRUE AND CAST(issue_date AS TEXT) >= ?`, [today], { count: 0, litres: 0, cost_cents: 0 }),
    safeGet(core, `SELECT COUNT(*)::int AS count, COALESCE(SUM(litres), 0) AS litres, COALESCE(SUM(total_cost_cents), 0) AS cost_cents FROM core.fuel_issues WHERE is_voided IS NOT TRUE AND CAST(issue_date AS TEXT) >= ?`, [monthStart], { count: 0, litres: 0, cost_cents: 0 }),
    safeGet(core, `SELECT COUNT(*)::int AS bills_count, COALESCE(SUM(rental_amount_cents), 0) AS rental_revenue_cents, COALESCE(SUM(fuel_cost_cents), 0) AS fuel_recharge_revenue_cents, COALESCE(SUM(grand_total_cents), 0) AS grand_total_cents FROM core.fleet_bills WHERE year = ? AND month = ? AND status != 'VOID'`, [y, m], { bills_count: 0, rental_revenue_cents: 0, fuel_recharge_revenue_cents: 0, grand_total_cents: 0 }),
    safeAll(core, `SELECT id, code, name, capacity_litres, current_litres, ROUND((current_litres / GREATEST(1, capacity_litres)) * 100, 1) AS pct_full FROM core.fuel_tanks WHERE active IS TRUE AND capacity_litres > 0 AND (current_litres / capacity_litres) < 0.20 ORDER BY pct_full ASC`),
    safeGet(core, `SELECT COUNT(*)::int AS count FROM core.fuel_corrections WHERE status = 'PENDING'`, [], { count: 0 }),
    safeGet(ws, `SELECT COUNT(*)::int AS c FROM ${s}.issues WHERE (unit_price IS NULL OR unit_price <= 0)`, [], { c: 0 }),
    safeGet(ws, `SELECT COUNT(*)::int AS c FROM ${s}.mrn WHERE status IN ('open','pending','approved','ordered') AND CAST(req_date AS TEXT) < TO_CHAR(CURRENT_DATE - INTERVAL '30 days', 'YYYY-MM-DD')`, [], { c: 0 }),
    safeGet(core, `SELECT COUNT(*)::int AS c FROM core.asset_aliases WHERE COALESCE(resolved, 0) = 0`, [], { c: 0 }),
    safeGet(core, `SELECT MAX(effective_date) AS d FROM core.fuel_prices`, [], { d: null }),
    safeGet(core, `SELECT COUNT(*)::int AS c FROM core.vehicle_documents WHERE is_required IS TRUE AND is_exempt IS NOT TRUE AND current_version_id IS NULL`, [], { c: 0 }),
  ]);

  const latestDate = latestFuelPrice && latestFuelPrice.d ? String(latestFuelPrice.d).slice(0, 10) : null;
  let staleFuelTariffDays = null;
  if (latestDate && /^\d{4}-\d{2}-\d{2}$/.test(latestDate)) {
    const diffMs = Date.parse(today + 'T00:00:00Z') - Date.parse(latestDate + 'T00:00:00Z');
    staleFuelTariffDays = Math.max(0, Math.round(diffMs / 86400000));
  }

  const grossRev = num(monthBilling.rental_revenue_cents) + num(monthBilling.fuel_recharge_revenue_cents);
  const fuelCost = num(monthFuel.cost_cents);

  return {
    date: today,
    monthKey: `${y}-${String(m).padStart(2, '0')}`,
    fleet: {
      total: num(assetCounts.total_assets),
      active: num(assetCounts.active_assets),
      openJobCards: num(openJobsRow.count),
    },
    fuel: {
      todayLitres: num(todayFuel.litres),
      todayCostCents: num(todayFuel.cost_cents),
      todayIssuesCount: num(todayFuel.count),
      monthLitres: num(monthFuel.litres),
      monthCostCents: fuelCost,
      monthIssuesCount: num(monthFuel.count),
      lowStockTanks: lowTanks,
      pendingCorrections: num(pendingCorr.count),
    },
    billing: {
      finalBillsCount: num(monthBilling.bills_count),
      rentalRevenueCents: num(monthBilling.rental_revenue_cents),
      fuelRechargeRevenueCents: num(monthBilling.fuel_recharge_revenue_cents),
      grandTotalCents: num(monthBilling.grand_total_cents),
      operatingContributionCents: grossRev - fuelCost,
    },
    hydraulic: null,
    dataHealth: {
      unpricedStoreIssues: num(unpricedIssues.c),
      overdueOpenMrns: num(overdueMrns.c),
      unresolvedAssetAliases: num(unresolvedAliases.c),
      latestFuelTariffDate: latestDate,
      staleFuelTariffDays,
      missingVehicleDocVersions: num(missingDocs.c),
    },
  };
}

module.exports = {
  getNotifications,
  getNavBadges,
  markNotificationsRead,
  getDashboardOverview,
  getWorkflowMonitor,
  getStoresControls,
  getLiveStats,
  getMasterSummary,
};
