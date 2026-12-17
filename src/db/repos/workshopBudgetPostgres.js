'use strict';

/**
 * PostgreSQL Total Workshop Cost & Next-Year Budget / Cash-Flow Forecast Engine.
 *
 * Converts live PostgreSQL actuals (via buildYearEndCostDataPg) into a pure
 * CFO Cash-Outflow Budget View (9 non-overlapping cash buckets):
 *   1. Salaries & Wages (Staff + Mechanics, optional EPF 12% + ETF 3%)
 *   2. Spare Parts & Materials (Excl. Oils, Filters, General; Local vs Head Office)
 *   3. Lubricants & Oils (All-channel consolidated oil cash need)
 *   4. Filters (All-channel consolidated filter cash need)
 *   5. General Items & Consumables
 *   6. Tyres & Batteries (with auto-annualization option for partial-year ledgers)
 *   7. External Repairs / Subcontracting
 *   8. Transport & Workshop Vehicles
 *   9. Utilities & Site Overheads
 *
 * Also computes:
 *   - Fixed vs Variable Cost Split (Minimum Monthly Survival Cash vs Fleet-Driven Cash)
 *   - 3 Next-Year Scenarios (Lean / Base Recommended / High-Risk Peak)
 *   - 12-Month Seasonal Cash-Flow Calendar (Jan-Dec) with Peak-Month Reserve
 *   - Saved Target Budget Persistence (cw.workshop_annual_budgets) + Live Budget-vs-Actuals
 */

const { workshopDb } = require('../runtime');
const scope = require('../../lib/scope');
const workshops = require('../../lib/workshops');
const { buildYearEndCostDataPg, MONTHS_SHORT, MONTHS_FULL } = require('./yearEndReportPostgres');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');

const num = (v) => (v == null ? 0 : Number(v) || 0);
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

async function ensureBudgetTable(ws, s) {
  await ws.run(`
    CREATE TABLE IF NOT EXISTS ${s}.workshop_annual_budgets (
      id SERIAL PRIMARY KEY,
      budget_year INTEGER NOT NULL,
      workshop_id INTEGER NOT NULL DEFAULT 0,
      base_year INTEGER NOT NULL,
      assumptions_json TEXT NOT NULL DEFAULT '{}',
      categories_json TEXT NOT NULL DEFAULT '[]',
      monthly_json TEXT NOT NULL DEFAULT '[]',
      total_workshop_budget DOUBLE PRECISION NOT NULL DEFAULT 0,
      total_fuel_budget DOUBLE PRECISION NOT NULL DEFAULT 0,
      notes TEXT,
      updated_by INTEGER,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (budget_year, workshop_id)
    )
  `);
}

function parseAssumptions(q = {}) {
  const toPct = (v, def) => {
    if (v === undefined || v === null || v === '') return def;
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(-50, Math.min(200, n)) : def;
  };
  const toBool = (v, def) => {
    if (v === undefined || v === null || v === '') return def;
    return v === true || v === '1' || v === 'true' || v === 'yes';
  };
  return {
    parts_inflation_pct: toPct(q.parts_inflation_pct, 8),
    oil_inflation_pct: toPct(q.oil_inflation_pct, 8),
    salary_increment_pct: toPct(q.salary_increment_pct, 5),
    overhead_inflation_pct: toPct(q.overhead_inflation_pct, 6),
    tyre_battery_inflation_pct: toPct(q.tyre_battery_inflation_pct, 8),
    contingency_pct: toPct(q.contingency_pct, 5),
    fuel_inflation_pct: toPct(q.fuel_inflation_pct, 6),
    planned_new_hires_monthly: Math.max(0, num(q.planned_new_hires_monthly)),
    include_epf_etf: toBool(q.include_epf_etf, false),
    annualize_partial: toBool(q.annualize_partial, true),
    include_fuel_in_headline: toBool(q.include_fuel_in_headline, false),
  };
}

/**
 * Build the Total Workshop Cost & Next-Year Budget Plan from live PostgreSQL actuals.
 */
async function buildWorkshopBudgetPlanPg(req, baseYear, targetYear, { computeOverheadVehiclesSummaryPg }) {
  const bYr = Number(baseYear) || new Date().getFullYear();
  const tYr = Number(targetYear) || (bYr + 1);
  const assumptions = parseAssumptions(req.query || req.body || {});

  const ye = await buildYearEndCostDataPg(req, bYr, { computeOverheadVehiclesSummaryPg });
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  const wsId = await scope.reportWsAsync(req.user, (req.query && req.query.workshop_id) || (req.body && req.body.workshop_id));
  const effWsKey = wsId ? Number(wsId) : 0;

  // Check if a saved budget exists for targetYear
  let savedBudget = null;
  try {
    await ensureBudgetTable(ws, s);
    savedBudget = await ws.get(
      `SELECT id, budget_year, workshop_id, base_year, assumptions_json, categories_json,
              monthly_json, total_workshop_budget, total_fuel_budget, notes, updated_by,
              CAST(updated_at AS TEXT) AS updated_at
         FROM ${s}.workshop_annual_budgets
        WHERE budget_year = ? AND workshop_id = ?`,
      [tYr, effWsKey]
    );
  } catch (err) {
    rethrowIfPgSqlError(err);
  }

  // Also check if actuals exist for targetYear (for Budget vs Actuals tracker when in targetYear)
  let targetYearActuals = null;
  if (tYr <= new Date().getFullYear()) {
    try {
      const yeTarget = await buildYearEndCostDataPg(req, tYr, { computeOverheadVehiclesSummaryPg });
      targetYearActuals = {
        year: tYr,
        grand_total: yeTarget.totals.grand_total,
        monthly: yeTarget.monthly_matrix.map((m) => ({
          month: m.month, month_short: m.month_short, actual: m.grand_total,
        })),
      };
    } catch (_e) { /* ignore */ }
  }

  const T = ye.totals;
  const M = ye.monthly_matrix;

  // Detect partial-year coverage for fair annualization
  const activeFullMonths = M.filter((m) => m.grand_total > 0).length || 1;
  // If current calendar year is baseYear and we're mid-December (e.g. Dec 17), count elapsed months precisely
  const now = new Date();
  let elapsedMonths = activeFullMonths;
  if (bYr === now.getFullYear()) {
    const dayFrac = Math.min(1, now.getDate() / 31);
    elapsedMonths = Math.max(1, (now.getMonth()) + dayFrac); // e.g., Dec 17 -> 11 + 17/31 = 11.55
  }
  const annualizeFactor = assumptions.annualize_partial ? (12 / Math.min(12, elapsedMonths)) : 1;

  // Detect partial-year Tyre & Battery coverage (e.g., stopped in July = 7 months!)
  const tbActiveMonths = M.filter((m) => (m.battery_total + m.tyre_total) > 0).length;
  const tbAnnualizeFactor = (assumptions.annualize_partial && tbActiveMonths > 0 && tbActiveMonths < 11)
    ? (12 / tbActiveMonths)
    : annualizeFactor;

  // Compute Pure 9-Bucket Cash Outflow Actuals (Zero Double-Counting!)
  // NOTE: Mechanic wages (salaries_mechanics) + Staff salaries (salaries_staff) = Total Cash Payroll.
  //       We strip booked mechanic labour out of Repairs/Services so payroll is NEVER double-counted!
  const epfEtfRate = assumptions.include_epf_etf ? 0.15 : 0;
  const rawPayroll = r2(T.salaries_staff + T.salaries_mechanics);
  const actualPayrollWithStat = r2(rawPayroll * (1 + epfEtfRate));

  // Repair Materials net of repair-channel filters (so Filters gets its own clean cash bucket!)
  const repairFilters = num(ye.filters.repair_cost);
  const directFilters = num(ye.filters.direct_cost);
  const serviceFilters = num(ye.filters.service_filter);
  const totalFiltersCash = r2(ye.filters.total_cost);

  const repairMaterialsNet = r2(Math.max(0, T.repair_material - repairFilters) + T.service_parts);
  const totalLubricantsCash = r2(ye.lubricants.total_reconciled_oil_spend);
  const totalGeneralCash = r2(Math.max(0, T.general_direct_total - directFilters) + T.repair_general);
  const totalTyreBatCash = r2(T.battery_total + T.tyre_total);
  const totalExternalCash = r2(T.repair_external + T.service_external);
  const totalTransportCash = r2(T.ws_vehicles_cost);
  const totalOverheadsCash = r2(T.other_overheads);

  const rawCashBuckets = [
    {
      key: 'salaries',
      label: 'Salaries & Wages (Staff + Mechanics)',
      cost_type: 'Fixed',
      actual_base: actualPayrollWithStat,
      ann_factor: annualizeFactor,
      growth_pct: assumptions.salary_increment_pct,
      extra_annual: r2(assumptions.planned_new_hires_monthly * 12 * (1 + epfEtfRate)),
      note: `Staff Rs. ${T.salaries_staff.toLocaleString()} + Mechanics Rs. ${T.salaries_mechanics.toLocaleString()}${assumptions.include_epf_etf ? ' + 15% EPF/ETF' : ''}`,
    },
    {
      key: 'materials',
      label: 'Spare Parts & Materials (Excl. Oil & Filters)',
      cost_type: 'Variable',
      actual_base: repairMaterialsNet,
      ann_factor: annualizeFactor,
      growth_pct: assumptions.parts_inflation_pct,
      extra_annual: 0,
      note: 'Repair spare parts & service misc parts (filters isolated below)',
    },
    {
      key: 'lubricants',
      label: 'Lubricants & Oils (All Channels)',
      cost_type: 'Variable',
      actual_base: totalLubricantsCash,
      ann_factor: annualizeFactor,
      growth_pct: assumptions.oil_inflation_pct,
      extra_annual: 0,
      note: `Direct ${T.oil_direct_total.toLocaleString()} + Repair ${T.repair_oil.toLocaleString()} + Service ${T.service_oil.toLocaleString()}`,
    },
    {
      key: 'filters',
      label: 'Filters (Service + Repair + Direct)',
      cost_type: 'Variable',
      actual_base: totalFiltersCash,
      ann_factor: annualizeFactor,
      growth_pct: assumptions.parts_inflation_pct,
      extra_annual: 0,
      note: `${ye.filters.total_qty} units across ${ye.filters.by_category.length} filter categories`,
    },
    {
      key: 'general',
      label: 'General Items & Consumables',
      cost_type: 'Variable',
      actual_base: totalGeneralCash,
      ann_factor: annualizeFactor,
      growth_pct: assumptions.parts_inflation_pct,
      extra_annual: 0,
      note: 'Workshop consumables, hardware, welding & general store items',
    },
    {
      key: 'tyres_batteries',
      label: 'Tyres & Batteries',
      cost_type: 'Semi-Variable',
      actual_base: totalTyreBatCash,
      ann_factor: tbAnnualizeFactor,
      growth_pct: assumptions.tyre_battery_inflation_pct,
      extra_annual: 0,
      note: tbActiveMonths < 11
        ? `Ledger active ${tbActiveMonths} mos in ${bYr} — ${assumptions.annualize_partial ? 'annualized to 12 mos' : 'unadjusted'}`
        : 'Full 12-month Tyre & Battery spend',
    },
    {
      key: 'external',
      label: 'External Repairs & Subcontracting',
      cost_type: 'Variable',
      actual_base: totalExternalCash,
      ann_factor: annualizeFactor,
      growth_pct: assumptions.parts_inflation_pct,
      extra_annual: 0,
      note: 'Specialist outside machine-shop & external repair charges',
    },
    {
      key: 'transport',
      label: 'Transport & Workshop Support Vehicles',
      cost_type: 'Fixed',
      actual_base: totalTransportCash,
      ann_factor: annualizeFactor,
      growth_pct: assumptions.overhead_inflation_pct,
      extra_annual: 0,
      note: 'Double Cab, Forklift & rotating workshop vehicle fuel/rental',
    },
    {
      key: 'overheads',
      label: 'Utilities & Site Overheads',
      cost_type: 'Fixed',
      actual_base: totalOverheadsCash,
      ann_factor: annualizeFactor,
      growth_pct: assumptions.overhead_inflation_pct,
      extra_annual: 0,
      note: 'Electricity, internet, telephone, travelling & site expenses',
    },
  ];

  const categories = rawCashBuckets.map((b) => {
    const annualized = r2(b.actual_base * b.ann_factor);
    const projected = r2(annualized * (1 + b.growth_pct / 100) + b.extra_annual);
    return {
      key: b.key,
      label: b.label,
      cost_type: b.cost_type,
      actual_base: b.actual_base,
      annualized_base: annualized,
      growth_pct: b.growth_pct,
      projected_annual: projected,
      projected_monthly: r2(projected / 12),
      note: b.note,
    };
  });

  const subtotalActualCash = r2(categories.reduce((a, x) => a + x.actual_base, 0));
  const subtotalAnnualized = r2(categories.reduce((a, x) => a + x.annualized_base, 0));
  const subtotalProjected = r2(categories.reduce((a, x) => a + x.projected_annual, 0));
  const contingencyAmount = r2(subtotalProjected * (assumptions.contingency_pct / 100));
  const totalWorkshopBudget = r2(subtotalProjected + contingencyAmount);

  for (const c of categories) {
    c.share_pct = subtotalProjected > 0 ? r2((c.projected_annual / subtotalProjected) * 100) : 0;
  }

  // Fixed vs Variable Cost Split
  const fixedAnnual = r2(categories.filter((x) => x.cost_type === 'Fixed').reduce((a, x) => a + x.projected_annual, 0));
  const semiVarAnnual = r2(categories.filter((x) => x.cost_type === 'Semi-Variable').reduce((a, x) => a + x.projected_annual, 0));
  const variableAnnual = r2(categories.filter((x) => x.cost_type === 'Variable').reduce((a, x) => a + x.projected_annual, 0));

  // Separate Fleet Fuel Budget
  const fuelActual = r2(ye.fuel_annex.total_cost);
  const fuelAnnualized = r2(fuelActual * annualizeFactor);
  const fuelProjected = r2(fuelAnnualized * (1 + assumptions.fuel_inflation_pct / 100));

  // 3 Management Scenarios (Lean / Base Recommended / High-Risk Peak)
  const scenarios = [
    {
      name: 'Lean / Efficiency Case',
      tag: 'LEAN',
      annual_workshop: r2(subtotalAnnualized * 1.02),
      monthly_workshop: r2((subtotalAnnualized * 1.02) / 12),
      annual_with_fuel: r2(subtotalAnnualized * 1.02 + fuelAnnualized * 1.02),
      assumptions_summary: 'Tight preventive servicing, flat headcount, 2% net inflation, minimal contingency',
    },
    {
      name: 'Recommended Base Budget',
      tag: 'BASE',
      annual_workshop: totalWorkshopBudget,
      monthly_workshop: r2(totalWorkshopBudget / 12),
      annual_with_fuel: r2(totalWorkshopBudget + fuelProjected),
      assumptions_summary: `Parts/Oil +${assumptions.parts_inflation_pct}%, Salaries +${assumptions.salary_increment_pct}%, OH +${assumptions.overhead_inflation_pct}%, Contingency +${assumptions.contingency_pct}%`,
    },
    {
      name: 'High-Risk / Peak Breakdown Case',
      tag: 'PEAK',
      annual_workshop: r2(subtotalProjected * 1.15),
      monthly_workshop: r2((subtotalProjected * 1.15) / 12),
      annual_with_fuel: r2(subtotalProjected * 1.15 + fuelProjected * 1.10),
      assumptions_summary: 'Major overhaul spikes + 15% inflation/emergency breakdown reserve',
    },
  ];

  // 12-Month Seasonal Cash-Flow Calendar (Jan-Dec of targetYear)
  // Compute historical seasonal weights from Jan-Nov (or all active months), smoothing outliers slightly
  const fullMonthTotals = M.slice(0, Math.min(11, activeFullMonths)).map((m) => num(m.grand_total));
  const avgFullMonth = fullMonthTotals.length
    ? fullMonthTotals.reduce((a, x) => a + x, 0) / fullMonthTotals.length
    : 1;

  const rawWeights = M.map((m, idx) => {
    // For partial Dec of current year, use average weight 1.0 so Dec budget isn't artificially depressed
    if (bYr === now.getFullYear() && idx === 11 && now.getDate() < 28) return 1.0;
    const w = avgFullMonth > 0 ? (num(m.grand_total) / avgFullMonth) : 1.0;
    // Dampen extreme spikes (blend 60% historical seasonality + 40% smooth baseline)
    return Math.max(0.65, Math.min(1.45, 0.6 * w + 0.4 * 1.0));
  });
  const weightSum = rawWeights.reduce((a, x) => a + x, 0) || 12;
  const normWeights = rawWeights.map((w) => w / weightSum);

  const byKey = Object.fromEntries(categories.map((c) => [c.key, c]));
  let cumBudget = 0;
  const monthlyCashPlan = Array.from({ length: 12 }, (_, idx) => {
    const w = normWeights[idx];
    const sal = r2(byKey.salaries.projected_annual / 12); // Fixed monthly payroll
    const trn = r2(byKey.transport.projected_annual / 12);
    const ovh = r2(byKey.overheads.projected_annual / 12);
    const mat = r2(byKey.materials.projected_annual * w);
    const oil = r2(byKey.lubricants.projected_annual * w);
    const flt = r2(byKey.filters.projected_annual * w);
    const gen = r2(byKey.general.projected_annual * w);
    const tb = r2(byKey.tyres_batteries.projected_annual * w);
    const ext = r2(byKey.external.projected_annual * w);
    const cont = r2(contingencyAmount / 12);
    const wsTotal = r2(sal + trn + ovh + mat + oil + flt + gen + tb + ext + cont);
    const fuelMo = r2(fuelProjected * w);
    cumBudget = r2(cumBudget + wsTotal);
    return {
      month: idx + 1,
      month_short: MONTHS_SHORT[idx + 1],
      month_name: MONTHS_FULL[idx + 1],
      seasonal_index: r2(w * 12),
      salaries: sal,
      materials: mat,
      lubricants: oil,
      filters: flt,
      general: gen,
      tyres_batteries: tb,
      external: ext,
      transport: trn,
      overheads: ovh,
      contingency: cont,
      workshop_total: wsTotal,
      cumulative_workshop: cumBudget,
      fuel_budget: fuelMo,
      combined_total: r2(wsTotal + fuelMo),
    };
  });

  const peakMonth = monthlyCashPlan.reduce((best, cur) => (cur.workshop_total > best.workshop_total ? cur : best), monthlyCashPlan[0]);

  return {
    meta: {
      base_year: bYr,
      target_year: tYr,
      company_title: ye.meta.company_title,
      workshop_id: ye.meta.workshop_id,
      workshop_code: ye.meta.workshop_code,
      workshop_name: ye.meta.workshop_name,
      generated_at: new Date().toISOString(),
    },
    assumptions,
    summary: {
      base_accounting_total: T.grand_total,
      base_cash_actual: subtotalActualCash,
      base_annualized: subtotalAnnualized,
      elapsed_months_detected: r2(elapsedMonths),
      tb_active_months_detected: tbActiveMonths,
      projected_subtotal: subtotalProjected,
      contingency_amount: contingencyAmount,
      total_workshop_budget: totalWorkshopBudget,
      monthly_avg_workshop_budget: r2(totalWorkshopBudget / 12),
      fixed_annual: fixedAnnual,
      fixed_monthly_survival: r2(fixedAnnual / 12),
      semi_variable_annual: semiVarAnnual,
      variable_annual: variableAnnual,
      peak_month_name: peakMonth.month_name,
      peak_month_cash: peakMonth.workshop_total,
      recommended_cash_buffer: r2(peakMonth.workshop_total - (totalWorkshopBudget / 12)),
      fuel_actual: fuelActual,
      fuel_annualized: fuelAnnualized,
      fuel_budget: fuelProjected,
      fuel_monthly_avg: r2(fuelProjected / 12),
      combined_workshop_and_fuel: r2(totalWorkshopBudget + fuelProjected),
      combined_monthly_avg: r2((totalWorkshopBudget + fuelProjected) / 12),
      open_wip_carryover: ye.repairs.open_wip_accrued_total,
      unpriced_lines_watch: ye.audit.total_unpriced_lines,
    },
    categories,
    scenarios,
    monthly_cash_plan: monthlyCashPlan,
    purchasing_split: ye.purchasing.by_source,
    saved_budget: savedBudget ? {
      ...savedBudget,
      assumptions: JSON.parse(savedBudget.assumptions_json || '{}'),
    } : null,
    target_year_actuals: targetYearActuals,
  };
}

/**
 * Save/Approve an Annual Workshop Budget in PostgreSQL for Budget-vs-Actual tracking.
 */
async function saveWorkshopBudgetPlanPg(req, body, deps) {
  const bYr = Number(body.base_year) || new Date().getFullYear();
  const tYr = Number(body.target_year) || (bYr + 1);
  const plan = await buildWorkshopBudgetPlanPg({ ...req, query: body }, bYr, tYr, deps);
  const ws = await workshopDb(req.user);
  const s = ws.schema;
  await ensureBudgetTable(ws, s);
  const wsKey = plan.meta.workshop_id ? Number(plan.meta.workshop_id) : 0;

  await ws.run(
    `INSERT INTO ${s}.workshop_annual_budgets
       (budget_year, workshop_id, base_year, assumptions_json, categories_json, monthly_json,
        total_workshop_budget, total_fuel_budget, notes, updated_by, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())
     ON CONFLICT (budget_year, workshop_id) DO UPDATE SET
       base_year = EXCLUDED.base_year,
       assumptions_json = EXCLUDED.assumptions_json,
       categories_json = EXCLUDED.categories_json,
       monthly_json = EXCLUDED.monthly_json,
       total_workshop_budget = EXCLUDED.total_workshop_budget,
       total_fuel_budget = EXCLUDED.total_fuel_budget,
       notes = EXCLUDED.notes,
       updated_by = EXCLUDED.updated_by,
       updated_at = NOW()`,
    [
      tYr, wsKey, bYr,
      JSON.stringify(plan.assumptions),
      JSON.stringify(plan.categories),
      JSON.stringify(plan.monthly_cash_plan),
      plan.summary.total_workshop_budget,
      plan.summary.fuel_budget,
      String(body.notes || '').slice(0, 500),
      req.user ? req.user.id : null,
    ]
  );

  return { ok: true, budget_year: tYr, workshop_id: wsKey, total_workshop_budget: plan.summary.total_workshop_budget, total_fuel_budget: plan.summary.fuel_budget };
}

module.exports = {
  buildWorkshopBudgetPlanPg,
  saveWorkshopBudgetPlanPg,
};
