'use strict';

const { coreDb, workshopDb } = require('../runtime');
const money = require('../../lib/money');
const CanonicalCostingService = require('../../services/costing/CanonicalCostingService');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');

const num = (v) => (v == null ? 0 : Number(v) || 0);
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const r1 = (n) => Math.round((Number(n) || 0) * 10) / 10;

async function safeAll(db, sql, params = []) {
  try { return (await db.all(sql, params)) || []; }
  catch (err) { rethrowIfPgSqlError(err); return []; }
}

async function safeGet(db, sql, params = [], fallback = null) {
  try { return (await db.get(sql, params)) || fallback; }
  catch (err) { rethrowIfPgSqlError(err); return fallback; }
}

function normTxt(v) {
  return String(v || '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
}

function resolveUnitBasis(rateRow, asset, matchedStdRate) {
  const fb = String(rateRow?.fuel_cons_basis || '').trim().toLowerCase();
  const rb = String(rateRow?.rate_basis || '').trim().toUpperCase();
  if (fb === 'km' || rb === 'KM') return 'KM';
  if (fb === 'hr' || fb === 'hrs' || rb === 'HOURLY') return 'HRS';
  const mt = String(asset?.meter_type || '').trim().toUpperCase();
  if (mt === 'KM' || mt === 'KMS') return 'KM';
  if (mt === 'HR' || mt === 'HRS' || mt === 'HOURS') return 'HRS';
  if (matchedStdRate && String(matchedStdRate.unit || '').toUpperCase().includes('KM')) return 'KM';
  return 'HRS';
}

function matchStandardFuelRate(stdRates, asset) {
  if (!Array.isArray(stdRates) || !stdRates.length || !asset) return null;
  const hay = normTxt(`${asset.category || ''} ${asset.type || ''} ${asset.model_no || ''} ${asset.brand || ''}`);
  if (!hay) return null;
  for (const r of stdRates) {
    const tn = normTxt(r.type_norm || r.type_name);
    if (tn && (hay.includes(tn) || tn.includes(hay))) return r;
  }
  const tokens = hay.split(' ').filter((t) => t.length >= 4);
  for (const r of stdRates) {
    const tn = normTxt(r.type_norm || r.type_name);
    if (tokens.some((t) => tn.includes(t))) return r;
  }
  return null;
}

function resolveFuelNorm(rateRow, stdRate, unitBasis) {
  const typ = num(rateRow?.fuel_cons_typ);
  if (typ > 0) {
    const econ = num(rateRow?.fuel_cons_econ) || (unitBasis === 'KM' ? r2(typ * 1.25) : r2(typ * 0.75));
    const heavy = num(rateRow?.fuel_cons_heavy) || (unitBasis === 'KM' ? r2(typ * 0.75) : r2(typ * 1.35));
    return {
      source: 'fleet_rental_rates',
      basis: unitBasis,
      econ: unitBasis === 'KM' ? Math.max(econ, typ) : Math.min(econ, typ),
      typ,
      heavy: unitBasis === 'KM' ? Math.min(heavy, typ) : Math.max(heavy, typ),
      label: unitBasis === 'KM' ? `${r2(typ)} km/L (range ${r2(heavy)}–${r2(econ)})` : `${r2(typ)} L/hr (range ${r2(econ)}–${r2(heavy)})`,
    };
  }
  if (stdRate && num(stdRate.threshold_value) > 0) {
    const tv = num(stdRate.threshold_value);
    const isKm = String(stdRate.unit || '').toUpperCase().includes('KM');
    const basis = isKm ? 'KM' : 'HRS';
    return {
      source: 'standard_fuel_rates',
      basis,
      econ: isKm ? r2(tv * 1.25) : r2(tv * 0.75),
      typ: tv,
      heavy: isKm ? r2(tv * 0.75) : r2(tv * 1.25),
      label: isKm ? `${r2(tv)} km/L (Standard)` : `${r2(tv)} L/hr (Standard)`,
    };
  }
  return null;
}

const CONFIRMED_BILL_STATUSES = new Set(['FINAL', 'ISSUED', 'PAID', 'APPROVED']);

function isConfirmedBillStatus(status) {
  return CONFIRMED_BILL_STATUSES.has(String(status || '').trim().toUpperCase());
}

function resolveAllHireRates(rateRow, unitBasis) {
  const c2r = (c) => r2(num(c) / 100);
  if (!rateRow) return { dry: 0, wet: 0, fully_wet: 0 };
  if (unitBasis === 'KM') {
    const dry = c2r(rateRow.km_dry_cents) || (String(rateRow.rate_basis || '').toUpperCase() === 'KM' ? c2r(rateRow.dry_rate_cents || rateRow.rate_cents) : 0);
    const wet = c2r(rateRow.km_wet_cents) || (String(rateRow.rate_basis || '').toUpperCase() === 'KM' ? c2r(rateRow.wet_rate_cents || rateRow.rate_cents) : 0) || dry;
    const fully_wet = c2r(rateRow.km_fw_cents) || (String(rateRow.rate_basis || '').toUpperCase() === 'KM' ? c2r(rateRow.fully_wet_rate_cents) : 0) || wet;
    return { dry, wet, fully_wet };
  }
  const dyDry = c2r(rateRow.dy_dry_cents);
  const dyWet = c2r(rateRow.dy_wet_cents);
  const dyFw = c2r(rateRow.dy_fw_cents);
  const dry = c2r(rateRow.hr_dry_cents) || c2r(rateRow.dry_rate_cents) || (dyDry > 0 ? r2(dyDry / 8) : 0);
  const wet = c2r(rateRow.hr_wet_cents) || c2r(rateRow.wet_rate_cents) || (dyWet > 0 ? r2(dyWet / 8) : 0) || dry;
  const fully_wet = c2r(rateRow.hr_fw_cents) || c2r(rateRow.fully_wet_rate_cents) || (dyFw > 0 ? r2(dyFw / 8) : 0) || wet;
  return { dry, wet, fully_wet };
}

function resolveHireRate(rateRow, unitBasis, avgBillRate = 0, forcedTier = null) {
  const tierRaw = String(forcedTier || rateRow?.default_basis || 'WET').trim().toUpperCase();
  const tier = (tierRaw === 'DRY' || tierRaw === 'FULLY_WET' || tierRaw === 'WET') ? tierRaw : 'WET';
  const allRates = resolveAllHireRates(rateRow, unitBasis);
  if (rateRow) {
    const picked = tier === 'DRY'
      ? (allRates.dry || allRates.wet || allRates.fully_wet)
      : (tier === 'FULLY_WET'
        ? (allRates.fully_wet || allRates.wet || allRates.dry)
        : (allRates.wet || allRates.dry || allRates.fully_wet));
    if (picked > 0) {
      return {
        unit_rate: picked,
        basis: tier,
        source: unitBasis === 'KM' ? 'fleet_rental_rates_km' : 'fleet_rental_rates_hr',
        unit: unitBasis,
        tiers: allRates,
      };
    }
  }
  if (avgBillRate > 0) {
    return {
      unit_rate: r2(avgBillRate),
      basis: 'BILLED',
      source: 'fleet_bills_avg',
      unit: unitBasis,
      tiers: { dry: r2(avgBillRate), wet: r2(avgBillRate), fully_wet: r2(avgBillRate) },
    };
  }
  return { unit_rate: 0, basis: 'NONE', source: 'unconfigured', unit: unitBasis, tiers: { dry: 0, wet: 0, fully_wet: 0 } };
}

function fuelDerivedUnits(litres, norm, unitBasis) {
  const L = num(litres);
  if (!(L > 0) || !norm || !(norm.typ > 0)) {
    return { typ: 0, min: 0, max: 0 };
  }
  if (unitBasis === 'KM') {
    return {
      typ: r1(L * norm.typ),
      min: r1(L * norm.heavy),
      max: r1(L * norm.econ),
    };
  }
  return {
    typ: r1(L / norm.typ),
    min: r1(L / norm.heavy),
    max: r1(L / norm.econ),
  };
}

function computeFuelSanityAudit({
  fuelLitres,
  fuelCost,
  billedRevenue,
  earnedRevenue,
  standbyTopup,
  billableUnits,
  fuelMaxUnits,
  unfuelledBilledMonths,
  norm,
  unitBasis,
}) {
  const flags = [];
  const fuelToRevPct = billedRevenue > 0 ? r2((fuelCost / billedRevenue) * 100) : null;
  const billedToFuelMaxRatio = fuelMaxUnits > 0 ? r2(billableUnits / fuelMaxUnits) : null;

  if (billedRevenue > 0 && fuelMaxUnits > 0 && billableUnits > fuelMaxUnits * 1.5) {
    flags.push({
      code: 'MINIMUM_BILLING_INFLATION',
      severity: 'critical',
      label: 'Minimum Billing Inflation',
      detail: `Billed ${r1(billableUnits)} ${unitBasis.toLowerCase()} vs max ${r1(fuelMaxUnits)} ${unitBasis.toLowerCase()} physically supported by ${r1(fuelLitres)} L fuel (${billedToFuelMaxRatio}x).`,
    });
  } else if (billedRevenue > 200000 && standbyTopup > billedRevenue * 0.5) {
    flags.push({
      code: 'MINIMUM_BILLING_INFLATION',
      severity: 'critical',
      label: 'High Standby / Minimum Top-Up',
      detail: `Standby/minimum guarantee top-up accounts for ${r1((standbyTopup / billedRevenue) * 100)}% (Rs ${standbyTopup.toLocaleString('en-US')}) of billed revenue.`,
    });
  }

  if (billedRevenue > 300000 && (fuelLitres < 500 || (fuelToRevPct != null && fuelToRevPct < 3))) {
    flags.push({
      code: 'LOW_FUEL_HIGH_REVENUE',
      severity: 'warning',
      label: 'Low Fuel vs High Revenue',
      detail: `Only ${r1(fuelLitres)} L fuel (Rs ${r2(fuelCost).toLocaleString('en-US')}${fuelToRevPct != null ? `, ${fuelToRevPct}% of billed revenue` : ''}) against Rs ${r2(billedRevenue).toLocaleString('en-US')} billed revenue.`,
    });
  }

  if (unfuelledBilledMonths > 0) {
    flags.push({
      code: 'UNFUELLED_BILLED_MONTHS',
      severity: 'caution',
      label: `${unfuelledBilledMonths} Billed Month(s) With 0 L Fuel`,
      detail: `${unfuelledBilledMonths} month(s) had fleet rental bills with zero fuel issues logged (idle/standby or unrecorded site fuel).`,
    });
  }

  if (!norm) {
    flags.push({
      code: 'NO_FUEL_NORM',
      severity: 'info',
      label: 'No Fuel Norm Configured',
      detail: 'Asset lacks a fuel consumption norm in Fleet Rental Rates / Standard Fuel Rates; configure L/hr or km/L for tighter validation.',
    });
  }

  const primaryStatus = flags.some((f) => f.severity === 'critical')
    ? 'MINIMUM_BILLING_INFLATION'
    : (flags.some((f) => f.severity === 'warning')
      ? 'LOW_FUEL_HIGH_REVENUE'
      : (flags.some((f) => f.severity === 'caution')
        ? 'UNFUELLED_BILLED_MONTHS'
        : (norm ? 'FUEL_VALIDATED' : 'NO_FUEL_NORM')));

  const headline = primaryStatus === 'FUEL_VALIDATED'
    ? `Fuel burn (${r1(fuelLitres)} L) aligns with billed revenue and working ${unitBasis.toLowerCase()}.`
    : (flags[0] ? flags[0].detail : 'Fuel-revenue audit completed.');

  return {
    status: primaryStatus,
    validated: primaryStatus === 'FUEL_VALIDATED',
    headline,
    fuel_to_billed_revenue_pct: fuelToRevPct,
    billed_to_fuel_max_ratio: billedToFuelMaxRatio,
    unfuelled_billed_months: unfuelledBilledMonths,
    revenue_gap_lkr: r2(billedRevenue - earnedRevenue),
    flags,
  };
}

async function buildSingleVehicleAnnualReportPg(user, query = {}) {
  const core = coreDb();
  const ws = await workshopDb(user);
  const s = ws.schema;

  const assetId = Number(query.asset_id || query.vehicle_id || 0);
  if (!assetId) throw Object.assign(new Error('asset_id is required'), { status: 400 });
  const year = /^\d{4}$/.test(String(query.year || '')) ? Number(query.year) : new Date().getFullYear();
  const yearStr = String(year);
  const revenueBasis = String(query.revenue_basis || 'earned').toLowerCase() === 'billed' ? 'billed' : 'earned';
  const rawTier = String(query.rate_tier || '').trim().toUpperCase();
  const forcedTier = (rawTier === 'DRY' || rawTier === 'WET' || rawTier === 'FULLY_WET') ? rawTier : null;
  const includeDrafts = query.include_drafts === '1' || query.include_drafts === 'true' || query.include_drafts === true;

  const asset = await safeGet(
    core,
    `SELECT a.*, p.name AS project_name, p.code AS project_code
       FROM core.assets a
       LEFT JOIN core.projects p ON p.id = COALESCE(a.current_project_id, a.project_id, a.home_project_id)
      WHERE a.id = ?`,
    [assetId]
  );
  if (!asset) throw Object.assign(new Error('Vehicle / asset not found'), { status: 404 });

  const [
    rateRow,
    stdRates,
    rcSummaries,
    rcEntries,
    meterRows,
    fuelRows,
    billRows,
    manualRevRows,
    driverRows,
    jobCards,
    serviceJobs,
    directIssues,
    generalTxns,
    directOilRows,
    tyreBattRows,
    hydraulicRows,
  ] = await Promise.all([
    safeGet(core, 'SELECT * FROM core.fleet_rental_rates WHERE asset_id = ? ORDER BY updated_at DESC NULLS LAST LIMIT 1', [assetId]),
    safeAll(core, 'SELECT * FROM core.standard_fuel_rates WHERE COALESCE(active, TRUE) = TRUE'),
    safeAll(
      core,
      `SELECT year_month, working_days, sheet_worked_units, computed_worked_units, coherent_worked_units,
              sheet_fuel_litres, computed_fuel_litres, hire_rate_hour, hire_rate_day, hire_amount
         FROM core.running_chart_monthly_summaries
        WHERE asset_id = ? AND year_month LIKE ?
        ORDER BY year_month`,
      [assetId, `${yearStr}-%`]
    ),
    safeAll(
      core,
      `SELECT LEFT(CAST(entry_date AS TEXT), 7) AS ym,
              COUNT(*)::int AS days,
              COALESCE(SUM(COALESCE(corrected_worked_units, worked_units, 0)), 0)::double precision AS worked_units,
              COALESCE(SUM(COALESCE(fuel_litres, 0)), 0)::double precision AS fuel_litres
         FROM core.running_chart_entries
        WHERE asset_id = ? AND LEFT(CAST(entry_date AS TEXT), 4) = ?
        GROUP BY 1 ORDER BY 1`,
      [assetId, yearStr]
    ),
    safeAll(
      core,
      `SELECT LEFT(CAST(reading_date AS TEXT), 7) AS ym,
              MIN(reading)::double precision AS min_r,
              MAX(reading)::double precision AS max_r,
              COUNT(*)::int AS cnt
         FROM core.meter_readings
        WHERE asset_id = ? AND LEFT(CAST(reading_date AS TEXT), 4) = ? AND COALESCE(reading, 0) > 0
        GROUP BY 1 ORDER BY 1`,
      [assetId, yearStr]
    ),
    safeAll(
      core,
      `SELECT LEFT(CAST(issue_date AS TEXT), 7) AS ym,
              COUNT(*)::int AS slips,
              COALESCE(SUM(COALESCE(litres, 0)), 0)::double precision AS litres,
              COALESCE(SUM(COALESCE(total_cost_cents, cost_cents, 0)) / 100.0, 0)::double precision AS cost_lkr,
              MIN(CASE WHEN COALESCE(meter_reading, 0) > 0 THEN meter_reading END)::double precision AS min_m,
              MAX(CASE WHEN COALESCE(meter_reading, 0) > 0 THEN meter_reading END)::double precision AS max_m
         FROM core.fuel_issues
        WHERE asset_id = ? AND LEFT(CAST(issue_date AS TEXT), 4) = ?
          AND NOT COALESCE(is_voided, FALSE) AND NOT COALESCE(voided, FALSE)
        GROUP BY 1 ORDER BY 1`,
      [assetId, yearStr]
    ),
    safeAll(
      core,
      `SELECT id, invoice_number, year, month, period_key, rate_basis,
              COALESCE(rate_cents, 0) / 100.0 AS rate_lkr,
              COALESCE(actual_units, 0)::double precision AS actual_units,
              COALESCE(minimum_units, 0)::double precision AS minimum_units,
              COALESCE(billable_units, 0)::double precision AS billable_units,
              COALESCE(rental_amount_cents, grand_total_cents, 0) / 100.0 AS billed_lkr,
              COALESCE(fuel_litres, 0)::double precision AS bill_fuel_litres,
              COALESCE(breakdown_days, 0)::double precision AS breakdown_days,
              COALESCE(derived_from_fuel::int, 0) AS derived_from_fuel,
              status, project_name
         FROM core.fleet_bills
        WHERE asset_id = ? AND year = ?
          AND UPPER(COALESCE(status, '')) NOT IN ('VOID', 'VOIDED', 'CANCELLED')
        ORDER BY month ASC, id ASC`,
      [assetId, year]
    ),
    safeAll(
      core,
      `SELECT LEFT(CAST(COALESCE(month, CAST(date AS TEXT)) AS TEXT), 7) AS ym,
              COALESCE(SUM(COALESCE(total_revenue, 0)), 0)::double precision AS rev_lkr,
              COALESCE(SUM(COALESCE(quantity, 0)), 0)::double precision AS qty
         FROM core.vehicle_hiring_revenue
        WHERE asset_id = ? AND LEFT(CAST(COALESCE(month, CAST(date AS TEXT)) AS TEXT), 4) = ?
        GROUP BY 1`,
      [assetId, yearStr]
    ),
    safeAll(
      core,
      `SELECT LEFT(CAST(COALESCE(month, CAST(date AS TEXT)) AS TEXT), 7) AS ym,
              COALESCE(SUM(COALESCE(amount, COALESCE(driver_salary, 0) + COALESCE(bata_ot, 0) + COALESCE(other_expenses, 0))), 0)::double precision AS cost_lkr,
              COUNT(*)::int AS cnt
         FROM core.vehicle_driver_other_costs
        WHERE asset_id = ? AND LEFT(CAST(COALESCE(month, CAST(date AS TEXT)) AS TEXT), 4) = ?
        GROUP BY 1`,
      [assetId, yearStr]
    ),
    safeAll(
      ws,
      `SELECT id, job_no, type, status, description,
              LEFT(COALESCE(CAST(requested_at AS TEXT), CAST(created_at AS TEXT), ''), 10) AS job_date,
              LEFT(COALESCE(CAST(requested_at AS TEXT), CAST(created_at AS TEXT), ''), 7) AS ym,
              COALESCE(labour_cost, 0)::double precision AS labour_cost,
              COALESCE(material_cost, 0)::double precision AS material_cost,
              COALESCE(oil_cost, 0)::double precision AS oil_cost,
              COALESCE(total_cost, 0)::double precision AS total_cost
         FROM ${s}.job_cards
        WHERE asset_id = ? AND LEFT(COALESCE(CAST(requested_at AS TEXT), CAST(created_at AS TEXT), ''), 4) = ?
          AND LOWER(COALESCE(status, '')) NOT IN ('rejected', 'cancelled')
        ORDER BY job_date DESC, id DESC`,
      [assetId, yearStr]
    ),
    safeAll(
      ws,
      `SELECT id, job_no, service_type, CAST(service_date AS TEXT) AS service_date,
              LEFT(CAST(service_date AS TEXT), 7) AS ym,
              COALESCE(parts_subtotal, 0)::double precision AS parts_subtotal,
              COALESCE(labour_charge, 0)::double precision AS labour_charge,
              COALESCE(sundry_amount, 0)::double precision AS sundry_amount,
              COALESCE(grand_total, 0)::double precision AS grand_total
         FROM ${s}.service_jobs
        WHERE asset_id = ? AND LEFT(CAST(service_date AS TEXT), 4) = ?
          AND COALESCE(status, 'ACTIVE') <> 'VOIDED'
        ORDER BY service_date DESC, id DESC`,
      [assetId, yearStr]
    ),
    safeAll(
      ws,
      `SELECT LEFT(CAST(issue_date AS TEXT), 7) AS ym,
              COUNT(*)::int AS cnt,
              COALESCE(SUM(COALESCE(total_cost, qty * COALESCE(unit_price, 0))), 0)::double precision AS cost_lkr
         FROM ${s}.issues
        WHERE asset_id = ? AND LEFT(CAST(issue_date AS TEXT), 4) = ?
          AND COALESCE(voided, FALSE) = FALSE
          AND job_id IS NULL AND service_id IS NULL
        GROUP BY 1`,
      [assetId, yearStr]
    ),
    safeAll(
      ws,
      `SELECT LEFT(CAST(txn_date AS TEXT), 7) AS ym,
              COUNT(*)::int AS cnt,
              COALESCE(SUM(ABS(COALESCE(qty, 0)) * COALESCE(unit_price, 0)), 0)::double precision AS cost_lkr
         FROM ${s}.general_item_txns
        WHERE asset_id = ? AND LEFT(CAST(txn_date AS TEXT), 4) = ? AND COALESCE(qty, 0) < 0
        GROUP BY 1`,
      [assetId, yearStr]
    ),
    safeAll(
      ws,
      `SELECT LEFT(CAST(txn_date AS TEXT), 7) AS ym,
              COUNT(*)::int AS cnt,
              COALESCE(SUM(ABS(COALESCE(qty, 0)) * COALESCE(unit_price, 0)), 0)::double precision AS cost_lkr
         FROM ${s}.stock_ledger
        WHERE asset_id = ? AND kind = 'issue' AND LEFT(CAST(txn_date AS TEXT), 4) = ?
          AND COALESCE(voided, FALSE) = FALSE
          AND job_id IS NULL AND service_id IS NULL
        GROUP BY 1`,
      [assetId, yearStr]
    ),
    safeAll(
      ws,
      `SELECT LEFT(CAST(issue_date AS TEXT), 7) AS ym,
              COUNT(*)::int AS cnt,
              COALESCE(SUM(COALESCE(qty, 1) * COALESCE(unit_price, 0)), 0)::double precision AS cost_lkr
         FROM ${s}.tyre_battery_issues
        WHERE asset_id = ? AND LEFT(CAST(issue_date AS TEXT), 4) = ?
        GROUP BY 1`,
      [assetId, yearStr]
    ),
    safeAll(
      core,
      `SELECT LEFT(CAST(inv."InvoiceDate" AS TEXT), 7) AS ym,
              COUNT(*)::int AS cnt,
              COALESCE(SUM(COALESCE(inv."GrandTotal", 0)), 0)::double precision AS grand_total_lkr,
              COALESCE(SUM(CASE WHEN COALESCE(inv."W1CostBasisAmount", 0) > 0 THEN inv."W1CostBasisAmount" ELSE COALESCE(inv."GrandTotal", 0) END), 0)::double precision AS effective_cost_lkr
         FROM hydraulic."Invoices" inv
         LEFT JOIN hydraulic."Machines" m ON m."MachineID" = inv."MachineID"
        WHERE LEFT(CAST(inv."InvoiceDate" AS TEXT), 4) = ?
          AND COALESCE(inv."IsInternal"::int, 0) = 1
          AND UPPER(COALESCE(inv."Status", '')) NOT IN ('VOIDED', 'CANCELLED', 'DRAFT')
          AND (m."W1AssetID" = ? OR inv."W1JobCardID" IN (SELECT id FROM ${s}.job_cards WHERE asset_id = ?))
        GROUP BY 1`,
      [yearStr, assetId, assetId]
    ),
  ]);

  const matchedStdRate = matchStandardFuelRate(stdRates, asset);
  const unitBasis = resolveUnitBasis(rateRow, asset, matchedStdRate);
  const fuelNorm = resolveFuelNorm(rateRow, matchedStdRate, unitBasis);
  const confirmedBills = billRows.filter((b) => isConfirmedBillStatus(b.status));
  const draftBills = billRows.filter((b) => !isConfirmedBillStatus(b.status));
  const activeBillsForBilling = includeDrafts ? billRows : confirmedBills;
  const avgBillRate = activeBillsForBilling.length
    ? activeBillsForBilling.reduce((acc, b) => acc + num(b.rate_lkr), 0) / activeBillsForBilling.length
    : (billRows.length ? billRows.reduce((acc, b) => acc + num(b.rate_lkr), 0) / billRows.length : 0);
  const hireRateInfo = resolveHireRate(rateRow, unitBasis, avgBillRate, forcedTier);

  const byYm = (rows, key = 'ym') => new Map(rows.map((r) => [String(r[key] || ''), r]));
  const rcSumMap = byYm(rcSummaries, 'year_month');
  const rcEntMap = byYm(rcEntries);
  const meterMap = byYm(meterRows);
  const fuelMap = byYm(fuelRows);
  const manRevMap = byYm(manualRevRows);
  const drvMap = byYm(driverRows);
  const dirIssMap = byYm(directIssues);
  const genMap = byYm(generalTxns);
  const dirOilMap = byYm(directOilRows);
  const tbMap = byYm(tyreBattRows);
  const hydMap = byYm(hydraulicRows);

  const billsByYm = new Map();
  for (const b of billRows) {
    const ym = `${yearStr}-${String(b.month).padStart(2, '0')}`;
    if (!billsByYm.has(ym)) billsByYm.set(ym, []);
    billsByYm.get(ym).push(b);
  }
  const jcByYm = new Map();
  for (const j of jobCards) {
    const ym = String(j.ym || '');
    if (!jcByYm.has(ym)) jcByYm.set(ym, { cnt: 0, labour: 0, parts: 0, oil: 0, total: 0 });
    const g = jcByYm.get(ym);
    g.cnt++;
    g.labour = r2(g.labour + num(j.labour_cost));
    g.parts = r2(g.parts + num(j.material_cost));
    g.oil = r2(g.oil + num(j.oil_cost));
    g.total = r2(g.total + num(j.labour_cost) + num(j.material_cost) + num(j.oil_cost));
  }
  const svcByYm = new Map();
  for (const sv of serviceJobs) {
    const ym = String(sv.ym || '');
    if (!svcByYm.has(ym)) svcByYm.set(ym, { cnt: 0, total: 0 });
    const g = svcByYm.get(ym);
    g.cnt++;
    g.total = r2(g.total + num(sv.grand_total));
  }

  const useCanonical = CanonicalCostingService.isCanonicalCostingEnabled();
  let canonicalVmcByYm = null;
  if (useCanonical) {
    const vmcOut = await CanonicalCostingService.getVehicleMonthlyCosts(core, {
      schemas: 'all',
      assetId,
      year,
    });
    canonicalVmcByYm = new Map(vmcOut.rows.map((r) => [r.ym, r]));
  }

  const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const monthly = [];
  let unfuelledBilledMonths = 0;

  for (let m = 1; m <= 12; m++) {
    const ym = `${yearStr}-${String(m).padStart(2, '0')}`;
    const rcS = rcSumMap.get(ym);
    const rcE = rcEntMap.get(ym);
    const met = meterMap.get(ym);
    const fl = fuelMap.get(ym);
    const mBills = billsByYm.get(ym) || [];
    const manRev = manRevMap.get(ym);

    const fuelLitres = r1(num(fl?.litres));
    const fuelCost = r2(num(fl?.cost_lkr));
    const fDerived = fuelDerivedUnits(fuelLitres, fuelNorm, unitBasis);

    // 3-Tier Working Units Resolution
    const rcUnits = r1(num(rcS?.coherent_worked_units) || num(rcS?.computed_worked_units) || num(rcS?.sheet_worked_units) || num(rcE?.worked_units));
    const meterDeltaRaw = met && num(met.cnt) >= 2 && num(met.max_r) > num(met.min_r)
      ? r1(num(met.max_r) - num(met.min_r))
      : (fl && num(fl.max_m) > num(fl.min_m) ? r1(num(fl.max_m) - num(fl.min_m)) : 0);
    const meterValid = meterDeltaRaw > 0 && (fDerived.max <= 0 || meterDeltaRaw <= fDerived.max * 2.5);
    const mConfirmedBills = mBills.filter((b) => isConfirmedBillStatus(b.status));
    const mDraftBills = mBills.filter((b) => !isConfirmedBillStatus(b.status));
    const mActiveBills = includeDrafts ? mBills : mConfirmedBills;

    const billActualUnits = r1(mActiveBills.reduce((a, b) => a + num(b.actual_units), 0));
    const billableUnits = r1(mActiveBills.reduce((a, b) => a + num(b.billable_units), 0));
    const draftBilledRevenue = r2(mDraftBills.reduce((a, b) => a + num(b.billed_lkr), 0));
    const confirmedBilledRevenue = r2(mConfirmedBills.reduce((a, b) => a + num(b.billed_lkr), 0) + num(manRev?.rev_lkr));

    let workingUnits = 0;
    let unitSource = 'none';
    if (rcUnits > 0) {
      workingUnits = rcUnits;
      unitSource = 'running_chart';
    } else if (meterValid) {
      workingUnits = meterDeltaRaw;
      unitSource = 'meter_delta';
    } else if (fDerived.typ > 0) {
      workingUnits = fDerived.typ;
      unitSource = 'fuel_derived';
    } else if (billActualUnits > 0) {
      workingUnits = billActualUnits;
      unitSource = 'billed_actual';
    }

    // Revenue calculation (Dual Basis — excludes DRAFT bills by default)
    const billedRevenue = includeDrafts ? r2(confirmedBilledRevenue + draftBilledRevenue) : confirmedBilledRevenue;
    const activeBilledRevenue = r2(
      mActiveBills.reduce((a, b) => {
        const effRate = num(b.rate_lkr) || hireRateInfo.unit_rate;
        return a + Math.min(num(b.billed_lkr), num(b.actual_units) * effRate);
      }, 0) + num(manRev?.rev_lkr)
    );
    const standbyTopup = r2(Math.max(0, billedRevenue - activeBilledRevenue));
    if (billedRevenue > 0 && fuelLitres <= 0) unfuelledBilledMonths++;

    const rawEarned = unitSource === 'running_chart' && num(rcS?.hire_amount) > 0
      ? r2(num(rcS.hire_amount))
      : r2(workingUnits * hireRateInfo.unit_rate);
    const fuelMaxRevenue = fDerived.max > 0 && hireRateInfo.unit_rate > 0
      ? r2(fDerived.max * hireRateInfo.unit_rate)
      : null;
    const fuelCapApplied = fuelMaxRevenue != null && rawEarned > fuelMaxRevenue;
    const earnedRevenue = fuelCapApplied ? fuelMaxRevenue : rawEarned;

    // Costs (Zero Double-Count)
    const jc = jcByYm.get(ym) || { cnt: 0, labour: 0, parts: 0, oil: 0, total: 0 };
    const sv = svcByYm.get(ym) || { cnt: 0, total: 0 };
    const hydraulic = r2(num(hydMap.get(ym)?.effective_cost_lkr));
    const driverOther = r2(num(drvMap.get(ym)?.cost_lkr));

    let repairCostMonth;
    let serviceCostMonth;
    let directStore;
    let directOil;
    let tyreBatt;
    let effFuelCost;
    let maintenanceTotal;
    let totalCost;

    if (useCanonical) {
      const vmc = canonicalVmcByYm.get(ym) || {
        fuel_cost: 0, oil_cost: 0, filter_cost: 0, battery_cost: 0, parts_cost: 0,
        labour_cost: 0, service_cost: 0, tyre_cost: 0, external_cost: 0, general_cost: 0,
        other_cost: 0, total_cost: 0,
      };
      repairCostMonth = money.add(vmc.labour_cost, vmc.parts_cost, vmc.external_cost, vmc.other_cost);
      serviceCostMonth = money.round(vmc.service_cost);
      directStore = money.add(vmc.general_cost, vmc.filter_cost);
      directOil = money.round(vmc.oil_cost);
      tyreBatt = money.add(vmc.tyre_cost, vmc.battery_cost);
      effFuelCost = money.round(vmc.fuel_cost);
      maintenanceTotal = money.add(repairCostMonth, serviceCostMonth, directStore, directOil, tyreBatt, hydraulic);
      totalCost = money.add(maintenanceTotal, effFuelCost, driverOther);
    } else {
      repairCostMonth = jc.total;
      serviceCostMonth = sv.total;
      directStore = r2(num(dirIssMap.get(ym)?.cost_lkr) + num(genMap.get(ym)?.cost_lkr));
      directOil = r2(num(dirOilMap.get(ym)?.cost_lkr));
      tyreBatt = r2(num(tbMap.get(ym)?.cost_lkr));
      effFuelCost = fuelCost;
      maintenanceTotal = r2(jc.total + sv.total + directStore + directOil + tyreBatt + hydraulic);
      totalCost = r2(maintenanceTotal + effFuelCost + driverOther);
    }

    const activeRev = revenueBasis === 'billed' ? billedRevenue : earnedRevenue;
    const netProfitEarned = r2(earnedRevenue - totalCost);
    const netProfitBilled = r2(billedRevenue - totalCost);
    const monthFlag = billedRevenue > 0 && fDerived.max > 0 && billableUnits > fDerived.max * 1.5
      ? 'INFLATED'
      : (billedRevenue > 0 && fuelLitres <= 0 ? 'NO_FUEL' : 'OK');

    monthly.push({
      month: m,
      ym,
      label: MONTH_NAMES[m - 1],
      working_units: workingUnits,
      unit_source: unitSource,
      fuel_derived_units: fDerived.typ,
      fuel_max_units: fDerived.max,
      billable_units: billableUnits,
      actual_billed_units: billActualUnits,
      fuel_litres: fuelLitres,
      fuel_cost: effFuelCost,
      earned_revenue: earnedRevenue,
      fuel_cap_applied: fuelCapApplied,
      billed_revenue: billedRevenue,
      confirmed_billed_revenue: confirmedBilledRevenue,
      draft_billed_revenue: draftBilledRevenue,
      active_billed_revenue: activeBilledRevenue,
      standby_topup: standbyTopup,
      repair_cost: repairCostMonth,
      service_cost: serviceCostMonth,
      direct_store_cost: directStore,
      direct_oil_cost: directOil,
      tyre_battery_cost: tyreBatt,
      hydraulic_cost: hydraulic,
      maintenance_total: maintenanceTotal,
      driver_other_cost: driverOther,
      total_cost: totalCost,
      active_revenue: activeRev,
      net_profit_earned: netProfitEarned,
      net_profit_billed: netProfitBilled,
      flag: monthFlag,
    });
  }

  const sumBy = (fn) => r2(monthly.reduce((a, m) => a + fn(m), 0));
  const totalWorkingUnits = r1(monthly.reduce((a, m) => a + m.working_units, 0));
  const totalFuelLitres = r1(monthly.reduce((a, m) => a + m.fuel_litres, 0));
  const totalFuelCost = sumBy((m) => m.fuel_cost);
  const totalFuelMaxUnits = r1(monthly.reduce((a, m) => a + m.fuel_max_units, 0));
  const totalFuelDerivedUnits = r1(monthly.reduce((a, m) => a + m.fuel_derived_units, 0));
  const totalBillableUnits = r1(monthly.reduce((a, m) => a + m.billable_units, 0));
  const totalActualBilledUnits = r1(monthly.reduce((a, m) => a + m.actual_billed_units, 0));

  const totalEarnedRevenue = sumBy((m) => m.earned_revenue);
  const totalBilledRevenue = sumBy((m) => m.billed_revenue);
  const totalConfirmedBilledRevenue = sumBy((m) => m.confirmed_billed_revenue);
  const totalDraftBilledRevenue = sumBy((m) => m.draft_billed_revenue);
  const totalActiveBilledRevenue = sumBy((m) => m.active_billed_revenue);
  const totalStandbyTopup = sumBy((m) => m.standby_topup);
  const equivWorkingMonths = unitBasis === 'KM' ? r2(totalWorkingUnits / 2500) : r2(totalWorkingUnits / 120);
  const earnedByTier = {
    dry: r2(totalWorkingUnits * num(hireRateInfo.tiers?.dry)),
    wet: r2(totalWorkingUnits * num(hireRateInfo.tiers?.wet)),
    fully_wet: r2(totalWorkingUnits * num(hireRateInfo.tiers?.fully_wet)),
  };
  const hasRunningCharts = (rcSummaries.length > 0 || rcEntries.length > 0);
  const revenueTruthLevel = hasRunningCharts
    ? 'RUNNING_CHART_EXACT'
    : (totalConfirmedBilledRevenue > 0 ? 'FINAL_BILL_VALIDATED' : 'FUEL_DERIVED_EARNED');

  const costs = {
    repair_job_cards: sumBy((m) => m.repair_cost),
    preventive_services: sumBy((m) => m.service_cost),
    direct_store_general: sumBy((m) => m.direct_store_cost),
    direct_oil_lubricants: sumBy((m) => m.direct_oil_cost),
    tyres_batteries: sumBy((m) => m.tyre_battery_cost),
    hydraulic_hoses: sumBy((m) => m.hydraulic_cost),
    maintenance_total: sumBy((m) => m.maintenance_total),
    fuel_cost: totalFuelCost,
    driver_other_cost: sumBy((m) => m.driver_other_cost),
    grand_total_cost: sumBy((m) => m.total_cost),
  };

  const netProfitEarned = r2(totalEarnedRevenue - costs.grand_total_cost);
  const netProfitBilled = r2(totalBilledRevenue - costs.grand_total_cost);
  const activeRevenue = revenueBasis === 'billed' ? totalBilledRevenue : totalEarnedRevenue;
  const activeNetProfit = revenueBasis === 'billed' ? netProfitBilled : netProfitEarned;

  const actualEfficiency = totalWorkingUnits > 0 && totalFuelLitres > 0
    ? (unitBasis === 'KM' ? r2(totalWorkingUnits / totalFuelLitres) : r2(totalFuelLitres / totalWorkingUnits))
    : null;
  const efficiencyVariancePct = actualEfficiency != null && fuelNorm && fuelNorm.typ > 0
    ? r1(((actualEfficiency - fuelNorm.typ) / fuelNorm.typ) * 100)
    : null;

  const sanityAudit = computeFuelSanityAudit({
    fuelLitres: totalFuelLitres,
    fuelCost: totalFuelCost,
    billedRevenue: totalBilledRevenue,
    earnedRevenue: totalEarnedRevenue,
    standbyTopup: totalStandbyTopup,
    billableUnits: totalBillableUnits,
    fuelMaxUnits: totalFuelMaxUnits,
    unfuelledBilledMonths,
    norm: fuelNorm,
    unitBasis,
  });

  const sourceCounts = monthly.reduce((acc, m) => {
    if (m.working_units > 0) acc[m.unit_source] = (acc[m.unit_source] || 0) + 1;
    return acc;
  }, {});

  return {
    year,
    revenue_basis: revenueBasis,
    include_drafts: includeDrafts,
    revenue_truth_level: revenueTruthLevel,
    asset: {
      id: Number(asset.id),
      code: asset.code,
      registration: asset.registration,
      ec_code: asset.ec_code,
      category: asset.category || rateRow?.category_name || asset.type || 'Fleet Asset',
      brand: asset.brand,
      model_no: asset.model_no,
      project_name: asset.project_name || 'Central Workshop',
      status: asset.status,
      meter_type: asset.meter_type,
    },
    rate_card: {
      unit_basis: unitBasis,
      unit_label: unitBasis === 'KM' ? 'KM' : 'Hrs',
      hire_rate: hireRateInfo.unit_rate,
      hire_rate_basis: hireRateInfo.basis,
      hire_rate_source: hireRateInfo.source,
      tiers: hireRateInfo.tiers,
      fuel_norm: fuelNorm,
    },
    working_units: {
      unit_basis: unitBasis,
      unit_label: unitBasis === 'KM' ? 'KM' : 'Hrs',
      total_verified: totalWorkingUnits,
      equivalent_working_months: equivWorkingMonths,
      total_fuel_derived: totalFuelDerivedUnits,
      total_fuel_max: totalFuelMaxUnits,
      total_actual_billed: totalActualBilledUnits,
      total_billable_billed: totalBillableUnits,
      source_months: sourceCounts,
      active_months: monthly.filter((m) => m.working_units > 0 || m.fuel_litres > 0).length,
    },
    fuel: {
      total_litres: totalFuelLitres,
      total_cost: totalFuelCost,
      avg_price_per_litre: totalFuelLitres > 0 ? r2(totalFuelCost / totalFuelLitres) : 0,
      actual_burn_rate: actualEfficiency,
      burn_rate_unit: unitBasis === 'KM' ? 'km/L' : 'L/hr',
      norm_burn_rate: fuelNorm ? fuelNorm.typ : null,
      variance_pct: efficiencyVariancePct,
    },
    revenue: {
      earned_work_revenue: totalEarnedRevenue,
      earned_by_tier: earnedByTier,
      contractual_billed_revenue: totalBilledRevenue,
      confirmed_billed_revenue: totalConfirmedBilledRevenue,
      draft_billed_revenue: totalDraftBilledRevenue,
      draft_bill_count: draftBills.length,
      confirmed_bill_count: confirmedBills.length,
      active_billed_revenue: totalActiveBilledRevenue,
      standby_minimum_topup: totalStandbyTopup,
      active_revenue: activeRevenue,
    },
    costs,
    pnl: {
      net_profit_earned: netProfitEarned,
      net_profit_billed: netProfitBilled,
      active_net_profit: activeNetProfit,
      roi_earned_pct: costs.grand_total_cost > 0 ? r1((netProfitEarned / costs.grand_total_cost) * 100) : null,
      roi_billed_pct: costs.grand_total_cost > 0 ? r1((netProfitBilled / costs.grand_total_cost) * 100) : null,
    },
    unit_economics: {
      earned_rev_per_unit: totalWorkingUnits > 0 ? r2(totalEarnedRevenue / totalWorkingUnits) : 0,
      billed_rev_per_unit: totalWorkingUnits > 0 ? r2(totalBilledRevenue / totalWorkingUnits) : 0,
      total_cost_per_unit: totalWorkingUnits > 0 ? r2(costs.grand_total_cost / totalWorkingUnits) : 0,
      fuel_cost_per_unit: totalWorkingUnits > 0 ? r2(totalFuelCost / totalWorkingUnits) : 0,
      maintenance_cost_per_unit: totalWorkingUnits > 0 ? r2(costs.maintenance_total / totalWorkingUnits) : 0,
      driver_cost_per_unit: totalWorkingUnits > 0 ? r2(costs.driver_other_cost / totalWorkingUnits) : 0,
      net_profit_per_unit_earned: totalWorkingUnits > 0 ? r2(netProfitEarned / totalWorkingUnits) : 0,
    },
    sanity_audit: sanityAudit,
    ...(useCanonical ? { costing_source: 'canonical' } : {}),
    monthly,
    job_cards: jobCards.slice(0, 100),
    service_jobs: serviceJobs.slice(0, 100),
    fleet_bills: billRows,
  };
}

async function scanAnnualFuelRevenueAnomaliesPg(user, query = {}) {
  const core = coreDb();
  const year = /^\d{4}$/.test(String(query.year || '')) ? Number(query.year) : new Date().getFullYear();
  const yearStr = String(year);
  const projectId = query.project_id ? Number(query.project_id) : null;
  const projClause = projectId ? ' AND COALESCE(a.current_project_id, a.project_id, a.home_project_id) = ?' : '';
  const projArgs = projectId ? [projectId] : [];

  const rows = await safeAll(
    core,
    `WITH f AS (
       SELECT asset_id,
              ROUND(COALESCE(SUM(litres), 0)::numeric, 1)::double precision AS fuel_l,
              ROUND(COALESCE(SUM(COALESCE(total_cost_cents, cost_cents, 0)) / 100.0, 0)::numeric, 2)::double precision AS fuel_cost
         FROM core.fuel_issues
        WHERE LEFT(CAST(issue_date AS TEXT), 4) = ?
          AND NOT COALESCE(is_voided, FALSE) AND NOT COALESCE(voided, FALSE)
        GROUP BY asset_id
     ),
     b AS (
       SELECT asset_id,
              COUNT(*)::int AS bill_months,
              ROUND(COALESCE(SUM(COALESCE(rental_amount_cents, grand_total_cents, 0)) / 100.0, 0)::numeric, 2)::double precision AS billed_lkr,
              ROUND(COALESCE(SUM(COALESCE(actual_units, 0)), 0)::numeric, 1)::double precision AS actual_u,
              ROUND(COALESCE(SUM(COALESCE(billable_units, 0)), 0)::numeric, 1)::double precision AS billable_u,
              ROUND(COALESCE(AVG(COALESCE(rate_cents, 0) / 100.0), 0)::numeric, 2)::double precision AS avg_rate
         FROM core.fleet_bills
        WHERE year = ? AND UPPER(COALESCE(status, '')) NOT IN ('VOID', 'VOIDED', 'CANCELLED')
        GROUP BY asset_id
     )
     SELECT a.id AS asset_id, a.code, a.registration, a.ec_code,
            COALESCE(r.category_name, a.category, a.type, 'Asset') AS category,
            p.name AS project_name,
            COALESCE(f.fuel_l, 0)::double precision AS fuel_litres,
            COALESCE(f.fuel_cost, 0)::double precision AS fuel_cost,
            b.bill_months, b.billed_lkr, b.actual_u, b.billable_u, b.avg_rate,
            r.fuel_cons_econ, r.fuel_cons_typ, r.fuel_cons_basis, r.rate_basis,
            r.hr_wet_cents, r.hr_dry_cents, r.km_wet_cents, r.rate_cents, r.default_basis
       FROM b
       JOIN core.assets a ON a.id = b.asset_id
       LEFT JOIN core.projects p ON p.id = COALESCE(a.current_project_id, a.project_id, a.home_project_id)
       LEFT JOIN f ON f.asset_id = b.asset_id
       LEFT JOIN core.fleet_rental_rates r ON r.asset_id = b.asset_id
      WHERE b.billed_lkr > 0${projClause}
      ORDER BY b.billed_lkr DESC`,
    [yearStr, year, ...projArgs]
  );

  const flagged = [];
  for (const row of rows) {
    const unitBasis = resolveUnitBasis(row, row, null);
    const norm = resolveFuelNorm(row, null, unitBasis);
    const rate = resolveHireRate(row, unitBasis, row.avg_rate);
    const fUnits = fuelDerivedUnits(row.fuel_litres, norm, unitBasis);
    const realisticUnits = fUnits.typ > 0 ? fUnits.typ : num(row.actual_u);
    const earnedEst = r2(realisticUnits * rate.unit_rate);
    const standbyTopup = r2(Math.max(0, num(row.billed_lkr) - num(row.actual_u) * rate.unit_rate));
    const audit = computeFuelSanityAudit({
      fuelLitres: row.fuel_litres,
      fuelCost: row.fuel_cost,
      billedRevenue: row.billed_lkr,
      earnedRevenue: earnedEst,
      standbyTopup,
      billableUnits: row.billable_u,
      fuelMaxUnits: fUnits.max,
      unfuelledBilledMonths: row.fuel_litres <= 0 ? row.bill_months : 0,
      norm,
      unitBasis,
    });
    if (audit.status === 'MINIMUM_BILLING_INFLATION' || audit.status === 'LOW_FUEL_HIGH_REVENUE' || (row.fuel_litres <= 0 && row.billed_lkr > 200000)) {
      flagged.push({
        asset_id: Number(row.asset_id),
        code: row.code,
        registration: row.registration,
        ec_code: row.ec_code,
        category: row.category,
        project_name: row.project_name || 'Central Workshop',
        unit_basis: unitBasis,
        fuel_litres: r1(row.fuel_litres),
        fuel_cost: r2(row.fuel_cost),
        bill_months: row.bill_months,
        actual_units: r1(row.actual_u),
        billable_units: r1(row.billable_u),
        fuel_max_units: fUnits.max,
        billed_revenue: r2(row.billed_lkr),
        estimated_earned_revenue: earnedEst,
        revenue_gap: r2(num(row.billed_lkr) - earnedEst),
        status: audit.status,
        headline: audit.headline,
      });
    }
  }

  flagged.sort((a, b) => b.revenue_gap - a.revenue_gap);
  return {
    year,
    total_billed_assets: rows.length,
    flagged_count: flagged.length,
    total_revenue_gap_lkr: r2(flagged.reduce((s, x) => s + x.revenue_gap, 0)),
    flagged,
  };
}

function buildAnnualReportXlsxSheets(rep) {
  const ul = rep.rate_card.unit_label;
  return [
    {
      name: '1. Annual P&L Summary',
      columns: [
        { header: 'Metric', key: 'metric', width: 38 },
        { header: 'Value', key: 'value', width: 22 },
        { header: 'Notes', key: 'notes', width: 48 },
      ],
      rows: [
        { metric: 'Vehicle / Asset', value: `${rep.asset.code}${rep.asset.registration ? ' · ' + rep.asset.registration : ''}`, notes: `${rep.asset.category} (${rep.asset.project_name})` },
        { metric: 'Year', value: rep.year, notes: `Unit Basis: ${ul} · Rate: Rs ${rep.rate_card.hire_rate}/${ul} (${rep.rate_card.hire_rate_basis})` },
        { metric: `Total Verified Working ${ul}`, value: rep.working_units.total_verified, notes: `Fuel-derived: ${rep.working_units.total_fuel_derived} · Fuel max: ${rep.working_units.total_fuel_max} · Billed: ${rep.working_units.total_billable_billed}` },
        { metric: 'Total Fuel Burn (Litres)', value: rep.fuel.total_litres, notes: `Actual: ${rep.fuel.actual_burn_rate ?? '—'} ${rep.fuel.burn_rate_unit} vs Norm: ${rep.fuel.norm_burn_rate ?? '—'}` },
        { metric: 'Earned Work Revenue (Fuel-Validated)', value: rep.revenue.earned_work_revenue, notes: `Verified ${ul} × Rate (capped at fuel-possible max)` },
        { metric: 'Contractual Billed Revenue', value: rep.revenue.contractual_billed_revenue, notes: `Active Work: Rs ${rep.revenue.active_billed_revenue} + Standby Top-Up: Rs ${rep.revenue.standby_minimum_topup}` },
        { metric: 'Repair Job Cards Cost', value: rep.costs.repair_job_cards, notes: 'Labour + Material + Oil on Job Cards' },
        { metric: 'Preventive Services Cost', value: rep.costs.preventive_services, notes: 'Non-voided Service Jobs' },
        { metric: 'Direct Store & General Issues', value: rep.costs.direct_store_general, notes: 'Unlinked store issues + general consumables' },
        { metric: 'Direct Oil / Lubricants', value: rep.costs.direct_oil_lubricants, notes: 'Unlinked oil ledger issues' },
        { metric: 'Tyres & Batteries', value: rep.costs.tyres_batteries, notes: 'Distinct from cw.issues' },
        { metric: 'Hydraulic Internal Hoses', value: rep.costs.hydraulic_hoses, notes: 'Internal hydraulic hose invoices' },
        { metric: 'Fuel Cost (Diesel / Petrol)', value: rep.costs.fuel_cost, notes: `${rep.fuel.total_litres} L @ avg Rs ${rep.fuel.avg_price_per_litre}/L` },
        { metric: 'Driver & Other Costs', value: rep.costs.driver_other_cost, notes: 'Operator salary, bata, statutory' },
        { metric: 'TOTAL ANNUAL OPERATING COST', value: rep.costs.grand_total_cost, notes: `Rs ${rep.unit_economics.total_cost_per_unit}/${ul}` },
        { metric: 'NET PROFIT (EARNED REALITY)', value: rep.pnl.net_profit_earned, notes: `ROI: ${rep.pnl.roi_earned_pct ?? '—'}%` },
        { metric: 'NET PROFIT (CONTRACTUAL BILLED)', value: rep.pnl.net_profit_billed, notes: `ROI: ${rep.pnl.roi_billed_pct ?? '—'}%` },
        { metric: 'Fuel-Revenue Sanity Status', value: rep.sanity_audit.status, notes: rep.sanity_audit.headline },
      ],
    },
    {
      name: '2. Monthly Breakdown',
      columns: [
        { header: 'Month', key: 'ym', width: 12 },
        { header: `Working ${ul}`, key: 'working_units', width: 14 },
        { header: 'Unit Source', key: 'unit_source', width: 15 },
        { header: `Billed ${ul}`, key: 'billable_units', width: 13 },
        { header: 'Fuel (L)', key: 'fuel_litres', width: 12 },
        { header: 'Fuel Cost', key: 'fuel_cost', width: 14 },
        { header: 'Earned Rev', key: 'earned_revenue', width: 15 },
        { header: 'Billed Rev', key: 'billed_revenue', width: 15 },
        { header: 'Standby Top-Up', key: 'standby_topup', width: 15 },
        { header: 'Maintenance', key: 'maintenance_total', width: 15 },
        { header: 'Driver/Other', key: 'driver_other_cost', width: 14 },
        { header: 'Total Cost', key: 'total_cost', width: 15 },
        { header: 'Net Profit (Earned)', key: 'net_profit_earned', width: 17 },
        { header: 'Audit Flag', key: 'flag', width: 12 },
      ],
      rows: rep.monthly,
    },
    {
      name: '3. Maintenance & Services',
      columns: [
        { header: 'Date', key: 'date', width: 14 },
        { header: 'Kind', key: 'kind', width: 14 },
        { header: 'Ref / Job No', key: 'ref', width: 18 },
        { header: 'Description', key: 'description', width: 40 },
        { header: 'Total (LKR)', key: 'total', width: 16 },
      ],
      rows: [
        ...rep.job_cards.map((j) => ({ date: j.job_date, kind: 'Job Card', ref: j.job_no, description: j.description, total: j.total_cost })),
        ...rep.service_jobs.map((sv) => ({ date: sv.service_date, kind: 'Service', ref: sv.job_no || `SVC-${sv.id}`, description: sv.service_type, total: sv.grand_total })),
      ],
    },
    {
      name: '4. Fleet Bills & Sanity',
      columns: [
        { header: 'Month', key: 'month', width: 10 },
        { header: 'Invoice #', key: 'invoice_number', width: 20 },
        { header: 'Project', key: 'project_name', width: 24 },
        { header: 'Actual Units', key: 'actual_units', width: 14 },
        { header: 'Billable Units', key: 'billable_units', width: 14 },
        { header: 'Rate (LKR)', key: 'rate_lkr', width: 14 },
        { header: 'Billed (LKR)', key: 'billed_lkr', width: 16 },
        { header: 'BD Days', key: 'breakdown_days', width: 10 },
        { header: 'Status', key: 'status', width: 14 },
      ],
      rows: rep.fleet_bills,
    },
  ];
}

function renderAnnualReportPrintHtml(rep) {
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const m = (n) => 'Rs ' + (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const n1 = (v) => (Number(v) || 0).toLocaleString('en-US', { maximumFractionDigits: 1 });
  const ul = rep.rate_card.unit_label;
  const flagColor = rep.sanity_audit.validated ? '#065f46' : '#991b1b';
  const flagBg = rep.sanity_audit.validated ? '#ecfdf5' : '#fef2f2';

  return `<!doctype html><html><head><meta charset="utf-8"><title>Annual Vehicle P&amp;L — ${esc(rep.asset.code)} (${rep.year})</title>
<style>
  @page { size: A4 landscape; margin: 10mm; }
  body { font-family: Arial, sans-serif; font-size: 11px; color: #111; margin: 14px; }
  h1 { font-size: 16px; margin: 0 0 3px; }
  h3 { font-size: 12.5px; margin: 12px 0 5px; border-bottom: 1px solid #cbd5e1; padding-bottom: 3px; }
  table { width: 100%; border-collapse: collapse; margin-bottom: 10px; }
  th, td { border: 1px solid #cbd5e1; padding: 4px 6px; }
  th { background: #f1f5f9; text-align: left; }
  .num { text-align: right; }
  .kpi-grid { display: grid; grid-template-columns: repeat(5, 1fr); gap: 8px; margin: 10px 0; }
  .kpi { border: 1px solid #cbd5e1; border-radius: 6px; padding: 8px; background: #f8fafc; }
  .kpi .lbl { font-size: 10px; color: #475569; text-transform: uppercase; }
  .kpi .val { font-size: 14px; font-weight: 700; margin-top: 2px; }
  .banner { padding: 8px 10px; border-radius: 6px; margin: 8px 0; border: 1px solid ${flagColor}; background: ${flagBg}; color: ${flagColor}; }
  .bar { display: flex; justify-content: space-between; align-items: center; }
  @media print { .noprint { display: none; } }
</style></head><body>
<div class="bar">
  <div>
    <h1>Edward &amp; Christie (Pvt) Ltd — Single-Vehicle Annual P&amp;L, Fuel &amp; Working ${esc(ul)} Report (${rep.year})</h1>
    <div><b>${esc(rep.asset.code)}</b>${rep.asset.registration ? ' · ' + esc(rep.asset.registration) : ''} · ${esc(rep.asset.category)} · Site: ${esc(rep.asset.project_name)} · Hire Rate: <b>${m(rep.rate_card.hire_rate)}/${esc(ul)}</b> (${esc(rep.rate_card.hire_rate_basis)})</div>
  </div>
  <button class="noprint" onclick="window.print()" style="padding:6px 12px;cursor:pointer">🖨 Print / PDF</button>
</div>
<div class="banner"><b>Fuel-Revenue Sanity Audit [${esc(rep.sanity_audit.status)}]:</b> ${esc(rep.sanity_audit.headline)}</div>
<div class="kpi-grid">
  <div class="kpi"><div class="lbl">Verified Working ${esc(ul)}</div><div class="val">${n1(rep.working_units.total_verified)} ${esc(ul)}</div><div class="lbl">Fuel Max: ${n1(rep.working_units.total_fuel_max)} · Billed: ${n1(rep.working_units.total_billable_billed)}</div></div>
  <div class="kpi"><div class="lbl">Annual Fuel Burn</div><div class="val">${n1(rep.fuel.total_litres)} L</div><div class="lbl">${m(rep.fuel.total_cost)} · ${rep.fuel.actual_burn_rate ?? '—'} ${esc(rep.fuel.burn_rate_unit)}</div></div>
  <div class="kpi"><div class="lbl">Earned Work Revenue</div><div class="val">${m(rep.revenue.earned_work_revenue)}</div><div class="lbl">Billed: ${m(rep.revenue.contractual_billed_revenue)}</div></div>
  <div class="kpi"><div class="lbl">Total Annual Cost</div><div class="val">${m(rep.costs.grand_total_cost)}</div><div class="lbl">${m(rep.unit_economics.total_cost_per_unit)} / ${esc(ul)}</div></div>
  <div class="kpi"><div class="lbl">Net Profit (Earned)</div><div class="val" style="color:${rep.pnl.net_profit_earned >= 0 ? '#065f46' : '#991b1b'}">${m(rep.pnl.net_profit_earned)}</div><div class="lbl">Contractual: ${m(rep.pnl.net_profit_billed)}</div></div>
</div>
<h3>1 · 12-Month Breakdown (Jan–Dec ${rep.year})</h3>
<table>
  <thead><tr><th>Month</th><th class="num">Working ${esc(ul)}</th><th>Source</th><th class="num">Billed ${esc(ul)}</th><th class="num">Fuel (L)</th><th class="num">Fuel Cost</th><th class="num">Earned Rev</th><th class="num">Billed Rev</th><th class="num">Maintenance</th><th class="num">Driver/Other</th><th class="num">Total Cost</th><th class="num">Net (Earned)</th><th>Flag</th></tr></thead>
  <tbody>
    ${rep.monthly.map((x) => `<tr>
      <td><b>${esc(x.label)}</b></td>
      <td class="num">${n1(x.working_units)}</td>
      <td>${esc(x.unit_source)}</td>
      <td class="num">${n1(x.billable_units)}</td>
      <td class="num">${n1(x.fuel_litres)}</td>
      <td class="num">${m(x.fuel_cost)}</td>
      <td class="num">${m(x.earned_revenue)}</td>
      <td class="num">${m(x.billed_revenue)}</td>
      <td class="num">${m(x.maintenance_total)}</td>
      <td class="num">${m(x.driver_other_cost)}</td>
      <td class="num">${m(x.total_cost)}</td>
      <td class="num" style="font-weight:700;color:${x.net_profit_earned >= 0 ? '#065f46' : '#991b1b'}">${m(x.net_profit_earned)}</td>
      <td>${esc(x.flag)}</td>
    </tr>`).join('')}
  </tbody>
</table>
<h3>2 · Annual Cost Breakdown (Zero Double-Counting)</h3>
<table>
  <thead><tr><th>Component</th><th class="num">Annual Cost (LKR)</th><th class="num">Per ${esc(ul)}</th></tr></thead>
  <tbody>
    <tr><td>Repair Job Cards (Labour + Parts + Oil)</td><td class="num">${m(rep.costs.repair_job_cards)}</td><td class="num">${rep.working_units.total_verified > 0 ? m(rep.costs.repair_job_cards / rep.working_units.total_verified) : '—'}</td></tr>
    <tr><td>Preventive Services</td><td class="num">${m(rep.costs.preventive_services)}</td><td class="num">${rep.working_units.total_verified > 0 ? m(rep.costs.preventive_services / rep.working_units.total_verified) : '—'}</td></tr>
    <tr><td>Direct Store &amp; General Stock Issues</td><td class="num">${m(rep.costs.direct_store_general)}</td><td class="num">${rep.working_units.total_verified > 0 ? m(rep.costs.direct_store_general / rep.working_units.total_verified) : '—'}</td></tr>
    <tr><td>Direct Oil / Lubricants</td><td class="num">${m(rep.costs.direct_oil_lubricants)}</td><td class="num">${rep.working_units.total_verified > 0 ? m(rep.costs.direct_oil_lubricants / rep.working_units.total_verified) : '—'}</td></tr>
    <tr><td>Tyres &amp; Batteries</td><td class="num">${m(rep.costs.tyres_batteries)}</td><td class="num">${rep.working_units.total_verified > 0 ? m(rep.costs.tyres_batteries / rep.working_units.total_verified) : '—'}</td></tr>
    <tr><td>Hydraulic Internal Hoses</td><td class="num">${m(rep.costs.hydraulic_hoses)}</td><td class="num">${rep.working_units.total_verified > 0 ? m(rep.costs.hydraulic_hoses / rep.working_units.total_verified) : '—'}</td></tr>
    <tr><td>Fuel Burn (${n1(rep.fuel.total_litres)} L)</td><td class="num">${m(rep.costs.fuel_cost)}</td><td class="num">${m(rep.unit_economics.fuel_cost_per_unit)}</td></tr>
    <tr><td>Driver &amp; Other Costs</td><td class="num">${m(rep.costs.driver_other_cost)}</td><td class="num">${m(rep.unit_economics.driver_cost_per_unit)}</td></tr>
    <tr style="font-weight:700;background:#f1f5f9"><td>TOTAL ANNUAL OPERATING COST</td><td class="num">${m(rep.costs.grand_total_cost)}</td><td class="num">${m(rep.unit_economics.total_cost_per_unit)}</td></tr>
  </tbody>
</table>
</body></html>`;
}

async function buildFleetAnnualRealityReportPg(user, query = {}) {
  const core = coreDb();
  const ws = await workshopDb(user);
  const s = ws.schema;
  const year = /^\d{4}$/.test(String(query.year || '')) ? Number(query.year) : new Date().getFullYear();
  const yearStr = String(year);
  const projectId = query.project_id ? Number(query.project_id) : null;
  const rawTier = String(query.rate_tier || 'WET').trim().toUpperCase();
  const forcedTier = (rawTier === 'DRY' || rawTier === 'WET' || rawTier === 'FULLY_WET') ? rawTier : 'WET';
  const includeDrafts = query.include_drafts === '1' || query.include_drafts === 'true' || query.include_drafts === true;
  const q = String(query.q || '').trim().toLowerCase();

  const projClause = projectId ? ' AND COALESCE(a.current_project_id, a.project_id, a.home_project_id) = ?' : '';
  const projArgs = projectId ? [projectId] : [];

  const [assets, rates, stdRates, rcAgg, fuelAgg, billAgg, drvAgg, jcAgg, svcAgg, dirIssAgg, genAgg, dirOilAgg, tbAgg, hydAgg] = await Promise.all([
    safeAll(
      core,
      `SELECT a.id, a.code, a.registration, a.ec_code, a.category, a.type, a.model_no, a.brand, a.meter_type, a.status,
              p.name AS project_name
         FROM core.assets a
         LEFT JOIN core.projects p ON p.id = COALESCE(a.current_project_id, a.project_id, a.home_project_id)
        WHERE 1=1${projClause}
        ORDER BY a.code ASC`,
      projArgs
    ),
    safeAll(core, 'SELECT DISTINCT ON (asset_id) * FROM core.fleet_rental_rates ORDER BY asset_id, updated_at DESC NULLS LAST'),
    safeAll(core, 'SELECT * FROM core.standard_fuel_rates WHERE COALESCE(active, TRUE) = TRUE'),
    safeAll(
      core,
      `SELECT asset_id,
              COUNT(*)::int AS rc_months,
              COALESCE(SUM(COALESCE(coherent_worked_units, computed_worked_units, sheet_worked_units, 0)), 0)::double precision AS rc_units,
              COALESCE(SUM(COALESCE(hire_amount, 0)), 0)::double precision AS rc_hire_lkr
         FROM core.running_chart_monthly_summaries
        WHERE year_month LIKE ? AND asset_id IS NOT NULL
        GROUP BY asset_id`,
      [`${yearStr}-%`]
    ),
    safeAll(
      core,
      `SELECT asset_id,
              COUNT(DISTINCT LEFT(CAST(issue_date AS TEXT), 7))::int AS fuel_months,
              COALESCE(SUM(COALESCE(litres, 0)), 0)::double precision AS litres,
              COALESCE(SUM(COALESCE(total_cost_cents, cost_cents, 0)) / 100.0, 0)::double precision AS cost_lkr
         FROM core.fuel_issues
        WHERE LEFT(CAST(issue_date AS TEXT), 4) = ? AND asset_id IS NOT NULL
          AND NOT COALESCE(is_voided, FALSE) AND NOT COALESCE(voided, FALSE)
        GROUP BY asset_id`,
      [yearStr]
    ),
    safeAll(
      core,
      `SELECT asset_id,
              COALESCE(SUM(CASE WHEN UPPER(COALESCE(status, '')) IN ('FINAL', 'ISSUED', 'PAID', 'APPROVED') THEN COALESCE(rental_amount_cents, grand_total_cents, 0) / 100.0 ELSE 0 END), 0)::double precision AS confirmed_lkr,
              COALESCE(SUM(CASE WHEN UPPER(COALESCE(status, '')) = 'DRAFT' THEN COALESCE(rental_amount_cents, grand_total_cents, 0) / 100.0 ELSE 0 END), 0)::double precision AS draft_lkr,
              COALESCE(SUM(CASE WHEN UPPER(COALESCE(status, '')) IN ('FINAL', 'ISSUED', 'PAID', 'APPROVED') THEN COALESCE(actual_units, 0) ELSE 0 END), 0)::double precision AS conf_actual_u,
              COALESCE(SUM(CASE WHEN UPPER(COALESCE(status, '')) IN ('FINAL', 'ISSUED', 'PAID', 'APPROVED') THEN COALESCE(billable_units, 0) ELSE 0 END), 0)::double precision AS conf_billable_u,
              COALESCE(SUM(CASE WHEN UPPER(COALESCE(status, '')) = 'DRAFT' THEN COALESCE(billable_units, 0) ELSE 0 END), 0)::double precision AS draft_billable_u,
              COALESCE(AVG(COALESCE(rate_cents, 0) / 100.0), 0)::double precision AS avg_rate
         FROM core.fleet_bills
        WHERE year = ? AND asset_id IS NOT NULL
          AND UPPER(COALESCE(status, '')) NOT IN ('VOID', 'VOIDED', 'CANCELLED')
        GROUP BY asset_id`,
      [year]
    ),
    safeAll(
      core,
      `SELECT asset_id,
              COALESCE(SUM(COALESCE(amount, COALESCE(driver_salary, 0) + COALESCE(bata_ot, 0) + COALESCE(other_expenses, 0))), 0)::double precision AS cost_lkr
         FROM core.vehicle_driver_other_costs
        WHERE LEFT(CAST(COALESCE(month, CAST(date AS TEXT)) AS TEXT), 4) = ? AND asset_id IS NOT NULL
        GROUP BY asset_id`,
      [yearStr]
    ),
    safeAll(
      ws,
      `SELECT asset_id,
              COALESCE(SUM(COALESCE(labour_cost, 0) + COALESCE(material_cost, 0) + COALESCE(oil_cost, 0)), 0)::double precision AS cost_lkr
         FROM ${s}.job_cards
        WHERE LEFT(COALESCE(CAST(requested_at AS TEXT), CAST(created_at AS TEXT), ''), 4) = ? AND asset_id IS NOT NULL
          AND LOWER(COALESCE(status, '')) NOT IN ('rejected', 'cancelled')
        GROUP BY asset_id`,
      [yearStr]
    ),
    safeAll(
      ws,
      `SELECT asset_id, COALESCE(SUM(COALESCE(grand_total, 0)), 0)::double precision AS cost_lkr
         FROM ${s}.service_jobs
        WHERE LEFT(CAST(service_date AS TEXT), 4) = ? AND asset_id IS NOT NULL AND COALESCE(status, 'ACTIVE') <> 'VOIDED'
        GROUP BY asset_id`,
      [yearStr]
    ),
    safeAll(
      ws,
      `SELECT asset_id, COALESCE(SUM(COALESCE(total_cost, qty * COALESCE(unit_price, 0))), 0)::double precision AS cost_lkr
         FROM ${s}.issues
        WHERE LEFT(CAST(issue_date AS TEXT), 4) = ? AND asset_id IS NOT NULL AND COALESCE(voided, FALSE) = FALSE AND job_id IS NULL AND service_id IS NULL
        GROUP BY asset_id`,
      [yearStr]
    ),
    safeAll(
      ws,
      `SELECT asset_id, COALESCE(SUM(ABS(COALESCE(qty, 0)) * COALESCE(unit_price, 0)), 0)::double precision AS cost_lkr
         FROM ${s}.general_item_txns
        WHERE LEFT(CAST(txn_date AS TEXT), 4) = ? AND asset_id IS NOT NULL AND COALESCE(qty, 0) < 0
        GROUP BY asset_id`,
      [yearStr]
    ),
    safeAll(
      ws,
      `SELECT asset_id, COALESCE(SUM(ABS(COALESCE(qty, 0)) * COALESCE(unit_price, 0)), 0)::double precision AS cost_lkr
         FROM ${s}.stock_ledger
        WHERE kind = 'issue' AND LEFT(CAST(txn_date AS TEXT), 4) = ? AND asset_id IS NOT NULL AND COALESCE(voided, FALSE) = FALSE AND job_id IS NULL AND service_id IS NULL
        GROUP BY asset_id`,
      [yearStr]
    ),
    safeAll(
      ws,
      `SELECT asset_id, COALESCE(SUM(COALESCE(qty, 1) * COALESCE(unit_price, 0)), 0)::double precision AS cost_lkr
         FROM ${s}.tyre_battery_issues
        WHERE LEFT(CAST(issue_date AS TEXT), 4) = ? AND asset_id IS NOT NULL
        GROUP BY asset_id`,
      [yearStr]
    ),
    safeAll(
      core,
      `SELECT m."W1AssetID" AS asset_id,
              COALESCE(SUM(CASE WHEN COALESCE(inv."W1CostBasisAmount", 0) > 0 THEN inv."W1CostBasisAmount" ELSE COALESCE(inv."GrandTotal", 0) END), 0)::double precision AS cost_lkr
         FROM hydraulic."Invoices" inv
         JOIN hydraulic."Machines" m ON m."MachineID" = inv."MachineID"
        WHERE LEFT(CAST(inv."InvoiceDate" AS TEXT), 4) = ? AND COALESCE(inv."IsInternal"::int, 0) = 1
          AND UPPER(COALESCE(inv."Status", '')) NOT IN ('VOIDED', 'CANCELLED', 'DRAFT')
          AND m."W1AssetID" IS NOT NULL
        GROUP BY m."W1AssetID"`,
      [yearStr]
    ),
  ]);

  const mapBy = (list) => new Map(list.map((r) => [Number(r.asset_id), r]));
  const rateMap = mapBy(rates);
  const rcMap = mapBy(rcAgg);
  const fuelMap = mapBy(fuelAgg);
  const billMap = mapBy(billAgg);
  const drvMap = mapBy(drvAgg);
  const jcMap = mapBy(jcAgg);
  const svcMap = mapBy(svcAgg);
  const dirIssMap = mapBy(dirIssAgg);
  const genMap = mapBy(genAgg);
  const dirOilMap = mapBy(dirOilAgg);
  const tbMap = mapBy(tbAgg);
  const hydMap = mapBy(hydAgg);

  const rows = [];
  for (const a of assets) {
    const aid = Number(a.id);
    const fl = fuelMap.get(aid);
    const bl = billMap.get(aid);
    const rc = rcMap.get(aid);
    const maintCost = r2(
      num(jcMap.get(aid)?.cost_lkr) +
      num(svcMap.get(aid)?.cost_lkr) +
      num(dirIssMap.get(aid)?.cost_lkr) +
      num(genMap.get(aid)?.cost_lkr) +
      num(dirOilMap.get(aid)?.cost_lkr) +
      num(tbMap.get(aid)?.cost_lkr) +
      num(hydMap.get(aid)?.cost_lkr)
    );
    const fuelLitres = r1(num(fl?.litres));
    const fuelCost = r2(num(fl?.cost_lkr));
    const driverCost = r2(num(drvMap.get(aid)?.cost_lkr));
    const totalCost = r2(maintCost + fuelCost + driverCost);
    const confirmedBilled = r2(num(bl?.confirmed_lkr));
    const draftBilled = r2(num(bl?.draft_lkr));
    const rcUnits = r1(num(rc?.rc_units));
    const rcHire = r2(num(rc?.rc_hire_lkr));

    if (totalCost <= 0 && fuelLitres <= 0 && confirmedBilled <= 0 && draftBilled <= 0 && rcUnits <= 0) continue;

    if (q) {
      const hay = `${a.code || ''} ${a.registration || ''} ${a.ec_code || ''} ${a.category || ''} ${a.type || ''} ${a.project_name || ''}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }

    const rRow = rateMap.get(aid);
    const stdMatch = matchStandardFuelRate(stdRates, a);
    const unitBasis = resolveUnitBasis(rRow, a, stdMatch);
    const norm = resolveFuelNorm(rRow, stdMatch, unitBasis);
    const rateInfo = resolveHireRate(rRow, unitBasis, num(bl?.avg_rate), forcedTier);
    const fUnits = fuelDerivedUnits(fuelLitres, norm, unitBasis);

    let verifiedUnits = 0;
    let truthLevel = 'FUEL_DERIVED_EARNED';
    if (rcUnits > 0) {
      verifiedUnits = rcUnits;
      truthLevel = 'RUNNING_CHART_EXACT';
    } else if (fUnits.typ > 0) {
      verifiedUnits = fUnits.typ;
      truthLevel = confirmedBilled > 0 ? 'FINAL_BILL_VALIDATED' : 'FUEL_DERIVED_EARNED';
    } else if (num(bl?.conf_actual_u) > 0) {
      verifiedUnits = r1(num(bl.conf_actual_u));
      truthLevel = 'FINAL_BILL_VALIDATED';
    }

    const equivMonths = unitBasis === 'KM' ? r2(verifiedUnits / 2500) : r2(verifiedUnits / 120);
    const rawEarned = rcHire > 0 ? rcHire : r2(verifiedUnits * rateInfo.unit_rate);
    const fuelMaxRev = fUnits.max > 0 && rateInfo.unit_rate > 0 ? r2(fUnits.max * rateInfo.unit_rate) : null;
    const earnedRev = fuelMaxRev != null && rawEarned > fuelMaxRev ? fuelMaxRev : rawEarned;
    const billedShown = includeDrafts ? r2(confirmedBilled + draftBilled) : confirmedBilled;
    const billableShown = includeDrafts ? r1(num(bl?.conf_billable_u) + num(bl?.draft_billable_u)) : r1(num(bl?.conf_billable_u));
    const netProfitEarned = r2(earnedRev - totalCost);

    const sanity = computeFuelSanityAudit({
      fuelLitres,
      fuelCost,
      billedRevenue: billedShown,
      earnedRevenue: earnedRev,
      standbyTopup: r2(Math.max(0, billedShown - earnedRev)),
      billableUnits: billableShown,
      fuelMaxUnits: fUnits.max,
      unfuelledBilledMonths: billedShown > 0 && fuelLitres <= 0 ? 1 : 0,
      norm,
      unitBasis,
    });

    rows.push({
      asset_id: aid,
      code: a.code,
      registration: a.registration,
      ec_code: a.ec_code,
      category: a.category || rRow?.category_name || a.type || 'Fleet Asset',
      project_name: a.project_name || 'Central Workshop',
      unit_basis: unitBasis,
      unit_label: unitBasis === 'KM' ? 'KM' : 'Hrs',
      hire_rate: rateInfo.unit_rate,
      rate_tier: rateInfo.basis,
      truth_level: truthLevel,
      fuel_litres: fuelLitres,
      verified_units: verifiedUnits,
      equivalent_working_months: equivMonths,
      earned_revenue: earnedRev,
      confirmed_billed_revenue: confirmedBilled,
      draft_billed_revenue: draftBilled,
      maintenance_cost: maintCost,
      fuel_cost: fuelCost,
      driver_cost: driverCost,
      total_cost: totalCost,
      net_profit_earned: netProfitEarned,
      cost_per_unit: verifiedUnits > 0 ? r2(totalCost / verifiedUnits) : 0,
      sanity_status: sanity.status,
    });
  }

  rows.sort((a, b) => b.total_cost - a.total_cost);
  const sum = (fn) => r2(rows.reduce((acc, x) => acc + fn(x), 0));
  return {
    year,
    rate_tier: forcedTier,
    include_drafts: includeDrafts,
    count: rows.length,
    totals: {
      fuel_litres: r1(rows.reduce((acc, x) => acc + x.fuel_litres, 0)),
      earned_revenue: sum((x) => x.earned_revenue),
      confirmed_billed_revenue: sum((x) => x.confirmed_billed_revenue),
      draft_billed_revenue: sum((x) => x.draft_billed_revenue),
      maintenance_cost: sum((x) => x.maintenance_cost),
      fuel_cost: sum((x) => x.fuel_cost),
      driver_cost: sum((x) => x.driver_cost),
      total_cost: sum((x) => x.total_cost),
      net_profit_earned: sum((x) => x.net_profit_earned),
    },
    rows,
  };
}

function buildFleetAnnualXlsxSheets(fleetRep) {
  return [
    {
      name: `Fleet Annual P&L ${fleetRep.year}`,
      columns: [
        { header: 'Asset Code', key: 'code', width: 14 },
        { header: 'Registration', key: 'registration', width: 14 },
        { header: 'Category', key: 'category', width: 18 },
        { header: 'Site / Project', key: 'project_name', width: 22 },
        { header: 'Revenue Source', key: 'truth_level', width: 20 },
        { header: 'Fuel (L)', key: 'fuel_litres', width: 12 },
        { header: 'Working Units', key: 'verified_units', width: 14 },
        { header: 'Unit', key: 'unit_label', width: 8 },
        { header: 'Equiv. Months', key: 'equivalent_working_months', width: 14 },
        { header: 'Hire Rate', key: 'hire_rate', width: 12 },
        { header: 'Earned Revenue (LKR)', key: 'earned_revenue', width: 18 },
        { header: 'Confirmed Final Bills', key: 'confirmed_billed_revenue', width: 18 },
        { header: 'Unapproved Draft Bills', key: 'draft_billed_revenue', width: 18 },
        { header: 'Maintenance Cost', key: 'maintenance_cost', width: 16 },
        { header: 'Fuel Cost', key: 'fuel_cost', width: 15 },
        { header: 'Driver Cost', key: 'driver_cost', width: 14 },
        { header: 'Total Cost', key: 'total_cost', width: 16 },
        { header: 'Net Profit (Earned)', key: 'net_profit_earned', width: 18 },
        { header: 'Sanity Status', key: 'sanity_status', width: 24 },
      ],
      rows: fleetRep.rows,
    },
  ];
}

module.exports = {
  buildSingleVehicleAnnualReportPg,
  scanAnnualFuelRevenueAnomaliesPg,
  buildFleetAnnualRealityReportPg,
  buildAnnualReportXlsxSheets,
  buildFleetAnnualXlsxSheets,
  renderAnnualReportPrintHtml,
  computeFuelSanityAudit,
  fuelDerivedUnits,
  resolveFuelNorm,
  resolveHireRate,
  resolveAllHireRates,
  resolveUnitBasis,
  isConfirmedBillStatus,
};
