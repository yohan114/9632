'use strict';

const { coreDb: rawCoreDb, workshopDb: rawWorkshopDb } = require('../runtime');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');
const calc = require('../../lib/billing/calc');
const v2Engine = require('../../lib/fuel/v2_helpers');
const siteSummaryPg = require('./siteSummaryPostgres');
const plansPg = require('./hireBillingBreakdownsAndPlansPostgres');

const WORKING_DAYS_PER_MONTH = calc.WORKING_DAYS_PER_MONTH || 25;
const ALLOWED_SINGLE_SITE_MODES = new Set(['EARLY_CUTOFF', 'ALWAYS_FULL', 'ACTUAL_FROM_FIRST_FUEL']);

function isPg() {
  return true;
}

function wrapDb(raw, inTx = false) {
  const sp = raw.schema === 'core' ? 'core, public' : `${raw.schema}, core, public`;
  const runScoped = (method, sql, params) => {
    if (inTx) return raw[method](sql, params);
    return raw.withTransaction(async (txRaw) => {
      await txRaw.query(`SET LOCAL search_path TO ${sp}`);
      return txRaw[method](sql, params);
    });
  };
  return {
    get: (sql, ...params) => runScoped('get', sql, params),
    all: (sql, ...params) => runScoped('all', sql, params),
    run: (sql, ...params) => runScoped('run', sql, params),
    tx: (fn) => raw.withTransaction(async (txRaw) => {
      await txRaw.query(`SET LOCAL search_path TO ${sp}`);
      return fn(wrapDb(txRaw, true));
    }),
  };
}

const coreDb = () => wrapDb(rawCoreDb());
const workshopDb = async (user) => wrapDb(await rawWorkshopDb(user));
const safeAll = async (db, sql, ...params) => { try { return (await db.all(sql, ...params)) || []; } catch (err) { rethrowIfPgSqlError(err); return []; } };
const safeGet = async (db, sql, ...params) => { try { return (await db.get(sql, ...params)) || null; } catch (err) { rethrowIfPgSqlError(err); return null; } };

function parsePeriod(query = {}) {
  const [curYear, curMonth] = siteSummaryPg.todaySlst().split('-').map(Number);
  const rawMonth = query.month != null ? String(query.month).trim() : '';
  const ymMatch = /^(\d{4})-(\d{2})$/.exec(rawMonth);
  if (ymMatch) {
    return { year: Number(ymMatch[1]), month: Number(ymMatch[2]), periodKey: `${ymMatch[1]}-${ymMatch[2]}` };
  }
  const y = Number(query.year) || curYear;
  const m = Number(query.month) || curMonth;
  const periodKey = `${y}-${String(m).padStart(2, '0')}`;
  return { year: y, month: m, periodKey };
}

async function lockAssetPeriodPg(txDb, key) {
  if (!key) return;
  await txDb.get(
    'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
    ['fleet_bill_asset_period', String(key)]
  );
}

async function findPeriodLockPg(txDb, periodKey, projectId = 0) {
  return txDb.get(
    'SELECT * FROM core.fleet_billing_period_locks WHERE period_key = $1 AND project_id IN (0, $2) ORDER BY project_id ASC LIMIT 1',
    [String(periodKey), Number(projectId || 0)]
  );
}

function periodLockedError(periodKey, lock) {
  const err = new Error(`Billing period ${periodKey} is locked${lock && lock.reason ? `: ${lock.reason}` : ''}`);
  err.status = 409;
  err.data = { code: 'PERIOD_LOCKED', periodLocked: true, lock: lock || null };
  return err;
}

function expandMonths(fromYm, toYm) {
  const m1 = /^(\d{4})-(\d{2})$/.exec(String(fromYm || '').trim());
  const m2 = /^(\d{4})-(\d{2})$/.exec(String(toYm || fromYm || '').trim());
  if (!m1 || !m2) return [];
  let y = Number(m1[1]);
  let m = Number(m1[2]);
  const endY = Number(m2[1]);
  const endM = Number(m2[2]);
  if (y > endY || (y === endY && m > endM)) return [];
  const list = [];
  for (let i = 0; i < 36; i++) {
    list.push(`${y}-${String(m).padStart(2, '0')}`);
    if (y === endY && m === endM) break;
    m++;
    if (m > 12) { m = 1; y++; }
  }
  return list;
}

function lastDayOfMonth(ym) {
  const b = siteSummaryPg.monthBounds(ym);
  return b ? b.end : null;
}

// ---------------------------------------------------------------------------
// 0. Costing Options
// ---------------------------------------------------------------------------

async function getCostingOptions() {
  const db = coreDb();
  const rows = await safeAll(db, "SELECT key, value FROM core.settings WHERE key LIKE 'billing.%' OR key LIKE 'hire.%'");
  const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const opts = await siteSummaryPg.getCostingOptionsPg();
  return {
    ...opts,
    fuel_recharge_mode: map['billing.fuel_recharge_mode'] || 'ACTUAL',
    default_currency: 'LKR',
    settings: map,
  };
}

async function updateCostingOptions(body = {}) {
  const db = coreDb();
  const pairs = [];

  if (body.earlyMonthCutoffDay !== undefined) {
    const v = parseInt(body.earlyMonthCutoffDay, 10);
    if (!Number.isFinite(v) || v < 1 || v > 28) {
      throw Object.assign(new Error('Early-month cutoff day must be an integer between 1 and 28'), { status: 400 });
    }
    pairs.push(['billing.earlyMonthCutoffDay', String(v)]);
  }
  if (body.workingDaysPerMonth !== undefined) {
    const v = parseInt(body.workingDaysPerMonth, 10);
    if (!Number.isFinite(v) || v < 1 || v > 31) {
      throw Object.assign(new Error('Working days per month must be an integer between 1 and 31'), { status: 400 });
    }
    pairs.push(['billing.workingDaysPerMonth', String(v)]);
  }
  if (body.autoAllocMinConsecutive !== undefined) {
    const v = parseInt(body.autoAllocMinConsecutive, 10);
    if (!Number.isFinite(v) || v < 1 || v > 10) {
      throw Object.assign(new Error('Transit auto-allocation threshold must be an integer between 1 and 10'), { status: 400 });
    }
    pairs.push(['billing.autoAllocMinConsecutive', String(v)]);
  }
  if (body.singleSiteFullMonthMode !== undefined) {
    const m = String(body.singleSiteFullMonthMode || '').trim().toUpperCase();
    if (!ALLOWED_SINGLE_SITE_MODES.has(m)) {
      throw Object.assign(new Error('Single-site full-month mode must be EARLY_CUTOFF, ALWAYS_FULL, or ACTUAL_FROM_FIRST_FUEL'), { status: 400 });
    }
    pairs.push(['billing.singleSiteFullMonthMode', m]);
  }
  for (const [k, v] of Object.entries(body || {})) {
    if (!k.startsWith('billing.') && !k.startsWith('hire.')) continue;
    pairs.push([k, String(v)]);
  }

  for (const [k, v] of pairs) {
    await db.run(
      'INSERT INTO core.settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
      k, v
    );
  }
  return getCostingOptions();
}

// ---------------------------------------------------------------------------
// 1. Rental Bills, Details, Revisions, Finalisation & Payments (Tab 1 & Tab 5)
// ---------------------------------------------------------------------------

async function listPeriodLocksRaw() {
  const db = rawCoreDb();
  const rows = await safeAll(db, `
    SELECT l.id, l.period_key, COALESCE(l.project_id, 0)::int AS project_id,
           l.locked_by, l.locked_at, l.reason,
           COALESCE(u.full_name, u.username) AS locked_by_name,
           p.name AS project_name,
           CASE WHEN COALESCE(l.project_id, 0) = 0 THEN 'MONTH' ELSE 'SITE' END AS scope
      FROM core.fleet_billing_period_locks l
      LEFT JOIN core.users u ON u.id = l.locked_by
      LEFT JOIN core.projects p ON p.id = l.project_id
     ORDER BY l.period_key DESC, l.project_id ASC
  `);
  return rows.map((r) => ({ ...r, id: Number(r.id), project_id: Number(r.project_id || 0) }));
}

async function listBills(_user, query = {}) {
  const db = rawCoreDb();
  const conditions = [];
  const params = [];
  const summaryConditions = ["b.status != 'VOID'"];
  const summaryParams = [];

  const pushCond = (sql, vals, includeInSummary = true) => {
    let sMain = sql;
    for (const v of vals) {
      params.push(v);
      sMain = sMain.replace('?', `$${params.length}`);
    }
    conditions.push(sMain);
    if (includeInSummary) {
      let sSum = sql;
      for (const v of vals) {
        summaryParams.push(v);
        sSum = sSum.replace('?', `$${summaryParams.length}`);
      }
      summaryConditions.push(sSum);
    }
  };

  if (query.periodKey && /^\d{4}-\d{2}$/.test(String(query.periodKey))) {
    pushCond('b.period_key = ?', [String(query.periodKey)]);
  } else {
    if (query.year) pushCond('b.year = ?', [Number(query.year)]);
    if (query.month) pushCond('b.month = ?', [Number(query.month)]);
  }
  if (query.status && query.status !== 'ALL') {
    pushCond('b.status = ?', [String(query.status).toUpperCase()], false);
  }
  const rawProj = query.project_id ?? query.projectId ?? null;
  if (rawProj != null && String(rawProj).trim() !== '' && String(rawProj).toUpperCase() !== 'ALL') {
    if (/^\d+$/.test(String(rawProj).trim())) {
      pushCond('b.project_id = ?', [Number(rawProj)]);
    }
  }
  if (query.asset_id || query.assetId) {
    pushCond('b.asset_id = ?', [Number(query.asset_id || query.assetId)]);
  }
  if (query.assetCode) {
    pushCond('UPPER(COALESCE(b.asset_code, \'\')) LIKE UPPER(?)', [`%${String(query.assetCode).trim()}%`]);
  }
  if (query.search) {
    const pat = `%${String(query.search).trim()}%`;
    pushCond(
      '(COALESCE(b.invoice_number, \'\') ILIKE ? OR COALESCE(b.asset_code, \'\') ILIKE ? OR COALESCE(b.driver_name, \'\') ILIKE ? OR COALESCE(b.project_name, \'\') ILIKE ?)',
      [pat, pat, pat, pat]
    );
  }

  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const summaryWhere = `WHERE ${summaryConditions.join(' AND ')}`;
  const limit = Math.min(Math.max(Number(query.limit) || 150, 1), 1000);
  const offset = Math.max(Number(query.offset) || 0, 0);

  const countParams = [...params];
  const rowParams = [...params, limit, offset];
  const limIdx = params.length + 1;
  const offIdx = params.length + 2;

  const [countRow, rawBills, rawSiteSummary, allLocks] = await Promise.all([
    safeGet(db, `SELECT COUNT(*)::int AS total FROM core.fleet_bills b ${whereClause}`, countParams),
    safeAll(db, `
      SELECT b.*,
             COALESCE(a.code, a.ec_code, b.asset_code) AS asset_code,
             a.registration AS asset_registration,
             a.ec_code AS asset_ec_code,
             COALESCE(b.project_name, p.name, 'Central') AS project_name,
             COALESCE(b.project_code, p.code) AS project_code,
             COALESCE(u.full_name, u.username) AS generator_name,
             COALESCE(au.full_name, au.username) AS approver_name,
             GREATEST(
               COALESCE(b.paid_amount_cents, 0),
               COALESCE((SELECT SUM(bp.amount_cents) FROM core.fleet_bill_payments bp WHERE bp.bill_id = b.id), 0)
             ) AS paid_cents,
             COALESCE((SELECT COUNT(*)::int FROM core.fleet_bill_revisions r WHERE r.bill_id = b.id), 0) AS revision_count,
             COALESCE(
               (SELECT li.unit_price_cents FROM core.fleet_bill_line_items li WHERE li.bill_id = b.id AND li.item_type = 'FUEL' LIMIT 1),
               CASE WHEN COALESCE(b.fuel_litres, 0) > 0 AND COALESCE(b.fuel_cost_cents, 0) > 0
                    THEN ROUND((b.fuel_cost_cents::numeric / b.fuel_litres::numeric), 0)::bigint
                    ELSE NULL END
             ) AS fuel_price_cents
        FROM core.fleet_bills b
        LEFT JOIN core.assets a ON a.id = b.asset_id
        LEFT JOIN core.projects p ON p.id = b.project_id
        LEFT JOIN core.users u ON u.id = b.generated_by
        LEFT JOIN core.users au ON au.id = b.approved_by
        ${whereClause}
       ORDER BY b.year DESC, b.month DESC, COALESCE(b.project_name, p.name, 'Central') ASC, b.asset_code ASC
       LIMIT $${limIdx} OFFSET $${offIdx}
    `, rowParams),
    safeAll(db, `
      SELECT b.period_key,
             b.year::int AS year,
             b.month::int AS month,
             b.project_id,
             COALESCE(b.project_name, p.name, 'Central') AS project_name,
             COALESCE(b.project_code, p.code) AS project_code,
             COUNT(*)::int AS bill_count,
             SUM(CASE WHEN b.status = 'DRAFT' THEN 1 ELSE 0 END)::int AS draft_count,
             SUM(CASE WHEN b.status IN ('FINAL', 'PAID') THEN 1 ELSE 0 END)::int AS final_count,
             COALESCE(SUM(COALESCE(b.rental_amount_cents, 0)), 0) AS rental_cents,
             COALESCE(SUM(COALESCE(b.breakdown_deduct_cents, 0)), 0) AS breakdown_deduct_cents,
             COALESCE(SUM(COALESCE(b.fuel_cost_cents, 0)), 0) AS fuel_cents,
             COALESCE(SUM(COALESCE(b.grand_total_cents, b.rental_amount_cents, 0)), 0) AS grand_total_cents,
             COALESCE(SUM(GREATEST(
               COALESCE(b.paid_amount_cents, 0),
               COALESCE((SELECT SUM(pay.amount_cents) FROM core.fleet_bill_payments pay WHERE pay.bill_id = b.id), 0)
             )), 0) AS paid_cents
        FROM core.fleet_bills b
        LEFT JOIN core.projects p ON p.id = b.project_id
        ${summaryWhere}
       GROUP BY b.period_key, b.year, b.month, b.project_id, COALESCE(b.project_name, p.name, 'Central'), COALESCE(b.project_code, p.code)
       ORDER BY b.period_key DESC, project_name ASC
    `, summaryParams),
    listPeriodLocksRaw(),
  ]);

  const total = countRow ? Number(countRow.total) : 0;
  const bills = rawBills.map((row) => {
    const grand = Math.round(Number(row.grand_total_cents ?? row.rental_amount_cents ?? 0));
    const paid = Math.round(Number(row.paid_cents || 0));
    return {
      ...row,
      year: Number(row.year),
      month: Number(row.month),
      project_id: row.project_id != null ? Number(row.project_id) : null,
      asset_id: row.asset_id != null ? Number(row.asset_id) : null,
      rate_cents: row.rate_cents != null ? Number(row.rate_cents) : 0,
      actual_units: row.actual_units != null ? Number(row.actual_units) : 0,
      minimum_units: row.minimum_units != null ? Number(row.minimum_units) : 0,
      billable_units: row.billable_units != null ? Number(row.billable_units) : 0,
      rental_amount_cents: Math.round(Number(row.rental_amount_cents || 0)),
      fuel_litres: Number(row.fuel_litres || 0),
      fuel_cost_cents: Math.round(Number(row.fuel_cost_cents || 0)),
      fuel_price_cents: row.fuel_price_cents != null ? Math.round(Number(row.fuel_price_cents)) : null,
      breakdown_days: Number(row.breakdown_days || 0),
      breakdown_deduct_cents: Math.round(Number(row.breakdown_deduct_cents || 0)),
      subtotal_cents: Math.round(Number(row.subtotal_cents || 0)),
      grand_total_cents: grand,
      paid_cents: paid,
      paid_amount_cents: paid,
      balance_cents: Math.max(0, grand - paid),
      revision_count: Number(row.revision_count || 0),
    };
  });

  const monthLockMap = new Map();
  const siteLockMap = new Map();
  for (const lk of allLocks) {
    if (lk.project_id === 0) monthLockMap.set(lk.period_key, lk);
    else siteLockMap.set(`${lk.period_key}|${lk.project_id}`, lk);
  }

  const summaryBySiteMonth = rawSiteSummary.map((s) => {
    const pid = s.project_id != null ? Number(s.project_id) : null;
    const lk = monthLockMap.get(s.period_key)
      || (pid != null ? siteLockMap.get(`${s.period_key}|${pid}`) : null)
      || null;
    const rentalCents = Math.round(Number(s.rental_cents || 0));
    const bdCents = Math.round(Number(s.breakdown_deduct_cents || 0));
    const fuelCents = Math.round(Number(s.fuel_cents || 0));
    const grandCents = Math.round(Number(s.grand_total_cents || 0));
    const paidCents = Math.round(Number(s.paid_cents || 0));
    return {
      period_key: s.period_key,
      year: Number(s.year),
      month: Number(s.month),
      project_id: pid,
      project_name: s.project_name,
      project_code: s.project_code,
      bill_count: Number(s.bill_count || 0),
      bills_count: Number(s.bill_count || 0),
      draft_count: Number(s.draft_count || 0),
      final_count: Number(s.final_count || 0),
      rental_cents: rentalCents,
      breakdown_deduct_cents: bdCents,
      fuel_cents: fuelCents,
      grand_total_cents: grandCents,
      paid_cents: paidCents,
      balance_cents: Math.max(0, grandCents - paidCents),
      is_locked: Boolean(lk),
      lock_scope: lk ? lk.scope : null,
      locked_at: lk ? lk.locked_at : null,
      locked_by_name: lk ? lk.locked_by_name : null,
      lock_reason: lk ? lk.reason : null,
    };
  });

  const overallSummary = {
    totalBills: bills.length,
    totalCount: total,
    sitesCount: new Set(summaryBySiteMonth.map((s) => s.project_name)).size,
    rentalCents: summaryBySiteMonth.reduce((acc, s) => acc + s.rental_cents, 0),
    breakdownDeductCents: summaryBySiteMonth.reduce((acc, s) => acc + s.breakdown_deduct_cents, 0),
    fuelCents: summaryBySiteMonth.reduce((acc, s) => acc + s.fuel_cents, 0),
    grandTotalCents: summaryBySiteMonth.reduce((acc, s) => acc + s.grand_total_cents, 0),
    paidCents: summaryBySiteMonth.reduce((acc, s) => acc + s.paid_cents, 0),
    balanceCents: summaryBySiteMonth.reduce((acc, s) => acc + s.balance_cents, 0),
  };

  return {
    total,
    bills,
    summaryBySiteMonth,
    overallSummary,
    periodLocks: allLocks,
    total_amount_cents: overallSummary.grandTotalCents,
    limit,
    offset,
  };
}

async function getBill(_user, id) {
  const db = rawCoreDb();
  const bid = String(id);
  const [bill, lineItems, revisions, payments] = await Promise.all([
    safeGet(db, `
      SELECT b.*,
             COALESCE(a.code, a.ec_code, b.asset_code) AS asset_code,
             a.registration AS asset_registration,
             a.ec_code AS asset_ec_code,
             COALESCE(b.project_name, p.name, 'Central') AS project_name,
             COALESCE(b.project_code, p.code) AS project_code,
             COALESCE(u.full_name, u.username) AS generator_name,
             COALESCE(au.full_name, au.username) AS approver_name
        FROM core.fleet_bills b
        LEFT JOIN core.assets a ON a.id = b.asset_id
        LEFT JOIN core.projects p ON p.id = b.project_id
        LEFT JOIN core.users u ON u.id = b.generated_by
        LEFT JOIN core.users au ON au.id = b.approved_by
       WHERE b.id = $1
    `, [bid]),
    safeAll(db, 'SELECT * FROM core.fleet_bill_line_items WHERE bill_id = $1 ORDER BY is_deduction ASC, id ASC', [bid]),
    safeAll(db, `
      SELECT r.*, COALESCE(u.full_name, u.username) AS creator_name
        FROM core.fleet_bill_revisions r
        LEFT JOIN core.users u ON u.id = r.created_by
       WHERE r.bill_id = $1
       ORDER BY r.revision_number DESC
    `, [bid]),
    safeAll(db, `
      SELECT p.id, p.bill_id, p.amount_cents,
             TO_CHAR(p.paid_date, 'YYYY-MM-DD') AS paid_date,
             p.method, p.reference, p.note, p.created_by, p.created_at,
             COALESCE(u.full_name, u.username) AS creator_name
        FROM core.fleet_bill_payments p
        LEFT JOIN core.users u ON u.id = p.created_by
       WHERE p.bill_id = $1
       ORDER BY p.paid_date DESC, p.created_at DESC
    `, [bid]),
  ]);
  if (!bill) return null;

  const paidFromTbl = payments.reduce((s, p) => s + Math.round(Number(p.amount_cents || 0)), 0);
  const paidCents = Math.max(paidFromTbl, Math.round(Number(bill.paid_amount_cents || 0)));
  const grandTotalCents = Math.round(Number(bill.grand_total_cents ?? bill.rental_amount_cents ?? 0));
  const fuelLine = lineItems.find((li) => li.item_type === 'FUEL');
  const fuelPriceCents = (fuelLine && Number(fuelLine.unit_price_cents) > 0)
    ? Math.round(Number(fuelLine.unit_price_cents))
    : (Number(bill.fuel_litres) > 0 && Number(bill.fuel_cost_cents) > 0
      ? Math.round(Number(bill.fuel_cost_cents) / Number(bill.fuel_litres))
      : await siteSummaryPg.getFuelPriceCentsPg(db, bill.period_end));

  const enrichedBill = {
    ...bill,
    year: Number(bill.year),
    month: Number(bill.month),
    rate_cents: Number(bill.rate_cents || 0),
    actual_units: Number(bill.actual_units || 0),
    minimum_units: Number(bill.minimum_units || 0),
    billable_units: Number(bill.billable_units || 0),
    rental_amount_cents: Math.round(Number(bill.rental_amount_cents || 0)),
    fuel_litres: Number(bill.fuel_litres || 0),
    fuel_cost_cents: Math.round(Number(bill.fuel_cost_cents || 0)),
    fuel_price_cents: fuelPriceCents,
    breakdown_days: Number(bill.breakdown_days || 0),
    breakdown_deduct_cents: Math.round(Number(bill.breakdown_deduct_cents || 0)),
    grand_total_cents: grandTotalCents,
    paid_cents: paidCents,
    balance_cents: Math.max(0, grandTotalCents - paidCents),
  };

  return {
    id: enrichedBill.id,
    bill: enrichedBill,
    lineItems,
    revisions,
    payments,
  };
}

async function reviseBill(user, billId, body = {}) {
  const db = rawCoreDb();
  const bid = String(billId);
  const actorId = user ? Number(user.id) : 1;

  return db.withTransaction(async (txDb) => {
    const bill = await txDb.get('SELECT * FROM core.fleet_bills WHERE id = $1 FOR UPDATE', [bid]);
    if (!bill) throw Object.assign(new Error('Rental bill not found'), { status: 404 });
    if (String(bill.status || '').toUpperCase() === 'VOID') {
      throw Object.assign(new Error('Cannot revise a voided rental bill'), { status: 409 });
    }

    const lock = await findPeriodLockPg(txDb, bill.period_key, Number(bill.project_id || 0));
    if (lock) {
      return {
        statusCode: 409,
        payload: {
          error: `Billing period ${bill.period_key} is locked${lock.reason ? `: ${lock.reason}` : ''}`,
          code: 'PERIOD_LOCKED',
          periodLocked: true,
          lock,
        },
      };
    }

    const {
      actualUnits = bill.actual_units,
      rateCents = bill.rate_cents,
      rateBasis = bill.rate_basis,
      billingMode = bill.billing_mode,
      minBillHours = bill.minimum_units,
      fuelLitres = bill.fuel_litres,
      fuelPriceCents = null,
      breakdownDays = bill.breakdown_days,
      reason = 'Amended rental bill parameters',
    } = body || {};

    const existingFuelLine = await txDb.get(
      "SELECT unit_price_cents FROM core.fleet_bill_line_items WHERE bill_id = $1 AND item_type = 'FUEL' LIMIT 1",
      [bill.id]
    );
    const explicitPrice = fuelPriceCents != null && fuelPriceCents !== '' && Number(fuelPriceCents) > 0 ? Math.round(Number(fuelPriceCents)) : null;
    const effFuelPriceCents = explicitPrice
      || (existingFuelLine && Number(existingFuelLine.unit_price_cents) > 0 ? Math.round(Number(existingFuelLine.unit_price_cents)) : null)
      || (Number(bill.fuel_litres) > 0 && Number(bill.fuel_cost_cents) > 0 ? Math.round(Number(bill.fuel_cost_cents) / Number(bill.fuel_litres)) : null)
      || await siteSummaryPg.getFuelPriceCentsPg(txDb, bill.period_end);

    const daysInMonth = new Date(Number(bill.year), Number(bill.month), 0).getDate();
    const calculation = calc.calculateRentalBill({
      actualUnits: Number(actualUnits) || 0,
      rateBasis,
      rateCents: Number(rateCents) || 0,
      billingMode,
      minimumUnits: Number(minBillHours) || 0,
      breakdownDays: Number(breakdownDays) || 0,
      workingDaysInMonth: WORKING_DAYS_PER_MONTH,
      daysInMonth,
      fuelLitres: Number(fuelLitres) || 0,
      fuelPriceCents: effFuelPriceCents,
    });

    const maxRevRow = await txDb.get('SELECT COALESCE(MAX(revision_number), 0)::int AS m FROM core.fleet_bill_revisions WHERE bill_id = $1', [bill.id]);
    const revNo = (maxRevRow ? Number(maxRevRow.m) : 0) + 1;
    const revId = `brev-${bill.id}-${revNo}`;

    await txDb.run(`
      INSERT INTO core.fleet_bill_revisions (
        id, bill_id, revision_number, change_summary, snapshot_json, grand_total_cents, created_by, created_at
      ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, NOW())
    `, [
      revId, bill.id, revNo, String(reason || 'Amended rental bill parameters'),
      JSON.stringify({
        before: {
          actual_units: bill.actual_units,
          rate_cents: bill.rate_cents,
          billing_mode: bill.billing_mode,
          fuel_litres: bill.fuel_litres,
          fuel_price_cents: existingFuelLine ? existingFuelLine.unit_price_cents : null,
          breakdown_days: bill.breakdown_days,
          breakdown_deduct_cents: bill.breakdown_deduct_cents,
          grand_total_cents: bill.grand_total_cents,
        },
        after: { ...calculation, fuelPriceCents: effFuelPriceCents },
      }),
      calculation.grandTotalCents,
      actorId,
    ]);

    await txDb.run(`
      UPDATE core.fleet_bills
         SET billing_mode = $1, rate_basis = $2, rate_cents = $3,
             actual_units = $4, minimum_units = $5, billable_units = $6,
             rental_amount_cents = $7, fuel_litres = $8, fuel_cost_cents = $9,
             breakdown_days = $10, breakdown_deduct_cents = $11,
             subtotal_cents = $12, sscl_cents = $13, vat_cents = $14,
             grand_total_cents = $15, updated_at = NOW()
       WHERE id = $16
    `, [
      billingMode, rateBasis, Number(rateCents) || 0,
      calculation.actualUnits, calculation.minimumUnits, calculation.billableUnits,
      calculation.rentalAmountCents, calculation.fuelLitres, calculation.fuelChargedCents,
      calculation.breakdownDays, calculation.breakdownDeductCents,
      calculation.subtotalCents, calculation.ssclCents, calculation.vatCents,
      calculation.grandTotalCents, bill.id,
    ]);

    await siteSummaryPg.syncBillCoreLineItemsPg(txDb, {
      billId: bill.id,
      billingMode,
      rateBasis,
      rateCents,
      calculation,
      fuelPriceCents: effFuelPriceCents,
    });

    if (bill.status === 'FINAL') {
      await siteSummaryPg.syncBillFinalFinancialEventsPg(txDb, {
        billId: bill.id,
        assetId: bill.asset_id,
        assetCode: bill.asset_code,
        projectId: bill.project_id,
        periodEnd: bill.period_end,
        year: Number(bill.year),
        month: Number(bill.month),
        calculation,
      });
    }

    return {
      statusCode: 200,
      assetId: bill.asset_id ? Number(bill.asset_id) : null,
      payload: { ok: true, id: bill.id, revisionNumber: revNo, fuelPriceCents: effFuelPriceCents, calculation },
    };
  });
}

async function finaliseBill(user, billId) {
  const db = rawCoreDb();
  const bid = String(billId);
  const preBill = await safeGet(db, 'SELECT id, asset_id, period_key FROM core.fleet_bills WHERE id = $1', [bid]);
  if (!preBill) return null;

  let bdStatus = null;
  if (preBill.asset_id) {
    bdStatus = await plansPg.getAssetBillingBreakdownStatusPg(Number(preBill.asset_id), preBill.period_key);
  }

  const actorId = user ? Number(user.id) : 1;
  const issuedDateSlst = siteSummaryPg.todaySlst();

  return db.withTransaction(async (txDb) => {
    const bill = await txDb.get('SELECT * FROM core.fleet_bills WHERE id = $1 FOR UPDATE', [bid]);
    if (!bill) return null;
    if (String(bill.status || '').toUpperCase() === 'VOID') {
      throw Object.assign(new Error('Cannot finalise a voided rental bill'), { status: 409 });
    }
    if (bill.status === 'FINAL' || bill.status === 'PAID') {
      throw Object.assign(new Error('Bill is already finalized'), { status: 400 });
    }

    const lock = await findPeriodLockPg(txDb, bill.period_key, Number(bill.project_id || 0));
    if (lock) throw periodLockedError(bill.period_key, lock);

    if (bdStatus && (bdStatus.billingBlocked || bdStatus.fullMonthDown)) {
      throw Object.assign(new Error(bdStatus.blockReason), { status: 409 });
    }

    const invNo = bill.invoice_number || `INV-${bill.year}${String(bill.month).padStart(2, '0')}-${Math.floor(1000 + Math.random() * 9000)}`;
    await txDb.run(
      `UPDATE core.fleet_bills SET status = 'FINAL', invoice_number = $1, issued_date = $2::date, approved_by = $3, approved_at = NOW(), updated_at = NOW() WHERE id = $4`,
      [invNo, issuedDateSlst, actorId, bid]
    );
    await siteSummaryPg.syncBillFinalFinancialEventsPg(txDb, {
      billId: bill.id,
      assetId: bill.asset_id,
      assetCode: bill.asset_code,
      projectId: bill.project_id,
      periodEnd: bill.period_end,
      year: Number(bill.year),
      month: Number(bill.month),
      calculation: {
        rentalAmountCents: Math.round(Number(bill.rental_amount_cents || 0)),
        billableUnits: Number(bill.billable_units || 0),
        fuelChargedCents: Math.round(Number(bill.fuel_cost_cents || 0)),
        fuelLitres: Number(bill.fuel_litres || 0),
      },
    });
    return { id: bid, status: 'FINAL', invoice_number: invNo, issued_date: issuedDateSlst };
  });
}

async function finaliseSiteBills(user, body = {}) {
  const db = rawCoreDb();
  const { projectId, periodKey, month, lockAfter = false, lockReason = null } = body || {};
  const pk = String(periodKey || month || '').trim().slice(0, 7);
  if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(pk)) {
    throw Object.assign(new Error('Valid periodKey (YYYY-MM) is required'), { status: 400 });
  }
  const isAll = projectId == null || projectId === '' || String(projectId).trim().toUpperCase() === 'ALL';
  const pid = isAll ? 0 : Number(projectId);
  if (!isAll && !Number.isFinite(pid)) {
    throw Object.assign(new Error('Valid projectId is required'), { status: 400 });
  }

  // Preload breakdown status for candidate assets before acquiring row locks
  const candidateAssets = pid > 0
    ? await safeAll(db, "SELECT DISTINCT asset_id FROM core.fleet_bills WHERE period_key = $1 AND project_id = $2 AND status = 'DRAFT' AND asset_id IS NOT NULL", [pk, pid])
    : await safeAll(db, "SELECT DISTINCT asset_id FROM core.fleet_bills WHERE period_key = $1 AND status = 'DRAFT' AND asset_id IS NOT NULL", [pk]);

  const bdStatusByAsset = new Map();
  for (const row of candidateAssets) {
    const aid = Number(row.asset_id);
    if (aid && !bdStatusByAsset.has(aid)) {
      bdStatusByAsset.set(aid, await plansPg.getAssetBillingBreakdownStatusPg(aid, pk));
    }
  }

  const actorId = user ? Number(user.id) : 1;
  const issuedDateSlst = siteSummaryPg.todaySlst();

  return db.withTransaction(async (txDb) => {
    const lockRows = await txDb.all('SELECT * FROM core.fleet_billing_period_locks WHERE period_key = $1', [pk]);
    const lockByProject = new Map(lockRows.map((l) => [Number(l.project_id || 0), l]));
    const existingLock = lockByProject.get(0) || (pid > 0 ? lockByProject.get(pid) : null);
    if (existingLock) {
      return {
        statusCode: 409,
        payload: {
          error: `Billing period ${pk} is already locked${existingLock.reason ? `: ${existingLock.reason}` : ''}`,
          code: 'PERIOD_LOCKED',
          periodLocked: true,
          lock: existingLock,
        },
      };
    }

    const draftBills = pid > 0
      ? await txDb.all("SELECT * FROM core.fleet_bills WHERE period_key = $1 AND project_id = $2 AND status = 'DRAFT' ORDER BY id ASC FOR UPDATE", [pk, pid])
      : await txDb.all("SELECT * FROM core.fleet_bills WHERE period_key = $1 AND status = 'DRAFT' ORDER BY id ASC FOR UPDATE", [pk]);

    let finalisedCount = 0;
    const skippedBreakdowns = [];
    const finalisedIds = [];
    let lockRecord = null;

    for (const bill of draftBills) {
      if (pid === 0 && lockByProject.has(Number(bill.project_id || 0))) continue;
      if (bill.asset_id) {
        const bdStatus = bdStatusByAsset.get(Number(bill.asset_id));
        if (bdStatus && (bdStatus.billingBlocked || bdStatus.fullMonthDown)) {
          skippedBreakdowns.push({ billId: bill.id, assetId: Number(bill.asset_id), assetCode: bill.asset_code, reason: bdStatus.blockReason });
          continue;
        }
      }

      let invoiceNo = bill.invoice_number;
      if (!invoiceNo) {
        const candidate = `INV-${bill.year}${String(bill.month).padStart(2, '0')}-P${bill.project_id || 0}-A${bill.asset_id || bill.id}`;
        const clash = await txDb.get('SELECT id FROM core.fleet_bills WHERE invoice_number = $1 AND id != $2', [candidate, bill.id]);
        invoiceNo = clash ? `${candidate}-${Math.floor(100 + Math.random() * 900)}` : candidate;
      }

      await txDb.run(
        `UPDATE core.fleet_bills SET status = 'FINAL', invoice_number = $1, issued_date = $2::date, approved_by = $3, approved_at = NOW(), updated_at = NOW() WHERE id = $4`,
        [invoiceNo, issuedDateSlst, actorId, bill.id]
      );
      await siteSummaryPg.syncBillFinalFinancialEventsPg(txDb, {
        billId: bill.id,
        assetId: bill.asset_id,
        assetCode: bill.asset_code,
        projectId: bill.project_id,
        periodEnd: bill.period_end,
        year: Number(bill.year),
        month: Number(bill.month),
        calculation: {
          rentalAmountCents: Math.round(Number(bill.rental_amount_cents || 0)),
          billableUnits: Number(bill.billable_units || 0),
          fuelChargedCents: Math.round(Number(bill.fuel_cost_cents || 0)),
          fuelLitres: Number(bill.fuel_litres || 0),
        },
      });
      finalisedCount++;
      finalisedIds.push(bill.id);
    }

    if (lockAfter && skippedBreakdowns.length === 0) {
      const nowIso = new Date().toISOString();
      await txDb.run(`
        INSERT INTO core.fleet_billing_period_locks (period_key, project_id, locked_by, locked_at, reason)
        VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (period_key, project_id) DO UPDATE SET locked_by = EXCLUDED.locked_by, locked_at = EXCLUDED.locked_at, reason = EXCLUDED.reason
      `, [pk, pid, actorId, nowIso, lockReason || `Finalised ${finalisedCount} bill(s) for ${pk}`]);
      lockRecord = await txDb.get('SELECT * FROM core.fleet_billing_period_locks WHERE period_key = $1 AND project_id = $2', [pk, pid]);
    }

    return {
      statusCode: 200,
      payload: {
        ok: true,
        periodKey: pk,
        projectId: pid,
        finalisedCount,
        finalisedIds,
        skippedBreakdowns,
        locked: Boolean(lockRecord),
        lock: lockRecord,
      },
    };
  });
}

async function generateBill(user, body = {}) {
  const db = rawCoreDb();
  const assetId = body.assetId || body.asset_id ? Number(body.assetId || body.asset_id) : null;
  const projectId = body.projectId || body.project_id ? Number(body.projectId || body.project_id) : null;
  const year = Number(body.year);
  const month = Number(body.month);
  if ((!assetId && !body.assetCode) || !year || !month) {
    throw Object.assign(new Error('assetCode (or assetId), year, and month are required'), { status: 400 });
  }
  const periodKey = `${year}-${String(month).padStart(2, '0')}`;
  const bounds = siteSummaryPg.monthBounds(periodKey);
  if (!bounds) throw Object.assign(new Error('Valid year and month are required'), { status: 400 });

  const asset = (assetId ? await safeGet(db, 'SELECT * FROM core.assets WHERE id = $1', [assetId]) : null)
    || await plansPg.resolveAssetPg(db, body.assetCode);
  const resolvedAssetId = asset ? Number(asset.id) : null;
  const proj = projectId ? await safeGet(db, 'SELECT id, code, name FROM core.projects WHERE id = $1', [projectId]) : null;
  const rateRow = resolvedAssetId
    ? await safeGet(db, 'SELECT * FROM core.fleet_rental_rates WHERE asset_id = $1 ORDER BY updated_at DESC LIMIT 1', [resolvedAssetId])
    : null;

  const billingMode = String(body.billingMode || (rateRow && rateRow.default_basis) || 'DRY_WITH_DRIVER').toUpperCase();
  const rateBasis = plansPg.normalizeRateBasis(body.rateBasis || (rateRow && rateRow.rate_basis) || 'HOURLY');
  const rateCents = Math.round(Number(body.rateCents ?? plansPg.pickRateForMode(rateRow, billingMode) ?? 0));
  const actualUnits = Number(body.actualUnits ?? 0);
  const minUnits = Number(body.minBillHours ?? plansPg.resolveDefaultMinUnits(rateBasis, rateRow));
  const fuelLitres = Number(body.fuelLitres || 0);
  const fuelPriceCents = body.fuelPriceCents != null && Number(body.fuelPriceCents) > 0
    ? Math.round(Number(body.fuelPriceCents))
    : await siteSummaryPg.getFuelPriceCentsPg(db, bounds.end);
  const breakdownDays = Number(body.breakdownDays || 0);

  const calculation = calc.calculateRentalBill({
    actualUnits,
    rateBasis,
    rateCents,
    billingMode,
    minimumUnits: minUnits,
    breakdownDays,
    workingDaysInMonth: WORKING_DAYS_PER_MONTH,
    daysInMonth: bounds.daysInMonth,
    fuelLitres,
    fuelPriceCents,
  });

  const status = body.finalise ? 'FINAL' : 'DRAFT';
  const id = `fb-${periodKey}-${resolvedAssetId || 'ext'}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const invoiceNumber = status === 'FINAL'
    ? `INV-${year}${String(month).padStart(2, '0')}-${Math.floor(1000 + Math.random() * 9000)}`
    : null;
  const actorId = user ? Number(user.id) : 1;
  const assetCode = (asset && (asset.code || asset.ec_code)) || String(body.assetCode || 'UNKNOWN');
  const lockKey = resolvedAssetId ? `${resolvedAssetId}:${periodKey}` : `code:${assetCode.toUpperCase()}:${periodKey}`;

  await db.withTransaction(async (txDb) => {
    await lockAssetPeriodPg(txDb, lockKey);

    const periodLock = await findPeriodLockPg(txDb, periodKey, proj ? Number(proj.id) : 0);
    if (periodLock) throw periodLockedError(periodKey, periodLock);

    const dup = resolvedAssetId
      ? await txDb.get(
        `SELECT id, status, invoice_number, project_id
           FROM core.fleet_bills
          WHERE asset_id = $1
            AND period_key = $2
            AND UPPER(COALESCE(status, '')) NOT IN ('VOID', 'VOIDED', 'CANCELLED')
          LIMIT 1
          FOR UPDATE`,
        [resolvedAssetId, periodKey]
      )
      : await txDb.get(
        `SELECT id, status, invoice_number, project_id
           FROM core.fleet_bills
          WHERE UPPER(asset_code) = UPPER($1)
            AND period_key = $2
            AND UPPER(COALESCE(status, '')) NOT IN ('VOID', 'VOIDED', 'CANCELLED')
          LIMIT 1
          FOR UPDATE`,
        [assetCode, periodKey]
      );
    if (dup) {
      const err = new Error(`An active rental bill already exists for ${assetCode} in period ${periodKey} (bill ${dup.id}, status ${dup.status}).`);
      err.status = 409;
      err.data = {
        code: 'DUPLICATE_ACTIVE_BILL',
        existingBillId: dup.id,
        existingStatus: dup.status,
        assetId: resolvedAssetId,
        periodKey,
      };
      throw err;
    }

    await txDb.run(`
      INSERT INTO core.fleet_bills
        (id, invoice_number, year, month, period_key, period_start, period_end, asset_id, asset_code, asset_reg_no,
         driver_name, project_id, project_name, project_code, billing_mode, rate_basis, rate_cents,
         opening_meter, closing_meter, actual_units, minimum_units, billable_units,
         rental_amount_cents, fuel_litres, fuel_cost_cents, breakdown_days, breakdown_deduct_cents,
         subtotal_cents, sscl_rate, sscl_cents, vat_rate, vat_cents, grand_total_cents,
         status, issued_date, approved_by, approved_at, notes, generated_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10,
              $11, $12, $13, $14, $15, $16, $17,
              $18, $19, $20, $21, $22,
              $23, $24, $25, $26, $27,
              $28, $29, $30, $31, $32, $33,
              $34, $35::date, $36, $37::timestamptz, $38, $39)
    `, [
      id, invoiceNumber, year, month, periodKey, bounds.start, bounds.end,
      resolvedAssetId, assetCode, asset ? asset.registration : null,
      body.driverName || null,
      proj ? Number(proj.id) : null, proj ? proj.name : null, proj ? proj.code : null,
      billingMode, rateBasis, rateCents,
      body.openingMeter != null ? Number(body.openingMeter) : null,
      body.closingMeter != null ? Number(body.closingMeter) : null,
      calculation.actualUnits, calculation.minimumUnits, calculation.billableUnits,
      calculation.rentalAmountCents, calculation.fuelLitres, calculation.fuelChargedCents,
      calculation.breakdownDays, calculation.breakdownDeductCents,
      calculation.subtotalCents, calculation.ssclRate, calculation.ssclCents,
      calculation.vatRate, calculation.vatCents, calculation.grandTotalCents,
      status, status === 'FINAL' ? siteSummaryPg.todaySlst() : null,
      status === 'FINAL' ? actorId : null,
      status === 'FINAL' ? new Date().toISOString() : null,
      body.notes || null, actorId,
    ]);

    await siteSummaryPg.syncBillCoreLineItemsPg(txDb, {
      billId: id,
      billingMode,
      rateBasis,
      rateCents,
      calculation,
      fuelPriceCents,
    });
    if (status === 'FINAL') {
      await siteSummaryPg.syncBillFinalFinancialEventsPg(txDb, {
        billId: id,
        assetId: resolvedAssetId,
        assetCode,
        projectId: proj ? Number(proj.id) : null,
        periodEnd: bounds.end,
        year,
        month,
        calculation,
      });
    }
  });
  return getBill(user, id);
}

async function recordBillPayment(user, billId, body = {}) {
  const db = rawCoreDb();
  const bid = String(billId);
  const amountCents = Math.round(Number(body.amountCents ?? body.amount_cents ?? (Number(body.amountLkr ?? body.amount ?? 0) * 100)));
  if (!Number.isFinite(amountCents) || amountCents <= 0) {
    throw Object.assign(new Error('Valid positive payment amount is required'), { status: 400 });
  }
  const payId = `pay-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const payDate = String(body.paidDate || body.paymentDate || body.paid_date || siteSummaryPg.todaySlst()).slice(0, 10);
  const actorId = user ? Number(user.id) : null;

  const found = await db.withTransaction(async (txDb) => {
    const bill = await txDb.get('SELECT * FROM core.fleet_bills WHERE id = $1 FOR UPDATE', [bid]);
    if (!bill) return false;
    if (String(bill.status || '').toUpperCase() === 'VOID') {
      throw Object.assign(new Error('Cannot record payment against a voided rental bill'), { status: 409 });
    }
    if (String(bill.status || '').toUpperCase() === 'DRAFT') {
      const lock = await findPeriodLockPg(txDb, bill.period_key, Number(bill.project_id || 0));
      if (lock) throw periodLockedError(bill.period_key, lock);
    }

    await txDb.run(`
      INSERT INTO core.fleet_bill_payments (id, bill_id, amount_cents, paid_date, method, reference, note, created_by, created_at)
      VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8, NOW())
    `, [payId, bid, amountCents, payDate, body.method || 'BANK_TRANSFER', body.reference || null, body.note || body.notes || null, actorId]);

    const sumRow = await txDb.get('SELECT COALESCE(SUM(amount_cents), 0) AS s FROM core.fleet_bill_payments WHERE bill_id = $1', [bid]);
    const newPaid = Math.max(Math.round(Number(sumRow?.s || 0)), Math.round(Number(bill.paid_amount_cents || 0)) + amountCents);
    const total = Math.round(Number(bill.grand_total_cents || bill.rental_amount_cents || 0));
    const status = newPaid >= total && total > 0 ? 'PAID' : (bill.status === 'DRAFT' ? 'ISSUED' : bill.status);
    await txDb.run(
      'UPDATE core.fleet_bills SET paid_amount_cents = $1, paid_date = $2::date, payment_ref = $3, status = $4, updated_at = NOW() WHERE id = $5',
      [newPaid, payDate, body.reference || bill.payment_ref || null, status, bid]
    );
    return true;
  });
  if (!found) return null;
  return getBill(user, bid);
}

// ---------------------------------------------------------------------------
// 2. Site Catalog, Site Preview, Site Summary & Period Locks
// ---------------------------------------------------------------------------

async function sitesCatalog() {
  return siteSummaryPg.listSitesCatalogPg();
}

async function sitePreview(user, query = {}) {
  const curYm = siteSummaryPg.currentMonthKey();
  const month = String(query.month || curYm).trim().slice(0, 7);
  const projectId = query.projectId || query.project_id || 'ALL';
  return plansPg.buildSiteMonthlyPlanPg(user, projectId, month, {
    allowOpenBreakdownDeduction: query.allowOpenBreakdownDeduction === '1' || query.allowOpenBreakdownDeduction === 'true' || query.allowOpenBreakdownDeduction === true,
    refreshDrafts: query.refreshDrafts === '1' || query.refreshDrafts === 'true' || query.refreshDrafts === true,
    includeZeroFuel: query.includeZeroFuel === '1' || query.includeZeroFuel === 'true' || query.includeZeroFuel === true,
  });
}

async function siteSummary(user, query = {}) {
  return siteSummaryPg.siteSummaryApiResponsePg(user, query);
}

async function periodLocks() {
  const locks = await listPeriodLocksRaw();
  return { locks };
}

async function setPeriodLock(user, body = {}) {
  const db = coreDb();
  const pk = String(body.periodKey || (body.year && body.month ? `${body.year}-${String(body.month).padStart(2, '0')}` : '')).trim().slice(0, 7);
  if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(pk)) {
    throw Object.assign(new Error('Valid periodKey (YYYY-MM) is required'), { status: 400 });
  }
  const pid = body.projectId != null && Number(body.projectId) > 0 ? Number(body.projectId) : 0;
  const cleanReason = String(body.reason || '').trim();
  if (body.locked === false) {
    if (!cleanReason) throw Object.assign(new Error('An unlock reason is required for audit compliance'), { status: 400 });
    await db.run('DELETE FROM core.fleet_billing_period_locks WHERE period_key = ? AND project_id = ?', pk, pid);
    const locks = await listPeriodLocksRaw();
    return { ok: true, periodKey: pk, projectId: pid, locked: false, lock: null, locks };
  }
  const nowIso = new Date().toISOString();
  await db.run(
    `INSERT INTO core.fleet_billing_period_locks (period_key, project_id, locked_by, locked_at, reason)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (period_key, project_id) DO UPDATE SET locked_by = EXCLUDED.locked_by, locked_at = EXCLUDED.locked_at, reason = EXCLUDED.reason`,
    pk, pid, user ? user.id : 1, nowIso, cleanReason || `Locked via Billing Console (${pk})`
  );
  const lock = await safeGet(db, 'SELECT * FROM core.fleet_billing_period_locks WHERE period_key = ? AND project_id = ?', pk, pid);
  const locks = await listPeriodLocksRaw();
  return { ok: true, periodKey: pk, projectId: pid, locked: true, lock, locks };
}

async function aging(user) {
  const db = await workshopDb(user);
  const rows = await safeAll(db, `
    SELECT b.id,
           b.invoice_number,
           b.invoice_number AS bill_no,
           b.period_key,
           COALESCE(CAST(b.issued_date AS TEXT), b.period_end, b.period_start) AS bill_date,
           b.status, b.project_id, COALESCE(b.project_name, p.name, 'Central') AS project_name,
           COALESCE(a.code, a.ec_code, b.asset_code) AS asset_code,
           COALESCE(b.grand_total_cents, b.rental_amount_cents, 0) AS grand_total_cents,
           GREATEST(
             COALESCE(b.paid_amount_cents, 0),
             COALESCE((SELECT SUM(bp.amount_cents) FROM core.fleet_bill_payments bp WHERE bp.bill_id = b.id), 0)
           ) AS paid_cents
      FROM core.fleet_bills b
      LEFT JOIN core.projects p ON p.id = b.project_id
      LEFT JOIN core.assets a ON a.id = b.asset_id
     WHERE b.status NOT IN ('VOID', 'PAID')
     ORDER BY COALESCE(CAST(b.issued_date AS TEXT), b.period_end, b.period_start) ASC
  `);
  const buckets = {
    b0_30: { count: 0, balance_cents: 0 },
    b31_60: { count: 0, balance_cents: 0 },
    b61_90: { count: 0, balance_cents: 0 },
    b90_plus: { count: 0, balance_cents: 0 },
    current_cents: 0,
    d30_cents: 0,
    d60_cents: 0,
    d90_cents: 0,
    over90_cents: 0,
  };
  const todayDay = siteSummaryPg.todaySlst();
  const items = [];
  for (const r of rows) {
    const grand = Math.round(Number(r.grand_total_cents || 0));
    const paid = Math.round(Number(r.paid_cents || 0));
    const bal = Math.max(0, grand - paid);
    if (bal <= 0) continue;
    const billDay = r.bill_date ? siteSummaryPg.slstDate10(r.bill_date) : null;
    const days = billDay ? Math.max(0, siteSummaryPg.daysBetweenInclusive(billDay, todayDay) - 1) : 0;
    let aging_bucket = '0-30';
    if (days <= 30) {
      buckets.b0_30.count += 1; buckets.b0_30.balance_cents += bal; buckets.current_cents += bal; aging_bucket = '0-30';
    } else if (days <= 60) {
      buckets.b31_60.count += 1; buckets.b31_60.balance_cents += bal; buckets.d30_cents += bal; aging_bucket = '31-60';
    } else if (days <= 90) {
      buckets.b61_90.count += 1; buckets.b61_90.balance_cents += bal; buckets.d60_cents += bal; aging_bucket = '61-90';
    } else {
      buckets.b90_plus.count += 1; buckets.b90_plus.balance_cents += bal; buckets.over90_cents += bal; aging_bucket = '90+';
    }
    items.push({
      ...r,
      id: String(r.id),
      grand_total_cents: grand,
      total_amount_cents: grand,
      paid_cents: paid,
      paid_amount_cents: paid,
      balance_cents: bal,
      age_days: days,
      aging_bucket,
    });
  }
  const total_outstanding_cents = buckets.b0_30.balance_cents + buckets.b31_60.balance_cents + buckets.b61_90.balance_cents + buckets.b90_plus.balance_cents;
  return { total_outstanding_cents, buckets, items };
}

// ---------------------------------------------------------------------------
// 3. Rate Cards, Consumption Bands & Unrated Vehicles (Tab 2)
// ---------------------------------------------------------------------------

async function listRates(_user) {
  const db = rawCoreDb();
  return safeAll(db, `
    SELECT r.*,
           COALESCE(a.code, a.ec_code) AS asset_code,
           a.registration AS asset_registration,
           a.ec_code AS asset_ec_code,
           a.type AS asset_type
      FROM core.fleet_rental_rates r
      LEFT JOIN core.assets a ON a.id = r.asset_id
     ORDER BY a.code ASC, r.id DESC
  `);
}

function computeCoherentMeasuredBurn(meteredFills, basis) {
  if (!Array.isArray(meteredFills) || meteredFills.length < 2) return null;
  const maxPerDay = basis === 'km' ? 1500 : 24;
  const rows = meteredFills
    .map((r) => ({
      meter: Number(r.meter_reading),
      litres: Number(r.litres) || 0,
      ts: Date.parse(`${String(r.issue_date || '').slice(0, 10)}T12:00:00Z`),
    }))
    .filter((r) => Number.isFinite(r.meter) && r.meter > 0 && Number.isFinite(r.ts));
  if (rows.length < 2) return null;

  let prev = rows[0];
  let totalSpan = 0;
  let totalLitres = 0;

  for (let i = 1; i < rows.length; i++) {
    const cur = rows[i];
    const step = cur.meter - prev.meter;
    const spanDays = Math.max(1, (cur.ts - prev.ts) / 86400000);

    if (step > 0 && step <= maxPerDay * spanDays) {
      totalSpan += step;
      totalLitres += cur.litres;
      prev = cur;
    } else if (step > maxPerDay * spanDays) {
      // Skip one-off high keying spikes (e.g. extra digit typo) if next reading returns near prev
      const next = rows[i + 1];
      const nextBackNearPrev = next && next.meter >= prev.meter && (next.meter - prev.meter) <= maxPerDay * Math.max(1, (next.ts - prev.ts) / 86400000);
      if (!nextBackNearPrev) {
        // Genuine meter replacement/jump — re-anchor baseline without counting the spike
        prev = cur;
      }
    } else if (step < 0) {
      // Negative drop — skip one-off low typo if next reading stays above prev, else re-anchor
      const next = rows[i + 1];
      const nextAbovePrev = next && next.meter >= prev.meter;
      if (!nextAbovePrev) prev = cur;
    }
  }

  return (totalSpan > 0 && totalLitres > 0) ? (totalLitres / totalSpan) : null;
}

async function ratesOverview(_user, query = {}) {
  const db = rawCoreDb();
  const { search = '', category = '', equipType = '', consBasis = '' } = query || {};

  const [rawFleetRates, portableRates, meteredFuelRows] = await Promise.all([
    safeAll(db, `
      SELECT r.*,
             a.id AS resolved_asset_id,
             COALESCE(a.code, a.ec_code) AS asset_code,
             a.registration AS asset_reg,
             COALESCE(r.category_name, a.type) AS category,
             a.brand, a.model_no, a.type AS asset_type,
             p.name AS current_site,
             f.total_litres, f.min_meter, f.max_meter, f.fills
        FROM core.fleet_rental_rates r
        LEFT JOIN core.assets a ON a.id = r.asset_id
        LEFT JOIN core.projects p ON p.id = a.current_project_id
        LEFT JOIN (
          SELECT asset_id,
                 COUNT(*)::int AS fills,
                 ROUND(SUM(COALESCE(litres, 0))::numeric, 1) AS total_litres,
                 MIN(CASE WHEN COALESCE(meter_reading, 0) > 0 THEN meter_reading ELSE NULL END) AS min_meter,
                 MAX(CASE WHEN COALESCE(meter_reading, 0) > 0 THEN meter_reading ELSE NULL END) AS max_meter
            FROM core.fuel_issues
           WHERE COALESCE(is_voided, FALSE) = FALSE
             AND COALESCE(voided, FALSE) = FALSE
             AND asset_id IS NOT NULL
           GROUP BY asset_id
        ) f ON f.asset_id = r.asset_id
       WHERE COALESCE(r.equip_type, 'FLEET') = 'FLEET'
       ORDER BY COALESCE(r.category_name, a.type) ASC, a.code ASC
    `),
    safeAll(db, `
      SELECT r.*,
             COALESCE(a.code, a.ec_code) AS asset_code,
             a.registration AS asset_reg,
             p.name AS current_site
        FROM core.fleet_rental_rates r
        LEFT JOIN core.assets a ON a.id = r.asset_id
        LEFT JOIN core.projects p ON p.id = a.current_project_id
       WHERE r.equip_type = 'PORTABLE'
       ORDER BY (r.asset_id IS NOT NULL) DESC, COALESCE(a.code, r.category_name) ASC, r.id ASC
    `),
    safeAll(db, `
      SELECT asset_id, meter_reading, litres, TO_CHAR(issue_date, 'YYYY-MM-DD') AS issue_date
        FROM core.fuel_issues
       WHERE COALESCE(is_voided, FALSE) = FALSE
         AND COALESCE(voided, FALSE) = FALSE
         AND asset_id IS NOT NULL
         AND COALESCE(meter_reading, 0) > 0
         AND COALESCE(litres, 0) > 0
       ORDER BY asset_id ASC, issue_date ASC, id ASC
    `),
  ]);

  const meteredByAsset = new Map();
  for (const mf of meteredFuelRows) {
    const aid = Number(mf.asset_id);
    if (!meteredByAsset.has(aid)) meteredByAsset.set(aid, []);
    meteredByAsset.get(aid).push(mf);
  }

  const fleetRates = rawFleetRates.map((r) => {
    const numOrNull = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
    const fuelConsEcon = numOrNull(r.fuel_cons_econ);
    const fuelConsTyp = numOrNull(r.fuel_cons_typ);
    const fuelConsHeavy = numOrNull(r.fuel_cons_heavy);
    const totalLitres = numOrNull(r.total_litres) || 0;
    const minMeter = numOrNull(r.min_meter);
    const maxMeter = numOrNull(r.max_meter);

    const inferredBasis = v2Engine.inferMeterType({ code: r.asset_code, category: r.category, type: r.asset_type }, r) === 'KM' ? 'km' : 'hr';
    const basis = (r.fuel_cons_basis === 'km' || r.rate_basis === 'KM')
      ? 'km'
      : (r.fuel_cons_basis === 'hr' ? 'hr' : inferredBasis);
    const dispUnit = basis === 'km' ? 'km/L' : 'L/hr';
    const effRateBasis = r.rate_basis === 'DAILY' || r.rate_basis === 'MONTHLY' || r.rate_basis === 'FLAT'
      ? r.rate_basis
      : (basis === 'km' ? 'KM' : 'HOURLY');
    const rateUnitLabel = effRateBasis === 'KM'
      ? 'Rs/km'
      : (effRateBasis === 'DAILY' ? 'Rs/day' : (effRateBasis === 'MONTHLY' ? 'Rs/mo' : 'Rs/hr'));

    const econDisp = v2Engine.toDisplayRate(fuelConsEcon, basis);
    const typDisp = v2Engine.toDisplayRate(fuelConsTyp, basis);
    const heavyDisp = v2Engine.toDisplayRate(fuelConsHeavy, basis);

    const measuredStorage = r.asset_id != null
      ? computeCoherentMeasuredBurn(meteredByAsset.get(Number(r.asset_id)), basis)
      : null;
    const measuredDisp = v2Engine.toDisplayRate(measuredStorage, basis);
    const verdict = v2Engine.classifyBand(measuredStorage, fuelConsEcon, fuelConsTyp, fuelConsHeavy);

    const effMinUnits = Number(r.min_bill_hours) > 0
      ? Number(r.min_bill_hours)
      : (effRateBasis === 'KM' ? 3000 : (effRateBasis === 'HOURLY' ? 120 : 0));

    const useKmCols =
      effRateBasis === 'KM'
      && String(r.rate_basis || '').toUpperCase() !== 'KM'
      && (Number(r.km_wet_cents) > 0 || Number(r.km_dry_cents) > 0);
    const outDry = useKmCols ? Number(r.km_dry_cents || 0) : numOrNull(r.dry_rate_cents);
    const outWet = useKmCols ? Number(r.km_wet_cents || 0) : numOrNull(r.wet_rate_cents);
    const outFw = useKmCols ? Number(r.km_fw_cents || 0) : numOrNull(r.fully_wet_rate_cents);
    const outRate = useKmCols ? Number(r.km_dry_cents || r.km_wet_cents || 0) : Number(r.rate_cents || 0);

    return {
      ...r,
      asset_id: r.asset_id != null ? Number(r.asset_id) : null,
      fuel_cons_econ: fuelConsEcon,
      fuel_cons_typ: fuelConsTyp,
      fuel_cons_heavy: fuelConsHeavy,
      total_litres: totalLitres,
      min_meter: minMeter,
      max_meter: maxMeter,
      fills: Number(r.fills || 0),
      cons_basis: basis,
      rate_basis: effRateBasis,
      rate_unit_label: rateUnitLabel,
      display_unit: dispUnit,
      rate_cents: outRate,
      dry_rate_cents: outDry,
      wet_rate_cents: outWet,
      fully_wet_rate_cents: outFw,
      min_bill_hours: effMinUnits,
      min_bill_units: effMinUnits,
      working_days_per_month: WORKING_DAYS_PER_MONTH,
      econ_display: econDisp != null ? Math.round(econDisp * 100) / 100 : null,
      typ_display: typDisp != null ? Math.round(typDisp * 100) / 100 : null,
      heavy_display: heavyDisp != null ? Math.round(heavyDisp * 100) / 100 : null,
      measured_display: measuredDisp != null ? Math.round(measuredDisp * 100) / 100 : null,
      verdict,
    };
  });

  const normalizedPortable = portableRates.map((p) => ({
    ...p,
    asset_id: p.asset_id != null ? Number(p.asset_id) : null,
    rate_cents: Number(p.rate_cents || 0),
    dry_rate_cents: p.dry_rate_cents != null ? Number(p.dry_rate_cents) : null,
    wet_rate_cents: p.wet_rate_cents != null ? Number(p.wet_rate_cents) : null,
    fully_wet_rate_cents: p.fully_wet_rate_cents != null ? Number(p.fully_wet_rate_cents) : null,
    port_dd_cents: p.port_dd_cents != null ? Number(p.port_dd_cents) : null,
    port_dw_cents: p.port_dw_cents != null ? Number(p.port_dw_cents) : null,
  }));

  let filteredFleet = fleetRates;
  if (consBasis && ['hr', 'km'].includes(String(consBasis).toLowerCase())) {
    const wantedCons = String(consBasis).toLowerCase();
    filteredFleet = filteredFleet.filter((r) => r.cons_basis === wantedCons);
  }
  if (search) {
    const q = v2Engine.squashCode(search);
    filteredFleet = filteredFleet.filter((r) =>
      v2Engine.squashCode(r.asset_code).includes(q)
      || v2Engine.squashCode(r.asset_reg).includes(q)
      || String(r.category || '').toUpperCase().includes(q)
      || String(r.brand || '').toUpperCase().includes(q)
      || String(r.model_no || '').toUpperCase().includes(q)
      || String(r.source_label || '').toUpperCase().includes(q)
    );
  }
  if (category) {
    filteredFleet = filteredFleet.filter((r) => String(r.category || '').toLowerCase() === String(category).toLowerCase());
  }

  const machineryHr = filteredFleet.filter((r) => r.cons_basis === 'hr');
  const vehiclesKm = filteredFleet.filter((r) => r.cons_basis === 'km');
  const categories = [...new Set(fleetRates.map((r) => r.category).filter(Boolean))].sort();
  const categoriesHr = [...new Set(fleetRates.filter((r) => r.cons_basis === 'hr').map((r) => r.category).filter(Boolean))].sort();
  const categoriesKm = [...new Set(fleetRates.filter((r) => r.cons_basis === 'km').map((r) => r.category).filter(Boolean))].sort();

  return {
    total: fleetRates.length + normalizedPortable.length,
    rates: filteredFleet,
    fleet: equipType === 'PORTABLE' ? [] : filteredFleet,
    machinery_hr: equipType === 'PORTABLE' ? [] : machineryHr,
    vehicles_km: equipType === 'PORTABLE' ? [] : vehiclesKm,
    portable: equipType === 'FLEET' ? [] : normalizedPortable,
    categories,
    categories_hr: categoriesHr,
    categories_km: categoriesKm,
    summary: {
      totalFleetRates: fleetRates.length,
      machineryHrCount: fleetRates.filter((r) => r.cons_basis === 'hr').length,
      vehiclesKmCount: fleetRates.filter((r) => r.cons_basis === 'km').length,
      hourlyRateCount: fleetRates.filter((r) => r.rate_basis === 'HOURLY').length,
      kmRateCount: fleetRates.filter((r) => r.rate_basis === 'KM').length,
      withConsumptionBands: fleetRates.filter((r) => Number(r.fuel_cons_typ || 0) > 0).length,
      totalPortableClasses: normalizedPortable.length,
    },
  };
}

async function ratesUnrated(_user) {
  const db = rawCoreDb();
  const cutoff60 = siteSummaryPg.addIsoDays(siteSummaryPg.todaySlst(), -60);

  const [rawCandidates, tankRows, projectRows, fuelRows, rawRates] = await Promise.all([
    safeAll(db, `
      SELECT a.*, p.name AS current_site_name, p.code AS current_site_code
        FROM core.assets a
        LEFT JOIN core.projects p ON p.id = a.current_project_id
       WHERE COALESCE(a.ownership, 'OWNED') = 'OWNED'
         AND COALESCE(a.in_register, 1) = 1
         AND LOWER(COALESCE(a.status, 'active')) NOT IN ('decommissioned', 'disposed', 'scrapped')
         AND NOT EXISTS (SELECT 1 FROM core.fleet_rental_rates r WHERE r.asset_id = a.id)
       ORDER BY a.code ASC
    `),
    safeAll(db, 'SELECT id, project_id FROM core.fuel_tanks'),
    safeAll(db, 'SELECT id, code, name FROM core.projects'),
    safeAll(db, `
      SELECT id, asset_id, litres,
             TO_CHAR(issue_date, 'YYYY-MM-DD') AS issue_date,
             source_tank_id, bulk_tank_id, target_project_id, project_id, source_project_id
        FROM core.fuel_issues
       WHERE COALESCE(is_voided, FALSE) = FALSE
         AND COALESCE(voided, FALSE) = FALSE
         AND asset_id IS NOT NULL
         AND COALESCE(is_direct_billed, FALSE) = FALSE
       ORDER BY issue_date DESC, id DESC
    `),
    safeAll(db, `
      SELECT r.*, COALESCE(NULLIF(TRIM(r.category_name), ''), NULLIF(TRIM(a.type), '')) AS cat_label
        FROM core.fleet_rental_rates r
        LEFT JOIN core.assets a ON a.id = r.asset_id
       ORDER BY r.updated_at DESC, r.id DESC
    `),
  ]);

  const candidates = rawCandidates.filter((a) => !siteSummaryPg.isNonMachineFuelRow({}, a));
  const tankProjMap = new Map(tankRows.map((t) => [String(t.id), t.project_id != null ? Number(t.project_id) : null]));
  const projectNames = new Map(projectRows.map((p) => [Number(p.id), p.name || p.code]));

  const fuelByAsset = new Map();
  for (const fi of fuelRows) {
    const aid = Number(fi.asset_id);
    const day = siteSummaryPg.slstDate10(fi.issue_date);
    const litres = Number(fi.litres || 0);
    const cur = fuelByAsset.get(aid) || {
      totalSlips: 0, totalLitres: 0, recentSlips: 0, recentLitres: 0, lastFuelDate: null, lastSiteName: null,
    };
    cur.totalSlips++;
    cur.totalLitres += litres;
    if (day && day >= cutoff60) {
      cur.recentSlips++;
      cur.recentLitres += litres;
    }
    if (!cur.lastFuelDate && day) {
      cur.lastFuelDate = day;
      const pid = siteSummaryPg.resolveIssueProjectId(fi, tankProjMap);
      cur.lastSiteName = pid != null ? (projectNames.get(Number(pid)) || null) : null;
    }
    fuelByAsset.set(aid, cur);
  }

  const unrated = candidates.map((a) => {
    const aid = Number(a.id);
    const f = fuelByAsset.get(aid) || {
      totalSlips: 0, totalLitres: 0, recentSlips: 0, recentLitres: 0, lastFuelDate: null, lastSiteName: a.current_site_name || null,
    };
    return {
      asset_id: aid,
      id: aid,
      asset_code: a.code || a.ec_code || a.registration,
      code: a.code || a.ec_code || a.registration,
      registration: a.registration || null,
      brand: a.brand || null,
      type: a.type || null,
      model_no: a.model_no || null,
      meter_type: a.meter_type || null,
      current_site_name: f.lastSiteName || a.current_site_name || null,
      last_fuel_date: f.lastFuelDate,
      recent_slips: f.recentSlips,
      recent_litres: Math.round(f.recentLitres * 10) / 10,
      total_slips: f.totalSlips,
      total_litres: Math.round(f.totalLitres * 10) / 10,
    };
  }).sort((a, b) => {
    if (b.recent_litres !== a.recent_litres) return b.recent_litres - a.recent_litres;
    if (b.total_litres !== a.total_litres) return b.total_litres - a.total_litres;
    return String(a.asset_code || '').localeCompare(String(b.asset_code || ''));
  });

  const catBuckets = new Map();
  for (const r of rawRates) {
    if (!r.cat_label) continue;
    const eq = String(r.equip_type || 'FLEET').toUpperCase();
    const rb = String(r.rate_basis || 'HOURLY').toUpperCase();
    const key = `${r.cat_label}||${rb}||${eq}`;
    if (!catBuckets.has(key)) catBuckets.set(key, []);
    catBuckets.get(key).push(r);
  }

  const templates = [];
  for (const [, rows] of catBuckets.entries()) {
    const tupleCounts = new Map();
    for (const r of rows) {
      const tupleKey = `${r.dry_rate_cents || 0}|${r.wet_rate_cents || 0}|${r.fully_wet_rate_cents || 0}`;
      const prev = tupleCounts.get(tupleKey);
      const hasDistinctFw = Number(r.wet_rate_cents || 0) > 0 && Number(r.fully_wet_rate_cents || 0) > Number(r.wet_rate_cents || 0);
      tupleCounts.set(tupleKey, {
        count: (prev ? prev.count : 0) + 1,
        hasDistinctFw: (prev && prev.hasDistinctFw) || hasDistinctFw,
        row: prev ? prev.row : r,
      });
    }
    let bestRow = rows[0];
    let bestDistinct = false;
    let bestScore = -1;
    for (const entry of tupleCounts.values()) {
      if ((entry.hasDistinctFw && !bestDistinct) || (entry.hasDistinctFw === bestDistinct && entry.count > bestScore)) {
        bestDistinct = entry.hasDistinctFw;
        bestScore = entry.count;
        bestRow = entry.row;
      }
    }
    templates.push({
      template_rate_id: bestRow.id,
      category: bestRow.cat_label,
      rate_basis: bestRow.rate_basis || 'HOURLY',
      equip_type: String(bestRow.equip_type || 'FLEET').toUpperCase(),
      dry_rate_cents: Number(bestRow.dry_rate_cents ?? bestRow.rate_cents ?? 0),
      wet_rate_cents: Number(bestRow.wet_rate_cents ?? 0),
      fully_wet_rate_cents: Number(bestRow.fully_wet_rate_cents ?? 0),
      fuel_cons_basis: bestRow.fuel_cons_basis || (bestRow.rate_basis === 'KM' ? 'km' : 'hr'),
      fuel_cons_typ: bestRow.fuel_cons_typ != null ? Number(bestRow.fuel_cons_typ) : null,
      min_bill_hours: Number(bestRow.min_bill_hours ?? 0),
      count: rows.length,
    });
  }
  templates.sort((a, b) => (b.count - a.count) || String(a.category).localeCompare(String(b.category)));

  return {
    unrated,
    recentFueledCount: unrated.filter((u) => u.recent_litres > 0).length,
    totalUnratedCount: unrated.length,
    templates,
    count: unrated.length,
    assets: unrated,
  };
}

async function saveRate(_user, body = {}) {
  const db = rawCoreDb();
  const {
    id, assetId: reqAssetId, asset_id, assetCode, categoryName, category_name,
    rateBasis, rate_basis, rateCents, rate_cents,
    dryRateCents, wetRateCents, fullyWetRateCents, minBillHours = null,
    defaultBasis = 'DRY_WITH_DRIVER', equipType = 'FLEET',
    portDdCents, portDwCents, sourceLabel,
    econDisplay, typDisplay, heavyDisplay, fuelConsBasis, note,
  } = body || {};

  let resolvedAssetId = (reqAssetId || asset_id) ? Number(reqAssetId || asset_id) : null;
  let resolvedCat = categoryName || category_name || null;
  let resolvedAsset = null;
  if (!resolvedAssetId && assetCode && String(equipType).toUpperCase() !== 'PORTABLE') {
    resolvedAsset = await plansPg.resolveAssetPg(db, assetCode);
    if (resolvedAsset) {
      resolvedAssetId = Number(resolvedAsset.id);
      if (!resolvedCat) resolvedCat = resolvedAsset.category || resolvedAsset.type || null;
    }
  } else if (resolvedAssetId) {
    resolvedAsset = await safeGet(db, 'SELECT * FROM core.assets WHERE id = $1', [resolvedAssetId]);
  }

  const reqBasisNorm = (rateBasis || rate_basis) ? plansPg.normalizeRateBasis(rateBasis || rate_basis) : null;
  const reqConsBasis = fuelConsBasis && ['hr', 'km'].includes(String(fuelConsBasis).toLowerCase())
    ? String(fuelConsBasis).toLowerCase()
    : null;

  let basis = reqConsBasis;
  if (!basis) {
    if (reqBasisNorm === 'KM') basis = 'km';
    else if (reqBasisNorm === 'HOURLY') basis = 'hr';
    else if (resolvedAsset) basis = v2Engine.inferMeterType(resolvedAsset, null) === 'KM' ? 'km' : 'hr';
    else basis = 'hr';
  }

  let normBasis = reqBasisNorm || (basis === 'km' ? 'KM' : 'HOURLY');
  if (reqConsBasis === 'km' && (!reqBasisNorm || reqBasisNorm === 'HOURLY')) normBasis = 'KM';
  if (reqConsBasis === 'hr' && (!reqBasisNorm || reqBasisNorm === 'KM')) normBasis = 'HOURLY';

  const normEqType = String(equipType || 'FLEET').toUpperCase() === 'PORTABLE' ? 'PORTABLE' : 'FLEET';
  if (normEqType === 'PORTABLE' && !reqBasisNorm) normBasis = 'DAILY';
  const normDefBasis = plansPg.normalizeAllocBasis(defaultBasis, 'DRY');
  const effMinBillHours = (minBillHours != null && minBillHours !== '' && Number(minBillHours) > 0)
    ? Number(minBillHours)
    : plansPg.resolveDefaultMinUnits(normBasis);

  let rateId = id || null;
  if (!rateId && resolvedAssetId) {
    const existingForAsset = await safeGet(db, 'SELECT id FROM core.fleet_rental_rates WHERE asset_id = $1 ORDER BY updated_at DESC, id ASC LIMIT 1', [resolvedAssetId]);
    rateId = existingForAsset ? existingForAsset.id : `rate-asset-${resolvedAssetId}`;
  } else if (!rateId) {
    rateId = `rate-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
  }

  const parseOptCents = (v) => (v != null && v !== '' && Number.isFinite(Number(v)) ? Math.round(Number(v)) : null);
  const econVal = econDisplay != null && econDisplay !== '' ? v2Engine.fromDisplayRate(Number(econDisplay), basis) : null;
  const typVal = typDisplay != null && typDisplay !== '' ? v2Engine.fromDisplayRate(Number(typDisplay), basis) : null;
  const heavyVal = heavyDisplay != null && heavyDisplay !== '' ? v2Engine.fromDisplayRate(Number(heavyDisplay), basis) : null;

  const dryC = parseOptCents(dryRateCents) ?? parseOptCents(portDdCents);
  const wetC = parseOptCents(wetRateCents) ?? parseOptCents(portDwCents);
  const fwC = parseOptCents(fullyWetRateCents);
  const baseC = parseOptCents(rateCents ?? rate_cents) ?? (dryC != null ? dryC : 0);

  if ((dryC != null && dryC < 0) || (wetC != null && wetC < 0) || (fwC != null && fwC < 0)) {
    throw Object.assign(new Error('Rate amounts cannot be negative'), { status: 400 });
  }

  const hrD = normBasis === 'HOURLY' ? dryC : null;
  const hrW = normBasis === 'HOURLY' ? wetC : null;
  const hrFw = normBasis === 'HOURLY' ? fwC : null;
  const kmD = normBasis === 'KM' ? dryC : null;
  const kmW = normBasis === 'KM' ? wetC : null;
  const kmFw = normBasis === 'KM' ? fwC : null;
  const dyD = normBasis === 'DAILY' ? dryC : null;
  const dyW = normBasis === 'DAILY' ? wetC : null;
  const dyFw = normBasis === 'DAILY' ? fwC : null;

  await db.withTransaction(async (txDb) => {
    if (resolvedAssetId && normEqType !== 'PORTABLE') {
      await txDb.run('DELETE FROM core.fleet_rental_rates WHERE asset_id = $1 AND id != $2', [resolvedAssetId, rateId]);
    }
    await txDb.run(`
      INSERT INTO core.fleet_rental_rates (
        id, asset_id, category_name, rate_basis, rate_cents,
        dry_rate_cents, wet_rate_cents, fully_wet_rate_cents, min_bill_hours,
        equip_type, default_basis, port_dd_cents, port_dw_cents, source_label,
        fuel_cons_econ, fuel_cons_typ, fuel_cons_heavy, fuel_cons_basis, note,
        hr_dry_cents, hr_wet_cents, hr_fw_cents,
        dy_dry_cents, dy_wet_cents, dy_fw_cents,
        km_dry_cents, km_wet_cents, km_fw_cents, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
        $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, NOW()
      )
      ON CONFLICT (id) DO UPDATE SET
        category_name = COALESCE(EXCLUDED.category_name, core.fleet_rental_rates.category_name),
        rate_basis = EXCLUDED.rate_basis,
        rate_cents = COALESCE(EXCLUDED.rate_cents, core.fleet_rental_rates.rate_cents),
        dry_rate_cents = COALESCE(EXCLUDED.dry_rate_cents, core.fleet_rental_rates.dry_rate_cents),
        wet_rate_cents = COALESCE(EXCLUDED.wet_rate_cents, core.fleet_rental_rates.wet_rate_cents),
        fully_wet_rate_cents = COALESCE(EXCLUDED.fully_wet_rate_cents, core.fleet_rental_rates.fully_wet_rate_cents),
        min_bill_hours = COALESCE(EXCLUDED.min_bill_hours, core.fleet_rental_rates.min_bill_hours),
        equip_type = COALESCE(EXCLUDED.equip_type, core.fleet_rental_rates.equip_type),
        default_basis = COALESCE(EXCLUDED.default_basis, core.fleet_rental_rates.default_basis),
        port_dd_cents = COALESCE(EXCLUDED.port_dd_cents, core.fleet_rental_rates.port_dd_cents),
        port_dw_cents = COALESCE(EXCLUDED.port_dw_cents, core.fleet_rental_rates.port_dw_cents),
        source_label = COALESCE(EXCLUDED.source_label, core.fleet_rental_rates.source_label),
        fuel_cons_econ = COALESCE(EXCLUDED.fuel_cons_econ, core.fleet_rental_rates.fuel_cons_econ),
        fuel_cons_typ = COALESCE(EXCLUDED.fuel_cons_typ, core.fleet_rental_rates.fuel_cons_typ),
        fuel_cons_heavy = COALESCE(EXCLUDED.fuel_cons_heavy, core.fleet_rental_rates.fuel_cons_heavy),
        fuel_cons_basis = EXCLUDED.fuel_cons_basis,
        note = COALESCE(EXCLUDED.note, core.fleet_rental_rates.note),
        hr_dry_cents = COALESCE(EXCLUDED.hr_dry_cents, core.fleet_rental_rates.hr_dry_cents),
        hr_wet_cents = COALESCE(EXCLUDED.hr_wet_cents, core.fleet_rental_rates.hr_wet_cents),
        hr_fw_cents = COALESCE(EXCLUDED.hr_fw_cents, core.fleet_rental_rates.hr_fw_cents),
        dy_dry_cents = COALESCE(EXCLUDED.dy_dry_cents, core.fleet_rental_rates.dy_dry_cents),
        dy_wet_cents = COALESCE(EXCLUDED.dy_wet_cents, core.fleet_rental_rates.dy_wet_cents),
        dy_fw_cents = COALESCE(EXCLUDED.dy_fw_cents, core.fleet_rental_rates.dy_fw_cents),
        km_dry_cents = COALESCE(EXCLUDED.km_dry_cents, core.fleet_rental_rates.km_dry_cents),
        km_wet_cents = COALESCE(EXCLUDED.km_wet_cents, core.fleet_rental_rates.km_wet_cents),
        km_fw_cents = COALESCE(EXCLUDED.km_fw_cents, core.fleet_rental_rates.km_fw_cents),
        updated_at = NOW()
    `, [
      rateId, resolvedAssetId, resolvedCat, normBasis, baseC,
      dryC, wetC, fwC, effMinBillHours,
      normEqType, normDefBasis,
      parseOptCents(portDdCents) ?? (normEqType === 'PORTABLE' ? dryC : null),
      parseOptCents(portDwCents) ?? (normEqType === 'PORTABLE' ? wetC : null),
      sourceLabel || null,
      econVal, typVal, heavyVal, basis, note || null,
      hrD, hrW, hrFw, dyD, dyW, dyFw, kmD, kmW, kmFw,
    ]);
  });

  return { id: rateId, rateBasis: normBasis, fuelConsBasis: basis, success: true };
}

async function assignRateTemplate(_user, body = {}) {
  const db = rawCoreDb();
  const {
    assetId,
    templateRateId = null,
    categoryName = null,
    overrideDryCents = null,
    overrideWetCents = null,
    overrideFwCents = null,
  } = body || {};
  if (!assetId) throw Object.assign(new Error('assetId is required'), { status: 400 });
  const asset = await safeGet(db, 'SELECT * FROM core.assets WHERE id = $1', [Number(assetId)]);
  if (!asset) throw Object.assign(new Error('Asset not found'), { status: 404 });

  let template = templateRateId
    ? await safeGet(db, 'SELECT * FROM core.fleet_rental_rates WHERE id = $1', [String(templateRateId)])
    : null;
  if (!template && categoryName) {
    template = await safeGet(db, `
      SELECT r.*
        FROM core.fleet_rental_rates r
        LEFT JOIN core.assets a ON a.id = r.asset_id
       WHERE LOWER(COALESCE(r.category_name, a.type, '')) = LOWER($1)
       ORDER BY r.updated_at DESC, r.id DESC
       LIMIT 1
    `, [String(categoryName).trim()]);
  }
  if (!template) throw Object.assign(new Error('Rate template not found'), { status: 404 });

  const normBasis = plansPg.normalizeRateBasis(template.rate_basis || 'HOURLY');
  const normEqType = String(template.equip_type || 'FLEET').toUpperCase() === 'PORTABLE' ? 'PORTABLE' : 'FLEET';
  const fuelBasis = template.fuel_cons_basis || (normBasis === 'KM' ? 'km' : 'hr');
  const catLabel = String(categoryName || template.category_name || asset.type || '').trim() || null;

  const dryC = overrideDryCents != null && overrideDryCents !== '' && Number.isFinite(Number(overrideDryCents))
    ? Math.round(Number(overrideDryCents))
    : (template.dry_rate_cents != null ? Number(template.dry_rate_cents) : (template.rate_cents != null ? Number(template.rate_cents) : null));
  const wetC = overrideWetCents != null && overrideWetCents !== '' && Number.isFinite(Number(overrideWetCents))
    ? Math.round(Number(overrideWetCents))
    : (template.wet_rate_cents != null ? Number(template.wet_rate_cents) : null);
  const fwC = overrideFwCents != null && overrideFwCents !== '' && Number.isFinite(Number(overrideFwCents))
    ? Math.round(Number(overrideFwCents))
    : (template.fully_wet_rate_cents != null ? Number(template.fully_wet_rate_cents) : null);
  const baseC = dryC != null ? dryC : (Number(template.rate_cents || wetC || 0));
  const rateId = `rate-asset-${asset.id}`;

  await db.withTransaction(async (txDb) => {
    await txDb.run('DELETE FROM core.fleet_rental_rates WHERE asset_id = $1', [asset.id]);
    await txDb.run(`
      INSERT INTO core.fleet_rental_rates (
        id, asset_id, category_name, rate_basis, rate_cents,
        dry_rate_cents, wet_rate_cents, fully_wet_rate_cents, min_bill_hours,
        equip_type, default_basis, port_dd_cents, port_dw_cents, source_label,
        fuel_cons_econ, fuel_cons_typ, fuel_cons_heavy, fuel_cons_basis, note,
        hr_dry_cents, hr_wet_cents, hr_fw_cents,
        dy_dry_cents, dy_wet_cents, dy_fw_cents,
        km_dry_cents, km_wet_cents, km_fw_cents, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14,
        $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, NOW()
      )
    `, [
      rateId, Number(asset.id), catLabel, normBasis, baseC,
      dryC, wetC, fwC, template.min_bill_hours ?? plansPg.resolveDefaultMinUnits(normBasis),
      normEqType, template.default_basis || 'WET',
      normEqType === 'PORTABLE' ? (dryC ?? template.port_dd_cents) : template.port_dd_cents,
      normEqType === 'PORTABLE' ? (wetC ?? template.port_dw_cents) : template.port_dw_cents,
      template.source_label || `${catLabel || 'Template'} rate`,
      template.fuel_cons_econ, template.fuel_cons_typ, template.fuel_cons_heavy, fuelBasis,
      `Assigned from template ${template.id}`,
      normBasis === 'HOURLY' ? dryC : template.hr_dry_cents,
      normBasis === 'HOURLY' ? wetC : template.hr_wet_cents,
      normBasis === 'HOURLY' ? fwC : template.hr_fw_cents,
      normBasis === 'DAILY' ? dryC : template.dy_dry_cents,
      normBasis === 'DAILY' ? wetC : template.dy_wet_cents,
      normBasis === 'DAILY' ? fwC : template.dy_fw_cents,
      normBasis === 'KM' ? dryC : template.km_dry_cents,
      normBasis === 'KM' ? wetC : template.km_wet_cents,
      normBasis === 'KM' ? fwC : template.km_fw_cents,
    ]);

    const curType = String(asset.type || '').trim();
    const nextMeter = normBasis === 'KM' || fuelBasis === 'km' ? 'KM' : 'HOURS';
    if (catLabel && (!curType || curType === 'Other Asset' || curType === 'Quick Added')) {
      await txDb.run('UPDATE core.assets SET type = $1, meter_type = $2, updated_at = NOW() WHERE id = $3', [catLabel, nextMeter, asset.id]);
    } else {
      await txDb.run('UPDATE core.assets SET meter_type = $1, updated_at = NOW() WHERE id = $2', [nextMeter, asset.id]);
    }
  });

  return {
    ok: true,
    id: rateId,
    assetId: Number(asset.id),
    assetCode: asset.code,
    categoryName: catLabel,
    rateBasis: normBasis,
  };
}

async function markAssetHired(_user, body = {}) {
  const db = rawCoreDb();
  const { assetId, flagDirectBilledFuel = true, reason = 'Hired / outside-billed vehicle' } = body || {};
  if (!assetId) throw Object.assign(new Error('assetId is required'), { status: 400 });
  const asset = await safeGet(db, 'SELECT * FROM core.assets WHERE id = $1', [Number(assetId)]);
  if (!asset) throw Object.assign(new Error('Asset not found'), { status: 404 });

  const cleanReason = String(reason || 'Hired / outside-billed vehicle').trim();
  const [tankRows, lockRows] = await Promise.all([
    safeAll(db, 'SELECT id, project_id FROM core.fuel_tanks'),
    safeAll(db, 'SELECT period_key, COALESCE(project_id, 0)::int AS project_id FROM core.fleet_billing_period_locks'),
  ]);
  const tankProjMap = new Map(tankRows.map((t) => [String(t.id), t.project_id != null ? Number(t.project_id) : null]));
  const isLocked = (pk, pid) => lockRows.some((l) => l.period_key === pk && (l.project_id === 0 || l.project_id === Number(pid || 0)));

  let draftsVoided = 0;
  let skippedLockedDrafts = 0;
  let fuelFlagged = 0;
  let skippedLockedFuel = 0;

  await db.withTransaction(async (txDb) => {
    const curNote = String(asset.notes || '').trim();
    const tag = `[outside-billed: ${cleanReason}]`;
    const nextNote = curNote.includes('outside-billed') ? curNote : (curNote ? `${curNote} | ${tag}` : tag);

    await txDb.run(
      "UPDATE core.assets SET ownership = 'HIRED', in_register = 0, notes = $1, updated_at = NOW() WHERE id = $2",
      [nextNote, asset.id]
    );
    await txDb.run('DELETE FROM core.fleet_rental_rates WHERE asset_id = $1', [asset.id]);
    await txDb.run('UPDATE core.fleet_vehicle_allocations SET active = FALSE, updated_at = NOW() WHERE asset_id = $1 AND COALESCE(locked, FALSE) = FALSE', [asset.id]);
    await txDb.run('UPDATE core.fleet_asset_assignments SET end_date = $1::date, updated_at = NOW() WHERE asset_id = $2 AND end_date IS NULL', [siteSummaryPg.todaySlst(), asset.id]);

    const txLocks = await txDb.all('SELECT period_key, COALESCE(project_id, 0)::int AS project_id FROM core.fleet_billing_period_locks');
    const isTxLocked = (pk, pid) => txLocks.some((l) => l.period_key === pk && (l.project_id === 0 || l.project_id === Number(pid || 0)));

    const draftBills = await txDb.all("SELECT id, period_key, project_id, notes FROM core.fleet_bills WHERE asset_id = $1 AND status = 'DRAFT' ORDER BY id ASC FOR UPDATE", [asset.id]);
    for (const b of draftBills) {
      if (isTxLocked(b.period_key, b.project_id)) {
        skippedLockedDrafts++;
        continue;
      }
      const nextBillNote = b.notes ? `${b.notes} | Voided (marked HIRED)` : 'Voided (marked HIRED)';
      await txDb.run("UPDATE core.fleet_bills SET status = 'VOID', notes = $1, updated_at = NOW() WHERE id = $2", [nextBillNote, b.id]);
      draftsVoided++;
    }

    if (flagDirectBilledFuel) {
      const assetIssues = await txDb.all(`
        SELECT id, TO_CHAR(issue_date, 'YYYY-MM-DD') AS issue_date,
               project_id, target_project_id, source_project_id, source_tank_id, bulk_tank_id
          FROM core.fuel_issues
         WHERE COALESCE(is_voided, FALSE) = FALSE
           AND asset_id = $1
           AND COALESCE(is_direct_billed, FALSE) = FALSE
      `, [asset.id]);
      for (const fi of assetIssues) {
        const day = siteSummaryPg.slstDate10(fi.issue_date);
        const pk = day ? day.slice(0, 7) : null;
        const pid = siteSummaryPg.resolveIssueProjectId(fi, tankProjMap) || 0;
        if (pk && isLocked(pk, pid)) {
          skippedLockedFuel++;
          continue;
        }
        await txDb.run('UPDATE core.fuel_issues SET is_direct_billed = TRUE WHERE id = $1', [fi.id]);
        fuelFlagged++;
      }
    }
  });

  return {
    ok: true,
    assetId: Number(asset.id),
    assetCode: asset.code,
    draftsVoided,
    skippedLockedDrafts,
    fuelFlagged,
    skippedLockedFuel,
  };
}

// ---------------------------------------------------------------------------
// 4. Site Allocator Console (Tab 3)
// ---------------------------------------------------------------------------

async function listAllocations(_user, query = {}) {
  const db = rawCoreDb();
  const {
    month, monthFrom, monthTo, dateFrom, dateTo, currentOnly,
    projectId, project_id, assetId, asset_id, assetCode, basis, origin, groupByRange = '1',
  } = query || {};
  const curMonth = siteSummaryPg.currentMonthKey();

  const conditions = ['COALESCE(va.active, TRUE) = TRUE'];
  const params = [];
  const addP = (v) => { params.push(v); return `$${params.length}`; };

  if (month) conditions.push(`va.month = ${addP(String(month).slice(0, 7))}`);
  if (monthFrom && !dateFrom) conditions.push(`COALESCE(va.month_to, va.month) >= ${addP(String(monthFrom).slice(0, 7))}`);
  if (monthTo && !dateTo) conditions.push(`COALESCE(va.month_from, va.month) <= ${addP(String(monthTo).slice(0, 7))}`);
  if (currentOnly === '1' || currentOnly === 'true') {
    conditions.push(`(COALESCE(va.is_current, FALSE) = TRUE OR va.month = ${addP(curMonth)})`);
  }
  const pid = projectId || project_id;
  if (pid && String(pid).toUpperCase() !== 'ALL' && /^\d+$/.test(String(pid))) {
    conditions.push(`va.project_id = ${addP(Number(pid))}`);
  }
  const aid = assetId || asset_id;
  if (aid && /^\d+$/.test(String(aid))) {
    conditions.push(`va.asset_id = ${addP(Number(aid))}`);
  }
  if (assetCode) {
    const p = addP(`%${String(assetCode).trim()}%`);
    conditions.push(`(COALESCE(va.vehicle_no, '') ILIKE ${p} OR COALESCE(a.code, a.ec_code, '') ILIKE ${p} OR COALESCE(a.registration, '') ILIKE ${p})`);
  }
  if (basis && basis !== 'ALL') {
    conditions.push(`UPPER(COALESCE(va.basis, '')) = UPPER(${addP(String(basis))})`);
  }
  if (origin && origin !== 'ALL') {
    conditions.push(`UPPER(COALESCE(va.origin, 'MANUAL')) = UPPER(${addP(String(origin))})`);
  }

  const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const rawRows = await safeAll(db, `
    SELECT va.*,
           COALESCE(p.name, va.site_name) AS project_name,
           p.code AS project_code,
           COALESCE(a.code, a.ec_code, va.vehicle_no) AS asset_code,
           COALESCE(a.type, va.machine_type) AS asset_type,
           COALESCE(a.ownership, 'OWNED') AS ownership,
           a.registration,
           a.brand,
           a.model_no,
           COALESCE(va.origin, 'MANUAL') AS origin,
           CASE WHEN COALESCE(va.locked, FALSE) THEN 1 ELSE 0 END AS locked,
           CASE WHEN COALESCE(va.is_current, FALSE) THEN 1 ELSE 0 END AS is_current_int,
           COALESCE(va.basis, 'DRY_WITH_DRIVER') AS assigned_basis,
           COALESCE(va.month_from, va.month) AS eff_month_from,
           COALESCE(va.month_to, va.month) AS eff_month_to,
           COALESCE(va.driver_name,
             (SELECT fa.driver_name FROM core.fleet_asset_assignments fa
               WHERE fa.asset_id = va.asset_id AND fa.project_id = va.project_id
               ORDER BY fa.start_date DESC LIMIT 1)
           ) AS resolved_driver_name
      FROM core.fleet_vehicle_allocations va
      LEFT JOIN core.projects p ON p.id = va.project_id
      LEFT JOIN core.assets a ON a.id = va.asset_id
      ${whereClause}
     ORDER BY COALESCE(va.is_current, FALSE) DESC, COALESCE(va.date_from, COALESCE(va.month, '') || '-01') DESC, va.site_name ASC, va.vehicle_no ASC
     LIMIT 800
  `, params);

  let rows = rawRows.map((r) => {
    const isCur = Boolean(r.is_current);
    const mFrom = r.eff_month_from || r.month || null;
    const mTo = r.eff_month_to || r.month || null;
    const dFrom = r.date_from || (mFrom && /^\d{4}-\d{2}$/.test(mFrom) ? `${mFrom}-01` : null);
    const dTo = isCur ? null : (r.date_to || (mTo ? lastDayOfMonth(mTo) : null));
    return {
      ...r,
      asset_id: r.asset_id != null ? Number(r.asset_id) : null,
      project_id: r.project_id != null ? Number(r.project_id) : null,
      is_current: isCur ? 1 : 0,
      locked: Number(r.locked || 0),
      month_from: mFrom,
      month_to: mTo,
      date_from: dFrom,
      date_to: dTo,
      driver_name: r.resolved_driver_name || r.driver_name || null,
    };
  });

  if (dateFrom) {
    const df = String(dateFrom).slice(0, 10);
    rows = rows.filter((r) => r.is_current || !r.date_to || r.date_to >= df);
  }
  if (dateTo) {
    const dt = String(dateTo).slice(0, 10);
    rows = rows.filter((r) => !r.date_from || r.date_from <= dt);
  }

  if (groupByRange !== '0') {
    const seen = new Set();
    const deduped = [];
    for (const r of rows) {
      const rangeKey = [
        r.asset_id || r.vehicle_no,
        r.project_id || r.site_name,
        r.date_from || r.month_from || r.month,
        r.is_current ? 'CURRENT' : (r.date_to || r.month_to || r.month),
        r.assigned_basis,
        r.origin || 'MANUAL',
      ].join('|');
      if (seen.has(rangeKey)) continue;
      seen.add(rangeKey);
      deduped.push(r);
    }
    rows = deduped;
  }

  return { allocations: rows, currentMonth: curMonth, today: siteSummaryPg.todaySlst() };
}

async function createAllocation(user, body = {}) {
  const db = rawCoreDb();
  const {
    assetId: reqAssetId, asset_id, assetCode, projectId, project_id, siteName,
    month, monthFrom, monthTo, dateFrom, dateTo, isCurrent,
    assignedBasis = 'DRY_WITH_DRIVER', billing_type, driverName, startDate, endDate, notes, note, locked = false,
  } = body || {};

  const effAssetId = reqAssetId || asset_id;
  const effProjectId = projectId || project_id;
  if ((!effAssetId && !assetCode) || (!effProjectId && !siteName)) {
    throw Object.assign(new Error('Vehicle (from Assets) and Project/Site are required'), { status: 400 });
  }

  const asset = (effAssetId ? await safeGet(db, 'SELECT * FROM core.assets WHERE id = $1', [Number(effAssetId)]) : null)
    || await plansPg.resolveAssetPg(db, assetCode);
  if (!asset && !assetCode) throw Object.assign(new Error('Valid vehicle code from Assets is required'), { status: 400 });

  const proj = effProjectId ? await safeGet(db, 'SELECT * FROM core.projects WHERE id = $1', [Number(effProjectId)]) : null;
  if (effProjectId && !proj) throw Object.assign(new Error('Selected project not found'), { status: 404 });

  const curMonth = siteSummaryPg.currentMonthKey();
  const todayDay = siteSummaryPg.todaySlst();
  const rawFromDate = dateFrom || startDate;
  const rawToDate = dateTo || endDate;

  let effDateFrom = rawFromDate ? siteSummaryPg.slstDate10(rawFromDate) : null;
  if (rawFromDate && !effDateFrom) throw Object.assign(new Error('From date must be a valid YYYY-MM-DD date'), { status: 400 });
  if (!effDateFrom) {
    const mf = String(monthFrom || month || '').trim().slice(0, 7);
    effDateFrom = /^\d{4}-\d{2}$/.test(mf) ? `${mf}-01` : todayDay;
  }

  let effDateTo = null;
  if (rawToDate !== undefined && rawToDate !== null && String(rawToDate).trim() !== '') {
    effDateTo = siteSummaryPg.slstDate10(rawToDate);
    if (!effDateTo) throw Object.assign(new Error('To date must be a valid YYYY-MM-DD date or blank if Current'), { status: 400 });
  }

  const explicitCurrent = isCurrent === true || isCurrent === 1 || isCurrent === '1' || isCurrent === 'true';
  const currentFlag = effDateTo ? false : (isCurrent !== undefined ? explicitCurrent : true);
  if (!currentFlag && !effDateTo) {
    const mt = String(monthTo || monthFrom || month || effDateFrom.slice(0, 7)).trim().slice(0, 7);
    effDateTo = lastDayOfMonth(/^\d{4}-\d{2}$/.test(mt) ? mt : effDateFrom.slice(0, 7));
  }
  if (effDateTo && effDateTo < effDateFrom) {
    throw Object.assign(new Error('To date cannot be earlier than From date'), { status: 400 });
  }

  const mFrom = effDateFrom.slice(0, 7);
  const explicitMTo = monthTo ? String(monthTo).trim().slice(0, 7) : '';
  const mToRaw = effDateTo
    ? effDateTo.slice(0, 7)
    : (/^\d{4}-\d{2}$/.test(explicitMTo) ? explicitMTo : (mFrom > curMonth ? mFrom : curMonth));
  const mTo = mToRaw < mFrom ? mFrom : mToRaw;
  const monthsList = expandMonths(mFrom, mTo);
  if (!monthsList.length) throw Object.assign(new Error('Allocation date range spans too many months or is invalid'), { status: 400 });

  const resolvedSite = proj ? proj.name : String(siteName || '').trim();
  const resolvedCode = asset ? (asset.code || asset.ec_code || asset.registration) : String(assetCode).trim().toUpperCase();
  const machineType = asset ? (asset.type || null) : null;
  const isHired = Boolean(asset && siteSummaryPg.isBilledDirectAsset(asset, new Set()));
  const ownerCode = isHired ? 'HIRED' : 'E&C';
  const resolvedBasis = plansPg.normalizeAllocBasis(assignedBasis || billing_type, isHired ? 'BILLED_DIRECT' : 'DRY_WITH_DRIVER');
  const effectiveEndDate = currentFlag ? null : effDateTo;
  const actorId = user ? Number(user.id) : null;
  const noteVal = notes ?? note ?? null;
  const createdIds = [];
  const dayBeforeStart = siteSummaryPg.addIsoDays(effDateFrom, -1);

  await db.withTransaction(async (txDb) => {
    if (currentFlag && asset) {
      await txDb.run(
        'UPDATE core.fleet_vehicle_allocations SET is_current = FALSE, date_to = COALESCE(date_to, $1), updated_at = NOW() WHERE asset_id = $2 AND is_current = TRUE',
        [dayBeforeStart, asset.id]
      );
    }

    const isLockedBool = Boolean(locked);
    for (const m of monthsList) {
      if (asset) {
        await txDb.run(
          "DELETE FROM core.fleet_vehicle_allocations WHERE asset_id = $1 AND month = $2 AND COALESCE(origin, 'MANUAL') = 'AUTO_FUEL' AND COALESCE(locked, FALSE) = FALSE",
          [asset.id, m]
        );
      }
      const dedupeKey = `${resolvedSite}|${m}|${resolvedCode}`;
      const allocId = `valloc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      await txDb.run(`
        INSERT INTO core.fleet_vehicle_allocations (
          id, dedupe_key, asset_id, vehicle_no, project_id, site_name,
          month, month_from, month_to, date_from, date_to, is_current, machine_type, owner_code,
          basis, active, driver_name, notes, origin, locked, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, TRUE, $16, $17, 'MANUAL', $18, NOW(), NOW())
        ON CONFLICT (dedupe_key) DO UPDATE SET
          asset_id = COALESCE(EXCLUDED.asset_id, core.fleet_vehicle_allocations.asset_id),
          project_id = COALESCE(EXCLUDED.project_id, core.fleet_vehicle_allocations.project_id),
          site_name = EXCLUDED.site_name,
          month_from = EXCLUDED.month_from,
          month_to = EXCLUDED.month_to,
          date_from = EXCLUDED.date_from,
          date_to = EXCLUDED.date_to,
          is_current = EXCLUDED.is_current,
          machine_type = COALESCE(EXCLUDED.machine_type, core.fleet_vehicle_allocations.machine_type),
          owner_code = EXCLUDED.owner_code,
          basis = EXCLUDED.basis,
          active = TRUE,
          driver_name = COALESCE(EXCLUDED.driver_name, core.fleet_vehicle_allocations.driver_name),
          notes = COALESCE(EXCLUDED.notes, core.fleet_vehicle_allocations.notes),
          origin = 'MANUAL',
          locked = EXCLUDED.locked,
          updated_at = NOW()
      `, [
        allocId, dedupeKey, asset ? Number(asset.id) : null, resolvedCode,
        proj ? Number(proj.id) : null, resolvedSite, m, mFrom, mTo,
        effDateFrom, effectiveEndDate, currentFlag, machineType, ownerCode, resolvedBasis,
        driverName || null, noteVal, isLockedBool,
      ]);
      createdIds.push(allocId);
    }

    if (asset && proj) {
      await txDb.run(`
        UPDATE core.fleet_asset_assignments
           SET end_date = CASE WHEN start_date <= $1::date THEN $1::date ELSE start_date END,
               updated_at = NOW()
         WHERE asset_id = $2 AND end_date IS NULL
      `, [dayBeforeStart, asset.id]);

      await txDb.run(`
        INSERT INTO core.fleet_asset_assignments (
          id, asset_id, asset_code, project_id, project_code, driver_name,
          start_date, end_date, billing_type, origin, note, created_by, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7::date, $8::date, $9, 'MANUAL', $10, $11, NOW(), NOW())
      `, [
        `assign-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        asset.id, resolvedCode, proj.id, proj.code || null, driverName || null,
        effDateFrom, effectiveEndDate, resolvedBasis, noteVal, actorId,
      ]);
    }

    if (asset && proj && (currentFlag || !asset.current_project_id)) {
      const prevProjId = asset.current_project_id ? Number(asset.current_project_id) : null;
      if (prevProjId !== Number(proj.id)) {
        try {
          await txDb.run(`
            INSERT INTO core.asset_moves (asset_id, move_date, from_project_id, from_site_id, to_project_id, to_site_id, note, moved_by)
            VALUES ($1, $2::date, $3, $4, $5, NULL, $6, $7)
          `, [
            asset.id, effDateFrom > todayDay ? todayDay : effDateFrom,
            prevProjId, asset.current_site_id || null, proj.id,
            `Site Allocator (${resolvedBasis})`, actorId,
          ]);
        } catch (_) {}
      }
      await txDb.run(
        'UPDATE core.assets SET current_project_id = $1, current_site_id = NULL, updated_at = NOW() WHERE id = $2',
        [proj.id, asset.id]
      );
    }
  });

  return {
    ok: true,
    id: createdIds[0],
    monthsCount: monthsList.length,
    assetCode: resolvedCode,
    siteName: resolvedSite,
    assignedBasis: resolvedBasis,
    dateFrom: effDateFrom,
    dateTo: effectiveEndDate,
    monthFrom: mFrom,
    monthTo: mTo,
    isCurrent: currentFlag,
  };
}

async function patchAllocation(_user, id, body = {}) {
  const db = rawCoreDb();
  const row = await safeGet(db, 'SELECT * FROM core.fleet_vehicle_allocations WHERE id = $1', [String(id)]);
  if (!row) throw Object.assign(new Error('Allocation not found'), { status: 404 });

  const { assignedBasis, driverName, notes, monthTo, dateFrom, dateTo, isCurrent, locked, action } = body || {};
  const nextCurrent = action === 'end' ? false : (isCurrent !== undefined ? Boolean(isCurrent) : Boolean(row.is_current));
  const nextLocked = action === 'lock' ? true : (action === 'unlock' ? false : (locked !== undefined ? Boolean(locked) : Boolean(row.locked)));
  const nextOrigin = (action === 'lock' || nextLocked) ? 'MANUAL' : (row.origin || 'MANUAL');
  const nextDateFrom = dateFrom ? (siteSummaryPg.slstDate10(dateFrom) || row.date_from) : row.date_from;
  let nextDateTo = row.date_to;
  if (action === 'end') {
    nextDateTo = siteSummaryPg.todaySlst();
  } else if (dateTo !== undefined) {
    nextDateTo = dateTo ? siteSummaryPg.slstDate10(dateTo) : null;
  } else if (nextCurrent && action !== 'lock' && action !== 'unlock') {
    nextDateTo = null;
  }
  if (nextDateFrom && nextDateTo && nextDateTo < nextDateFrom) {
    throw Object.assign(new Error('To date cannot be earlier than From date'), { status: 400 });
  }
  const nextMonthFrom = nextDateFrom ? nextDateFrom.slice(0, 7) : row.month_from;
  const nextMonthTo = nextDateTo ? nextDateTo.slice(0, 7) : (monthTo || (action === 'end' ? siteSummaryPg.currentMonthKey() : row.month_to));
  const nextBasis = assignedBasis ? plansPg.normalizeAllocBasis(assignedBasis, row.basis || 'DRY_WITH_DRIVER') : row.basis;

  await db.withTransaction(async (txDb) => {
    await txDb.run(`
      UPDATE core.fleet_vehicle_allocations
         SET basis = $1,
             driver_name = COALESCE($2, driver_name),
             notes = COALESCE($3, notes),
             date_from = COALESCE($4, date_from),
             date_to = $5,
             month_from = COALESCE($6, month_from),
             month_to = COALESCE($7, month_to),
             is_current = $8,
             origin = $9,
             locked = $10,
             updated_at = NOW()
       WHERE id = $11
          OR (vehicle_no = $12 AND COALESCE(project_id, 0) = COALESCE($13::bigint, 0) AND COALESCE(date_from, '') = COALESCE($14, '') AND COALESCE(month_from, '') = COALESCE($15, ''))
    `, [
      nextBasis,
      driverName !== undefined ? (driverName || null) : null,
      notes !== undefined ? (notes || null) : null,
      nextDateFrom || null,
      nextDateTo || null,
      nextMonthFrom || null,
      nextMonthTo || null,
      nextCurrent,
      nextOrigin,
      nextLocked,
      row.id,
      row.vehicle_no,
      row.project_id,
      row.date_from,
      row.month_from,
    ]);

    if (action === 'end' && row.asset_id) {
      await txDb.run(`
        UPDATE core.fleet_asset_assignments
           SET end_date = $1::date, updated_at = NOW()
         WHERE asset_id = $2
           AND project_id IS NOT DISTINCT FROM $3::bigint
           AND end_date IS NULL
      `, [nextDateTo || siteSummaryPg.todaySlst(), row.asset_id, row.project_id]);
    }
  });

  return {
    ok: true,
    id: row.id,
    assetId: row.asset_id ? Number(row.asset_id) : null,
    dateFrom: nextDateFrom,
    dateTo: nextDateTo,
    isCurrent: nextCurrent,
    locked: nextLocked,
    origin: nextOrigin,
  };
}

// ---------------------------------------------------------------------------
// 5. Delegated Breakdowns, Plans, Prefill, Sync
// ---------------------------------------------------------------------------

const listBreakdowns = (user, query) => plansPg.listBreakdownsPg(user, query);
const createBreakdown = (user, body) => plansPg.createBreakdownPg(user, body);
const adjustBreakdown = (user, idOrKey, body) => plansPg.adjustBreakdownPg(user, idOrKey, body);
const generateSiteBills = (user, body) => plansPg.generateSiteBillsPg(user, body);
const prefillBill = (user, query) => plansPg.prefillBillPg(user, query);
const syncToCosting = (user, body) => plansPg.syncToCostingPg(user, body);
const syncAllocationsFromFuel = (user, body) => plansPg.syncFuelAllocationsPg(user, body);

module.exports = {
  isPg,
  getCostingOptions,
  updateCostingOptions,
  listBills,
  getBill,
  reviseBill,
  finaliseBill,
  finaliseSiteBills,
  generateBill,
  generateSiteBills,
  prefillBill,
  syncToCosting,
  sitesCatalog,
  sitePreview,
  siteSummary,
  periodLocks,
  setPeriodLock,
  recordBillPayment,
  aging,
  listRates,
  ratesOverview,
  ratesUnrated,
  saveRate,
  assignRateTemplate,
  markAssetHired,
  listAllocations,
  createAllocation,
  patchAllocation,
  syncAllocationsFromFuel,
  listBreakdowns,
  createBreakdown,
  adjustBreakdown,
};
