'use strict';

/**
 * PostgreSQL Single-Vehicle & Fleet Annual P&L, Maintenance, Fuel & Utilization Engine (v2 — Audit-Grade).
 *
 * Delivers:
 *   - Month-grain (asset_id, month) Revenue Attribution:
 *       * Protected Galagedara Actuals (project_id IN (12, 38) / CEP-03 F (Galagedara)) — never altered
 *       * Physics-validated Confirmed Non-Galagedara Bills (FINAL/ISSUED/PAID/APPROVED) + Manual Hiring
 *       * Fuel-Derived Revenue for Non-Galagedara months (including Hybrid Galagedara off-site/off-month periods)
 *       * Strict case-insensitive exclusion of VOID/VOIDED/CANCELLED and legacy non-Galagedara DRAFT bills
 *   - Full 6-Bucket Maintenance Cost Bridge + Reconciliation to adjacent ledgers (0.00 LKR hidden gap):
 *       * Repair + Service + Direct Oil + Direct General Store + Battery + Tyre
 *       * Plus explicit reconciliation of unlinked Direct Store Parts (cw.issues), Non-Repair Jobs, Voided Services
 *   - Non-Fleet / Fuel-Transfer / Site / Subcontractor segregation with 100% fuel-litre conservation
 *   - 3-Tier Consumption & Hire Rate Resolution:
 *       * Tier A: core.fleet_rental_rates (asset-specific)
 *       * Tier B: core.standard_fuel_rates (active & threshold_value > 0) / Fleet Peer Median by asset type
 *       * Tier C: Engineering Asset-Type Benchmark Fallback
 *   - 4-Tier Working Hrs/KM with Fuel-Physics Plausibility Guard (catches both tiny partial running charts
 *     like HEX-37 0.4 hrs AND odometer-as-hours spikes like ZB-1496 9,816 hrs/month).
 */

const { coreDb, workshopDb } = require('../runtime');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');

const MONTHS_SHORT = ['', 'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_FULL = ['', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const GALAGEDARA_PROJECT_IDS = new Set([12, 38]);
const GALAGEDARA_NAME_RE = /galagedara|cep-03\s*f|cep-03\s*2f/i;
const CONFIRMED_BILL_STATUSES = new Set(['FINAL', 'ISSUED', 'PAID', 'APPROVED', 'POSTED', 'LOCKED']);
const VOID_STATUSES = new Set(['VOID', 'VOIDED', 'CANCELLED']);

const num = (v) => (v == null ? 0 : Number(v) || 0);
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const r1 = (v) => Math.round((Number(v) || 0) * 10) / 10;

function normTxt(v) {
  return String(v || '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim();
}
function normCompact(v) {
  return String(v || '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '');
}

async function safeAll(db, sql, params = []) {
  try { return (await db.all(sql, params)) || []; } catch (err) { rethrowIfPgSqlError(err); return []; }
}
async function safeGet(db, sql, params = [], fallback = null) {
  try { return (await db.get(sql, params)) || fallback; } catch (err) { rethrowIfPgSqlError(err); return fallback; }
}

function isGalagedaraProject(projectId, projectName) {
  if (projectId != null && GALAGEDARA_PROJECT_IDS.has(Number(projectId))) return true;
  if (projectName && GALAGEDARA_NAME_RE.test(String(projectName))) return true;
  return false;
}

function isConfirmedStatus(status) {
  return CONFIRMED_BILL_STATUSES.has(String(status || '').trim().toUpperCase());
}

function isVoidStatus(status) {
  return VOID_STATUSES.has(String(status || '').trim().toUpperCase());
}

/**
 * Identify non-own-fleet fuel accounts (bulk site accounts, fuel transfers, subcontractors, hired machines)
 * so they are segregated into Sheet 7 instead of distorting own-fleet P&L.
 */
function classifyNonFleetAccount(asset, hasRateCard, hasGalaBill) {
  if (hasGalaBill) return null; // Never segregate a machine billed on Galagedara
  const at = String(asset?.type || '').trim();
  const own = String(asset?.ownership || '').trim();
  const label = `${at} ${asset?.registration || ''} ${asset?.code || ''}`;
  if (/fuel\s*transfer/i.test(label)) return 'Fuel Transfer Account';
  if (/^project\s*site$/i.test(at) || /\bproject\s*site\b/i.test(at)) return 'Project Site Bulk Account';
  if (/subcontractor/i.test(at) || /\bsub\s*contract/i.test(own)) return 'Subcontractor Account';
  if (/\(hired\)/i.test(at) || /^(hired|rented|external)$/i.test(own)) return 'Hired / External Equipment';
  if (/^other\s*asset$/i.test(at) && !hasRateCard) return 'Other Non-Fleet Account';
  return null;
}

/**
 * Built-in engineering benchmark fallback when neither fleet_rental_rates, standard_fuel_rates,
 * nor fleet peer medians provide a consumption norm.
 */
function engineeringBenchmark(effectiveType, unitHint) {
  const t = String(effectiveType || '').toLowerCase();
  if (/excavator|hex/.test(t)) return { unit: 'hr', cons: 12.0, label: 'Excavator Benchmark (12.0 L/hr)' };
  if (/pump\s*truck|concrete\s*pump/.test(t)) return { unit: 'hr', cons: 15.0, label: 'Pump Truck Benchmark (15.0 L/hr)' };
  if (/backhoe|jcb/.test(t)) return { unit: 'hr', cons: 6.0, label: 'Backhoe Loader Benchmark (6.0 L/hr)' };
  if (/skid\s*steer|bob\s*cat/.test(t)) return { unit: 'hr', cons: 5.0, label: 'Skid Steer Benchmark (5.0 L/hr)' };
  if (/wheel\s*loader|loader/.test(t)) return { unit: 'hr', cons: 10.0, label: 'Loader Benchmark (10.0 L/hr)' };
  if (/grader/.test(t)) return { unit: 'hr', cons: 11.0, label: 'Motor Grader Benchmark (11.0 L/hr)' };
  if (/roller|compactor/.test(t)) return { unit: 'hr', cons: 6.5, label: 'Roller Benchmark (6.5 L/hr)' };
  if (/dozer|bulldozer/.test(t)) return { unit: 'hr', cons: 16.0, label: 'Dozer Benchmark (16.0 L/hr)' };
  if (/crane/.test(t)) return { unit: 'hr', cons: 10.0, label: 'Crane Benchmark (10.0 L/hr)' };
  if (/generator|gen\b/.test(t)) return { unit: 'hr', cons: 3.5, label: 'Generator Benchmark (3.5 L/hr)' };
  if (/paver|asphalt|crusher|batching/.test(t)) return { unit: 'hr', cons: 10.0, label: 'Plant/Paver Benchmark (10.0 L/hr)' };
  if (/forklift/.test(t)) return { unit: 'hr', cons: 4.0, label: 'Forklift Benchmark (4.0 L/hr)' };
  if (/compressor|poker|vibrator|water\s*pump/.test(t)) return { unit: 'hr', cons: 2.5, label: 'Small Plant Benchmark (2.5 L/hr)' };
  if (/truck\s*mixer|transit\s*mixer/.test(t)) return { unit: 'km', cons: 3.0, label: 'Truck Mixer Benchmark (3.0 km/L)' };
  if (/dump\s*truck|tipper/.test(t)) return { unit: 'km', cons: 3.5, label: 'Dump Truck Benchmark (3.5 km/L)' };
  if (/prime\s*mover|low\s*bed|\bbed\b|trailer/.test(t)) return { unit: 'km', cons: 2.8, label: 'Prime Mover/Bed Benchmark (2.8 km/L)' };
  if (/boom\s*truck/.test(t)) return { unit: 'km', cons: 4.0, label: 'Boom Truck Benchmark (4.0 km/L)' };
  if (/bowser|water\s*truck|fuel\s*truck/.test(t)) return { unit: 'km', cons: 4.5, label: 'Bowser Benchmark (4.5 km/L)' };
  if (/double\s*cab|crew\s*cab|pickup|jeep/.test(t)) return { unit: 'km', cons: 10.0, label: 'Cab/Pickup Benchmark (10.0 km/L)' };
  if (/single\s*cab|van|car/.test(t)) return { unit: 'km', cons: 12.0, label: 'Light Vehicle Benchmark (12.0 km/L)' };
  if (/lorry|truck|bus/.test(t)) return { unit: 'km', cons: 5.5, label: 'Lorry/Truck Benchmark (5.5 km/L)' };
  return unitHint === 'km'
    ? { unit: 'km', cons: 6.0, label: 'Generic Road Vehicle Benchmark (6.0 km/L)' }
    : { unit: 'hr', cons: 10.0, label: 'Generic Machine Benchmark (10.0 L/hr)' };
}

function medianOf(arr) {
  const clean = arr.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (!clean.length) return 0;
  const mid = Math.floor(clean.length / 2);
  return clean.length % 2 === 1 ? clean[mid] : (clean[mid - 1] + clean[mid]) / 2;
}

/**
 * Compute live fleet peer medians by normalized asset type from core.fleet_rental_rates.
 */
function buildPeerRateStats(assetsRaw, rateMap) {
  const buckets = new Map();
  for (const a of assetsRaw) {
    const r = rateMap.get(Number(a.id));
    if (!r) continue;
    const keys = [normTxt(a.type), normTxt(r.category_name)].filter(Boolean);
    if (!keys.length) continue;

    const fb = String(r.fuel_cons_basis || '').toLowerCase();
    const rb = String(r.rate_basis || '').toUpperCase();
    const isKm = fb.includes('km') || rb === 'KM';
    const unit = isKm ? 'km' : 'hr';
    const cons = num(r.fuel_cons_typ || r.fuel_cons_econ || r.fuel_cons_heavy);
    const dry = isKm
      ? (num(r.km_dry_cents || (rb === 'KM' ? (r.dry_rate_cents || r.rate_cents) : 0)) / 100)
      : (num(r.hr_dry_cents || r.dry_rate_cents || (num(r.dy_dry_cents) > 0 ? r.dy_dry_cents / 8 : 0)) / 100);
    const wet = isKm
      ? (num(r.km_wet_cents || (rb === 'KM' ? (r.wet_rate_cents || r.rate_cents) : 0)) / 100)
      : (num(r.hr_wet_cents || r.wet_rate_cents || (num(r.dy_wet_cents) > 0 ? r.dy_wet_cents / 8 : 0)) / 100);

    for (const k of new Set(keys)) {
      if (!buckets.has(k)) buckets.set(k, { hrCount: 0, kmCount: 0, consHr: [], consKm: [], dryHr: [], wetHr: [], dryKm: [], wetKm: [] });
      const b = buckets.get(k);
      if (unit === 'km') {
        b.kmCount++;
        if (cons > 0) b.consKm.push(cons);
        if (dry > 0) b.dryKm.push(dry);
        if (wet > 0) b.wetKm.push(wet);
      } else {
        b.hrCount++;
        if (cons > 0) b.consHr.push(cons);
        if (dry > 0) b.dryHr.push(dry);
        if (wet > 0) b.wetHr.push(wet);
      }
    }
  }

  const stats = new Map();
  for (const [k, b] of buckets.entries()) {
    const unit = b.kmCount > b.hrCount ? 'km' : 'hr';
    stats.set(k, {
      unit,
      cons: r2(medianOf(unit === 'km' ? b.consKm : b.consHr)),
      dry: r2(medianOf(unit === 'km' ? b.dryKm : b.dryHr)),
      wet: r2(medianOf(unit === 'km' ? b.wetKm : b.wetHr)),
      sample_size: b.hrCount + b.kmCount,
    });
  }
  return stats;
}

/**
 * Safely match core.standard_fuel_rates (guards threshold_value > 0 & non-empty type_norm).
 */
function matchStandardFuelRate(stdRates, asset, rateCard) {
  if (!Array.isArray(stdRates) || !stdRates.length || !asset) return null;
  const effectiveType = String(asset.type || rateCard?.category_name || '').trim();
  const hayFull = normTxt(`${effectiveType} ${asset.model_no || ''} ${asset.brand || ''}`);
  const typeCompact = normCompact(effectiveType);
  if (!hayFull) return null;

  const valid = stdRates.filter((r) => num(r.threshold_value) > 0 && normCompact(r.type_norm || r.type_name).length > 0);
  // 1. Exact compact match on type
  if (typeCompact) {
    for (const r of valid) {
      if (normCompact(r.type_norm) === typeCompact || normCompact(r.type_name) === typeCompact) return r;
    }
  }
  // 2. Full phrase containment
  for (const r of valid) {
    const tn = normTxt(r.type_norm || r.type_name);
    if (tn.length >= 4 && (hayFull.includes(tn) || (normTxt(effectiveType).length >= 4 && tn.includes(normTxt(effectiveType))))) {
      return r;
    }
  }
  // 3. Specific model-token match (e.g. EXCAVATOR 330 -> ROBEX330)
  const tokens = hayFull.split(' ').filter((t) => t.length >= 4);
  for (const r of valid) {
    const tn = normTxt(r.type_norm || r.type_name);
    const rTokens = tn.split(' ').filter((t) => t.length >= 4);
    if (rTokens.length > 0 && rTokens.every((rt) => tokens.some((ht) => ht.includes(rt) || rt.includes(ht)))) {
      return r;
    }
  }
  return null;
}

/**
 * Resolve Unit Basis ('hr'|'km'), Consumption Rate, and Hire Rate (Dry & Wet) using 3-tier hierarchy.
 */
function resolveConsumptionAndHireRate({ asset, rateCard, stdRates, peerStats, rateMode = 'dry' }) {
  const effectiveType = String(asset?.type || rateCard?.category_name || '').trim();
  const stdRate = matchStandardFuelRate(stdRates, asset, rateCard);
  const peer = peerStats.get(normTxt(effectiveType)) || null;

  // 1. Determine unit basis ('hr' vs 'km')
  const fb = String(rateCard?.fuel_cons_basis || '').trim().toLowerCase();
  const rb = String(rateCard?.rate_basis || '').trim().toUpperCase();
  const mt = String(asset?.meter_type || '').trim().toUpperCase();
  const at = effectiveType.toLowerCase();

  let unitType = 'hr';
  if (fb.includes('km') || rb === 'KM') {
    unitType = 'km';
  } else if (fb.includes('hr') || rb === 'HOURLY') {
    unitType = 'hr';
  } else if (mt === 'KM' || mt === 'KMS') {
    unitType = 'km';
  } else if (mt === 'HR' || mt === 'HRS' || mt === 'HOURS') {
    unitType = 'hr';
  } else if (stdRate && String(stdRate.unit || '').toUpperCase().includes('KM')) {
    unitType = 'km';
  } else if (stdRate && String(stdRate.unit || '').toUpperCase().includes('HR')) {
    unitType = 'hr';
  } else if (peer) {
    unitType = peer.unit;
  } else if (/(cab|van|car|lorry|tipper|dump\s*truck|truck\s*mixer|boom\s*truck|bowser|pickup|jeep|crew|prime\s*mover|\bbed\b|bus)/i.test(at)
    && !/(pump\s*truck|concrete\s*pump|excavator|loader|grader|roller|dozer|backhoe|jcb|crane|forklift|generator|skid\s*steer)/i.test(at)) {
    unitType = 'km';
  }

  // 2. Consumption rate (3 Tiers: fleet_rental_rates -> standard_fuel_rates -> peer median -> engineering benchmark)
  let consRate = 0;
  let consSource = 'Unconfigured';
  let consIsFallback = false;
  const rcCons = num(rateCard?.fuel_cons_typ || rateCard?.fuel_cons_econ || rateCard?.fuel_cons_heavy);
  if (rcCons > 0) {
    // Handle L/100km conversion if ever encountered
    if (fb.includes('l/100')) {
      consRate = r2(100 / rcCons);
      unitType = 'km';
    } else {
      consRate = r2(rcCons);
    }
    consSource = 'Rate Card (fleet_rental_rates)';
  } else if (stdRate && num(stdRate.threshold_value) > 0) {
    const stdIsKm = String(stdRate.unit || '').toUpperCase().includes('KM');
    unitType = stdIsKm ? 'km' : 'hr';
    consRate = r2(num(stdRate.threshold_value));
    consSource = `Standard Rate (${stdRate.type_name})`;
  } else if (peer && peer.cons > 0) {
    unitType = peer.unit;
    consRate = r2(peer.cons);
    consSource = `Peer Median (${effectiveType}, n=${peer.sample_size})`;
    consIsFallback = true;
  } else {
    const bm = engineeringBenchmark(effectiveType, unitType);
    unitType = bm.unit;
    consRate = r2(bm.cons);
    consSource = bm.label;
    consIsFallback = true;
  }

  // 3. Hire Rate (3 Tiers: asset fleet_rental_rates -> peer median -> unconfigured 0)
  const c2r = (c) => r2(num(c) / 100);
  let dryRate = 0;
  let wetRate = 0;
  let hireSource = 'Unconfigured';
  let hireIsFallback = false;

  if (rateCard) {
    if (unitType === 'km') {
      dryRate = c2r(rateCard.km_dry_cents) || (rb === 'KM' ? c2r(rateCard.dry_rate_cents || rateCard.rate_cents) : 0);
      wetRate = c2r(rateCard.km_wet_cents) || (rb === 'KM' ? c2r(rateCard.wet_rate_cents || rateCard.rate_cents) : 0) || dryRate;
      if (!dryRate && wetRate > 0) dryRate = wetRate;
    } else {
      const dyDry = c2r(rateCard.dy_dry_cents);
      const dyWet = c2r(rateCard.dy_wet_cents);
      dryRate = c2r(rateCard.hr_dry_cents) || c2r(rateCard.dry_rate_cents) || (dyDry > 0 ? r2(dyDry / 8) : 0) || (rb !== 'KM' ? c2r(rateCard.rate_cents) : 0);
      wetRate = c2r(rateCard.hr_wet_cents) || c2r(rateCard.wet_rate_cents) || (dyWet > 0 ? r2(dyWet / 8) : 0) || dryRate;
      if (!dryRate && wetRate > 0) dryRate = wetRate;
    }
    if (dryRate > 0 || wetRate > 0) {
      hireSource = `Rate Card (${unitType === 'km' ? 'KM' : 'HR'})`;
    }
  }
  if (dryRate <= 0 && wetRate <= 0 && peer && (peer.dry > 0 || peer.wet > 0)) {
    dryRate = peer.dry || peer.wet;
    wetRate = peer.wet || peer.dry;
    hireSource = `Peer Median (${effectiveType}, n=${peer.sample_size})`;
    hireIsFallback = true;
  }

  const appliedMode = String(rateMode || 'dry').toLowerCase() === 'wet' ? 'WET' : 'DRY';
  const appliedRate = appliedMode === 'WET' ? (wetRate || dryRate) : (dryRate || wetRate);

  return {
    effective_type: effectiveType,
    unit_type: unitType,
    unit_label: unitType === 'km' ? 'km' : 'hrs',
    cons_rate: consRate,
    cons_unit: unitType === 'km' ? 'km/L' : 'L/hr',
    cons_source: consSource,
    cons_is_fallback: consIsFallback,
    dry_rate: dryRate,
    wet_rate: wetRate,
    applied_rate_mode: appliedMode,
    applied_hire_rate: appliedRate,
    hire_source: hireSource,
    hire_is_fallback: hireIsFallback,
    has_asset_rate_card: Boolean(rateCard),
    has_std_fuel_rate: Boolean(stdRate && num(stdRate.threshold_value) > 0),
    missing_type: !String(asset?.type || '').trim(),
  };
}

function fuelToUnits(litres, rateInfo) {
  const L = num(litres);
  if (!(L > 0) || !(rateInfo.cons_rate > 0)) return 0;
  return rateInfo.unit_type === 'km' ? r1(L * rateInfo.cons_rate) : r1(L / rateInfo.cons_rate);
}

/**
 * Compute outlier-guarded meter delta from numeric readings.
 */
function computeSafeMeterDelta(readings) {
  const valid = readings
    .map((x) => Number(x))
    .filter((v) => Number.isFinite(v) && v > 0 && v < 10000000);
  if (valid.length < 2) return { delta: 0, min: valid[0] || 0, max: valid[0] || 0, count: valid.length };
  const sorted = [...valid].sort((a, b) => a - b);
  const loIdx = sorted.length >= 6 ? Math.floor(sorted.length * 0.05) : 0;
  const hiIdx = sorted.length >= 6 ? Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1) : sorted.length - 1;
  const minVal = sorted[loIdx];
  const maxVal = sorted[hiIdx];
  const delta = Math.max(0, maxVal - minVal);
  if (delta > 250000) return { delta: 0, min: minVal, max: maxVal, count: valid.length };
  return { delta: r1(delta), min: r1(minVal), max: r1(maxVal), count: valid.length };
}

/**
 * Evaluate all bills & monthly fuel at (asset_id, month) grain:
 * - Protects Galagedara bills (FINAL + May-Nov DRAFT under gala_mode='protected', or FINAL-only under 'final_only')
 * - Always excludes VOID/VOIDED/CANCELLED bills (case-insensitive!)
 * - Rejects legacy non-Galagedara DRAFT bills and physics-violating non-Galagedara FINAL bills (e.g. ZB-1496 9,816 hrs/mo)
 * - Derives fuel-based units & revenue for non-Galagedara months (including Hybrid Galagedara off-month fuel)
 */
function evaluateMonthlyRevenue({
  assetLabel,
  assetId,
  assetType,
  billsForAsset,
  fuelByMonth,
  manualRevForAsset,
  rateInfo,
  galaMode = 'protected',
}) {
  const excludedBills = [];
  const physicsAnomalies = [];
  const galaMonthlyRows = [];
  const monthBreakdown = Array.from({ length: 12 }, (_, i) => ({
    month: i + 1,
    gala_revenue: 0,
    gala_grand_total: 0,
    gala_units: 0,
    gala_bill_count: 0,
    gala_statuses: [],
    confirmed_other_revenue: 0,
    confirmed_other_units: 0,
    confirmed_other_count: 0,
    fuel_litres: r2(num(fuelByMonth.get(i + 1)?.litres)),
    fuel_cost: r2(num(fuelByMonth.get(i + 1)?.cost)),
    fuel_slips: num(fuelByMonth.get(i + 1)?.slips),
    non_gala_fuel_litres: r2(num(fuelByMonth.get(i + 1)?.non_gala_litres)),
    derived_units: 0,
    derived_revenue: 0,
    manual_revenue: 0,
    source: 'None',
  }));

  // Track raw legacy DRAFT/VOID sums for before/after comparison on Sheet 5
  let legacyDraftRev = 0;
  let legacyVoidRev = 0;
  let rejectedFinalRev = 0;

  // Group bills by month
  const billsByMonth = new Map();
  for (const b of (billsForAsset || [])) {
    const mo = Math.max(1, Math.min(12, num(b.month) || 1));
    if (!billsByMonth.has(mo)) billsByMonth.set(mo, []);
    billsByMonth.get(mo).push(b);
  }

  for (let mo = 1; mo <= 12; mo++) {
    const slot = monthBreakdown[mo - 1];
    const moBills = billsByMonth.get(mo) || [];
    const moFuel = slot.fuel_litres;
    const moFuelUnits = fuelToUnits(moFuel, rateInfo);

    for (const b of moBills) {
      const st = String(b.status || '').trim().toUpperCase();
      const subRs = r2(num(b.sub_rs));
      const grandRs = r2(num(b.grand_rs));
      const units = r1(num(b.billed_units));
      const isGala = isGalagedaraProject(b.project_id, b.project_name);

      // 1. Always exclude VOID/VOIDED/CANCELLED
      if (isVoidStatus(st)) {
        legacyVoidRev = r2(legacyVoidRev + subRs);
        excludedBills.push({
          asset_id: assetId, vehicle: assetLabel, asset_type: assetType,
          month: mo, invoice_number: b.invoice_number || `Bill #${b.id}`,
          project_name: b.project_name || '', status: st, is_galagedara: isGala,
          billed_units: units, subtotal_rs: subRs, reason: 'Excluded: VOID/CANCELLED bill',
        });
        continue;
      }

      // 2. Galagedara bills
      if (isGala) {
        const allowGala = isConfirmedStatus(st) || (galaMode !== 'final_only' && st === 'DRAFT' && mo >= 5);
        if (allowGala) {
          const tag = isConfirmedStatus(st) ? st : 'GALA_DRAFT';
          slot.gala_revenue = r2(slot.gala_revenue + subRs);
          slot.gala_grand_total = r2(slot.gala_grand_total + grandRs);
          slot.gala_units = r1(slot.gala_units + units);
          slot.gala_bill_count += 1;
          slot.gala_statuses.push(tag);
          galaMonthlyRows.push({
            asset_id: assetId, vehicle: assetLabel, asset_type: assetType,
            month: mo, month_short: MONTHS_SHORT[mo],
            invoice_number: b.invoice_number || `Bill #${b.id}`,
            project_name: b.project_name || 'CEP-03 F (Galagedara)',
            status_tag: tag, raw_status: st,
            rate_basis: b.rate_basis || rateInfo.unit_label,
            billed_units: units, subtotal_rs: subRs, grand_total_rs: grandRs,
            month_fuel_litres: moFuel,
          });
        } else {
          legacyDraftRev = r2(legacyDraftRev + subRs);
          excludedBills.push({
            asset_id: assetId, vehicle: assetLabel, asset_type: assetType,
            month: mo, invoice_number: b.invoice_number || `Bill #${b.id}`,
            project_name: b.project_name || '', status: st, is_galagedara: true,
            billed_units: units, subtotal_rs: subRs,
            reason: galaMode === 'final_only' ? 'Excluded: Galagedara DRAFT (final_only mode)' : 'Excluded: Pre-May Galagedara DRAFT',
          });
        }
        continue;
      }

      // 3. Non-Galagedara DRAFT bills -> always excluded (legacy auto-drafts)
      if (!isConfirmedStatus(st)) {
        legacyDraftRev = r2(legacyDraftRev + subRs);
        excludedBills.push({
          asset_id: assetId, vehicle: assetLabel, asset_type: assetType,
          month: mo, invoice_number: b.invoice_number || `Bill #${b.id}`,
          project_name: b.project_name || '', status: st || 'DRAFT', is_galagedara: false,
          billed_units: units, subtotal_rs: subRs,
          reason: 'Excluded: Non-Galagedara unfinalized DRAFT bill',
        });
        continue;
      }

      // 4. Non-Galagedara CONFIRMED/FINAL bill -> Physics Guard Check!
      const isBillKm = String(b.rate_basis || '').toLowerCase().includes('km') || rateInfo.unit_type === 'km';
      const maxMonthlyUnits = isBillKm ? 18000 : 600; // A month has 744 calendar hrs max; >600 working hrs/mo is impossible
      let rejectReason = null;
      if (units > maxMonthlyUnits) {
        rejectReason = `Impossible monthly units (${units} ${isBillKm ? 'km' : 'hrs'} > ${maxMonthlyUnits}/mo cap — likely odometer-as-hours)`;
      } else if (!isBillKm && moFuel > 0 && units > Math.max(moFuelUnits * 4.5, 400)) {
        rejectReason = `Billed ${units} hrs vs ${moFuel} L fuel (~${moFuelUnits} hrs implied — >4.5x physics ceiling)`;
      } else if (subRs > 0 && moFuel > 0 && rateInfo.applied_hire_rate > 0) {
        const expectedMaxRev = Math.max(moFuelUnits * Math.max(rateInfo.wet_rate, rateInfo.dry_rate, rateInfo.applied_hire_rate) * 4.5, 2500000);
        if (subRs > expectedMaxRev && units > 500) {
          rejectReason = `Billed Rs ${subRs.toLocaleString()} exceeds fuel-physics ceiling for ${moFuel} L`;
        }
      }

      if (rejectReason) {
        rejectedFinalRev = r2(rejectedFinalRev + subRs);
        excludedBills.push({
          asset_id: assetId, vehicle: assetLabel, asset_type: assetType,
          month: mo, invoice_number: b.invoice_number || `Bill #${b.id}`,
          project_name: b.project_name || '', status: st, is_galagedara: false,
          billed_units: units, subtotal_rs: subRs,
          reason: `PHYSICS REJECTED: ${rejectReason}`,
        });
        physicsAnomalies.push({
          asset_id: assetId, vehicle: assetLabel, asset_type: assetType,
          anomaly_type: 'REJECTED_FINAL_BILL',
          month: mo,
          raw_value: `${units} ${isBillKm ? 'km' : 'hrs'} / Rs ${subRs}`,
          fuel_litres: moFuel,
          physics_expected: `${moFuelUnits} ${rateInfo.unit_label}`,
          detail: `${b.invoice_number || `Bill #${b.id}`}: ${rejectReason}`,
        });
      } else {
        slot.confirmed_other_revenue = r2(slot.confirmed_other_revenue + subRs);
        slot.confirmed_other_units = r1(slot.confirmed_other_units + units);
        slot.confirmed_other_count += 1;
      }
    }

    // 5. Fuel-Derived Revenue for months NOT covered by Galagedara or Confirmed Non-Galagedara bills
    if (slot.gala_bill_count > 0) {
      slot.source = slot.gala_statuses.every((x) => x !== 'GALA_DRAFT') ? 'Galagedara FINAL' : 'Galagedara Protected';
    } else if (slot.confirmed_other_count > 0) {
      slot.source = 'Confirmed Non-Gala Bill';
    } else if (moFuel > 0) {
      const derUnits = fuelToUnits(moFuel, rateInfo);
      const derRev = rateInfo.applied_hire_rate > 0 ? r2(derUnits * rateInfo.applied_hire_rate) : 0;
      slot.derived_units = derUnits;
      slot.derived_revenue = derRev;
      slot.source = derRev > 0 ? 'Fuel-Derived' : 'Fuel Only (No Hire Rate)';
    }
  }

  // Add manual hiring revenue rows
  for (const mr of (manualRevForAsset || [])) {
    const dt = String(mr.date || (mr.month ? `${mr.month}-01` : ''));
    const mo = Math.max(1, Math.min(12, Number(dt.slice(5, 7)) || 1));
    monthBreakdown[mo - 1].manual_revenue = r2(monthBreakdown[mo - 1].manual_revenue + num(mr.revenue));
  }

  const galaRevenue = r2(monthBreakdown.reduce((s, m) => s + m.gala_revenue, 0));
  const galaGrandTotal = r2(monthBreakdown.reduce((s, m) => s + m.gala_grand_total, 0));
  const galaUnits = r1(monthBreakdown.reduce((s, m) => s + m.gala_units, 0));
  const galaBillCount = monthBreakdown.reduce((s, m) => s + m.gala_bill_count, 0);
  const galaMonths = monthBreakdown.filter((m) => m.gala_bill_count > 0).map((m) => m.month);
  const galaFinalMonths = monthBreakdown.filter((m) => m.gala_statuses.some((x) => x !== 'GALA_DRAFT')).map((m) => m.month);
  const galaDraftMonths = monthBreakdown.filter((m) => m.gala_statuses.includes('GALA_DRAFT')).map((m) => m.month);

  const confirmedOtherRevenue = r2(monthBreakdown.reduce((s, m) => s + m.confirmed_other_revenue + m.manual_revenue, 0));
  const confirmedOtherUnits = r1(monthBreakdown.reduce((s, m) => s + m.confirmed_other_units, 0));
  const confirmedOtherCount = monthBreakdown.reduce((s, m) => s + m.confirmed_other_count, 0) + (manualRevForAsset?.length || 0);

  const fuelDerivedRevenue = r2(monthBreakdown.reduce((s, m) => s + m.derived_revenue, 0));
  const fuelDerivedUnits = r1(monthBreakdown.reduce((s, m) => s + m.derived_units, 0));
  const nonGalaFuelLitres = r2(monthBreakdown.filter((m) => m.gala_bill_count === 0).reduce((s, m) => s + m.fuel_litres, 0));
  const galaFuelLitres = r2(monthBreakdown.filter((m) => m.gala_bill_count > 0).reduce((s, m) => s + m.fuel_litres, 0));

  const totalRevenue = r2(galaRevenue + confirmedOtherRevenue + fuelDerivedRevenue);
  const totalValidatedBillUnits = r1(galaUnits + confirmedOtherUnits);
  const hybridTotalUnits = r1(galaUnits + confirmedOtherUnits + fuelDerivedUnits);

  let revenueRegime = 'NO_REVENUE';
  if (galaBillCount > 0 && fuelDerivedRevenue > 0) revenueRegime = 'HYBRID_GALA_PLUS_FUEL';
  else if (galaBillCount > 0 && confirmedOtherRevenue > 0) revenueRegime = 'HYBRID_GALA_PLUS_BILLS';
  else if (galaBillCount > 0) revenueRegime = 'GALAGEDARA_ONLY';
  else if (confirmedOtherRevenue > 0 && fuelDerivedRevenue > 0) revenueRegime = 'BILLS_PLUS_FUEL';
  else if (confirmedOtherRevenue > 0) revenueRegime = 'CONFIRMED_BILLS';
  else if (fuelDerivedRevenue > 0) revenueRegime = 'FUEL_DERIVED';
  else if (nonGalaFuelLitres > 0) revenueRegime = 'UNPRICED_FUEL';

  return {
    total_revenue: totalRevenue,
    gala_revenue: galaRevenue,
    gala_grand_total: galaGrandTotal,
    gala_units: galaUnits,
    gala_bill_count: galaBillCount,
    gala_months: galaMonths,
    gala_final_months: galaFinalMonths,
    gala_draft_months: galaDraftMonths,
    gala_fuel_litres: galaFuelLitres,
    non_gala_fuel_litres: nonGalaFuelLitres,
    confirmed_other_revenue: confirmedOtherRevenue,
    confirmed_other_units: confirmedOtherUnits,
    confirmed_other_count: confirmedOtherCount,
    fuel_derived_revenue: fuelDerivedRevenue,
    fuel_derived_units: fuelDerivedUnits,
    total_validated_bill_units: totalValidatedBillUnits,
    hybrid_total_units: hybridTotalUnits,
    bill_count: galaBillCount + confirmedOtherCount,
    revenue_regime: revenueRegime,
    legacy_draft_revenue: legacyDraftRev,
    legacy_void_revenue: legacyVoidRev,
    rejected_final_revenue: rejectedFinalRev,
    month_breakdown: monthBreakdown,
    gala_monthly_rows: galaMonthlyRows,
    excluded_bills: excludedBills,
    physics_anomalies: physicsAnomalies,
  };
}

/**
 * Resolve 4-Tier Working Units (Hours or KM) WITH Fuel-Physics Plausibility Guard.
 * Rejects tiny incomplete running charts (e.g. HEX-37 0.4 hrs on 11,562 L) and impossible spikes
 * (e.g. ZB-1496 10,076.7 hrs on 4,392 L).
 */
function resolveWorkingUnitsAndFuel({
  rateInfo,
  rcUnits,
  billUnits,
  hybridUnits,
  meterDelta,
  fuelLitres,
  hasGalaBills = false,
}) {
  const unitType = rateInfo.unit_type;
  const stdRate = num(rateInfo.cons_rate);
  const fuelEstUnits = fuelToUnits(fuelLitres, rateInfo);

  // Fuel-physics plausibility band when fuel >= 50 L
  const hasPhysicsBand = fuelLitres >= 50 && fuelEstUnits > 0;
  const minPlausible = hasPhysicsBand ? r1(fuelEstUnits * 0.25) : 0;
  const maxAnnualCap = unitType === 'km' ? 200000 : 5000;
  const maxPlausible = hasPhysicsBand ? r1(Math.min(fuelEstUnits * 3.0, maxAnnualCap)) : maxAnnualCap;

  const isPlausible = (val) => {
    if (!(val > 0)) return false;
    if (val > maxAnnualCap) return false;
    if (!hasPhysicsBand) return true;
    return val >= minPlausible && val <= maxPlausible;
  };

  const guardNotes = [];
  let workedUnits = 0;
  let workedSource = 'No Data';
  let physicsFlag = 'OK';

  // Tier 1: Running Chart (must pass physics guard!)
  if (rcUnits > 0) {
    if (isPlausible(rcUnits)) {
      workedUnits = r1(rcUnits);
      workedSource = 'Tier 1: Running Chart';
    } else {
      guardNotes.push(`Tier 1 Running Chart (${r1(rcUnits)} ${rateInfo.unit_label}) rejected vs fuel physics [${minPlausible}–${maxPlausible}]`);
    }
  }

  // Tier 2: Hybrid / Validated Hire Bills (Galagedara + Confirmed + Off-Month Fuel Derived)
  if (workedUnits <= 0 && hybridUnits > 0) {
    if (isPlausible(hybridUnits) || (hasGalaBills && !hasPhysicsBand)) {
      workedUnits = r1(hybridUnits);
      workedSource = hasGalaBills && hybridUnits > billUnits
        ? 'Tier 2: Hybrid (Galagedara + Fuel-Derived)'
        : (billUnits > 0 ? 'Tier 2: Validated Hire Bills' : `Tier 4: Fuel-Physics (${rateInfo.cons_source})`);
    } else {
      guardNotes.push(`Tier 2 Bill/Hybrid (${r1(hybridUnits)} ${rateInfo.unit_label}) outside fuel physics [${minPlausible}–${maxPlausible}]`);
    }
  }

  // Tier 3: Outlier-Guarded Meter Trail Delta
  if (workedUnits <= 0 && meterDelta > 0) {
    if (isPlausible(meterDelta)) {
      workedUnits = r1(meterDelta);
      workedSource = 'Tier 3: Meter Trail Delta';
    } else {
      guardNotes.push(`Tier 3 Meter Delta (${r1(meterDelta)} ${rateInfo.unit_label}) outside fuel physics [${minPlausible}–${maxPlausible}]`);
    }
  }

  // Tier 4: Fuel-Physics Baseline (Authoritative Guard Fallback)
  if (workedUnits <= 0 && fuelEstUnits > 0) {
    workedUnits = fuelEstUnits;
    workedSource = guardNotes.length > 0
      ? `Tier 4: Fuel-Physics Override (${rateInfo.cons_source})`
      : `Tier 4: Fuel-Derived (${rateInfo.cons_source})`;
    if (guardNotes.length > 0) physicsFlag = 'GUARD_OVERRIDE';
  } else if (guardNotes.length > 0) {
    physicsFlag = 'TIER_REJECTED_FALLBACK';
  }

  // Actual fuel consumption rate & excess fuel variance
  let actualFuelRate = 0;
  let excessFuelLitres = 0;
  if (workedUnits > 0 && fuelLitres > 0) {
    if (unitType === 'km') {
      actualFuelRate = r2(workedUnits / fuelLitres); // km/L
      if (stdRate > 0) {
        const expectedLitres = workedUnits / stdRate;
        excessFuelLitres = r1(fuelLitres - expectedLitres);
      }
    } else {
      actualFuelRate = r2(fuelLitres / workedUnits); // L/hr
      if (stdRate > 0) {
        const expectedLitres = workedUnits * stdRate;
        excessFuelLitres = r1(fuelLitres - expectedLitres);
      }
    }
  }

  return {
    unit_type: unitType,
    unit_label: rateInfo.unit_label,
    worked_units: workedUnits,
    worked_source: workedSource,
    physics_flag: physicsFlag,
    guard_notes: guardNotes,
    plausible_min: minPlausible,
    plausible_max: maxPlausible,
    tiers: {
      running_chart: r1(rcUnits),
      hire_bill: r1(billUnits),
      hybrid_bill_plus_fuel: r1(hybridUnits),
      meter_delta: r1(meterDelta),
      fuel_estimated: r1(fuelEstUnits),
    },
    fuel_rate_actual: actualFuelRate,
    fuel_rate_std: r2(stdRate),
    fuel_rate_unit: rateInfo.cons_unit,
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
 * 1. Fleet-Wide All-Vehicles Annual Master Ranking (8-Sheet Audit-Grade Engine).
 */
async function buildFleetVehiclesAnnualPg(req, year, options = {}) {
  const yr = Number(year) || new Date().getFullYear();
  const yrStr = String(yr);
  const galaMode = String(options.gala_mode || 'protected').toLowerCase() === 'final_only' ? 'final_only' : 'protected';
  const rateMode = String(options.rate_mode || 'dry').toLowerCase() === 'wet' ? 'wet' : 'dry';
  const includeDirectParts = String(options.include_direct_parts || '0') === '1' || options.include_direct_parts === true;

  const ws = await workshopDb(req.user);
  const core = coreDb();
  const s = ws.schema;

  const [
    assetsRaw,
    ratesRaw,
    stdRatesRaw,
    billsRaw,
    manualRevRaw,
    repairsRaw,
    nonRepairJobsRaw,
    servicesRaw,
    voidedServicesRaw,
    directOilRaw,
    directGenRaw,
    tbRaw,
    directPartsRaw,
    fuelMonthlyRaw,
    unlinkedFuelRaw,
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
    safeAll(core, `
      SELECT DISTINCT ON (asset_id)
             asset_id, category_name, equip_type, rate_basis, default_basis,
             rate_cents, dry_rate_cents, wet_rate_cents, fully_wet_rate_cents,
             hr_dry_cents, hr_wet_cents, hr_fw_cents,
             dy_dry_cents, dy_wet_cents, dy_fw_cents,
             km_dry_cents, km_wet_cents, km_fw_cents,
             fuel_cons_econ, fuel_cons_typ, fuel_cons_heavy, fuel_cons_basis
        FROM core.fleet_rental_rates
       WHERE asset_id IS NOT NULL
       ORDER BY asset_id, updated_at DESC NULLS LAST, id DESC
    `),
    safeAll(core, `
      SELECT id, fleet_kind, type_name, type_norm, rule_operator, threshold_value, unit, active
        FROM core.standard_fuel_rates
       WHERE COALESCE(active, TRUE) = TRUE
       ORDER BY fleet_kind, type_name
    `),
    // Individual bill rows at month grain (all statuses so VOID/DRAFT/REJECTED are audited on Sheet 7!)
    safeAll(ws, `
      SELECT id, invoice_number, asset_id, month, project_id, project_name,
             billing_mode, rate_basis, status, derived_from_fuel,
             COALESCE(opening_meter, 0)::double precision AS opening_meter,
             COALESCE(closing_meter, 0)::double precision AS closing_meter,
             COALESCE(NULLIF(actual_units, 0), billable_units, GREATEST(0, COALESCE(closing_meter,0) - COALESCE(opening_meter,0)), 0)::double precision AS billed_units,
             ROUND(COALESCE(subtotal_cents, rental_amount_cents, 0) / 100.0, 2)::double precision AS sub_rs,
             ROUND(COALESCE(grand_total_cents, subtotal_cents, rental_amount_cents, 0) / 100.0, 2)::double precision AS grand_rs,
             COALESCE(breakdown_days, 0)::int AS breakdown_days
        FROM core.fleet_bills
       WHERE year = ? AND asset_id IS NOT NULL
       ORDER BY asset_id, month, id
    `, [yr]),
    safeAll(ws, `
      SELECT id, asset_id, CAST(date AS TEXT) AS date, month, hire_type, quantity, hire_rate,
             COALESCE(total_revenue, 0)::double precision AS revenue, invoice_no
        FROM core.vehicle_hiring_revenue
       WHERE asset_id IS NOT NULL AND LEFT(COALESCE(CAST(date AS TEXT), month, ''), 4) = ?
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
         AND UPPER(COALESCE(j.status, '')) <> 'REJECTED'
         AND LEFT(COALESCE(CAST(j.completed_at AS TEXT), CAST(j.requested_at AS TEXT), CAST(j.created_at AS TEXT), ''), 4) = ?
       GROUP BY j.asset_id
    `, [yrStr]),
    // Adjacent reconciliation: non-repair job_cards (fabrication/bodywork)
    safeAll(ws, `
      SELECT j.asset_id,
             COUNT(*)::int AS cnt,
             ROUND(SUM(
               COALESCE(j.material_cost, 0) + COALESCE(j.oil_cost, 0) + COALESCE(j.general_cost, 0) +
               COALESCE(j.external_cost, 0) + COALESCE(j.other_cost, 0) +
               COALESCE((SELECT SUM(jl.amount) FROM ${s}.job_labour jl WHERE jl.job_id = j.id), COALESCE(j.labour_cost, 0))
             )::numeric, 2)::double precision AS cost
        FROM ${s}.job_cards j
       WHERE j.asset_id IS NOT NULL
         AND COALESCE(j.type, 'repair') <> 'repair'
         AND UPPER(COALESCE(j.status, '')) <> 'REJECTED'
         AND LEFT(COALESCE(CAST(j.completed_at AS TEXT), CAST(j.requested_at AS TEXT), CAST(j.created_at AS TEXT), ''), 4) = ?
       GROUP BY j.asset_id
    `, [yrStr]),
    // Case-insensitive void filter on service_jobs!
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
         AND UPPER(COALESCE(sj.status, 'ACTIVE')) NOT IN ('VOID','VOIDED','CANCELLED')
         AND LEFT(CAST(sj.service_date AS TEXT), 4) = ?
       GROUP BY sj.asset_id
    `, [yrStr]),
    // Audit check: voided services excluded cleanly
    safeGet(ws, `
      SELECT COUNT(*)::int AS cnt,
             ROUND(COALESCE(SUM(
               COALESCE((SELECT SUM(COALESCE(sf.qty,1) * COALESCE(sf.price,0)) FROM ${s}.service_filters sf WHERE sf.service_id = sj.id), 0) +
               COALESCE((SELECT SUM(COALESCE(so.price,0)) FROM ${s}.service_oils so WHERE so.service_id = sj.id), 0) +
               COALESCE((SELECT SUM(COALESCE(sp.amount, COALESCE(sp.qty,0)*COALESCE(sp.rate,0))) FROM ${s}.service_parts sp WHERE sp.service_id = sj.id), 0) +
               COALESCE(sj.labour_charge, 0) + COALESCE(sj.sundry_amount, 0) + COALESCE(sj.external_service_charge, 0)
             ), 0)::numeric, 2)::double precision AS cost
        FROM ${s}.service_jobs sj
       WHERE sj.asset_id IS NOT NULL
         AND UPPER(COALESCE(sj.status, 'ACTIVE')) IN ('VOID','VOIDED','CANCELLED')
         AND LEFT(CAST(sj.service_date AS TEXT), 4) = ?
    `, [yrStr], { cnt: 0, cost: 0 }),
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
    // Adjacent reconciliation: unlinked direct store parts (cw.issues where job_id IS NULL AND service_id IS NULL)
    safeAll(ws, `
      SELECT asset_id,
             COUNT(*)::int AS cnt,
             ROUND(COALESCE(SUM(COALESCE(qty, 0) * COALESCE(unit_price, 0)), 0)::numeric, 2)::double precision AS cost
        FROM ${s}.issues
       WHERE asset_id IS NOT NULL
         AND COALESCE(voided, FALSE) = FALSE
         AND job_id IS NULL AND service_id IS NULL
         AND LEFT(COALESCE(CAST(issue_date AS TEXT), CAST(created_at AS TEXT), ''), 4) = ?
       GROUP BY asset_id
    `, [yrStr]),
    // Fuel issues at (asset_id, month) grain from canonical core.fuel_issues
    safeAll(ws, `
      SELECT f.asset_id,
             EXTRACT(MONTH FROM CAST(f.issue_date AS DATE))::int AS mo,
             COUNT(*)::int AS slips,
             ROUND(SUM(COALESCE(f.litres, 0))::numeric, 2)::double precision AS litres,
             ROUND(SUM(COALESCE(f.total_price, COALESCE(f.total_cost_cents, 0) / 100.0, 0))::numeric, 2)::double precision AS cost,
             ROUND(SUM(CASE WHEN COALESCE(f.project_id, -1) NOT IN (12, 38) AND COALESCE(p.name, '') !~* 'galagedara|cep-03\\s*f' THEN COALESCE(f.litres, 0) ELSE 0 END)::numeric, 2)::double precision AS non_gala_litres
        FROM core.fuel_issues f
        LEFT JOIN core.projects p ON p.id = f.project_id
       WHERE f.asset_id IS NOT NULL
         AND COALESCE(f.is_voided, FALSE) = FALSE
         AND COALESCE(f.voided, FALSE) = FALSE
         AND LEFT(CAST(f.issue_date AS TEXT), 4) = ?
       GROUP BY f.asset_id, EXTRACT(MONTH FROM CAST(f.issue_date AS DATE))::int
    `, [yrStr]),
    // Fuel conservation check: slips with NULL asset_id
    safeGet(ws, `
      SELECT COUNT(*)::int AS slips,
             ROUND(COALESCE(SUM(COALESCE(litres, 0)), 0)::numeric, 2)::double precision AS litres,
             ROUND(COALESCE(SUM(COALESCE(total_price, COALESCE(total_cost_cents, 0) / 100.0, 0)), 0)::numeric, 2)::double precision AS cost
        FROM core.fuel_issues
       WHERE asset_id IS NULL
         AND COALESCE(is_voided, FALSE) = FALSE
         AND COALESCE(voided, FALSE) = FALSE
         AND LEFT(CAST(issue_date AS TEXT), 4) = ?
    `, [yrStr], { slips: 0, litres: 0, cost: 0 }),
    safeAll(ws, `
      SELECT asset_id,
             COUNT(*)::int AS rc_rows,
             ROUND(SUM(COALESCE(corrected_worked_units, worked_units, corrected_clock_hours, clock_hours, 0))::numeric, 1)::double precision AS rc_units
        FROM core.running_chart_entries
       WHERE asset_id IS NOT NULL AND LEFT(COALESCE(CAST(entry_date AS TEXT), year_month, ''), 4) = ?
       GROUP BY asset_id
    `, [yrStr]),
    safeAll(ws, `
      SELECT asset_id, ARRAY_AGG(mval ORDER BY mdt) AS readings
        FROM (
          SELECT asset_id, CAST(reading_date AS TEXT) AS mdt, meter_reading::double precision AS mval
            FROM core.fuel_meter_readings
           WHERE asset_id IS NOT NULL AND meter_reading > 0 AND LEFT(CAST(reading_date AS TEXT), 4) = ?
          UNION ALL
          SELECT asset_id, CAST(issue_date AS TEXT), meter_reading::double precision
            FROM core.fuel_issues
           WHERE asset_id IS NOT NULL AND meter_reading > 0 AND COALESCE(is_voided, FALSE) = FALSE AND COALESCE(voided, FALSE) = FALSE AND LEFT(CAST(issue_date AS TEXT), 4) = ?
          UNION ALL
          SELECT asset_id, CAST(reading_date AS TEXT), reading::double precision
            FROM core.meter_readings
           WHERE asset_id IS NOT NULL AND reading > 0 AND LEFT(CAST(reading_date AS TEXT), 4) = ?
        ) u
       GROUP BY asset_id
    `, [yrStr, yrStr, yrStr]),
  ]);

  const toMap = (rows) => new Map(rows.map((r) => [Number(r.asset_id), r]));
  const rateMap = toMap(ratesRaw);
  const repMap = toMap(repairsRaw);
  const nonRepMap = toMap(nonRepairJobsRaw);
  const svcMap = toMap(servicesRaw);
  const oilMap = toMap(directOilRaw);
  const genMap = toMap(directGenRaw);
  const tbMap = toMap(tbRaw);
  const dirPartsMap = toMap(directPartsRaw);
  const rcMap = toMap(rcRaw);
  const meterMap = toMap(metersRaw);

  // Group bills, manual revenue, and monthly fuel by asset_id
  const billsByAsset = new Map();
  for (const b of billsRaw) {
    const aid = Number(b.asset_id);
    if (!billsByAsset.has(aid)) billsByAsset.set(aid, []);
    billsByAsset.get(aid).push(b);
  }
  const manRevByAsset = new Map();
  for (const mr of manualRevRaw) {
    const aid = Number(mr.asset_id);
    if (!manRevByAsset.has(aid)) manRevByAsset.set(aid, []);
    manRevByAsset.get(aid).push(mr);
  }
  const fuelByAssetMonth = new Map();
  for (const f of fuelMonthlyRaw) {
    const aid = Number(f.asset_id);
    if (!fuelByAssetMonth.has(aid)) fuelByAssetMonth.set(aid, new Map());
    fuelByAssetMonth.get(aid).set(num(f.mo), {
      slips: num(f.slips),
      litres: r2(num(f.litres)),
      cost: r2(num(f.cost)),
      non_gala_litres: r2(num(f.non_gala_litres)),
    });
  }

  const peerStats = buildPeerRateStats(assetsRaw, rateMap);
  const stdRateDefects = stdRatesRaw
    .filter((r) => !(num(r.threshold_value) > 0) || !normCompact(r.type_norm || r.type_name))
    .map((r) => ({ id: r.id, fleet_kind: r.fleet_kind, type_name: r.type_name, threshold_value: r.threshold_value, unit: r.unit, defect: 'Missing/zero threshold_value or blank type_norm' }));

  const vehicles = [];
  const excludedNonFleet = [];
  const allExcludedBills = [];
  const allPhysicsAnomalies = [];
  const galagedaraHybridRows = [];
  const nonGalagedaraDerivedRows = [];
  const rateGapRows = [];

  for (const a of assetsRaw) {
    const id = Number(a.id);
    const vehicleLabel = a.registration || a.code || a.ec_code || `Asset #${id}`;
    const rateCard = rateMap.get(id) || null;
    const assetBills = billsByAsset.get(id) || [];
    const assetManRev = manRevByAsset.get(id) || [];
    const moFuelMap = fuelByAssetMonth.get(id) || new Map();

    const rp = repMap.get(id);
    const nrp = nonRepMap.get(id);
    const sv = svcMap.get(id);
    const ol = oilMap.get(id);
    const gn = genMap.get(id);
    const tb = tbMap.get(id);
    const dp = dirPartsMap.get(id);
    const rc = rcMap.get(id);
    const mt = meterMap.get(id);

    const repairCost = r2(num(rp?.repair_cost));
    const serviceCost = r2(num(sv?.service_cost));
    const directOilCost = r2(num(ol?.direct_oil_cost));
    const directGenCost = r2(num(gn?.direct_gen_cost));
    const batteryCost = r2(num(tb?.battery_cost));
    const tyreCost = r2(num(tb?.tyre_cost));
    const tyreBatteryCost = r2(batteryCost + tyreCost);
    const directPartsCost = r2(num(dp?.cost));
    const directPartsCnt = num(dp?.cnt);
    const nonRepairJobCost = r2(num(nrp?.cost));
    const nonRepairJobCnt = num(nrp?.cnt);

    const maintBase6 = r2(repairCost + serviceCost + directOilCost + directGenCost + batteryCost + tyreCost);
    const maintCost = includeDirectParts ? r2(maintBase6 + directPartsCost) : maintBase6;

    let fuelLitres = 0;
    let fuelCost = 0;
    let fuelSlips = 0;
    for (const mf of moFuelMap.values()) {
      fuelLitres = r2(fuelLitres + mf.litres);
      fuelCost = r2(fuelCost + mf.cost);
      fuelSlips += mf.slips;
    }

    const hasAnyActivity = assetBills.length > 0 || assetManRev.length > 0 || maintBase6 > 0 || directPartsCost > 0
      || fuelSlips > 0 || fuelLitres !== 0 || num(rp?.repair_count) > 0 || num(sv?.service_count) > 0;
    if (!hasAnyActivity) continue;

    // Check whether this asset has any non-VOID Galagedara bill
    const hasGalaBill = assetBills.some((b) => !isVoidStatus(b.status) && isGalagedaraProject(b.project_id, b.project_name));
    const nonFleetReason = classifyNonFleetAccount(a, Boolean(rateCard), hasGalaBill);

    // Rate & Consumption Resolution
    const rateInfo = resolveConsumptionAndHireRate({ asset: a, rateCard, stdRates: stdRatesRaw, peerStats, rateMode });

    // Segregate Non-Own / Site / Fuel-Transfer / Subcontractor / Hired accounts into Sheet 7!
    if (nonFleetReason) {
      // Log any bills attached to non-fleet accounts
      for (const b of assetBills) {
        allExcludedBills.push({
          asset_id: id, vehicle: vehicleLabel, asset_type: a.type || '',
          month: num(b.month), invoice_number: b.invoice_number || `Bill #${b.id}`,
          project_name: b.project_name || '', status: String(b.status || '').toUpperCase(),
          is_galagedara: isGalagedaraProject(b.project_id, b.project_name),
          billed_units: r1(num(b.billed_units)), subtotal_rs: r2(num(b.sub_rs)),
          reason: `Segregated Non-Fleet Account (${nonFleetReason})`,
        });
      }
      excludedNonFleet.push({
        asset_id: id,
        vehicle: vehicleLabel,
        asset_type: a.type || '(blank)',
        ownership: a.ownership || '',
        project: a.project_name || '',
        category_reason: nonFleetReason,
        fuel_slips: fuelSlips,
        fuel_litres: fuelLitres,
        fuel_cost: fuelCost,
        repair_cost: repairCost,
        service_cost: serviceCost,
        direct_oil_cost: directOilCost,
        direct_general_cost: directGenCost,
        tyre_battery_cost: tyreBatteryCost,
        maintenance_cost: maintCost,
        direct_parts_cost: directPartsCost,
        total_cost: r2(maintCost + fuelCost),
      });
      continue;
    }

    // Evaluate month-grain revenue (Galagedara + Confirmed Non-Gala + Fuel-Derived)
    const revEval = evaluateMonthlyRevenue({
      assetLabel: vehicleLabel,
      assetId: id,
      assetType: rateInfo.effective_type,
      billsForAsset: assetBills,
      fuelByMonth: moFuelMap,
      manualRevForAsset: assetManRev,
      rateInfo,
      galaMode,
    });

    allExcludedBills.push(...revEval.excluded_bills);
    allPhysicsAnomalies.push(...revEval.physics_anomalies);

    const revenue = revEval.total_revenue;
    const totalCost = r2(maintCost + fuelCost);

    const mDelta = computeSafeMeterDelta(mt?.readings || []).delta;
    const work = resolveWorkingUnitsAndFuel({
      rateInfo,
      rcUnits: num(rc?.rc_units),
      billUnits: revEval.total_validated_bill_units,
      hybridUnits: revEval.hybrid_total_units,
      meterDelta: mDelta,
      fuelLitres,
      hasGalaBills: revEval.gala_bill_count > 0,
    });

    if (work.guard_notes.length > 0) {
      allPhysicsAnomalies.push({
        asset_id: id,
        vehicle: vehicleLabel,
        asset_type: rateInfo.effective_type,
        anomaly_type: work.physics_flag,
        month: 0,
        raw_value: work.guard_notes.join('; '),
        fuel_litres: fuelLitres,
        physics_expected: `${work.tiers.fuel_estimated} ${work.unit_label} (${rateInfo.cons_rate} ${rateInfo.cons_unit})`,
        detail: `Resolved to ${work.worked_units} ${work.unit_label} via ${work.worked_source}`,
      });
    }

    const combinedGuardNotes = [
      ...revEval.physics_anomalies.map((a) => `Month ${a.month} bill rejected: ${a.detail}`),
      ...work.guard_notes,
    ];
    const combinedPhysicsFlag = work.physics_flag !== 'OK'
      ? work.physics_flag
      : (revEval.physics_anomalies.length > 0 ? 'REJECTED_FINAL_BILL' : 'OK');

    const netProfit = r2(revenue - totalCost);
    const netProfitExclFuel = r2(revenue - maintCost);
    const marginPct = revenue > 0 ? r2((netProfit / revenue) * 100) : 0;
    const wu = work.worked_units;
    const repCnt = num(rp?.repair_count);
    const svcCnt = num(sv?.service_count);
    const totalBreakdownDays = assetBills.filter((b) => !isVoidStatus(b.status)).reduce((acc, b) => acc + num(b.breakdown_days), 0);

    const vehObj = {
      asset_id: id,
      vehicle: vehicleLabel,
      registration: a.registration || '',
      code: a.code || '',
      ec_code: a.ec_code || '',
      asset_type: rateInfo.effective_type || '',
      raw_asset_type: a.type || '',
      brand: a.brand || '',
      model_no: a.model_no || '',
      project: a.project_name || '',
      // Revenue splits
      gala_revenue: revEval.gala_revenue,
      confirmed_other_revenue: revEval.confirmed_other_revenue,
      fuel_derived_revenue: revEval.fuel_derived_revenue,
      revenue,
      revenue_regime: revEval.revenue_regime,
      bill_count: revEval.bill_count,
      gala_bill_count: revEval.gala_bill_count,
      // Maintenance 6 buckets + adjacent reconciliation
      repair_count: repCnt,
      repair_closed: num(rp?.closed_count),
      repair_open_wip: num(rp?.open_wip_count),
      repair_cost: repairCost,
      downtime_days: r1(num(rp?.downtime_days) + totalBreakdownDays),
      service_count: svcCnt,
      service_cost: serviceCost,
      direct_oil_cost: directOilCost,
      direct_general_cost: directGenCost,
      battery_cost: batteryCost,
      tyre_cost: tyreCost,
      tyre_battery_cost: tyreBatteryCost,
      other_maint_cost: r2(directOilCost + directGenCost + tyreBatteryCost),
      direct_parts_cost: directPartsCost,
      direct_parts_count: directPartsCnt,
      non_repair_job_cost: nonRepairJobCost,
      non_repair_job_count: nonRepairJobCnt,
      maintenance_cost: maintCost,
      // Fuel
      fuel_slips: fuelSlips,
      fuel_litres: fuelLitres,
      gala_fuel_litres: revEval.gala_fuel_litres,
      non_gala_fuel_litres: revEval.non_gala_fuel_litres,
      fuel_cost: fuelCost,
      avg_fuel_price: fuelLitres > 0 ? r2(fuelCost / fuelLitres) : 0,
      // Cost & Profit
      total_cost: totalCost,
      net_profit_excl_fuel: netProfitExclFuel,
      net_profit: netProfit,
      margin_pct: marginPct,
      // Working Hrs/KM + Physics
      worked_units: wu,
      worked_unit_label: work.unit_label,
      worked_source: work.worked_source,
      physics_flag: combinedPhysicsFlag,
      guard_notes: combinedGuardNotes,
      working_tiers: work.tiers,
      plausible_min: work.plausible_min,
      plausible_max: work.plausible_max,
      fuel_rate_actual: work.fuel_rate_actual,
      fuel_rate_std: work.fuel_rate_std,
      fuel_rate_unit: work.fuel_rate_unit,
      excess_fuel_litres: work.excess_fuel_litres,
      // Rate metadata
      cons_source: rateInfo.cons_source,
      cons_is_fallback: rateInfo.cons_is_fallback,
      dry_rate: rateInfo.dry_rate,
      wet_rate: rateInfo.wet_rate,
      applied_hire_rate: rateInfo.applied_hire_rate,
      hire_source: rateInfo.hire_source,
      hire_is_fallback: rateInfo.hire_is_fallback,
      // Unit economics
      revenue_per_unit: wu > 0 ? r2(revenue / wu) : 0,
      maint_cost_per_unit: wu > 0 ? r2(maintCost / wu) : 0,
      fuel_cost_per_unit: wu > 0 ? r2(fuelCost / wu) : 0,
      total_cost_per_unit: wu > 0 ? r2(totalCost / wu) : 0,
      profit_per_unit: wu > 0 ? r2(netProfit / wu) : 0,
      repair_to_service_ratio: svcCnt > 0 ? r2(repCnt / svcCnt) : (repCnt > 0 ? repCnt : 0),
      verdict: classifyVerdict(revenue, totalCost, maintCost),
    };
    vehicles.push(vehObj);

    // Populate Sheet 4: Galagedara & Hybrid Split
    if (revEval.gala_bill_count > 0) {
      galagedaraHybridRows.push({
        asset_id: id,
        vehicle: vehicleLabel,
        asset_type: rateInfo.effective_type,
        is_hybrid: revEval.non_gala_fuel_litres > 0 || revEval.confirmed_other_revenue > 0,
        gala_months_label: revEval.gala_months.map((m) => MONTHS_SHORT[m]).join(', '),
        gala_final_months_cnt: revEval.gala_final_months.length,
        gala_draft_months_cnt: revEval.gala_draft_months.length,
        gala_bills: revEval.gala_bill_count,
        gala_units: revEval.gala_units,
        unit_label: rateInfo.unit_label,
        gala_subtotal_rs: revEval.gala_revenue,
        gala_grand_total_rs: revEval.gala_grand_total,
        gala_fuel_litres: revEval.gala_fuel_litres,
        non_gala_fuel_litres: revEval.non_gala_fuel_litres,
        non_gala_derived_units: revEval.fuel_derived_units,
        non_gala_derived_rev: revEval.fuel_derived_revenue,
        confirmed_other_rev: revEval.confirmed_other_revenue,
        combined_revenue: revenue,
        total_cost: totalCost,
        net_profit: netProfit,
        cons_rate: rateInfo.cons_rate,
        applied_hire_rate: rateInfo.applied_hire_rate,
      });
    }

    // Populate Sheet 5: Non-Galagedara Fuel-Derived Revenue & Rates
    if (revEval.gala_bill_count === 0 && fuelLitres > 0) {
      nonGalagedaraDerivedRows.push({
        asset_id: id,
        vehicle: vehicleLabel,
        asset_type: rateInfo.effective_type || '(blank)',
        project: a.project_name || '',
        fuel_litres: fuelLitres,
        fuel_cost: fuelCost,
        unit_label: rateInfo.unit_label,
        cons_rate: rateInfo.cons_rate,
        cons_unit: rateInfo.cons_unit,
        cons_source: rateInfo.cons_source,
        implied_units: revEval.fuel_derived_units || fuelToUnits(fuelLitres, rateInfo),
        dry_rate: rateInfo.dry_rate,
        wet_rate: rateInfo.wet_rate,
        applied_hire_rate: rateInfo.applied_hire_rate,
        hire_source: rateInfo.hire_source,
        derived_revenue: revEval.fuel_derived_revenue,
        confirmed_other_rev: revEval.confirmed_other_revenue,
        total_revenue: revenue,
        legacy_draft_rev: revEval.legacy_draft_revenue,
        legacy_void_rev: revEval.legacy_void_revenue,
        rejected_final_rev: revEval.rejected_final_revenue,
        revenue_delta_vs_legacy: r2(revenue - (revEval.legacy_draft_revenue + revEval.legacy_void_revenue + revEval.rejected_final_revenue + revEval.confirmed_other_revenue)),
      });
    }

    // Populate Sheet 8: Rate Gaps & Audit Notes (real own-fleet vehicles with Fuel > 0 missing direct rates or type)
    if (fuelLitres > 0 && (rateInfo.cons_is_fallback || rateInfo.hire_is_fallback || rateInfo.applied_hire_rate <= 0 || rateInfo.missing_type)) {
      const gaps = [];
      if (rateInfo.missing_type) gaps.push('Blank asset.type');
      if (rateInfo.cons_is_fallback) gaps.push('Missing direct consumption rate');
      if (rateInfo.applied_hire_rate <= 0) gaps.push('Missing hire rate (Rs 0 derived)');
      else if (rateInfo.hire_is_fallback) gaps.push('Missing asset hire rate (used peer median)');
      rateGapRows.push({
        asset_id: id,
        vehicle: vehicleLabel,
        raw_asset_type: a.type || '(blank)',
        resolved_type: rateInfo.effective_type || '(unresolved)',
        project: a.project_name || '',
        fuel_litres: fuelLitres,
        fuel_cost: fuelCost,
        gaps: gaps.join(' · '),
        cons_applied: `${rateInfo.cons_rate} ${rateInfo.cons_unit}`,
        cons_source: rateInfo.cons_source,
        hire_applied: rateInfo.applied_hire_rate,
        hire_source: rateInfo.hire_source,
      });
    }
  }

  vehicles.sort((a, b) => (b.net_profit - a.net_profit) || (b.revenue - a.revenue) || (b.total_cost - a.total_cost));
  galagedaraHybridRows.sort((a, b) => b.combined_revenue - a.combined_revenue);
  nonGalagedaraDerivedRows.sort((a, b) => b.fuel_litres - a.fuel_litres);
  excludedNonFleet.sort((a, b) => b.fuel_litres - a.fuel_litres);
  rateGapRows.sort((a, b) => b.fuel_litres - a.fuel_litres);

  const sumF = (arr, k) => r2(arr.reduce((acc, x) => acc + num(x[k]), 0));

  const totGalaRev = sumF(vehicles, 'gala_revenue');
  const totConfOtherRev = sumF(vehicles, 'confirmed_other_revenue');
  const totDerivedRev = sumF(vehicles, 'fuel_derived_revenue');
  const totRev = r2(totGalaRev + totConfOtherRev + totDerivedRev);

  const totRepair = sumF(vehicles, 'repair_cost');
  const totService = sumF(vehicles, 'service_cost');
  const totDirectOil = sumF(vehicles, 'direct_oil_cost');
  const totDirectGen = sumF(vehicles, 'direct_general_cost');
  const totBattery = sumF(vehicles, 'battery_cost');
  const totTyre = sumF(vehicles, 'tyre_cost');
  const totTyreBat = r2(totBattery + totTyre);
  const totDirectParts = sumF(vehicles, 'direct_parts_cost');
  const totNonRepairJobs = sumF(vehicles, 'non_repair_job_cost');
  const totMaint = sumF(vehicles, 'maintenance_cost');

  const totFuelL = sumF(vehicles, 'fuel_litres');
  const totFuelCost = sumF(vehicles, 'fuel_cost');
  const totCost = r2(totMaint + totFuelCost);
  const totProfit = r2(totRev - totCost);

  // Excluded non-fleet totals (for 100% fuel & maintenance conservation)
  const exclFuelL = sumF(excludedNonFleet, 'fuel_litres');
  const exclFuelCost = sumF(excludedNonFleet, 'fuel_cost');
  const exclMaint = sumF(excludedNonFleet, 'maintenance_cost');
  const exclDirectParts = sumF(excludedNonFleet, 'direct_parts_cost');
  const unlinkedFuelL = r2(num(unlinkedFuelRaw?.litres));
  const unlinkedFuelCost = r2(num(unlinkedFuelRaw?.cost));

  const totalDbFuelLitres = r2(totFuelL + exclFuelL + unlinkedFuelL);
  const totalDbFuelCost = r2(totFuelCost + exclFuelCost + unlinkedFuelCost);

  return {
    meta: {
      year: yr,
      company_title: 'Edward and Christie (Pvt) Ltd — Fleet Annual Vehicle P&L (Audit-Grade 8-Sheet)',
      generated_at: new Date().toISOString(),
      gala_mode: galaMode,
      rate_mode: rateMode,
      include_direct_parts: includeDirectParts,
    },
    totals: {
      active_vehicles: vehicles.length,
      earning_vehicles: vehicles.filter((v) => v.revenue > 0).length,
      star_earners: vehicles.filter((v) => v.verdict === 'STAR EARNER').length,
      loss_makers: vehicles.filter((v) => v.verdict === 'LOSS-MAKING' || v.verdict === 'HIGH-REPAIR DRAIN').length,
      total_gala_revenue: totGalaRev,
      total_confirmed_other_revenue: totConfOtherRev,
      total_fuel_derived_revenue: totDerivedRev,
      total_revenue: totRev,
      total_repair_cost: totRepair,
      total_service_cost: totService,
      total_direct_oil_cost: totDirectOil,
      total_direct_general_cost: totDirectGen,
      total_battery_cost: totBattery,
      total_tyre_cost: totTyre,
      total_tyre_battery_cost: totTyreBat,
      total_other_maint_cost: r2(totDirectOil + totDirectGen + totTyreBat),
      total_maintenance_cost: totMaint,
      total_fuel_litres: totFuelL,
      total_fuel_cost: totFuelCost,
      total_cost: totCost,
      net_profit: totProfit,
      margin_pct: totRev > 0 ? r2((totProfit / totRev) * 100) : 0,
      total_repairs: vehicles.reduce((a, x) => a + x.repair_count, 0),
      total_services: vehicles.reduce((a, x) => a + x.service_count, 0),
      total_fuel_slips: vehicles.reduce((a, x) => a + x.fuel_slips, 0),
      gala_vehicles_count: galagedaraHybridRows.length,
      hybrid_vehicles_count: galagedaraHybridRows.filter((x) => x.is_hybrid).length,
      non_gala_derived_vehicles: nonGalagedaraDerivedRows.length,
      physics_anomalies_count: allPhysicsAnomalies.length,
      excluded_non_fleet_count: excludedNonFleet.length,
      excluded_bills_count: allExcludedBills.length,
      rate_gaps_count: rateGapRows.length,
    },
    reconciliation: {
      own_fleet_repair_cost: totRepair,
      own_fleet_service_cost: totService,
      own_fleet_direct_oil_cost: totDirectOil,
      own_fleet_direct_general_cost: totDirectGen,
      own_fleet_battery_cost: totBattery,
      own_fleet_tyre_cost: totTyre,
      own_fleet_maint_6bucket: r2(totRepair + totService + totDirectOil + totDirectGen + totBattery + totTyre),
      excluded_non_fleet_maint_6bucket: exclMaint,
      all_assets_maint_6bucket: r2(totRepair + totService + totDirectOil + totDirectGen + totBattery + totTyre + exclMaint),
      adjacent_direct_store_parts_own: totDirectParts,
      adjacent_direct_store_parts_excl: exclDirectParts,
      adjacent_direct_store_parts_total: r2(totDirectParts + exclDirectParts),
      adjacent_non_repair_jobs_total: totNonRepairJobs,
      adjacent_voided_services_count: num(voidedServicesRaw?.cnt),
      adjacent_voided_services_cost: r2(num(voidedServicesRaw?.cost)),
      include_direct_parts_in_pnl: includeDirectParts,
      // Fuel conservation
      own_fleet_fuel_litres: totFuelL,
      own_fleet_fuel_cost: totFuelCost,
      excluded_non_fleet_fuel_litres: exclFuelL,
      excluded_non_fleet_fuel_cost: exclFuelCost,
      unlinked_null_asset_fuel_slips: num(unlinkedFuelRaw?.slips),
      unlinked_null_asset_fuel_litres: unlinkedFuelL,
      unlinked_null_asset_fuel_cost: unlinkedFuelCost,
      total_cw_fuel_litres: totalDbFuelLitres,
      total_cw_fuel_cost: totalDbFuelCost,
    },
    vehicles,
    galagedara_hybrid: galagedaraHybridRows,
    non_galagedara_derived: nonGalagedaraDerivedRows,
    physics_anomalies: allPhysicsAnomalies,
    excluded_non_fleet: excludedNonFleet,
    excluded_bills: allExcludedBills,
    rate_gaps: rateGapRows,
    std_rate_defects: stdRateDefects,
  };
}

/**
 * 2. Single-Vehicle Annual Full Dossier (P&L, 12-Month Matrix, Repairs, Services, Fuel, Meter & Working Hrs/KM).
 */
async function buildSingleVehicleAnnualPg(req, assetId, year, options = {}) {
  const id = Number(assetId);
  const yr = Number(year) || new Date().getFullYear();
  const yrStr = String(yr);
  const galaMode = String(options.gala_mode || 'protected').toLowerCase() === 'final_only' ? 'final_only' : 'protected';
  const rateMode = String(options.rate_mode || 'dry').toLowerCase() === 'wet' ? 'wet' : 'dry';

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
    stdRatesRaw,
    billsAll,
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
    safeGet(core, `
      SELECT category_name, equip_type, rate_basis, default_basis,
             rate_cents, dry_rate_cents, wet_rate_cents, fully_wet_rate_cents,
             hr_dry_cents, hr_wet_cents, hr_fw_cents,
             dy_dry_cents, dy_wet_cents, dy_fw_cents,
             km_dry_cents, km_wet_cents, km_fw_cents,
             fuel_cons_econ, fuel_cons_typ, fuel_cons_heavy, fuel_cons_basis
        FROM core.fleet_rental_rates
       WHERE asset_id = ?
       ORDER BY updated_at DESC NULLS LAST, id DESC LIMIT 1
    `, [id]),
    safeAll(core, `
      SELECT id, fleet_kind, type_name, type_norm, rule_operator, threshold_value, unit, active
        FROM core.standard_fuel_rates
       WHERE COALESCE(active, TRUE) = TRUE
    `),
    safeAll(ws, `
      SELECT id, invoice_number, month, period_start, period_end, project_id, project_name, driver_name,
             billing_mode, rate_basis, opening_meter, closing_meter,
             COALESCE(NULLIF(actual_units, 0), billable_units, GREATEST(0, COALESCE(closing_meter,0) - COALESCE(opening_meter,0)), 0)::double precision AS billed_units,
             ROUND(COALESCE(subtotal_cents, rental_amount_cents, 0) / 100.0, 2)::double precision AS sub_rs,
             ROUND(COALESCE(grand_total_cents, subtotal_cents, rental_amount_cents, 0) / 100.0, 2)::double precision AS grand_rs,
             COALESCE(breakdown_days, 0)::int AS breakdown_days, status
        FROM core.fleet_bills
       WHERE asset_id = ? AND year = ?
       ORDER BY month, id
    `, [id, yr]),
    safeAll(ws, `
      SELECT id, CAST(date AS TEXT) AS date, month, hire_type, quantity, hire_rate,
             COALESCE(total_revenue, 0)::double precision AS revenue, invoice_no, notes
        FROM core.vehicle_hiring_revenue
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
         AND UPPER(COALESCE(j.status, '')) <> 'REJECTED'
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
         AND UPPER(COALESCE(sj.status, 'ACTIVE')) NOT IN ('VOID','VOIDED','CANCELLED')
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
      SELECT id, issue_no, CAST(issue_date AS TEXT) AS issue_date, project_id,
             COALESCE(NULLIF(TRIM(fuel_type),''), NULLIF(TRIM(fuel_kind),''), 'Diesel') AS fuel_type,
             COALESCE(litres, 0)::double precision AS litres,
             COALESCE(total_price, COALESCE(total_cost_cents, 0) / 100.0, 0)::double precision AS cost,
             meter_reading, station_name, driver_name
        FROM core.fuel_issues
       WHERE asset_id = ? AND COALESCE(is_voided, FALSE) = FALSE AND COALESCE(voided, FALSE) = FALSE
         AND LEFT(CAST(issue_date AS TEXT), 4) = ?
       ORDER BY issue_date, id
    `, [id, yrStr]),
    safeAll(ws, `
      SELECT id, CAST(entry_date AS TEXT) AS entry_date, year_month, start_meter, end_meter,
             COALESCE(corrected_worked_units, worked_units, corrected_clock_hours, clock_hours, 0)::double precision AS worked_units,
             unit_type, remarks
        FROM core.running_chart_entries
       WHERE asset_id = ? AND LEFT(COALESCE(CAST(entry_date AS TEXT), year_month, ''), 4) = ?
       ORDER BY COALESCE(CAST(entry_date AS TEXT), year_month), id
    `, [id, yrStr]),
    safeAll(ws, `
      SELECT mdt AS reading_date, mval AS meter_reading, src AS source
        FROM (
          SELECT CAST(reading_date AS TEXT) AS mdt, meter_reading::double precision AS mval, 'Fuel Meter' AS src
            FROM core.fuel_meter_readings WHERE asset_id = ? AND meter_reading > 0 AND LEFT(CAST(reading_date AS TEXT), 4) = ?
          UNION ALL
          SELECT CAST(issue_date AS TEXT), meter_reading::double precision, 'Fuel Issue'
            FROM core.fuel_issues WHERE asset_id = ? AND meter_reading > 0 AND COALESCE(is_voided, FALSE) = FALSE AND COALESCE(voided, FALSE) = FALSE AND LEFT(CAST(issue_date AS TEXT), 4) = ?
          UNION ALL
          SELECT CAST(reading_date AS TEXT), reading::double precision, 'Meter Log'
            FROM core.meter_readings WHERE asset_id = ? AND reading > 0 AND LEFT(CAST(reading_date AS TEXT), 4) = ?
        ) u
       ORDER BY reading_date
    `, [id, yrStr, id, yrStr, id, yrStr]),
  ]);

  const vehicleLabel = asset.registration || asset.code || asset.ec_code || `Asset #${asset.id}`;
  const rateInfo = resolveConsumptionAndHireRate({ asset, rateCard, stdRates: stdRatesRaw, peerStats: new Map(), rateMode });

  const mOf = (dt) => {
    const m = Number(String(dt || '').slice(5, 7));
    return (m >= 1 && m <= 12) ? m - 1 : 0;
  };

  // Build monthly fuel map
  const moFuelMap = new Map();
  const fuelRows = fuelLogs.map((f) => {
    const mo = mOf(f.issue_date) + 1;
    if (!moFuelMap.has(mo)) moFuelMap.set(mo, { slips: 0, litres: 0, cost: 0, non_gala_litres: 0 });
    const mf = moFuelMap.get(mo);
    mf.slips += 1;
    mf.litres = r2(mf.litres + num(f.litres));
    mf.cost = r2(mf.cost + num(f.cost));
    if (!isGalagedaraProject(f.project_id, '')) mf.non_gala_litres = r2(mf.non_gala_litres + num(f.litres));
    return {
      ...f,
      issue_date: String(f.issue_date || '').slice(0, 10),
      unit_price: num(f.litres) > 0 ? r2(num(f.cost) / num(f.litres)) : 0,
    };
  });

  const revEval = evaluateMonthlyRevenue({
    assetLabel: vehicleLabel,
    assetId: id,
    assetType: rateInfo.effective_type,
    billsForAsset: billsAll,
    fuelByMonth: moFuelMap,
    manualRevForAsset: manualRev,
    rateInfo,
    galaMode,
  });

  const monthly = Array.from({ length: 12 }, (_, idx) => {
    const mb = revEval.month_breakdown[idx];
    return {
      month: idx + 1,
      month_short: MONTHS_SHORT[idx + 1],
      month_name: MONTHS_FULL[idx + 1],
      revenue: r2(mb.gala_revenue + mb.confirmed_other_revenue + mb.derived_revenue + mb.manual_revenue),
      revenue_source: mb.source,
      repair_count: 0,
      repair_cost: 0,
      service_count: 0,
      service_cost: 0,
      other_maint_cost: 0,
      maint_cost: 0,
      fuel_slips: mb.fuel_slips,
      fuel_litres: mb.fuel_litres,
      fuel_cost: mb.fuel_cost,
      total_cost: 0,
      net_profit: 0,
      worked_units: r1(mb.gala_units + mb.confirmed_other_units + mb.derived_units),
    };
  });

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

  for (const m of monthly) {
    m.maint_cost = r2(m.repair_cost + m.service_cost + m.other_maint_cost);
    m.total_cost = r2(m.maint_cost + m.fuel_cost);
    m.net_profit = r2(m.revenue - m.total_cost);
  }

  const totalRevenue = revEval.total_revenue;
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
  const meterInfo = computeSafeMeterDelta(meterTrail.map((x) => x.meter_reading));
  const work = resolveWorkingUnitsAndFuel({
    rateInfo,
    rcUnits: rcTotalUnits,
    billUnits: revEval.total_validated_bill_units,
    hybridUnits: revEval.hybrid_total_units,
    meterDelta: meterInfo.delta,
    fuelLitres,
    hasGalaBills: revEval.gala_bill_count > 0,
  });

  const validBreakdownDays = billsAll.filter((b) => !isVoidStatus(b.status)).reduce((a, x) => a + num(x.breakdown_days), 0);
  const downtimeDays = r1(repairRows.reduce((a, x) => a + num(x.downtime_days), 0) + validBreakdownDays);
  const wu = work.worked_units;

  const revenueLogs = [];
  for (const mb of revEval.month_breakdown) {
    if (mb.gala_revenue > 0) {
      revenueLogs.push({ source: mb.source, ref: `Galagedara M${mb.month}`, period: `${yr}-${String(mb.month).padStart(2, '0')}`, project: 'CEP-03 F (Galagedara)', units: mb.gala_units, revenue: mb.gala_revenue });
    }
    if (mb.confirmed_other_revenue > 0) {
      revenueLogs.push({ source: 'Confirmed Hire Bill', ref: `Month ${mb.month}`, period: `${yr}-${String(mb.month).padStart(2, '0')}`, project: asset.project_name || '', units: mb.confirmed_other_units, revenue: mb.confirmed_other_revenue });
    }
    if (mb.derived_revenue > 0) {
      revenueLogs.push({ source: `Fuel-Derived (${rateInfo.applied_rate_mode} Rs ${rateInfo.applied_hire_rate}/${rateInfo.unit_label})`, ref: `${mb.fuel_litres} L`, period: `${yr}-${String(mb.month).padStart(2, '0')}`, project: asset.project_name || '', units: mb.derived_units, revenue: mb.derived_revenue });
    }
  }
  for (const m of manualRev) {
    revenueLogs.push({ source: 'Manual Hiring', ref: m.invoice_no || `Rev #${m.id}`, period: String(m.date || m.month || '').slice(0, 10), project: m.hire_type || '', units: m.quantity || 0, revenue: m.revenue });
  }

  return {
    meta: {
      year: yr,
      company_title: 'Edward and Christie (Pvt) Ltd — Single-Vehicle Annual P&L Dossier',
      generated_at: new Date().toISOString(),
      gala_mode: galaMode,
      rate_mode: rateMode,
    },
    asset: {
      id: asset.id,
      vehicle: vehicleLabel,
      registration: asset.registration || '',
      code: asset.code || '',
      ec_code: asset.ec_code || '',
      asset_type: rateInfo.effective_type || '',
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
      gala_revenue: revEval.gala_revenue,
      confirmed_other_revenue: revEval.confirmed_other_revenue,
      fuel_derived_revenue: revEval.fuel_derived_revenue,
      revenue_regime: revEval.revenue_regime,
      bill_count: revEval.bill_count,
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
      physics_flag: work.physics_flag !== 'OK' ? work.physics_flag : (revEval.physics_anomalies.length > 0 ? 'REJECTED_FINAL_BILL' : 'OK'),
      guard_notes: [...revEval.physics_anomalies.map((a) => `Month ${a.month} bill rejected: ${a.detail}`), ...work.guard_notes],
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
    revenue_logs: revenueLogs,
    excluded_bills: revEval.excluded_bills,
    physics_anomalies: revEval.physics_anomalies,
    meter_trail: meterTrail.slice(-200),
  };
}

module.exports = {
  buildFleetVehiclesAnnualPg,
  buildSingleVehicleAnnualPg,
  // Export helpers for unit verification
  isGalagedaraProject,
  classifyNonFleetAccount,
  resolveConsumptionAndHireRate,
  resolveWorkingUnitsAndFuel,
};
