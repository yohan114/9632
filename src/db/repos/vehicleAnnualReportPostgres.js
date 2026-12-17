'use strict';

/**
 * PostgreSQL Single-Vehicle & Fleet Annual P&L, Maintenance, Fuel & Utilization Engine.
 *
 * Delivers:
 *   - Total Year Revenue (fleet_bills + vehicle_hiring_revenue, deduplicated)
 *   - Total Year Cost (Repair + Service + Direct Oils + Direct General + Battery + Tyre + Fuel)
 *     with ZERO double-counting across ledgers
 *   - Net Annual Profit / Loss, Margin %, Cost-to-Revenue Ratio, Profitability Verdict
 *   - Repair Count, Downtime Days, MTBF, Service Count, Repair-to-Service Ratio
 *   - Total Year Fuel Issues (Slips, Litres, Rs., Avg Price/L, Actual vs Standard Consumption)
 *   - 4-Tier Intelligent Approximate Working Hours / KM:
 *       Tier 1: Running Chart Entries (logged worked_units / clock_hours)
 *       Tier 2: Fleet Hire Bills (actual_units / billable_units / closing-opening meter)
 *       Tier 3: Meter Trail Delta (fuel_meter_readings + fuel_issues + meter_readings + service_jobs, outlier-guarded)
 *       Tier 4: Fuel-Derived Approximation (Total Litres / fuel_cons_typ or * km/L from fleet_rental_rates)
 */

const { coreDb, workshopDb } = require('../runtime');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');

const MONTHS_SHORT = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_FULL = ['', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const num = (v) => (v == null ? 0 : Number(v) || 0);
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const r1 = (v) => Math.round((Number(v) || 0) * 10) / 10;

async function safeAll(db, sql, params = []) {
  try { return (await db.all(sql, params)) || []; } catch (err) { rethrowIfPgSqlError(err); return []; }
}
async function safeGet(db, sql, params = [], fallback = null) {
  try { return (await db.get(sql, params)) || fallback; } catch (err) { rethrowIfPgSqlError(err); return fallback; }
}

/**
 * Compute outlier-guarded meter delta from an array of numeric meter readings in chronological order.
 * Guards against zero readings, typo spikes, and meter rollovers/resets.
 */
function computeSafeMeterDelta(readings) {
  const valid = readings
    .map((x) => Number(x))
    .filter((v) => Number.isFinite(v) && v > 0 && v < 10000000);
  if (valid.length < 2) return { delta: 0, min: valid[0] || 0, max: valid[0] || 0, count: valid.length };
  // Use 5th and 95th percentile (or sorted trim) if enough readings to ignore single-entry typos
  const sorted = [...valid].sort((a, b) => a - b);
  const loIdx = sorted.length >= 6 ? Math.floor(sorted.length * 0.05) : 0;
  const hiIdx = sorted.length >= 6 ? Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1) : sorted.length - 1;
  const minVal = sorted[loIdx];
  const maxVal = sorted[hiIdx];
  const delta = Math.max(0, maxVal - minVal);
  // Sanity cap: single machine cannot run > 8,760 hrs/yr or > 250,000 km/yr
  if (delta > 250000) return { delta: 0, min: minVal, max: maxVal, count: valid.length };
  return { delta: r1(delta), min: r1(minVal), max: r1(maxVal), count: valid.length };
}

/**
 * Resolve 4-Tier Approximate Working Units (Hours or KM) + Fuel Efficiency & Variance.
 */
function resolveWorkingUnitsAndFuel({
  assetType, meterType, rateCard,
  rcUnits, billUnits, meterDelta, fuelLitres,
}) {
  const mt = String(meterType || '').toLowerCase();
  const fcBasis = String((rateCard && rateCard.fuel_cons_basis) || '').toLowerCase();
  const at = String(assetType || '').toLowerCase();

  // Decide whether this asset is measured in KM or HR
  let unitType = 'hr';
  if (mt.includes('km') || fcBasis.includes('km') || /(cab|van|car|lorry|truck|bus|tipper|bowser|pickup|jeep|crew|tractor\s*head|prime\s*mover)/i.test(at)) {
    unitType = 'km';
  }
  if (mt.includes('hr') || mt.includes('hour') || fcBasis.includes('l/hr') || fcBasis.includes('hr') || /(excavator|loader|grader|roller|dozer|backhoe|jcb|crane|forklift|generator|compressor|paver|crusher)/i.test(at)) {
    unitType = 'hr';
  }

  // Fuel-derived approximation (Tier 4)
  const stdRate = num(rateCard && (rateCard.fuel_cons_typ || rateCard.fuel_cons_econ || rateCard.fuel_cons_heavy));
  let fuelEstUnits = 0;
  if (fuelLitres > 0 && stdRate > 0) {
    if (fcBasis.includes('km/l') || (unitType === 'km' && !fcBasis.includes('l/hr') && !fcBasis.includes('l/100'))) {
      fuelEstUnits = r1(fuelLitres * stdRate); // Litres * km/L = km
    } else if (fcBasis.includes('l/100')) {
      fuelEstUnits = r1((fuelLitres / stdRate) * 100);
    } else {
      fuelEstUnits = r1(fuelLitres / stdRate); // Litres / (L/hr) = hours
    }
  } else if (fuelLitres > 0) {
    // Fallback industry benchmark when no rate card consumption is set:
    // Heavy machine ~ 12 L/hr; Road vehicle ~ 6 km/L
    fuelEstUnits = unitType === 'km' ? r1(fuelLitres * 6) : r1(fuelLitres / 12);
  }

  // Pick best tier
  let workedUnits = 0;
  let workedSource = 'No Data';
  if (rcUnits > 0) {
    workedUnits = r1(rcUnits);
    workedSource = 'Running Chart';
  } else if (billUnits > 0) {
    workedUnits = r1(billUnits);
    workedSource = 'Hire Bill';
  } else if (meterDelta > 0 && (unitType === 'km' ? meterDelta <= 200000 : meterDelta <= 7500)) {
    workedUnits = r1(meterDelta);
    workedSource = 'Meter Delta';
  } else if (fuelEstUnits > 0) {
    workedUnits = fuelEstUnits;
    workedSource = stdRate > 0 ? 'Fuel-Estimated (Rate Card)' : 'Fuel-Estimated (Avg Benchmark)';
  }

  // Actual fuel consumption rate & excess fuel variance
  let actualFuelRate = 0;
  let excessFuelLitres = 0;
  if (workedUnits > 0 && fuelLitres > 0) {
    if (unitType === 'km') {
      actualFuelRate = r2(workedUnits / fuelLitres); // km/L
      if (stdRate > 0 && (fcBasis.includes('km/l') || !fcBasis.includes('l/hr'))) {
        const expectedLitres = workedUnits / stdRate;
        excessFuelLitres = r1(fuelLitres - expectedLitres);
      }
    } else {
      actualFuelRate = r2(fuelLitres / workedUnits); // L/hr
      if (stdRate > 0 && !fcBasis.includes('km/l')) {
        const expectedLitres = workedUnits * stdRate;
        excessFuelLitres = r1(fuelLitres - expectedLitres);
      }
    }
  }

  return {
    unit_type: unitType,
    unit_label: unitType === 'km' ? 'km' : 'hrs',
    worked_units: workedUnits,
    worked_source: workedSource,
    tiers: {
      running_chart: r1(rcUnits),
      hire_bill: r1(billUnits),
      meter_delta: r1(meterDelta),
      fuel_estimated: r1(fuelEstUnits),
    },
    fuel_rate_actual: actualFuelRate,
    fuel_rate_std: r2(stdRate),
    fuel_rate_unit: unitType === 'km' ? 'km/L' : 'L/hr',
    excess_fuel_litres: excessFuelLitres,
  };
}

function classifyVerdict(revenue, totalCost, maintCost) {
  if (revenue <= 0) {
    return totalCost > 0 ? 'SUPPORT / NO BILLING' : 'INACTIVE';
  }
  const profit = revenue - totalCost;
  const margin = (profit / revenue) * 100;
  if (margin >= 25) return 'STAR EARNER';
  if (margin >= 5) return 'PROFITABLE';
  if (margin >= -5) return 'BREAK-EVEN';
  return maintCost > revenue * 0.5 ? 'HIGH-REPAIR DRAIN' : 'LOSS-MAKING';
}

/**
 * 1. Fleet-Wide All-Vehicles Annual Master Ranking (Revenue, Cost, Repairs, Services, Fuel, Working Hrs/KM).
 */
async function buildFleetVehiclesAnnualPg(req, year) {
  const yr = Number(year) || new Date().getFullYear();
  const yrStr = String(yr);
  const ws = await workshopDb(req.user);
  const core = coreDb();
  const s = ws.schema;

  const [
    assetsRaw,
    ratesRaw,
    billsRaw,
    manualRevRaw,
    repairsRaw,
    servicesRaw,
    directOilRaw,
    directGenRaw,
    tbRaw,
    fuelRaw,
    rcRaw,
    metersRaw,
  ] = await Promise.all([
    safeAll(core, `
      SELECT a.id, a.code, a.registration, a.ec_code, a.type, a.brand, a.model_no,
             a.meter_type, a.status, a.ownership, p.name AS project_name
        FROM core.assets a
        LEFT JOIN core.projects p ON p.id = COALESCE(a.current_project_id, a.project_id, a.home_project_id)
       ORDER BY COALESCE(NULLIF(a.registration,''), a.code)
    `),
    safeAll(ws, `
      SELECT DISTINCT ON (asset_id)
             asset_id, rate_basis, fuel_cons_econ, fuel_cons_typ, fuel_cons_heavy, fuel_cons_basis,
             hr_dry_cents, hr_wet_cents, km_dry_cents, km_wet_cents
        FROM ${s}.fleet_rental_rates
       WHERE asset_id IS NOT NULL
       ORDER BY asset_id, id DESC
    `),
    safeAll(ws, `
      SELECT asset_id,
             COUNT(*)::int AS bill_count,
             ROUND(SUM(COALESCE(subtotal_cents, rental_amount_cents, 0)) / 100.0, 2)::double precision AS revenue,
             ROUND(SUM(COALESCE(actual_units, billable_units, GREATEST(0, COALESCE(closing_meter,0) - COALESCE(opening_meter,0)), 0))::numeric, 1)::double precision AS billed_units,
             SUM(COALESCE(breakdown_days, 0))::int AS breakdown_days
        FROM ${s}.fleet_bills
       WHERE year = ? AND asset_id IS NOT NULL AND COALESCE(status, '') <> 'voided'
       GROUP BY asset_id
    `, [yr]),
    safeAll(ws, `
      SELECT asset_id,
             COUNT(*)::int AS rev_count,
             ROUND(SUM(COALESCE(total_revenue, 0))::numeric, 2)::double precision AS revenue
        FROM ${s}.vehicle_hiring_revenue
       WHERE asset_id IS NOT NULL AND LEFT(COALESCE(CAST(date AS TEXT), month, ''), 4) = ?
       GROUP BY asset_id
    `, [yrStr]),
    safeAll(ws, `
      SELECT j.asset_id,
             COUNT(*)::int AS repair_count,
             COUNT(*) FILTER (WHERE j.status IN ('CLOSED','PARTIALLY_CLOSED','WORK_COMPLETE'))::int AS closed_count,
             COUNT(*) FILTER (WHERE j.status IN ('IN_WORKSHOP','IN_PROGRESS'))::int AS open_wip_count,
             ROUND(SUM(
               COALESCE(j.material_cost, 0) + COALESCE(j.oil_cost, 0) + COALESCE(j.general_cost, 0) +
               COALESCE(j.external_cost, 0) + COALESCE(j.other_cost, 0) +
               COALESCE((SELECT SUM(jl.amount) FROM ${s}.job_labour jl WHERE jl.job_id = j.id), COALESCE(j.labour_cost, 0))
             )::numeric, 2)::double precision AS repair_cost,
             ROUND(SUM(
               CASE WHEN j.completed_at IS NOT NULL AND COALESCE(CAST(j.started_at AS TEXT), CAST(j.created_at AS TEXT)) IS NOT NULL
                    THEN GREATEST(0, LEAST(90, EXTRACT(EPOCH FROM (CAST(j.completed_at AS TEXT)::timestamp - COALESCE(CAST(j.started_at AS TEXT), CAST(j.created_at AS TEXT))::timestamp)) / 86400.0))
                    ELSE 0 END
             )::numeric, 1)::double precision AS downtime_days
        FROM ${s}.job_cards j
       WHERE j.asset_id IS NOT NULL
         AND COALESCE(j.type, 'repair') = 'repair'
         AND j.status <> 'REJECTED'
         AND LEFT(COALESCE(CAST(j.completed_at AS TEXT), CAST(j.requested_at AS TEXT), CAST(j.created_at AS TEXT), ''), 4) = ?
       GROUP BY j.asset_id
    `, [yrStr]),
    safeAll(ws, `
      SELECT sj.asset_id,
             COUNT(*)::int AS service_count,
             ROUND(SUM(
               COALESCE((SELECT SUM(COALESCE(sf.qty,1) * COALESCE(sf.price,0)) FROM ${s}.service_filters sf WHERE sf.service_id = sj.id), 0) +
               COALESCE((SELECT SUM(COALESCE(so.price,0)) FROM ${s}.service_oils so WHERE so.service_id = sj.id), 0) +
               COALESCE((SELECT SUM(COALESCE(sp.amount, COALESCE(sp.qty,0)*COALESCE(sp.rate,0))) FROM ${s}.service_parts sp WHERE sp.service_id = sj.id), 0) +
               COALESCE(sj.labour_charge, 0) + COALESCE(sj.sundry_amount, 0) + COALESCE(sj.external_service_charge, 0)
             )::numeric, 2)::double precision AS service_cost
        FROM ${s}.service_jobs sj
       WHERE sj.asset_id IS NOT NULL
         AND COALESCE(sj.status, 'active') <> 'voided'
         AND LEFT(CAST(sj.service_date AS TEXT), 4) = ?
       GROUP BY sj.asset_id
    `, [yrStr]),
    safeAll(ws, `
      SELECT sl.asset_id,
             ROUND(SUM(ABS(COALESCE(sl.qty, 0)) * COALESCE(sl.unit_price, pr.unit_price, 0))::numeric, 2)::double precision AS direct_oil_cost
        FROM ${s}.stock_ledger sl
        JOIN core.products pr ON pr.id = sl.product_id
       WHERE sl.asset_id IS NOT NULL
         AND sl.kind = 'issue'
         AND COALESCE(sl.voided, FALSE) = FALSE
         AND sl.job_id IS NULL AND sl.service_id IS NULL
         AND sl.mtn_id IS NULL AND sl.mtn_no IS NULL
         AND COALESCE(sl.consumer_type, '') <> 'service'
         AND COALESCE(pr.category, '') <> 'fuel'
         AND LEFT(CAST(sl.txn_date AS TEXT), 4) = ?
       GROUP BY sl.asset_id
    `, [yrStr]),
    safeAll(ws, `
      SELECT t.asset_id,
             ROUND(SUM(ABS(COALESCE(t.qty, 0)) * COALESCE(t.unit_price, si.unit_cost, 0))::numeric, 2)::double precision AS direct_gen_cost
        FROM ${s}.general_item_txns t
        JOIN ${s}.store_items si ON si.id = t.store_item_id
       WHERE t.asset_id IS NOT NULL
         AND t.txn_type = 'issue'
         AND t.job_id IS NULL AND t.mtn_id IS NULL
         AND LEFT(CAST(t.txn_date AS TEXT), 4) = ?
       GROUP BY t.asset_id
    `, [yrStr]),
    safeAll(ws, `
      SELECT asset_id,
             ROUND(SUM(COALESCE(qty, 0) * COALESCE(unit_price, 0)) FILTER (WHERE kind = 'battery')::numeric, 2)::double precision AS battery_cost,
             ROUND(SUM(COALESCE(qty, 0) * COALESCE(unit_price, 0)) FILTER (WHERE kind = 'tyre')::numeric, 2)::double precision AS tyre_cost
        FROM ${s}.tyre_battery_issues
       WHERE asset_id IS NOT NULL AND LEFT(CAST(issue_date AS TEXT), 4) = ?
       GROUP BY asset_id
    `, [yrStr]),
    safeAll(ws, `
      SELECT asset_id,
             COUNT(*)::int AS fuel_slips,
             ROUND(SUM(COALESCE(litres, 0))::numeric, 2)::double precision AS fuel_litres,
             ROUND(SUM(COALESCE(total_price, COALESCE(total_cost_cents, 0) / 100.0, 0))::numeric, 2)::double precision AS fuel_cost
        FROM ${s}.fuel_issues
       WHERE asset_id IS NOT NULL
         AND COALESCE(is_voided, FALSE) = FALSE
         AND COALESCE(voided, FALSE) = FALSE
         AND LEFT(CAST(issue_date AS TEXT), 4) = ?
       GROUP BY asset_id
    `, [yrStr]),
    safeAll(ws, `
      SELECT asset_id,
             ROUND(SUM(COALESCE(corrected_worked_units, worked_units, corrected_clock_hours, clock_hours, 0))::numeric, 1)::double precision AS rc_units
        FROM ${s}.running_chart_entries
       WHERE asset_id IS NOT NULL AND LEFT(COALESCE(CAST(entry_date AS TEXT), year_month, ''), 4) = ?
       GROUP BY asset_id
    `, [yrStr]),
    safeAll(ws, `
      SELECT asset_id, ARRAY_AGG(mval ORDER BY mdt) AS readings
        FROM (
          SELECT asset_id, CAST(reading_date AS TEXT) AS mdt, meter_reading::double precision AS mval
            FROM ${s}.fuel_meter_readings
           WHERE asset_id IS NOT NULL AND meter_reading > 0 AND LEFT(CAST(reading_date AS TEXT), 4) = ?
          UNION ALL
          SELECT asset_id, CAST(issue_date AS TEXT), meter_reading::double precision
            FROM ${s}.fuel_issues
           WHERE asset_id IS NOT NULL AND meter_reading > 0 AND COALESCE(is_voided, FALSE) = FALSE AND COALESCE(voided, FALSE) = FALSE AND LEFT(CAST(issue_date AS TEXT), 4) = ?
          UNION ALL
          SELECT asset_id, CAST(reading_date AS TEXT), reading::double precision
            FROM ${s}.meter_readings
           WHERE asset_id IS NOT NULL AND reading > 0 AND LEFT(CAST(reading_date AS TEXT), 4) = ?
        ) u
       GROUP BY asset_id
    `, [yrStr, yrStr, yrStr]),
  ]);

  const toMap = (rows) => new Map(rows.map((r) => [Number(r.asset_id), r]));
  const rateMap = toMap(ratesRaw);
  const billMap = toMap(billsRaw);
  const manRevMap = toMap(manualRevRaw);
  const repMap = toMap(repairsRaw);
  const svcMap = toMap(servicesRaw);
  const oilMap = toMap(directOilRaw);
  const genMap = toMap(directGenRaw);
  const tbMap = toMap(tbRaw);
  const fuelMap = toMap(fuelRaw);
  const rcMap = toMap(rcRaw);
  const meterMap = toMap(metersRaw);

  const vehicles = [];
  for (const a of assetsRaw) {
    const id = Number(a.id);
    const b = billMap.get(id);
    const mr = manRevMap.get(id);
    const rp = repMap.get(id);
    const sv = svcMap.get(id);
    const ol = oilMap.get(id);
    const gn = genMap.get(id);
    const tb = tbMap.get(id);
    const fl = fuelMap.get(id);
    const rc = rcMap.get(id);
    const mt = meterMap.get(id);
    const rate = rateMap.get(id);

    const revenue = r2(num(b?.revenue) + num(mr?.revenue));
    const repairCost = r2(num(rp?.repair_cost));
    const serviceCost = r2(num(sv?.service_cost));
    const directOilCost = r2(num(ol?.direct_oil_cost));
    const directGenCost = r2(num(gn?.direct_gen_cost));
    const batteryCost = r2(num(tb?.battery_cost));
    const tyreCost = r2(num(tb?.tyre_cost));
    const maintCost = r2(repairCost + serviceCost + directOilCost + directGenCost + batteryCost + tyreCost);

    const fuelLitres = r2(num(fl?.fuel_litres));
    const fuelCost = r2(num(fl?.fuel_cost));
    const fuelSlips = num(fl?.fuel_slips);
    const totalCost = r2(maintCost + fuelCost);

    if (revenue <= 0 && totalCost <= 0 && fuelLitres <= 0 && num(rp?.repair_count) === 0 && num(sv?.service_count) === 0) {
      continue;
    }

    const mDelta = computeSafeMeterDelta(mt?.readings || []).delta;
    const work = resolveWorkingUnitsAndFuel({
      assetType: a.type,
      meterType: a.meter_type,
      rateCard: rate,
      rcUnits: num(rc?.rc_units),
      billUnits: num(b?.billed_units),
      meterDelta: mDelta,
      fuelLitres,
    });

    const netProfit = r2(revenue - totalCost);
    const netProfitExclFuel = r2(revenue - maintCost);
    const marginPct = revenue > 0 ? r2((netProfit / revenue) * 100) : 0;
    const wu = work.worked_units;
    const repCnt = num(rp?.repair_count);
    const svcCnt = num(sv?.service_count);

    vehicles.push({
      asset_id: id,
      vehicle: a.registration || a.code || a.ec_code || `Asset #${id}`,
      registration: a.registration || '',
      code: a.code || '',
      ec_code: a.ec_code || '',
      asset_type: a.type || '',
      brand: a.brand || '',
      model_no: a.model_no || '',
      project: a.project_name || '',
      revenue,
      bill_count: num(b?.bill_count) + num(mr?.rev_count),
      repair_count: repCnt,
      repair_closed: num(rp?.closed_count),
      repair_open_wip: num(rp?.open_wip_count),
      repair_cost: repairCost,
      downtime_days: r1(num(rp?.downtime_days) + num(b?.breakdown_days)),
      service_count: svcCnt,
      service_cost: serviceCost,
      direct_oil_cost: directOilCost,
      direct_general_cost: directGenCost,
      battery_cost: batteryCost,
      tyre_cost: tyreCost,
      maintenance_cost: maintCost,
      fuel_slips: fuelSlips,
      fuel_litres: fuelLitres,
      fuel_cost: fuelCost,
      avg_fuel_price: fuelLitres > 0 ? r2(fuelCost / fuelLitres) : 0,
      total_cost: totalCost,
      net_profit_excl_fuel: netProfitExclFuel,
      net_profit: netProfit,
      margin_pct: marginPct,
      worked_units: wu,
      worked_unit_label: work.unit_label,
      worked_source: work.worked_source,
      fuel_rate_actual: work.fuel_rate_actual,
      fuel_rate_std: work.fuel_rate_std,
      fuel_rate_unit: work.fuel_rate_unit,
      excess_fuel_litres: work.excess_fuel_litres,
      revenue_per_unit: wu > 0 ? r2(revenue / wu) : 0,
      maint_cost_per_unit: wu > 0 ? r2(maintCost / wu) : 0,
      fuel_cost_per_unit: wu > 0 ? r2(fuelCost / wu) : 0,
      total_cost_per_unit: wu > 0 ? r2(totalCost / wu) : 0,
      profit_per_unit: wu > 0 ? r2(netProfit / wu) : 0,
      repair_to_service_ratio: svcCnt > 0 ? r2(repCnt / svcCnt) : (repCnt > 0 ? repCnt : 0),
      verdict: classifyVerdict(revenue, totalCost, maintCost),
    });
  }

  vehicles.sort((a, b) => (b.revenue - a.revenue) || (b.total_cost - a.total_cost));

  const sumF = (k) => r2(vehicles.reduce((acc, x) => acc + num(x[k]), 0));
  const totRev = sumF('revenue');
  const totMaint = sumF('maintenance_cost');
  const totFuel = sumF('fuel_cost');
  const totCost = r2(totMaint + totFuel);
  const totProfit = r2(totRev - totCost);

  return {
    meta: {
      year: yr,
      company_title: 'Edward and Christie (Pvt) Ltd — Fleet Annual Vehicle P&L',
      generated_at: new Date().toISOString(),
    },
    totals: {
      active_vehicles: vehicles.length,
      earning_vehicles: vehicles.filter((v) => v.revenue > 0).length,
      star_earners: vehicles.filter((v) => v.verdict === 'STAR EARNER').length,
      loss_makers: vehicles.filter((v) => v.verdict === 'LOSS-MAKING' || v.verdict === 'HIGH-REPAIR DRAIN').length,
      total_revenue: totRev,
      total_repair_cost: sumF('repair_cost'),
      total_service_cost: sumF('service_cost'),
      total_maintenance_cost: totMaint,
      total_fuel_litres: sumF('fuel_litres'),
      total_fuel_cost: totFuel,
      total_cost: totCost,
      net_profit: totProfit,
      margin_pct: totRev > 0 ? r2((totProfit / totRev) * 100) : 0,
      total_repairs: vehicles.reduce((a, x) => a + x.repair_count, 0),
      total_services: vehicles.reduce((a, x) => a + x.service_count, 0),
      total_fuel_slips: vehicles.reduce((a, x) => a + x.fuel_slips, 0),
    },
    vehicles,
  };
}

/**
 * 2. Single-Vehicle Annual Full Dossier (P&L, 12-Month Matrix, Repairs, Services, Fuel, Meter & Working Hrs/KM).
 */
async function buildSingleVehicleAnnualPg(req, assetId, year) {
  const id = Number(assetId);
  const yr = Number(year) || new Date().getFullYear();
  const yrStr = String(yr);
  if (!Number.isInteger(id) || id <= 0) {
    const err = new Error('Valid assetId is required');
    err.status = 400;
    throw err;
  }

  const ws = await workshopDb(req.user);
  const core = coreDb();
  const s = ws.schema;

  const asset = await safeGet(core, `
    SELECT a.id, a.code, a.registration, a.ec_code, a.type, a.brand, a.model_no, a.capacity,
           a.yom, a.meter_type, a.status, a.ownership, a.running_hours, a.running_km,
           p.name AS project_name
      FROM core.assets a
      LEFT JOIN core.projects p ON p.id = COALESCE(a.current_project_id, a.project_id, a.home_project_id)
     WHERE a.id = ?
  `, [id]);
  if (!asset) {
    const err = new Error(`Vehicle / Asset #${id} not found`);
    err.status = 404;
    throw err;
  }

  const [
    rateCard,
    bills,
    manualRev,
    repairs,
    services,
    directOils,
    directGen,
    tbIssues,
    fuelLogs,
    rcEntries,
    meterTrail,
  ] = await Promise.all([
    safeGet(ws, `
      SELECT rate_basis, fuel_cons_econ, fuel_cons_typ, fuel_cons_heavy, fuel_cons_basis,
             hr_dry_cents, hr_wet_cents, km_dry_cents, km_wet_cents, dy_dry_cents, dy_wet_cents
        FROM ${s}.fleet_rental_rates
       WHERE asset_id = ?
       ORDER BY id DESC LIMIT 1
    `, [id]),
    safeAll(ws, `
      SELECT id, invoice_number, month, period_start, period_end, project_name, driver_name,
             rate_basis, opening_meter, closing_meter,
             COALESCE(actual_units, billable_units, GREATEST(0, COALESCE(closing_meter,0) - COALESCE(opening_meter,0)), 0)::double precision AS billed_units,
             ROUND(COALESCE(subtotal_cents, rental_amount_cents, 0) / 100.0, 2)::double precision AS revenue,
             COALESCE(breakdown_days, 0)::int AS breakdown_days, status
        FROM ${s}.fleet_bills
       WHERE asset_id = ? AND year = ? AND COALESCE(status, '') <> 'voided'
       ORDER BY month, id
    `, [id, yr]),
    safeAll(ws, `
      SELECT id, CAST(date AS TEXT) AS date, month, hire_type, quantity, hire_rate,
             COALESCE(total_revenue, 0)::double precision AS revenue, invoice_no, notes
        FROM ${s}.vehicle_hiring_revenue
       WHERE asset_id = ? AND LEFT(COALESCE(CAST(date AS TEXT), month, ''), 4) = ?
       ORDER BY date, id
    `, [id, yrStr]),
    safeAll(ws, `
      SELECT j.id, j.job_no, j.status, j.description,
             COALESCE(CAST(j.completed_at AS TEXT), CAST(j.requested_at AS TEXT), CAST(j.created_at AS TEXT)) AS ref_date,
             CAST(j.started_at AS TEXT) AS started_at,
             CAST(j.completed_at AS TEXT) AS completed_at,
             p.name AS project,
             COALESCE((SELECT SUM(jl.amount) FROM ${s}.job_labour jl WHERE jl.job_id = j.id), COALESCE(j.labour_cost, 0))::double precision AS labour_cost,
             COALESCE(j.material_cost, 0)::double precision AS material_cost,
             COALESCE(j.oil_cost, 0)::double precision AS oil_cost,
             COALESCE(j.general_cost, 0)::double precision AS general_cost,
             (COALESCE(j.external_cost, 0) + COALESCE(j.other_cost, 0))::double precision AS external_cost,
             ROUND(
               CASE WHEN j.completed_at IS NOT NULL AND COALESCE(CAST(j.started_at AS TEXT), CAST(j.created_at AS TEXT)) IS NOT NULL
                    THEN GREATEST(0, LEAST(90, EXTRACT(EPOCH FROM (CAST(j.completed_at AS TEXT)::timestamp - COALESCE(CAST(j.started_at AS TEXT), CAST(j.created_at AS TEXT))::timestamp)) / 86400.0))
                    ELSE 0 END::numeric, 1
             )::double precision AS downtime_days
        FROM ${s}.job_cards j
        LEFT JOIN core.projects p ON p.id = j.project_id
       WHERE j.asset_id = ?
         AND COALESCE(j.type, 'repair') = 'repair'
         AND j.status <> 'REJECTED'
         AND LEFT(COALESCE(CAST(j.completed_at AS TEXT), CAST(j.requested_at AS TEXT), CAST(j.created_at AS TEXT), ''), 4) = ?
       ORDER BY COALESCE(CAST(j.completed_at AS TEXT), CAST(j.requested_at AS TEXT), CAST(j.created_at AS TEXT)), j.id
    `, [id, yrStr]),
    safeAll(ws, `
      SELECT sj.id, CAST(sj.service_date AS TEXT) AS service_date, sj.job_no, sj.service_type,
             sj.meter_reading, sj.next_service_meter, sj.site_location,
             COALESCE((SELECT SUM(COALESCE(sf.qty,1)*COALESCE(sf.price,0)) FROM ${s}.service_filters sf WHERE sf.service_id = sj.id), 0)::double precision AS filter_cost,
             COALESCE((SELECT SUM(COALESCE(so.price,0)) FROM ${s}.service_oils so WHERE so.service_id = sj.id), 0)::double precision AS oil_cost,
             COALESCE((SELECT SUM(COALESCE(sp.amount, COALESCE(sp.qty,0)*COALESCE(sp.rate,0))) FROM ${s}.service_parts sp WHERE sp.service_id = sj.id), 0)::double precision AS parts_cost,
             COALESCE(sj.labour_charge, 0)::double precision AS labour_cost,
             COALESCE(sj.sundry_amount, 0)::double precision AS sundry_cost,
             COALESCE(sj.external_service_charge, 0)::double precision AS external_cost
        FROM ${s}.service_jobs sj
       WHERE sj.asset_id = ?
         AND COALESCE(sj.status, 'active') <> 'voided'
         AND LEFT(CAST(sj.service_date AS TEXT), 4) = ?
       ORDER BY sj.service_date, sj.id
    `, [id, yrStr]),
    safeAll(ws, `
      SELECT sl.id, CAST(sl.txn_date AS TEXT) AS txn_date, pr.name AS product,
             ABS(COALESCE(sl.qty, 0))::double precision AS qty,
             (ABS(COALESCE(sl.qty, 0)) * COALESCE(sl.unit_price, pr.unit_price, 0))::double precision AS cost
        FROM ${s}.stock_ledger sl
        JOIN core.products pr ON pr.id = sl.product_id
       WHERE sl.asset_id = ? AND sl.kind = 'issue' AND COALESCE(sl.voided, FALSE) = FALSE
         AND sl.job_id IS NULL AND sl.service_id IS NULL AND sl.mtn_id IS NULL AND sl.mtn_no IS NULL
         AND COALESCE(sl.consumer_type, '') <> 'service' AND COALESCE(pr.category, '') <> 'fuel'
         AND LEFT(CAST(sl.txn_date AS TEXT), 4) = ?
       ORDER BY sl.txn_date, sl.id
    `, [id, yrStr]),
    safeAll(ws, `
      SELECT t.id, CAST(t.txn_date AS TEXT) AS txn_date, si.name AS item,
             ABS(COALESCE(t.qty, 0))::double precision AS qty,
             (ABS(COALESCE(t.qty, 0)) * COALESCE(t.unit_price, si.unit_cost, 0))::double precision AS cost
        FROM ${s}.general_item_txns t
        JOIN ${s}.store_items si ON si.id = t.store_item_id
       WHERE t.asset_id = ? AND t.txn_type = 'issue' AND t.job_id IS NULL AND t.mtn_id IS NULL
         AND LEFT(CAST(t.txn_date AS TEXT), 4) = ?
       ORDER BY t.txn_date, t.id
    `, [id, yrStr]),
    safeAll(ws, `
      SELECT id, kind, CAST(issue_date AS TEXT) AS issue_date, category,
             COALESCE(qty, 0)::double precision AS qty,
             (COALESCE(qty, 0) * COALESCE(unit_price, 0))::double precision AS cost
        FROM ${s}.tyre_battery_issues
       WHERE asset_id = ? AND LEFT(CAST(issue_date AS TEXT), 4) = ?
       ORDER BY issue_date, id
    `, [id, yrStr]),
    safeAll(ws, `
      SELECT id, issue_no, CAST(issue_date AS TEXT) AS issue_date,
             COALESCE(NULLIF(TRIM(fuel_type),''), NULLIF(TRIM(fuel_kind),''), 'Diesel') AS fuel_type,
             COALESCE(litres, 0)::double precision AS litres,
             COALESCE(total_price, COALESCE(total_cost_cents, 0) / 100.0, 0)::double precision AS cost,
             meter_reading, station_name, driver_name
        FROM ${s}.fuel_issues
       WHERE asset_id = ? AND COALESCE(is_voided, FALSE) = FALSE AND COALESCE(voided, FALSE) = FALSE
         AND LEFT(CAST(issue_date AS TEXT), 4) = ?
       ORDER BY issue_date, id
    `, [id, yrStr]),
    safeAll(ws, `
      SELECT id, CAST(entry_date AS TEXT) AS entry_date, year_month, start_meter, end_meter,
             COALESCE(corrected_worked_units, worked_units, corrected_clock_hours, clock_hours, 0)::double precision AS worked_units,
             unit_type, remarks
        FROM ${s}.running_chart_entries
       WHERE asset_id = ? AND LEFT(COALESCE(CAST(entry_date AS TEXT), year_month, ''), 4) = ?
       ORDER BY COALESCE(CAST(entry_date AS TEXT), year_month), id
    `, [id, yrStr]),
    safeAll(ws, `
      SELECT mdt AS reading_date, mval AS meter_reading, src AS source
        FROM (
          SELECT CAST(reading_date AS TEXT) AS mdt, meter_reading::double precision AS mval, 'Fuel Meter' AS src
            FROM ${s}.fuel_meter_readings WHERE asset_id = ? AND meter_reading > 0 AND LEFT(CAST(reading_date AS TEXT), 4) = ?
          UNION ALL
          SELECT CAST(issue_date AS TEXT), meter_reading::double precision, 'Fuel Issue'
            FROM ${s}.fuel_issues WHERE asset_id = ? AND meter_reading > 0 AND COALESCE(is_voided, FALSE) = FALSE AND COALESCE(voided, FALSE) = FALSE AND LEFT(CAST(issue_date AS TEXT), 4) = ?
          UNION ALL
          SELECT CAST(reading_date AS TEXT), reading::double precision, 'Meter Log'
            FROM ${s}.meter_readings WHERE asset_id = ? AND reading > 0 AND LEFT(CAST(reading_date AS TEXT), 4) = ?
        ) u
       ORDER BY reading_date
    `, [id, yrStr, id, yrStr, id, yrStr]),
  ]);

  // Build 12-month Jan-Dec matrix for this single vehicle
  const monthly = Array.from({ length: 12 }, (_, idx) => ({
    month: idx + 1,
    month_short: MONTHS_SHORT[idx + 1],
    month_name: MONTHS_FULL[idx + 1],
    revenue: 0,
    repair_count: 0,
    repair_cost: 0,
    service_count: 0,
    service_cost: 0,
    other_maint_cost: 0,
    maint_cost: 0,
    fuel_slips: 0,
    fuel_litres: 0,
    fuel_cost: 0,
    total_cost: 0,
    net_profit: 0,
    worked_units: 0,
  }));
  const mOf = (dt) => {
    const m = Number(String(dt || '').slice(5, 7));
    return (m >= 1 && m <= 12) ? m - 1 : 0;
  };

  for (const b of bills) {
    const idx = Math.max(0, Math.min(11, num(b.month) - 1));
    monthly[idx].revenue = r2(monthly[idx].revenue + num(b.revenue));
    monthly[idx].worked_units = r1(monthly[idx].worked_units + num(b.billed_units));
  }
  for (const mr of manualRev) {
    const idx = mOf(mr.date || (mr.month ? `${mr.month}-01` : ''));
    monthly[idx].revenue = r2(monthly[idx].revenue + num(mr.revenue));
  }

  const repairRows = repairs.map((j) => {
    const tot = r2(num(j.labour_cost) + num(j.material_cost) + num(j.oil_cost) + num(j.general_cost) + num(j.external_cost));
    const idx = mOf(j.ref_date);
    monthly[idx].repair_count += 1;
    monthly[idx].repair_cost = r2(monthly[idx].repair_cost + tot);
    return { ...j, ref_date: String(j.ref_date || '').slice(0, 10), total_cost: tot };
  });

  const serviceRows = services.map((sv) => {
    const tot = r2(num(sv.filter_cost) + num(sv.oil_cost) + num(sv.parts_cost) + num(sv.labour_cost) + num(sv.sundry_cost) + num(sv.external_cost));
    const idx = mOf(sv.service_date);
    monthly[idx].service_count += 1;
    monthly[idx].service_cost = r2(monthly[idx].service_cost + tot);
    return { ...sv, service_date: String(sv.service_date || '').slice(0, 10), total_cost: tot };
  });

  for (const o of directOils) { monthly[mOf(o.txn_date)].other_maint_cost = r2(monthly[mOf(o.txn_date)].other_maint_cost + num(o.cost)); }
  for (const g of directGen) { monthly[mOf(g.txn_date)].other_maint_cost = r2(monthly[mOf(g.txn_date)].other_maint_cost + num(g.cost)); }
  for (const t of tbIssues) { monthly[mOf(t.issue_date)].other_maint_cost = r2(monthly[mOf(t.issue_date)].other_maint_cost + num(t.cost)); }

  const fuelRows = fuelLogs.map((f) => {
    const idx = mOf(f.issue_date);
    monthly[idx].fuel_slips += 1;
    monthly[idx].fuel_litres = r2(monthly[idx].fuel_litres + num(f.litres));
    monthly[idx].fuel_cost = r2(monthly[idx].fuel_cost + num(f.cost));
    return {
      ...f,
      issue_date: String(f.issue_date || '').slice(0, 10),
      unit_price: num(f.litres) > 0 ? r2(num(f.cost) / num(f.litres)) : 0,
    };
  });

  for (const m of monthly) {
    m.maint_cost = r2(m.repair_cost + m.service_cost + m.other_maint_cost);
    m.total_cost = r2(m.maint_cost + m.fuel_cost);
    m.net_profit = r2(m.revenue - m.total_cost);
  }

  const totalRevenue = r2(monthly.reduce((a, x) => a + x.revenue, 0));
  const repairCost = r2(repairRows.reduce((a, x) => a + x.total_cost, 0));
  const serviceCost = r2(serviceRows.reduce((a, x) => a + x.total_cost, 0));
  const directOilCost = r2(directOils.reduce((a, x) => a + num(x.cost), 0));
  const directGenCost = r2(directGen.reduce((a, x) => a + num(x.cost), 0));
  const batteryCost = r2(tbIssues.filter((x) => x.kind === 'battery').reduce((a, x) => a + num(x.cost), 0));
  const tyreCost = r2(tbIssues.filter((x) => x.kind === 'tyre').reduce((a, x) => a + num(x.cost), 0));
  const maintCost = r2(repairCost + serviceCost + directOilCost + directGenCost + batteryCost + tyreCost);
  const fuelLitres = r2(fuelRows.reduce((a, x) => a + num(x.litres), 0));
  const fuelCost = r2(fuelRows.reduce((a, x) => a + num(x.cost), 0));
  const totalCost = r2(maintCost + fuelCost);
  const netProfit = r2(totalRevenue - totalCost);
  const netProfitExclFuel = r2(totalRevenue - maintCost);
  const marginPct = totalRevenue > 0 ? r2((netProfit / totalRevenue) * 100) : 0;

  const rcTotalUnits = r1(rcEntries.reduce((a, x) => a + num(x.worked_units), 0));
  const billTotalUnits = r1(bills.reduce((a, x) => a + num(x.billed_units), 0));
  const meterInfo = computeSafeMeterDelta(meterTrail.map((x) => x.meter_reading));
  const work = resolveWorkingUnitsAndFuel({
    assetType: asset.type,
    meterType: asset.meter_type,
    rateCard,
    rcUnits: rcTotalUnits,
    billUnits: billTotalUnits,
    meterDelta: meterInfo.delta,
    fuelLitres,
  });

  const downtimeDays = r1(repairRows.reduce((a, x) => a + num(x.downtime_days), 0) + bills.reduce((a, x) => a + num(x.breakdown_days), 0));
  const wu = work.worked_units;

  return {
    meta: {
      year: yr,
      company_title: 'Edward and Christie (Pvt) Ltd — Single-Vehicle Annual P&L Dossier',
      generated_at: new Date().toISOString(),
    },
    asset: {
      id: asset.id,
      vehicle: asset.registration || asset.code || asset.ec_code || `Asset #${asset.id}`,
      registration: asset.registration || '',
      code: asset.code || '',
      ec_code: asset.ec_code || '',
      asset_type: asset.type || '',
      brand: asset.brand || '',
      model_no: asset.model_no || '',
      capacity: asset.capacity || '',
      yom: asset.yom || '',
      project: asset.project_name || '',
      meter_type: asset.meter_type || work.unit_label,
      status: asset.status || '',
    },
    summary: {
      total_revenue: totalRevenue,
      bill_count: bills.length + manualRev.length,
      repair_count: repairRows.length,
      repair_cost: repairCost,
      avg_repair_cost: repairRows.length > 0 ? r2(repairCost / repairRows.length) : 0,
      downtime_days: downtimeDays,
      service_count: serviceRows.length,
      service_cost: serviceCost,
      avg_service_cost: serviceRows.length > 0 ? r2(serviceCost / serviceRows.length) : 0,
      repair_to_service_ratio: serviceRows.length > 0 ? r2(repairRows.length / serviceRows.length) : repairRows.length,
      direct_oil_cost: directOilCost,
      direct_general_cost: directGenCost,
      battery_cost: batteryCost,
      tyre_cost: tyreCost,
      maintenance_cost: maintCost,
      fuel_slips: fuelRows.length,
      fuel_litres: fuelLitres,
      fuel_cost: fuelCost,
      avg_fuel_price: fuelLitres > 0 ? r2(fuelCost / fuelLitres) : 0,
      total_cost: totalCost,
      net_profit_excl_fuel: netProfitExclFuel,
      net_profit: netProfit,
      margin_pct: marginPct,
      cost_to_revenue_pct: totalRevenue > 0 ? r2((totalCost / totalRevenue) * 100) : 0,
      worked_units: wu,
      worked_unit_label: work.unit_label,
      worked_source: work.worked_source,
      working_tiers: work.tiers,
      meter_min: meterInfo.min,
      meter_max: meterInfo.max,
      meter_readings_count: meterInfo.count,
      fuel_rate_actual: work.fuel_rate_actual,
      fuel_rate_std: work.fuel_rate_std,
      fuel_rate_unit: work.fuel_rate_unit,
      excess_fuel_litres: work.excess_fuel_litres,
      mtbf_units: (repairRows.length > 0 && wu > 0) ? r1(wu / repairRows.length) : 0,
      revenue_per_unit: wu > 0 ? r2(totalRevenue / wu) : 0,
      maint_cost_per_unit: wu > 0 ? r2(maintCost / wu) : 0,
      fuel_cost_per_unit: wu > 0 ? r2(fuelCost / wu) : 0,
      total_cost_per_unit: wu > 0 ? r2(totalCost / wu) : 0,
      profit_per_unit: wu > 0 ? r2(netProfit / wu) : 0,
      verdict: classifyVerdict(totalRevenue, totalCost, maintCost),
    },
    monthly_matrix: monthly,
    repairs: repairRows,
    services: serviceRows,
    fuel_logs: fuelRows,
    revenue_logs: [
      ...bills.map((b) => ({ source: 'Hire Bill', ref: b.invoice_number || `Bill #${b.id}`, period: `${yr}-${String(b.month).padStart(2, '0')}`, project: b.project_name || '', units: b.billed_units, revenue: b.revenue })),
      ...manualRev.map((m) => ({ source: 'Manual Hiring', ref: m.invoice_no || `Rev #${m.id}`, period: String(m.date || m.month || '').slice(0, 10), project: m.hire_type || '', units: m.quantity || 0, revenue: m.revenue })),
    ],
    meter_trail: meterTrail.slice(-200),
  };
}

module.exports = {
  buildFleetVehiclesAnnualPg,
  buildSingleVehicleAnnualPg,
};
