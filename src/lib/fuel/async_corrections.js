'use strict';

const { computeCrossCheck } = require('./async_issue');
const { attachVehicleLabels } = require('../vehicle_label');

function correctionOperations({ get, all, run, tx }, fuelIssue, { deductStock, restoreStock }) {
  async function listCorrections({
    status = 'ALL',
    site = 'ALL',
    search = '',
    allowedTankIds = null,
    scopedProjectId = null,
    requestedBy = null,
  } = {}) {
    const scopeConds = [];
    const scopeParams = [];
  
    if (Array.isArray(allowedTankIds)) {
      if (allowedTankIds.length > 0) {
        const marks = allowedTankIds.map(() => '?').join(',');
        if (requestedBy != null) {
          scopeConds.push(`(fi.source_tank_id IN (${marks}) OR fi.bulk_tank_id IN (${marks}) OR c.requested_by = ?)`);
          scopeParams.push(...allowedTankIds, ...allowedTankIds, Number(requestedBy));
        } else {
          scopeConds.push(`(fi.source_tank_id IN (${marks}) OR fi.bulk_tank_id IN (${marks}))`);
          scopeParams.push(...allowedTankIds, ...allowedTankIds);
        }
      } else if (scopedProjectId != null) {
        if (requestedBy != null) {
          scopeConds.push('(COALESCE(c.project_id, fi.target_project_id, fi.project_id) = ? OR c.requested_by = ?)');
          scopeParams.push(Number(scopedProjectId), Number(requestedBy));
        } else {
          scopeConds.push('COALESCE(c.project_id, fi.target_project_id, fi.project_id) = ?');
          scopeParams.push(Number(scopedProjectId));
        }
      } else if (requestedBy != null) {
        scopeConds.push('c.requested_by = ?');
        scopeParams.push(Number(requestedBy));
      } else {
        scopeConds.push('1 = 0');
      }
    } else if (scopedProjectId != null) {
      scopeConds.push('COALESCE(c.project_id, fi.target_project_id, fi.project_id) = ?');
      scopeParams.push(Number(scopedProjectId));
    }
  
    const conds = [...scopeConds];
    const params = [...scopeParams];
  
    if (status && status !== 'ALL') {
      conds.push('UPPER(c.status) = UPPER(?)');
      params.push(status);
    }
    if (site && site !== 'ALL') {
      conds.push('(c.project_code = ? OR CAST(c.project_id AS TEXT) = ?)');
      params.push(site, site);
    }
    if (search) {
      const q = `%${search}%`;
      conds.push("(c.asset_code LIKE ? OR c.reason LIKE ? OR c.project_name LIKE ? OR COALESCE(a.ec_code, '') LIKE ? OR COALESCE(a.registration, '') LIKE ?)");
      params.push(q, q, q, q, q);
    }
  
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const scopeWhere = scopeConds.length ? `WHERE ${scopeConds.join(' AND ')}` : '';
  
    const rows = (await all(`
      SELECT c.*,
             fi.issue_no,
             COALESCE(c.asset_code, fi.asset_code) AS vehicle_code,
             COALESCE(c.asset_code, fi.asset_code) AS asset_code,
             a.code AS asset_master_code,
             a.ec_code AS asset_ec_code,
             a.registration AS asset_registration,
             COALESCE(c.orig_issue_date, fi.issue_date) AS issue_date,
             COALESCE(c.orig_fuel_kind, fi.fuel_type, 'AUTO_DIESEL') AS fuel_kind,
             COALESCE(c.project_name, p.name, 'Central Workshop') AS site_name,
             COALESCE(c.project_name, p.name, 'Central Workshop') AS project_name,
             COALESCE(c.project_code, p.code, 'CW') AS site_code,
             COALESCE(u1.full_name, u1.username, 'Operator') AS requested_by_name,
             COALESCE(u1.full_name, u1.username, 'Operator') AS requester_name,
             COALESCE(u2.full_name, u2.username) AS approved_by_name,
             COALESCE(u2.full_name, u2.username) AS approver_name
        FROM fuel_corrections c
        LEFT JOIN fuel_issues fi ON fi.id = c.fuel_issue_id
        LEFT JOIN assets a ON a.id = COALESCE(
          fi.asset_id,
          (SELECT id FROM assets
            WHERE UPPER(code) = UPPER(COALESCE(c.asset_code, fi.asset_code))
               OR UPPER(ec_code) = UPPER(COALESCE(c.asset_code, fi.asset_code))
               OR UPPER(registration) = UPPER(COALESCE(c.asset_code, fi.asset_code))
            LIMIT 1)
        )
        LEFT JOIN projects p ON p.id = COALESCE(c.project_id, fi.target_project_id, fi.project_id)
        LEFT JOIN users u1 ON u1.id = c.requested_by
        LEFT JOIN users u2 ON u2.id = c.approved_by
       ${where}
       ORDER BY CASE WHEN c.status = 'PENDING' THEN 0 ELSE 1 END, c.requested_at DESC
    `, ...params)).map(attachVehicleLabels);
  
    const sites = (await all(`
      SELECT DISTINCT COALESCE(c.project_code, p.code, CAST(p.id AS TEXT)) AS code,
             COALESCE(c.project_name, p.name) AS name
        FROM fuel_corrections c
        LEFT JOIN fuel_issues fi ON fi.id = c.fuel_issue_id
        LEFT JOIN projects p ON p.id = COALESCE(c.project_id, fi.target_project_id, fi.project_id)
       ${scopeWhere ? `${scopeWhere} AND` : 'WHERE'} COALESCE(c.project_name, p.name) IS NOT NULL
    `, ...scopeParams));
  
    const countRows = (await all(`
      SELECT UPPER(c.status) AS st, COUNT(*) AS n
        FROM fuel_corrections c
        LEFT JOIN fuel_issues fi ON fi.id = c.fuel_issue_id
       ${scopeWhere}
       GROUP BY UPPER(c.status)
    `, ...scopeParams));
    const counts = { PENDING: 0, APPROVED: 0, REJECTED: 0, ALL: 0 };
    for (const cr of countRows) {
      if (cr.st in counts) counts[cr.st] = cr.n;
      counts.ALL += cr.n;
    }
  
    return { rows, corrections: rows, sites, counts };
  }
  
  async function createCorrection(payload, actorId = 1) {
    const {
      fuelIssueId,
      correctionType = 'EDIT',
      afterLitres = null,
      newLitres = null,
      afterMeter = null,
      newMeter = null,
      afterPriceCents = null,
      newPricePerLitre = null,
      newFuelKind = null,
      newIssueDate = null,
      reason,
      evidenceFile = null,
      notes = null,
      autoApprove = false,
    } = payload;
  
    if (!fuelIssueId) {
      const e = new Error('fuelIssueId is required');
      e.status = 400;
      throw e;
    }
    if (!reason || !String(reason).trim()) {
      const e = new Error('A documented reason is required for fuel adjustment');
      e.status = 400;
      throw e;
    }
  
    const issue = (await get('SELECT * FROM fuel_issues WHERE id = ?', String(fuelIssueId)));
    if (!issue) {
      const e = new Error('Fuel issue not found');
      e.status = 404;
      throw e;
    }
    if (issue.is_voided) {
      const e = new Error('Cannot adjust an already voided fuel issue');
      e.status = 409;
      throw e;
    }
    const existingPending = (await get(
      "SELECT id FROM fuel_corrections WHERE fuel_issue_id = ? AND status = 'PENDING' LIMIT 1",
      String(fuelIssueId)
    ));
    if (existingPending) {
      const e = new Error('A pending change request already exists for this fuel issue. Wait for Administrator review.');
      e.status = 409;
      throw e;
    }
  
    const beforeLitres = Number(issue.litres) || 0;
    const beforeMeter = issue.meter_reading != null ? Number(issue.meter_reading) : null;
    const origKind = issue.fuel_type || issue.fuel_kind || 'AUTO_DIESEL';
    const beforePriceCents = Number(issue.fuel_price_cents || issue.price_per_litre_cents || 0)
      || (issue.unit_price ? Math.round(Number(issue.unit_price) * 100) : 0)
      || (await fuelIssue.getCurrentPrice(origKind, issue.issue_date));
  
    const effLitres = afterLitres !== null && afterLitres !== undefined ? afterLitres : newLitres;
    const effMeter = afterMeter !== null && afterMeter !== undefined ? afterMeter : newMeter;
    const parsedAfterLitres = effLitres !== null && effLitres !== '' && effLitres !== undefined ? Number(effLitres) : beforeLitres;
    const parsedAfterMeter = effMeter !== null && effMeter !== '' && effMeter !== undefined ? Number(effMeter) : beforeMeter;
  
    const effFuelKind = newFuelKind ? String(newFuelKind).trim().toUpperCase() : origKind;
    const origDateDay = String(issue.issue_date || '').slice(0, 10);
    const nextDateDay = newIssueDate ? String(newIssueDate).slice(0, 10) : origDateDay;
  
    let parsedAfterPriceCents = beforePriceCents;
    if (afterPriceCents !== null && afterPriceCents !== '' && afterPriceCents !== undefined) {
      parsedAfterPriceCents = Math.round(Number(afterPriceCents));
    } else if (newPricePerLitre !== null && newPricePerLitre !== '' && newPricePerLitre !== undefined) {
      parsedAfterPriceCents = Math.round(Number(newPricePerLitre) * 100);
    } else if (effFuelKind !== origKind || (nextDateDay && nextDateDay !== origDateDay)) {
      parsedAfterPriceCents = (await fuelIssue.getCurrentPrice(effFuelKind, nextDateDay));
    }
    if (!Number.isFinite(parsedAfterPriceCents) || parsedAfterPriceCents <= 0) {
      throw new Error('Corrected fuel rate must be greater than 0');
    }
  
    const isVoid = String(correctionType).toUpperCase() === 'VOID';
    const stockDeltaLitres = isVoid ? beforeLitres : (beforeLitres - parsedAfterLitres);
    const beforeTotalCents = Number(issue.total_cost_cents || issue.cost_cents || Math.round(beforeLitres * beforePriceCents));
    const afterTotalCents = isVoid ? 0 : Math.round(parsedAfterLitres * parsedAfterPriceCents);
    const financialDeltaCents = afterTotalCents - beforeTotalCents;
  
    const projId = issue.target_project_id || issue.project_id || issue.source_project_id || null;
    const proj = projId ? (await get('SELECT id, code, name FROM projects WHERE id = ?', projId)) : null;
  
    const corrId = `corr-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  
    (await tx(async () => {
      (await run(`
        INSERT INTO fuel_corrections (
          id, fuel_issue_id, correction_type, before_litres, after_litres,
          before_meter, after_meter, before_price_cents, after_price_cents,
          stock_delta_litres, financial_delta_cents,
          reason, evidence_file, status, requested_by, requested_at, notes,
          asset_id, asset_code, project_id, project_code, project_name,
          orig_fuel_kind, new_fuel_kind, orig_issue_date, new_issue_date
        ) VALUES (
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?,
          ?, ?,
          ?, ?, 'PENDING', ?, CURRENT_TIMESTAMP, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?
        )
      `, corrId, String(fuelIssueId), String(correctionType).toUpperCase(),
         beforeLitres, isVoid ? 0 : parsedAfterLitres,
         beforeMeter, parsedAfterMeter, beforePriceCents, isVoid ? beforePriceCents : parsedAfterPriceCents,
         stockDeltaLitres, financialDeltaCents,
         String(reason).trim(), evidenceFile || 'Running-Chart-Verified', actorId, notes || null,
         issue.asset_id, issue.asset_code, proj ? proj.id : projId, proj ? proj.code : null, proj ? proj.name : null,
         origKind, newFuelKind ? effFuelKind : null,
         issue.issue_date, newIssueDate || null));
    }));
  
    if (autoApprove) {
      return reviewCorrection(corrId, { action: 'APPROVE', reviewNote: 'Auto-approved by authorized administrator' }, actorId);
    }
  
    return (await get('SELECT * FROM fuel_corrections WHERE id = ?', corrId));
  }
  
  async function reviewCorrection(correctionId, { action, reviewNote }, actorId = 1) {
    const act = String(action || '').toUpperCase();
    if (act !== 'APPROVE' && act !== 'APPROVED' && act !== 'REJECT' && act !== 'REJECTED') {
      const e = new Error('Action must be APPROVE or REJECT');
      e.status = 400;
      throw e;
    }
    const isApprove = act.startsWith('APPROV');

    return (await tx(async (txRepo) => {
      const q = txRepo || { get, all, run };
      const corr = await q.get('SELECT * FROM fuel_corrections WHERE id = ? FOR UPDATE', String(correctionId));
      if (!corr) { const e = new Error('Correction record not found'); e.status = 404; throw e; }
      if (corr.status !== 'PENDING') { const e = new Error(`Correction is already ${corr.status}`); e.status = 409; throw e; }

      const issue = await q.get('SELECT * FROM fuel_issues WHERE id = ? FOR UPDATE', String(corr.fuel_issue_id));
      if (!isApprove) {
        await q.run(`
          UPDATE fuel_corrections
             SET status = 'REJECTED',
                 approved_by = ?,
                 approved_at = CURRENT_TIMESTAMP,
                 review_note = ?
           WHERE id = ?
        `, actorId, reviewNote || null, corr.id);
        return q.get('SELECT * FROM fuel_corrections WHERE id = ?', corr.id);
      }
  
      // Apply approval to fuel_issues and tank stock
      if (issue) {
        if (String(corr.correction_type).toUpperCase() === 'VOID') {
          if (!issue.is_voided) {
            await fuelIssue.voidIssue(issue.id, `Approved Correction (${corr.id}): ${corr.reason}`, actorId);
          }
        } else {
          const beforeMeter = issue.meter_reading != null ? Number(issue.meter_reading) : null;
          const newLitres = corr.after_litres != null ? Number(corr.after_litres) : Number(issue.litres);
          const newMeter = corr.after_meter != null ? Number(corr.after_meter) : beforeMeter;
          const newFuel = corr.new_fuel_kind || issue.fuel_type || 'AUTO_DIESEL';
          const origDateStr = String(issue.issue_date || '');
          const origDateDay = origDateStr.slice(0, 10);
          const rawNewDate = corr.new_issue_date || issue.issue_date;
          const newDate = (rawNewDate && String(rawNewDate).length === 10 && String(rawNewDate) === origDateDay && origDateStr.length > 10)
            ? origDateStr
            : rawNewDate;
          const unitPrice = Number(corr.after_price_cents || issue.fuel_price_cents || issue.price_per_litre_cents || 0)
            || (await fuelIssue.getCurrentPrice(newFuel, newDate));
          const newTotalCents = Math.round(newLitres * unitPrice);
          const meterChanged = (newMeter != null ? Number(newMeter) : null) !== beforeMeter;
  
          let fr = null;
          let effReqMeter = null;
          let effApproxKm = null;
          let effRecLitres = null;
          let effReqLitres = null;
          let cc = null;
          if (issue.fuel_request_id) {
            fr = (await get('SELECT * FROM fuel_requests WHERE id = ?', issue.fuel_request_id));
            if (fr) {
              effReqMeter = fr.meter_reading;
              effApproxKm = fr.approx_km;
              effRecLitres = fr.recommended_litres;
              effReqLitres = fr.requested_litres;
  
              if (meterChanged && newMeter != null && Number.isFinite(newMeter) && newMeter > 0) {
                effReqMeter = newMeter;
                if (fr.prev_meter_reading != null && Number.isFinite(Number(fr.prev_meter_reading))) {
                  const delta = Math.round((newMeter - Number(fr.prev_meter_reading)) * 10) / 10;
                  effApproxKm = delta > 0 ? delta : 0;
                  if (fr.consumption_norm != null && Number(fr.consumption_norm) > 0) {
                    effRecLitres = effApproxKm > 0
                      ? Math.round(effApproxKm * Number(fr.consumption_norm) * 10) / 10
                      : null;
                  }
                  if (fr.is_full_tank && !(fr.trip_total_fuel != null && Number(fr.trip_total_fuel) > 0)) {
                    effReqLitres = effRecLitres != null && effRecLitres > 0 ? effRecLitres : 0;
                  }
                }
              }
  
              
              cc = computeCrossCheck({
                actualLitres: newLitres,
                recommendedLitres: effRecLitres,
                tripTotalFuel: fr.approved_litres || fr.trip_total_fuel,
                requestedLitres: fr.approved_litres || effReqLitres,
                isFullTank: !!fr.is_full_tank,
                prevMeterReading: fr.prev_meter_reading,
                issueMeterReading: newMeter != null ? newMeter : effReqMeter,
                meterFaulty: !!issue.meter_faulty,
              });
            }
          }
  
          (await run(`
            UPDATE fuel_issues
               SET litres = ?,
                   meter_reading = ?,
                   fuel_type = ?,
                   fuel_kind = ?,
                   issue_date = ?,
                   fuel_price_cents = ?,
                   price_per_litre_cents = ?,
                   unit_price = ?,
                   total_cost_cents = ?,
                   cost_cents = ?,
                   total_price = ?,
                   approx_km_snapshot = ?,
                   recommended_litres_snapshot = ?,
                   variance_litres = ?,
                   variance_pct = ?,
                   trip_variance_litres = ?,
                   cross_check_status = ?,
                   updated_at = CURRENT_TIMESTAMP
             WHERE id = ?
          `, newLitres, newMeter, newFuel, newFuel, newDate,
             unitPrice, unitPrice, unitPrice / 100,
             newTotalCents, newTotalCents, newTotalCents / 100,
             fr ? effApproxKm : issue.approx_km_snapshot,
             fr ? effRecLitres : issue.recommended_litres_snapshot,
             cc ? cc.varianceLitres : issue.variance_litres,
             cc ? cc.variancePct : issue.variance_pct,
             cc ? cc.tripVarianceLitres : issue.trip_variance_litres,
             cc ? cc.crossCheckStatus : issue.cross_check_status,
             issue.id));
  
          if (fr) {
            (await run(`
              UPDATE fuel_requests
                 SET actual_issued_litres = ?,
                     meter_reading = ?,
                     approx_km = ?,
                     recommended_litres = ?,
                     requested_litres = ?
               WHERE id = ? AND status = 'FULFILLED'
            `, newLitres, effReqMeter, effApproxKm, effRecLitres, effReqLitres, fr.id));
          }
  
          try {
            (await run(`
              UPDATE fleet_financial_events
                 SET amount_cents = ?,
                     quantity = ?,
                     business_date = ?
               WHERE event_key = ? AND is_reversal = FALSE
            `, newTotalCents, newLitres, String(newDate).slice(0, 10), `FIN-FUEL-${issue.id}`));
          } catch (_) {}
  
          // Adjust tank stock by stock_delta_litres (before - after)
          const tankId = issue.source_tank_id || issue.bulk_tank_id;
          const delta = Number(issue.litres) - newLitres;
          if (tankId && Math.abs(delta) > 0.001) {
            if (delta > 0) (await restoreStock(tankId, delta, { txRepo: q }));
            else (await deductStock(tankId, Math.abs(delta), { txRepo: q }));
          }
  
          // Sync meter_readings, fuel_meter_readings, and assets meter snapshot (handles downward edits cleanly)
          if (issue.asset_id && (meterChanged || String(newDate) !== origDateStr || newLitres !== Number(issue.litres))) {
            (await fuelIssue.syncIssueMeterLedgers({
              issue,
              prevMeter: beforeMeter,
              prevDate: origDateStr,
              nextMeter: newMeter,
              nextDate: newDate,
              nextLitres: newLitres,
              actorId,
            }));
          }
  
          // Recompute monthly fuel cost for both old and new month buckets
          if (issue.asset_id) {
            try {
              
              if (issue.issue_date) (await fuelIssue.recalcFuelVehicleMonth(issue.asset_id, issue.issue_date));
              if (newDate && String(newDate).slice(0, 7) !== String(issue.issue_date || '').slice(0, 7)) {
                (await fuelIssue.recalcFuelVehicleMonth(issue.asset_id, newDate));
              }
            } catch (_) {}
          }
        }
      }
  
      (await run(`
        UPDATE fuel_corrections
           SET status = 'APPROVED',
               approved_by = ?,
               approved_at = CURRENT_TIMESTAMP,
               review_note = ?
         WHERE id = ?
      `, actorId, reviewNote || 'Approved & applied', corr.id));
  
      return (await get('SELECT * FROM fuel_corrections WHERE id = ?', corr.id));
    }));
  }
  
  // ---------------------------------------------------------------------------
  // 3. Site Fuel Operators Console & Site Fuel Overview
  // ---------------------------------------------------------------------------
  return { listCorrections, createCorrection, reviewCorrection };
}

module.exports = { correctionOperations };
