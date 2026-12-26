'use strict';

const { hasCap } = require('../auth');
const { attachVehicleLabels, resolveVehicleIdentity } = require('../vehicle_label');
const { generateUniqueDocNo } = require('./v2_helpers');

function transportOperations(repo, fuelScope, v2Engine) {
  const { get, all, run } = repo;
  const audit = { record: repo.audit };
  const APPROVAL_OVER_PCT = 0.20;
  const CROSS_CHECK_OVER_PCT = 0.15;
  const CROSS_CHECK_UNDER_PCT = 0.35;
  
  const ASSET_FALLBACK_JOIN = `
    LEFT JOIN assets a ON a.id = COALESCE(
      fr.asset_id,
      (SELECT id FROM assets
        WHERE UPPER(code) = UPPER(fr.asset_code)
           OR UPPER(ec_code) = UPPER(fr.asset_code)
           OR UPPER(registration) = UPPER(fr.asset_code)
        LIMIT 1)
    )
  `;
  
  async function getApprovalPolicy() {
    try {
      const row = (await get("SELECT value FROM settings WHERE key = 'fuel.require_transport_approval'"));
      const val = String((row && row.value) || 'SITE_ALL').trim().toUpperCase();
      if (['SITE_ALL', 'ALL', 'OVER_20_PCT'].includes(val)) return val;
    } catch (_) {}
    return 'SITE_ALL';
  }
  
  async function isTransportActor(actor) {
    if (!actor) return false;
    if (Array.isArray(actor.roles) && actor.roles.includes('admin')) return true;
    const scope = (await fuelScope.getFuelScope(actor));
    if (scope.scoped) return false;
    return hasCap(actor, 'fuel.approve_request', 'fuel.approve', 'fuel.approve_site_request', 'fuel.all_sites');
  }
  
  function httpError(status, message, data = null) {
    const err = new Error(message);
    err.status = status;
    if (data) err.data = data;
    return err;
  }
  
  function round1(n) {
    return Math.round(Number(n) * 10) / 10;
  }
  
  function round2(n) {
    return Math.round(Number(n) * 100) / 100;
  }
  
  function todayLocalStr(now = new Date()) {
    // Sri Lanka Standard Time is UTC+5:30 year-round (no DST)
    return new Date(now.getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
  }
  
  function normalizeRequestDate(raw) {
    if (raw === undefined || raw === null) {
      return { requestDate: todayLocalStr(), isManual: false };
    }
    const str = String(raw).trim();
    if (!str) {
      return { requestDate: todayLocalStr(), isManual: false };
    }
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
    if (!m) {
      throw httpError(400, 'Invalid Request Date. Expected YYYY-MM-DD format.');
    }
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    const check = new Date(Date.UTC(year, month - 1, day));
    if (
      check.getUTCFullYear() !== year
      || check.getUTCMonth() + 1 !== month
      || check.getUTCDate() !== day
    ) {
      throw httpError(400, `Invalid calendar Request Date: ${str}`);
    }
    return { requestDate: str, isManual: true };
  }
  
  async function lookupRateCardForAsset(asset) {
    if (!asset) return null;
    const direct = (await get('SELECT * FROM fleet_rental_rates WHERE asset_id = ? ORDER BY updated_at DESC LIMIT 1', asset.id));
    if (direct && (direct.fuel_cons_typ > 0 || direct.fuel_cons_econ > 0 || direct.fuel_cons_heavy > 0)) {
      return direct;
    }
    const cat = String(asset.category || asset.type || '').trim();
    if (!cat) return direct || null;
    const byCategory = (await get(
      `SELECT * FROM fleet_rental_rates
        WHERE UPPER(COALESCE(category_name, '')) = UPPER(?)
          AND (fuel_cons_typ > 0 OR fuel_cons_econ > 0 OR fuel_cons_heavy > 0)
        ORDER BY updated_at DESC LIMIT 1`,
      cat
    ));
    return byCategory || direct || null;
  }
  
  async function calculateRecommendedFuel({
    assetCode,
    assetId,
    vehicleCode,
    meterReading,
    prevMeterReading,
    approxKm,
    issueDate,
  } = {}) {
    const meterCheck = (await v2Engine.checkMeterReading({
      assetCode,
      assetId,
      vehicleCode,
      meterReading,
      issueDate,
    }));
  
    const resolvedAsset = meterCheck.found
      ? (await get('SELECT * FROM assets WHERE id = ?', meterCheck.asset.id))
      : (await v2Engine.resolveVehicle(assetCode || assetId || vehicleCode));
  
    const fallbackRateCard = (!meterCheck.band || (!meterCheck.band.rawTyp && !meterCheck.band.rawEcon))
      ? (await lookupRateCardForAsset(resolvedAsset))
      : null;
  
    const meterType = meterCheck.asset
      ? meterCheck.asset.meter_type
      : v2Engine.inferMeterType(resolvedAsset, fallbackRateCard);
    const basis = (meterCheck.band && meterCheck.band.basis)
      || (fallbackRateCard && fallbackRateCard.fuel_cons_basis)
      || (meterType === 'KM' ? 'km' : 'hr');
    const displayUnit = basis === 'km' ? 'km/L' : 'L/hr';
  
    let band = meterCheck.band;
    if ((!band || (!band.rawTyp && !band.rawEcon)) && fallbackRateCard) {
      const econDisp = v2Engine.toDisplayRate(fallbackRateCard.fuel_cons_econ, basis);
      const typDisp = v2Engine.toDisplayRate(fallbackRateCard.fuel_cons_typ, basis);
      const heavyDisp = v2Engine.toDisplayRate(fallbackRateCard.fuel_cons_heavy, basis);
      band = {
        econ: econDisp != null ? round2(econDisp) : null,
        typ: typDisp != null ? round2(typDisp) : null,
        heavy: heavyDisp != null ? round2(heavyDisp) : null,
        rawEcon: fallbackRateCard.fuel_cons_econ,
        rawTyp: fallbackRateCard.fuel_cons_typ,
        rawHeavy: fallbackRateCard.fuel_cons_heavy,
        basis,
        unit: displayUnit,
        displayUnit,
        econDisplay: econDisp != null ? round2(econDisp) : null,
        typDisplay: typDisp != null ? round2(typDisp) : null,
        heavyDisplay: heavyDisp != null ? round2(heavyDisp) : null,
      };
    }
  
    const assetBaseline = (!meterCheck.previous && resolvedAsset && Number(resolvedAsset.current_hours) > 0)
      ? Number(resolvedAsset.current_hours)
      : null;
    const previous = meterCheck.previous || (assetBaseline != null ? {
      value: assetBaseline,
      reading: assetBaseline,
      reading_date: String(resolvedAsset.updated_at || '').slice(0, 10) || null,
      date: String(resolvedAsset.updated_at || '').slice(0, 10) || null,
      source: 'ASSET_REGISTER',
    } : null);
  
    const prevMeter = prevMeterReading !== undefined && prevMeterReading !== null && prevMeterReading !== ''
      ? Number(prevMeterReading)
      : (previous && previous.value != null ? Number(previous.value) : null);
  
    const currMeter = meterReading !== undefined && meterReading !== null && meterReading !== ''
      ? Number(meterReading)
      : null;
  
    let meterOk = meterCheck.ok;
    let meterWarning = meterCheck.warning;
    let meterDelta = null;
    if (currMeter != null && Number.isFinite(currMeter) && prevMeter != null && Number.isFinite(prevMeter)) {
      meterDelta = round1(currMeter - prevMeter);
      if (currMeter < prevMeter) {
        meterOk = false;
        meterWarning = meterWarning || `Meter reading ${currMeter} is below previous reading ${prevMeter}.`;
      }
    }
  
    const manualApprox = approxKm !== undefined && approxKm !== null && approxKm !== '' ? Number(approxKm) : null;
    const effApproxKm = manualApprox != null && Number.isFinite(manualApprox) && manualApprox > 0
      ? round1(manualApprox)
      : (meterDelta != null && meterDelta > 0 ? meterDelta : 0);
  
    const normRate = band
      ? (band.rawTyp != null && band.rawTyp > 0 ? Number(band.rawTyp)
        : (band.rawEcon != null && band.rawEcon > 0 ? Number(band.rawEcon) : null))
      : null;
  
    const recommendedLitres = effApproxKm > 0 && normRate != null && normRate > 0
      ? round1(effApproxKm * normRate)
      : null;
  
    const recommendedBand = effApproxKm > 0 && band ? {
      econ: band.rawEcon > 0 ? round1(effApproxKm * Number(band.rawEcon)) : null,
      typ: recommendedLitres,
      heavy: band.rawHeavy > 0 ? round1(effApproxKm * Number(band.rawHeavy)) : null,
    } : null;
  
    return {
      found: !!resolvedAsset,
      ok: meterOk,
      warning: meterWarning,
      asset: meterCheck.asset ? {
        ...meterCheck.asset,
        ec_code: (resolvedAsset && resolvedAsset.ec_code) || meterCheck.asset.ec_code || null,
        display: resolveVehicleIdentity(resolvedAsset || meterCheck.asset).display,
      } : (resolvedAsset ? {
        id: resolvedAsset.id,
        code: resolvedAsset.code || resolvedAsset.ec_code,
        ec_code: resolvedAsset.ec_code || null,
        registration: resolvedAsset.registration,
        display: resolveVehicleIdentity(resolvedAsset).display,
        category: resolvedAsset.category,
        meter_type: meterType,
      } : null),
      previous,
      prevMeter,
      meterReading: currMeter,
      meterType,
      basis,
      meterDelta: meterDelta != null && meterDelta >= 0 ? meterDelta : null,
      approxKm: effApproxKm,
      usedMeterDelta: !(manualApprox != null && manualApprox > 0) && meterDelta != null && meterDelta > 0,
      normRate,
      displayNorm: band ? (band.typDisplay != null ? band.typDisplay : band.econDisplay) : null,
      displayUnit,
      recommendedLitres,
      recommendedBand,
      band,
    };
  }
  
  function computeCrossCheck({
    actualLitres,
    recommendedLitres,
    tripTotalFuel,
    requestedLitres,
    isFullTank = false,
    prevMeterReading = null,
    issueMeterReading = null,
    meterFaulty = false,
  } = {}) {
    const actual = Number(actualLitres);
    const rec = recommendedLitres != null && Number(recommendedLitres) > 0 ? Number(recommendedLitres) : null;
    const trip = tripTotalFuel != null && Number(tripTotalFuel) > 0 ? Number(tripTotalFuel) : null;
    const req = requestedLitres != null && Number(requestedLitres) > 0 ? Number(requestedLitres) : null;
  
    const varianceLitres = rec != null ? round1(actual - rec) : null;
    const variancePct = rec != null && rec > 0 ? round1(((actual - rec) / rec) * 100) : null;
    const tripVarianceLitres = trip != null ? round1(actual - trip) : null;
  
    const flags = [];
    if (meterFaulty) {
      flags.push('METER_FAULTY');
    } else if (
      prevMeterReading != null
      && issueMeterReading != null
      && Number(prevMeterReading) > 0
      && Number(issueMeterReading) === Number(prevMeterReading)
      && actual > 10
    ) {
      flags.push('METER_MISMATCH');
    }
    if (!isFullTank && req != null && actual > req * 1.1) {
      flags.push('OVER_REQUESTED');
    }
    if (rec == null) {
      flags.push('NO_NORM');
    } else {
      if (actual > rec * (1 + CROSS_CHECK_OVER_PCT)) flags.push('OVER_RECOMMENDED');
      if (actual < rec * (1 - CROSS_CHECK_UNDER_PCT)) flags.push('UNDER_RECOMMENDED');
    }
  
    let crossCheckStatus = 'OK';
    if (flags.includes('METER_MISMATCH')) crossCheckStatus = 'METER_MISMATCH';
    else if (flags.includes('OVER_REQUESTED')) crossCheckStatus = 'OVER_REQUESTED';
    else if (flags.includes('OVER_RECOMMENDED')) crossCheckStatus = 'OVER_RECOMMENDED';
    else if (flags.includes('METER_FAULTY')) crossCheckStatus = 'METER_FAULTY';
    else if (flags.includes('UNDER_RECOMMENDED')) crossCheckStatus = 'UNDER_RECOMMENDED';
    else if (flags.includes('NO_NORM')) crossCheckStatus = 'NO_NORM';
  
    return {
      varianceLitres,
      variancePct,
      tripVarianceLitres,
      crossCheckStatus,
      flags,
    };
  }
  
  /**
   * Compute Actual Consumption & Standard comparison for a single Cross-Check row.
   * Aligns strictly with WorkshopOne unit conventions:
   *   - KM-based road vehicles: `Total Running km / Fuel Qty L` -> `X.XX km/L` (higher is better)
   *   - HR-based machinery:     `Fuel Qty L / Total Running hr` -> `X.XX L/hr` (lower is better)
   * Guards against division by zero, null, negative, and non-finite inputs.
   */
  function computeActualConsumption(row = {}) {
    const basisRaw = String(row.consumption_basis || '').trim().toLowerCase();
    const meterTypeRaw = String(row.meter_type || '').trim().toUpperCase();
    const basis = basisRaw === 'km' || (!basisRaw && meterTypeRaw === 'KM') ? 'km' : 'hr';
    const unit = basis === 'km' ? 'km/L' : 'L/hr';
    const runningUnit = basis === 'km' ? 'km' : 'hr';
  
    const meterFaulty = !!(row.meter_faulty || row.issue_meter_faulty || row.request_meter_faulty);
    const prevM = row.prev_meter_reading != null && row.prev_meter_reading !== '' ? Number(row.prev_meter_reading) : null;
    const issM = row.issue_meter_reading != null && row.issue_meter_reading !== '' ? Number(row.issue_meter_reading) : null;
    const reqM = row.request_meter_reading != null && row.request_meter_reading !== '' ? Number(row.request_meter_reading) : null;
    const approx = row.approx_km != null && row.approx_km !== '' ? Number(row.approx_km) : null;
  
    let totalRunning = null;
    if (
      !meterFaulty
      && Number.isFinite(prevM) && prevM >= 0
      && Number.isFinite(issM) && issM > prevM
      && (reqM == null || !Number.isFinite(reqM) || issM !== reqM)
    ) {
      totalRunning = round1(issM - prevM);
    } else if (Number.isFinite(approx) && approx > 0) {
      totalRunning = round1(approx);
    } else if (!meterFaulty && Number.isFinite(prevM) && prevM >= 0) {
      const endM = Number.isFinite(issM) ? issM : (Number.isFinite(reqM) ? reqM : null);
      if (Number.isFinite(endM) && endM > prevM) {
        totalRunning = round1(endM - prevM);
      }
    }
    if (!Number.isFinite(totalRunning) || totalRunning <= 0) totalRunning = null;
  
    const rawFuel = row.actual_litres != null && row.actual_litres !== '' ? Number(row.actual_litres) : null;
    const fuelLitres = Number.isFinite(rawFuel) && rawFuel > 0 ? round2(rawFuel) : null;
  
    let actualConsumption = null;
    if (totalRunning != null && totalRunning > 0 && fuelLitres != null && fuelLitres > 0) {
      const val = basis === 'km' ? (totalRunning / fuelLitres) : (fuelLitres / totalRunning);
      if (Number.isFinite(val) && val > 0) {
        actualConsumption = round2(val);
      }
    }
  
    let standardConsumption = null;
    const rawNorm = row.consumption_norm != null && row.consumption_norm !== '' ? Number(row.consumption_norm) : null;
    if (Number.isFinite(rawNorm) && rawNorm > 0) {
      const disp = v2Engine.toDisplayRate(rawNorm, basis);
      if (Number.isFinite(disp) && disp > 0) standardConsumption = round2(disp);
    } else if (totalRunning != null && totalRunning > 0 && row.recommended_litres != null && Number(row.recommended_litres) > 0) {
      const recL = Number(row.recommended_litres);
      const derived = basis === 'km' ? (totalRunning / recL) : (recL / totalRunning);
      if (Number.isFinite(derived) && derived > 0) standardConsumption = round2(derived);
    }
  
    let status = 'NA';
    let varianceDelta = null;
    let variancePct = null;
    if (actualConsumption != null) {
      if (standardConsumption == null || standardConsumption <= 0) {
        status = 'NO_STANDARD';
      } else {
        varianceDelta = round2(actualConsumption - standardConsumption);
        const overFuelRatio = basis === 'km'
          ? (standardConsumption / actualConsumption) - 1
          : (actualConsumption / standardConsumption) - 1;
        variancePct = Number.isFinite(overFuelRatio) ? round1(overFuelRatio * 100) : null;
        if (overFuelRatio > CROSS_CHECK_OVER_PCT) {
          status = 'HIGH';
        } else if (overFuelRatio > 0.001) {
          status = 'WATCH';
        } else {
          status = 'NORMAL';
        }
      }
    }
  
    return {
      basis,
      unit,
      running_unit: runningUnit,
      total_running: totalRunning,
      fuel_qty_litres: fuelLitres,
      actual_consumption: actualConsumption,
      actual_consumption_display: actualConsumption != null ? `${actualConsumption.toFixed(2)} ${unit}` : '—',
      standard_consumption: standardConsumption,
      standard_consumption_display: standardConsumption != null ? `${standardConsumption.toFixed(2)} ${unit}` : '—',
      consumption_variance_delta: varianceDelta,
      consumption_over_pct: variancePct,
      consumption_status: status,
    };
  }
  
  function summarizeBucketConsumption(rows, basis) {
    const unit = basis === 'km' ? 'km/L' : 'L/hr';
    const runningUnit = basis === 'km' ? 'km' : 'hr';
  
    let validCount = 0;
    let totalRunning = 0;
    let totalFuelLitres = 0;
    let recRunning = 0;
    let recFuelLitres = 0;
    let fullTankCount = 0;
    let fullTankRunning = 0;
    let fullTankFuelLitres = 0;
    let highCount = 0;
    let watchCount = 0;
    let normalCount = 0;
  
    for (const r of rows) {
      if (r.consumption_basis_resolved !== basis) continue;
      if (r.consumption_status === 'HIGH') highCount++;
      else if (r.consumption_status === 'WATCH') watchCount++;
      else if (r.consumption_status === 'NORMAL') normalCount++;
  
      if (r.total_running != null && r.total_running > 0 && r.fuel_qty_litres != null && r.fuel_qty_litres > 0) {
        validCount++;
        totalRunning += r.total_running;
        totalFuelLitres += r.fuel_qty_litres;
        if (r.is_full_tank) {
          fullTankCount++;
          fullTankRunning += r.total_running;
          fullTankFuelLitres += r.fuel_qty_litres;
        }
        if (r.recommended_litres != null && Number(r.recommended_litres) > 0) {
          recRunning += r.total_running;
          recFuelLitres += Number(r.recommended_litres);
        } else if (r.standard_consumption != null && r.standard_consumption > 0) {
          recRunning += r.total_running;
          recFuelLitres += basis === 'km'
            ? (r.total_running / r.standard_consumption)
            : (r.total_running * r.standard_consumption);
        }
      }
    }
  
    const calcRate = (runVal, fuelVal) => {
      if (!(runVal > 0) || !(fuelVal > 0)) return null;
      const raw = basis === 'km' ? (runVal / fuelVal) : (fuelVal / runVal);
      return Number.isFinite(raw) && raw > 0 ? round2(raw) : null;
    };
  
    const actualConsumption = calcRate(totalRunning, totalFuelLitres);
    const fullTankActualConsumption = calcRate(fullTankRunning, fullTankFuelLitres);
    const standardConsumption = calcRate(recRunning, recFuelLitres);
  
    let status = 'NA';
    let overPct = null;
    if (actualConsumption != null) {
      if (standardConsumption == null || standardConsumption <= 0) {
        status = 'NO_STANDARD';
      } else {
        const overFuelRatio = basis === 'km'
          ? (standardConsumption / actualConsumption) - 1
          : (actualConsumption / standardConsumption) - 1;
        overPct = Number.isFinite(overFuelRatio) ? round1(overFuelRatio * 100) : null;
        if (overFuelRatio > CROSS_CHECK_OVER_PCT) status = 'HIGH';
        else if (overFuelRatio > 0.001) status = 'WATCH';
        else status = 'NORMAL';
      }
    }
  
    return {
      basis,
      unit,
      runningUnit,
      validCount,
      totalRunning: round1(totalRunning),
      totalFuelLitres: round2(totalFuelLitres),
      actualConsumption,
      actualConsumptionDisplay: actualConsumption != null ? `${actualConsumption.toFixed(2)} ${unit}` : '—',
      fullTankCount,
      fullTankRunning: round1(fullTankRunning),
      fullTankFuelLitres: round2(fullTankFuelLitres),
      fullTankActualConsumption,
      fullTankActualConsumptionDisplay: fullTankActualConsumption != null ? `${fullTankActualConsumption.toFixed(2)} ${unit}` : '—',
      standardConsumption,
      standardConsumptionDisplay: standardConsumption != null ? `${standardConsumption.toFixed(2)} ${unit}` : '—',
      overPct,
      status,
      highCount,
      watchCount,
      normalCount,
    };
  }
  
  function hydrateRequestRow(row) {
    if (!row) return null;
    let fallbackDate = null;
    if (!row.request_date && row.requested_at) {
      const raw = String(row.requested_at).trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
        fallbackDate = raw;
      } else {
        const iso = raw.replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? '' : 'Z');
        const parsed = new Date(iso);
        fallbackDate = !Number.isNaN(parsed.getTime()) ? todayLocalStr(parsed) : raw.slice(0, 10);
      }
    }
    return attachVehicleLabels({
      ...row,
      request_date: row.request_date || fallbackDate,
      is_full_tank: !!row.is_full_tank,
      needs_approval: !!row.needs_approval,
      exceeds_norm: !!row.exceeds_norm,
      meter_faulty: !!row.meter_faulty,
    });
  }
  
  async function getRequestById(id) {
    const row = (await get(`
      SELECT fr.*,
             COALESCE(p.name, tp.name, 'Central') AS project_name,
             COALESCE(p.code, tp.code) AS project_code,
             t.name AS target_tank_name,
             t.code AS target_tank_code,
             t.fuel_type AS target_tank_fuel_type,
             COALESCE(u1.full_name, u1.username) AS requester_name,
             COALESCE(u2.full_name, u2.username) AS approver_name,
             COALESCE(u3.full_name, u3.username) AS fulfilled_by_name,
             fi.issue_no AS linked_issue_no,
             fi.litres AS linked_issue_litres,
             fi.issue_date AS linked_issue_date,
             fi.variance_litres AS linked_variance_litres,
             fi.variance_pct AS linked_variance_pct,
             fi.cross_check_status AS linked_cross_check_status,
             fi.total_cost_cents AS linked_total_cost_cents,
             a.category AS asset_category,
             a.code AS asset_master_code,
             a.ec_code AS asset_ec_code,
             a.registration AS asset_registration
        FROM fuel_requests fr
        LEFT JOIN fuel_tanks t ON t.id = fr.target_tank_id
        LEFT JOIN projects p ON p.id = fr.project_id
        LEFT JOIN projects tp ON tp.id = t.project_id
        ${ASSET_FALLBACK_JOIN}
        LEFT JOIN users u1 ON u1.id = fr.requested_by
        LEFT JOIN users u2 ON u2.id = fr.approved_by
        LEFT JOIN users u3 ON u3.id = fr.fulfilled_by
        LEFT JOIN fuel_issues fi ON fi.id = fr.fuel_issue_id AND COALESCE(fi.is_voided, FALSE) = FALSE
       WHERE fr.id = ?
    `, String(id)));
    return hydrateRequestRow(row);
  }
  
  async function createTransportRequest(payload = {}, actor = null) {
    const actorId = actor && actor.id ? actor.id : 1;
    const assetInput = payload.assetCode || payload.vehicleCode || payload.assetId;
    if (!assetInput) {
      throw httpError(400, 'Vehicle / Machine code is required');
    }
  
    const meterFaulty = !!(payload.meterFaulty ?? payload.meter_faulty);
    const meterFaultReason = String(payload.meterFaultReason ?? payload.meter_fault_reason ?? '').trim() || null;
    const rawMeter = payload.meterReading ?? payload.meter_reading;
    const meterVal = !meterFaulty && rawMeter != null && rawMeter !== '' ? Number(rawMeter) : null;
    if (meterFaulty) {
      if (!meterFaultReason || meterFaultReason.length < 3) {
        throw httpError(400, 'Faulty meter reason (at least 3 characters) is required when Meter Faulty is marked');
      }
    } else if (!Number.isFinite(meterVal) || meterVal <= 0) {
      throw httpError(400, 'Current Running Chart meter reading (> 0) is required (or mark Meter Faulty with a reason)');
    }
  
    const { requestDate, isManual: isManualDate } = normalizeRequestDate(
      payload.requestDate !== undefined ? payload.requestDate : payload.request_date
    );
  
    const isFullTank = !!(payload.isFullTank ?? payload.is_full_tank);
    const sourceMode = String(payload.sourceMode || payload.source_mode || 'TANK').toUpperCase() === 'STATION'
      ? 'STATION'
      : 'TANK';
  
    const calc = (await calculateRecommendedFuel({
      assetCode: payload.assetCode || payload.vehicleCode,
      assetId: payload.assetId,
      meterReading: meterFaulty ? null : meterVal,
      prevMeterReading: payload.prevMeterReading,
      approxKm: payload.approxKm,
      issueDate: payload.issueDate || (isManualDate ? `${requestDate} 23:59:59` : undefined),
    }));
  
    // Road vehicles (KM) require a Running Chart No; heavy site machines (HOURS) allow optional Running Chart / Machine Log #
    const rawRc = String(payload.runningChartNo || payload.running_chart_no || '').trim();
    if (!rawRc && calc.meterType !== 'HOURS') {
      throw httpError(400, 'Running Chart No is required for road vehicles');
    }
    const runningChartNo = rawRc || null;
  
    if (!meterFaulty && !calc.ok && !payload.ignoreMeterWarning) {
      throw httpError(400, calc.warning || 'Meter reading cannot go backwards below last recorded reading', {
        meterGuardFailed: true,
        previous: calc.previous,
      });
    }
  
    const rawTripFuel = payload.tripTotalFuel ?? payload.trip_total_fuel ?? payload.requestedLitres ?? payload.requested_litres;
    const tripFuelNum = rawTripFuel !== undefined && rawTripFuel !== null && rawTripFuel !== '' ? Number(rawTripFuel) : null;
  
    if (!isFullTank && (tripFuelNum == null || !Number.isFinite(tripFuelNum) || tripFuelNum <= 0)) {
      throw httpError(400, 'Trip Total Fuel (requested litres > 0) is required unless Full Tank mode is enabled');
    }
  
    const requestedLitres = tripFuelNum != null && Number.isFinite(tripFuelNum) && tripFuelNum > 0
      ? round1(tripFuelNum)
      : (calc.recommendedLitres != null && calc.recommendedLitres > 0 ? calc.recommendedLitres : 0);
  
    let targetTank = null;
    if (sourceMode === 'TANK') {
      const reqTankId = payload.targetTankId || payload.tankId || payload.sourceTankId;
      if (!reqTankId) {
        throw httpError(400, 'Target Site Pump / Tank must be selected for site fuel requests');
      }
      targetTank = (await get('SELECT * FROM fuel_tanks WHERE id = ? AND active = TRUE', String(reqTankId)));
      if (!targetTank) {
        throw httpError(404, `Selected fuel tank/pump not found or inactive: ${reqTankId}`);
      }
    }
  
    const stationName = sourceMode === 'STATION'
      ? String(payload.stationName || payload.station_name || '').trim()
      : null;
    if (sourceMode === 'STATION' && !stationName) {
      throw httpError(400, 'Filling Station name is required for external station requests');
    }
  
    const resolvedAsset = calc.asset
      ? (await get('SELECT * FROM assets WHERE id = ?', calc.asset.id))
      : (await v2Engine.resolveVehicle(assetInput));
  
    const projectId = payload.projectId != null && payload.projectId !== ''
      ? Number(payload.projectId)
      : (targetTank && targetTank.project_id)
        || (resolvedAsset && resolvedAsset.current_project_id)
        || (actor && actor.project_id)
        || null;
  
    const recLitres = calc.recommendedLitres;
    const exceedsBand = recLitres != null && recLitres > 0 && tripFuelNum != null && tripFuelNum > recLitres * (1 + APPROVAL_OVER_PCT);
    const transportActor = (await isTransportActor(actor));
    const requestedChannel = transportActor ? 'TRANSPORT' : 'SITE';
    const policy = (await getApprovalPolicy());
    const requiresTransportGate = (policy === 'ALL') || (policy === 'SITE_ALL' && requestedChannel === 'SITE');
    const needsApproval = (exceedsBand || requiresTransportGate) ? 1 : 0;
    const initialStatus = needsApproval ? 'PENDING' : 'APPROVED';
    const initialApprovedLitres = initialStatus === 'APPROVED' && !isFullTank && requestedLitres > 0 ? requestedLitres : null;
  
    const reqId = `freq-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const reqNo = await generateUniqueDocNo(
      async (candidate) => Boolean(await get('SELECT 1 FROM fuel_requests WHERE request_no = ? LIMIT 1', candidate)),
      { prefix: 'FR', year: requestDate.slice(0, 4), digits: 6 },
    );
    const fuelType = String(payload.fuelType || (targetTank && targetTank.fuel_type) || 'AUTO_DIESEL').toUpperCase();
    const resolvedCode = resolvedAsset
      ? (resolvedAsset.code || resolvedAsset.ec_code || resolvedAsset.registration)
      : String(assetInput).trim().toUpperCase();
  
    (await run(`
      INSERT INTO fuel_requests (
        id, request_no, request_date, asset_id, asset_code, project_id, target_tank_id, source_mode, station_name,
        fuel_type, requested_litres, approved_litres, meter_reading, prev_meter_reading, meter_type,
        meter_faulty, meter_fault_reason,
        approx_km, consumption_norm, consumption_basis, recommended_litres, trip_total_fuel,
        is_full_tank, needs_approval, exceeds_norm, requested_channel, running_chart_no, driver_name, trip_purpose,
        reason, notes, status, requested_by, requested_at, approved_by, approved_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?,
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, CURRENT_TIMESTAMP, ?, CASE WHEN ? = 'APPROVED' THEN CURRENT_TIMESTAMP ELSE NULL END
      )
    `,
      reqId, reqNo, requestDate, resolvedAsset ? resolvedAsset.id : null, resolvedCode, projectId,
      targetTank ? targetTank.id : null, sourceMode, stationName,
      fuelType, requestedLitres, initialApprovedLitres, meterFaulty ? null : meterVal, calc.prevMeter, calc.meterType,
      meterFaulty ? 1 : 0, meterFaulty ? meterFaultReason : null,
      calc.approxKm || 0, calc.normRate, calc.basis, recLitres, tripFuelNum != null ? round1(tripFuelNum) : null,
      isFullTank, needsApproval, exceedsBand ? 1 : 0, requestedChannel, runningChartNo,
      payload.driverName ? String(payload.driverName).trim() : null,
      payload.tripPurpose ? String(payload.tripPurpose).trim() : null,
      payload.reason || payload.tripPurpose || (runningChartNo ? `Running Chart ${runningChartNo}` : 'Site Machine Fuel Request'),
      payload.notes ? String(payload.notes).trim() : null,
      initialStatus, actorId,
      initialStatus === 'APPROVED' ? actorId : null,
      initialStatus
    ));
  
    try {
      (await audit.record({
        userId: actorId,
        entity: 'fuel_request',
        entityId: null,
        action: 'fuel.request.created',
        after: {
          requestNo: reqNo,
          requestDate,
          isManualDate,
          assetCode: resolvedCode,
          runningChartNo,
          requestedChannel,
          exceedsNorm: exceedsBand,
          meterFaulty,
          meterFaultReason,
          approxKm: calc.approxKm,
          recommendedLitres: recLitres,
          tripTotalFuel: tripFuelNum,
          isFullTank,
          status: initialStatus,
          targetTankId: targetTank ? targetTank.id : null,
        },
      }));
    } catch (_) {}
  
    return (await getRequestById(reqId));
  }
  
  async function reviewTransportRequest(requestId, payload = {}, actor = null) {
    const actorId = actor && actor.id ? actor.id : 1;
    const isAdmin = Boolean(actor && Array.isArray(actor.roles) && actor.roles.includes('admin'));
    const fr = (await get('SELECT * FROM fuel_requests WHERE id = ?', String(requestId)));
    if (!fr) throw httpError(404, 'Fuel request not found');
  
    const isApprove = String(payload.action || '').toUpperCase().startsWith('APPROV');
    const canApproveOver = isAdmin || hasCap(actor, 'fuel.approve_request', 'fuel.approve');
    const canApproveSite = canApproveOver || hasCap(actor, 'fuel.approve_site_request');
    if (!canApproveSite) {
      throw httpError(403, 'You do not have permission to review Transport fuel requests.');
    }
  
    if (!isApprove) {
      if (fr.status === 'FULFILLED') {
        throw httpError(409, 'Cannot reject a request that has already been fulfilled at the pump');
      }
      const rejectionReason = String(payload.rejectionReason ?? payload.reviewNote ?? payload.review_note ?? '').trim() || 'Rejected';
      (await run(`
        UPDATE fuel_requests
           SET status = 'REJECTED',
               approved_by = ?,
               approved_at = CURRENT_TIMESTAMP,
               rejection_reason = ?,
               review_note = ?
         WHERE id = ?
      `, actorId, rejectionReason, rejectionReason, fr.id));
      try {
        (await audit.record({ userId: actorId, entity: 'fuel_request', entityId: null, action: 'fuel.request.rejected', reason: rejectionReason }));
      } catch (_) {}
      return (await getRequestById(fr.id));
    }
  
    if (fr.status === 'FULFILLED') {
      throw httpError(409, 'This fuel request is already fulfilled');
    }
    if (fr.status === 'CANCELLED' || fr.status === 'REJECTED') {
      throw httpError(409, `Cannot approve a request in status '${fr.status}'`);
    }
  
    const exceedsNorm = Boolean(fr.exceeds_norm);
    if (exceedsNorm && !canApproveOver) {
      throw httpError(403, 'Over-norm (>20%) requests require Transport Manager, Assistant Transport Manager, or Operations Manager approval.');
    }
    if (!isAdmin && Number(fr.requested_by) === Number(actorId) && (exceedsNorm || fr.requested_channel === 'SITE')) {
      throw httpError(403, 'Segregation of Duties: You cannot self-approve this fuel request.');
    }
  
    const rawApproved = payload.approvedLitres ?? payload.approved_litres;
    let approvedLitres = fr.approved_litres;
    if (rawApproved !== undefined && rawApproved !== null && rawApproved !== '') {
      const num = Number(rawApproved);
      if (!Number.isFinite(num) || num <= 0) {
        throw httpError(400, 'Approved Litres must be greater than 0');
      }
      approvedLitres = round1(num);
    } else if (!fr.is_full_tank && fr.requested_litres > 0) {
      approvedLitres = fr.approved_litres || fr.requested_litres;
    }
  
    let sourceMode = fr.source_mode || 'TANK';
    if (payload.sourceMode || payload.source_mode) {
      sourceMode = String(payload.sourceMode || payload.source_mode).toUpperCase() === 'STATION' ? 'STATION' : 'TANK';
    }
  
    let targetTankId = fr.target_tank_id;
    let stationName = fr.station_name;
    let projectId = fr.project_id;
  
    if (sourceMode === 'TANK') {
      const reqTankId = payload.targetTankId !== undefined ? payload.targetTankId : (payload.sourceTankId !== undefined ? payload.sourceTankId : fr.target_tank_id);
      if (!reqTankId) {
        throw httpError(400, 'Target Site Pump / Tank must be selected for TANK source');
      }
      const tank = (await get('SELECT * FROM fuel_tanks WHERE id = ? AND active = TRUE', String(reqTankId)));
      if (!tank) {
        throw httpError(404, `Selected fuel tank/pump not found or inactive: ${reqTankId}`);
      }
      targetTankId = tank.id;
      stationName = null;
      if (payload.targetTankId && String(payload.targetTankId) !== String(fr.target_tank_id || '') && tank.project_id) {
        projectId = tank.project_id;
      }
    } else {
      const reqStation = String(payload.stationName ?? fr.station_name ?? '').trim();
      if (!reqStation) {
        throw httpError(400, 'Filling Station name is required when reassigning to External Filling Station');
      }
      stationName = reqStation;
      targetTankId = null;
    }
  
    const reviewNote = payload.reviewNote !== undefined || payload.review_note !== undefined
      ? (String(payload.reviewNote ?? payload.review_note ?? '').trim() || null)
      : fr.review_note;
  
    (await run(`
      UPDATE fuel_requests
         SET status = 'APPROVED',
             approved_by = ?,
             approved_at = CURRENT_TIMESTAMP,
             approved_litres = ?,
             source_mode = ?,
             target_tank_id = ?,
             station_name = ?,
             project_id = ?,
             review_note = ?
       WHERE id = ?
    `, actorId, approvedLitres, sourceMode, targetTankId, stationName, projectId, reviewNote, fr.id));
  
    try {
      (await audit.record({
        userId: actorId,
        entity: 'fuel_request',
        entityId: null,
        action: 'fuel.request.approved',
        after: {
          approvedLitres,
          requestedLitres: fr.requested_litres,
          sourceMode,
          targetTankId,
          stationName,
          reviewNote,
        },
      }));
    } catch (_) {}
  
    return (await getRequestById(fr.id));
  }
  
  async function listTransportRequests({
    status = 'ALL',
    projectId = null,
    tankId = null,
    allowedTankIds = null,
    scopedProjectId = null,
    assetCode = null,
    search = null,
    queueOnly = false,
    limit = 150,
  } = {}) {
    const conds = [];
    const params = [];
  
    if (Array.isArray(allowedTankIds)) {
      if (allowedTankIds.length > 0 && scopedProjectId != null) {
        const marks = allowedTankIds.map(() => '?').join(',');
        conds.push(`(fr.target_tank_id IN (${marks}) OR (fr.target_tank_id IS NULL AND COALESCE(fr.project_id, t.project_id) = ?))`);
        params.push(...allowedTankIds, Number(scopedProjectId));
      } else if (allowedTankIds.length > 0) {
        const marks = allowedTankIds.map(() => '?').join(',');
        conds.push(`fr.target_tank_id IN (${marks})`);
        params.push(...allowedTankIds);
      } else if (scopedProjectId != null) {
        conds.push('COALESCE(fr.project_id, t.project_id) = ?');
        params.push(Number(scopedProjectId));
      } else {
        conds.push('1 = 0');
      }
    } else if (scopedProjectId != null) {
      conds.push('COALESCE(fr.project_id, t.project_id) = ?');
      params.push(Number(scopedProjectId));
    }
  
    if (queueOnly) {
      conds.push("fr.status = 'APPROVED'");
    } else if (status && status !== 'ALL') {
      const up = String(status).toUpperCase();
      if (up === 'OPEN') {
        conds.push("fr.status IN ('PENDING', 'APPROVED')");
      } else {
        conds.push('UPPER(fr.status) = ?');
        params.push(up);
      }
    }
  
    if (projectId != null && projectId !== '' && projectId !== 'ALL') {
      conds.push('COALESCE(fr.project_id, t.project_id) = ?');
      params.push(Number(projectId));
    }
    if (tankId != null && tankId !== '' && tankId !== 'ALL') {
      conds.push('fr.target_tank_id = ?');
      params.push(String(tankId));
    }
    if (assetCode) {
      const q = `%${String(assetCode).trim()}%`;
      conds.push(`(
        UPPER(fr.asset_code) LIKE UPPER(?)
        OR UPPER(COALESCE(a.code, '')) LIKE UPPER(?)
        OR UPPER(COALESCE(a.ec_code, '')) LIKE UPPER(?)
        OR UPPER(COALESCE(a.registration, '')) LIKE UPPER(?)
      )`);
      params.push(q, q, q, q);
    }
    if (search) {
      const q = `%${String(search).trim()}%`;
      conds.push(`(
        UPPER(fr.request_no) LIKE UPPER(?)
        OR UPPER(fr.asset_code) LIKE UPPER(?)
        OR UPPER(COALESCE(a.code, '')) LIKE UPPER(?)
        OR UPPER(COALESCE(a.ec_code, '')) LIKE UPPER(?)
        OR UPPER(COALESCE(a.registration, '')) LIKE UPPER(?)
        OR UPPER(COALESCE(fr.running_chart_no, '')) LIKE UPPER(?)
        OR UPPER(COALESCE(fr.driver_name, '')) LIKE UPPER(?)
        OR UPPER(COALESCE(fr.trip_purpose, '')) LIKE UPPER(?)
      )`);
      params.push(q, q, q, q, q, q, q, q);
    }
  
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const lim = Math.min(500, Math.max(1, Number(limit) || 150));
  
    const rows = (await all(`
      SELECT fr.*,
             COALESCE(p.name, tp.name, 'Central') AS project_name,
             COALESCE(p.code, tp.code) AS project_code,
             t.name AS target_tank_name,
             t.code AS target_tank_code,
             t.fuel_type AS target_tank_fuel_type,
             COALESCE(u1.full_name, u1.username) AS requester_name,
             COALESCE(u2.full_name, u2.username) AS approver_name,
             COALESCE(u3.full_name, u3.username) AS fulfilled_by_name,
             fi.issue_no AS linked_issue_no,
             fi.litres AS linked_issue_litres,
             fi.issue_date AS linked_issue_date,
             fi.variance_litres AS linked_variance_litres,
             fi.variance_pct AS linked_variance_pct,
             fi.cross_check_status AS linked_cross_check_status,
             fi.total_cost_cents AS linked_total_cost_cents,
             a.category AS asset_category,
             a.code AS asset_master_code,
             a.ec_code AS asset_ec_code,
             a.registration AS asset_registration
        FROM fuel_requests fr
        LEFT JOIN fuel_tanks t ON t.id = fr.target_tank_id
        LEFT JOIN projects p ON p.id = fr.project_id
        LEFT JOIN projects tp ON tp.id = t.project_id
        ${ASSET_FALLBACK_JOIN}
        LEFT JOIN users u1 ON u1.id = fr.requested_by
        LEFT JOIN users u2 ON u2.id = fr.approved_by
        LEFT JOIN users u3 ON u3.id = fr.fulfilled_by
        LEFT JOIN fuel_issues fi ON fi.id = fr.fuel_issue_id AND COALESCE(fi.is_voided, FALSE) = FALSE
       ${where}
       ORDER BY CASE fr.status
                  WHEN 'PENDING' THEN 0
                  WHEN 'APPROVED' THEN 1
                  WHEN 'FULFILLED' THEN 2
                  ELSE 3
                END,
                fr.requested_at DESC
       LIMIT ?
    `, ...params, lim));
  
    return rows.map(hydrateRequestRow);
  }
  
  /**
   * Validate a fuel request during transactional fuel issue recording.
   * Enforces strict "No Request, No Issue" and 1:1 request-to-issue linking.
   */
  async function validateRequestForIssue({
    fuelRequestId,
    resolvedAssetId = null,
    resolvedCode = null,
    sourceTankId = null,
    isSiteTransfer = false,
    issueLitres,
    meterReading = null,
    meterFaulty = undefined,
  } = {}) {
    if (isSiteTransfer && !fuelRequestId) {
      return { bypass: true, request: null, effectiveTankId: sourceTankId || null, crossCheck: null };
    }
  
    if (!fuelRequestId) {
      throw httpError(
        400,
        'No Request, No Issue: An approved Transport Fuel Request must be selected before dispensing vehicle fuel.'
      );
    }
  
    const fr = (await get('SELECT * FROM fuel_requests WHERE id = ?', String(fuelRequestId)));
    if (!fr) {
      throw httpError(404, `Transport Fuel Request not found: ${fuelRequestId}`);
    }
  
    if (fr.status === 'PENDING') {
      throw httpError(
        409,
        fr.exceeds_norm
          ? `Request ${fr.request_no} is waiting for Transport/Ops Manager approval (>20% over norm) before pump dispatch.`
          : `Request ${fr.request_no} is awaiting Transport Section approval before pump dispatch.`
      );
    }
    if (fr.status === 'REJECTED' || fr.status === 'CANCELLED') {
      throw httpError(409, `Request ${fr.request_no} was ${fr.status.toLowerCase()} and cannot be issued.`);
    }
    if (fr.status === 'FULFILLED') {
      throw httpError(409, `Request ${fr.request_no} has already been fulfilled (1 request = 1 issue).`);
    }
    if (fr.status !== 'APPROVED') {
      throw httpError(409, `Request ${fr.request_no} is in status '${fr.status}' and is not open for issue.`);
    }
  
    const existingActive = (await get(
      'SELECT id, issue_no FROM fuel_issues WHERE fuel_request_id = ? AND COALESCE(is_voided, FALSE) = FALSE LIMIT 1',
      fr.id
    ));
    if (existingActive) {
      throw httpError(
        409,
        `Request ${fr.request_no} is already linked to active issue ${existingActive.issue_no} (1 request = 1 issue).`
      );
    }
  
    // Verify asset / vehicle matches
    if (fr.asset_id && resolvedAssetId && Number(fr.asset_id) !== Number(resolvedAssetId)) {
      throw httpError(400, `Vehicle mismatch: Request ${fr.request_no} belongs to ${fr.asset_code}, not ${resolvedCode || resolvedAssetId}.`);
    }
    if (!fr.asset_id && fr.asset_code && resolvedCode) {
      if (v2Engine.squashCode(fr.asset_code) !== v2Engine.squashCode(resolvedCode)) {
        throw httpError(400, `Vehicle mismatch: Request ${fr.request_no} belongs to ${fr.asset_code}, not ${resolvedCode}.`);
      }
    }
  
    // Verify tank match if request specifies a target tank and caller explicitly passed a different tank
    const effectiveTankId = sourceTankId || (fr.source_mode === 'TANK' ? fr.target_tank_id : null);
    if (fr.source_mode === 'TANK' && fr.target_tank_id && sourceTankId && String(fr.target_tank_id) !== String(sourceTankId)) {
      throw httpError(
        400,
        `Pump mismatch: Request ${fr.request_no} is assigned to tank ${fr.target_tank_id}, not ${sourceTankId}.`
      );
    }
  
    const hasExplicitFaulty = meterFaulty !== undefined;
    const effMeterFaulty = hasExplicitFaulty
      ? !!meterFaulty
      : Boolean(fr.meter_faulty && !(meterReading != null && meterReading !== '' && Number(meterReading) > 0));
  
    const crossCheck = computeCrossCheck({
      actualLitres: issueLitres,
      recommendedLitres: fr.recommended_litres,
      tripTotalFuel: fr.approved_litres || fr.trip_total_fuel,
      requestedLitres: fr.approved_litres || fr.requested_litres,
      isFullTank: !!fr.is_full_tank,
      prevMeterReading: fr.prev_meter_reading,
      issueMeterReading: effMeterFaulty ? null : (meterReading != null ? meterReading : fr.meter_reading),
      meterFaulty: effMeterFaulty,
    });
  
    return {
      bypass: false,
      request: fr,
      effectiveTankId,
      effectiveProjectId: fr.project_id || null,
      crossCheck,
    };
  }
  
  async function getCrossCheckReport({
    projectId = null,
    tankId = null,
    allowedTankIds = null,
    scopedProjectId = null,
    flag = null,
    fromDate = null,
    toDate = null,
    search = null,
    limit = 250,
  } = {}) {
    const conds = [];
    const params = [];
  
    if (Array.isArray(allowedTankIds)) {
      if (allowedTankIds.length > 0 && scopedProjectId != null) {
        const marks = allowedTankIds.map(() => '?').join(',');
        conds.push(`(COALESCE(fi.source_tank_id, fr.target_tank_id) IN (${marks}) OR (COALESCE(fi.source_tank_id, fr.target_tank_id) IS NULL AND COALESCE(fr.project_id, t.project_id, fi.target_project_id, fi.project_id) = ?))`);
        params.push(...allowedTankIds, Number(scopedProjectId));
      } else if (allowedTankIds.length > 0) {
        const marks = allowedTankIds.map(() => '?').join(',');
        conds.push(`COALESCE(fi.source_tank_id, fr.target_tank_id) IN (${marks})`);
        params.push(...allowedTankIds);
      } else if (scopedProjectId != null) {
        conds.push('COALESCE(fr.project_id, t.project_id, fi.target_project_id, fi.project_id) = ?');
        params.push(Number(scopedProjectId));
      } else {
        conds.push('1 = 0');
      }
    } else if (scopedProjectId != null) {
      conds.push('COALESCE(fr.project_id, t.project_id, fi.target_project_id, fi.project_id) = ?');
      params.push(Number(scopedProjectId));
    }
  
    if (projectId != null && projectId !== '' && projectId !== 'ALL') {
      conds.push('COALESCE(fr.project_id, t.project_id, fi.target_project_id, fi.project_id) = ?');
      params.push(Number(projectId));
    }
    if (tankId != null && tankId !== '' && tankId !== 'ALL') {
      conds.push('COALESCE(fi.source_tank_id, fr.target_tank_id) = ?');
      params.push(String(tankId));
    }
    if (flag && flag !== 'ALL') {
      if (flag === 'FLAGGED') {
        conds.push("(fi.cross_check_status IN ('OVER_RECOMMENDED', 'UNDER_RECOMMENDED', 'OVER_REQUESTED', 'METER_MISMATCH', 'METER_FAULTY') OR COALESCE(fi.meter_faulty, fr.meter_faulty, 0) = 1)");
      } else if (String(flag).toUpperCase() === 'METER_FAULTY') {
        conds.push("(COALESCE(fi.meter_faulty, fr.meter_faulty, 0) = 1 OR fi.cross_check_status = 'METER_FAULTY')");
      } else {
        conds.push('fi.cross_check_status = ?');
        params.push(String(flag).toUpperCase());
      }
    }
    if (fromDate) {
      conds.push('substr(COALESCE(CAST(fi.issue_date AS TEXT), CAST(fr.request_date AS TEXT), CAST(fr.requested_at AS TEXT)), 1, 10) >= ?');
      params.push(String(fromDate).slice(0, 10));
    }
    if (toDate) {
      conds.push('substr(COALESCE(CAST(fi.issue_date AS TEXT), CAST(fr.request_date AS TEXT), CAST(fr.requested_at AS TEXT)), 1, 10) <= ?');
      params.push(String(toDate).slice(0, 10));
    }
    if (search) {
      const q = `%${String(search).trim()}%`;
      conds.push(`(
        UPPER(fr.request_no) LIKE UPPER(?)
        OR UPPER(fr.asset_code) LIKE UPPER(?)
        OR UPPER(COALESCE(a.code, '')) LIKE UPPER(?)
        OR UPPER(COALESCE(a.ec_code, '')) LIKE UPPER(?)
        OR UPPER(COALESCE(a.registration, '')) LIKE UPPER(?)
        OR UPPER(COALESCE(fr.running_chart_no, '')) LIKE UPPER(?)
        OR UPPER(COALESCE(fi.issue_no, '')) LIKE UPPER(?)
        OR UPPER(COALESCE(fr.driver_name, '')) LIKE UPPER(?)
      )`);
      params.push(q, q, q, q, q, q, q, q);
    }
  
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const lim = Math.min(1000, Math.max(1, Number(limit) || 250));
  
    const rows = (await all(`
      SELECT fr.id AS request_id,
             fr.request_no,
             fr.status AS request_status,
             fr.requested_channel,
             fr.exceeds_norm,
             fr.asset_id,
             fr.asset_code,
             a.category AS asset_category,
             a.code AS asset_master_code,
             a.ec_code AS asset_ec_code,
             a.registration AS asset_registration,
             COALESCE(p.name, tp.name, 'Central') AS project_name,
             COALESCE(fr.project_id, t.project_id) AS project_id,
             COALESCE(t.name, fr.station_name, 'External Station') AS pump_or_station,
             fr.target_tank_id,
             fr.source_mode,
             fr.running_chart_no,
             fr.driver_name,
             fr.trip_purpose,
             fr.prev_meter_reading,
             fr.meter_reading AS request_meter_reading,
             fr.meter_type,
             fr.meter_faulty AS request_meter_faulty,
             fr.meter_fault_reason AS request_meter_fault_reason,
             fr.approx_km,
             fr.consumption_norm,
             fr.consumption_basis,
             fr.recommended_litres,
             fr.trip_total_fuel,
             fr.requested_litres,
             fr.approved_litres,
             fr.review_note,
             fr.is_full_tank,
             COALESCE(CAST(fr.request_date AS TEXT), substr(CAST(fr.requested_at AS TEXT), 1, 10)) AS request_date,
             fr.requested_at,
             COALESCE(u1.full_name, u1.username) AS requester_name,
             fi.id AS issue_id,
             fi.issue_no,
             fi.litres AS actual_litres,
             fi.meter_reading AS issue_meter_reading,
             fi.meter_faulty AS issue_meter_faulty,
             fi.meter_fault_reason AS issue_meter_fault_reason,
             fi.issue_date,
             fi.total_cost_cents,
             fi.variance_litres,
             fi.variance_pct,
             fi.trip_variance_litres,
             fi.cross_check_status,
             COALESCE(u2.full_name, u2.username) AS operator_name
        FROM fuel_requests fr
        LEFT JOIN fuel_issues fi ON fi.id = fr.fuel_issue_id AND COALESCE(fi.is_voided, FALSE) = FALSE
        LEFT JOIN fuel_tanks t ON t.id = COALESCE(fi.source_tank_id, fr.target_tank_id)
        LEFT JOIN projects p ON p.id = fr.project_id
        LEFT JOIN projects tp ON tp.id = t.project_id
        ${ASSET_FALLBACK_JOIN}
        LEFT JOIN users u1 ON u1.id = fr.requested_by
        LEFT JOIN users u2 ON u2.id = fi.issued_by
       ${where}
       ORDER BY COALESCE(CAST(fi.issue_date AS TEXT), CAST(fr.request_date AS TEXT), CAST(fr.requested_at AS TEXT)) DESC
       LIMIT ?
    `, ...params, lim));
  
    let fulfilledCount = 0;
    let pendingCount = 0;
    let fullTankCount = 0;
    let flaggedCount = 0;
    let overRecommendedCount = 0;
    let meterMismatchCount = 0;
    let meterFaultyCount = 0;
    let totalRecommendedLitres = 0;
    let totalRequestedLitres = 0;
    let totalActualLitres = 0;
  
    for (const r of rows) {
      if (r.issue_id) fulfilledCount++;
      else if (r.request_status === 'PENDING' || r.request_status === 'APPROVED') pendingCount++;
      if (r.is_full_tank) fullTankCount++;
      if (r.recommended_litres > 0) totalRecommendedLitres += Number(r.recommended_litres);
      if (r.requested_litres > 0) totalRequestedLitres += Number(r.requested_litres);
      if (r.actual_litres > 0) totalActualLitres += Number(r.actual_litres);
      const rowFaulty = !!(r.issue_meter_faulty || r.request_meter_faulty);
      if (['OVER_RECOMMENDED', 'UNDER_RECOMMENDED', 'OVER_REQUESTED', 'METER_MISMATCH', 'METER_FAULTY'].includes(r.cross_check_status) || rowFaulty) {
        flaggedCount++;
      }
      if (r.cross_check_status === 'OVER_RECOMMENDED') overRecommendedCount++;
      if (r.cross_check_status === 'METER_MISMATCH') meterMismatchCount++;
      if (rowFaulty || r.cross_check_status === 'METER_FAULTY') meterFaultyCount++;
    }
  
    const enrichedRows = rows.map((r) => {
      const meterFaulty = !!(r.issue_meter_faulty || r.request_meter_faulty);
      const cons = computeActualConsumption({
        ...r,
        meter_faulty: meterFaulty,
      });
      return attachVehicleLabels({
        ...r,
        is_full_tank: !!r.is_full_tank,
        exceeds_norm: !!r.exceeds_norm,
        meter_faulty: meterFaulty,
        meter_fault_reason: r.issue_meter_fault_reason || r.request_meter_fault_reason || null,
        consumption_basis_resolved: cons.basis,
        consumption_unit: cons.unit,
        running_unit: cons.running_unit,
        total_running: cons.total_running,
        fuel_qty_litres: cons.fuel_qty_litres,
        actual_consumption: cons.actual_consumption,
        actual_consumption_display: cons.actual_consumption_display,
        standard_consumption: cons.standard_consumption,
        standard_consumption_display: cons.standard_consumption_display,
        consumption_variance_delta: cons.consumption_variance_delta,
        consumption_over_pct: cons.consumption_over_pct,
        consumption_status: cons.consumption_status,
      });
    });
  
    const kmSummary = summarizeBucketConsumption(enrichedRows, 'km');
    const hrSummary = summarizeBucketConsumption(enrichedRows, 'hr');
  
    return {
      rows: enrichedRows,
      summary: {
        totalRequests: rows.length,
        fulfilledCount,
        pendingCount,
        fullTankCount,
        flaggedCount,
        overRecommendedCount,
        meterMismatchCount,
        meterFaultyCount,
        totalRecommendedLitres: round1(totalRecommendedLitres),
        totalRequestedLitres: round1(totalRequestedLitres),
        totalActualLitres: round1(totalActualLitres),
        netVarianceLitres: round1(totalActualLitres - totalRecommendedLitres),
        actualConsumption: {
          km: kmSummary,
          hr: hrSummary,
        },
      },
    };
  }
  async function buildCrossCheckWorkbook(report) {
    const ExcelJS = require('exceljs');
    const wb = new ExcelJS.Workbook();
    wb.creator = 'WorkshopOne Transport Fuel';
    wb.created = new Date();

    const ws = wb.addWorksheet('Transport Fuel Cross-Check');
    ws.columns = [
      { header: 'Request No', key: 'request_no', width: 16 },
      { header: 'Request Date', key: 'request_date', width: 14 },
      { header: 'Status', key: 'request_status', width: 13 },
      { header: 'Site / Project', key: 'project_name', width: 22 },
      { header: 'Pump / Station', key: 'pump_or_station', width: 22 },
      { header: 'E&C No', key: 'asset_ec_code', width: 14 },
      { header: 'Vehicle Reg No', key: 'asset_registration', width: 16 },
      { header: 'Vehicle Display', key: 'asset_display', width: 22 },
      { header: 'Running Chart No', key: 'running_chart_no', width: 18 },
      { header: 'Driver', key: 'driver_name', width: 18 },
      { header: 'Prev Meter', key: 'prev_meter_reading', width: 12 },
      { header: 'Req Meter', key: 'request_meter_reading', width: 12 },
      { header: 'Meter Faulty?', key: 'meter_faulty_label', width: 13 },
      { header: 'Fault Reason', key: 'meter_fault_reason', width: 24 },
      { header: 'Total Running (km/hr)', key: 'total_running', width: 18 },
      { header: 'Recommended (L)', key: 'recommended_litres', width: 15 },
      { header: 'Trip Requested (L)', key: 'requested_litres', width: 16 },
      { header: 'Approved (L)', key: 'approved_litres', width: 14 },
      { header: 'Full Tank?', key: 'full_tank_label', width: 11 },
      { header: 'Issue No', key: 'issue_no', width: 16 },
      { header: 'Actual Issued / Full Tank (L)', key: 'actual_litres', width: 22 },
      { header: 'Actual Consumption', key: 'actual_consumption_display', width: 18 },
      { header: 'Standard Consumption', key: 'standard_consumption_display', width: 20 },
      { header: 'Consumption Audit', key: 'consumption_status', width: 17 },
      { header: 'Variance vs Rec (L)', key: 'variance_litres', width: 17 },
      { header: 'Variance %', key: 'variance_pct', width: 12 },
      { header: 'Cross-Check Flag', key: 'cross_check_status', width: 18 },
      { header: 'Requested By', key: 'requester_name', width: 18 },
      { header: 'Pump Operator', key: 'operator_name', width: 18 },
      { header: 'Date', key: 'issue_or_req_date', width: 19 },
    ];

    const headerRow = ws.getRow(1);
    headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    headerRow.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };

    for (const r of report.rows || []) {
      const labeled = attachVehicleLabels(r);
      const cons = r.actual_consumption_display ? r : { ...r, ...computeActualConsumption(r) };
      const row = ws.addRow({
        ...labeled,
        request_date: r.request_date || String(r.requested_at || '').slice(0, 10),
        meter_faulty_label: r.meter_faulty ? 'FAULTY' : 'OK',
        full_tank_label: r.is_full_tank ? 'FULL TANK' : 'FIXED',
        total_running: cons.total_running != null ? cons.total_running : (r.approx_km != null ? r.approx_km : null),
        actual_consumption_display: cons.actual_consumption_display || '—',
        standard_consumption_display: cons.standard_consumption_display || '—',
        consumption_status: cons.consumption_status || 'NA',
        issue_or_req_date: r.issue_date || r.request_date || r.requested_at || '',
      });
      if (['OVER_RECOMMENDED', 'OVER_REQUESTED', 'METER_MISMATCH'].includes(r.cross_check_status)) {
        row.getCell('cross_check_status').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEE2E2' } };
        row.getCell('cross_check_status').font = { bold: true, color: { argb: 'FFB91C1C' } };
      } else if (r.cross_check_status === 'OK') {
        row.getCell('cross_check_status').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDCFCE7' } };
        row.getCell('cross_check_status').font = { bold: true, color: { argb: 'FF15803D' } };
      }
      if (cons.consumption_status === 'HIGH') {
        row.getCell('actual_consumption_display').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEE2E2' } };
        row.getCell('actual_consumption_display').font = { bold: true, color: { argb: 'FFB91C1C' } };
      } else if (cons.consumption_status === 'NORMAL') {
        row.getCell('actual_consumption_display').fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFDCFCE7' } };
        row.getCell('actual_consumption_display').font = { bold: true, color: { argb: 'FF15803D' } };
      }
    }

    const s = report.summary || {};
    const ac = s.actualConsumption || {};
    const wsSum = wb.addWorksheet('Variance Audit Summary');
    wsSum.columns = [
      { header: 'Audit Metric', key: 'metric', width: 34 },
      { header: 'Value', key: 'value', width: 22 },
      { header: 'Standard / Expected', key: 'standard', width: 22 },
      { header: 'Inputs & Breakdown', key: 'breakdown', width: 46 },
      { header: 'Status', key: 'status', width: 16 },
    ];
    const sHdr = wsSum.getRow(1);
    sHdr.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    sHdr.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    wsSum.addRow({ metric: 'Total Requests Audited', value: s.totalRequests || 0, standard: '—', breakdown: `${s.fulfilledCount || 0} fulfilled · ${s.fullTankCount || 0} full tank`, status: '' });
    wsSum.addRow({ metric: 'Recommended Fuel Total (L)', value: `${Number(s.totalRecommendedLitres || 0).toFixed(1)} L`, standard: '—', breakdown: 'Sum of norm-calculated recommended fuel', status: '' });
    wsSum.addRow({ metric: 'Actual Issued / Full Tank Total (L)', value: `${Number(s.totalActualLitres || 0).toFixed(1)} L`, standard: `${Number(s.totalRecommendedLitres || 0).toFixed(1)} L`, breakdown: `Net variance: ${(s.netVarianceLitres || 0) > 0 ? '+' : ''}${Number(s.netVarianceLitres || 0).toFixed(1)} L`, status: (s.netVarianceLitres || 0) > 0 ? 'OVER' : 'OK' });
    if (ac.km) {
      const kmRow = wsSum.addRow({
        metric: 'Actual Consumption — Vehicles (km/L)',
        value: ac.km.actualConsumptionDisplay,
        standard: ac.km.standardConsumptionDisplay,
        breakdown: ac.km.validCount > 0
          ? `Total Running ${ac.km.totalRunning} km ÷ Fuel Qty ${ac.km.totalFuelLitres} L (${ac.km.validCount} issue${ac.km.validCount === 1 ? '' : 's'}${ac.km.fullTankCount ? `; Full Tank: ${ac.km.fullTankActualConsumptionDisplay} from ${ac.km.fullTankRunning} km ÷ ${ac.km.fullTankFuelLitres} L` : ''})`
          : 'No fulfilled km-based issues with valid running & fuel inputs',
        status: ac.km.status,
      });
      kmRow.font = { bold: true };
    }
    if (ac.hr) {
      const hrRow = wsSum.addRow({
        metric: 'Actual Consumption — Machinery (L/hr)',
        value: ac.hr.actualConsumptionDisplay,
        standard: ac.hr.standardConsumptionDisplay,
        breakdown: ac.hr.validCount > 0
          ? `Fuel Qty ${ac.hr.totalFuelLitres} L ÷ Total Running ${ac.hr.totalRunning} hr (${ac.hr.validCount} issue${ac.hr.validCount === 1 ? '' : 's'}${ac.hr.fullTankCount ? `; Full Tank: ${ac.hr.fullTankActualConsumptionDisplay} from ${ac.hr.fullTankFuelLitres} L ÷ ${ac.hr.fullTankRunning} hr` : ''})`
          : 'No fulfilled hr-based issues with valid running & fuel inputs',
        status: ac.hr.status,
      });
      hrRow.font = { bold: true };
    }

    ws.views = [{ state: 'frozen', ySplit: 1 }];
    return wb.xlsx.writeBuffer();
  }

  function buildCrossCheckPrintHtml(report, filters = {}) {
    const esc = (v) => String(v == null ? '' : v)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
    const fmt = (n, d = 1) => (n == null || Number.isNaN(Number(n))
      ? '—'
      : Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }));
    const s = report.summary || {};
    const ac = s.actualConsumption || {};
    const rows = report.rows || [];

    const statusPill = (st) => {
      if (st === 'HIGH') return '<span class="pill red">HIGH CONSUMPTION</span>';
      if (st === 'WATCH') return '<span class="pill amber">ABOVE NORM</span>';
      if (st === 'NORMAL') return '<span class="pill green">NORMAL</span>';
      return '<span class="pill">—</span>';
    };

    const renderActualLine = (label, bucket) => {
      if (!bucket) return '';
      const inputsTxt = bucket.validCount > 0
        ? (bucket.basis === 'km'
          ? `Total Running ${fmt(bucket.totalRunning, 1)} km ÷ Fuel Qty ${fmt(bucket.totalFuelLitres, 1)} L`
          : `Fuel Qty ${fmt(bucket.totalFuelLitres, 1)} L ÷ Total Running ${fmt(bucket.totalRunning, 1)} hr`)
        : 'No fulfilled records with valid running & fuel quantity';
      const ftTxt = bucket.fullTankCount > 0
        ? ` · Full Tank (${bucket.fullTankCount}): <b>${esc(bucket.fullTankActualConsumptionDisplay)}</b> (${bucket.basis === 'km' ? `${fmt(bucket.fullTankRunning, 1)} km ÷ ${fmt(bucket.fullTankFuelLitres, 1)} L` : `${fmt(bucket.fullTankFuelLitres, 1)} L ÷ ${fmt(bucket.fullTankRunning, 1)} hr`})`
        : '';
      const cls = bucket.status === 'HIGH' ? 'row-high' : (bucket.status === 'NORMAL' ? 'row-ok' : '');
      return `<tr class="${cls}">
      <td><b>${esc(label)}</b><div class="sub-note">${esc(inputsTxt)}${ftTxt}</div></td>
      <td class="num"><b>${esc(bucket.actualConsumptionDisplay)}</b></td>
      <td class="num">${esc(bucket.standardConsumptionDisplay)}</td>
      <td>${statusPill(bucket.status)}</td>
    </tr>`;
    };

    const filterBits = [
      filters.fromDate ? `From: ${filters.fromDate}` : '',
      filters.toDate ? `To: ${filters.toDate}` : '',
      filters.flag && filters.flag !== 'ALL' ? `Flag: ${filters.flag}` : '',
      filters.search ? `Search: ${filters.search}` : '',
    ].filter(Boolean);

    return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Transport Fuel Cross-Check &amp; Variance Audit</title>
  <style>
    @page { size: A4 landscape; margin: 10mm; }
    body { font-family: Arial, sans-serif; color: #0f172a; font-size: 11px; margin: 0; }
    h1 { font-size: 17px; margin: 0 0 2px; }
    h2 { font-size: 12.5px; margin: 12px 0 6px; border-bottom: 2px solid #0f172a; padding-bottom: 3px; }
    .sub { color: #475569; margin-bottom: 10px; font-size: 11px; }
    .sub-note { font-size: 10px; color: #475569; margin-top: 2px; }
    table { width: 100%; border-collapse: collapse; margin-bottom: 10px; }
    th, td { border: 1px solid #cbd5e1; padding: 4px 6px; text-align: left; vertical-align: top; }
    th { background: #f1f5f9; font-weight: 700; }
    td.num, th.num { text-align: right; white-space: nowrap; }
    .row-high td { background: #fef2f2; }
    .row-ok td { background: #f0fdf4; }
    .pill { display: inline-block; padding: 1px 6px; border-radius: 10px; font-size: 9.5px; font-weight: 700; background: #e2e8f0; color: #334155; }
    .pill.green { background: #dcfce7; color: #166534; }
    .pill.red { background: #fee2e2; color: #991b1b; }
    .pill.amber { background: #fef3c7; color: #92400e; }
    button { padding: 7px 14px; font-size: 13px; margin: 8px 0; cursor: pointer; }
    @media print { .noprint { display: none; } }
  </style>
</head>
<body>
  <button class="noprint" data-print>🖨 Print / Save as PDF</button>
  <script src="/js/dom-actions.js"></script>
  <h1>Edward &amp; Christie (Pvt) Ltd — Transport Fuel Cross-Check &amp; Variance Audit</h1>
  <div class="sub">Generated ${esc(todayLocalStr())} (SLST)${filterBits.length ? ' · ' + esc(filterBits.join(' · ')) : ''} · ${rows.length} record(s)</div>

  <h2>Cross-Check &amp; Variance Audit Summary</h2>
  <table>
    <thead>
      <tr>
        <th>Audit Line</th>
        <th class="num">Actual / Audited</th>
        <th class="num">Standard / Expected</th>
        <th>Audit Status</th>
      </tr>
    </thead>
    <tbody>
      <tr>
        <td><b>Recommended vs Actual Fuel Dispensed</b><div class="sub-note">${s.fulfilledCount || 0} fulfilled issue(s) · ${s.fullTankCount || 0} Full Tank · ${s.flaggedCount || 0} flagged</div></td>
        <td class="num"><b>${fmt(s.totalActualLitres, 1)} L</b></td>
        <td class="num">${fmt(s.totalRecommendedLitres, 1)} L</td>
        <td>Net Variance: <b>${(s.netVarianceLitres || 0) > 0 ? '+' : ''}${fmt(s.netVarianceLitres, 1)} L</b></td>
      </tr>
      ${renderActualLine('Actual Consumption — Distance Vehicles (km/L)', ac.km)}
      ${renderActualLine('Actual Consumption — Hour Machinery (L/hr)', ac.hr)}
    </tbody>
  </table>

  <h2>Detailed Cross-Check Register</h2>
  <table>
    <thead>
      <tr>
        <th>Req / Issue</th>
        <th>Site &amp; Pump</th>
        <th>Vehicle &amp; RC #</th>
        <th>Meter Movement</th>
        <th class="num">Total Running</th>
        <th class="num">Recommended</th>
        <th class="num">Requested / Full Tank</th>
        <th class="num">Actual Issued</th>
        <th class="num">Actual Consumption</th>
        <th class="num">Variance</th>
        <th>Status</th>
      </tr>
    </thead>
    <tbody>
      ${rows.length ? rows.map((r) => `<tr class="${r.consumption_status === 'HIGH' ? 'row-high' : ''}">
        <td><b>${esc(r.request_no)}</b><div class="sub-note">${esc(r.issue_no || 'Awaiting')} · ${esc(String(r.issue_date || r.request_date || '').slice(0, 10))}</div></td>
        <td><b>${esc(r.project_name)}</b><div class="sub-note">${esc(r.pump_or_station)}</div></td>
        <td><b>${esc(r.asset_display || r.asset_code)}</b><div class="sub-note">RC: ${esc(r.running_chart_no || 'Site Log')}</div></td>
        <td>${r.meter_faulty ? '<span class="pill amber">FAULTY</span>' : `${r.prev_meter_reading != null ? fmt(r.prev_meter_reading, 1) + ' → ' : ''}${fmt(r.issue_meter_reading || r.request_meter_reading, 1)}`}</td>
        <td class="num">${r.total_running != null ? `${fmt(r.total_running, 1)} ${esc(r.running_unit)}` : '—'}</td>
        <td class="num">${r.recommended_litres != null ? `${fmt(r.recommended_litres, 1)} L` : '—'}</td>
        <td class="num">${r.is_full_tank ? 'FULL TANK' : `${fmt(r.requested_litres, 1)} L`}</td>
        <td class="num"><b>${r.actual_litres != null ? `${fmt(r.actual_litres, 1)} L` : '—'}</b></td>
        <td class="num">
          <b>${esc(r.actual_consumption_display || '—')}</b>
          ${r.standard_consumption_display && r.standard_consumption_display !== '—' ? `<div class="sub-note">Std: ${esc(r.standard_consumption_display)}</div>` : ''}
        </td>
        <td class="num">${r.variance_litres != null ? `${r.variance_litres > 0 ? '+' : ''}${fmt(r.variance_litres, 1)} L` : '—'}</td>
        <td>${esc(r.cross_check_status || r.request_status || '—')}</td>
      </tr>`).join('') : '<tr><td colspan="11" style="text-align:center;color:#64748b">No records match the selected filters.</td></tr>'}
    </tbody>
  </table>
</body>
</html>`;
  }

  return { getApprovalPolicy, calculateRecommendedFuel, getRequestById, createTransportRequest, reviewTransportRequest, listTransportRequests, getCrossCheckReport, buildCrossCheckWorkbook, buildCrossCheckPrintHtml };
}

module.exports = { transportOperations };
