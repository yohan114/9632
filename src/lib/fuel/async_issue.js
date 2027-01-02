'use strict';

const { attachVehicleLabels } = require('../vehicle_label');
const { syncAssetMeterSnapshotAsync, recomputeAssetMeterSnapshotAsync } = require('../asset_meters');
const { generateUniqueDocNo } = require('./v2_helpers');
const { slstToday, slstTimestamp } = require('./async_operations');
const CROSS_CHECK_OVER_PCT = 0.15;
const CROSS_CHECK_UNDER_PCT = 0.35;

function normalizeFuelType(raw) { return String(raw || 'AUTO_DIESEL').trim().toUpperCase(); }
function squashCode(s) { return String(s || '').trim().toUpperCase().replace(/[-\s/().]/g, ''); }
function round1(n) { return Math.round(Number(n) * 10) / 10; }
function round2(n) { return Math.round(Number(n) * 100) / 100; }
function httpError(status, message) { return Object.assign(new Error(message), { status }); }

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

function issueOperations(repo, { deductStock, restoreStock }, { resolveVehicle }, { getCurrentPrice, isMeterEnforcementEnabled }) {
  const { get, all, run, tx } = repo;
  const flag = (value) => Boolean(value);
  async function validateRequestForIssue({
    fuelRequestId,
    resolvedAssetId = null,
    resolvedCode = null,
    sourceTankId = null,
    isSiteTransfer = false,
    issueLitres,
    meterReading = null,
    meterFaulty = undefined,
    txRepo = null,
  } = {}) {
    const q = txRepo || repo;
    if (isSiteTransfer && !fuelRequestId) {
      return { bypass: true, request: null, effectiveTankId: sourceTankId || null, crossCheck: null };
    }
  
    if (!fuelRequestId) {
      throw httpError(
        400,
        'No Request, No Issue: An approved Transport Fuel Request must be selected before dispensing vehicle fuel.'
      );
    }
  
    const fr = await q.get('SELECT * FROM fuel_requests WHERE id = ? FOR UPDATE', String(fuelRequestId));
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
  
    const existingActive = await q.get(
      'SELECT id, issue_no FROM fuel_issues WHERE fuel_request_id = ? AND COALESCE(is_voided, FALSE) = FALSE LIMIT 1',
      fr.id
    );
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
      if (squashCode(fr.asset_code) !== squashCode(resolvedCode)) {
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
  

  async function recalcFuelVehicleMonth(assetId, date) {
    const [year, month] = String(date).slice(0, 7).split('-').map(Number);
    return require('../costing').recalcVehicleMonthAsync(repo, assetId, year, month);
  }

  async function recordIssue({
    assetCode,
    vehicleRef,
    litres,
    fuelType = null,
    meterReading = null,
    meterType = null,
    meterFaulty = undefined,
    meter_faulty = undefined,
    meterFaultReason = null,
    meter_fault_reason = null,
    issueDate = null,
    sourceTankId = null,
    sourceProjectId = null,
    targetProjectId = null,
    driverName = null,
    stationName = null,
    pumpLocation = null,
    fuelPriceCents = null,
    pricePerLitre = null,
    isManual = 0,
    isDirectBilled = 0,
    signatureUrl = null,
    photoUrl = null,
    fuelRequestId = null,
    requestId = null,
    allowUnlinkedSiteTransfer = false,
    allowSiteTransfer = true,
    runningChartNo = null,
    tripPurpose = null,
    notes = null,
  }, actorId = 1) {
    const errStatus = (status, msg) => { const e = new Error(msg); e.status = status; return e; };
    const vol = Number(litres);
    if (isNaN(vol) || vol <= 0) {
      throw errStatus(400, 'Fuel issue volume must be greater than 0 litres');
    }
  
    // Resolve canonical asset
    const asset = (await resolveVehicle(assetCode || vehicleRef));
    const resolvedCode = asset ? (asset.ec_code || asset.code || asset.registration) : String(assetCode || vehicleRef || '').trim();
    const assetId = asset ? asset.id : null;
    const isSiteTransfer = allowUnlinkedSiteTransfer || (allowSiteTransfer && resolvedCode.toUpperCase().startsWith('SITE-'));
    const effectiveReqId = fuelRequestId || requestId || null;
  
    const dateStr = issueDate ? String(issueDate).trim().slice(0, 19).replace('T', ' ') : slstTimestamp();
    const issueId = `fi-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;

    return (await tx(async (txRepo) => {
      const q = txRepo || repo;
      // 0. Enforce "No Request, No Issue" gate (locks fuel_requests FOR UPDATE) & compute cross-check
      const explicitFaultyArg = meterFaulty !== undefined ? meterFaulty : meter_faulty;
      const gate = (await validateRequestForIssue({
        fuelRequestId: effectiveReqId,
        resolvedAssetId: assetId,
        resolvedCode,
        sourceTankId,
        isSiteTransfer,
        issueLitres: vol,
        meterReading,
        meterFaulty: explicitFaultyArg,
        txRepo: q,
      }));
  
      const fr = gate.request;
      const effTankId = gate.effectiveTankId;
      const effFuelType = normalizeFuelType(fuelType || (fr && fr.fuel_type) || 'AUTO_DIESEL');
      const effDriverName = driverName || (fr && fr.driver_name) || null;
      const effStationName = stationName || (fr && fr.station_name) || null;
      const effChartNo = runningChartNo || (fr && fr.running_chart_no) || null;
      const effTripPurpose = tripPurpose || (fr && fr.trip_purpose) || null;
  
      const effMeterFaulty = explicitFaultyArg !== undefined
        ? Boolean(explicitFaultyArg)
        : Boolean(fr && fr.meter_faulty && !(meterReading != null && meterReading !== '' && Number(meterReading) > 0));
      const effMeterFaultReason = effMeterFaulty
        ? (String(meterFaultReason || meter_fault_reason || (fr && fr.meter_fault_reason) || '').trim() || null)
        : null;
      const effMeter = effMeterFaulty
        ? null
        : (meterReading != null && meterReading !== ''
          ? Number(meterReading)
          : (fr && fr.meter_reading != null ? Number(fr.meter_reading) : null));
      const effMeterType = meterType || (fr && fr.meter_type) || 'HOURS';
      const effNotes = notes || (fr && fr.notes) || null;
      const cc = gate.crossCheck;
  
      if (!isSiteTransfer && (await isMeterEnforcementEnabled())) {
        if (effMeterFaulty) {
          if (!effMeterFaultReason || effMeterFaultReason.length < 3) {
            throw errStatus(400, 'Faulty meter reason (at least 3 characters) is required when Meter Faulty is marked');
          }
        } else if (!(Number.isFinite(effMeter) && effMeter > 0)) {
          throw errStatus(400, 'Meter reading (> 0) is required for vehicle/machine fuel issues, or mark Meter Faulty with a reason');
        }
      }
  
      let unitPrice;
      if (fuelPriceCents != null && fuelPriceCents !== '') {
        unitPrice = Math.round(Number(fuelPriceCents));
        if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
          throw errStatus(400, 'Fuel rate (cents per litre) must be greater than 0');
        }
      } else if (pricePerLitre != null && pricePerLitre !== '') {
        unitPrice = Math.round(Number(pricePerLitre) * 100);
        if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
          throw errStatus(400, 'Fuel rate (LKR per litre) must be greater than 0');
        }
      } else {
        unitPrice = (await getCurrentPrice(effFuelType, dateStr));
      }
      const totalCost = Math.round(vol * unitPrice);
  
      // 1. Insert fuel issue record (populate both WorkshopOne and Fuel-System-V2 alias columns)
      const issueNo = await generateUniqueDocNo(
        async (candidate) => Boolean(await q.get('SELECT 1 FROM fuel_issues WHERE issue_no = ? LIMIT 1', candidate)),
        { prefix: 'FI', year: dateStr.slice(0, 4), digits: 6 },
      );
      const projId = targetProjectId || gate.effectiveProjectId || sourceProjectId || null;

      // 1a. Lock and deduct source tank stock first so insufficient balance (409) rejects cleanly
      if (effTankId) {
        await deductStock(effTankId, vol, { txRepo: q });
      }

      await q.run(`
        INSERT INTO fuel_issues (
          id, issue_no, asset_id, asset_code, vehicle_ref, fuel_type, fuel_kind, litres,
          fuel_price_cents, price_per_litre_cents, unit_price, total_cost_cents, cost_cents, total_price,
          meter_reading, meter_type, meter_faulty, meter_fault_reason, issue_date,
          station_name, pump_location, driver_name, recipient_name, source_tank_id, bulk_tank_id,
          source_project_id, target_project_id, project_id, issued_by, is_voided, voided,
          is_manual, is_direct_billed, source, signature_url, photo_url,
          fuel_request_id, running_chart_no, trip_purpose,
          approx_km_snapshot, recommended_litres_snapshot, trip_fuel_snapshot,
          is_full_tank, variance_litres, variance_pct, trip_variance_litres, cross_check_status, notes
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, FALSE, FALSE,
          ?, ?, ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?,
          ?, ?, ?, ?, ?, ?
        )
      `, issueId, issueNo, assetId, resolvedCode, vehicleRef || resolvedCode, effFuelType, effFuelType, vol,
         unitPrice, unitPrice, unitPrice / 100, totalCost, totalCost, totalCost / 100,
         effMeter && effMeter > 0 ? effMeter : null, effMeterType, effMeterFaulty ? 1 : 0, effMeterFaultReason, dateStr,
         effStationName, pumpLocation || null, effDriverName, effDriverName,
         effTankId || null, effTankId || null,
         sourceProjectId || projId, targetProjectId || projId, projId,
         actorId, flag(isManual), flag(isDirectBilled),
         effTankId ? 'BOWSER' : (isDirectBilled ? 'DIRECT_BILLED' : (isManual ? 'MANUAL' : 'STATION')),
         signatureUrl || null, photoUrl || null,
         fr ? fr.id : null, effChartNo, effTripPurpose,
         fr ? fr.approx_km : null, fr ? fr.recommended_litres : null, fr ? fr.trip_total_fuel : null,
         flag(fr && fr.is_full_tank),
         cc ? cc.varianceLitres : null, cc ? cc.variancePct : null,
         cc ? cc.tripVarianceLitres : null, cc ? cc.crossCheckStatus : null,
         effNotes);
  
      // 1b. Mark linked Transport Fuel Request FULFILLED (1 request = 1 issue)
      if (fr) {
        const updReq = await q.run(`
          UPDATE fuel_requests
             SET status = 'FULFILLED',
                 actual_issued_litres = ?,
                 fuel_issue_id = ?,
                 fulfilled_by = ?,
                 fulfilled_at = CURRENT_TIMESTAMP
           WHERE id = ? AND status = 'APPROVED'
        `, vol, issueId, actorId, fr.id);
        if (!updReq || updReq.changes !== 1) {
          throw errStatus(409, `Request ${fr.request_no} was already fulfilled concurrently (1 request = 1 issue).`);
        }
      }
  
      // 3. Record meter reading if provided
      if (effMeter && Number(effMeter) > 0) {
        const mVal = Number(effMeter);
        const readingId = `fmr-fi-${issueId}`;
        await q.run(`
          INSERT INTO fuel_meter_readings (
            id, asset_id, asset_code, meter_reading, meter_type, reading_date, source, recorded_by
          ) VALUES (?, ?, ?, ?, ?, ?, 'FUEL_ISSUE', ?)
        `, readingId, assetId, resolvedCode, mVal, effMeterType, dateStr, actorId);
  
        if (assetId) {
          try {
            await q.run(`
              INSERT INTO meter_readings (asset_id, reading, meter_type, reading_date, recorded_by, source, notes)
              VALUES (?, ?, ?, ?, ?, 'FUEL_ISSUE', ?)
            `, assetId, mVal, effMeterType, dateStr.slice(0, 10), actorId, `Fuel Issue ${issueNo} (${vol}L)`);
            await syncAssetMeterSnapshotAsync(q, {
              assetId,
              value: mVal,
              unit: effMeterType === 'KM' || effMeterType === 'HOURS' ? effMeterType : null,
              dateStr: dateStr || null,
            });
          } catch (_) {}
        }
      }
  
      // 4. Emit financial ledger posting event (COST_FUEL) using verbatim calendar date
      const eventKey = `FIN-FUEL-${issueId}`;
      const businessDay = dateStr.slice(0, 10);
      const [yr, mo] = businessDay.split('-').map(Number);
  
      await q.run(`
        INSERT INTO fleet_financial_events (
          id, event_key, event_type, asset_id, asset_code, project_id, business_date,
          year, month, amount_cents, quantity, unit, source_system, source_table, source_id
        ) VALUES (
          ?, ?, 'COST_FUEL', ?, ?, ?, ?,
          ?, ?, ?, ?, 'LITRES', 'WORKSHOPONE', 'fuel_issues', ?
        )
      `, eventKey, eventKey, assetId, resolvedCode, projId,
         businessDay, yr, mo, totalCost, vol, issueId);
  
      // 5. Keep vehicle_monthly_costs.fuel_cost synchronized live
      if (assetId) {
        try { (await recalcFuelVehicleMonth(assetId, dateStr)); } catch (_) {}
      }
  
      // 6. Keep monthly site auto-allocation synchronized live from fuel activity
      if (assetId && !isSiteTransfer) {
  
      }
  
      return {
        id: issueId,
        issue_no: issueNo,
        asset_code: resolvedCode,
        fuel_type: effFuelType,
        litres: vol,
        fuel_price_cents: unitPrice,
        unit_price: unitPrice / 100,
        total_cost_cents: totalCost,
        issue_date: dateStr,
        source_tank_id: effTankId || null,
        fuel_request_id: fr ? fr.id : null,
        request_no: fr ? fr.request_no : null,
        running_chart_no: effChartNo,
        meter_reading: effMeter && effMeter > 0 ? effMeter : null,
        meter_faulty: effMeterFaulty,
        meter_fault_reason: effMeterFaultReason,
        is_full_tank: !!(fr && fr.is_full_tank),
        recommended_litres: fr ? fr.recommended_litres : null,
        variance_litres: cc ? cc.varianceLitres : null,
        variance_pct: cc ? cc.variancePct : null,
        cross_check_status: cc ? cc.crossCheckStatus : null,
      };
    }));
  }
  
  async function findLinkedMeterReadingRow(issue, oldMeterNum, oldDay) {
    if (!issue || !issue.asset_id) return null;
    if (issue.issue_no) {
      const byNo = (await get(`
        SELECT id, notes FROM meter_readings
         WHERE asset_id = ? AND source = 'FUEL_ISSUE' AND notes LIKE ?
         ORDER BY id DESC LIMIT 1
      `, issue.asset_id, `Fuel Issue ${issue.issue_no}%`));
      if (byNo) return byNo;
    }
    if (oldMeterNum != null && Number.isFinite(oldMeterNum) && oldMeterNum > 0 && oldDay) {
      return (await get(`
        SELECT id, notes FROM meter_readings
         WHERE asset_id = ? AND source = 'FUEL_ISSUE'
           AND substr(CAST(reading_date AS TEXT), 1, 10) = ?
           AND ABS(reading - ?) < 0.05
         ORDER BY id DESC LIMIT 1
      `, issue.asset_id, oldDay, oldMeterNum)) || null;
    }
    return null;
  }
  
  async function findLinkedFuelMeterReadingRow(issue, oldMeterNum, oldDate, oldDay) {
    if (!issue) return null;
    const bySyntheticId = (await get('SELECT id FROM fuel_meter_readings WHERE id = ? LIMIT 1', `fmr-fi-${issue.id}`));
    if (bySyntheticId) return bySyntheticId;
    if (!issue.asset_id || oldMeterNum == null || !Number.isFinite(oldMeterNum) || oldMeterNum <= 0) return null;
    if (oldDate) {
      const exact = (await get(`
        SELECT id FROM fuel_meter_readings
         WHERE asset_id = ? AND source = 'FUEL_ISSUE'
           AND reading_date = ?
           AND ABS(meter_reading - ?) < 0.05
         ORDER BY created_at DESC LIMIT 1
      `, issue.asset_id, String(oldDate), oldMeterNum));
      if (exact) return exact;
    }
    if (oldDay) {
      return (await get(`
        SELECT id FROM fuel_meter_readings
         WHERE asset_id = ? AND source = 'FUEL_ISSUE'
           AND substr(CAST(reading_date AS TEXT), 1, 10) = ?
           AND ABS(meter_reading - ?) < 0.05
         ORDER BY created_at DESC LIMIT 1
      `, issue.asset_id, oldDay, oldMeterNum)) || null;
    }
    return null;
  }
  
  async function syncIssueMeterLedgers({
    issue,
    prevMeter = null,
    prevDate = null,
    nextMeter = null,
    nextDate = null,
    nextLitres = null,
    actorId = 1,
  } = {}) {
    if (!issue || !issue.asset_id) return;
    const oldMeterNum = prevMeter != null && prevMeter !== '' ? Number(prevMeter) : (issue.meter_reading != null ? Number(issue.meter_reading) : null);
    const newMeterNum = nextMeter != null && nextMeter !== '' ? Number(nextMeter) : null;
    const oldDate = prevDate || issue.issue_date || null;
    const newDate = nextDate || issue.issue_date || null;
    const oldDay = oldDate ? String(oldDate).slice(0, 10) : null;
    const newDay = newDate ? String(newDate).slice(0, 10) : oldDay;
    const meterType = issue.meter_type || 'HOURS';
    const effLitres = nextLitres != null ? Number(nextLitres) : Number(issue.litres || 0);
    const noteStr = issue.issue_no ? `Fuel Issue ${issue.issue_no} (${effLitres}L)` : null;
  
    // 1. Update or clean meter_readings (canonical ledger read by Meter Guard / recommend-calc)
    try {
      const mrRow = (await findLinkedMeterReadingRow(issue, oldMeterNum, oldDay));
      if (mrRow) {
        if (newMeterNum != null && Number.isFinite(newMeterNum) && newMeterNum > 0) {
          (await run(`
            UPDATE meter_readings
               SET reading = ?,
                   reading_date = ?,
                   notes = COALESCE(?, notes)
             WHERE id = ?
          `, newMeterNum, newDay, noteStr, mrRow.id));
        } else {
          (await run('DELETE FROM meter_readings WHERE id = ?', mrRow.id));
        }
      } else if (newMeterNum != null && Number.isFinite(newMeterNum) && newMeterNum > 0) {
        (await run(`
          INSERT INTO meter_readings (asset_id, reading, meter_type, reading_date, recorded_by, source, notes)
          VALUES (?, ?, ?, ?, ?, 'FUEL_ISSUE', ?)
        `, issue.asset_id, newMeterNum, meterType, newDay, actorId, noteStr || 'Fuel Issue Correction'));
      }
    } catch (_) {}
  
    // 2. Update or clean fuel_meter_readings (prevents duplicate stale reading rows)
    try {
      const fmrRow = (await findLinkedFuelMeterReadingRow(issue, oldMeterNum, oldDate, oldDay));
      if (fmrRow) {
        if (newMeterNum != null && Number.isFinite(newMeterNum) && newMeterNum > 0) {
          (await run(`
            UPDATE fuel_meter_readings
               SET meter_reading = ?,
                   reading_date = ?
             WHERE id = ?
          `, newMeterNum, newDate || newDay, fmrRow.id));
        } else {
          (await run('DELETE FROM fuel_meter_readings WHERE id = ?', fmrRow.id));
        }
      } else if (newMeterNum != null && Number.isFinite(newMeterNum) && newMeterNum > 0) {
        (await run(`
          INSERT INTO fuel_meter_readings (id, asset_id, asset_code, meter_reading, meter_type, reading_date, source, recorded_by)
          VALUES (?, ?, ?, ?, ?, ?, 'FUEL_ISSUE', ?)
        `, `mr-corr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, issue.asset_id, issue.asset_code, newMeterNum, meterType, newDate || newDay, actorId));
      }
    } catch (_) {}
  
    // 3. Recompute assets.running_km / running_hours / current_hours so downward edits are reflected
    try {
      (await recomputeAssetMeterSnapshotAsync(repo, {
        assetId: issue.asset_id,
        unit: meterType === 'KM' || meterType === 'HOURS' ? meterType : null,
        staleValue: oldMeterNum,
      }));
    } catch (_) {}
  }
  
  async function removeIssueMeterLedgers(issue) {
    if (!issue || !issue.asset_id) return;
    const oldMeterNum = issue.meter_reading != null && issue.meter_reading !== '' ? Number(issue.meter_reading) : null;
    const oldDate = issue.issue_date || null;
    const oldDay = oldDate ? String(oldDate).slice(0, 10) : null;
    const meterType = issue.meter_type || 'HOURS';
  
    try {
      const mrRow = (await findLinkedMeterReadingRow(issue, oldMeterNum, oldDay));
      if (mrRow) (await run('DELETE FROM meter_readings WHERE id = ?', mrRow.id));
    } catch (_) {}
  
    try {
      const fmrRow = (await findLinkedFuelMeterReadingRow(issue, oldMeterNum, oldDate, oldDay));
      if (fmrRow) (await run('DELETE FROM fuel_meter_readings WHERE id = ?', fmrRow.id));
    } catch (_) {}
  
    if (oldMeterNum != null && Number.isFinite(oldMeterNum) && oldMeterNum > 0) {
      try {
        (await recomputeAssetMeterSnapshotAsync(repo, {
          assetId: issue.asset_id,
          unit: meterType === 'KM' || meterType === 'HOURS' ? meterType : null,
          staleValue: oldMeterNum,
        }));
      } catch (_) {}
    }
  }
  
  async function voidIssue(issueId, reason, actorId = 1) {
    const errStatus = (status, msg) => { const e = new Error(msg); e.status = status; return e; };
    if (!issueId) throw errStatus(400, 'Issue ID is required');
    if (!reason) throw errStatus(400, 'Documented reason is required to void an issue');

    return (await tx(async (txRepo) => {
      const q = txRepo || repo;
      const issue = await q.get('SELECT * FROM fuel_issues WHERE id = ? FOR UPDATE', String(issueId));
      if (!issue) throw errStatus(404, `Fuel issue not found: ${issueId}`);
      if (issue.is_voided) throw errStatus(409, 'This fuel issue is already voided');

      // 1. Mark as voided
      await q.run(`
        UPDATE fuel_issues
           SET is_voided = TRUE,
               voided = TRUE,
               void_reason = ?,
               voided_at = CURRENT_TIMESTAMP,
               voided_by = ?,
               updated_at = CURRENT_TIMESTAMP
         WHERE id = ?
      `, reason, actorId, String(issueId));

      // 2. Restore tank stock if it was drawn from a tank (FOR UPDATE inside restoreStock)
      const tankId = issue.source_tank_id || issue.bulk_tank_id;
      if (tankId && Number(issue.litres) > 0) {
        await restoreStock(tankId, Number(issue.litres), { txRepo: q });
      }

      // 2b. Reopen linked Transport Fuel Request back to APPROVED if no other active issue exists
      if (issue.fuel_request_id) {
        await q.get('SELECT id, status FROM fuel_requests WHERE id = ? FOR UPDATE', issue.fuel_request_id);
        const otherActive = await q.get(
          'SELECT 1 FROM fuel_issues WHERE fuel_request_id = ? AND COALESCE(is_voided, FALSE) = FALSE AND id != ? LIMIT 1',
          issue.fuel_request_id, String(issueId)
        );
        if (!otherActive) {
          await q.run(`
            UPDATE fuel_requests
               SET status = 'APPROVED',
                   actual_issued_litres = NULL,
                   fuel_issue_id = NULL,
                   fulfilled_by = NULL,
                   fulfilled_at = NULL
             WHERE id = ? AND status = 'FULFILLED'
          `, issue.fuel_request_id);
        }
      }

      // 3. Post reversal in financial ledger using Asia/Colombo calendar date
      const reversalId = `FIN-REV-FUEL-${issueId}`;
      const revDay = slstToday();
      const [revYr, revMo] = revDay.split('-').map(Number);
      await q.run(`
        INSERT INTO fleet_financial_events (
          id, event_key, event_type, asset_id, asset_code, project_id, business_date,
          year, month, amount_cents, quantity, unit, source_system, source_table, source_id,
          is_reversal, reversal_of_event_id
        ) VALUES (
          ?, ?, 'COST_FUEL', ?, ?, ?, ?,
          ?, ?, ?, ?, 'LITRES', 'WORKSHOPONE', 'fuel_issues', ?,
          TRUE, ?
        )
      `, reversalId, reversalId, issue.asset_id, issue.asset_code, issue.target_project_id || issue.source_project_id || null,
         revDay, revYr, revMo,
         -Math.abs(Number(issue.total_cost_cents)), -Math.abs(Number(issue.litres)),
         issueId, `FIN-FUEL-${issueId}`);

      // 3b. Remove meter ledger entries recorded by this voided issue & recompute asset meter snapshot
      if (issue.asset_id) {
        await removeIssueMeterLedgers(issue);
      }

      // 4. Recompute vehicle_monthly_costs.fuel_cost after voiding
      if (issue.asset_id) {
        try { await recalcFuelVehicleMonth(issue.asset_id, issue.issue_date); } catch (_) {}
      }

      return { id: issueId, is_voided: 1, void_reason: reason };
    }));
  }
  
  async function listIssues({
    limit = 50,
    offset = 0,
    assetCode = null,
    tankId = null,
    projectId = null,
    allowedTankIds = null,
    scopedProjectId = null,
    fromDate = null,
    toDate = null,
    showVoided = false,
    search = null,
    sourceType = null,
    fuelType = null,
  } = {}) {
    const conditions = [];
    const params = [];
  
    if (!showVoided) {
      conditions.push('fi.is_voided = FALSE');
    }
  
    if (Array.isArray(allowedTankIds)) {
      if (allowedTankIds.length > 0) {
        const marks = allowedTankIds.map(() => '?').join(',');
        conditions.push(`(fi.source_tank_id IN (${marks}) OR fi.bulk_tank_id IN (${marks}))`);
        params.push(...allowedTankIds, ...allowedTankIds);
      } else if (scopedProjectId != null) {
        conditions.push('(fi.source_project_id = ? OR fi.target_project_id = ? OR fi.project_id = ?)');
        params.push(Number(scopedProjectId), Number(scopedProjectId), Number(scopedProjectId));
      } else {
        conditions.push('1 = 0');
      }
    } else if (scopedProjectId != null) {
      conditions.push('(fi.source_project_id = ? OR fi.target_project_id = ? OR fi.project_id = ?)');
      params.push(Number(scopedProjectId), Number(scopedProjectId), Number(scopedProjectId));
    }
  
    if (assetCode) {
      conditions.push(`(
        UPPER(fi.asset_code) LIKE UPPER(?)
        OR UPPER(COALESCE(fi.vehicle_ref, '')) LIKE UPPER(?)
        OR UPPER(COALESCE(a.code, '')) LIKE UPPER(?)
        OR UPPER(COALESCE(a.ec_code, '')) LIKE UPPER(?)
        OR UPPER(COALESCE(a.registration, '')) LIKE UPPER(?)
      )`);
      params.push(`%${assetCode}%`, `%${assetCode}%`, `%${assetCode}%`, `%${assetCode}%`, `%${assetCode}%`);
    }
  
    if (tankId) {
      conditions.push('(fi.source_tank_id = ? OR fi.bulk_tank_id = ?)');
      params.push(String(tankId), String(tankId));
    }
  
    if (projectId) {
      conditions.push('(fi.source_project_id = ? OR fi.target_project_id = ? OR fi.project_id = ?)');
      params.push(Number(projectId), Number(projectId), Number(projectId));
    }
  
    if (sourceType && sourceType !== 'ALL') {
      if (sourceType === 'DIRECT_BILLED') {
        conditions.push('fi.is_direct_billed = 1');
      } else if (sourceType === 'MANUAL') {
        conditions.push('fi.is_manual = 1');
      } else if (sourceType === 'BOWSER') {
        conditions.push('(fi.source_tank_id IS NOT NULL OR fi.bulk_tank_id IS NOT NULL)');
      } else if (sourceType === 'STATION') {
        conditions.push('(fi.source_tank_id IS NULL AND fi.bulk_tank_id IS NULL)');
      }
    }
  
    if (fuelType && fuelType !== 'ALL') {
      conditions.push('COALESCE(fi.fuel_type, fi.fuel_kind) = ?');
      params.push(String(fuelType));
    }
  
    if (fromDate) {
      conditions.push('fi.issue_date >= ?');
      params.push(String(fromDate));
    }
  
    if (toDate) {
      conditions.push('fi.issue_date <= ?');
      params.push(String(toDate) + ' 23:59:59');
    }
  
    if (search) {
      conditions.push(`(
        fi.issue_no LIKE ?
        OR fi.driver_name LIKE ?
        OR fi.asset_code LIKE ?
        OR fi.vehicle_ref LIKE ?
        OR fi.station_name LIKE ?
        OR UPPER(COALESCE(a.code, '')) LIKE UPPER(?)
        OR UPPER(COALESCE(a.ec_code, '')) LIKE UPPER(?)
        OR UPPER(COALESCE(a.registration, '')) LIKE UPPER(?)
      )`);
      params.push(
        `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`, `%${search}%`,
        `%${search}%`, `%${search}%`, `%${search}%`
      );
    }
  
    const assetJoinSql = `
      LEFT JOIN assets a ON a.id = COALESCE(
        fi.asset_id,
        (SELECT id FROM assets
          WHERE UPPER(code) = UPPER(fi.asset_code)
             OR UPPER(ec_code) = UPPER(fi.asset_code)
             OR UPPER(registration) = UPPER(fi.asset_code)
          LIMIT 1)
      )
    `;
  
    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  
    const countRow = (await get(`
      SELECT COUNT(*) AS total
        FROM fuel_issues fi
        ${assetJoinSql}
       ${whereClause}
    `, ...params));
    const total = countRow ? countRow.total : 0;
  
    const rows = (await all(`
      SELECT fi.*,
             COALESCE(
               NULLIF(fi.fuel_price_cents, 0),
               NULLIF(fi.price_per_litre_cents, 0),
               CASE WHEN fi.unit_price > 0 THEN ROUND(fi.unit_price * 100) END,
               CASE WHEN fi.litres > 0 AND COALESCE(fi.total_cost_cents, fi.cost_cents, 0) > 0
                    THEN ROUND(COALESCE(fi.total_cost_cents, fi.cost_cents) * 1.0 / fi.litres)
                    ELSE 0 END
             ) AS effective_price_cents,
             t.name AS tank_name,
             fr.request_no,
             sp.name AS source_project_name,
             COALESCE(tp.name, p.name, sp.name) AS target_project_name,
             a.code AS asset_master_code,
             a.ec_code AS asset_ec_code,
             a.registration AS asset_registration,
             (SELECT status FROM fuel_corrections fc WHERE fc.fuel_issue_id = fi.id ORDER BY fc.requested_at DESC LIMIT 1) AS correction_status
        FROM fuel_issues fi
        ${assetJoinSql}
        LEFT JOIN fuel_requests fr ON fr.id = fi.fuel_request_id
        LEFT JOIN fuel_tanks t ON t.id = COALESCE(fi.source_tank_id, fi.bulk_tank_id)
        LEFT JOIN projects sp ON sp.id = fi.source_project_id
        LEFT JOIN projects tp ON tp.id = fi.target_project_id
        LEFT JOIN projects p ON p.id = COALESCE(fi.project_id, t.project_id)
       ${whereClause}
       ORDER BY fi.issue_date DESC, fi.created_at DESC
       LIMIT ? OFFSET ?
    `, ...params, Number(limit), Number(offset)));
  
    return { total, rows: rows.map(attachVehicleLabels), limit: Number(limit), offset: Number(offset) };
  }
  return { recordIssue, listIssues, voidIssue, syncIssueMeterLedgers, recalcFuelVehicleMonth };
}

module.exports = { issueOperations, computeCrossCheck };
