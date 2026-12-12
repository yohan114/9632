'use strict';

/**
 * Workshop Overhead Vehicles Cost Calculator
 *
 * Computes live monthly Fuel Cost + Hire Cost for:
 *   1. Fixed Workshop Vehicles (workshop_fixed_vehicles — e.g. LO-9810, FL-03, 28-4314)
 *   2. Day-by-Day / Date-Range Rotating Vehicles (workshop_temp_vehicle_stays)
 *
 * Feeds directly into Job Cost Report -> Sheet 10: Other Cost (Overheads).
 */

const { all, get } = require('../db');

const WORKING_DAYS_PER_MONTH = 25;
const DEFAULT_MIN_HOURS = 120;
const DEFAULT_MIN_KM = 3000;

function resolveMinUnits(rateBasis, rateCard, days, daysInMonth) {
  const rb = String(rateBasis || '').toUpperCase();
  let fullMin = 0;
  if (rateCard && Number(rateCard.min_bill_hours) > 0) {
    fullMin = Number(rateCard.min_bill_hours);
  } else if (rb === 'KM') {
    fullMin = DEFAULT_MIN_KM;
  } else if (rb === 'HOURLY') {
    fullMin = DEFAULT_MIN_HOURS;
  }
  if (fullMin <= 0) return 0;
  if (days > 0 && daysInMonth > 0 && days < daysInMonth) {
    return Math.round(fullMin * (days / daysInMonth) * 100) / 100;
  }
  return fullMin;
}

const ALLOWED_HIRE_MODES = new Set([
  'DRY', 'WET', 'DAILY_DRY', 'DAILY_WET', 'KM_DRY', 'HOURLY_DRY', 'FIXED_MONTHLY', 'MANUAL',
]);

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const r2 = (v) => Math.round(num(v) * 100) / 100;

function monthBounds(year, month) {
  const y = Number(year), m = Number(month);
  const daysInMonth = new Date(y, m, 0).getDate();
  const ym = `${y}-${String(m).padStart(2, '0')}`;
  return {
    ym,
    start: `${ym}-01`,
    end: `${ym}-${String(daysInMonth).padStart(2, '0')}`,
    daysInMonth,
  };
}

function daysBetweenInclusive(fromStr, toStr) {
  if (!fromStr || !toStr) return 0;
  const a = new Date(String(fromStr).slice(0, 10) + 'T00:00:00Z');
  const b = new Date(String(toStr).slice(0, 10) + 'T00:00:00Z');
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime()) || b < a) return 0;
  return Math.round((b - a) / 86400000) + 1;
}

function normalizeHireMode(raw, fallback = 'DRY') {
  const s = String(raw || '').trim().toUpperCase();
  return ALLOWED_HIRE_MODES.has(s) ? s : fallback;
}

function hasTable(name) {
  return Boolean(get("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?", name));
}

function vehicleDisplay(asset) {
  if (!asset) return { reg_no: '', code: '', label: 'Unknown Vehicle', type: '', brand: '' };
  const reg = (asset.registration || '').trim();
  const code = (asset.code || asset.ec_code || '').trim();
  const reg_no = reg || code || `#${asset.id}`;
  const desc = [asset.brand, asset.type].filter(Boolean).join(' ').trim();
  const label = reg && code && reg.toUpperCase() !== code.toUpperCase()
    ? `${reg} (${code})${desc ? ' · ' + desc : ''}`
    : `${reg_no}${desc ? ' · ' + desc : ''}`;
  return { reg_no, code, label, type: asset.type || '', brand: asset.brand || '' };
}

/**
 * Query live fuel issues & meter span for an asset within [dateFrom, dateTo] (inclusive).
 */
function getFuelAndMeterInWindow(assetId, dateFrom, dateTo) {
  const row = get(`
    SELECT COUNT(*) AS issue_count,
           COALESCE(SUM(litres), 0) AS litres,
           COALESCE(SUM(
             CASE
               WHEN COALESCE(total_cost_cents, 0) > 0 THEN total_cost_cents
               WHEN COALESCE(cost_cents, 0) > 0 THEN cost_cents
               WHEN COALESCE(total_price, 0) > 0 THEN ROUND(total_price * 100)
               WHEN COALESCE(fuel_price_cents, 0) > 0 THEN ROUND(litres * fuel_price_cents)
               WHEN COALESCE(unit_price, 0) > 0 THEN ROUND(litres * unit_price * 100)
               ELSE 0
             END
           ), 0) AS total_cents,
           MIN(CASE WHEN meter_reading IS NOT NULL AND meter_reading > 0 THEN meter_reading END) AS min_meter,
           MAX(CASE WHEN meter_reading IS NOT NULL AND meter_reading > 0 THEN meter_reading END) AS max_meter
      FROM fuel_issues
     WHERE asset_id = ?
       AND substr(issue_date, 1, 10) >= ?
       AND substr(issue_date, 1, 10) <= ?
       AND COALESCE(is_voided, 0) = 0
       AND COALESCE(voided, 0) = 0
  `, assetId, dateFrom, dateTo) || {};

  let minMeter = row.min_meter != null ? num(row.min_meter) : null;
  let maxMeter = row.max_meter != null ? num(row.max_meter) : null;
  let meterSpan = (minMeter != null && maxMeter != null && maxMeter > minMeter)
    ? Math.round((maxMeter - minMeter) * 10) / 10
    : 0;

  // If only 1 meter reading occurred in the window, look at the last reading right before dateFrom
  // (within 35 days) to get a realistic span for the period.
  if (meterSpan === 0 && maxMeter != null) {
    const prev = get(`
      SELECT meter_reading
        FROM fuel_issues
       WHERE asset_id = ?
         AND substr(issue_date, 1, 10) < ?
         AND substr(issue_date, 1, 10) >= date(?, '-35 days')
         AND meter_reading IS NOT NULL AND meter_reading > 0
         AND COALESCE(is_voided, 0) = 0
         AND COALESCE(voided, 0) = 0
       ORDER BY issue_date DESC, id DESC
       LIMIT 1
    `, assetId, dateFrom, dateFrom);
    if (prev && num(prev.meter_reading) > 0 && maxMeter > num(prev.meter_reading)) {
      minMeter = num(prev.meter_reading);
      meterSpan = Math.round((maxMeter - minMeter) * 10) / 10;
    }
  }

  return {
    issue_count: num(row.issue_count),
    litres: r2(row.litres),
    fuel_cost_rs: r2(num(row.total_cents) / 100),
    min_meter: minMeter,
    max_meter: maxMeter,
    meter_span: meterSpan,
  };
}

/**
 * Compute Hire Cost (Rs) for a single vehicle over [effFrom, effTo] using fleet_rental_rates.
 */
function computeHireCost({ asset, rateCard, fuelStats, mode, days, daysInMonth, customHireRs }) {
  const m = normalizeHireMode(mode, 'DRY');
  const billDays = days >= 26 && days >= daysInMonth - 5 ? WORKING_DAYS_PER_MONTH : days;

  if (m === 'MANUAL') {
    const amt = r2(customHireRs || 0);
    return {
      hire_units: 1,
      hire_unit_label: 'Manual',
      hire_rate_rs: amt,
      hire_cost_rs: amt,
      hire_basis_detail: 'Manual hire override',
    };
  }

  if (m === 'FIXED_MONTHLY') {
    const full = num(customHireRs || 0);
    const ratio = daysInMonth > 0 ? Math.min(1, days / daysInMonth) : 1;
    const amt = r2(full * ratio);
    return {
      hire_units: r2(ratio),
      hire_unit_label: 'Month',
      hire_rate_rs: r2(full),
      hire_cost_rs: amt,
      hire_basis_detail: ratio < 1 ? `Fixed monthly Rs ${r2(full)} prorated (${days}/${daysInMonth}d)` : `Fixed monthly Rs ${r2(full)}`,
    };
  }

  const rc = rateCard || {};
  const rateBasis = String(rc.rate_basis || (rc.fuel_cons_basis === 'km' ? 'KM' : 'HOURLY')).toUpperCase();
  const consTyp = num(rc.fuel_cons_typ);
  const kmDry = num(rc.km_dry_cents || (rateBasis === 'KM' ? rc.dry_rate_cents : 0)) / 100;
  const kmWet = num(rc.km_wet_cents || (rateBasis === 'KM' ? rc.wet_rate_cents : 0)) / 100;
  const hrDry = num(rc.hr_dry_cents || (rateBasis === 'HOURLY' ? rc.dry_rate_cents : 0)) / 100;
  const hrWet = num(rc.hr_wet_cents || (rateBasis === 'HOURLY' ? rc.wet_rate_cents : 0)) / 100;
  const dyDry = num(rc.dy_dry_cents || (rateBasis === 'DAILY' ? rc.dry_rate_cents : 0)) / 100;
  const dyWet = num(rc.dy_wet_cents || (rateBasis === 'DAILY' ? rc.wet_rate_cents : 0)) / 100;

  // Explicit DAILY modes (default for date-range / day-by-day stays)
  if (m === 'DAILY_DRY' || m === 'DAILY_WET') {
    const rate = m === 'DAILY_WET' ? (dyWet || dyDry) : (dyDry || dyWet);
    const amt = r2(billDays * rate);
    return {
      hire_units: billDays,
      hire_unit_label: 'Days',
      hire_rate_rs: r2(rate),
      hire_cost_rs: amt,
      hire_basis_detail: rate > 0
        ? `${billDays} day(s) × Rs ${r2(rate)}/day (${m === 'DAILY_WET' ? 'WET' : 'DRY'})`
        : 'No daily rate card configured',
    };
  }

  // Explicit KM_DRY or natural KM basis under DRY/WET (enforces 3,000 km/month minimum, prorated for partial stays)
  if (m === 'KM_DRY' || ((m === 'DRY' || m === 'WET') && rateBasis === 'KM')) {
    const isWet = m === 'WET';
    const rate = isWet ? (kmWet || kmDry) : (kmDry || kmWet);
    let actualKm = fuelStats.meter_span;
    let sourceNote = 'meter';
    if (actualKm <= 0 && fuelStats.litres > 0 && consTyp > 0) {
      // For KM vehicles, fuel_cons_typ is L/km (e.g. 0.0952 L/km => km = litres / consTyp)
      actualKm = consTyp < 1 ? r2(fuelStats.litres / consTyp) : r2(fuelStats.litres * consTyp);
      sourceNote = 'est. from fuel';
    }
    const minKm = resolveMinUnits('KM', rateCard, days, daysInMonth);
    const billableKm = Math.max(r2(actualKm), minKm);
    const minApplied = minKm > 0 && billableKm > r2(actualKm);

    if (billableKm > 0 && rate > 0) {
      const amt = r2(billableKm * rate);
      const detail = minApplied
        ? `Min ${billableKm} km (actual ${r2(actualKm)} km${actualKm > 0 ? ' ' + sourceNote : ''}) × Rs ${r2(rate)}/km (${isWet ? 'WET' : 'DRY'})`
        : `${r2(billableKm)} km (${sourceNote}) × Rs ${r2(rate)}/km (${isWet ? 'WET' : 'DRY'})`;
      return {
        hire_units: r2(billableKm),
        actual_units: r2(actualKm),
        min_units: minKm,
        min_applied: minApplied,
        hire_unit_label: 'KM',
        hire_rate_rs: r2(rate),
        hire_cost_rs: amt,
        hire_basis_detail: detail,
      };
    }
    return {
      hire_units: 0,
      actual_units: r2(actualKm),
      min_units: minKm,
      min_applied: false,
      hire_unit_label: 'KM',
      hire_rate_rs: r2(rate),
      hire_cost_rs: 0,
      hire_basis_detail: 'No KM rate card configured',
    };
  }

  // Explicit HOURLY_DRY or natural HOURLY basis under DRY/WET (enforces 120 hr/month minimum, prorated for partial stays)
  if (m === 'HOURLY_DRY' || ((m === 'DRY' || m === 'WET') && rateBasis === 'HOURLY')) {
    const isWet = m === 'WET';
    const rate = isWet ? (hrWet || hrDry) : (hrDry || hrWet);
    let actualHrs = fuelStats.meter_span;
    let sourceNote = 'meter';
    if (actualHrs <= 0 && fuelStats.litres > 0 && consTyp > 0) {
      // For HOURLY machines, fuel_cons_typ is L/hr (e.g. 3.0 L/hr => hrs = litres / consTyp)
      actualHrs = r2(fuelStats.litres / consTyp);
      sourceNote = `est. ${fuelStats.litres}L ÷ ${consTyp} L/hr`;
    }
    const minHrs = resolveMinUnits('HOURLY', rateCard, days, daysInMonth);
    const billableHrs = Math.max(r2(actualHrs), minHrs);
    const minApplied = minHrs > 0 && billableHrs > r2(actualHrs);

    if (billableHrs > 0 && rate > 0) {
      const amt = r2(billableHrs * rate);
      const detail = minApplied
        ? `Min ${billableHrs} hr (actual ${r2(actualHrs)} hr${actualHrs > 0 ? ' ' + sourceNote : ''}) × Rs ${r2(rate)}/hr (${isWet ? 'WET' : 'DRY'})`
        : `${r2(billableHrs)} hr (${sourceNote}) × Rs ${r2(rate)}/hr (${isWet ? 'WET' : 'DRY'})`;
      return {
        hire_units: r2(billableHrs),
        actual_units: r2(actualHrs),
        min_units: minHrs,
        min_applied: minApplied,
        hire_unit_label: 'Hrs',
        hire_rate_rs: r2(rate),
        hire_cost_rs: amt,
        hire_basis_detail: detail,
      };
    }
    return {
      hire_units: 0,
      actual_units: r2(actualHrs),
      min_units: minHrs,
      min_applied: false,
      hire_unit_label: 'Hrs',
      hire_rate_rs: r2(rate),
      hire_cost_rs: 0,
      hire_basis_detail: 'No hourly rate card configured',
    };
  }

  // Fallback DAILY
  const dayRate = m === 'WET' ? (dyWet || dyDry) : (dyDry || dyWet);
  const amt = r2(billDays * dayRate);
  return {
    hire_units: billDays,
    hire_unit_label: 'Days',
    hire_rate_rs: r2(dayRate),
    hire_cost_rs: amt,
    hire_basis_detail: dayRate > 0 ? `${billDays} day(s) × Rs ${r2(dayRate)}/day` : 'No rate card configured',
  };
}

/**
 * Preview cost for any arbitrary asset + date range (used by UI live preview).
 */
function previewStayCost({ asset_id, date_from, date_to, hire_rate_mode = 'DAILY_DRY', manual_fuel_rs = null, manual_hire_rs = null }) {
  const assetId = Number(asset_id);
  const from = String(date_from || '').slice(0, 10);
  const to = String(date_to || '').slice(0, 10);
  const days = daysBetweenInclusive(from, to);
  const asset = get('SELECT id, code, ec_code, registration, brand, type, meter_type FROM assets WHERE id = ?', assetId);
  if (!asset || days <= 0) {
    return { ok: false, error: 'Valid vehicle and date range are required' };
  }
  const rateCard = get('SELECT * FROM fleet_rental_rates WHERE asset_id = ? ORDER BY updated_at DESC, id ASC LIMIT 1', assetId);
  const fuelStats = getFuelAndMeterInWindow(assetId, from, to);
  const hasManualFuel = manual_fuel_rs !== null && manual_fuel_rs !== '' && Number.isFinite(Number(manual_fuel_rs));
  const fuelCostRs = hasManualFuel ? r2(manual_fuel_rs) : fuelStats.fuel_cost_rs;

  const y = Number(from.slice(0, 4)), mo = Number(from.slice(5, 7));
  const daysInMonth = (y && mo) ? new Date(y, mo, 0).getDate() : 30;
  const hasManualHire = manual_hire_rs !== null && manual_hire_rs !== '' && Number.isFinite(Number(manual_hire_rs));
  const hire = hasManualHire
    ? computeHireCost({ asset, rateCard, fuelStats, mode: 'MANUAL', days, daysInMonth, customHireRs: Number(manual_hire_rs) })
    : computeHireCost({ asset, rateCard, fuelStats, mode: hire_rate_mode, days, daysInMonth, customHireRs: null });

  const disp = vehicleDisplay(asset);
  return {
    ok: true,
    asset_id: assetId,
    ...disp,
    date_from: from,
    date_to: to,
    days,
    litres: fuelStats.litres,
    fuel_issue_count: fuelStats.issue_count,
    fuel_cost_rs: fuelCostRs,
    fuel_source: hasManualFuel ? 'MANUAL' : 'LIVE',
    ...hire,
    total_cost_rs: r2(fuelCostRs + hire.hire_cost_rs),
  };
}

/**
 * Full monthly calculation for Job Cost Report -> Sheet 10 (Other Cost / Overheads).
 */
function calculateWorkshopVehicleOverheads(year, month, wsId) {
  const empty = {
    fixed: [],
    stays: [],
    all_entries: [],
    summary: { fixed_count: 0, stays_count: 0, total_count: 0, fuel_total: 0, hire_total: 0, grand_total: 0 },
    sheet8_overlap_warnings: [],
  };
  if (!hasTable('workshop_fixed_vehicles') || !hasTable('workshop_temp_vehicle_stays')) {
    return empty;
  }

  const bounds = monthBounds(year, month);
  const wsFilter = wsId ? ' AND f.workshop_id = ?' : '';
  const wsParams = wsId ? [Number(wsId)] : [];

  // Load fixed vehicles active in this month
  const fixedRows = all(`
    SELECT f.*, w.name AS workshop_name,
           a.code, a.ec_code, a.registration, a.brand, a.type, a.meter_type
      FROM workshop_fixed_vehicles f
      JOIN assets a ON a.id = f.asset_id
      LEFT JOIN workshops w ON w.id = f.workshop_id
     WHERE f.active = 1
       AND (f.effective_from IS NULL OR f.effective_from = '' OR f.effective_from <= ?)
       AND (f.effective_to IS NULL OR f.effective_to = '' OR f.effective_to >= ?)
       ${wsFilter}
     ORDER BY f.workshop_id, f.id
  `, bounds.end, bounds.start, ...wsParams);

  // Load date-range rotating vehicle stays overlapping this month
  const stayWsFilter = wsId ? ' AND s.workshop_id = ?' : '';
  const stayRows = all(`
    SELECT s.*, w.name AS workshop_name,
           a.code, a.ec_code, a.registration, a.brand, a.type, a.meter_type
      FROM workshop_temp_vehicle_stays s
      JOIN assets a ON a.id = s.asset_id
      LEFT JOIN workshops w ON w.id = s.workshop_id
     WHERE s.date_from <= ?
       AND s.date_to >= ?
       ${stayWsFilter}
     ORDER BY s.date_from, s.id
  `, bounds.end, bounds.start, ...wsParams);

  // Preload rate cards for all referenced assets
  const assetIds = Array.from(new Set([...fixedRows, ...stayRows].map((r) => r.asset_id)));
  const rateMap = new Map();
  if (assetIds.length > 0) {
    const placeholders = assetIds.map(() => '?').join(',');
    for (const rc of all(`SELECT * FROM fleet_rental_rates WHERE asset_id IN (${placeholders}) ORDER BY updated_at DESC, id ASC`, ...assetIds)) {
      if (!rateMap.has(rc.asset_id)) rateMap.set(rc.asset_id, rc);
    }
  }

  const fixed = fixedRows.map((row) => {
    const effFrom = (row.effective_from && row.effective_from > bounds.start) ? row.effective_from.slice(0, 10) : bounds.start;
    const effTo = (row.effective_to && row.effective_to < bounds.end) ? row.effective_to.slice(0, 10) : bounds.end;
    const days = daysBetweenInclusive(effFrom, effTo);
    const fuelStats = getFuelAndMeterInWindow(row.asset_id, effFrom, effTo);
    const rateCard = rateMap.get(row.asset_id) || null;
    const hire = computeHireCost({
      asset: row,
      rateCard,
      fuelStats,
      mode: row.hire_rate_mode,
      days,
      daysInMonth: bounds.daysInMonth,
      customHireRs: row.custom_monthly_hire_rs,
    });
    const disp = vehicleDisplay(row);
    const totalCost = r2(fuelStats.fuel_cost_rs + hire.hire_cost_rs);
    return {
      kind: 'FIXED',
      id: row.id,
      workshop_id: row.workshop_id,
      workshop_name: row.workshop_name || '',
      asset_id: row.asset_id,
      ...disp,
      hire_rate_mode: row.hire_rate_mode || 'DRY',
      custom_monthly_hire_rs: row.custom_monthly_hire_rs,
      effective_from: effFrom,
      effective_to: effTo,
      period_label: (effFrom === bounds.start && effTo === bounds.end) ? 'Full Month (Fixed)' : `${effFrom} to ${effTo} (${days}d)`,
      days,
      litres: fuelStats.litres,
      fuel_issue_count: fuelStats.issue_count,
      fuel_cost_rs: fuelStats.fuel_cost_rs,
      fuel_source: 'LIVE',
      ...hire,
      total_cost_rs: totalCost,
      notes: row.notes || '',
    };
  });

  const stays = stayRows.map((row) => {
    const effFrom = row.date_from > bounds.start ? row.date_from.slice(0, 10) : bounds.start;
    const effTo = row.date_to < bounds.end ? row.date_to.slice(0, 10) : bounds.end;
    const days = daysBetweenInclusive(effFrom, effTo);
    const fuelStats = getFuelAndMeterInWindow(row.asset_id, effFrom, effTo);
    const hasManualFuel = row.manual_fuel_rs !== null && row.manual_fuel_rs !== '' && Number.isFinite(Number(row.manual_fuel_rs));
    const fuelCostRs = hasManualFuel ? r2(row.manual_fuel_rs) : fuelStats.fuel_cost_rs;
    const rateCard = rateMap.get(row.asset_id) || null;
    const hasManualHire = row.manual_hire_rs !== null && row.manual_hire_rs !== '' && Number.isFinite(Number(row.manual_hire_rs));
    const hire = hasManualHire
      ? computeHireCost({ asset: row, rateCard, fuelStats, mode: 'MANUAL', days, daysInMonth: bounds.daysInMonth, customHireRs: Number(row.manual_hire_rs) })
      : computeHireCost({ asset: row, rateCard, fuelStats, mode: row.hire_rate_mode || 'DAILY_DRY', days, daysInMonth: bounds.daysInMonth, customHireRs: null });
    const disp = vehicleDisplay(row);
    const totalCost = r2(fuelCostRs + hire.hire_cost_rs);
    return {
      kind: 'STAY',
      id: row.id,
      workshop_id: row.workshop_id,
      workshop_name: row.workshop_name || '',
      asset_id: row.asset_id,
      ...disp,
      date_from: row.date_from,
      date_to: row.date_to,
      effective_from: effFrom,
      effective_to: effTo,
      period_label: effFrom === effTo ? `${effFrom} (1d)` : `${effFrom} to ${effTo} (${days}d)`,
      days,
      hire_rate_mode: row.hire_rate_mode || 'DAILY_DRY',
      manual_fuel_rs: row.manual_fuel_rs,
      manual_hire_rs: row.manual_hire_rs,
      litres: fuelStats.litres,
      fuel_issue_count: fuelStats.issue_count,
      fuel_cost_rs: fuelCostRs,
      fuel_source: hasManualFuel ? 'MANUAL' : 'LIVE',
      ...hire,
      total_cost_rs: totalCost,
      remarks: row.remarks || '',
    };
  });

  const allEntries = [...fixed, ...stays];
  const fuelTotal = r2(allEntries.reduce((a, b) => a + b.fuel_cost_rs, 0));
  const hireTotal = r2(allEntries.reduce((a, b) => a + b.hire_cost_rs, 0));
  const grandTotal = r2(fuelTotal + hireTotal);

  // Detect overlap with Sheet 8 (Fuel & Rental Cost manual entries) to prevent double-counting
  const sheet8Rows = all(
    `SELECT vehicle, label FROM monthly_report_inputs WHERE year = ? AND month = ? AND sheet = 'fuel'${wsId ? ' AND COALESCE(workshop_id, 1) = ?' : ''}`,
    year, month, ...(wsId ? [Number(wsId)] : [])
  );
  const norm = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const sheet8Keys = new Set(sheet8Rows.map((r) => norm(r.vehicle)).filter(Boolean));
  const overlapWarnings = [];
  for (const e of allEntries) {
    const keys = [norm(e.reg_no), norm(e.code)].filter(Boolean);
    if (keys.some((k) => sheet8Keys.has(k))) {
      overlapWarnings.push({ vehicle: e.reg_no, label: e.label });
    }
  }

  return {
    fixed,
    stays,
    all_entries: allEntries,
    summary: {
      fixed_count: fixed.length,
      stays_count: stays.length,
      total_count: allEntries.length,
      fuel_total: fuelTotal,
      hire_total: hireTotal,
      grand_total: grandTotal,
    },
    sheet8_overlap_warnings: overlapWarnings,
  };
}


/**
 * Preview combined Fuel + Hire cost for 1 or more date ranges of a single vehicle.
 */
function previewMultiRangeCost({ asset_id, ranges = [], hire_rate_mode = 'DAILY_DRY', manual_fuel_rs = null, manual_hire_rs = null }) {
  const validRanges = (Array.isArray(ranges) ? ranges : [])
    .map((rg) => ({
      date_from: String((rg && rg.date_from) || '').slice(0, 10),
      date_to: String((rg && (rg.date_to || rg.date_from)) || '').slice(0, 10),
    }))
    .filter((rg) => /^\d{4}-\d{2}-\d{2}$/.test(rg.date_from) && /^\d{4}-\d{2}-\d{2}$/.test(rg.date_to) && rg.date_to >= rg.date_from);

  if (!Number(asset_id) || validRanges.length === 0) {
    return { ok: false, error: 'Valid vehicle and at least one date range are required' };
  }

  const perRange = [];
  let totalDays = 0, totalLitres = 0, totalIssues = 0, totalFuel = 0, totalHire = 0;
  let anyMinApplied = false;
  let firstOk = null;

  for (let i = 0; i < validRanges.length; i++) {
    const rg = validRanges[i];
    // If manual overrides are provided for a multi-range selection, split proportionally or apply to single range
    const res = previewStayCost({
      asset_id,
      date_from: rg.date_from,
      date_to: rg.date_to,
      hire_rate_mode,
      manual_fuel_rs: validRanges.length === 1 ? manual_fuel_rs : null,
      manual_hire_rs: validRanges.length === 1 ? manual_hire_rs : null,
    });
    if (!res.ok) return res;
    if (!firstOk) firstOk = res;
    perRange.push(res);
    totalDays += res.days;
    totalLitres = r2(totalLitres + res.litres);
    totalIssues += res.fuel_issue_count;
    totalFuel = r2(totalFuel + res.fuel_cost_rs);
    totalHire = r2(totalHire + res.hire_cost_rs);
    if (res.min_applied) anyMinApplied = true;
  }

  if (validRanges.length > 1) {
    if (manual_fuel_rs !== null && manual_fuel_rs !== '' && Number.isFinite(Number(manual_fuel_rs))) {
      totalFuel = r2(manual_fuel_rs);
    }
    if (manual_hire_rs !== null && manual_hire_rs !== '' && Number.isFinite(Number(manual_hire_rs))) {
      totalHire = r2(manual_hire_rs);
    }
  }

  return {
    ok: true,
    asset_id: Number(asset_id),
    reg_no: firstOk.reg_no,
    code: firstOk.code,
    label: firstOk.label,
    range_count: validRanges.length,
    days: totalDays,
    litres: totalLitres,
    fuel_issue_count: totalIssues,
    fuel_cost_rs: totalFuel,
    hire_cost_rs: totalHire,
    min_applied: anyMinApplied,
    hire_basis_detail: validRanges.length === 1
      ? firstOk.hire_basis_detail
      : `${validRanges.length} date ranges (${totalDays} total days) · ${hire_rate_mode}`,
    total_cost_rs: r2(totalFuel + totalHire),
    ranges: perRange,
  };
}

/**
 * Compact vehicle list with rental rate summary for the manual dropdown picker.
 */
function listSelectableVehiclesWithRates() {
  return all(`
    SELECT a.id, a.code, a.ec_code, a.registration, a.brand, a.type, a.status,
           r.rate_basis,
           ROUND(COALESCE(r.km_dry_cents, CASE WHEN UPPER(COALESCE(r.rate_basis,''))='KM' THEN r.dry_rate_cents END, 0) / 100.0, 2) AS km_dry_rs,
           ROUND(COALESCE(r.hr_dry_cents, CASE WHEN UPPER(COALESCE(r.rate_basis,''))='HOURLY' THEN r.dry_rate_cents END, 0) / 100.0, 2) AS hr_dry_rs,
           ROUND(COALESCE(r.dy_dry_cents, CASE WHEN UPPER(COALESCE(r.rate_basis,''))='DAILY' THEN r.dry_rate_cents END, 0) / 100.0, 2) AS dy_dry_rs
      FROM assets a
      LEFT JOIN (
        SELECT asset_id, rate_basis, dry_rate_cents, km_dry_cents, hr_dry_cents, dy_dry_cents
          FROM fleet_rental_rates
         WHERE asset_id IS NOT NULL
         GROUP BY asset_id
      ) r ON r.asset_id = a.id
     WHERE COALESCE(a.status, 'active') != 'disposed'
     ORDER BY a.in_register DESC, COALESCE(NULLIF(a.registration,''), a.code) ASC
  `);
}

module.exports = {
  ALLOWED_HIRE_MODES,
  monthBounds,
  daysBetweenInclusive,
  normalizeHireMode,
  previewStayCost,
  previewMultiRangeCost,
  listSelectableVehiclesWithRates,
  calculateWorkshopVehicleOverheads,
};
