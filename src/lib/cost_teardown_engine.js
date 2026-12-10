'use strict';

/**
 * Canonical Cost Teardown Financial Aggregation Engine (Stage 2 v3 — Strict Excl.-Fuel, 4 Maintenance Pillars & Service Data Integration)
 *
 * Financial & Business Rules:
 *   1. Fuel Cost is tracked/billed separately — NEVER added to Maintenance Cost and NEVER deducted
 *      from Hiring Revenue.
 *   2. Core Maintenance & Net Calculation (4 Dedicated Maintenance Pillars):
 *        - Pillar 1: General Repair Cost      = Non-service Job Cards (labour + parts + oil)
 *                                             + Direct Non-Job/Non-Service Store Issues (net of returns)
 *                                             + Direct Non-Job/Non-Service Oil Issues
 *        - Pillar 2: Hose Repair Cost         = Hydraulic Hose Shop internal finalized invoices (via assetBridge)
 *        - Pillar 3: Service Cost (DEDICATED) = Active Preventive/Scheduled Services (oils + filters + parts
 *                                             + labour/sundry + external vendor charge, excluding VOIDED)
 *                                             + Standalone unlinked `type = 'service'` Job Cards
 *        - Pillar 4: Other Maintenance Cost   = Tyre & Battery Issues + Direct General Items
 *                                             + Non-service Job General / External / Other
 *                                             + Unposted CCOM Outsourcing (excluding service-linked external bills)
 *                                             + Vehicle Other Expenses (vehicle_driver_other_costs)
 *        - Total Maintenance Cost             = General Repair + Hose Repair + Service Cost + Other Maintenance
 *        - Net Profit (Excl. Fuel)            = Hiring Revenue - Total Maintenance Cost
 *   3. Idle / Non-Hiring Vehicle Visibility & Operational Working Detection:
 *        - Financial Status: ACTIVE_EARNING (Rev > 0), IDLE_COST_DRAIN (Rev == 0 & Maint != 0),
 *          FUEL_ONLY (Rev == 0 & Maint == 0 & Fuel != 0), ZERO_ACTIVITY (all == 0).
 *        - Operational Status: distinguishes WORKING_BILLED, WORKING_UNBILLED (fuel/meter/condition
 *          evidence with Rs 0 bill -> missed-billing alert!), IDLE_COST_DRAIN (truly idle / yard test fuel),
 *          IDLE_YARD_FUEL, SUPPORT_WORKING, HIRED_IN_WORKING, SITE_TRANSFER, ZERO_ACTIVITY.
 *        - Split Totals exposed at Overall, Section, Monthly (12-Mo), and Yearly (YoY) levels:
 *            Active Fleet Net Profit - Idle/Non-Hiring Repair Drain - Unallocated Maint === Overall Net (Excl. Fuel)
 *            Separate Fuel Cost Total (informational, never deducted)
 *
 * Design Guarantees:
 *   - Integer-cents arithmetic throughout; rounds to 2 decimals only at output serialization.
 *   - Zero double-counting across service_jobs, job_cards (type='service'), issues (service_id),
 *     stock_ledger (consumer_type='service' / service_id / Service record #), general_item_txns, and CCOM.
 *   - Non-blocking +/-2-day Service Overlap Advisory surfaced in `diagnostics.service_overlap_warnings`.
 *   - Quarantines corrupted pre-2020 / post-2035 dates into `diagnostics.date_anomalies`.
 */

const { get, all, run, tx } = require('../db');
const config = require('../config');
const scope = require('./scope');
const siteAttribution = require('./site_attribution');
const { VALID_ROLES } = require('../migrate/083_cost_teardown_fleet_role');

const MIN_VALID_YEAR = 2020;
const MAX_VALID_YEAR = 2035;
const MIN_VALID_DATE = `${MIN_VALID_YEAR}-01-01`;
const MAX_VALID_DATE = `${MAX_VALID_YEAR}-12-31`;

const DEFAULT_WORKING_FUEL_LITRES = 50;
const DEFAULT_WORKING_FUEL_SLIPS = 3;

const MONTH_NAMES = [
  '', 'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const MONTH_SHORT = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// ---------------------------------------------------------------------------
// Utility Helpers
// ---------------------------------------------------------------------------

function toCents(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

function fromCents(cents) {
  return Math.round(Number(cents) || 0) / 100;
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function round1(n) {
  return Math.round((Number(n) || 0) * 10) / 10;
}

function hasTable(name) {
  return !!get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name);
}

function hasColumn(table, col) {
  if (!hasTable(table)) return false;
  return all(`PRAGMA table_info("${table}")`).some((c) => c.name === col);
}

function isValidIsoDate(d) {
  return typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= MIN_VALID_DATE && d <= MAX_VALID_DATE;
}

function isoDateToDayNum(iso) {
  if (!isValidIsoDate(iso)) return null;
  const y = Number(iso.slice(0, 4));
  const m = Number(iso.slice(5, 7));
  const d = Number(iso.slice(8, 10));
  return Math.floor(Date.UTC(y, m - 1, d) / 86400000);
}

function shiftIsoDate(iso, deltaDays) {
  const num = isoDateToDayNum(iso);
  if (num == null) return iso;
  const dt = new Date((num + deltaDays) * 86400000);
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

function lastDayOfMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function pad2(n) {
  return String(Number(n) || 0).padStart(2, '0');
}

function resolvePeriodSpec(opts = {}) {
  const now = new Date();
  const mode = String(opts.mode || 'month').toLowerCase();

  if (mode === 'month') {
    const year = Number(opts.year) || now.getFullYear();
    const month = Number(opts.month) || (now.getMonth() + 1);
    const ym = `${year}-${pad2(month)}`;
    const fromDate = `${ym}-01`;
    const toDate = `${ym}-${pad2(lastDayOfMonth(year, month))}`;
    return {
      mode: 'month',
      year,
      month,
      ym,
      fromDate,
      toDate,
      fromYm: ym,
      toYm: ym,
      label: `${MONTH_NAMES[month] || ym} ${year}`,
    };
  }

  if (mode === 'year') {
    const year = Number(opts.year) || now.getFullYear();
    return {
      mode: 'year',
      year,
      month: null,
      ym: null,
      fromDate: `${year}-01-01`,
      toDate: `${year}-12-31`,
      fromYm: `${year}-01`,
      toYm: `${year}-12`,
      label: `FY ${year} (Jan – Dec ${year})`,
    };
  }

  if (mode === 'yoy') {
    let years = [];
    if (Array.isArray(opts.years)) {
      years = opts.years.map(Number).filter((y) => Number.isInteger(y) && y >= MIN_VALID_YEAR && y <= MAX_VALID_YEAR);
    } else if (typeof opts.years === 'string' && opts.years.trim()) {
      years = opts.years.split(',').map((x) => Number(x.trim())).filter((y) => Number.isInteger(y) && y >= MIN_VALID_YEAR && y <= MAX_VALID_YEAR);
    }
    if (!years.length) {
      years = discoverValidYears();
      if (!years.length) years = [now.getFullYear()];
    }
    years = [...new Set(years)].sort((a, b) => a - b);
    const minY = years[0];
    const maxY = years[years.length - 1];
    return {
      mode: 'yoy',
      years,
      year: maxY,
      month: null,
      ym: null,
      fromDate: `${minY}-01-01`,
      toDate: `${maxY}-12-31`,
      fromYm: `${minY}-01`,
      toYm: `${maxY}-12`,
      label: years.length > 1 ? `Year-over-Year (${minY} – ${maxY})` : `FY ${minY}`,
    };
  }

  if (mode === 'lifetime') {
    return {
      mode: 'lifetime',
      year: null,
      month: null,
      ym: null,
      fromDate: MIN_VALID_DATE,
      toDate: MAX_VALID_DATE,
      fromYm: `${MIN_VALID_YEAR}-01`,
      toYm: `${MAX_VALID_YEAR}-12`,
      label: 'Lifetime (All Valid Operational Data)',
    };
  }

  // Custom date range
  const fromDate = /^\d{4}-\d{2}-\d{2}$/.test(String(opts.from || opts.fromDate || ''))
    ? String(opts.from || opts.fromDate)
    : `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-01`;
  const toDate = /^\d{4}-\d{2}-\d{2}$/.test(String(opts.to || opts.toDate || ''))
    ? String(opts.to || opts.toDate)
    : `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(lastDayOfMonth(now.getFullYear(), now.getMonth() + 1))}`;
  const [f, t] = fromDate <= toDate ? [fromDate, toDate] : [toDate, fromDate];
  return {
    mode: 'custom',
    year: Number(f.slice(0, 4)),
    month: null,
    ym: null,
    fromDate: f,
    toDate: t,
    fromYm: f.slice(0, 7),
    toYm: t.slice(0, 7),
    label: `${f} to ${t}`,
  };
}

// ---------------------------------------------------------------------------
// Core Financial Bucket (Strictly Excl.-Fuel Maintenance + Separate Fuel)
// ---------------------------------------------------------------------------

function emptyBucketCents() {
  return {
    // Pillar 1: General Repair Cost
    job_labour_cents: 0,
    job_parts_cents: 0,
    job_oil_cents: 0,
    direct_issues_cents: 0,
    direct_oil_cents: 0,

    // Pillar 2: Hose Repair Cost
    hose_repair_cents: 0,
    hose_verified_cents: 0,
    hose_pending_cents: 0,
    hose_our_cost_cents: 0,
    hose_billed_cents: 0,
    hose_savings_cents: 0,
    hose_count: 0,

    // Pillar 3: Service Cost (Dedicated Preventive & Scheduled Maintenance Pillar)
    service_cents: 0,
    service_oils_cents: 0,
    service_filters_cents: 0,
    service_parts_cents: 0,
    service_labour_sundry_cents: 0,
    service_external_cents: 0,
    service_fallback_cents: 0,
    service_job_card_cents: 0,
    service_internal_count: 0,
    service_external_count: 0,
    service_job_card_count: 0,

    // Pillar 4: Other Repair / Maintenance Costs (Excl. Service Cost)
    tyre_battery_cents: 0,
    direct_general_cents: 0,
    job_general_cents: 0,
    job_external_cents: 0,
    job_other_cents: 0,
    ccom_unposted_cents: 0,
    driver_other_cents: 0,

    // Separate Informational Stream: Fuel Cost (NEVER deducted from Hiring Revenue)
    fuel_cost_cents: 0,
    fuel_litres: 0,
    fuel_count: 0,

    // Hiring Revenue
    hiring_revenue_cents: 0,
    hiring_rental_cents: 0,
    hiring_fuel_recharge_cents: 0,
    hiring_breakdown_deduct_cents: 0,
    hiring_credit_notes_cents: 0,
    hiring_tax_cents: 0,
    hiring_gross_billed_cents: 0,
    hiring_direct_cents: 0,
    hiring_bill_count: 0,

    // Operational counts
    job_count: 0,
    service_count: 0,
    tb_count: 0,
    driver_other_count: 0,
    unpriced_lines: 0,
  };
}

function computeBucketPillars(b) {
  const general =
    b.job_labour_cents +
    b.job_parts_cents +
    b.job_oil_cents +
    b.direct_issues_cents +
    b.direct_oil_cents;

  const hose = b.hose_repair_cents;

  const service = b.service_cents;

  const otherMaint =
    b.tyre_battery_cents +
    b.direct_general_cents +
    b.job_general_cents +
    b.job_external_cents +
    b.job_other_cents +
    b.ccom_unposted_cents +
    b.driver_other_cents;

  const totalMaint = general + hose + service + otherMaint;
  const fuel = b.fuel_cost_cents;
  const revenue = b.hiring_revenue_cents;
  // Rule 1 & 2: Fuel is NEVER deducted from Hiring Revenue!
  const netProfitExclFuel = revenue - totalMaint;

  return { general, hose, service, otherMaint, totalMaint, fuel, revenue, netProfitExclFuel };
}

function finalizeBucket(b) {
  const { general, hose, service, otherMaint, totalMaint, fuel, revenue, netProfitExclFuel } = computeBucketPillars(b);
  const marginPct = revenue > 0 ? Math.round((netProfitExclFuel / revenue) * 1000) / 10 : null;

  return {
    // 4 Dedicated Maintenance Pillars + Total Maintenance (Excl. Fuel)
    general_repair_cost: fromCents(general),
    hose_repair_cost: fromCents(hose),
    service_cost: fromCents(service),
    other_maintenance_cost: fromCents(otherMaint),
    total_maintenance_cost: fromCents(totalMaint),
    total_cost: fromCents(totalMaint), // Strictly equals total_maintenance_cost (Excl. Fuel)

    // Hiring Revenue & Net P/L (Excl. Fuel)
    hiring_revenue: fromCents(revenue),
    net_profit_excl_fuel: fromCents(netProfitExclFuel),
    net_profit: fromCents(netProfitExclFuel), // Alias — strictly Excl. Fuel
    profit_margin_pct: marginPct,
    is_profitable: netProfitExclFuel >= 0,

    // Separate Informational Fuel Stream (NEVER deducted)
    fuel_cost: fromCents(fuel),
    fuel_litres: round2(b.fuel_litres),
    fuel_not_deducted: true,

    // Exact integer cents for lossless reconciliation / testing
    cents: {
      general_repair: general,
      hose_repair: hose,
      service_cost: service,
      other_maintenance: otherMaint,
      total_maintenance: totalMaint,
      total_cost: totalMaint,
      hiring_revenue: revenue,
      net_profit_excl_fuel: netProfitExclFuel,
      net_profit: netProfitExclFuel,
      fuel_cost: fuel,
    },

    // Transparent sub-breakdowns
    general_breakdown: {
      job_labour: fromCents(b.job_labour_cents),
      job_parts: fromCents(b.job_parts_cents),
      job_oil: fromCents(b.job_oil_cents),
      direct_issues: fromCents(b.direct_issues_cents),
      direct_oil: fromCents(b.direct_oil_cents),
    },
    service_breakdown: {
      oils: fromCents(b.service_oils_cents),
      filters: fromCents(b.service_filters_cents),
      parts_consumables: fromCents(b.service_parts_cents),
      labour_sundry: fromCents(b.service_labour_sundry_cents),
      external_vendor: fromCents(b.service_external_cents),
      fallback_grand: fromCents(b.service_fallback_cents),
      service_job_cards: fromCents(b.service_job_card_cents),
      internal_count: b.service_internal_count,
      external_count: b.service_external_count,
      job_card_count: b.service_job_card_count,
    },
    other_maintenance_breakdown: {
      tyre_battery: fromCents(b.tyre_battery_cents),
      direct_general: fromCents(b.direct_general_cents),
      job_general: fromCents(b.job_general_cents),
      job_external: fromCents(b.job_external_cents),
      job_other: fromCents(b.job_other_cents),
      ccom_outsourcing: fromCents(b.ccom_unposted_cents),
      driver_other: fromCents(b.driver_other_cents),
    },
    hose_breakdown: {
      verified: fromCents(b.hose_verified_cents),
      pending: fromCents(b.hose_pending_cents),
      our_cost: fromCents(b.hose_our_cost_cents),
      billed: fromCents(b.hose_billed_cents),
      market_savings: fromCents(b.hose_savings_cents),
      invoice_count: b.hose_count,
    },
    hiring_breakdown: {
      rental_gross: fromCents(b.hiring_rental_cents),
      breakdown_deductions: fromCents(b.hiring_breakdown_deduct_cents),
      credit_notes: fromCents(b.hiring_credit_notes_cents),
      fuel_recharge: fromCents(b.hiring_fuel_recharge_cents),
      taxes_sscl_vat: fromCents(b.hiring_tax_cents),
      gross_billed_incl_tax: fromCents(b.hiring_gross_billed_cents),
      direct_manual_revenue: fromCents(b.hiring_direct_cents),
      bill_count: b.hiring_bill_count,
    },
    counts: {
      jobs: b.job_count,
      services: b.service_count,
      tyre_battery: b.tb_count,
      driver_other: b.driver_other_count,
      hose_invoices: b.hose_count,
      fuel_issues: b.fuel_count,
      hire_bills: b.hiring_bill_count,
      unpriced_lines: b.unpriced_lines,
    },
  };
}

function addIntoBucket(target, delta) {
  for (const k of Object.keys(target)) {
    if (typeof delta[k] === 'number') target[k] += delta[k];
  }
}

function bucketHasAnyActivity(b) {
  const { totalMaint, fuel, revenue } = computeBucketPillars(b);
  return (
    totalMaint !== 0 ||
    fuel !== 0 ||
    revenue !== 0 ||
    b.fuel_litres !== 0 ||
    b.hose_billed_cents !== 0 ||
    b.job_count > 0 ||
    b.service_count > 0 ||
    b.tb_count > 0 ||
    b.driver_other_count > 0 ||
    b.hose_count > 0 ||
    b.fuel_count > 0 ||
    b.hiring_bill_count > 0
  );
}

// ---------------------------------------------------------------------------
// Active Earning vs Idle/Non-Earning Split Accumulator
// ---------------------------------------------------------------------------

function emptySplitCents() {
  return {
    active_earning_count: 0,
    idle_cost_drain_count: 0,
    working_unbilled_count: 0,
    truly_idle_drain_count: 0,
    support_drain_count: 0,
    fuel_only_count: 0,
    zero_activity_count: 0,

    active_hiring_revenue_cents: 0,
    active_maintenance_cents: 0,
    idle_repair_drain_cents: 0,
    idle_hiring_fleet_drain_cents: 0,
    truly_idle_hiring_drain_cents: 0,
    working_unbilled_hiring_drain_cents: 0,
    support_non_hiring_drain_cents: 0,
    unallocated_maintenance_cents: 0,
    separate_fuel_cents: 0,
    separate_fuel_litres: 0,
  };
}

function classifyVehiclePeriod(asset, bucket, ops, thresholds) {
  const { totalMaint, fuel, revenue } = computeBucketPillars(bucket);
  const litres = round2(bucket.fuel_litres);
  const slips = Number(bucket.fuel_count) || 0;
  const minM = ops && ops.min_meter != null ? Number(ops.min_meter) : null;
  const maxM = ops && ops.max_meter != null ? Number(ops.max_meter) : null;
  const meterDelta = (minM != null && maxM != null && maxM > minM) ? round1(maxM - minM) : 0;
  const workingDays = (ops && Number(ops.working_condition_days)) || 0;
  const activeAllocs = (ops && Number(ops.active_allocations)) || 0;

  const hasWorkingEvidence =
    slips >= thresholds.workingFuelSlips ||
    litres >= thresholds.workingFuelLitres ||
    meterDelta > 0 ||
    workingDays > 0;

  const fleetRole = (asset && asset.fleet_role) || 'HIRING_FLEET';
  const ownership = (asset && asset.ownership) || 'OWNED';

  // Financial Activity Bucket (4 exact states matching Rule 3; uses !== 0 so negative credit/correction slips reconcile)
  let activityStatus;
  if (revenue > 0) activityStatus = 'ACTIVE_EARNING';
  else if (totalMaint !== 0) activityStatus = 'IDLE_COST_DRAIN';
  else if (fuel !== 0 || litres !== 0) activityStatus = 'FUEL_ONLY';
  else activityStatus = 'ZERO_ACTIVITY';

  // Operational Working Status (separates Working-Unbilled from Truly Idle / Yard Test Fuel)
  let operationalStatus;
  if (fleetRole === 'SITE_TRANSFER') {
    operationalStatus = 'SITE_TRANSFER';
  } else if (revenue > 0) {
    operationalStatus = 'WORKING_BILLED';
  } else if (hasWorkingEvidence) {
    if (ownership === 'HIRED') operationalStatus = 'HIRED_IN_WORKING';
    else if (fleetRole === 'SUPPORT_NON_HIRING') operationalStatus = 'SUPPORT_WORKING';
    else operationalStatus = 'WORKING_UNBILLED';
  } else if (totalMaint !== 0) {
    operationalStatus = 'IDLE_COST_DRAIN';
  } else if (fuel !== 0 || litres !== 0) {
    operationalStatus = 'IDLE_YARD_FUEL';
  } else {
    operationalStatus = 'ZERO_ACTIVITY';
  }

  return {
    activity_status: activityStatus,
    operational_status: operationalStatus,
    possible_missed_billing: operationalStatus === 'WORKING_UNBILLED',
    is_zero_activity: activityStatus === 'ZERO_ACTIVITY' && !bucketHasAnyActivity(bucket),
    working_signals: {
      fuel_slips: slips,
      fuel_litres: litres,
      meter_delta: meterDelta,
      working_condition_days: workingDays,
      active_allocations: activeAllocs,
      has_working_evidence: hasWorkingEvidence,
    },
  };
}

function accumulateVehicleIntoSplit(split, asset, bucket, classification) {
  const { totalMaint, fuel, revenue } = computeBucketPillars(bucket);
  const fleetRole = (asset && asset.fleet_role) || 'HIRING_FLEET';

  split.separate_fuel_cents += fuel;
  split.separate_fuel_litres += Number(bucket.fuel_litres) || 0;

  if (classification.operational_status === 'WORKING_UNBILLED') {
    split.working_unbilled_count++;
  }

  if (revenue > 0) {
    split.active_earning_count++;
    split.active_hiring_revenue_cents += revenue;
    split.active_maintenance_cents += totalMaint;
  } else if (totalMaint !== 0) {
    split.idle_cost_drain_count++;
    split.idle_repair_drain_cents += totalMaint;
    if (fleetRole === 'SUPPORT_NON_HIRING' || fleetRole === 'SITE_TRANSFER') {
      split.support_drain_count++;
      split.support_non_hiring_drain_cents += totalMaint;
    } else {
      split.idle_hiring_fleet_drain_cents += totalMaint;
      if (classification.operational_status === 'WORKING_UNBILLED') {
        split.working_unbilled_hiring_drain_cents += totalMaint;
      } else {
        split.truly_idle_drain_count++;
        split.truly_idle_hiring_drain_cents += totalMaint;
      }
    }
  } else if (fuel !== 0 || (Number(bucket.fuel_litres) || 0) !== 0) {
    split.fuel_only_count++;
  } else {
    split.zero_activity_count++;
  }
}

function accumulateUnallocatedIntoSplit(split, unallocBucket) {
  if (!unallocBucket) return;
  const { totalMaint, fuel, revenue } = computeBucketPillars(unallocBucket);
  split.unallocated_maintenance_cents += totalMaint;
  split.active_hiring_revenue_cents += revenue;
  split.separate_fuel_cents += fuel;
  split.separate_fuel_litres += Number(unallocBucket.fuel_litres) || 0;
}

function finalizeSplit(split) {
  const activeNetC = split.active_hiring_revenue_cents - split.active_maintenance_cents;
  const totalMaintAllC =
    split.active_maintenance_cents +
    split.idle_repair_drain_cents +
    split.unallocated_maintenance_cents;
  const overallNetC = split.active_hiring_revenue_cents - totalMaintAllC;
  const activeMarginPct = split.active_hiring_revenue_cents > 0
    ? Math.round((activeNetC / split.active_hiring_revenue_cents) * 1000) / 10
    : null;
  const overallMarginPct = split.active_hiring_revenue_cents > 0
    ? Math.round((overallNetC / split.active_hiring_revenue_cents) * 1000) / 10
    : null;

  return {
    counts: {
      active_earning: split.active_earning_count,
      idle_cost_drain: split.idle_cost_drain_count,
      working_unbilled: split.working_unbilled_count,
      truly_idle_drain: split.truly_idle_drain_count,
      support_drain: split.support_drain_count,
      fuel_only: split.fuel_only_count,
      zero_activity: split.zero_activity_count,
    },
    active_hiring_revenue: fromCents(split.active_hiring_revenue_cents),
    active_maintenance_cost: fromCents(split.active_maintenance_cents),
    active_fleet_net_profit: fromCents(activeNetC),
    active_margin_pct: activeMarginPct,

    idle_repair_drain: fromCents(split.idle_repair_drain_cents),
    idle_drain_breakdown: {
      idle_hiring_fleet: fromCents(split.idle_hiring_fleet_drain_cents),
      truly_idle_hiring: fromCents(split.truly_idle_hiring_drain_cents),
      working_unbilled_hiring: fromCents(split.working_unbilled_hiring_drain_cents),
      support_non_hiring: fromCents(split.support_non_hiring_drain_cents),
    },
    unallocated_maintenance_cost: fromCents(split.unallocated_maintenance_cents),
    total_maintenance_all: fromCents(totalMaintAllC),

    overall_net_excl_fuel: fromCents(overallNetC),
    overall_margin_pct: overallMarginPct,

    separate_fuel_cost: fromCents(split.separate_fuel_cents),
    separate_fuel_litres: round2(split.separate_fuel_litres),
    fuel_not_deducted: true,

    cents: {
      active_hiring_revenue: split.active_hiring_revenue_cents,
      active_maintenance: split.active_maintenance_cents,
      active_fleet_net_profit: activeNetC,
      idle_repair_drain: split.idle_repair_drain_cents,
      idle_hiring_fleet_drain: split.idle_hiring_fleet_drain_cents,
      support_non_hiring_drain: split.support_non_hiring_drain_cents,
      unallocated_maintenance: split.unallocated_maintenance_cents,
      total_maintenance_all: totalMaintAllC,
      overall_net_excl_fuel: overallNetC,
      separate_fuel: split.separate_fuel_cents,
    },
  };
}

// ---------------------------------------------------------------------------
// Canonical SQL Expressions
// ---------------------------------------------------------------------------

const JOB_DATE_EXPR = `substr(COALESCE(NULLIF(TRIM(j.completed_at), ''), NULLIF(TRIM(j.closed_at), ''), NULLIF(TRIM(j.started_at), ''), NULLIF(TRIM(j.requested_at), ''), j.created_at), 1, 10)`;

function buildFuelCostCentsExpr(alias = 'fi') {
  const hasTcc = hasColumn('fuel_issues', 'total_cost_cents');
  const hasCc = hasColumn('fuel_issues', 'cost_cents');
  const hasTp = hasColumn('fuel_issues', 'total_price');
  const hasFpc = hasColumn('fuel_issues', 'fuel_price_cents');
  const hasPplc = hasColumn('fuel_issues', 'price_per_litre_cents');
  const hasUp = hasColumn('fuel_issues', 'unit_price');

  const cases = [];
  if (hasTcc) cases.push(`WHEN COALESCE(${alias}.total_cost_cents, 0) <> 0 THEN ${alias}.total_cost_cents`);
  if (hasCc) cases.push(`WHEN COALESCE(${alias}.cost_cents, 0) <> 0 THEN ${alias}.cost_cents`);
  if (hasTp) cases.push(`WHEN COALESCE(${alias}.total_price, 0) <> 0 THEN CAST(ROUND(${alias}.total_price * 100) AS INTEGER)`);
  if (hasFpc && hasPplc) {
    cases.push(`WHEN COALESCE(${alias}.fuel_price_cents, ${alias}.price_per_litre_cents, 0) > 0 THEN CAST(ROUND(COALESCE(${alias}.litres, 0) * COALESCE(NULLIF(${alias}.fuel_price_cents, 0), ${alias}.price_per_litre_cents)) AS INTEGER)`);
  } else if (hasFpc) {
    cases.push(`WHEN COALESCE(${alias}.fuel_price_cents, 0) > 0 THEN CAST(ROUND(COALESCE(${alias}.litres, 0) * ${alias}.fuel_price_cents) AS INTEGER)`);
  } else if (hasPplc) {
    cases.push(`WHEN COALESCE(${alias}.price_per_litre_cents, 0) > 0 THEN CAST(ROUND(COALESCE(${alias}.litres, 0) * ${alias}.price_per_litre_cents) AS INTEGER)`);
  }
  if (hasUp) cases.push(`ELSE CAST(ROUND(COALESCE(${alias}.litres, 0) * COALESCE(${alias}.unit_price, 0) * 100) AS INTEGER)`);
  else cases.push('ELSE 0');

  return `CASE ${cases.join(' ')} END`;
}

function buildFuelVoidedExpr(alias = 'fi') {
  const hasIsV = hasColumn('fuel_issues', 'is_voided');
  const hasV = hasColumn('fuel_issues', 'voided');
  if (hasIsV && hasV) return `COALESCE(${alias}.is_voided, ${alias}.voided, 0) = 0`;
  if (hasIsV) return `COALESCE(${alias}.is_voided, 0) = 0`;
  if (hasV) return `COALESCE(${alias}.voided, 0) = 0`;
  return '1 = 1';
}

function computeHireRevenueCents(bill, revenueBasis = 'net_ex_tax') {
  const rental = Number(bill.rental_amount_cents) || 0;
  const bdDeduct = Number(bill.breakdown_deduct_cents) || 0;
  const creditNotes = Number(bill.credit_notes_cents) || 0;
  const fuelRech = Number(bill.fuel_cost_cents) || 0;
  const subtotal = bill.subtotal_cents != null ? Number(bill.subtotal_cents) : (rental + fuelRech - bdDeduct);
  const grand = Number(bill.grand_total_cents) || 0;

  if (revenueBasis === 'gross_incl_tax') return Math.max(0, grand - creditNotes);
  if (revenueBasis === 'subtotal_ex_tax') return Math.max(0, subtotal - creditNotes);
  // Default: Net Hire Revenue Ex-Tax & Ex-Fuel Recharge (Rental − Breakdown Deductions − Credit Notes)
  return Math.max(0, rental - bdDeduct - creditNotes);
}

// ---------------------------------------------------------------------------
// Discovery & Data Quality Diagnostics
// ---------------------------------------------------------------------------

function discoverValidYears() {
  const years = new Set();
  const collect = (sql) => {
    try {
      for (const r of all(sql)) {
        const y = Number(r.yr);
        if (Number.isInteger(y) && y >= MIN_VALID_YEAR && y <= MAX_VALID_YEAR) years.add(y);
      }
    } catch (_) {}
  };

  if (hasTable('job_cards')) {
    collect(`SELECT DISTINCT substr(${JOB_DATE_EXPR}, 1, 4) AS yr FROM job_cards j WHERE COALESCE(j.status, '') <> 'REJECTED'`);
  }
  if (hasTable('fuel_issues')) {
    collect(`SELECT DISTINCT substr(fi.issue_date, 1, 4) AS yr FROM fuel_issues fi WHERE ${buildFuelVoidedExpr('fi')}`);
  }
  if (hasTable('fleet_bills')) {
    collect(`SELECT DISTINCT year AS yr FROM fleet_bills WHERE status <> 'VOID'`);
  }
  if (hasTable('service_jobs')) {
    const hasSvcStatus = hasColumn('service_jobs', 'status');
    collect(`SELECT DISTINCT substr(service_date, 1, 4) AS yr FROM service_jobs WHERE service_date IS NOT NULL ${hasSvcStatus ? "AND COALESCE(status, 'ACTIVE') <> 'VOIDED'" : ''}`);
  }
  if (hasTable('vehicle_hiring_revenue')) {
    collect(`SELECT DISTINCT substr(month, 1, 4) AS yr FROM vehicle_hiring_revenue WHERE month IS NOT NULL`);
  }
  if (hasTable('vehicle_driver_other_costs')) {
    collect(`SELECT DISTINCT substr(COALESCE(month, date), 1, 4) AS yr FROM vehicle_driver_other_costs`);
  }
  if (config.hydraulicEnabled) {
    try {
      const hyd = require('../hydraulic/assetBridge').getHydraulicCostsForRange({});
      for (const inv of hyd.invoices || []) {
        if (inv.year && inv.year >= MIN_VALID_YEAR && inv.year <= MAX_VALID_YEAR) years.add(inv.year);
      }
    } catch (_) {}
  }

  return [...years].sort((a, b) => a - b);
}

function collectDateAnomalies() {
  const anomalies = [];
  const push = (table, rowId, ref, badDate, assetId, amountRs) => {
    anomalies.push({ table, row_id: rowId, ref: ref || null, bad_date: badDate, asset_id: assetId || null, amount: round2(amountRs || 0) });
  };

  try {
    if (hasTable('job_cards')) {
      for (const r of all(`
        SELECT j.id, j.job_no, j.asset_id, j.total_cost, ${JOB_DATE_EXPR} AS eff_date
          FROM job_cards j
         WHERE COALESCE(j.status, '') <> 'REJECTED'
           AND (${JOB_DATE_EXPR} < ? OR ${JOB_DATE_EXPR} > ?)
         LIMIT 50
      `, MIN_VALID_DATE, MAX_VALID_DATE)) {
        push('job_cards', r.id, r.job_no, r.eff_date, r.asset_id, r.total_cost);
      }
    }
  } catch (_) {}

  try {
    if (hasTable('fuel_issues')) {
      const costExpr = buildFuelCostCentsExpr('fi');
      for (const r of all(`
        SELECT fi.id, fi.issue_no, fi.asset_id, fi.asset_code, substr(fi.issue_date, 1, 10) AS eff_date,
               ${costExpr} AS cost_cents
          FROM fuel_issues fi
         WHERE ${buildFuelVoidedExpr('fi')}
           AND (substr(fi.issue_date, 1, 10) < ? OR substr(fi.issue_date, 1, 10) > ?)
         LIMIT 50
      `, MIN_VALID_DATE, MAX_VALID_DATE)) {
        push('fuel_issues', r.id, r.issue_no || r.asset_code, r.eff_date, r.asset_id, fromCents(r.cost_cents));
      }
    }
  } catch (_) {}

  try {
    if (hasTable('issues')) {
      for (const r of all(`
        SELECT id, min_no, description, asset_id, substr(issue_date, 1, 10) AS eff_date,
               ROUND(COALESCE(qty, 0) * COALESCE(unit_price, 0), 2) AS val
          FROM issues
         WHERE COALESCE(voided, 0) = 0
           AND (substr(issue_date, 1, 10) < ? OR substr(issue_date, 1, 10) > ?)
         LIMIT 50
      `, MIN_VALID_DATE, MAX_VALID_DATE)) {
        push('issues', r.id, r.min_no || r.description, r.eff_date, r.asset_id, r.val);
      }
    }
  } catch (_) {}

  try {
    if (hasTable('stock_ledger')) {
      for (const r of all(`
        SELECT sl.id, sl.asset_id, substr(sl.txn_date, 1, 10) AS eff_date,
               ROUND(ABS(COALESCE(sl.qty, 0)) * COALESCE(sl.unit_price, pr.unit_price, 0), 2) AS val
          FROM stock_ledger sl
          LEFT JOIN products pr ON pr.id = sl.product_id
         WHERE sl.kind = 'issue' AND COALESCE(sl.voided, 0) = 0
           AND (substr(sl.txn_date, 1, 10) < ? OR substr(sl.txn_date, 1, 10) > ?)
         LIMIT 50
      `, MIN_VALID_DATE, MAX_VALID_DATE)) {
        push('stock_ledger', r.id, `SL#${r.id}`, r.eff_date, r.asset_id, r.val);
      }
    }
  } catch (_) {}

  return anomalies;
}

function getAvailablePeriods() {
  const years = discoverValidYears();
  const monthsSet = new Set();
  const addMonths = (sql) => {
    try {
      for (const r of all(sql)) {
        if (r.ym && /^\d{4}-\d{2}$/.test(r.ym)) {
          const y = Number(r.ym.slice(0, 4));
          if (y >= MIN_VALID_YEAR && y <= MAX_VALID_YEAR) monthsSet.add(r.ym);
        }
      }
    } catch (_) {}
  };
  if (hasTable('job_cards')) addMonths(`SELECT DISTINCT substr(${JOB_DATE_EXPR}, 1, 7) AS ym FROM job_cards j WHERE COALESCE(j.status,'') <> 'REJECTED'`);
  if (hasTable('fuel_issues')) addMonths(`SELECT DISTINCT substr(fi.issue_date, 1, 7) AS ym FROM fuel_issues fi WHERE ${buildFuelVoidedExpr('fi')}`);
  if (hasTable('fleet_bills')) addMonths(`SELECT DISTINCT period_key AS ym FROM fleet_bills WHERE status <> 'VOID'`);
  if (hasTable('service_jobs')) {
    const hasSvcStatus = hasColumn('service_jobs', 'status');
    addMonths(`SELECT DISTINCT substr(service_date, 1, 7) AS ym FROM service_jobs WHERE service_date IS NOT NULL ${hasSvcStatus ? "AND COALESCE(status, 'ACTIVE') <> 'VOIDED'" : ''}`);
  }

  const months = [...monthsSet].sort().reverse();
  const sections = listSections();
  const hasAssetsProj = hasTable('assets') && hasColumn('assets', 'current_project_id');
  const projects = hasTable('projects')
    ? all(`
        SELECT p.id, p.code, p.name, p.location, p.active,
               ${hasAssetsProj ? '(SELECT COUNT(*) FROM assets a WHERE a.current_project_id = p.id)' : '0'} AS current_vehicle_count
          FROM projects p
         WHERE COALESCE(p.active, 1) = 1
         ORDER BY p.name ASC
      `)
    : [];
  const anomalies = collectDateAnomalies();

  return {
    years,
    months,
    latest_month: months[0] || new Date().toISOString().slice(0, 7),
    latest_year: years.length ? years[years.length - 1] : new Date().getFullYear(),
    sections,
    projects,
    fleet_roles: VALID_ROLES,
    default_thresholds: {
      working_fuel_litres: DEFAULT_WORKING_FUEL_LITRES,
      working_fuel_slips: DEFAULT_WORKING_FUEL_SLIPS,
    },
    date_anomalies_count: anomalies.length,
    date_anomalies: anomalies,
  };
}

// ---------------------------------------------------------------------------
// Fleet Sections Master CRUD & Fleet Role Updates
// ---------------------------------------------------------------------------

function listSections() {
  if (!hasTable('fleet_sections')) return [];
  const hasSecCol = hasColumn('assets', 'section_id');
  return all(`
    SELECT fs.id, fs.code, fs.name, fs.sort_order, fs.active, fs.notes,
           ${hasSecCol ? '(SELECT COUNT(*) FROM assets a WHERE a.section_id = fs.id)' : '0'} AS asset_count
      FROM fleet_sections fs
     ORDER BY fs.sort_order ASC, fs.name ASC
  `);
}

function createSection({ code, name, sort_order = 100, notes = null }) {
  const cleanName = String(name || '').trim();
  const cleanCode = String(code || cleanName.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '')).trim().toUpperCase();
  if (!cleanName || !cleanCode) {
    const e = new Error('Section name and code are required');
    e.status = 400;
    throw e;
  }
  const info = run(
    'INSERT INTO fleet_sections (code, name, sort_order, active, notes) VALUES (?, ?, ?, 1, ?)',
    cleanCode, cleanName, Number(sort_order) || 100, notes ? String(notes).trim() : null
  );
  return get('SELECT * FROM fleet_sections WHERE id = ?', Number(info.lastInsertRowid));
}

function updateSection(id, { name, sort_order, active, notes }) {
  const existing = get('SELECT * FROM fleet_sections WHERE id = ?', Number(id));
  if (!existing) {
    const e = new Error('Section not found');
    e.status = 404;
    throw e;
  }
  const nextName = name !== undefined ? String(name).trim() : existing.name;
  const nextOrder = sort_order !== undefined ? Number(sort_order) : existing.sort_order;
  const nextActive = active !== undefined ? (active ? 1 : 0) : existing.active;
  const nextNotes = notes !== undefined ? (notes ? String(notes).trim() : null) : existing.notes;
  run(
    "UPDATE fleet_sections SET name = ?, sort_order = ?, active = ?, notes = ?, updated_at = datetime('now') WHERE id = ?",
    nextName, nextOrder, nextActive, nextNotes, existing.id
  );
  return get('SELECT * FROM fleet_sections WHERE id = ?', existing.id);
}

function bulkAssignAssetsToSection(sectionId, assetIds) {
  const sec = get('SELECT id, code, name FROM fleet_sections WHERE id = ?', Number(sectionId));
  if (!sec) {
    const e = new Error('Section not found');
    e.status = 404;
    throw e;
  }
  const ids = (Array.isArray(assetIds) ? assetIds : []).map(Number).filter((n) => Number.isInteger(n) && n > 0);
  if (!ids.length) {
    const e = new Error('asset_ids array is required');
    e.status = 400;
    throw e;
  }
  let updated = 0;
  tx(() => {
    for (const aid of ids) {
      const info = run("UPDATE assets SET section_id = ?, updated_at = datetime('now') WHERE id = ?", sec.id, aid);
      updated += info.changes;
    }
  });
  return { section: sec, updated };
}

function updateAssetFleetRole(assetId, fleetRole) {
  const aid = Number(assetId);
  const role = String(fleetRole || '').trim().toUpperCase();
  if (!Number.isInteger(aid) || aid <= 0) {
    const e = new Error('Valid numeric assetId is required');
    e.status = 400;
    throw e;
  }
  if (!VALID_ROLES.includes(role)) {
    const e = new Error(`fleet_role must be one of: ${VALID_ROLES.join(', ')}`);
    e.status = 400;
    throw e;
  }
  if (!hasColumn('assets', 'fleet_role')) {
    const e = new Error('assets.fleet_role column is not initialized');
    e.status = 500;
    throw e;
  }
  const existing = get('SELECT id, code, registration, fleet_role FROM assets WHERE id = ?', aid);
  if (!existing) {
    const e = new Error('Vehicle/Asset not found');
    e.status = 404;
    throw e;
  }
  run("UPDATE assets SET fleet_role = ?, updated_at = datetime('now') WHERE id = ?", role, aid);
  return get('SELECT id, code, registration, ownership, fleet_role, section_id FROM assets WHERE id = ?', aid);
}

// ---------------------------------------------------------------------------
// Asset Metadata & Deterministic Section / Project Resolution
// ---------------------------------------------------------------------------

function loadAssetDirectory() {
  const hasSecTbl = hasTable('fleet_sections');
  const hasSecCol = hasSecTbl && hasColumn('assets', 'section_id');
  const hasOwnCol = hasColumn('assets', 'ownership');
  const hasRoleCol = hasColumn('assets', 'fleet_role');
  const hasCatCol = hasColumn('assets', 'category');

  const rows = all(`
    SELECT a.id, a.code, a.registration, a.ec_code, a.brand, a.type, a.asset_class, a.status,
           ${hasCatCol ? 'a.category,' : 'NULL AS category,'}
           ${hasOwnCol ? "COALESCE(a.ownership, 'OWNED') AS ownership," : "'OWNED' AS ownership,"}
           ${hasRoleCol ? "COALESCE(a.fleet_role, 'HIRING_FLEET') AS fleet_role," : "'HIRING_FLEET' AS fleet_role,"}
           a.home_project_id, a.current_project_id,
           COALESCE(a.current_project_id, a.home_project_id) AS default_project_id,
           COALESCE(cp.name, hp.name) AS default_project_name,
           ${hasSecCol ? 'a.section_id, fs.code AS section_code, fs.name AS section_name, COALESCE(fs.sort_order, 999) AS section_sort' : 'NULL AS section_id, NULL AS section_code, NULL AS section_name, 999 AS section_sort'}
      FROM assets a
      LEFT JOIN projects cp ON cp.id = a.current_project_id
      LEFT JOIN projects hp ON hp.id = a.home_project_id
      ${hasSecCol ? 'LEFT JOIN fleet_sections fs ON fs.id = a.section_id' : ''}
     ORDER BY COALESCE(a.ec_code, a.code) ASC
  `);

  const byId = new Map();
  for (const r of rows) byId.set(r.id, r);
  return { rows, byId };
}

function loadProjectMap() {
  const map = new Map();
  if (!hasTable('projects')) return map;
  for (const p of all('SELECT id, code, name FROM projects')) map.set(p.id, p);
  return map;
}

// ---------------------------------------------------------------------------
// Core Stream Scanner (Single Pass Per Stream For Period Range)
// ---------------------------------------------------------------------------

function scanStreamsForPeriod({
  period,
  assetId = null,
  projectId = null,
  ws = null,
  includeDraftBills = true,
  revenueBasis = 'net_ex_tax',
  hoseBasis = 'effective',
  pendingHoseBasis = 'billed',
  includeServices = true,
  includeTyreBattery = true,
  includeDriverWages = false,
  collectDetails = false,
  includeHoseItems = false,
}) {
  const fromDate = period.fromDate;
  const toDate = period.toDate;
  const fromYm = period.fromYm;
  const toYm = period.toYm;
  const targetAid = assetId != null ? Number(assetId) : null;
  const projectFilterProvided = projectId !== undefined && projectId !== null && projectId !== '';
  const targetPid = projectFilterProvided
    ? (Number.isInteger(Number(projectId)) && Number(projectId) > 0 ? Number(projectId) : -1)
    : null;

  const byAsset = new Map();          // assetId (or 'UNALLOCATED') -> bucket
  const byAssetMonth = new Map();     // assetId (or 'UNALLOCATED') -> Map<'YYYY-MM', bucket>
  const byMonth = new Map();          // 'YYYY-MM' -> bucket
  const byYear = new Map();           // 'YYYY' -> bucket
  const byAssetProject = new Map();   // assetId -> Map<projectId, weightCents>
  const byProject = new Map();        // projectId (or 'UNASSIGNED') -> bucket
  const byProjectAsset = new Map();   // projectId (or 'UNASSIGNED') -> Map<assetId | 'UNALLOCATED', bucket>
  const byAssetOps = new Map();       // assetId -> { min_meter, max_meter, working_condition_days, active_allocations }
  const fleetTotals = emptyBucketCents();
  const projLookup = loadProjectMap();
  const projNameOf = (pid) => {
    if (pid == null) return null;
    const p = projLookup.get(Number(pid));
    return p ? p.name : null;
  };

  const ensureOps = (aid) => {
    if (!byAssetOps.has(aid)) {
      byAssetOps.set(aid, { min_meter: null, max_meter: null, working_condition_days: 0, active_allocations: 0 });
    }
    return byAssetOps.get(aid);
  };

  const diagnostics = {
    unpriced_job_parts: 0,
    unpriced_direct_issues: 0,
    unpriced_oil_issues: 0,
    unpriced_general_issues: 0,
    unpriced_tyre_battery: 0,
    unpriced_labour_lines: 0,
    draft_hire_bills_count: 0,
    draft_hire_bills_amount: 0,
    issued_hire_bills_count: 0,
    credit_notes_amount: 0,
    hose_verified_count: 0,
    hose_pending_count: 0,
    hose_excluded_count: 0,
    hose_overhead_count: 0,
    hose_overhead_amount: 0,
    hose_unlinked_count: 0,
    hose_unlinked_amount: 0,
    unallocated_general_repair: 0,
    unallocated_hose_repair: 0,
    unallocated_service_cost: 0,
    unallocated_other_maintenance: 0,
    unallocated_total_maintenance: 0,
    unallocated_fuel: 0,
    unallocated_hiring_revenue: 0,
    service_overlap_count: 0,
    service_overlap_amount: 0,
    service_overlap_warnings: [],
    date_anomalies: collectDateAnomalies(),
  };

  const details = collectDetails ? {
    job_cards: [],
    direct_issues: [],
    direct_oil: [],
    direct_general: [],
    service_jobs: [],
    tyre_battery: [],
    ccom_outsourcing: [],
    driver_other_costs: [],
    hose_repairs: [],
    shop_overhead_hoses: [],
    fuel_logs: [],
    hiring_revenue: [],
  } : null;

  // Strict guardrail: invalid/non-positive projectId returns explicit empty scan immediately (zero leak)
  if (targetPid === -1) {
    return {
      fleetTotals,
      byAsset,
      byAssetMonth,
      byMonth,
      byYear,
      byAssetProject,
      byProject,
      byProjectAsset,
      byAssetOps,
      diagnostics,
      details,
    };
  }

  const ensureMapBucket = (map, key) => {
    if (!map.has(key)) map.set(key, emptyBucketCents());
    return map.get(key);
  };

  const record = (aid, ym, projectIdHint, delta) => {
    const assetKey = aid != null && Number.isFinite(Number(aid)) ? Number(aid) : 'UNALLOCATED';
    const monthKey = ym && /^\d{4}-\d{2}$/.test(ym) ? ym : null;
    const yearKey = monthKey ? monthKey.slice(0, 4) : null;
    const pidNorm = projectIdHint != null && Number.isFinite(Number(projectIdHint)) && Number(projectIdHint) > 0
      ? Number(projectIdHint)
      : null;
    const projKey = pidNorm != null ? pidNorm : 'UNASSIGNED';

    addIntoBucket(fleetTotals, delta);
    addIntoBucket(ensureMapBucket(byAsset, assetKey), delta);
    addIntoBucket(ensureMapBucket(byProject, projKey), delta);
    if (!byProjectAsset.has(projKey)) byProjectAsset.set(projKey, new Map());
    addIntoBucket(ensureMapBucket(byProjectAsset.get(projKey), assetKey), delta);

    if (monthKey) {
      addIntoBucket(ensureMapBucket(byMonth, monthKey), delta);
      if (!byAssetMonth.has(assetKey)) byAssetMonth.set(assetKey, new Map());
      addIntoBucket(ensureMapBucket(byAssetMonth.get(assetKey), monthKey), delta);
    }
    if (yearKey) addIntoBucket(ensureMapBucket(byYear, yearKey), delta);

    if (assetKey !== 'UNALLOCATED' && pidNorm != null) {
      if (!byAssetProject.has(assetKey)) byAssetProject.set(assetKey, new Map());
      const pm = byAssetProject.get(assetKey);
      const weight =
        Math.abs(delta.hiring_revenue_cents || 0) * 10 +
        Math.abs(delta.fuel_cost_cents || 0) +
        Math.abs(delta.job_parts_cents || 0) +
        Math.abs(delta.job_labour_cents || 0) +
        Math.abs(delta.service_cents || 0) +
        Math.abs(delta.hose_repair_cents || 0) +
        Math.abs(delta.direct_issues_cents || 0) +
        Math.abs(delta.tyre_battery_cents || 0) +
        1;
      pm.set(pidNorm, (pm.get(pidNorm) || 0) + weight);
    }
  };

  const wsClause = (col) => (ws ? scope.wsSql(col, ws) : '');
  const aidClause = (col) => (targetAid != null ? ` AND ${col} = ${targetAid}` : '');
  const projClause = (col, hasCol = true) => {
    if (targetPid == null) return '';
    return hasCol ? ` AND ${col} = ${targetPid}` : ' AND 1 = 0';
  };

  // =========================================================================
  // STREAM 3 (DEDICATED PILLAR 3 — SCANNED FIRST FOR AIRTIGHT DEDUPLICATION):
  //   Preventive & Scheduled Vehicle Services (`service_jobs`)
  //   - Excludes VOIDED services (`COALESCE(sj.status, 'ACTIVE') <> 'VOIDED'`)
  //   - Includes service_oils (price = line total!), service_filters, service_parts,
  //     labour/sundry, AND external_service_charge (External Vendor services)
  //   - Builds cross-period dedup sets so linked service job cards & CCOM bills
  //     are NEVER double-counted, plus +/-2-day index for non-blocking overlap warnings.
  // =========================================================================
  const serviceOwnedJobCardIds = new Set();
  const serviceAllLinkedJcIds = new Set();
  const serviceOwnedJobNos = new Set();
  const serviceOwnedJrIds = new Set();
  const serviceExternalIds = new Set();
  const serviceDaysByAsset = new Map(); // asset_id -> [{ dayNum, date, id, job_no }]
  let serviceOverlapCents = 0;

  const pushServiceDay = (aid, effDate, id, jobNo) => {
    if (aid == null) return;
    const dayNum = isoDateToDayNum(effDate);
    if (dayNum == null) return;
    const key = Number(aid);
    if (!serviceDaysByAsset.has(key)) serviceDaysByAsset.set(key, []);
    serviceDaysByAsset.get(key).push({ dayNum, date: effDate, id, job_no: jobNo || `SVC-${id}` });
  };

  const findNearbyService = (aid, effDate) => {
    if (aid == null) return null;
    const list = serviceDaysByAsset.get(Number(aid));
    if (!list || !list.length) return null;
    const dayNum = isoDateToDayNum(effDate);
    if (dayNum == null) return null;
    let best = null;
    let bestDiff = 99;
    for (const s of list) {
      const diff = Math.abs(dayNum - s.dayNum);
      if (diff <= 2 && diff < bestDiff) {
        best = s;
        bestDiff = diff;
      }
    }
    return best;
  };

  if (includeServices && hasTable('service_jobs')) {
    const hasSvcOils = hasTable('service_oils');
    const hasSvcFilters = hasTable('service_filters');
    const hasSvcParts = hasTable('service_parts');
    const hasFltPrices = hasTable('filter_prices');
    const hasWsId = hasColumn('service_jobs', 'workshop_id');
    const hasSvcStatus = hasColumn('service_jobs', 'status');
    const hasPerfBy = hasColumn('service_jobs', 'performed_by_type');
    const hasVendor = hasColumn('service_jobs', 'vendor_name');
    const hasInvNo = hasColumn('service_jobs', 'invoice_no');
    const hasMeterUnit = hasColumn('service_jobs', 'meter_unit');
    const hasNextDate = hasColumn('service_jobs', 'next_service_date');
    const hasExtChg = hasColumn('service_jobs', 'external_service_charge');
    const hasNotes = hasColumn('service_jobs', 'notes');
    const hasJcId = hasColumn('service_jobs', 'job_card_id');
    const hasJrId = hasColumn('service_jobs', 'job_request_id');
    const hasSvcProjId = hasColumn('service_jobs', 'project_id');
    const hasJcTbl = hasTable('job_cards');

    const oilSub = hasSvcOils
      ? 'COALESCE((SELECT SUM(COALESCE(so.price, 0)) FROM service_oils so WHERE so.service_id = sj.id), 0)'
      : '0';
    const fltSub = hasSvcFilters
      ? (hasFltPrices
        ? 'COALESCE((SELECT SUM(COALESCE(sf.qty, 1) * COALESCE(NULLIF(sf.price, 0), fp.unit_price, 0)) FROM service_filters sf LEFT JOIN filter_prices fp ON fp.filter_no_norm = sf.filter_no_norm WHERE sf.service_id = sj.id), 0)'
        : 'COALESCE((SELECT SUM(COALESCE(sf.qty, 1) * COALESCE(sf.price, 0)) FROM service_filters sf WHERE sf.service_id = sj.id), 0)')
      : '0';
    const svcPartsSub = hasSvcParts
      ? 'COALESCE((SELECT SUM(COALESCE(sp.amount, COALESCE(sp.qty, 1) * COALESCE(sp.rate, 0))) FROM service_parts sp WHERE sp.service_id = sj.id), 0)'
      : '0';
    const linkedJcCostSub = hasJcId && hasJcTbl
      ? "COALESCE((SELECT jc.total_cost FROM job_cards jc WHERE jc.id = sj.job_card_id AND COALESCE(jc.status, '') <> 'REJECTED'), 0)"
      : '0';

    const statusNotVoid = hasSvcStatus ? "AND COALESCE(sj.status, 'ACTIVE') <> 'VOIDED'" : '';
    const padFromDate = shiftIsoDate(fromDate, -2);
    const padToDate = shiftIsoDate(toDate, 2);

    // 3.0 Cross-period dedup registry: any active service_jobs record with cost > 0
    //     that links to a job_card / job_request / job_no or carries an external charge
    //     claims ownership so cross-month boundaries never double-count.
    const dedupRows = all(`
      SELECT sj.id, sj.job_no,
             ${hasJcId ? 'sj.job_card_id,' : 'NULL AS job_card_id,'}
             ${hasJrId ? 'sj.job_request_id,' : 'NULL AS job_request_id,'}
             COALESCE(sj.labour_charge, 0) AS labour_charge,
             COALESCE(sj.sundry_amount, 0) AS sundry_amount,
             ${hasExtChg ? 'COALESCE(sj.external_service_charge, 0)' : '0'} AS external_service_charge,
             COALESCE(sj.grand_total, 0) AS grand_total,
             ${oilSub} AS oils_total,
             ${fltSub} AS filters_total,
             ${svcPartsSub} AS service_parts_total
        FROM service_jobs sj
       WHERE sj.service_date IS NOT NULL
         ${statusNotVoid}
         AND (
           ${hasJcId ? 'sj.job_card_id IS NOT NULL OR ' : ''}
           ${hasJrId ? 'sj.job_request_id IS NOT NULL OR ' : ''}
           ${hasExtChg ? 'COALESCE(sj.external_service_charge, 0) > 0 OR ' : ''}
           (sj.job_no IS NOT NULL AND TRIM(sj.job_no) <> '')
         )
         ${aidClause('sj.asset_id')}
         ${hasWsId ? wsClause('sj.workshop_id') : ''}
    `);

    for (const dr of dedupRows) {
      if (dr.job_card_id) serviceAllLinkedJcIds.add(Number(dr.job_card_id));
      const drExtC = toCents(dr.external_service_charge);
      if (drExtC > 0) serviceExternalIds.add(Number(dr.id));
      const drComputed = toCents(dr.oils_total) + toCents(dr.filters_total) + toCents(dr.service_parts_total)
        + toCents((Number(dr.labour_charge) || 0) + (Number(dr.sundry_amount) || 0)) + drExtC;
      const drEff = drComputed > 0 ? drComputed : toCents(dr.grand_total);
      // Only suppress a linked job_card when the service_jobs row actually carries cost!
      // (Empty Rs 0 shell service_jobs rows defer cleanly to their costed type='service' job card.)
      if (drEff > 0) {
        if (dr.job_card_id) serviceOwnedJobCardIds.add(Number(dr.job_card_id));
        if (dr.job_request_id) serviceOwnedJrIds.add(Number(dr.job_request_id));
        if (dr.job_no && String(dr.job_no).trim()) {
          serviceOwnedJobNos.add(String(dr.job_no).trim().toUpperCase());
        }
      }
    }

    // 3.1 Scan active service_jobs across padded +/-2-day window (for overlap advisory)
    //     and accumulate strictly in-period [fromDate..toDate] records into Pillar 3.
    const svcRows = all(`
      SELECT sj.id, sj.asset_id, sj.job_no, sj.service_type, sj.site_location,
             ${hasSvcProjId ? 'sj.project_id,' : 'NULL AS project_id,'}
             sj.meter_reading, sj.next_service_meter,
             ${hasMeterUnit ? "COALESCE(sj.meter_unit, 'KM')" : "'KM'"} AS meter_unit,
             ${hasNextDate ? 'sj.next_service_date,' : 'NULL AS next_service_date,'}
             ${hasPerfBy ? "COALESCE(sj.performed_by_type, 'INTERNAL_WORKSHOP')" : "'INTERNAL_WORKSHOP'"} AS performed_by_type,
             ${hasVendor ? 'sj.vendor_name,' : 'NULL AS vendor_name,'}
             ${hasInvNo ? 'sj.invoice_no,' : 'NULL AS invoice_no,'}
             ${hasNotes ? 'sj.notes,' : 'NULL AS notes,'}
             ${hasJcId ? 'sj.job_card_id,' : 'NULL AS job_card_id,'}
             ${hasJrId ? 'sj.job_request_id,' : 'NULL AS job_request_id,'}
             substr(sj.service_date, 1, 10) AS eff_date,
             COALESCE(sj.labour_charge, 0) AS labour_charge,
             COALESCE(sj.sundry_amount, 0) AS sundry_amount,
             ${hasExtChg ? 'COALESCE(sj.external_service_charge, 0)' : '0'} AS external_service_charge,
             COALESCE(sj.grand_total, 0) AS grand_total,
             ${oilSub} AS oils_total,
             ${fltSub} AS filters_total,
             ${svcPartsSub} AS service_parts_total,
             ${linkedJcCostSub} AS linked_jc_cost
        FROM service_jobs sj
       WHERE sj.service_date IS NOT NULL
         ${statusNotVoid}
         AND substr(sj.service_date, 1, 10) >= ?
         AND substr(sj.service_date, 1, 10) <= ?
         ${aidClause('sj.asset_id')}
         ${projClause('sj.project_id', hasSvcProjId)}
         ${hasWsId ? wsClause('sj.workshop_id') : ''}
       ORDER BY eff_date DESC, sj.id DESC
    `, padFromDate, padToDate);

    for (const sv of svcRows) {
      if (!isValidIsoDate(sv.eff_date)) continue;
      // Always index for +/-2-day direct-issue overlap advisory
      pushServiceDay(sv.asset_id, sv.eff_date, sv.id, sv.job_no);

      // Only aggregate records strictly within [fromDate..toDate]
      if (sv.eff_date < fromDate || sv.eff_date > toDate) continue;

      const oilsC = toCents(sv.oils_total);
      const fltC = toCents(sv.filters_total);
      const partsC = toCents(sv.service_parts_total);
      const labSunC = toCents((Number(sv.labour_charge) || 0) + (Number(sv.sundry_amount) || 0));
      const extC = toCents(sv.external_service_charge);
      const computedC = oilsC + fltC + partsC + labSunC + extC;
      const grandC = toCents(sv.grand_total);
      const effC = computedC > 0 ? computedC : grandC;
      const fallbackC = computedC > 0 ? 0 : grandC;

      // If this service_jobs row is an empty Rs 0.00 shell linked to a costed service job_card,
      // skip the empty shell so the costed service job_card represents it cleanly without duplication.
      if (effC === 0 && sv.job_card_id && toCents(sv.linked_jc_cost) > 0) continue;

      const perfType = String(sv.performed_by_type || 'INTERNAL_WORKSHOP').toUpperCase() === 'EXTERNAL_VENDOR'
        ? 'EXTERNAL_VENDOR'
        : 'INTERNAL_WORKSHOP';
      const isExternal = perfType === 'EXTERNAL_VENDOR';

      record(sv.asset_id, sv.eff_date.slice(0, 7), sv.project_id, {
        service_cents: effC,
        service_oils_cents: oilsC,
        service_filters_cents: fltC,
        service_parts_cents: partsC,
        service_labour_sundry_cents: labSunC,
        service_external_cents: extC,
        service_fallback_cents: fallbackC,
        service_internal_count: isExternal ? 0 : 1,
        service_external_count: isExternal ? 1 : 0,
        service_count: 1,
      });

      if (details) {
        details.service_jobs.push({
          id: sv.id,
          is_job_card: false,
          source: isExternal ? 'External Vendor Service' : 'Workshop Service Record',
          job_no: sv.job_no || `SVC-${sv.id}`,
          invoice_no: sv.invoice_no || null,
          date: sv.eff_date,
          month: sv.eff_date.slice(0, 7),
          asset_id: sv.asset_id,
          project_id: sv.project_id || null,
          project_name: projNameOf(sv.project_id) || sv.site_location || null,
          service_type: sv.service_type || 'Preventive Service',
          performed_by_type: perfType,
          vendor_name: sv.vendor_name || null,
          site_location: sv.site_location || projNameOf(sv.project_id) || null,
          meter_reading: sv.meter_reading != null ? Number(sv.meter_reading) : null,
          meter_unit: sv.meter_unit || 'KM',
          next_service_meter: sv.next_service_meter != null ? Number(sv.next_service_meter) : null,
          next_service_date: sv.next_service_date || null,
          job_card_id: sv.job_card_id || null,
          notes: sv.notes || null,
          oils_cost: fromCents(oilsC),
          filters_cost: fromCents(fltC),
          service_parts_cost: fromCents(partsC),
          labour_sundry_cost: fromCents(labSunC),
          external_service_charge: fromCents(extC),
          fallback_cost: fromCents(fallbackC),
          total_cost: fromCents(effC),
        });
      }
    }
  }

  // =========================================================================
  // STREAM 1A: Workshop Job Cards
  //   - Non-service job cards:
  //       General Repair pillar: labour_cost + material_cost + oil_cost
  //       Other Maintenance pillar: general_cost + external_cost + other_cost
  //   - Service job cards (`type = 'service'`):
  //       If owned by an active costed `service_jobs` record -> SKIP (zero double-count!)
  //       Otherwise (standalone / shell-linked) -> route into Dedicated Pillar 3 (Service Cost)
  // =========================================================================
  if (hasTable('job_cards')) {
    const hasJcJrId = hasColumn('job_cards', 'job_request_id');
    const jobs = all(`
      SELECT j.id, j.job_no, j.type, j.status, j.asset_id, j.project_id, j.workshop_id,
             ${hasJcJrId ? 'j.job_request_id,' : 'NULL AS job_request_id,'}
             j.description, j.is_historical,
             ${JOB_DATE_EXPR} AS eff_date,
             COALESCE(j.labour_cost, 0) AS labour_cost,
             COALESCE(j.material_cost, 0) AS material_cost,
             COALESCE(j.oil_cost, 0) AS oil_cost,
             COALESCE(j.general_cost, 0) AS general_cost,
             COALESCE(j.external_cost, 0) AS external_cost,
             COALESCE(j.other_cost, 0) AS other_cost,
             COALESCE(j.total_cost, 0) AS total_cost,
             w.name AS workshop_name,
             p.name AS project_name
        FROM job_cards j
        LEFT JOIN workshops w ON w.id = j.workshop_id
        LEFT JOIN projects p ON p.id = j.project_id
       WHERE COALESCE(j.status, '') <> 'REJECTED'
         AND ${JOB_DATE_EXPR} >= ?
         AND ${JOB_DATE_EXPR} <= ?
         ${aidClause('j.asset_id')}
         ${projClause('j.project_id')}
         ${wsClause('j.workshop_id')}
       ORDER BY eff_date DESC, j.id DESC
    `, fromDate, toDate);

    for (const j of jobs) {
      if (!isValidIsoDate(j.eff_date)) continue;
      const labC = toCents(j.labour_cost);
      const matC = toCents(j.material_cost);
      const oilC = toCents(j.oil_cost);
      const genC = toCents(j.general_cost);
      const extC = toCents(j.external_cost);
      const rawOtherC = toCents(j.other_cost);
      const totC = toCents(j.total_cost);
      const compSum = labC + matC + oilC + genC + extC + rawOtherC;
      const otherC = totC !== compSum ? (rawOtherC + (totC - compSum)) : rawOtherC;
      const totJcC = labC + matC + oilC + genC + extC + otherC;

      const isServiceCard = String(j.type || '').trim().toLowerCase() === 'service';
      if (isServiceCard) {
        if (!includeServices) continue;
        const normNo = j.job_no ? String(j.job_no).trim().toUpperCase() : '';
        const ownedByService =
          serviceOwnedJobCardIds.has(Number(j.id)) ||
          (normNo && serviceOwnedJobNos.has(normNo)) ||
          (j.job_request_id != null && serviceOwnedJrIds.has(Number(j.job_request_id)));
        if (ownedByService) continue;
        if (totJcC === 0 && serviceAllLinkedJcIds.has(Number(j.id))) continue;

        record(j.asset_id, j.eff_date.slice(0, 7), j.project_id, {
          service_cents: totJcC,
          service_job_card_cents: totJcC,
          service_job_card_count: 1,
          service_count: 1,
        });

        if (details) {
          details.service_jobs.push({
            id: j.id,
            job_card_id: j.id,
            is_job_card: true,
            source: 'Service Job Card',
            job_no: j.job_no || `JC-${j.id}`,
            invoice_no: null,
            date: j.eff_date,
            month: j.eff_date.slice(0, 7),
            asset_id: j.asset_id,
            project_id: j.project_id || null,
            project_name: j.project_name || projNameOf(j.project_id) || null,
            service_type: 'Service Job Card',
            performed_by_type: 'INTERNAL_WORKSHOP',
            vendor_name: null,
            site_location: j.project_name || j.workshop_name || null,
            meter_reading: null,
            meter_unit: 'KM',
            next_service_meter: null,
            next_service_date: null,
            notes: j.description || null,
            oils_cost: fromCents(oilC),
            filters_cost: 0,
            service_parts_cost: fromCents(matC + genC),
            labour_sundry_cost: fromCents(labC + otherC),
            external_service_charge: fromCents(extC),
            fallback_cost: 0,
            total_cost: fromCents(totJcC),
          });
        }
        continue;
      }

      record(j.asset_id, j.eff_date.slice(0, 7), j.project_id, {
        job_labour_cents: labC,
        job_parts_cents: matC,
        job_oil_cents: oilC,
        job_general_cents: genC,
        job_external_cents: extC,
        job_other_cents: otherC,
        job_count: 1,
      });

      if (details) {
        const genPartC = labC + matC + oilC;
        const othPartC = genC + extC + otherC;
        details.job_cards.push({
          id: j.id,
          job_no: j.job_no,
          date: j.eff_date,
          month: j.eff_date.slice(0, 7),
          type: j.type,
          status: j.status,
          asset_id: j.asset_id,
          project_id: j.project_id || null,
          project_name: j.project_name || projNameOf(j.project_id) || null,
          workshop_name: j.workshop_name || null,
          description: j.description || '',
          labour_cost: fromCents(labC),
          material_cost: fromCents(matC),
          oil_cost: fromCents(oilC),
          general_cost: fromCents(genC),
          external_cost: fromCents(extC),
          other_cost: fromCents(otherC),
          general_pillar_cost: fromCents(genPartC),
          other_pillar_cost: fromCents(othPartC),
          total_cost: fromCents(genPartC + othPartC),
        });
      }
    }

    // Unpriced job_parts & unrated job_labour diagnostics
    try {
      const upParts = get(`
        SELECT COUNT(*) AS c
          FROM job_parts jp
          JOIN job_cards j ON j.id = jp.job_id
         WHERE COALESCE(j.status, '') <> 'REJECTED'
           AND jp.unit_price IS NULL
           AND ${JOB_DATE_EXPR} >= ? AND ${JOB_DATE_EXPR} <= ?
           ${aidClause('j.asset_id')}
           ${projClause('j.project_id')}
           ${wsClause('j.workshop_id')}
      `, fromDate, toDate);
      diagnostics.unpriced_job_parts = Number(upParts && upParts.c) || 0;

      const upLab = get(`
        SELECT COUNT(*) AS c
          FROM job_labour jl
          JOIN job_cards j ON j.id = jl.job_id
         WHERE COALESCE(j.status, '') <> 'REJECTED'
           AND jl.rate IS NULL AND COALESCE(jl.hours, 0) > 0
           AND substr(COALESCE(jl.work_date, ${JOB_DATE_EXPR}), 1, 10) >= ?
           AND substr(COALESCE(jl.work_date, ${JOB_DATE_EXPR}), 1, 10) <= ?
           ${aidClause('j.asset_id')}
           ${projClause('j.project_id')}
           ${wsClause('j.workshop_id')}
      `, fromDate, toDate);
      diagnostics.unpriced_labour_lines = Number(upLab && upLab.c) || 0;
    } catch (_) {}
  }

  // =========================================================================
  // STREAM 1B: Direct Non-Job / Non-Service Store Issues (General Repair pillar)
  // =========================================================================
  if (hasTable('issues')) {
    const hasReturns = hasTable('issue_returns');
    const hasSrcTbl = hasColumn('issues', 'source_table');
    const hasSvcId = hasColumn('issues', 'service_id');
    const hasSlSrc = hasTable('stock_ledger') && hasColumn('stock_ledger', 'source_issue_id');
    const hasGitSrc = hasTable('general_item_txns') && hasColumn('general_item_txns', 'source_issue_id');
    const hasStoreId = hasColumn('issues', 'store_id');
    const hasMinNo = hasColumn('issues', 'min_no');
    const hasIssProjId = hasColumn('issues', 'project_id');

    const returnSub = hasReturns
      ? 'COALESCE((SELECT SUM(r.qty) FROM issue_returns r WHERE r.issue_id = i.id), 0)'
      : '0';

    const directIssues = all(`
      SELECT i.id, i.asset_id,
             ${hasIssProjId ? 'i.project_id,' : 'NULL AS project_id,'}
             ${hasMinNo ? 'i.min_no,' : 'NULL AS min_no,'}
             substr(i.issue_date, 1, 10) AS eff_date,
             i.description, i.category, i.qty, i.unit_price,
             ${returnSub} AS returned_qty
        FROM issues i
       WHERE i.job_id IS NULL
         ${hasSvcId ? 'AND i.service_id IS NULL' : ''}
         AND COALESCE(i.voided, 0) = 0
         ${hasSrcTbl ? "AND (i.source_table IS NULL OR i.source_table NOT IN ('stock_ledger', 'general_item_txns'))" : ''}
         ${hasSlSrc ? 'AND NOT EXISTS (SELECT 1 FROM stock_ledger sl WHERE sl.source_issue_id = i.id)' : ''}
         ${hasGitSrc ? 'AND NOT EXISTS (SELECT 1 FROM general_item_txns g WHERE g.source_issue_id = i.id)' : ''}
         AND substr(i.issue_date, 1, 10) >= ?
         AND substr(i.issue_date, 1, 10) <= ?
         ${aidClause('i.asset_id')}
         ${projClause('i.project_id', hasIssProjId)}
         ${hasStoreId ? wsClause('i.store_id') : ''}
       ORDER BY eff_date DESC, i.id DESC
    `, fromDate, toDate);

    for (const di of directIssues) {
      if (!isValidIsoDate(di.eff_date)) continue;
      const netQty = Math.max(0, (Number(di.qty) || 0) - (Number(di.returned_qty) || 0));
      const unpriced = di.unit_price == null;
      if (unpriced) diagnostics.unpriced_direct_issues++;
      const costC = unpriced ? 0 : toCents(netQty * Number(di.unit_price));
      if (costC === 0 && !unpriced) continue;

      record(di.asset_id, di.eff_date.slice(0, 7), di.project_id, {
        direct_issues_cents: costC,
        unpriced_lines: unpriced ? 1 : 0,
      });

      if (costC > 0 && includeServices) {
        const isSvcMaterial = /filter|oil|lubric/i.test(String(di.category || ''))
          || /\b(filter|oil|lubric|15w40|10w30|10w40|hydraulic oil|grease)\b/i.test(String(di.description || ''));
        if (isSvcMaterial) {
          const nearby = findNearbyService(di.asset_id, di.eff_date);
          if (nearby) {
            diagnostics.service_overlap_count++;
            serviceOverlapCents += costC;
            if (diagnostics.service_overlap_warnings.length < 50) {
              diagnostics.service_overlap_warnings.push({
                source: 'direct_issue',
                ref: di.min_no || `ISS-${di.id}`,
                asset_id: di.asset_id,
                date: di.eff_date,
                description: di.description || di.category || 'Direct Store Issue',
                amount: fromCents(costC),
                nearby_service_id: nearby.id,
                nearby_service_no: nearby.job_no,
                nearby_service_date: nearby.date,
              });
            }
          }
        }
      }

      if (details) {
        details.direct_issues.push({
          id: di.id,
          min_no: di.min_no || null,
          date: di.eff_date,
          asset_id: di.asset_id,
          project_id: di.project_id || null,
          project_name: projNameOf(di.project_id),
          description: di.description || '',
          category: di.category || null,
          qty: round2(netQty),
          unit_price: di.unit_price != null ? round2(di.unit_price) : null,
          total_cost: fromCents(costC),
        });
      }
    }
  }

  // =========================================================================
  // STREAM 1C: Direct Non-Job / Non-Service Oil Issues (General Repair pillar)
  // =========================================================================
  if (hasTable('stock_ledger') && hasTable('products')) {
    const hasMtnId = hasColumn('stock_ledger', 'mtn_id');
    const hasMtnNo = hasColumn('stock_ledger', 'mtn_no');
    const hasSvcId = hasColumn('stock_ledger', 'service_id');
    const hasStoreId = hasColumn('stock_ledger', 'store_id');
    const hasProjId = hasColumn('stock_ledger', 'project_id');

    const oilRows = all(`
      SELECT sl.id, sl.asset_id,
             ${hasProjId ? 'sl.project_id,' : 'NULL AS project_id,'}
             substr(sl.txn_date, 1, 10) AS eff_date,
             pr.name AS product_name, pr.unit,
             ABS(COALESCE(sl.qty, 0)) AS qty,
             COALESCE(sl.unit_price, pr.unit_price) AS eff_price
        FROM stock_ledger sl
        JOIN products pr ON pr.id = sl.product_id
       WHERE sl.kind = 'issue'
         AND sl.job_id IS NULL
         AND COALESCE(sl.voided, 0) = 0
         AND COALESCE(sl.consumer_type, '') <> 'service'
         AND COALESCE(sl.note, '') NOT LIKE 'Service record #%'
         ${hasSvcId ? 'AND sl.service_id IS NULL' : ''}
         AND COALESCE(sl.consumer, '') <> 'Site Transfer'
         ${hasMtnId ? 'AND sl.mtn_id IS NULL' : ''}
         ${hasMtnNo ? 'AND sl.mtn_no IS NULL' : ''}
         AND LOWER(COALESCE(pr.name, '')) NOT LIKE '%cotton waste%'
         AND substr(sl.txn_date, 1, 10) >= ?
         AND substr(sl.txn_date, 1, 10) <= ?
         ${aidClause('sl.asset_id')}
         ${projClause('sl.project_id', hasProjId)}
         ${hasStoreId ? wsClause('sl.store_id') : ''}
       ORDER BY eff_date DESC, sl.id DESC
    `, fromDate, toDate);

    for (const o of oilRows) {
      if (!isValidIsoDate(o.eff_date)) continue;
      const unpriced = o.eff_price == null;
      if (unpriced) diagnostics.unpriced_oil_issues++;
      const costC = unpriced ? 0 : toCents(Number(o.qty) * Number(o.eff_price));
      if (costC === 0 && !unpriced) continue;

      record(o.asset_id, o.eff_date.slice(0, 7), o.project_id, {
        direct_oil_cents: costC,
        unpriced_lines: unpriced ? 1 : 0,
      });

      if (costC > 0 && includeServices) {
        const nearby = findNearbyService(o.asset_id, o.eff_date);
        if (nearby) {
          diagnostics.service_overlap_count++;
          serviceOverlapCents += costC;
          if (diagnostics.service_overlap_warnings.length < 50) {
            diagnostics.service_overlap_warnings.push({
              source: 'direct_oil',
              ref: `OIL-${o.id}`,
              asset_id: o.asset_id,
              date: o.eff_date,
              description: `${o.product_name || 'Oil Issue'} (${round2(o.qty)} ${o.unit || 'L'})`,
              amount: fromCents(costC),
              nearby_service_id: nearby.id,
              nearby_service_no: nearby.job_no,
              nearby_service_date: nearby.date,
            });
          }
        }
      }

      if (details) {
        details.direct_oil.push({
          id: o.id,
          date: o.eff_date,
          asset_id: o.asset_id,
          project_id: o.project_id || null,
          project_name: projNameOf(o.project_id),
          product_name: o.product_name,
          unit: o.unit || 'L',
          qty: round2(o.qty),
          unit_price: o.eff_price != null ? round2(o.eff_price) : null,
          total_cost: fromCents(costC),
        });
      }
    }
  }

  diagnostics.service_overlap_amount = fromCents(serviceOverlapCents);

  // =========================================================================
  // STREAM 4A (Other Maintenance): Direct Non-Job General Item Issues
  // =========================================================================
  if (hasTable('general_item_txns') && hasTable('store_items')) {
    const hasMtnId = hasColumn('general_item_txns', 'mtn_id');
    const hasStoreId = hasColumn('general_item_txns', 'store_id');
    const hasGenProjId = hasColumn('general_item_txns', 'project_id');
    const hasUnitCost = hasColumn('store_items', 'unit_cost');

    const genRows = all(`
      SELECT t.id, t.asset_id,
             ${hasGenProjId ? 't.project_id,' : 'NULL AS project_id,'}
             substr(t.txn_date, 1, 10) AS eff_date,
             si.name AS item_name, si.unit, t.ref,
             ABS(COALESCE(t.qty, 0)) AS qty,
             ${hasUnitCost ? 'COALESCE(NULLIF(t.unit_price, 0), si.unit_cost)' : 't.unit_price'} AS eff_price
        FROM general_item_txns t
        JOIN store_items si ON si.id = t.store_item_id
       WHERE t.txn_type = 'issue'
         AND t.job_id IS NULL
         AND COALESCE(t.ref, '') <> 'MTN Transfer'
         ${hasMtnId ? 'AND t.mtn_id IS NULL' : ''}
         AND substr(t.txn_date, 1, 10) >= ?
         AND substr(t.txn_date, 1, 10) <= ?
         ${aidClause('t.asset_id')}
         ${projClause('t.project_id', hasGenProjId)}
         ${hasStoreId ? wsClause('t.store_id') : ''}
       ORDER BY eff_date DESC, t.id DESC
    `, fromDate, toDate);

    for (const g of genRows) {
      if (!isValidIsoDate(g.eff_date)) continue;
      const unpriced = g.eff_price == null;
      if (unpriced) diagnostics.unpriced_general_issues++;
      const costC = unpriced ? 0 : toCents(Number(g.qty) * Number(g.eff_price));
      if (costC === 0 && !unpriced) continue;

      record(g.asset_id, g.eff_date.slice(0, 7), g.project_id, {
        direct_general_cents: costC,
        unpriced_lines: unpriced ? 1 : 0,
      });

      if (details) {
        details.direct_general.push({
          id: g.id,
          date: g.eff_date,
          asset_id: g.asset_id,
          project_id: g.project_id || null,
          project_name: projNameOf(g.project_id),
          item_name: g.item_name,
          unit: g.unit || 'nos',
          ref: g.ref || null,
          qty: round2(g.qty),
          unit_price: g.eff_price != null ? round2(g.eff_price) : null,
          total_cost: fromCents(costC),
        });
      }
    }
  }

  // =========================================================================
  // STREAM 4B (Other Maintenance): Tyre & Battery Issues
  // =========================================================================
  if (includeTyreBattery && hasTable('tyre_battery_issues')) {
    const hasTbp = hasTable('tyre_battery_prices');
    const hasStoreId = hasColumn('tyre_battery_issues', 'store_id');
    const hasJobId = hasColumn('tyre_battery_issues', 'job_id');
    const hasTbProjId = hasColumn('tyre_battery_issues', 'project_id');

    const tbRows = all(`
      SELECT t.id, t.kind, t.asset_id, t.category, t.min_number, t.serial_no,
             ${hasTbProjId ? 't.project_id,' : 'NULL AS project_id,'}
             substr(t.issue_date, 1, 10) AS eff_date,
             COALESCE(t.qty, 0) AS qty,
             ${hasTbp ? 'COALESCE(t.unit_price, p.unit_price)' : 't.unit_price'} AS eff_price
        FROM tyre_battery_issues t
        ${hasTbp ? 'LEFT JOIN tyre_battery_prices p ON p.kind = t.kind AND p.category_norm = t.category_norm' : ''}
       WHERE t.issue_date IS NOT NULL
         ${hasJobId ? 'AND t.job_id IS NULL' : ''}
         AND substr(t.issue_date, 1, 10) >= ?
         AND substr(t.issue_date, 1, 10) <= ?
         ${aidClause('t.asset_id')}
         ${projClause('t.project_id', hasTbProjId)}
         ${hasStoreId ? wsClause('t.store_id') : ''}
       ORDER BY eff_date DESC, t.id DESC
    `, fromDate, toDate);

    for (const tb of tbRows) {
      if (!isValidIsoDate(tb.eff_date)) continue;
      const unpriced = tb.eff_price == null;
      if (unpriced) diagnostics.unpriced_tyre_battery++;
      const costC = unpriced ? 0 : toCents(Number(tb.qty) * Number(tb.eff_price));

      record(tb.asset_id, tb.eff_date.slice(0, 7), tb.project_id, {
        tyre_battery_cents: costC,
        tb_count: 1,
        unpriced_lines: unpriced ? 1 : 0,
      });

      if (details) {
        details.tyre_battery.push({
          id: tb.id,
          kind: tb.kind,
          date: tb.eff_date,
          asset_id: tb.asset_id,
          project_id: tb.project_id || null,
          project_name: projNameOf(tb.project_id),
          category: tb.category || null,
          min_no: tb.min_number || null,
          serial_no: tb.serial_no || null,
          qty: round2(tb.qty),
          unit_price: tb.eff_price != null ? round2(tb.eff_price) : null,
          total_cost: fromCents(costC),
        });
      }
    }
  }

  // =========================================================================
  // STREAM 4C (Other Maintenance): Unposted CCOM Outsourcing Invoices
  // =========================================================================
  if (hasTable('outsourcing_cost_links') && hasTable('outsourcing_requests')) {
    const hasSvcRecId = hasColumn('outsourcing_requests', 'service_record_id');
    const hasOutProjId = hasColumn('outsourcing_requests', 'project_id');
    const outRows = all(`
      SELECT l.id, r.id AS request_id, r.ref_no, r.asset_id, r.workshop_id,
             ${hasOutProjId ? 'r.project_id,' : 'NULL AS project_id,'}
             ${hasSvcRecId ? 'r.service_record_id,' : 'NULL AS service_record_id,'}
             l.invoice_no, substr(COALESCE(l.invoice_date, l.created_at), 1, 10) AS eff_date,
             COALESCE(l.amount, 0) AS amount, l.notes
        FROM outsourcing_cost_links l
        JOIN outsourcing_requests r ON r.id = l.request_id
       WHERE COALESCE(l.posted_to_parent, 0) = 0
         AND substr(COALESCE(l.invoice_date, l.created_at), 1, 10) >= ?
         AND substr(COALESCE(l.invoice_date, l.created_at), 1, 10) <= ?
         ${aidClause('r.asset_id')}
         ${projClause('r.project_id', hasOutProjId)}
         ${wsClause('r.workshop_id')}
       ORDER BY eff_date DESC, l.id DESC
    `, fromDate, toDate);

    for (const oc of outRows) {
      if (!isValidIsoDate(oc.eff_date)) continue;
      if (oc.service_record_id != null && serviceExternalIds.has(Number(oc.service_record_id))) continue;
      const amtC = toCents(oc.amount);
      record(oc.asset_id, oc.eff_date.slice(0, 7), oc.project_id, {
        ccom_unposted_cents: amtC,
      });
      if (details) {
        details.ccom_outsourcing.push({
          id: oc.id,
          ref_no: oc.ref_no,
          invoice_no: oc.invoice_no || null,
          date: oc.eff_date,
          asset_id: oc.asset_id,
          project_id: oc.project_id || null,
          project_name: projNameOf(oc.project_id),
          amount: fromCents(amtC),
          notes: oc.notes || null,
        });
      }
    }
  }

  // =========================================================================
  // STREAM 3E (Other Maintenance): Vehicle Other / Driver Costs (vehicle_driver_other_costs)
  //   By default captures non-wage `other_expenses` (or pure `amount` when salary/bata == 0);
  //   includes `driver_salary + bata_ot` when `includeDriverWages === true`.
  // =========================================================================
  if (hasTable('vehicle_driver_other_costs')) {
    const vdocRows = all(`
      SELECT v.id, v.asset_id, v.project_id,
             substr(COALESCE(NULLIF(TRIM(v.date), ''), v.month || '-01'), 1, 10) AS eff_date,
             v.month, v.cost_type, v.driver_name,
             COALESCE(v.driver_salary, 0) AS driver_salary,
             COALESCE(v.bata_ot, 0) AS bata_ot,
             COALESCE(v.other_expenses, 0) AS other_expenses,
             COALESCE(v.amount, 0) AS amount,
             v.description
        FROM vehicle_driver_other_costs v
       WHERE substr(COALESCE(NULLIF(TRIM(v.date), ''), v.month || '-01'), 1, 10) >= ?
         AND substr(COALESCE(NULLIF(TRIM(v.date), ''), v.month || '-01'), 1, 10) <= ?
         ${aidClause('v.asset_id')}
         ${projClause('v.project_id')}
       ORDER BY eff_date DESC, v.id DESC
    `, fromDate, toDate);

    for (const vd of vdocRows) {
      if (!isValidIsoDate(vd.eff_date)) continue;
      const salC = toCents(vd.driver_salary);
      const bataC = toCents(vd.bata_ot);
      const othExpC = toCents(vd.other_expenses);
      const amtC = toCents(vd.amount);
      const isDriverWageType = /driver|salary|bata|wage|payroll/i.test(String(vd.cost_type || ''));

      let effC;
      if (includeDriverWages) {
        effC = amtC > 0 ? amtC : (salC + bataC + othExpC);
      } else {
        if (othExpC > 0) effC = othExpC;
        else if (salC === 0 && bataC === 0 && !isDriverWageType && amtC > 0) effC = amtC;
        else effC = 0;
      }
      if (effC <= 0) continue;

      const ym = vd.month && /^\d{4}-\d{2}$/.test(vd.month) ? vd.month : vd.eff_date.slice(0, 7);
      record(vd.asset_id, ym, vd.project_id, {
        driver_other_cents: effC,
        driver_other_count: 1,
      });

      if (details) {
        details.driver_other_costs.push({
          id: vd.id,
          date: vd.eff_date,
          month: ym,
          asset_id: vd.asset_id,
          project_id: vd.project_id || null,
          project_name: projNameOf(vd.project_id),
          cost_type: vd.cost_type || 'Other Expense',
          driver_name: vd.driver_name || null,
          description: vd.description || vd.cost_type || 'Vehicle Other Maintenance Expense',
          driver_salary: fromCents(salC),
          bata_ot: fromCents(bataC),
          other_expenses: fromCents(othExpC),
          amount: fromCents(effC),
        });
      }
    }
  }

  // =========================================================================
  // STREAM 2: Hose Repair Costs (Hydraulic Hose Shop via assetBridge)
  // =========================================================================
  if (config.hydraulicEnabled) {
    try {
      const hydBridge = require('../hydraulic/assetBridge');
      const hydData = hydBridge.getHydraulicCostsForRange({
        fromDate,
        toDate,
        assetId: targetAid,
        projectId: targetPid,
        basisMode: hoseBasis,
        pendingBasis: pendingHoseBasis,
        includeItems: includeHoseItems,
      });

      diagnostics.hose_verified_count = hydData.totals.verified_count;
      diagnostics.hose_pending_count = hydData.totals.pending_count;
      diagnostics.hose_excluded_count = hydData.totals.excluded_count;
      diagnostics.hose_overhead_count = hydData.totals.overhead_count;
      diagnostics.hose_overhead_amount = fromCents(hydData.totals.overhead_cents);
      diagnostics.hose_unlinked_count = hydData.totals.unlinked_count;
      diagnostics.hose_unlinked_amount = fromCents(hydData.totals.unlinked_cents);

      for (const inv of hydData.invoices) {
        if (!isValidIsoDate(inv.invoice_date)) continue;
        if (inv.cost_status === 'EXCLUDE_DUPLICATE') continue;
        const effectiveForBucket = inv.asset_id != null
          ? inv.effective_cents
          : (inv.is_shop_overhead ? 0 : (hoseBasis === 'verified_only' ? inv.verified_cents : inv.billed_cents));

        if (inv.is_shop_overhead && inv.asset_id == null) {
          if (details && targetAid == null) {
            details.shop_overhead_hoses.push({
              invoice_id: inv.invoice_id,
              invoice_no: inv.invoice_no,
              date: inv.invoice_date,
              month: inv.month,
              machine_name: inv.machine_name,
              billed_to: inv.billed_to,
              cost_status: inv.cost_status,
              our_cost: fromCents(inv.our_cost_cents),
              billed_amount: fromCents(inv.billed_cents),
            });
          }
          continue;
        }

        record(inv.asset_id, inv.month, inv.project_id, {
          hose_repair_cents: effectiveForBucket,
          hose_verified_cents: inv.verified_cents,
          hose_pending_cents: inv.pending_cents,
          hose_our_cost_cents: inv.our_cost_cents,
          hose_billed_cents: inv.billed_cents,
          hose_savings_cents: inv.market_savings_cents,
          hose_count: 1,
        });

        if (details) {
          details.hose_repairs.push({
            invoice_id: inv.invoice_id,
            invoice_no: inv.invoice_no,
            date: inv.invoice_date,
            month: inv.month,
            asset_id: inv.asset_id,
            project_id: inv.project_id || null,
            project_name: projNameOf(inv.project_id),
            machine_name: inv.machine_name,
            billed_to: inv.billed_to,
            w1_job_card_id: inv.w1_job_card_id,
            cost_status: inv.cost_status,
            is_warranty: inv.is_warranty,
            line_count: inv.line_count,
            our_cost: fromCents(inv.our_cost_cents),
            billed_amount: fromCents(inv.billed_cents),
            effective_cost: fromCents(effectiveForBucket),
            market_savings: fromCents(inv.market_savings_cents),
            items: inv.items || undefined,
          });
        }
      }
    } catch (_) {
      // Hydraulic DB unavailable in lightweight tests
    }
  }

  // =========================================================================
  // STREAM 4 (SEPARATE INFORMATIONAL): Fuel Costs (fuel_issues — NEVER Deducted!)
  //   Also captures meter_reading min/max for Working-Unbilled vs Idle detection.
  // =========================================================================
  if (hasTable('fuel_issues')) {
    const fuelCostExpr = buildFuelCostCentsExpr('fi');
    const fuelNotVoid = buildFuelVoidedExpr('fi');
    const hasFuelTanks = hasTable('fuel_tanks');
    const hasSrcTank = hasColumn('fuel_issues', 'source_tank_id');
    const hasBulkTank = hasColumn('fuel_issues', 'bulk_tank_id');
    const hasTargetProj = hasColumn('fuel_issues', 'target_project_id');
    const hasProj = hasColumn('fuel_issues', 'project_id');
    const hasSrcProj = hasColumn('fuel_issues', 'source_project_id');
    const hasFuelType = hasColumn('fuel_issues', 'fuel_type');
    const hasFuelKind = hasColumn('fuel_issues', 'fuel_kind');
    const hasStation = hasColumn('fuel_issues', 'station_name');
    const hasDriver = hasColumn('fuel_issues', 'driver_name');

    const hasTankProj = hasFuelTanks && hasColumn('fuel_tanks', 'project_id');
    const projCols = [
      hasTankProj ? 'ft.project_id' : null,
      hasTargetProj ? 'fi.target_project_id' : null,
      hasProj ? 'fi.project_id' : null,
      hasSrcProj ? 'fi.source_project_id' : null,
    ].filter(Boolean);
    const projExpr = projCols.length ? `COALESCE(${projCols.join(', ')})` : 'NULL';
    const tankJoinCol = hasSrcTank && hasBulkTank
      ? 'COALESCE(fi.source_tank_id, fi.bulk_tank_id)'
      : (hasSrcTank ? 'fi.source_tank_id' : (hasBulkTank ? 'fi.bulk_tank_id' : 'NULL'));

    const fuelRows = all(`
      SELECT fi.id, fi.issue_no, fi.asset_id,
             substr(fi.issue_date, 1, 10) AS eff_date,
             ${projExpr} AS proj_id,
             COALESCE(fi.litres, 0) AS litres,
             ${fuelCostExpr} AS cost_cents,
             fi.meter_reading,
             ${hasFuelType && hasFuelKind ? "COALESCE(fi.fuel_type, fi.fuel_kind, 'AUTO_DIESEL')" : (hasFuelType ? "COALESCE(fi.fuel_type, 'AUTO_DIESEL')" : "'AUTO_DIESEL'")} AS fuel_type,
             ${hasDriver ? 'fi.driver_name' : 'NULL'} AS driver_name,
             ${hasFuelTanks ? `COALESCE(ft.name, ${hasStation ? 'fi.station_name,' : ''} 'Bowser')` : (hasStation ? "COALESCE(fi.station_name, 'Bowser')" : "'Bowser'")} AS tank_name
        FROM fuel_issues fi
        ${hasFuelTanks ? `LEFT JOIN fuel_tanks ft ON CAST(ft.id AS TEXT) = CAST(${tankJoinCol} AS TEXT)` : ''}
       WHERE ${fuelNotVoid}
         AND substr(fi.issue_date, 1, 10) >= ?
         AND substr(fi.issue_date, 1, 10) <= ?
         ${aidClause('fi.asset_id')}
         ${targetPid != null ? ` AND (${projExpr}) = ${targetPid}` : ''}
       ORDER BY eff_date DESC, fi.id DESC
    `, fromDate, toDate);

    for (const f of fuelRows) {
      if (!isValidIsoDate(f.eff_date)) continue;
      const costC = Number(f.cost_cents) || 0;
      const litres = Number(f.litres) || 0;
      record(f.asset_id, f.eff_date.slice(0, 7), f.proj_id, {
        fuel_cost_cents: costC,
        fuel_litres: litres,
        fuel_count: 1,
      });

      if (f.asset_id != null && f.meter_reading != null && Number(f.meter_reading) > 0) {
        const op = ensureOps(Number(f.asset_id));
        const mVal = Number(f.meter_reading);
        if (op.min_meter == null || mVal < op.min_meter) op.min_meter = mVal;
        if (op.max_meter == null || mVal > op.max_meter) op.max_meter = mVal;
      }

      if (details) {
        details.fuel_logs.push({
          id: f.id,
          issue_no: f.issue_no || null,
          date: f.eff_date,
          month: f.eff_date.slice(0, 7),
          asset_id: f.asset_id,
          project_id: f.proj_id || null,
          project_name: projNameOf(f.proj_id),
          fuel_type: f.fuel_type,
          tank_name: f.tank_name,
          driver_name: f.driver_name || null,
          meter_reading: f.meter_reading != null ? Number(f.meter_reading) : null,
          litres: round2(litres),
          rate_per_litre: litres > 0 ? round2(fromCents(costC) / litres) : 0,
          total_cost: fromCents(costC),
        });
      }
    }
  }

  // Operational Telemetry: Daily Working Conditions & Active Site Allocations
  if (hasTable('fuel_daily_conditions')) {
    try {
      const condRows = all(`
        SELECT asset_id, COUNT(*) AS working_days
          FROM fuel_daily_conditions
         WHERE asset_id IS NOT NULL
           AND substr(condition_date, 1, 10) >= ?
           AND substr(condition_date, 1, 10) <= ?
           AND UPPER(COALESCE(working_status, '')) IN ('WORKING', 'ACTIVE', 'RUNNING', 'OPERATIONAL')
           ${aidClause('asset_id')}
         GROUP BY asset_id
      `, fromDate, toDate);
      for (const cr of condRows) {
        ensureOps(Number(cr.asset_id)).working_condition_days = Number(cr.working_days) || 0;
      }
    } catch (_) {}
  }

  if (hasTable('fleet_vehicle_allocations')) {
    try {
      const hasMonthFrom = hasColumn('fleet_vehicle_allocations', 'month_from');
      const hasMonthTo = hasColumn('fleet_vehicle_allocations', 'month_to');
      const hasAllocProj = hasColumn('fleet_vehicle_allocations', 'project_id');
      const allocRows = all(`
        SELECT asset_id, COUNT(*) AS c
          FROM fleet_vehicle_allocations
         WHERE asset_id IS NOT NULL
           AND COALESCE(active, 1) = 1
           AND (
             (month >= ? AND month <= ?)
             ${hasMonthFrom && hasMonthTo ? 'OR (COALESCE(month_from, month) <= ? AND COALESCE(month_to, month, ?) >= ?)' : ''}
           )
           ${aidClause('asset_id')}
           ${hasAllocProj ? projClause('project_id') : ''}
         GROUP BY asset_id
      `, ...(hasMonthFrom && hasMonthTo ? [fromYm, toYm, toYm, toYm, fromYm] : [fromYm, toYm]));
      for (const ar of allocRows) {
        ensureOps(Number(ar.asset_id)).active_allocations = Number(ar.c) || 0;
      }
    } catch (_) {}
  }

  // =========================================================================
  // STREAM 5A: Hiring Revenue — Fleet Bills (net of fleet_credit_notes!)
  // =========================================================================
  if (hasTable('fleet_bills')) {
    const statusFilter = includeDraftBills
      ? "fb.status <> 'VOID'"
      : "fb.status NOT IN ('VOID', 'DRAFT')";
    const hasCreditNotes = hasTable('fleet_credit_notes');
    const cnSub = hasCreditNotes
      ? 'COALESCE((SELECT SUM(cn.amount_cents) FROM fleet_credit_notes cn WHERE cn.bill_id = fb.id), 0)'
      : '0';

    const billRows = all(`
      SELECT fb.id, fb.invoice_number, fb.year, fb.month, fb.period_key,
             fb.period_start, fb.period_end, fb.asset_id, fb.asset_code,
             fb.project_id, fb.project_name, fb.billing_mode, fb.rate_basis,
             fb.rate_cents, fb.billable_units, fb.rental_amount_cents,
             fb.fuel_litres, fb.fuel_cost_cents, fb.breakdown_days,
             fb.breakdown_deduct_cents, fb.subtotal_cents,
             fb.sscl_cents, fb.vat_cents, fb.grand_total_cents,
             fb.status, fb.issued_date, fb.notes,
             ${cnSub} AS credit_notes_cents
        FROM fleet_bills fb
       WHERE ${statusFilter}
         AND fb.period_key >= ?
         AND fb.period_key <= ?
         ${aidClause('fb.asset_id')}
         ${projClause('fb.project_id')}
       ORDER BY fb.period_key DESC, fb.id DESC
    `, fromYm, toYm);

    for (const b of billRows) {
      const revC = computeHireRevenueCents(b, revenueBasis);
      const rentalC = Number(b.rental_amount_cents) || 0;
      const fuelRechC = Number(b.fuel_cost_cents) || 0;
      const bdDedC = Number(b.breakdown_deduct_cents) || 0;
      const cnC = Number(b.credit_notes_cents) || 0;
      const taxC = (Number(b.sscl_cents) || 0) + (Number(b.vat_cents) || 0);
      const grandC = Number(b.grand_total_cents) || 0;

      if (cnC > 0) diagnostics.credit_notes_amount = round2(diagnostics.credit_notes_amount + fromCents(cnC));

      if (String(b.status).toUpperCase() === 'DRAFT') {
        diagnostics.draft_hire_bills_count++;
        diagnostics.draft_hire_bills_amount = round2(diagnostics.draft_hire_bills_amount + fromCents(revC));
      } else {
        diagnostics.issued_hire_bills_count++;
      }

      record(b.asset_id, b.period_key, b.project_id, {
        hiring_revenue_cents: revC,
        hiring_rental_cents: rentalC,
        hiring_fuel_recharge_cents: fuelRechC,
        hiring_breakdown_deduct_cents: bdDedC,
        hiring_credit_notes_cents: cnC,
        hiring_tax_cents: taxC,
        hiring_gross_billed_cents: grandC,
        hiring_bill_count: 1,
      });

      if (details) {
        details.hiring_revenue.push({
          source: 'fleet_bill',
          id: b.id,
          invoice_no: b.invoice_number || `BILL-${b.id}`,
          date: b.issued_date || b.period_end || b.period_start,
          month: b.period_key,
          asset_id: b.asset_id,
          project_id: b.project_id,
          project_name: b.project_name || null,
          billing_mode: b.billing_mode,
          rate_basis: b.rate_basis,
          billable_units: round2(b.billable_units),
          rate: fromCents(b.rate_cents),
          rental_gross: fromCents(rentalC),
          breakdown_days: Number(b.breakdown_days) || 0,
          breakdown_deduction: fromCents(bdDedC),
          credit_notes: fromCents(cnC),
          fuel_recharge: fromCents(fuelRechC),
          tax_amount: fromCents(taxC),
          gross_billed: fromCents(grandC),
          hiring_revenue: fromCents(revC),
          status: b.status,
          notes: b.notes || null,
        });
      }
    }
  }

  // =========================================================================
  // STREAM 5B: Hiring Revenue — Manual Entries (vehicle_hiring_revenue)
  // =========================================================================
  if (hasTable('vehicle_hiring_revenue')) {
    const manualRows = all(`
      SELECT vhr.id, vhr.asset_id, substr(vhr.date, 1, 10) AS eff_date, vhr.month,
             vhr.project_id, p.name AS project_name, vhr.hire_type,
             vhr.quantity, vhr.hire_rate, vhr.total_revenue, vhr.invoice_no, vhr.notes
        FROM vehicle_hiring_revenue vhr
        LEFT JOIN projects p ON p.id = vhr.project_id
       WHERE substr(vhr.date, 1, 10) >= ?
         AND substr(vhr.date, 1, 10) <= ?
         ${aidClause('vhr.asset_id')}
         ${projClause('vhr.project_id')}
       ORDER BY eff_date DESC, vhr.id DESC
    `, fromDate, toDate);

    for (const m of manualRows) {
      if (!isValidIsoDate(m.eff_date)) continue;
      const revC = toCents(m.total_revenue);
      const ym = m.month && /^\d{4}-\d{2}$/.test(m.month) ? m.month : m.eff_date.slice(0, 7);
      record(m.asset_id, ym, m.project_id, {
        hiring_revenue_cents: revC,
        hiring_rental_cents: revC,
        hiring_direct_cents: revC,
        hiring_gross_billed_cents: revC,
        hiring_bill_count: 1,
      });

      if (details) {
        details.hiring_revenue.push({
          source: 'manual_revenue',
          id: m.id,
          invoice_no: m.invoice_no || `REV-${m.id}`,
          date: m.eff_date,
          month: ym,
          asset_id: m.asset_id,
          project_id: m.project_id,
          project_name: m.project_name || null,
          billing_mode: 'MANUAL',
          rate_basis: String(m.hire_type || 'HOURLY').toUpperCase(),
          billable_units: round2(m.quantity),
          rate: round2(m.hire_rate),
          rental_gross: fromCents(revC),
          breakdown_days: 0,
          breakdown_deduction: 0,
          credit_notes: 0,
          fuel_recharge: 0,
          tax_amount: 0,
          gross_billed: fromCents(revC),
          hiring_revenue: fromCents(revC),
          status: 'RECORDED',
          notes: m.notes || null,
        });
      }
    }
  }

  // Record unallocated totals in diagnostics
  const unalloc = byAsset.get('UNALLOCATED');
  if (unalloc) {
    const uf = finalizeBucket(unalloc);
    diagnostics.unallocated_general_repair = uf.general_repair_cost;
    diagnostics.unallocated_hose_repair = uf.hose_repair_cost;
    diagnostics.unallocated_service_cost = uf.service_cost;
    diagnostics.unallocated_other_maintenance = uf.other_maintenance_cost;
    diagnostics.unallocated_total_maintenance = uf.total_maintenance_cost;
    diagnostics.unallocated_fuel = uf.fuel_cost;
    diagnostics.unallocated_hiring_revenue = uf.hiring_revenue;
  }

  return {
    fleetTotals,
    byAsset,
    byAssetMonth,
    byMonth,
    byYear,
    byAssetProject,
    byProject,
    byProjectAsset,
    byAssetOps,
    diagnostics,
    details,
  };
}

// ---------------------------------------------------------------------------
// Public API 1: Cost Teardown Summary (Monthly / Yearly + 12-Mo / YoY / Custom)
// ---------------------------------------------------------------------------

function parseAssetIdsFilter(raw) {
  if (!raw) return null;
  const arr = Array.isArray(raw) ? raw : String(raw).split(',');
  const nums = arr.map((x) => Number(String(x).trim())).filter((n) => Number.isInteger(n) && n > 0);
  return nums.length ? new Set(nums) : null;
}

function getTeardownSummary(opts = {}) {
  const period = resolvePeriodSpec(opts);
  const groupBy = String(opts.groupBy || opts.group_by || 'section').toLowerCase() === 'project' ? 'project' : 'section';
  const filterSectionId = opts.section_id != null && opts.section_id !== '' ? Number(opts.section_id) : null;
  const projectFilter = siteAttribution.parseStrictProjectFilter({
    project_id: opts.project_id ?? opts.projectId ?? opts.site_id ?? opts.siteId,
  });
  const filterProjectInvalid = Boolean(projectFilter.invalid);
  const filterProjectId = filterProjectInvalid ? -1 : (projectFilter.specified ? projectFilter.projectId : null);
  const filterAssetIds = parseAssetIdsFilter(opts.asset_ids || opts.assetIds);
  const filterFleetRoleRaw = String(opts.fleet_role || '').trim().toUpperCase();
  const filterFleetRole = VALID_ROLES.includes(filterFleetRoleRaw) ? filterFleetRoleRaw : null;
  const filterActivityStatus = String(opts.activity_status || 'all').trim().toUpperCase();
  const search = String(opts.search || '').trim().toLowerCase();

  // Hide Zero Activity: honor either `hide_zero_activity` or legacy `active_only`
  const hideZeroActivity = opts.hide_zero_activity !== undefined
    ? (opts.hide_zero_activity !== '0' && opts.hide_zero_activity !== 'false' && opts.hide_zero_activity !== false)
    : (opts.active_only === '1' || opts.active_only === 'true' || opts.activeOnly === true);

  const includeDraftBills = opts.include_draft_bills !== '0' && opts.include_draft_bills !== 'false' && opts.includeDraftBills !== false;
  const revenueBasis = ['net_ex_tax', 'subtotal_ex_tax', 'gross_incl_tax'].includes(opts.revenue_basis)
    ? opts.revenue_basis
    : 'net_ex_tax';
  const hoseBasis = ['effective', 'verified_only', 'billed', 'our_cost'].includes(opts.hose_basis)
    ? opts.hose_basis
    : 'effective';
  const pendingHoseBasis = opts.pending_hose_basis === 'our_cost' ? 'our_cost' : 'billed';
  const includeServices = opts.include_services !== '0' && opts.include_services !== 'false';
  const includeTyreBattery = opts.include_tyre_battery !== '0' && opts.include_tyre_battery !== 'false';
  const includeDriverWages = opts.include_driver_wages === '1' || opts.include_driver_wages === 'true' || opts.includeDriverWages === true;

  const workingFuelLitres = opts.working_fuel_litres != null && opts.working_fuel_litres !== '' && Number.isFinite(Number(opts.working_fuel_litres))
    ? Math.max(0, Number(opts.working_fuel_litres))
    : DEFAULT_WORKING_FUEL_LITRES;
  const workingFuelSlips = opts.working_fuel_slips != null && opts.working_fuel_slips !== '' && Number.isFinite(Number(opts.working_fuel_slips))
    ? Math.max(1, Number(opts.working_fuel_slips))
    : DEFAULT_WORKING_FUEL_SLIPS;
  const thresholds = { workingFuelLitres, workingFuelSlips };

  const ws = opts.ws || null;
  const wantDetails = Boolean(opts._includeScanDetails);
  const wantHoseItems = Boolean(opts._includeHoseItems);

  const { rows: allAssets, byId: assetById } = loadAssetDirectory();
  const projectMap = loadProjectMap();
  const singleAssetId = filterAssetIds && filterAssetIds.size === 1 ? [...filterAssetIds][0] : null;

  // True transaction-level site scan: when a project filter is active, EVERY stream is
  // filtered in SQL by transaction-level project_id (or returns empty immediately if invalid).
  const scan = scanStreamsForPeriod({
    period,
    assetId: singleAssetId,
    projectId: filterProjectInvalid ? -1 : filterProjectId,
    ws,
    includeDraftBills,
    revenueBasis,
    hoseBasis,
    pendingHoseBasis,
    includeServices,
    includeTyreBattery,
    includeDriverWages,
    collectDetails: wantDetails,
    includeHoseItems: wantHoseItems,
  });

  const selectedProject = filterProjectId && !filterProjectInvalid ? (projectMap.get(filterProjectId) || null) : null;
  const currentCountByProject = new Map();
  for (const a of allAssets) {
    if (a.current_project_id != null && Number(a.current_project_id) > 0) {
      const pid = Number(a.current_project_id);
      currentCountByProject.set(pid, (currentCountByProject.get(pid) || 0) + 1);
    }
  }

  const sitesVisitedFor = (asset) => {
    const pm = scan.byAssetProject.get(asset.id);
    if (!pm || pm.size === 0) return [];
    return [...pm.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([pid]) => {
        const p = projectMap.get(pid);
        return {
          project_id: pid,
          project_code: p ? p.code : null,
          project_name: p ? p.name : `Project #${pid}`,
          is_current: Number(asset.current_project_id || 0) === pid,
        };
      });
  };

  const resolveAssetProject = (asset) => {
    if (filterProjectId && !filterProjectInvalid) {
      return {
        project_id: filterProjectId,
        project_name: selectedProject ? selectedProject.name : `Project #${filterProjectId}`,
      };
    }
    const pm = scan.byAssetProject.get(asset.id);
    if (pm && pm.size > 0) {
      let bestPid = null;
      let bestW = -1;
      for (const [pid, w] of pm.entries()) {
        if (w > bestW) { bestW = w; bestPid = pid; }
      }
      if (bestPid != null) {
        const p = projectMap.get(bestPid);
        return { project_id: bestPid, project_name: p ? p.name : `Project #${bestPid}` };
      }
    }
    if (asset.default_project_id) {
      return { project_id: asset.default_project_id, project_name: asset.default_project_name || `Project #${asset.default_project_id}` };
    }
    return { project_id: null, project_name: 'Unassigned Site' };
  };

  const sectionBuckets = new Map();
  const ensureSection = (key, meta) => {
    if (!sectionBuckets.has(key)) {
      sectionBuckets.set(key, {
        ...meta,
        vehicle_count: 0,
        active_vehicle_count: 0,
        current_vehicle_count: meta.current_vehicle_count || 0,
        transferred_out_vehicle_count: 0,
        bucket: emptyBucketCents(),
        split: emptySplitCents(),
      });
    }
    return sectionBuckets.get(key);
  };

  const vehiclesAll = [];
  const filteredTotals = emptyBucketCents();
  const fleetSplit = emptySplitCents();
  const filteredByMonth = new Map();
  const filteredByYear = new Map();
  const monthSplits = new Map();
  const yearSplits = new Map();

  const ensureSplit = (map, key) => {
    if (!map.has(key)) map.set(key, emptySplitCents());
    return map.get(key);
  };

  const addAssetSeries = (assetKey, assetObj) => {
    const am = scan.byAssetMonth.get(assetKey);
    if (!am) return;
    // Group asset's monthly buckets by year too so YoY split classifies per-year!
    const assetYearBuckets = new Map();
    for (const [ym, b] of am.entries()) {
      if (!filteredByMonth.has(ym)) filteredByMonth.set(ym, emptyBucketCents());
      addIntoBucket(filteredByMonth.get(ym), b);
      if (assetKey === 'UNALLOCATED') {
        accumulateUnallocatedIntoSplit(ensureSplit(monthSplits, ym), b);
      } else {
        const mCls = classifyVehiclePeriod(assetObj, b, null, thresholds);
        accumulateVehicleIntoSplit(ensureSplit(monthSplits, ym), assetObj, b, mCls);
      }

      const yr = ym.slice(0, 4);
      if (!filteredByYear.has(yr)) filteredByYear.set(yr, emptyBucketCents());
      addIntoBucket(filteredByYear.get(yr), b);
      if (!assetYearBuckets.has(yr)) assetYearBuckets.set(yr, emptyBucketCents());
      addIntoBucket(assetYearBuckets.get(yr), b);
    }
    for (const [yr, yb] of assetYearBuckets.entries()) {
      if (assetKey === 'UNALLOCATED') {
        accumulateUnallocatedIntoSplit(ensureSplit(yearSplits, yr), yb);
      } else {
        const yCls = classifyVehiclePeriod(assetObj, yb, null, thresholds);
        accumulateVehicleIntoSplit(ensureSplit(yearSplits, yr), assetObj, yb, yCls);
      }
    }
  };

  const hasVehicleLevelFilter = Boolean(filterSectionId || filterAssetIds || filterFleetRole || search);
  const isFiltered = Boolean(filterSectionId || filterProjectId || filterProjectInvalid || filterAssetIds || filterFleetRole || search);
  const isAllSitesProjectGroup = groupBy === 'project' && !filterProjectId && !filterProjectInvalid;
  const matchedAssetIds = new Set();

  for (const a of allAssets) {
    if (filterProjectInvalid) continue;
    if (filterAssetIds && !filterAssetIds.has(a.id)) continue;
    if (filterFleetRole && a.fleet_role !== filterFleetRole) continue;

    // Single-site strict inclusion rule:
    //   Include vehicle IF AND ONLY IF it is currently assigned to `filterProjectId`
    //   OR it incurred ANY historical transaction at `filterProjectId` during this period!
    const isCurrentAtSelectedSite = filterProjectId != null
      ? Number(a.current_project_id || 0) === filterProjectId
      : false;
    const hasTxAtSelectedSite = filterProjectId != null ? scan.byAsset.has(a.id) : false;
    if (filterProjectId != null && !isCurrentAtSelectedSite && !hasTxAtSelectedSite) continue;

    const proj = resolveAssetProject(a);
    const visited = sitesVisitedFor(a);
    const secId = a.section_id || null;
    const secName = a.section_name || 'Other / Unclassified';
    const secCode = a.section_code || 'GENERAL_OTHER';
    const secSort = a.section_sort != null ? Number(a.section_sort) : 999;

    if (filterSectionId && secId !== filterSectionId) continue;
    if (search) {
      const visitedNames = visited.map((sv) => sv.project_name).join(' ');
      const hay = `${a.code || ''} ${a.registration || ''} ${a.ec_code || ''} ${a.type || ''} ${a.brand || ''} ${secName} ${proj.project_name} ${visitedNames} ${a.fleet_role || ''}`.toLowerCase();
      if (!hay.includes(search)) continue;
    }

    matchedAssetIds.add(a.id);

    const rawBucket = scan.byAsset.get(a.id) || emptyBucketCents();
    const ops = scan.byAssetOps.get(a.id) || null;
    const hasAct = bucketHasAnyActivity(rawBucket);
    const cls = classifyVehiclePeriod(a, rawBucket, ops, thresholds);

    const isTransferredOut = filterProjectId != null && !isCurrentAtSelectedSite;
    const siteAssignmentStatus = filterProjectId != null
      ? (isCurrentAtSelectedSite ? 'CURRENT' : 'TRANSFERRED_OUT')
      : 'ALL';
    const curProjObj = a.current_project_id ? projectMap.get(Number(a.current_project_id)) : null;
    const currentProjectName = curProjObj ? curProjObj.name : (a.current_project_id ? `Project #${a.current_project_id}` : 'Unassigned Site');

    // In All-Sites `group_by = 'project'` mode, site rows are populated from true
    // transaction-level `(project_id, asset_id)` slices below instead of collapsing
    // multi-site vehicles into one dominant site.
    if (!isAllSitesProjectGroup) {
      const grpKey = groupBy === 'project'
        ? (proj.project_id != null ? `proj:${proj.project_id}` : 'proj:unassigned')
        : (secId != null ? `sec:${secId}` : 'sec:unassigned');
      const grpMeta = groupBy === 'project'
        ? {
            id: proj.project_id,
            code: selectedProject && selectedProject.code ? selectedProject.code : (proj.project_id ? `PRJ-${proj.project_id}` : 'UNASSIGNED'),
            name: proj.project_name,
            sort_order: proj.project_id ? 10 : 999,
            is_unallocated: false,
            current_vehicle_count: proj.project_id ? (currentCountByProject.get(Number(proj.project_id)) || 0) : 0,
          }
        : { id: secId, code: secCode, name: secName, sort_order: secSort, is_unallocated: false };

      const secEntry = ensureSection(grpKey, grpMeta);
      secEntry.vehicle_count++;
      if (hasAct) secEntry.active_vehicle_count++;
      if (isTransferredOut) secEntry.transferred_out_vehicle_count++;
      addIntoBucket(secEntry.bucket, rawBucket);
      accumulateVehicleIntoSplit(secEntry.split, a, rawBucket, cls);
    }

    addIntoBucket(filteredTotals, rawBucket);
    accumulateVehicleIntoSplit(fleetSplit, a, rawBucket, cls);
    if (hasAct) addAssetSeries(a.id, a);

    const fin = finalizeBucket(rawBucket);
    vehiclesAll.push({
      asset_id: a.id,
      code: a.code,
      registration: a.registration,
      ec_code: a.ec_code,
      brand: a.brand,
      type: a.type,
      asset_class: a.asset_class,
      ownership: a.ownership,
      fleet_role: a.fleet_role || 'HIRING_FLEET',
      status: a.status,
      section_id: secId,
      section_code: secCode,
      section_name: secName,
      project_id: proj.project_id,
      project_name: proj.project_name,
      current_project_id: a.current_project_id || null,
      current_project_name: currentProjectName,
      site_assignment_status: siteAssignmentStatus,
      is_transferred_out: isTransferredOut,
      sites_visited: visited,
      multi_site_in_period: visited.length > 1,
      has_activity: hasAct,
      ...cls,
      ...fin,
    });
  }

  // All-Sites `group_by = 'project'` true transaction-level site bucketing:
  // Every transaction lands on the exact site where it occurred so multi-site vehicles split
  // cleanly across sites and empty sites keep 100% of their historical costs.
  if (isAllSitesProjectGroup) {
    for (const [projKey, assetSliceMap] of scan.byProjectAsset.entries()) {
      const pid = projKey === 'UNASSIGNED' ? null : Number(projKey);
      const pObj = pid != null ? projectMap.get(pid) : null;
      const grpKey = pid != null ? `proj:${pid}` : 'proj:unassigned';
      const secEntry = ensureSection(grpKey, {
        id: pid,
        code: pObj && pObj.code ? pObj.code : (pid != null ? `PRJ-${pid}` : 'UNASSIGNED'),
        name: pObj ? pObj.name : (pid != null ? `Project #${pid}` : 'Unassigned Site / No Site Link'),
        sort_order: pid != null ? 10 : 1000,
        is_unallocated: pid == null,
        current_vehicle_count: pid != null ? (currentCountByProject.get(pid) || 0) : 0,
      });

      for (const [aKey, sliceBucket] of assetSliceMap.entries()) {
        if (aKey === 'UNALLOCATED') {
          if (!hasVehicleLevelFilter && bucketHasAnyActivity(sliceBucket)) {
            addIntoBucket(secEntry.bucket, sliceBucket);
            accumulateUnallocatedIntoSplit(secEntry.split, sliceBucket);
          }
          continue;
        }
        const aid = Number(aKey);
        if (!matchedAssetIds.has(aid)) continue;
        const aObj = assetById.get(aid);
        if (!aObj) continue;
        const sliceHasAct = bucketHasAnyActivity(sliceBucket);
        const sliceCls = classifyVehiclePeriod(aObj, sliceBucket, scan.byAssetOps.get(aid) || null, thresholds);
        secEntry.vehicle_count++;
        if (sliceHasAct) secEntry.active_vehicle_count++;
        if (pid != null && Number(aObj.current_project_id || 0) !== pid) {
          secEntry.transferred_out_vehicle_count++;
        }
        addIntoBucket(secEntry.bucket, sliceBucket);
        accumulateVehicleIntoSplit(secEntry.split, aObj, sliceBucket, sliceCls);
      }
    }
    // Also surface zero-activity projects that currently have parked vehicles when hideZeroActivity is false
    if (!hideZeroActivity) {
      for (const [pid, curCnt] of currentCountByProject.entries()) {
        const grpKey = `proj:${pid}`;
        if (!sectionBuckets.has(grpKey) && !hasVehicleLevelFilter) {
          const pObj = projectMap.get(pid);
          const secEntry = ensureSection(grpKey, {
            id: pid,
            code: pObj && pObj.code ? pObj.code : `PRJ-${pid}`,
            name: pObj ? pObj.name : `Project #${pid}`,
            sort_order: 10,
            is_unallocated: false,
            current_vehicle_count: curCnt,
          });
          secEntry.vehicle_count = curCnt;
        }
      }
    }
  }

  // Unallocated (null asset_id) transactions:
  // Included in grand totals whenever no vehicle-level filter (section/asset/role/search) is active.
  // In single-site mode (`project_id = X`), `scan.byAsset.get('UNALLOCATED')` contains ONLY
  // null-asset overhead explicitly stamped with `project_id = X`!
  const unallocRaw = scan.byAsset.get('UNALLOCATED');
  const unallocated = unallocRaw ? finalizeBucket(unallocRaw) : finalizeBucket(emptyBucketCents());
  if (!filterProjectInvalid && !hasVehicleLevelFilter && unallocRaw && bucketHasAnyActivity(unallocRaw)) {
    if (isAllSitesProjectGroup) {
      // Already folded into each site's transaction-level row above — just add to grandTotals/series!
      addIntoBucket(filteredTotals, unallocRaw);
      accumulateUnallocatedIntoSplit(fleetSplit, unallocRaw);
      addAssetSeries('UNALLOCATED', null);
    } else if (groupBy === 'project' && filterProjectId != null) {
      const grpKey = `proj:${filterProjectId}`;
      const uSec = ensureSection(grpKey, {
        id: filterProjectId,
        code: selectedProject && selectedProject.code ? selectedProject.code : `PRJ-${filterProjectId}`,
        name: selectedProject ? selectedProject.name : `Project #${filterProjectId}`,
        sort_order: 10,
        is_unallocated: false,
        current_vehicle_count: currentCountByProject.get(filterProjectId) || 0,
      });
      addIntoBucket(uSec.bucket, unallocRaw);
      accumulateUnallocatedIntoSplit(uSec.split, unallocRaw);
      addIntoBucket(filteredTotals, unallocRaw);
      accumulateUnallocatedIntoSplit(fleetSplit, unallocRaw);
      addAssetSeries('UNALLOCATED', null);
    } else {
      const uSec = ensureSection('unallocated', {
        id: null,
        code: 'UNALLOCATED',
        name: filterProjectId != null
          ? 'Unallocated Site Overhead (No Vehicle Link)'
          : 'Unallocated / Workshop Overhead (No Vehicle Link)',
        sort_order: 1000,
        is_unallocated: true,
      });
      addIntoBucket(uSec.bucket, unallocRaw);
      accumulateUnallocatedIntoSplit(uSec.split, unallocRaw);
      addIntoBucket(filteredTotals, unallocRaw);
      accumulateUnallocatedIntoSplit(fleetSplit, unallocRaw);
      addAssetSeries('UNALLOCATED', null);
    }
  }

  // Apply vehicle-view filters (`hide_zero_activity` & `activity_status`) without distorting totals
  const vehicles = vehiclesAll.filter((v) => {
    if (filterActivityStatus && filterActivityStatus !== 'ALL') {
      if (filterActivityStatus === 'WORKING_UNBILLED') return v.operational_status === 'WORKING_UNBILLED';
      if (filterActivityStatus === 'TRULY_IDLE_DRAIN') return v.operational_status === 'IDLE_COST_DRAIN';
      return v.activity_status === filterActivityStatus;
    }
    if (hideZeroActivity && v.is_zero_activity) return false;
    return true;
  });

  // Sort vehicles: total_maintenance DESC, hiring_revenue DESC, fuel_cost DESC, code ASC
  vehicles.sort((a, b) =>
    (b.total_maintenance_cost - a.total_maintenance_cost) ||
    (b.hiring_revenue - a.hiring_revenue) ||
    (b.fuel_cost - a.fuel_cost) ||
    String(a.code || '').localeCompare(String(b.code || ''))
  );

  const grandTotals = {
    ...finalizeBucket(filteredTotals),
    financial_split: finalizeSplit(fleetSplit),
  };

  const sections = [...sectionBuckets.values()]
    .map((s) => {
      const fin = finalizeBucket(s.bucket);
      const sp = finalizeSplit(s.split);
      const maintSharePct = grandTotals.cents.total_maintenance > 0
        ? Math.round((fin.cents.total_maintenance / grandTotals.cents.total_maintenance) * 1000) / 10
        : 0;
      const revSharePct = grandTotals.cents.hiring_revenue > 0
        ? Math.round((fin.cents.hiring_revenue / grandTotals.cents.hiring_revenue) * 1000) / 10
        : 0;
      const fuelSharePct = grandTotals.cents.fuel_cost > 0
        ? Math.round((fin.cents.fuel_cost / grandTotals.cents.fuel_cost) * 1000) / 10
        : 0;
      return {
        section_id: s.id,
        project_id: groupBy === 'project' ? s.id : undefined,
        code: s.code,
        name: s.name,
        sort_order: s.sort_order,
        is_unallocated: s.is_unallocated,
        vehicle_count: s.vehicle_count,
        active_vehicle_count: s.active_vehicle_count,
        current_vehicle_count: groupBy === 'project' ? (s.current_vehicle_count || 0) : undefined,
        transferred_out_vehicle_count: s.transferred_out_vehicle_count || 0,
        is_empty_site_currently: groupBy === 'project' && s.id != null ? ((s.current_vehicle_count || 0) === 0) : undefined,
        cost_share_pct: maintSharePct,
        maintenance_share_pct: maintSharePct,
        revenue_share_pct: revSharePct,
        fuel_share_pct: fuelSharePct,
        ...fin,
        financial_split: sp,
      };
    })
    .filter((s) => !hideZeroActivity || s.active_vehicle_count > 0 || s.cents.total_maintenance !== 0 || s.cents.hiring_revenue !== 0 || s.cents.fuel_cost !== 0)
    .sort((a, b) => {
      if (a.is_unallocated !== b.is_unallocated) return a.is_unallocated ? 1 : -1;
      if (groupBy === 'project') return (b.total_maintenance_cost - a.total_maintenance_cost) || (b.hiring_revenue - a.hiring_revenue);
      return (a.sort_order - b.sort_order) || (b.total_maintenance_cost - a.total_maintenance_cost);
    });

  // Build Monthly Series (always 12 months Jan-Dec in 'year' mode, or covered months in 'custom')
  let monthlySeries = [];
  if (period.mode === 'year') {
    for (let m = 1; m <= 12; m++) {
      const ym = `${period.year}-${pad2(m)}`;
      const b = filteredByMonth.get(ym) || emptyBucketCents();
      const sp = monthSplits.get(ym) || emptySplitCents();
      monthlySeries.push({
        month: m,
        ym,
        label: MONTH_SHORT[m],
        full_label: `${MONTH_NAMES[m]} ${period.year}`,
        ...finalizeBucket(b),
        financial_split: finalizeSplit(sp),
      });
    }
  } else if (period.mode === 'custom' || period.mode === 'lifetime') {
    const keys = [...filteredByMonth.keys()].sort();
    monthlySeries = keys.map((ym) => {
      const m = Number(ym.slice(5, 7));
      const y = Number(ym.slice(0, 4));
      return {
        month: m,
        year: y,
        ym,
        label: `${MONTH_SHORT[m]} ${y}`,
        full_label: `${MONTH_NAMES[m]} ${y}`,
        ...finalizeBucket(filteredByMonth.get(ym)),
        financial_split: finalizeSplit(monthSplits.get(ym) || emptySplitCents()),
      };
    });
  }

  // Build Yearly Series (YoY comparison with deltas — Excl. Fuel)
  let yearlySeries = [];
  if (period.mode === 'yoy') {
    let prev = null;
    for (const yr of period.years) {
      const yrKey = String(yr);
      const b = filteredByYear.get(yrKey) || emptyBucketCents();
      const sp = yearSplits.get(yrKey) || emptySplitCents();
      const fin = finalizeBucket(b);
      const yoy = prev ? {
        service_cost_delta: round2(fin.service_cost - prev.service_cost),
        service_cost_pct: prev.service_cost > 0 ? Math.round(((fin.service_cost - prev.service_cost) / prev.service_cost) * 1000) / 10 : null,
        total_maintenance_delta: round2(fin.total_maintenance_cost - prev.total_maintenance_cost),
        total_maintenance_pct: prev.total_maintenance_cost > 0 ? Math.round(((fin.total_maintenance_cost - prev.total_maintenance_cost) / prev.total_maintenance_cost) * 1000) / 10 : null,
        total_cost_delta: round2(fin.total_maintenance_cost - prev.total_maintenance_cost),
        total_cost_pct: prev.total_maintenance_cost > 0 ? Math.round(((fin.total_maintenance_cost - prev.total_maintenance_cost) / prev.total_maintenance_cost) * 1000) / 10 : null,
        fuel_cost_delta: round2(fin.fuel_cost - prev.fuel_cost),
        fuel_cost_pct: prev.fuel_cost > 0 ? Math.round(((fin.fuel_cost - prev.fuel_cost) / prev.fuel_cost) * 1000) / 10 : null,
        hiring_revenue_delta: round2(fin.hiring_revenue - prev.hiring_revenue),
        hiring_revenue_pct: prev.hiring_revenue > 0 ? Math.round(((fin.hiring_revenue - prev.hiring_revenue) / prev.hiring_revenue) * 1000) / 10 : null,
        net_profit_delta: round2(fin.net_profit_excl_fuel - prev.net_profit_excl_fuel),
      } : null;
      yearlySeries.push({
        year: yr,
        label: `FY ${yr}`,
        ...fin,
        financial_split: finalizeSplit(sp),
        yoy_vs_prior: yoy,
      });
      prev = fin;
    }
  }

  // Comparison benchmark (prior month for 'month', prior year for 'year') — works both
  // fleet-wide AND for strict single-site views (never leaks other sites into site deltas!).
  let comparison = null;
  if (!filterProjectInvalid && !hasVehicleLevelFilter && (period.mode === 'month' || period.mode === 'year')) {
    const prevOpts = period.mode === 'month'
      ? {
          mode: 'month',
          year: period.month === 1 ? period.year - 1 : period.year,
          month: period.month === 1 ? 12 : period.month - 1,
        }
      : { mode: 'year', year: period.year - 1 };
    const prevPeriod = resolvePeriodSpec(prevOpts);
    const prevScan = scanStreamsForPeriod({
      period: prevPeriod,
      projectId: filterProjectId,
      ws,
      includeDraftBills,
      revenueBasis,
      hoseBasis,
      pendingHoseBasis,
      includeServices,
      includeTyreBattery,
      includeDriverWages,
      collectDetails: false,
    });
    const prevTotals = finalizeBucket(prevScan.fleetTotals);
    const pctDelta = (cur, old) => (old > 0 ? Math.round(((cur - old) / old) * 1000) / 10 : null);
    comparison = {
      period: prevPeriod,
      totals: prevTotals,
      deltas: {
        general_repair_pct: pctDelta(grandTotals.general_repair_cost, prevTotals.general_repair_cost),
        hose_repair_pct: pctDelta(grandTotals.hose_repair_cost, prevTotals.hose_repair_cost),
        service_cost_pct: pctDelta(grandTotals.service_cost, prevTotals.service_cost),
        other_maintenance_pct: pctDelta(grandTotals.other_maintenance_cost, prevTotals.other_maintenance_cost),
        total_maintenance_pct: pctDelta(grandTotals.total_maintenance_cost, prevTotals.total_maintenance_cost),
        total_cost_pct: pctDelta(grandTotals.total_maintenance_cost, prevTotals.total_maintenance_cost),
        fuel_cost_pct: pctDelta(grandTotals.fuel_cost, prevTotals.fuel_cost),
        hiring_revenue_pct: pctDelta(grandTotals.hiring_revenue, prevTotals.hiring_revenue),
        net_profit_delta: round2(grandTotals.net_profit_excl_fuel - prevTotals.net_profit_excl_fuel),
      },
    };
  }

  const siteContext = filterProjectInvalid
    ? {
        invalid: true,
        raw_filter: projectFilter.raw,
        project_id: null,
        project_code: null,
        project_name: null,
        current_vehicle_count: 0,
        current_in_scope_count: 0,
        historical_vehicle_count: 0,
        active_in_period_count: 0,
        is_empty_site_currently: true,
        has_historical_costs: false,
      }
    : (filterProjectId != null
      ? (() => {
          const curTotalAtSite = currentCountByProject.get(filterProjectId) || 0;
          const curInScope = vehiclesAll.filter((v) => !v.is_transferred_out).length;
          const histInScope = vehiclesAll.filter((v) => v.is_transferred_out).length;
          const activeInPeriod = vehiclesAll.filter((v) => v.has_activity).length;
          return {
            invalid: false,
            project_id: filterProjectId,
            project_code: selectedProject ? selectedProject.code : null,
            project_name: selectedProject ? selectedProject.name : `Project #${filterProjectId}`,
            current_vehicle_count: curTotalAtSite,
            current_in_scope_count: curInScope,
            historical_vehicle_count: histInScope,
            active_in_period_count: activeInPeriod,
            is_empty_site_currently: curTotalAtSite === 0,
            has_historical_costs: histInScope > 0 || (unallocRaw ? bucketHasAnyActivity(unallocRaw) : false),
          };
        })()
      : null);

  const spFinal = grandTotals.financial_split;
  const result = {
    period,
    site_context: siteContext,
    options: {
      group_by: groupBy,
      section_id: filterSectionId,
      project_id: filterProjectInvalid ? null : filterProjectId,
      project_filter_invalid: filterProjectInvalid,
      asset_ids: filterAssetIds ? [...filterAssetIds] : null,
      fleet_role: filterFleetRole,
      activity_status: filterActivityStatus,
      hide_zero_activity: hideZeroActivity,
      active_only: hideZeroActivity,
      include_draft_bills: includeDraftBills,
      revenue_basis: revenueBasis,
      hose_basis: hoseBasis,
      pending_hose_basis: pendingHoseBasis,
      include_services: includeServices,
      include_tyre_battery: includeTyreBattery,
      include_driver_wages: includeDriverWages,
      working_fuel_litres: workingFuelLitres,
      working_fuel_slips: workingFuelSlips,
      workshop_id: ws,
    },
    totals: grandTotals,
    financial_split: spFinal,
    unallocated,
    comparison,
    monthly_series: monthlySeries,
    yearly_series: yearlySeries,
    sections,
    vehicles,
    counts: {
      total_sections: sections.length,
      total_vehicles: vehicles.length,
      total_vehicles_in_scope: vehiclesAll.length,
      current_vehicles: vehiclesAll.filter((v) => !v.is_transferred_out).length,
      transferred_out_vehicles: vehiclesAll.filter((v) => v.is_transferred_out).length,
      active_vehicles: vehiclesAll.filter((v) => v.has_activity).length,
      active_earning: spFinal.counts.active_earning,
      idle_cost_drain: spFinal.counts.idle_cost_drain,
      working_unbilled: spFinal.counts.working_unbilled,
      truly_idle_drain: spFinal.counts.truly_idle_drain,
      support_drain: spFinal.counts.support_drain,
      fuel_only: spFinal.counts.fuel_only,
      zero_activity: spFinal.counts.zero_activity,
    },
    diagnostics: scan.diagnostics,
  };
  if (wantDetails) result._details = scan.details;
  return result;
}

// ---------------------------------------------------------------------------
// Public API 2: Single-Vehicle Deep Teardown (Itemized across all streams)
// ---------------------------------------------------------------------------

function getVehicleTeardown(assetId, opts = {}) {
  const aid = Number(assetId);
  if (!Number.isInteger(aid) || aid <= 0) return null;

  const { byId } = loadAssetDirectory();
  const asset = byId.get(aid);
  if (!asset) return null;

  const projectMap = loadProjectMap();
  const projectFilter = siteAttribution.parseStrictProjectFilter({
    project_id: opts.project_id ?? opts.projectId ?? opts.site_id ?? opts.siteId,
  });
  const filterProjectInvalid = Boolean(projectFilter.invalid);
  const filterProjectId = filterProjectInvalid ? -1 : (projectFilter.specified ? projectFilter.projectId : null);

  const period = resolvePeriodSpec({ ...opts, mode: opts.mode || 'year' });
  const includeDraftBills = opts.include_draft_bills !== '0' && opts.include_draft_bills !== 'false' && opts.includeDraftBills !== false;
  const revenueBasis = ['net_ex_tax', 'subtotal_ex_tax', 'gross_incl_tax'].includes(opts.revenue_basis)
    ? opts.revenue_basis
    : 'net_ex_tax';
  const hoseBasis = ['effective', 'verified_only', 'billed', 'our_cost'].includes(opts.hose_basis)
    ? opts.hose_basis
    : 'effective';
  const pendingHoseBasis = opts.pending_hose_basis === 'our_cost' ? 'our_cost' : 'billed';
  const includeServices = opts.include_services !== '0' && opts.include_services !== 'false';
  const includeTyreBattery = opts.include_tyre_battery !== '0' && opts.include_tyre_battery !== 'false';
  const includeDriverWages = opts.include_driver_wages === '1' || opts.include_driver_wages === 'true';
  const workingFuelLitres = opts.working_fuel_litres != null && opts.working_fuel_litres !== '' && Number.isFinite(Number(opts.working_fuel_litres))
    ? Math.max(0, Number(opts.working_fuel_litres))
    : DEFAULT_WORKING_FUEL_LITRES;
  const workingFuelSlips = opts.working_fuel_slips != null && opts.working_fuel_slips !== '' && Number.isFinite(Number(opts.working_fuel_slips))
    ? Math.max(1, Number(opts.working_fuel_slips))
    : DEFAULT_WORKING_FUEL_SLIPS;
  const ws = opts.ws || null;

  const scan = scanStreamsForPeriod({
    period,
    assetId: aid,
    projectId: filterProjectId,
    ws,
    includeDraftBills,
    revenueBasis,
    hoseBasis,
    pendingHoseBasis,
    includeServices,
    includeTyreBattery,
    includeDriverWages,
    collectDetails: true,
    includeHoseItems: true,
  });

  const summary = finalizeBucket(scan.fleetTotals);
  const ops = scan.byAssetOps.get(aid) || null;
  const classification = classifyVehiclePeriod(asset, scan.fleetTotals, ops, { workingFuelLitres, workingFuelSlips });

  const wsSql = ws ? scope.wsSql('j.workshop_id', ws) : '';
  const jcProjSql = filterProjectInvalid
    ? ' AND 1 = 0'
    : (filterProjectId != null ? ` AND j.project_id = ${filterProjectId}` : '');
  const topParts = !filterProjectInvalid && hasTable('job_parts') && hasTable('job_cards')
    ? all(`
        SELECT jp.description, COUNT(*) AS lines,
               ROUND(COALESCE(SUM(jp.qty), 0), 2) AS total_qty,
               ROUND(COALESCE(SUM(jp.qty * jp.unit_price), 0), 2) AS value
          FROM job_parts jp
          JOIN job_cards j ON j.id = jp.job_id
         WHERE j.asset_id = ?
           AND COALESCE(j.status, '') <> 'REJECTED'
           AND jp.unit_price IS NOT NULL
           AND jp.description IS NOT NULL
           AND ${JOB_DATE_EXPR} >= ? AND ${JOB_DATE_EXPR} <= ?
           ${jcProjSql}
           ${wsSql}
         GROUP BY LOWER(TRIM(jp.description))
         ORDER BY value DESC
         LIMIT 25
      `, aid, period.fromDate, period.toDate)
    : [];

  const topMechanics = !filterProjectInvalid && hasTable('job_labour') && hasTable('job_cards')
    ? all(`
        SELECT jl.mechanic,
               ROUND(COALESCE(SUM(jl.hours), 0), 2) AS hours,
               ROUND(COALESCE(SUM(jl.amount), 0), 2) AS amount
          FROM job_labour jl
          JOIN job_cards j ON j.id = jl.job_id
         WHERE j.asset_id = ?
           AND COALESCE(j.status, '') <> 'REJECTED'
           AND jl.mechanic IS NOT NULL
           AND ${JOB_DATE_EXPR} >= ? AND ${JOB_DATE_EXPR} <= ?
           ${jcProjSql}
           ${wsSql}
         GROUP BY jl.mechanic
         ORDER BY amount DESC
         LIMIT 20
      `, aid, period.fromDate, period.toDate)
    : [];

  // Per-site breakdown of this vehicle's period activity
  const siteBreakdown = [...scan.byProject.entries()]
    .map(([projKey, bucket]) => {
      const pid = projKey === 'UNASSIGNED' ? null : Number(projKey);
      const pObj = pid != null ? projectMap.get(pid) : null;
      const isCur = pid != null && Number(asset.current_project_id || 0) === pid;
      return {
        project_id: pid,
        project_code: pObj ? pObj.code : null,
        project_name: pObj ? pObj.name : (pid != null ? `Project #${pid}` : 'Unassigned Site'),
        is_current_site: isCur,
        site_assignment_status: pid == null ? 'UNASSIGNED' : (isCur ? 'CURRENT' : 'TRANSFERRED_OUT'),
        ...finalizeBucket(bucket),
      };
    })
    .sort((a, b) => (b.total_maintenance_cost - a.total_maintenance_cost) || (b.hiring_revenue - a.hiring_revenue));

  const selectedProj = filterProjectId && !filterProjectInvalid ? (projectMap.get(filterProjectId) || null) : null;
  const curProj = asset.current_project_id ? (projectMap.get(Number(asset.current_project_id)) || null) : null;
  const isTransferredOut = filterProjectId != null && !filterProjectInvalid && Number(asset.current_project_id || 0) !== filterProjectId;
  const siteAssignmentStatus = filterProjectId != null && !filterProjectInvalid
    ? (isTransferredOut ? 'TRANSFERRED_OUT' : 'CURRENT')
    : 'ALL';

  let monthlySeries = [];
  if (period.mode === 'year') {
    for (let m = 1; m <= 12; m++) {
      const ym = `${period.year}-${pad2(m)}`;
      const b = scan.byMonth.get(ym) || emptyBucketCents();
      monthlySeries.push({
        month: m,
        ym,
        label: MONTH_SHORT[m],
        ...finalizeBucket(b),
      });
    }
  } else {
    monthlySeries = [...scan.byMonth.keys()].sort().map((ym) => {
      const m = Number(ym.slice(5, 7));
      const y = Number(ym.slice(0, 4));
      return { month: m, year: y, ym, label: `${MONTH_SHORT[m]} ${y}`, ...finalizeBucket(scan.byMonth.get(ym)) };
    });
  }

  return {
    asset: {
      id: asset.id,
      code: asset.code,
      registration: asset.registration,
      ec_code: asset.ec_code,
      brand: asset.brand,
      type: asset.type,
      asset_class: asset.asset_class,
      ownership: asset.ownership,
      fleet_role: asset.fleet_role || 'HIRING_FLEET',
      status: asset.status,
      section_id: asset.section_id || null,
      section_code: asset.section_code || 'GENERAL_OTHER',
      section_name: asset.section_name || 'Other / Unclassified',
      project_id: selectedProj ? selectedProj.id : (asset.default_project_id || null),
      project_name: selectedProj ? selectedProj.name : (asset.default_project_name || 'Unassigned Site'),
      current_project_id: asset.current_project_id || null,
      current_project_name: curProj ? curProj.name : (asset.default_project_name || 'Unassigned Site'),
      selected_project_id: filterProjectInvalid ? null : filterProjectId,
      selected_project_name: selectedProj ? selectedProj.name : null,
      site_assignment_status: siteAssignmentStatus,
      is_transferred_out: isTransferredOut,
    },
    options: {
      project_id: filterProjectInvalid ? null : filterProjectId,
      project_filter_invalid: filterProjectInvalid,
    },
    period,
    classification,
    summary,
    site_breakdown: siteBreakdown,
    monthly_series: monthlySeries,
    items: {
      general_repairs: {
        job_cards: scan.details.job_cards,
        direct_issues: scan.details.direct_issues,
        direct_oil: scan.details.direct_oil,
        top_parts: topParts,
        top_mechanics: topMechanics,
        // Keep backwards-compatible keys while also exposing dedicated `service_records` & `other_maintenance`
        direct_general: scan.details.direct_general,
        service_jobs: scan.details.service_jobs,
        tyre_battery: scan.details.tyre_battery,
        ccom_outsourcing: scan.details.ccom_outsourcing,
        driver_other_costs: scan.details.driver_other_costs,
      },
      service_records: scan.details.service_jobs,
      other_maintenance: {
        tyre_battery: scan.details.tyre_battery,
        direct_general: scan.details.direct_general,
        ccom_outsourcing: scan.details.ccom_outsourcing,
        driver_other_costs: scan.details.driver_other_costs,
        job_other_cards: scan.details.job_cards.filter((j) => j.other_pillar_cost > 0),
      },
      hose_repairs: scan.details.hose_repairs,
      hiring_revenue: scan.details.hiring_revenue,
      fuel_logs: scan.details.fuel_logs, // Separate informational log (not deducted)
    },
    diagnostics: scan.diagnostics,
  };
}

module.exports = {
  MIN_VALID_YEAR,
  MAX_VALID_YEAR,
  DEFAULT_WORKING_FUEL_LITRES,
  DEFAULT_WORKING_FUEL_SLIPS,
  MONTH_NAMES,
  MONTH_SHORT,
  VALID_ROLES,
  resolvePeriodSpec,
  discoverValidYears,
  collectDateAnomalies,
  getAvailablePeriods,
  listSections,
  createSection,
  updateSection,
  bulkAssignAssetsToSection,
  updateAssetFleetRole,
  scanStreamsForPeriod,
  getTeardownSummary,
  getVehicleTeardown,
};
