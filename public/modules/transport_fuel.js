'use strict';

/**
 * Transport Fuel & Running Chart + "No Request, No Issue" Pump Dispatch & Cross-Check
 *
 * Route: #/transport-fuel
 * Tabs:
 *   1. New Request & Running Chart (Meter Reading, Approx KM/Hr, Live Recommended Fuel, Full Tank, All Sites)
 *   2. Pump Dispatch & Requests Queue (Manager >20% Approval + Pump Operator Dispense & Full Tank Post-Fill Entry)
 *   3. Cross-Check & Variance Audit (Running Chart vs Recommended vs Requested vs Actual + Excel Export)
 */

(function () {
  function notify(msg, kind = 'err') {
    if (typeof toast === 'function') toast(msg, kind);
    else console[kind === 'err' ? 'error' : 'log'](msg);
  }

  const FUEL_LABELS = {
    AUTO_DIESEL: 'Auto Diesel',
    SUPER_DIESEL: 'Super Diesel',
    PETROL_92: 'Petrol 92',
    PETROL_95: 'Petrol 95',
    KEROSENE: 'Kerosene',
  };

  function fmtNum(val, dec = 1) {
    if (val === null || val === undefined || isNaN(Number(val))) return '—';
    return Number(val).toLocaleString(undefined, { minimumFractionDigits: dec, maximumFractionDigits: dec });
  }

  function computeActualConsumptionClient({ running, fuelLitres, basis, standardNormRaw = null, recommendedLitres = null }) {
    const b = String(basis || '').toLowerCase() === 'km' ? 'km' : 'hr';
    const unit = b === 'km' ? 'km/L' : 'L/hr';
    const runUnit = b === 'km' ? 'km' : 'hr';
    const runNum = running != null && running !== '' ? Number(running) : null;
    const fuelNum = fuelLitres != null && fuelLitres !== '' ? Number(fuelLitres) : null;

    let actual = null;
    if (Number.isFinite(runNum) && runNum > 0 && Number.isFinite(fuelNum) && fuelNum > 0) {
      const raw = b === 'km' ? (runNum / fuelNum) : (fuelNum / runNum);
      if (Number.isFinite(raw) && raw > 0) actual = Math.round(raw * 100) / 100;
    }

    let std = null;
    const rawNorm = standardNormRaw != null && standardNormRaw !== '' ? Number(standardNormRaw) : null;
    if (Number.isFinite(rawNorm) && rawNorm > 0) {
      const disp = b === 'km' ? (1 / rawNorm) : rawNorm;
      if (Number.isFinite(disp) && disp > 0) std = Math.round(disp * 100) / 100;
    } else if (Number.isFinite(runNum) && runNum > 0 && recommendedLitres != null && Number(recommendedLitres) > 0) {
      const rec = Number(recommendedLitres);
      const disp = b === 'km' ? (runNum / rec) : (rec / runNum);
      if (Number.isFinite(disp) && disp > 0) std = Math.round(disp * 100) / 100;
    }

    let status = 'NA';
    let overPct = null;
    if (actual != null) {
      if (std == null || std <= 0) {
        status = 'NO_STANDARD';
      } else {
        const overRatio = b === 'km' ? (std / actual) - 1 : (actual / std) - 1;
        overPct = Number.isFinite(overRatio) ? Math.round(overRatio * 1000) / 10 : null;
        if (overRatio > 0.15) status = 'HIGH';
        else if (overRatio > 0.001) status = 'WATCH';
        else status = 'NORMAL';
      }
    }

    return {
      basis: b,
      unit,
      runningUnit: runUnit,
      totalRunning: Number.isFinite(runNum) && runNum > 0 ? Math.round(runNum * 10) / 10 : null,
      fuelLitres: Number.isFinite(fuelNum) && fuelNum > 0 ? Math.round(fuelNum * 100) / 100 : null,
      actual,
      display: actual != null ? `${actual.toFixed(2)} ${unit}` : '—',
      standard: std,
      standardDisplay: std != null ? `${std.toFixed(2)} ${unit}` : '—',
      overPct,
      status,
    };
  }

  function consumptionStatusBadge(status, overPct) {
    if (status === 'HIGH') {
      return `<span class="badge danger" style="background:#dc2626;color:#fff;font-size:10px">HIGH${overPct != null ? ` (+${fmtNum(overPct, 1)}%)` : ''}</span>`;
    }
    if (status === 'WATCH') {
      return `<span class="badge warn" style="background:#d97706;color:#fff;font-size:10px">ABOVE NORM${overPct != null ? ` (+${fmtNum(overPct, 1)}%)` : ''}</span>`;
    }
    if (status === 'NORMAL') {
      return '<span class="badge ok" style="background:#059669;color:#fff;font-size:10px">NORMAL</span>';
    }
    if (status === 'NO_STANDARD') {
      return '<span class="badge" style="background:#64748b;color:#fff;font-size:10px">NO STD</span>';
    }
    return '';
  }

  function fmtLkr(val) {
    return 'Rs ' + Number(val || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function localNowInputStr() {
    const d = new Date();
    d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
    return d.toISOString().slice(0, 16);
  }

  function localTodayStr() {
    if (typeof slToday === 'function') return slToday();
    return new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  }

  function reqDateDisplay(r) {
    if (r && r.request_date) return String(r.request_date).slice(0, 10);
    if (r && r.requested_at) {
      return typeof slDate === 'function' ? slDate(r.requested_at) : String(r.requested_at).slice(0, 10);
    }
    return '—';
  }

  function crossCheckBadge(status, varianceLitres, variancePct) {
    const varTxt = varianceLitres != null
      ? ` (${varianceLitres > 0 ? '+' : ''}${fmtNum(varianceLitres, 1)} L${variancePct != null ? ` / ${variancePct > 0 ? '+' : ''}${fmtNum(variancePct, 1)}%` : ''})`
      : '';
    const map = {
      OK: { cls: 'ok', bg: '#059669', txt: 'OK · Within Norm' },
      OVER_RECOMMENDED: { cls: 'danger', bg: '#dc2626', txt: 'OVER RECOMMENDED (>15%)' },
      UNDER_RECOMMENDED: { cls: 'warn', bg: '#d97706', txt: 'UNDER RECOMMENDED' },
      OVER_REQUESTED: { cls: 'danger', bg: '#b91c1c', txt: 'OVER REQUESTED (>10%)' },
      METER_MISMATCH: { cls: 'danger', bg: '#7f1d1d', txt: 'METER MISMATCH' },
      METER_FAULTY: { cls: 'warn', bg: '#b45309', txt: '⚠️ METER FAULTY' },
      NO_NORM: { cls: '', bg: '#64748b', txt: 'NO RATE NORM' },
    };
    const m = map[status] || { cls: '', bg: '#64748b', txt: status || 'PENDING' };
    return `<span class="badge ${m.cls}" style="background:${m.bg};color:#fff;white-space:nowrap">${esc(m.txt)}${esc(varTxt)}</span>`;
  }

  const tfComplianceCache = new Map();
  async function loadVehicleComplianceWarning(bannerEl, { assetId = null, assetCode = '' } = {}) {
    if (!bannerEl) return;
    const key = assetId ? `id:${assetId}` : `code:${String(assetCode || '').trim().toUpperCase()}`;
    if ((!assetId && !String(assetCode || '').trim()) || (typeof canDo === 'function' && !canDo('vehicle_docs.view'))) {
      bannerEl.style.display = 'none';
      return;
    }
    try {
      let info = tfComplianceCache.get(key);
      if (info === undefined) {
        const q = assetId
          ? `asset_ids=${encodeURIComponent(assetId)}`
          : `asset_code=${encodeURIComponent(String(assetCode).trim())}`;
        const res = await api(`/vehicle-documents/compliance-badges?${q}`);
        const byId = res && res.by_asset_id ? res.by_asset_id : {};
        const byCode = res && res.by_code ? res.by_code : {};
        const norm = String(assetCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
        info = (assetId && byId[String(assetId)])
          || byCode[String(assetCode || '').trim().toUpperCase()]
          || byCode[norm]
          || Object.values(byId)[0]
          || null;
        tfComplianceCache.set(key, info);
      }
      if (!info || !info.badge) {
        bannerEl.style.display = 'none';
        return;
      }
      const isRed = info.badge.level === 'red';
      bannerEl.style.display = 'flex';
      bannerEl.style.background = isRed ? 'rgba(220,38,38,0.1)' : 'rgba(245,158,11,0.12)';
      bannerEl.style.border = `1px solid ${isRed ? '#dc2626' : '#d97706'}`;
      bannerEl.style.color = isRed ? '#991b1b' : '#92400e';
      bannerEl.innerHTML = `<span>${isRed ? '🚨' : '⚠️'} <b>Statutory Compliance Notice (Non-Blocking):</b> ${esc(info.badge.label)}${info.badge.detail ? ` — ${esc(info.badge.detail)}` : ''}</span><a class="btn sm" href="#/assets/${info.asset_id}" style="white-space:nowrap">View Docs →</a>`;
    } catch (_) {
      bannerEl.style.display = 'none';
    }
  }

  function vehBadge(r, opts) {
    if (typeof window.fmtVehicleBadge === 'function') return window.fmtVehicleBadge(r, opts);
    return `<b>${esc((r && (r.asset_display || r.asset_code || r.code)) || '—')}</b>`;
  }

  function vehText(r) {
    if (typeof window.fmtVehicleText === 'function') return window.fmtVehicleText(r);
    return (r && (r.asset_display || r.asset_code || r.code)) || '—';
  }

  function canApproveReq(r) {
    if (typeof isAdmin === 'function' && isAdmin()) return true;
    const overOk = typeof canDo === 'function' && canDo('fuel.approve_request', 'fuel.approve');
    if (r && r.exceeds_norm) return overOk;
    return overOk || (typeof canDo === 'function' && canDo('fuel.approve_site_request'));
  }

  function statusBadge(r) {
    if (r.status === 'FULFILLED') return '<span class="badge ok" style="background:#059669;color:#fff">FULFILLED</span>';
    if (r.status === 'APPROVED') return '<span class="badge" style="background:#2563eb;color:#fff">READY AT PUMP</span>';
    if (r.status === 'PENDING') {
      if (r.exceeds_norm) return '<span class="badge warn" style="background:#b91c1c;color:#fff">NEEDS MGR APPROVAL (&gt;20%)</span>';
      return '<span class="badge warn" style="background:#d97706;color:#fff">AWAITING TRANSPORT</span>';
    }
    if (r.status === 'REJECTED') return '<span class="badge danger" style="background:#dc2626;color:#fff">REJECTED</span>';
    if (r.status === 'CANCELLED') return '<span class="badge" style="background:#64748b;color:#fff">CANCELLED</span>';
    return `<span class="badge">${esc(r.status)}</span>`;
  }

  // Shared Transport Section Review Modal (Approve / Adjust Litres / Reassign Tank / Reject)
  window.openTransportReviewModal = async function (reqRow, tanksArg, onDone) {
    let tanks = Array.isArray(tanksArg) ? tanksArg.filter((t) => t.active !== 0) : [];
    if (!tanks.length) {
      try {
        const tRes = await api('/fuel/tanks').catch(() => ({ tanks: [] }));
        tanks = (tRes.tanks || []).filter((t) => t.active !== 0);
      } catch (_) {}
    }

    const modal = document.createElement('div');
    modal.className = 'modal-bg modal-backdrop';
    const isFull = !!reqRow.is_full_tank;
    const recL = reqRow.recommended_litres != null ? Number(reqRow.recommended_litres) : null;
    const reqL = reqRow.trip_total_fuel || reqRow.requested_litres || '';
    const appL = reqRow.approved_litres != null ? reqRow.approved_litres : reqL;

    modal.innerHTML = `
      <div class="modal" style="max-width:610px;padding:24px">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
          <h2 style="margin:0;font-size:18px">🛡️ Transport Section Fuel Review</h2>
          <span class="badge" style="font-family:monospace">${esc(reqRow.request_no || reqRow.id)}</span>
        </div>
        <p class="muted" style="margin:0 0 12px 0;font-size:12px">
          Review site demand against vehicle consumption norm. You can approve as requested, cap/adjust approved litres, reassign the dispensing tank/station, or reject with reason.
        </p>

        <div class="card" style="padding:12px;margin-bottom:14px;background:rgba(37,99,235,0.06);border:1px solid rgba(37,99,235,0.2);font-size:12px">
          <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px">
            <div><span class="muted">Vehicle (E&amp;C · Reg):</span><br>${vehBadge(reqRow)}</div>
            <div><span class="muted">Site / Requested By:</span><br><b>${esc(reqRow.project_name || 'Central')}</b><br><span class="muted">${esc(reqRow.requester_name || 'Site')} (${esc(reqRow.requested_channel || 'SITE')})</span></div>
            <div><span class="muted">Chart / Machine Log #:</span><br><b>${esc(reqRow.running_chart_no || 'Site Log')}</b></div>
            <div><span class="muted">Meter / Approx Run:</span><br><b>${reqRow.meter_faulty ? '<span class="badge warn">⚠️ FAULTY</span>' : (reqRow.meter_reading ? fmtNum(reqRow.meter_reading, 1) : '—')}</b> ${reqRow.approx_km ? `(${fmtNum(reqRow.approx_km, 1)} ${reqRow.meter_type === 'KM' ? 'km' : 'hr'})` : ''}</div>
            <div><span class="muted">Recommended Norm:</span><br><b style="color:#0369a1">${recL != null ? fmtNum(recL, 1) + ' L' : 'No Norm'}</b></div>
            <div><span class="muted">Site Requested:</span><br>${isFull ? '<span class="badge" style="background:#7c3aed;color:#fff">FULL TANK</span>' : `<b>${fmtNum(reqRow.requested_litres, 1)} L</b>`}${reqRow.exceeds_norm ? ' <span class="badge danger" style="font-size:10px">&gt;20% OVER</span>' : ''}</div>
          </div>
          <div style="margin-top:6px;padding-top:6px;border-top:1px dashed rgba(37,99,235,0.2);display:flex;flex-wrap:wrap;gap:12px">
            <span><b>Request Date:</b> ${esc(reqDateDisplay(reqRow))}</span>
            ${reqRow.requested_at ? `<span><b>Submitted:</b> ${esc(typeof slDateTime === 'function' ? slDateTime(reqRow.requested_at) : String(reqRow.requested_at).slice(0, 16).replace('T', ' '))} <span class="muted">(SLST)</span></span>` : ''}
          </div>
          ${reqRow.driver_name || reqRow.trip_purpose ? `<div style="margin-top:6px;padding-top:6px;border-top:1px dashed rgba(37,99,235,0.2)"><b>Driver:</b> ${esc(reqRow.driver_name || '—')} &nbsp;·&nbsp; <b>Purpose:</b> ${esc(reqRow.trip_purpose || '—')}</div>` : ''}
        </div>

        <form id="form_tr_review" style="display:flex;flex-direction:column;gap:12px">
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
            <div>
              <label style="font-size:12px;font-weight:600">${isFull ? 'Approved Max Estimate (Optional L)' : 'Approved Litres (Cap / Adjust) *'}</label>
              <input type="number" step="0.1" min="0.1" id="trv_approved_litres" ${isFull ? '' : 'required'} class="input" value="${esc(appL)}" placeholder="${isFull ? 'Full Tank (entered at pump)' : 'Litres'}" style="width:100%;font-weight:700">
            </div>
            <div>
              <label style="font-size:12px;font-weight:600">Fuel Source *</label>
              <select id="trv_source_mode" class="input" style="width:100%">
                <option value="TANK" ${reqRow.source_mode !== 'STATION' ? 'selected' : ''}>Site Pump / Bulk Tank</option>
                <option value="STATION" ${reqRow.source_mode === 'STATION' ? 'selected' : ''}>External Filling Station</option>
              </select>
            </div>
          </div>

          <div id="trv_tank_wrap" style="${reqRow.source_mode === 'STATION' ? 'display:none' : ''}">
            <label style="font-size:12px;font-weight:600">Assigned Pump / Bulk Tank *</label>
            <select id="trv_tank_id" class="input" style="width:100%">
              <option value="">-- Select Tank / Bowser --</option>
              ${tanks.map((t) => `<option value="${esc(t.id)}" ${String(reqRow.target_tank_id || '') === String(t.id) ? 'selected' : ''}>${esc(t.name)} (${esc(t.project_name || t.code)})${t.current_litres != null ? ' — Stock: ' + fmtNum(t.current_litres, 0) + 'L' : ''}</option>`).join('')}
            </select>
          </div>
          <div id="trv_station_wrap" style="${reqRow.source_mode === 'STATION' ? '' : 'display:none'}">
            <label style="font-size:12px;font-weight:600">External Filling Station Name *</label>
            <input type="text" id="trv_station_name" class="input" value="${esc(reqRow.station_name || '')}" placeholder="e.g. Ceypetco Divulapitiya" style="width:100%">
          </div>

          <div>
            <label style="font-size:12px;font-weight:600">Transport Remarks / Rejection Reason</label>
            <textarea id="trv_note" rows="2" class="input" placeholder="Approval note or mandatory reason if rejecting..." style="width:100%">${esc(reqRow.review_note || '')}</textarea>
          </div>

          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:4px;flex-wrap:wrap">
            <button type="button" class="btn danger" id="trv_reject">✕ Reject Request</button>
            <div style="display:flex;gap:8px">
              <button type="button" class="btn" id="trv_cancel">Cancel</button>
              <button type="submit" class="btn primary" id="trv_approve">✅ Approve to Pump Queue</button>
            </div>
          </div>
        </form>
      </div>
    `;
    document.body.appendChild(modal);

    const srcSel = modal.querySelector('#trv_source_mode');
    const tankWrap = modal.querySelector('#trv_tank_wrap');
    const stWrap = modal.querySelector('#trv_station_wrap');
    srcSel.onchange = () => {
      const isSt = srcSel.value === 'STATION';
      tankWrap.style.display = isSt ? 'none' : 'block';
      stWrap.style.display = isSt ? 'block' : 'none';
    };

    modal.querySelector('#trv_cancel').onclick = () => modal.remove();
    modal.onclick = (e) => { if (e.target === modal) modal.remove(); };

    modal.querySelector('#trv_reject').onclick = async () => {
      const reason = modal.querySelector('#trv_note').value.trim();
      if (reason.length < 3) {
        notify('Please enter a rejection reason (at least 3 characters)', 'err');
        modal.querySelector('#trv_note').focus();
        return;
      }
      const btn = modal.querySelector('#trv_reject');
      btn.disabled = true;
      try {
        const res = await api(`/fuel/requests/${encodeURIComponent(reqRow.id)}/review`, {
          method: 'POST',
          body: { action: 'REJECT', rejectionReason: reason, reviewNote: reason },
        });
        toast('Fuel request rejected.');
        modal.remove();
        if (typeof onDone === 'function') onDone(res);
      } catch (err) {
        notify(err.message || 'Reject failed', 'err');
        btn.disabled = false;
      }
    };

    modal.querySelector('#form_tr_review').onsubmit = async (e) => {
      e.preventDefault();
      const btn = modal.querySelector('#trv_approve');
      btn.disabled = true;
      btn.textContent = 'Approving...';
      try {
        const rawL = modal.querySelector('#trv_approved_litres').value;
        const isSt = srcSel.value === 'STATION';
        const res = await api(`/fuel/requests/${encodeURIComponent(reqRow.id)}/review`, {
          method: 'POST',
          body: {
            action: 'APPROVE',
            approvedLitres: rawL !== '' ? Number(rawL) : null,
            sourceMode: srcSel.value,
            targetTankId: isSt ? null : (modal.querySelector('#trv_tank_id').value || null),
            stationName: isSt ? modal.querySelector('#trv_station_name').value.trim() : null,
            reviewNote: modal.querySelector('#trv_note').value.trim() || null,
            dispenseNow: false,
          },
        });
        toast('Approved! Request is now in Site Pump Operator queue.');
        modal.remove();
        if (typeof onDone === 'function') onDone(res);
      } catch (err) {
        notify(err.message || 'Approval failed', 'err');
        btn.disabled = false;
        btn.textContent = '✅ Approve to Pump Queue';
      }
    };
  };

  function openCancelRequestModal(reqRow, onDone) {
    const modal = document.createElement('div');
    modal.className = 'modal-bg modal-backdrop';
    modal.innerHTML = `
      <div class="modal" style="max-width:440px;padding:22px">
        <h3 style="margin:0 0 6px 0">Cancel Request ${esc(reqRow.request_no || '')}</h3>
        <div class="muted" style="font-size:12px;margin-bottom:10px">${vehBadge(reqRow)} · ${esc(reqRow.project_name || '')}</div>
        <form id="form_tr_cancel" style="display:flex;flex-direction:column;gap:10px">
          <input type="text" id="trc_reason" required class="input" placeholder="Reason for cancelling..." style="width:100%">
          <div style="display:flex;justify-content:flex-end;gap:8px">
            <button type="button" class="btn" id="trc_close">Back</button>
            <button type="submit" class="btn danger" id="trc_submit">Confirm Cancel</button>
          </div>
        </form>
      </div>
    `;
    document.body.appendChild(modal);
    modal.querySelector('#trc_close').onclick = () => modal.remove();
    modal.onclick = (e) => { if (e.target === modal) modal.remove(); };
    modal.querySelector('#form_tr_cancel').onsubmit = async (e) => {
      e.preventDefault();
      try {
        await api(`/fuel/requests/${encodeURIComponent(reqRow.id)}/cancel`, {
          method: 'POST',
          body: { reason: modal.querySelector('#trc_reason').value.trim() || 'Cancelled' },
        });
        toast('Request cancelled');
        modal.remove();
        if (typeof onDone === 'function') onDone();
      } catch (err) {
        notify(err.message || 'Cancel failed', 'err');
      }
    };
  }

  // Shared Pump Operator Dispatch Modal (supports both Fixed & Full Tank post-fill quantity entry)
  window.openPumpDispatchModal = async function (reqRow, onDone) {
    let tanks = [];
    try {
      const tRes = await api('/fuel/tanks').catch(() => ({ tanks: [] }));
      tanks = (tRes.tanks || []).filter((t) => t.active !== 0);
    } catch (_) {}

    const modal = document.createElement('div');
    modal.className = 'modal-bg modal-backdrop';
    const isFullTank = !!reqRow.is_full_tank;
    const isStation = reqRow.source_mode === 'STATION';
    const recLitres = reqRow.recommended_litres != null ? Number(reqRow.recommended_litres) : null;
    const defaultLitres = isFullTank ? '' : (reqRow.approved_litres || reqRow.trip_total_fuel || reqRow.requested_litres || '');

    modal.innerHTML = `
      <div class="modal" style="max-width:600px;padding:24px">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
          <h2 style="margin:0;font-size:18px">⛽ Pump Operator Dispatch (1 Request = 1 Issue)</h2>
          <span class="badge" style="font-family:monospace">${esc(reqRow.request_no || reqRow.id)}</span>
        </div>
        <p class="muted" style="margin:0 0 12px 0;font-size:12px">
          ${isFullTank
            ? '<b>FULL TANK MODE:</b> Fill vehicle tank completely at the pump, then enter the exact dispensed litres below.'
            : 'Verify metered litres &amp; odometer/hour-meter against the approved Transport Fuel Request.'}
        </p>

        <div class="card" style="padding:12px;margin-bottom:14px;background:rgba(37,99,235,0.06);border:1px solid rgba(37,99,235,0.2);font-size:12px">
          <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:8px">
            <div><span class="muted">Vehicle (E&amp;C · Reg):</span><br>${vehBadge(reqRow)}</div>
            <div><span class="muted">Running Chart #:</span><br><b>${esc(reqRow.running_chart_no || 'Site Log')}</b></div>
            <div><span class="muted">Site / Project:</span><br><b>${esc(reqRow.project_name || 'Central')}</b></div>
            <div><span class="muted">Req Meter / Delta:</span><br><b>${reqRow.meter_faulty ? `<span class="badge warn" title="${esc(reqRow.meter_fault_reason || '')}">⚠️ METER FAULTY</span>` : (reqRow.meter_reading ? fmtNum(reqRow.meter_reading, 1) : '—')}</b> ${reqRow.approx_km ? `(${fmtNum(reqRow.approx_km, 1)} ${reqRow.meter_type === 'KM' ? 'km' : 'hr'})` : ''}</div>
            <div><span class="muted">Recommended Norm:</span><br><b style="color:#0369a1">${recLitres != null ? fmtNum(recLitres, 1) + ' L' : 'No Norm'}</b></div>
            <div><span class="muted">Approved / Requested:</span><br>${isFullTank ? '<span class="badge" style="background:#7c3aed;color:#fff">FULL TANK (Enter After Fill)</span>' : (reqRow.approved_litres != null && Number(reqRow.approved_litres) !== Number(reqRow.requested_litres) ? `<b style="color:#15803d">${fmtNum(reqRow.approved_litres, 1)} L</b> <span class="muted">(Req: ${fmtNum(reqRow.requested_litres, 1)}L)</span>` : `<b>${fmtNum(reqRow.requested_litres, 1)} L</b>`)}</div>
          </div>
          ${(reqRow.request_date || reqRow.requested_at) ? `<div style="margin-top:6px;padding-top:6px;border-top:1px dashed rgba(37,99,235,0.2);display:flex;flex-wrap:wrap;gap:12px">
            <span><b>Request Date:</b> ${esc(reqDateDisplay(reqRow))}</span>
            ${reqRow.requested_at ? `<span><b>Requested:</b> ${esc(typeof slDateTime === 'function' ? slDateTime(reqRow.requested_at) : String(reqRow.requested_at).slice(0, 16).replace('T', ' '))} <span class="muted">(SLST${typeof timeAgo === 'function' ? ' · ' + esc(timeAgo(reqRow.requested_at)) : ''})</span></span>` : ''}
            ${reqRow.approved_at ? `<span><b>Approved:</b> ${esc(typeof slDateTime === 'function' ? slDateTime(reqRow.approved_at) : String(reqRow.approved_at).slice(0, 16).replace('T', ' '))}</span>` : ''}
          </div>` : ''}
          ${reqRow.driver_name || reqRow.trip_purpose ? `<div style="margin-top:6px;padding-top:6px;border-top:1px dashed rgba(37,99,235,0.2)"><b>Driver:</b> ${esc(reqRow.driver_name || '—')} &nbsp;·&nbsp; <b>Trip:</b> ${esc(reqRow.trip_purpose || '—')}</div>` : ''}
        </div>
        <div id="pd_compliance_banner" style="display:none;justify-content:space-between;align-items:center;gap:8px;padding:8px 10px;border-radius:6px;margin-bottom:10px;font-size:12px"></div>

        <form id="form_pump_dispatch" style="display:flex;flex-direction:column;gap:12px">
          <div style="display:grid;grid-template-columns:1.2fr 1fr 1fr;gap:10px">
            <div>
              <label style="font-size:12px;font-weight:600;color:${isFullTank ? '#6d28d9' : 'inherit'}">
                ${isFullTank ? 'Actual Filled Litres (Post-Fill) *' : 'Actual Dispensed Litres *'}
              </label>
              <input type="number" step="0.01" min="0.1" id="pd_litres" required class="input" value="${esc(defaultLitres)}" placeholder="${isFullTank ? 'Enter exact L after full' : '0.00'}" style="width:100%;${isFullTank ? 'border-color:#7c3aed;font-weight:700' : ''}">
            </div>
            <div>
              <label style="font-size:12px;font-weight:600">Fuel Rate (Rs / L)</label>
              <input type="number" step="0.01" min="0" id="pd_price_rs" class="input" placeholder="Auto tariff" style="width:100%">
            </div>
            <div>
              <label style="font-size:12px;font-weight:600;display:flex;justify-content:space-between;align-items:center;gap:4px">
                <span>Issue Date &amp; Time</span>
                ${reqRow.request_date && reqRow.request_date !== localTodayStr()
                  ? `<button type="button" id="pd_use_req_date" style="background:none;border:none;padding:0;color:#2563eb;font-size:10.5px;font-weight:600;cursor:pointer;text-decoration:underline" title="Set Issue Date to the Request Date">Use ${esc(reqRow.request_date)}</button>`
                  : ''}
              </label>
              <input type="datetime-local" id="pd_date" class="input" style="width:100%">
            </div>
          </div>

          <div id="pd_variance_banner" style="display:none;padding:9px 12px;border-radius:8px;font-size:12px"></div>

          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
            <div>
              <label style="font-size:12px;font-weight:600">${isStation ? 'Filling Station *' : 'Pump / Bulk Tank *'}</label>
              ${isStation
                ? `<input type="text" id="pd_station" required class="input" value="${esc(reqRow.station_name || '')}" style="width:100%">`
                : `<select id="pd_tank_id" required class="input" style="width:100%" ${ME && ME.fuelScope && ME.fuelScope.scoped && tanks.length <= 1 ? 'disabled' : ''}>
                    ${!(ME && ME.fuelScope && ME.fuelScope.scoped && tanks.length <= 1) ? '<option value="">-- Select Tank / Bowser --</option>' : ''}
                    ${tanks.map((t) => `<option value="${esc(t.id)}" ${String(reqRow.target_tank_id || (tanks.length === 1 ? t.id : '')) === String(t.id) ? 'selected' : ''}>${esc(t.name)} (${esc(t.project_name || t.code)})</option>`).join('')}
                  </select>`}
            </div>
            <div>
              <label style="font-size:12px;font-weight:600">Pump Verified Meter (${esc(reqRow.meter_type || 'KM/HR')})</label>
              <input type="number" step="0.1" id="pd_meter" class="input" value="${!reqRow.meter_faulty && reqRow.meter_reading != null ? esc(reqRow.meter_reading) : ''}" ${reqRow.meter_faulty ? 'disabled' : ''} placeholder="Enter meter reading" style="width:100%">
            </div>
          </div>

          <div style="padding:8px 10px;border-radius:6px;background:rgba(245,158,11,0.08);border:1px solid rgba(245,158,11,0.28)">
            <label style="display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;color:#92400e;cursor:pointer">
              <input type="checkbox" id="pd_meter_faulty" ${reqRow.meter_faulty ? 'checked' : ''}>
              <span>⚠️ Meter Faulty / Not Working (logs repair alert instead of blank reading)</span>
            </label>
            <div id="pd_fault_reason_wrap" style="margin-top:6px;${reqRow.meter_faulty ? '' : 'display:none'}">
              <input type="text" id="pd_meter_fault_reason" class="input" value="${esc(reqRow.meter_fault_reason || '')}" placeholder="Fault reason * (e.g. Hour meter blank / cable snapped)" style="width:100%">
            </div>
          </div>

          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
            <div>
              <label style="font-size:12px;font-weight:600">Pump Operator / Driver</label>
              <input type="text" id="pd_driver" class="input" value="${esc(reqRow.driver_name || '')}" style="width:100%">
            </div>
            <div>
              <label style="font-size:12px;font-weight:600">Pump Slip / Remarks</label>
              <input type="text" id="pd_notes" class="input" placeholder="Optional meter slip or full-tank check note" style="width:100%">
            </div>
          </div>

          <label id="pd_override_wrap" style="display:none;font-size:12px;color:#b45309;align-items:center;gap:6px;background:rgba(245,158,11,0.12);padding:8px 10px;border-radius:6px">
            <input type="checkbox" id="pd_override_meter">
            <span>Override Meter Guard warning (confirmed physical reading)</span>
          </label>

          <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:6px">
            <button type="button" class="btn" id="pd_cancel">Cancel</button>
            <button type="submit" class="btn primary" id="pd_submit">⛽ Confirm Dispatch &amp; Cross-Check</button>
          </div>
        </form>
      </div>
    `;
    document.body.appendChild(modal);

    const dateInp = modal.querySelector('#pd_date');
    dateInp.value = localNowInputStr();
    const useReqDateBtn = modal.querySelector('#pd_use_req_date');
    if (useReqDateBtn && reqRow.request_date) {
      useReqDateBtn.onclick = () => {
        const curTime = (dateInp.value && dateInp.value.length >= 16)
          ? dateInp.value.slice(11, 16)
          : localNowInputStr().slice(11, 16);
        dateInp.value = `${reqRow.request_date}T${curTime}`;
        loadTariff();
      };
    }
    loadVehicleComplianceWarning(modal.querySelector('#pd_compliance_banner'), {
      assetId: reqRow.asset_id,
      assetCode: reqRow.asset_code,
    });
    const litresInp = modal.querySelector('#pd_litres');
    const priceRsInp = modal.querySelector('#pd_price_rs');
    const varBanner = modal.querySelector('#pd_variance_banner');
    let priceEdited = false;

    async function loadTariff() {
      if (priceEdited) return;
      try {
        const ft = reqRow.fuel_type || 'AUTO_DIESEL';
        const dt = String(dateInp.value || localTodayStr()).slice(0, 10);
        const res = await api(`/fuel/prices/lookup?fuelType=${encodeURIComponent(ft)}&date=${encodeURIComponent(dt)}`);
        if (!priceEdited && res && res.pricePerLitreCents > 0) {
          priceRsInp.value = (res.pricePerLitreCents / 100).toFixed(2);
        }
      } catch (_) {}
    }
    loadTariff();
    dateInp.onchange = loadTariff;
    priceRsInp.oninput = () => { priceEdited = priceRsInp.value.trim() !== ''; };

    const pdFaultyChk = modal.querySelector('#pd_meter_faulty');
    const pdFaultWrap = modal.querySelector('#pd_fault_reason_wrap');
    const pdFaultReasonInp = modal.querySelector('#pd_meter_fault_reason');
    const pdMeterInp = modal.querySelector('#pd_meter');

    function updateVariancePreview() {
      const l = Number(litresInp.value || 0);
      if (!l || l <= 0) {
        varBanner.style.display = 'none';
        return;
      }
      varBanner.style.display = 'block';

      const basis = reqRow.consumption_basis === 'km' || (!reqRow.consumption_basis && reqRow.meter_type === 'KM') ? 'km' : 'hr';
      const isFaulty = !!(pdFaultyChk && pdFaultyChk.checked);
      const enteredMeter = !isFaulty && pdMeterInp && pdMeterInp.value !== '' ? Number(pdMeterInp.value) : null;
      const prevM = reqRow.prev_meter_reading != null ? Number(reqRow.prev_meter_reading) : null;
      let effRunning = null;
      if (!isFaulty && Number.isFinite(enteredMeter) && Number.isFinite(prevM) && enteredMeter > prevM) {
        effRunning = Math.round((enteredMeter - prevM) * 10) / 10;
      } else if (reqRow.approx_km != null && Number(reqRow.approx_km) > 0) {
        effRunning = Number(reqRow.approx_km);
      }

      const ac = computeActualConsumptionClient({
        running: effRunning,
        fuelLitres: l,
        basis,
        standardNormRaw: reqRow.consumption_norm,
        recommendedLitres: recLitres,
      });

      const formulaTxt = ac.actual != null
        ? (ac.basis === 'km'
          ? `${fmtNum(ac.totalRunning, 1)} km ÷ ${fmtNum(ac.fuelLitres, 1)} L`
          : `${fmtNum(ac.fuelLitres, 1)} L ÷ ${fmtNum(ac.totalRunning, 1)} hr`)
        : 'Enter valid running delta & fuel qty';
      const acColor = ac.status === 'HIGH' ? '#dc2626' : (ac.status === 'NORMAL' ? '#059669' : (ac.status === 'WATCH' ? '#d97706' : 'inherit'));
      const acLineHtml = `
        <div style="margin-top:6px;padding-top:6px;border-top:1px dashed rgba(15,23,42,0.18);display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px">
          <div>
            <b>Actual Consumption${isFullTank ? ' (Full Tank)' : ''}:</b>
            <span style="font-weight:800;color:${acColor};margin-left:4px">${esc(ac.display)}</span>
            ${ac.standard != null ? `<span class="muted" style="margin-left:6px">(Std: ${esc(ac.standardDisplay)})</span>` : ''}
            ${consumptionStatusBadge(ac.status, ac.overPct)}
          </div>
          <span class="muted" style="font-size:11px">${esc(formulaTxt)}</span>
        </div>
      `;

      if (recLitres != null && recLitres > 0) {
        const diff = Math.round((l - recLitres) * 10) / 10;
        const pct = Math.round(((l - recLitres) / recLitres) * 1000) / 10;
        const over = l > recLitres * 1.15;
        const under = l < recLitres * 0.65;
        varBanner.style.background = over ? 'rgba(220,38,38,0.12)' : (under ? 'rgba(245,158,11,0.12)' : 'rgba(16,185,129,0.1)');
        varBanner.style.border = over ? '1px solid #dc2626' : (under ? '1px solid #d97706' : '1px solid rgba(16,185,129,0.35)');
        varBanner.innerHTML = `${over ? '🚨 <b>CROSS-CHECK WARNING:</b> Exceeds recommended fuel by ' : (under ? '⚠️ <b>LOW FILL NOTICE:</b> Below recommended by ' : '✅ <b>CROSS-CHECK OK:</b> Variance vs Recommended: ')}<b>${diff > 0 ? '+' : ''}${fmtNum(diff, 1)} L (${pct > 0 ? '+' : ''}${fmtNum(pct, 1)}%)</b>${acLineHtml}`;
      } else {
        varBanner.style.background = 'rgba(100,116,139,0.1)';
        varBanner.style.border = '1px solid rgba(100,116,139,0.3)';
        varBanner.innerHTML = `ℹ️ Issuing <b>${fmtNum(l, 1)} L</b> against request <b>${esc(reqRow.request_no)}</b> (No vehicle consumption norm configured).${acLineHtml}`;
      }
    }
    litresInp.oninput = updateVariancePreview;
    if (pdMeterInp) pdMeterInp.oninput = updateVariancePreview;
    updateVariancePreview();

    if (pdFaultyChk) {
      pdFaultyChk.onchange = () => {
        const isFaulty = pdFaultyChk.checked;
        if (pdFaultWrap) pdFaultWrap.style.display = isFaulty ? '' : 'none';
        if (pdMeterInp) {
          pdMeterInp.disabled = isFaulty;
          if (isFaulty) pdMeterInp.value = '';
        }
        updateVariancePreview();
      };
    }

    modal.querySelector('#pd_cancel').onclick = () => modal.remove();
    modal.onclick = (e) => { if (e.target === modal) modal.remove(); };

    modal.querySelector('#form_pump_dispatch').onsubmit = async (e) => {
      e.preventDefault();
      const isFaulty = !!(pdFaultyChk && pdFaultyChk.checked);
      const faultReason = pdFaultReasonInp ? pdFaultReasonInp.value.trim() : '';
      const meterVal = !isFaulty && pdMeterInp && pdMeterInp.value !== '' ? Number(pdMeterInp.value) : null;
      if (isFaulty) {
        if (faultReason.length < 3) {
          notify('Enter the faulty meter reason (at least 3 characters)', 'err');
          return;
        }
      } else if (!(Number.isFinite(meterVal) && meterVal > 0)) {
        notify('Enter a valid Pump Verified Meter reading (> 0), or mark Meter Faulty', 'err');
        return;
      }

      const btn = modal.querySelector('#pd_submit');
      btn.disabled = true;
      btn.textContent = 'Recording...';
      try {
        const rawRate = priceRsInp.value.trim();
        const fuelPriceCents = rawRate !== '' && Number(rawRate) > 0 ? Math.round(Number(rawRate) * 100) : null;
        const tankSel = modal.querySelector('#pd_tank_id');
        const stInp = modal.querySelector('#pd_station');
        const body = {
          litres: Number(litresInp.value),
          fuelPriceCents,
          issueDate: dateInp.value ? dateInp.value.replace('T', ' ') : null,
          sourceTankId: tankSel ? (tankSel.value || null) : null,
          stationName: stInp ? stInp.value.trim() : null,
          meterReading: meterVal,
          meterFaulty: isFaulty,
          meterFaultReason: isFaulty ? faultReason : null,
          driverName: modal.querySelector('#pd_driver').value.trim() || null,
          notes: modal.querySelector('#pd_notes').value.trim() || null,
          ignoreMeterWarning: modal.querySelector('#pd_override_meter').checked,
        };
        const res = await api(`/fuel/requests/${encodeURIComponent(reqRow.id)}/issue`, { method: 'POST', body });
        const iss = res.issue || {};
        toast(`Issued ${fmtNum(iss.litres, 1)} L (${iss.issue_no || 'Saved'}) · Cross-Check: ${iss.cross_check_status || 'OK'}`);
        modal.remove();
        if (typeof onDone === 'function') onDone(res);
      } catch (err) {
        if (String(err.message || '').toLowerCase().includes('backwards') || String(err.message || '').toLowerCase().includes('last recorded')) {
          modal.querySelector('#pd_override_wrap').style.display = 'flex';
        }
        notify(err.message || 'Failed to record pump issue', 'err');
        btn.disabled = false;
        btn.textContent = '⛽ Confirm Dispatch & Cross-Check';
      }
    };
  };

  async function renderTransportFuel(content) {
    const hashParts = (location.hash || '').split('?');
    const queryParams = new URLSearchParams(hashParts[1] || '');
    let activeTab = queryParams.get('tab') || 'request';

    const canReq = isAdmin() || canDo('fuel.transport.request', 'fuel.request');
    const canApprove = isAdmin() || canDo('fuel.approve_request', 'fuel.approve', 'fuel.approve_site_request');
    const canIssue = isAdmin() || canDo('fuel.issue');
    const canAudit = isAdmin() || canDo('fuel.transport.crosscheck', 'fuel.reports.view');

    let bootstrap = { tanks: [], projects: [], vehicles: [], fuelScope: (ME && ME.fuelScope) || {} };
    try {
      const tbRes = await api('/fuel/transport-bootstrap').catch(() => null);
      if (tbRes) {
        bootstrap.tanks = tbRes.tanks || [];
        bootstrap.projects = tbRes.projects || [];
        bootstrap.vehicles = tbRes.vehicles || [];
        if (tbRes.fuelScope) bootstrap.fuelScope = tbRes.fuelScope;
      }
    } catch (_) {}

    // Lookup map so typing either E&C No, Vehicle Reg, or "DT-15 (LM-5722)" resolves cleanly
    const vehicleLookup = new Map();
    const squashStr = (s) => String(s || '').trim().toUpperCase().replace(/[-\s/().]/g, '');
    for (const v of bootstrap.vehicles || []) {
      const keys = [
        v.display, v.code, v.ec_code, v.registration,
        squashStr(v.display), squashStr(v.code), squashStr(v.ec_code), squashStr(v.registration),
      ].filter(Boolean);
      for (const k of keys) {
        const up = String(k).trim().toUpperCase();
        if (!vehicleLookup.has(up)) vehicleLookup.set(up, v);
      }
    }
    function resolvePickedVehicle(raw) {
      const s = String(raw || '').trim();
      if (!s) return null;
      return vehicleLookup.get(s.toUpperCase()) || vehicleLookup.get(squashStr(s)) || null;
    }

    const tfScope = bootstrap.fuelScope || (ME && ME.fuelScope) || {};
    const isScopedSite = !!tfScope.scoped;
    const defaultProjectId = isScopedSite && tfScope.projectId != null
      ? String(tfScope.projectId)
      : ((ME && (ME.assignedProjectId || ME.activeProjectId)) ? String(ME.assignedProjectId || ME.activeProjectId) : 'ALL');
    const defaultTankId = (tfScope.tankId ? String(tfScope.tankId) : '')
      || ((ME && ME.assignedTankId) ? String(ME.assignedTankId) : '')
      || (isScopedSite && bootstrap.tanks.length === 1 ? String(bootstrap.tanks[0].id) : '');

    if (activeTab === 'crosscheck' && !canAudit) activeTab = canReq ? 'request' : 'queue';

    content.innerHTML = `
      <div class="page-head" style="display:flex;justify-content:space-between;align-items:flex-end;flex-wrap:wrap;gap:12px;margin-bottom:14px">
        <div>
          <h1 style="margin:0;font-size:22px">🚛 Transport Fuel &amp; Running Chart</h1>
          <p class="muted" style="margin:4px 0 0 0;font-size:12.5px">
            <b>No Request, No Issue</b> · Raise site fuel requests with Meter Reading, Recommended Fuel &amp; Full Tank Post-Fill
            ${isScopedSite && bootstrap.projects[0] ? ` · <span class="badge blue">🔒 Site-Locked: ${esc(bootstrap.projects[0].name)}</span>` : ''}
          </p>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <select id="tf_global_site" class="input sm" style="min-width:190px" ${isScopedSite && bootstrap.projects.length <= 1 ? 'disabled' : ''}>
            ${!isScopedSite ? '<option value="ALL">🌐 All Sites &amp; Projects</option>' : ''}
            ${bootstrap.projects.map((p) => `<option value="${esc(p.id)}" ${defaultProjectId === String(p.id) ? 'selected' : ''}>${esc(p.code ? p.code + ' · ' + p.name : p.name)}</option>`).join('')}
          </select>
          <select id="tf_global_tank" class="input sm" style="min-width:210px" ${isScopedSite && bootstrap.tanks.length <= 1 ? 'disabled' : ''}>
            ${!isScopedSite ? '<option value="ALL">🛢️ All Site Pumps / Tanks</option>' : ''}
            ${bootstrap.tanks.map((t) => `<option value="${esc(t.id)}" ${defaultTankId === String(t.id) ? 'selected' : ''}>${esc(t.name)} (${esc(t.project_name || 'Central')})</option>`).join('')}
          </select>
        </div>
      </div>

      <div id="tf_summary_strip" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(175px,1fr));gap:10px;margin-bottom:14px"></div>

      <div class="tabs" id="tf_tabs" style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:14px;border-bottom:1px solid var(--border);padding-bottom:8px">
        <button class="btn tf-tab ${activeTab === 'request' ? 'primary' : ''}" data-tab="request">📝 1. Request &amp; Running Chart</button>
        <button class="btn tf-tab ${activeTab === 'queue' ? 'primary' : ''}" data-tab="queue">⛽ 2. Pump Dispatch &amp; Requests Queue <span id="tf_queue_badge" class="badge" style="margin-left:4px">0</span></button>
        ${canAudit ? `<button class="btn tf-tab ${activeTab === 'crosscheck' ? 'primary' : ''}" data-tab="crosscheck">🔍 3. Cross-Check &amp; Variance Audit</button>` : ''}
        <button class="btn tf-tab ${activeTab === 'transfers' ? 'primary' : ''}" data-tab="transfers">🔄 4. Tank Transfers <span id="tf_transfers_badge" class="badge" style="margin-left:4px">0</span></button>
      </div>

      <div id="tf_tab_body"></div>
    `;

    const siteSel = qs('#tf_global_site', content);
    const tankSel = qs('#tf_global_tank', content);

    async function refreshSummary() {
      const strip = qs('#tf_summary_strip', content);
      try {
        const q = new URLSearchParams();
        if (siteSel.value && siteSel.value !== 'ALL') q.set('projectId', siteSel.value);
        if (tankSel.value && tankSel.value !== 'ALL') q.set('tankId', tankSel.value);
        const [reqRes, ccRes, ttRes] = await Promise.all([
          api(`/fuel/requests?${q.toString()}`),
          canAudit ? api(`/fuel/cross-check?${q.toString()}`).catch(() => ({ summary: {} })) : Promise.resolve({ summary: null }),
          api(`/fuel/tank-transfers?status=OPEN&limit=1&${q.toString()}`).catch(() => ({ summary: {} })),
        ]);
        const reqs = reqRes.requests || [];
        const readyPump = reqs.filter((r) => r.status === 'APPROVED').length;
        const needMgr = reqs.filter((r) => r.status === 'PENDING').length;
        const fulfilledLocal = reqs.filter((r) => r.status === 'FULFILLED').length;
        const fullTankLocal = reqs.filter((r) => r.is_full_tank).length;
        const s = (ccRes && ccRes.summary) || {
          fulfilledCount: fulfilledLocal,
          fullTankCount: fullTankLocal,
        };
        const qBadge = qs('#tf_queue_badge', content);
        if (qBadge) qBadge.textContent = String(readyPump + needMgr);
        const tBadge = qs('#tf_transfers_badge', content);
        if (tBadge && ttRes && ttRes.summary) tBadge.textContent = String(ttRes.summary.openTotal || 0);

        strip.innerHTML = `
          <div class="card kpi-card" style="padding:12px 14px">
            <div class="muted" style="font-size:11px;font-weight:600">READY AT PUMP (APPROVED)</div>
            <div style="font-size:22px;font-weight:800;color:#2563eb">${readyPump}</div>
            <div class="muted" style="font-size:11px">${needMgr} awaiting Transport review</div>
          </div>
          <div class="card kpi-card" style="padding:12px 14px">
            <div class="muted" style="font-size:11px;font-weight:600">FULFILLED AT PUMP</div>
            <div style="font-size:22px;font-weight:800;color:#059669">${s.fulfilledCount || 0}</div>
            <div class="muted" style="font-size:11px">${s.fullTankCount || 0} Full Tank post-fill</div>
          </div>
          ${canAudit ? `
          <div class="card kpi-card" style="padding:12px 14px">
            <div class="muted" style="font-size:11px;font-weight:600">RECOMMENDED VS ACTUAL</div>
            <div style="font-size:20px;font-weight:800">${fmtNum(s.totalActualLitres || 0, 1)} L <span class="muted" style="font-size:12px">/ ${fmtNum(s.totalRecommendedLitres || 0, 1)} L</span></div>
            <div class="muted" style="font-size:11px">Net Variance: <b>${(s.netVarianceLitres || 0) > 0 ? '+' : ''}${fmtNum(s.netVarianceLitres || 0, 1)} L</b></div>
          </div>
          <div class="card kpi-card" style="padding:12px 14px;${(s.flaggedCount || 0) > 0 ? 'border-color:#dc2626' : ''}">
            <div class="muted" style="font-size:11px;font-weight:600">CROSS-CHECK FLAGS</div>
            <div style="font-size:22px;font-weight:800;color:${(s.flaggedCount || 0) > 0 ? '#dc2626' : '#059669'}">${s.flaggedCount || 0}</div>
            <div class="muted" style="font-size:11px">${s.overRecommendedCount || 0} over-norm · ${s.meterMismatchCount || 0} meter flag</div>
          </div>` : `
          <div class="card kpi-card" style="padding:12px 14px">
            <div class="muted" style="font-size:11px;font-weight:600">TOTAL SITE REQUESTS</div>
            <div style="font-size:22px;font-weight:800">${reqs.length}</div>
            <div class="muted" style="font-size:11px">Scoped to your assigned site</div>
          </div>`}
        `;
      } catch (_) {}
    }

    function switchTab(tab) {
      activeTab = tab;
      qsa('.tf-tab', content).forEach((b) => b.classList.toggle('primary', b.getAttribute('data-tab') === tab));
      renderActiveTab();
    }

    qsa('.tf-tab', content).forEach((b) => {
      b.onclick = () => switchTab(b.getAttribute('data-tab'));
    });

    siteSel.onchange = () => {
      // Filter tank selector choices optionally or keep all visible while filtering data
      refreshSummary();
      renderActiveTab();
    };
    tankSel.onchange = () => {
      refreshSummary();
      renderActiveTab();
    };

    async function renderActiveTab() {
      const box = qs('#tf_tab_body', content);
      if (activeTab === 'request') await renderRequestTab(box);
      else if (activeTab === 'queue') await renderQueueTab(box);
      else if (activeTab === 'crosscheck') await renderCrossCheckTab(box);
      else if (activeTab === 'transfers' && typeof window.renderTankTransfersPanel === 'function') {
        await window.renderTankTransfersPanel(box, {
          projectId: siteSel.value,
          tankId: tankSel.value,
          onChanged: refreshSummary,
        });
      }
    }

    // -----------------------------------------------------------------------
    // TAB 1: Raise Transport Fuel Request & Running Chart
    // -----------------------------------------------------------------------
    async function renderRequestTab(box) {
      const initTank = tankSel.value !== 'ALL'
        ? tankSel.value
        : (defaultTankId || (bootstrap.tanks[0] && bootstrap.tanks[0].id) || '');

      box.innerHTML = `
        <div style="display:grid;grid-template-columns:1.25fr 1fr;gap:14px;align-items:start">
          <div class="card" style="padding:18px">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
              <h3 style="margin:0;font-size:16px">📝 New Transport Fuel &amp; Running Chart Request</h3>
              <span class="badge" style="background:#0f172a;color:#fff">Auto Recommended Fuel</span>
            </div>
            ${!canReq ? `<div class="card" style="padding:12px;background:rgba(245,158,11,0.1);border:1px solid #d97706">You have view-only access to Transport Fuel.</div>` : `
            ${isScopedSite ? `<div style="padding:8px 10px;margin-bottom:10px;border-radius:6px;background:rgba(37,99,235,0.08);border:1px solid rgba(37,99,235,0.25);font-size:12px;color:#1e40af">ℹ️ <b>Site Fuel Workflow:</b> Site requests are routed to the <b>Transport Section</b> for approval before appearing in your Site Pump Operator’s queue.</div>` : ''}
            <form id="tf_form_request" style="display:flex;flex-direction:column;gap:12px">
              <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
                <div>
                  <label style="font-size:12px;font-weight:600">Vehicle / Machine (E&amp;C No or Reg No) *</label>
                  <input type="text" id="tfr_asset" required list="tfr_veh_list" class="input" placeholder="Type E&C (DT-15, WB-04) or Reg (LM-5722)..." style="width:100%">
                  <datalist id="tfr_veh_list">
                    ${bootstrap.vehicles.map((v) => `<option value="${esc(v.display || vehText(v))}">${esc(v.code || '')} · ${esc(v.registration || 'No Reg')} · ${esc(v.category || '')} · ${esc(v.current_site || '')}</option>`).join('')}
                  </datalist>
                </div>
                <div>
                  <label style="font-size:12px;font-weight:600">Site / Project</label>
                  <select id="tfr_project" class="input" style="width:100%" ${isScopedSite && bootstrap.projects.length <= 1 ? 'disabled' : ''}>
                    ${!isScopedSite ? '<option value="">Auto from Target Tank / Asset</option>' : ''}
                    ${bootstrap.projects.map((p) => `<option value="${esc(p.id)}" ${(siteSel.value === String(p.id) || (isScopedSite && bootstrap.projects.length === 1)) ? 'selected' : ''}>${esc(p.code ? p.code + ' · ' + p.name : p.name)}</option>`).join('')}
                  </select>
                </div>
              </div>

              <div id="tfr_compliance_banner" style="display:none;justify-content:space-between;align-items:center;gap:8px;padding:8px 10px;border-radius:6px;font-size:12px"></div>

              <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
                <div>
                  <label style="font-size:12px;font-weight:600">Request Date <span class="muted" style="font-weight:400">(Optional)</span></label>
                  <input type="date" id="tfr_request_date" class="input" style="width:100%">
                  <div id="tfr_date_hint" class="muted" style="font-size:11px;margin-top:3px">Auto: Today (${esc(localTodayStr())}) if not selected</div>
                </div>
                <div>
                  <label id="tfr_chart_label" style="font-size:12px;font-weight:600">Running Chart No <span id="tfr_chart_star">*</span></label>
                  <input type="text" id="tfr_chart_no" required class="input" placeholder="e.g. RC-2026-1042" style="width:100%">
                </div>
              </div>

              <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
                <div>
                  <label style="font-size:12px;font-weight:600">Driver / Operator</label>
                  <input type="text" id="tfr_driver" class="input" placeholder="Driver name" style="width:100%">
                </div>
                <div>
                  <label style="font-size:12px;font-weight:600">Trip Purpose / Route</label>
                  <input type="text" id="tfr_purpose" class="input" placeholder="e.g. Badalgama -> CEP-03 haul" style="width:100%">
                </div>
              </div>

              <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px;padding:10px;border-radius:8px;background:rgba(15,23,42,0.03);border:1px solid var(--border)">
                <div>
                  <label style="font-size:12px;font-weight:600">Previous Meter Reading</label>
                  <input type="number" step="0.1" id="tfr_prev_meter" class="input" placeholder="Auto loaded" style="width:100%;background:rgba(148,163,184,0.1)">
                </div>
                <div>
                  <label style="font-size:12px;font-weight:600">Current Meter Reading <span id="tfr_meter_star">*</span></label>
                  <input type="number" step="0.1" min="0.1" id="tfr_meter" required class="input" placeholder="Running chart meter" style="width:100%">
                  <label style="display:flex;align-items:center;gap:6px;margin-top:5px;font-size:11.5px;font-weight:600;color:#b45309;cursor:pointer">
                    <input type="checkbox" id="tfr_meter_faulty">
                    <span>⚠️ Meter Faulty / Not Working</span>
                  </label>
                  <div id="tfr_fault_wrap" style="display:none;margin-top:5px">
                    <input type="text" id="tfr_meter_fault_reason" class="input" placeholder="Fault reason * (e.g. Hour meter blank)" style="width:100%;font-size:11.5px">
                  </div>
                </div>
                <div>
                  <label style="font-size:12px;font-weight:600">Approx KM / Hours <span id="tfr_approx_src" class="muted" style="font-weight:400">(auto or manual)</span></label>
                  <input type="number" step="0.1" min="0" id="tfr_approx_km" class="input" placeholder="Auto from delta or manual" style="width:100%">
                </div>
              </div>

              <div id="tfr_calc_banner" style="padding:12px;border-radius:8px;background:rgba(37,99,235,0.06);border:1px solid rgba(37,99,235,0.2);font-size:12.5px">
                Enter vehicle code and Running Chart meter reading / Approx KM to calculate <b>Recommended Fuel Quantity</b>.
              </div>

              <div style="display:grid;grid-template-columns:1fr 1.2fr;gap:10px;align-items:end">
                <div>
                  <label style="font-size:12px;font-weight:600">Fuel Source *</label>
                  <select id="tfr_source_mode" class="input" style="width:100%">
                    <option value="TANK">Site Pump / Bulk Tank / Bowser</option>
                    <option value="STATION">External Filling Station</option>
                  </select>
                </div>
                <div id="tfr_tank_wrap">
                  <label style="font-size:12px;font-weight:600">Target Pump Operator / Tank *</label>
                  <select id="tfr_tank_id" class="input" style="width:100%" ${isScopedSite && bootstrap.tanks.length <= 1 ? 'disabled' : ''}>
                    ${!(isScopedSite && bootstrap.tanks.length <= 1) ? '<option value="">-- Select Site Tank / Pump --</option>' : ''}
                    ${bootstrap.tanks.map((t) => `<option value="${esc(t.id)}" ${String(initTank) === String(t.id) ? 'selected' : ''}>🛢️ ${esc(t.name)} (${esc(t.project_name || 'Central')})</option>`).join('')}
                  </select>
                </div>
                <div id="tfr_station_wrap" style="display:none">
                  <label style="font-size:12px;font-weight:600">External Filling Station Name *</label>
                  <input type="text" id="tfr_station_name" class="input" placeholder="e.g. Ceypetco Divulapitiya" style="width:100%">
                </div>
              </div>

              <div style="padding:12px;border-radius:8px;border:1px solid rgba(124,58,237,0.28);background:rgba(124,58,237,0.05)">
                <label style="display:flex;align-items:center;gap:8px;cursor:pointer;font-weight:700;font-size:13px;color:#5b21b6">
                  <input type="checkbox" id="tfr_full_tank">
                  <span>⛽ Full Tank Issue (Pump operator fills full tank first &amp; enters actual litres after)</span>
                </label>
                <div id="tfr_trip_fuel_row" style="margin-top:10px;display:grid;grid-template-columns:1fr 1fr;gap:10px">
                  <div>
                    <label style="font-size:12px;font-weight:600">Trip Total Fuel Requested (L) <span id="tfr_fuel_req_star">*</span></label>
                    <input type="number" step="0.1" min="0" id="tfr_trip_fuel" class="input" placeholder="e.g. 45.0" style="width:100%">
                  </div>
                  <div>
                    <label style="font-size:12px;font-weight:600">Fuel Kind</label>
                    <select id="tfr_fuel_type" class="input" style="width:100%">
                      <option value="AUTO_DIESEL">Auto Diesel</option>
                      <option value="SUPER_DIESEL">Super Diesel</option>
                      <option value="PETROL_92">Petrol 92</option>
                      <option value="PETROL_95">Petrol 95</option>
                      <option value="KEROSENE">Kerosene</option>
                    </select>
                  </div>
                </div>
              </div>

              <div id="tfr_approval_warn" style="display:none;padding:10px 12px;border-radius:8px;background:rgba(245,158,11,0.14);border:1px solid #d97706;font-size:12px;color:#92400e"></div>

              <div style="display:flex;justify-content:flex-end;gap:8px">
                <button type="submit" class="btn primary" id="tfr_submit">📨 Submit Request to Pump / Queue</button>
              </div>
            </form>`}
          </div>

          <div class="card" style="padding:16px">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px">
              <h3 style="margin:0;font-size:15px">⏱️ Recent Requests (This Filter)</h3>
              <button class="btn sm" id="tfr_go_queue">Open Dispatch Queue →</button>
            </div>
            <div id="tfr_recent_list" class="muted" style="font-size:12.5px">Loading...</div>
          </div>
        </div>
      `;

      qs('#tfr_go_queue', box).onclick = () => switchTab('queue');

      const form = qs('#tf_form_request', box);
      if (form) {
        const assetInp = qs('#tfr_asset', box);
        const requestDateInp = qs('#tfr_request_date', box);
        const dateHintEl = qs('#tfr_date_hint', box);
        const prevMeterInp = qs('#tfr_prev_meter', box);
        const meterInp = qs('#tfr_meter', box);
        const meterFaultyChk = qs('#tfr_meter_faulty', box);
        const faultWrap = qs('#tfr_fault_wrap', box);
        const meterFaultReasonInp = qs('#tfr_meter_fault_reason', box);
        const approxInp = qs('#tfr_approx_km', box);
        const approxSrcEl = qs('#tfr_approx_src', box);
        const calcBanner = qs('#tfr_calc_banner', box);
        const srcModeSel = qs('#tfr_source_mode', box);
        const tankWrap = qs('#tfr_tank_wrap', box);
        const stationWrap = qs('#tfr_station_wrap', box);
        const tankIdSel = qs('#tfr_tank_id', box);
        const projectSel = qs('#tfr_project', box);
        const fullChk = qs('#tfr_full_tank', box);
        const tripFuelInp = qs('#tfr_trip_fuel', box);
        const approvalWarn = qs('#tfr_approval_warn', box);

        let lastRecommended = null;
        let manualApproxEdited = false;
        let manualPrevMeterEdited = false;
        let calcTimer = null;

        function syncRequestDateHint() {
          if (!dateHintEl || !requestDateInp) return;
          const v = requestDateInp.value.trim();
          if (v) {
            dateHintEl.innerHTML = `<span style="color:#1d4ed8;font-weight:600">📅 Manual date: ${esc(v)}</span> · <button type="button" id="tfr_date_clear" style="background:none;border:none;padding:0;color:#64748b;font-size:11px;cursor:pointer;text-decoration:underline">Clear (use today)</button>`;
            const clr = qs('#tfr_date_clear', dateHintEl);
            if (clr) {
              clr.onclick = () => {
                requestDateInp.value = '';
                syncRequestDateHint();
                if (assetInp.value.trim()) {
                  if (!manualPrevMeterEdited) prevMeterInp.value = '';
                  if (!manualApproxEdited) approxInp.value = '';
                  runRecommendCalc();
                }
              };
            }
          } else {
            dateHintEl.textContent = `Auto: Today (${localTodayStr()}) if not selected`;
          }
        }
        if (requestDateInp) {
          requestDateInp.onchange = () => {
            syncRequestDateHint();
            if (assetInp.value.trim()) {
              if (!manualPrevMeterEdited) prevMeterInp.value = '';
              if (!manualApproxEdited) approxInp.value = '';
              runRecommendCalc();
            }
          };
          requestDateInp.oninput = syncRequestDateHint;
          syncRequestDateHint();
        }

        function syncFaultyUi() {
          const faulty = !!(meterFaultyChk && meterFaultyChk.checked);
          if (qs('#tfr_meter_star', box)) qs('#tfr_meter_star', box).style.display = faulty ? 'none' : 'inline';
          if (meterInp) {
            meterInp.required = !faulty;
            meterInp.disabled = faulty;
            if (faulty) meterInp.value = '';
          }
          if (faultWrap) faultWrap.style.display = faulty ? '' : 'none';
          if (meterFaultReasonInp) meterFaultReasonInp.required = faulty;
        }
        if (meterFaultyChk) {
          meterFaultyChk.onchange = () => {
            syncFaultyUi();
            runRecommendCalc();
          };
        }

        srcModeSel.onchange = () => {
          const isSt = srcModeSel.value === 'STATION';
          tankWrap.style.display = isSt ? 'none' : 'block';
          stationWrap.style.display = isSt ? 'block' : 'none';
        };

        tankIdSel.onchange = () => {
          const t = bootstrap.tanks.find((x) => String(x.id) === String(tankIdSel.value));
          if (t) {
            if (t.fuel_type && FUEL_LABELS[t.fuel_type]) qs('#tfr_fuel_type', box).value = t.fuel_type;
            if (t.project_id && !projectSel.value) projectSel.value = String(t.project_id);
          }
        };

        function checkApprovalBand() {
          const trip = Number(tripFuelInp.value || 0);
          if (!fullChk.checked && lastRecommended != null && lastRecommended > 0 && trip > lastRecommended * 1.2) {
            const pct = Math.round(((trip - lastRecommended) / lastRecommended) * 100);
            approvalWarn.style.display = 'block';
            approvalWarn.innerHTML = `⚠️ <b>Manager Approval Required:</b> Trip Total Fuel (${fmtNum(trip, 1)} L) exceeds Recommended (${fmtNum(lastRecommended, 1)} L) by <b>+${pct}%</b> (&gt;20% threshold). Request will route to Manager approval first before reaching the Pump Operator.`;
          } else {
            approvalWarn.style.display = 'none';
          }
        }

        fullChk.onchange = () => {
          qs('#tfr_fuel_req_star', box).style.display = fullChk.checked ? 'none' : 'inline';
          tripFuelInp.required = !fullChk.checked;
          if (fullChk.checked) tripFuelInp.placeholder = 'Optional estimate (entered at pump after fill)';
          else tripFuelInp.placeholder = 'e.g. 45.0';
          checkApprovalBand();
        };

        async function runRecommendCalc() {
          const rawVal = assetInp.value.trim();
          if (!rawVal) return;
          const matchedVeh = resolvePickedVehicle(rawVal);
          try {
            const q = new URLSearchParams();
            if (matchedVeh && matchedVeh.id) q.set('assetId', matchedVeh.id);
            else q.set('assetCode', rawVal);
            if (meterInp.value !== '') q.set('meterReading', meterInp.value);
            if (prevMeterInp.value !== '') q.set('prevMeterReading', prevMeterInp.value);
            if (manualApproxEdited && approxInp.value !== '') q.set('approxKm', approxInp.value);
            if (requestDateInp && requestDateInp.value.trim()) q.set('requestDate', requestDateInp.value.trim());
            const res = await api(`/fuel/recommend-calc?${q.toString()}`);

            // Toggle Running Chart requirement for site HOURS machines vs road KM vehicles
            const chartInp = qs('#tfr_chart_no', box);
            const chartLbl = qs('#tfr_chart_label', box);
            if (chartInp && chartLbl) {
              const isHr = res.meterType === 'HOURS';
              chartInp.required = !isHr;
              chartInp.placeholder = isHr ? 'Optional Site Log / Work Sheet #' : 'e.g. RC-2026-1042';
              chartLbl.innerHTML = isHr
                ? 'Running Chart / Machine Log # <span class="muted">(Optional for Hr)</span>'
                : 'Running Chart No <span id="tfr_chart_star">*</span>';
            }

            if (res.prevMeter != null && !prevMeterInp.matches(':focus') && prevMeterInp.value === '') {
              prevMeterInp.value = res.prevMeter;
            }
            if (!manualApproxEdited && res.meterDelta != null && res.meterDelta > 0) {
              approxInp.value = res.meterDelta;
              approxSrcEl.textContent = `(auto delta: +${fmtNum(res.meterDelta, 1)})`;
            }

            lastRecommended = res.recommendedLitres;
            if (!res.found) {
              calcBanner.style.background = 'rgba(245,158,11,0.1)';
              calcBanner.style.borderColor = '#d97706';
              calcBanner.innerHTML = `⚠️ Vehicle <b>${esc(rawVal)}</b> not in master register — norm lookup unavailable.`;
            } else if (!res.ok) {
              calcBanner.style.background = 'rgba(220,38,38,0.12)';
              calcBanner.style.borderColor = '#dc2626';
              calcBanner.innerHTML = `🛑 <b>Meter Error:</b> ${esc(res.warning)}`;
            } else {
              calcBanner.style.background = res.recommendedLitres ? 'rgba(16,185,129,0.1)' : 'rgba(37,99,235,0.06)';
              calcBanner.style.borderColor = res.recommendedLitres ? 'rgba(16,185,129,0.4)' : 'rgba(37,99,235,0.25)';
              const normTxt = res.displayNorm != null ? `${res.displayNorm} ${res.displayUnit}` : 'No rate norm configured';
              const recTxt = res.recommendedLitres != null
                ? `<b style="font-size:15px;color:#047857">${fmtNum(res.recommendedLitres, 1)} L</b>`
                : '<span class="muted">N/A (enter norm on Fleet Rates or fill manually)</span>';
              const bandDetail = res.recommendedBand && res.recommendedBand.econ != null
                ? ` <span class="muted">(Range: ${fmtNum(res.recommendedBand.econ, 1)} – ${fmtNum(res.recommendedBand.heavy, 1)} L)</span>`
                : '';
              calcBanner.innerHTML = `
                ✅ ${vehBadge(res.asset)} <span class="muted">(${esc(res.asset.category || 'Vehicle')} · ${esc(res.meterType)})</span>
                &nbsp;|&nbsp; Norm: <b>${esc(normTxt)}</b>
                <div style="margin-top:4px">
                  💡 <b>Recommended Fuel Quantity</b> for <b>${fmtNum(res.approxKm || 0, 1)} ${res.basis === 'hr' ? 'hrs' : 'km'}</b>: ${recTxt}${bandDetail}
                </div>
              `;
              if (!fullChk.checked && res.recommendedLitres && tripFuelInp.value === '') {
                tripFuelInp.value = res.recommendedLitres;
              }
            }
            checkApprovalBand();
          } catch (_) {}
        }

        assetInp.oninput = () => {
          manualPrevMeterEdited = false;
          prevMeterInp.value = '';
          if (!manualApproxEdited) approxInp.value = '';
          clearTimeout(calcTimer);
          calcTimer = setTimeout(() => {
            runRecommendCalc();
            const mv = resolvePickedVehicle(assetInp.value.trim());
            loadVehicleComplianceWarning(qs('#tfr_compliance_banner', box), mv ? { assetId: mv.id, assetCode: mv.code } : { assetCode: assetInp.value.trim() });
          }, 240);
        };
        meterInp.oninput = () => { clearTimeout(calcTimer); calcTimer = setTimeout(runRecommendCalc, 240); };
        prevMeterInp.oninput = () => {
          manualPrevMeterEdited = prevMeterInp.value.trim() !== '';
          clearTimeout(calcTimer);
          calcTimer = setTimeout(runRecommendCalc, 240);
        };

        const prefillVeh = (queryParams.get('vehicle') || '').trim();
        if (prefillVeh && assetInp && !assetInp.value) {
          assetInp.value = prefillVeh;
          runRecommendCalc();
          loadVehicleComplianceWarning(qs('#tfr_compliance_banner', box), { assetCode: prefillVeh });
        }
        approxInp.oninput = () => {
          manualApproxEdited = approxInp.value.trim() !== '';
          approxSrcEl.textContent = manualApproxEdited ? '(manual entry)' : '(auto from delta)';
          clearTimeout(calcTimer);
          calcTimer = setTimeout(runRecommendCalc, 240);
        };
        tripFuelInp.oninput = checkApprovalBand;

        form.onsubmit = async (e) => {
          e.preventDefault();
          const faulty = !!(meterFaultyChk && meterFaultyChk.checked);
          const faultReason = meterFaultReasonInp ? meterFaultReasonInp.value.trim() : '';
          const mVal = !faulty && meterInp.value !== '' ? Number(meterInp.value) : null;
          if (faulty) {
            if (faultReason.length < 3) {
              notify('Enter the faulty meter reason (at least 3 characters)', 'err');
              return;
            }
          } else if (!(Number.isFinite(mVal) && mVal > 0)) {
            notify('Enter Current Meter Reading (> 0) or mark Meter Faulty with a reason', 'err');
            return;
          }
          const btn = qs('#tfr_submit', box);
          btn.disabled = true;
          btn.textContent = 'Submitting...';
          try {
            const isSt = srcModeSel.value === 'STATION';
            const pickedVeh = resolvePickedVehicle(assetInp.value.trim());
            const created = await api('/fuel/requests', {
              method: 'POST',
              body: {
                assetId: pickedVeh ? pickedVeh.id : undefined,
                assetCode: pickedVeh ? (pickedVeh.code || pickedVeh.ec_code || pickedVeh.registration) : assetInp.value.trim(),
                projectId: projectSel.value ? Number(projectSel.value) : null,
                requestDate: (requestDateInp && requestDateInp.value.trim()) || null,
                runningChartNo: qs('#tfr_chart_no', box).value.trim() || null,
                driverName: qs('#tfr_driver', box).value.trim() || null,
                tripPurpose: qs('#tfr_purpose', box).value.trim() || null,
                prevMeterReading: prevMeterInp.value !== '' ? Number(prevMeterInp.value) : null,
                meterReading: faulty ? null : mVal,
                meterFaulty: faulty,
                meterFaultReason: faulty ? faultReason : null,
                approxKm: approxInp.value !== '' ? Number(approxInp.value) : null,
                sourceMode: srcModeSel.value,
                targetTankId: isSt ? null : (tankIdSel.value || null),
                stationName: isSt ? qs('#tfr_station_name', box).value.trim() : null,
                isFullTank: fullChk.checked,
                tripTotalFuel: tripFuelInp.value !== '' ? Number(tripFuelInp.value) : null,
                fuelType: qs('#tfr_fuel_type', box).value,
              },
            });
            toast(created.status === 'PENDING'
              ? (created.exceeds_norm
                ? `${created.request_no} submitted for Manager Approval (>20% over recommended).`
                : `${created.request_no} submitted for Transport Section Approval.`)
              : `${created.request_no} sent straight to Pump Operator Queue!`);
            form.reset();
            syncFaultyUi();
            syncRequestDateHint();
            manualApproxEdited = false;
            manualPrevMeterEdited = false;
            lastRecommended = null;
            approvalWarn.style.display = 'none';
            await Promise.all([refreshSummary(), loadRecent()]);
          } catch (err) {
            notify(err.message || 'Failed to submit Transport Fuel Request', 'err');
          } finally {
            btn.disabled = false;
            btn.textContent = '📨 Submit Request to Pump / Queue';
          }
        };
      }

      async function loadRecent() {
        const el = qs('#tfr_recent_list', box);
        try {
          const q = new URLSearchParams({ limit: '15' });
          if (siteSel.value !== 'ALL') q.set('projectId', siteSel.value);
          if (tankSel.value !== 'ALL') q.set('tankId', tankSel.value);
          const { requests } = await api(`/fuel/requests?${q.toString()}`);
          if (!requests || !requests.length) {
            el.innerHTML = '<div style="padding:18px;text-align:center">No Transport Fuel Requests yet for this selection.</div>';
            return;
          }
          el.innerHTML = requests.map((r) => `
            <div style="padding:9px 10px;border-bottom:1px solid var(--border);display:flex;justify-content:space-between;gap:8px;align-items:center">
              <div>
                <div><b style="font-family:monospace">${esc(r.request_no)}</b> · ${vehBadge(r)} ${r.running_chart_no ? `<span class="muted">RC:${esc(r.running_chart_no)}</span>` : ''}</div>
                <div class="muted" style="font-size:11.5px">📅 <b>${esc(reqDateDisplay(r))}</b> · ${esc(r.project_name)} · ${esc(r.target_tank_name || r.station_name || '—')} · Rec: <b>${r.recommended_litres != null ? fmtNum(r.recommended_litres, 1) + 'L' : '—'}</b> · ${r.is_full_tank ? 'Full Tank' : (r.approved_litres != null && Number(r.approved_litres) !== Number(r.requested_litres) ? 'App: <b>' + fmtNum(r.approved_litres, 1) + 'L</b> (Req ' + fmtNum(r.requested_litres, 1) + 'L)' : 'Req: ' + fmtNum(r.requested_litres, 1) + 'L')}</div>
              </div>
              <div style="text-align:right">
                ${statusBadge(r)}
                ${r.status === 'APPROVED' && canIssue ? `<div style="margin-top:4px"><button class="btn sm primary tfr-quick-issue" data-id="${esc(r.id)}" style="padding:2px 8px;font-size:11px">⛽ Dispense</button></div>` : ''}
              </div>
            </div>
          `).join('');
          qsa('.tfr-quick-issue', el).forEach((b) => {
            b.onclick = () => {
              const reqObj = requests.find((x) => x.id === b.getAttribute('data-id'));
              if (reqObj) window.openPumpDispatchModal(reqObj, () => { refreshSummary(); loadRecent(); });
            };
          });
        } catch (err) {
          el.innerHTML = `<div class="err">${esc(err.message)}</div>`;
        }
      }
      loadRecent();
    }

    // -----------------------------------------------------------------------
    // TAB 2: Pump Dispatch & Requests Queue
    // -----------------------------------------------------------------------
    async function renderQueueTab(box) {
      box.innerHTML = `
        <div class="card" style="padding:16px">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:12px">
            <h3 style="margin:0;font-size:16px">⛽ Pump Operator Queue &amp; Manager Approvals</h3>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <select id="tfq_status" class="input sm">
                <option value="OPEN">Open Queue (Ready at Pump + Awaiting Transport)</option>
                <option value="PENDING">Awaiting Transport / Manager Approval</option>
                <option value="APPROVED">Ready at Pump Operator Only</option>
                <option value="FULFILLED">Fulfilled</option>
                <option value="REJECTED">Rejected</option>
                <option value="ALL">All Statuses</option>
              </select>
              <input type="text" id="tfq_search" class="input sm" placeholder="Search Req #, Vehicle, Chart #..." style="min-width:210px">
              ${canReq ? '<button class="btn sm primary" id="tfq_new_btn">+ New Transport Request</button>' : ''}
            </div>
          </div>
          <div style="overflow-x:auto">
            <table class="table" style="width:100%;font-size:12.5px">
              <thead>
                <tr>
                  <th>Req #</th>
                  <th>Site &amp; Pump/Station</th>
                  <th>Vehicle &amp; Chart</th>
                  <th>Meter &amp; Approx</th>
                  <th style="text-align:right">Recommended</th>
                  <th style="text-align:right">Requested</th>
                  <th style="text-align:right">Actual Issued</th>
                  <th>Status / Cross-Check</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody id="tfq_tbody">
                <tr><td colspan="9" class="muted" style="text-align:center;padding:24px">Loading requests...</td></tr>
              </tbody>
            </table>
          </div>
        </div>
      `;

      if (qs('#tfq_new_btn', box)) qs('#tfq_new_btn', box).onclick = () => switchTab('request');
      const statusEl = qs('#tfq_status', box);
      const searchEl = qs('#tfq_search', box);

      async function loadQueue() {
        const tbody = qs('#tfq_tbody', box);
        try {
          const q = new URLSearchParams({ status: statusEl.value, limit: '200' });
          if (siteSel.value !== 'ALL') q.set('projectId', siteSel.value);
          if (tankSel.value !== 'ALL') q.set('tankId', tankSel.value);
          if (searchEl.value.trim()) q.set('search', searchEl.value.trim());

          const { requests } = await api(`/fuel/requests?${q.toString()}`);
          if (!requests || !requests.length) {
            tbody.innerHTML = '<tr><td colspan="9" class="muted" style="text-align:center;padding:24px">No requests match this filter.</td></tr>';
            return;
          }

          tbody.innerHTML = requests.map((r) => `
            <tr>
              <td>
                <div style="font-family:monospace;font-weight:700">${esc(r.request_no)}</div>
                <div style="font-size:11.5px;font-weight:600" title="${r.requested_at ? 'Submitted: ' + esc(typeof slDateTime === 'function' ? slDateTime(r.requested_at) : String(r.requested_at).slice(0, 16).replace('T', ' ')) + ' SLST' : ''}">📅 ${esc(reqDateDisplay(r))}</div>
                ${r.requested_at ? `<div class="muted" style="font-size:10px">${esc(typeof slDateTime === 'function' ? slDateTime(r.requested_at) : String(r.requested_at).slice(0, 16).replace('T', ' '))}</div>` : ''}
              </td>
              <td>
                <div><b>${esc(r.project_name)}</b></div>
                <div class="muted" style="font-size:11px">${r.source_mode === 'STATION' ? '⛽ ' + esc(r.station_name || 'External Station') : '🛢️ ' + esc(r.target_tank_name || 'Unassigned Tank')}</div>
              </td>
              <td>
                ${vehBadge(r, { stacked: true })}
                <div class="muted" style="font-size:11px;margin-top:2px">RC: <b>${esc(r.running_chart_no || 'Site Log')}</b>${r.driver_name ? ' · ' + esc(r.driver_name) : ''}</div>
              </td>
              <td>
                <div>${r.meter_faulty ? `<span class="badge warn" title="${esc(r.meter_fault_reason || 'Meter Faulty')}">⚠️ FAULTY</span>` : `${r.prev_meter_reading != null ? fmtNum(r.prev_meter_reading, 1) + ' → ' : ''}<b>${r.meter_reading != null ? fmtNum(r.meter_reading, 1) : '—'}</b>`}</div>
                <div class="muted" style="font-size:11px">Approx: <b>${r.approx_km != null ? fmtNum(r.approx_km, 1) : '—'} ${r.meter_type === 'KM' ? 'km' : 'hr'}</b></div>
              </td>
              <td style="text-align:right;font-weight:700;color:#0369a1">${r.recommended_litres != null ? fmtNum(r.recommended_litres, 1) + ' L' : '—'}</td>
              <td style="text-align:right">
                ${r.is_full_tank ? '<span class="badge" style="background:#7c3aed;color:#fff">FULL TANK</span>' : `<b>${fmtNum(r.approved_litres != null ? r.approved_litres : r.requested_litres, 1)} L</b>${r.approved_litres != null && Number(r.approved_litres) !== Number(r.requested_litres) ? `<div class="muted" style="font-size:10.5px">Req: ${fmtNum(r.requested_litres, 1)} L</div>` : ''}`}
              </td>
              <td style="text-align:right;font-weight:700">${r.actual_issued_litres != null ? fmtNum(r.actual_issued_litres, 1) + ' L' : '—'}</td>
              <td>
                <div>${statusBadge(r)}</div>
                ${r.linked_cross_check_status ? `<div style="margin-top:4px">${crossCheckBadge(r.linked_cross_check_status, r.linked_variance_litres, r.linked_variance_pct)}</div>` : ''}
                ${r.review_note ? `<div class="muted" style="font-size:10.5px;margin-top:2px">${esc(r.review_note)}</div>` : ''}
              </td>
              <td style="white-space:nowrap">
                ${r.status === 'PENDING' && canApproveReq(r) ? `
                  <button class="btn sm primary tfq-review" data-id="${esc(r.id)}">🛡️ Review / Approve</button>
                ` : ''}
                ${r.status === 'PENDING' && !canApproveReq(r) && canApprove ? '<span class="badge warn" style="font-size:10px">Manager Approval (&gt;20%)</span>' : ''}
                ${r.status === 'APPROVED' && canIssue ? `
                  <button class="btn sm primary tfq-dispense" data-id="${esc(r.id)}">⛽ ${r.is_full_tank ? 'Full Tank · Enter Qty' : 'Dispense at Pump'}</button>
                ` : ''}
                ${(r.status === 'PENDING' || r.status === 'APPROVED') && canReq ? `
                  <button class="btn sm tfq-cancel" data-id="${esc(r.id)}" title="Cancel request">Cancel</button>
                ` : ''}
              </td>
            </tr>
          `).join('');

          qsa('.tfq-review', tbody).forEach((b) => {
            b.onclick = () => {
              const r = requests.find((x) => x.id === b.getAttribute('data-id'));
              if (r) window.openTransportReviewModal(r, bootstrap.tanks, () => { refreshSummary(); loadQueue(); });
            };
          });

          qsa('.tfq-dispense', tbody).forEach((b) => {
            b.onclick = () => {
              const r = requests.find((x) => x.id === b.getAttribute('data-id'));
              if (r) window.openPumpDispatchModal(r, () => { refreshSummary(); loadQueue(); });
            };
          });

          qsa('.tfq-cancel', tbody).forEach((b) => {
            b.onclick = () => {
              const r = requests.find((x) => x.id === b.getAttribute('data-id'));
              if (r) openCancelRequestModal(r, () => { refreshSummary(); loadQueue(); });
            };
          });
        } catch (err) {
          tbody.innerHTML = `<tr><td colspan="9" class="err">${esc(err.message)}</td></tr>`;
        }
      }

      statusEl.onchange = loadQueue;
      let sTimer = null;
      searchEl.oninput = () => { clearTimeout(sTimer); sTimer = setTimeout(loadQueue, 220); };
      loadQueue();
    }

    // -----------------------------------------------------------------------
    // TAB 3: Cross-Check & Variance Audit (All Sites)
    // -----------------------------------------------------------------------
    async function renderCrossCheckTab(box) {
      box.innerHTML = `
        <div class="card" style="padding:16px">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:12px">
            <h3 style="margin:0;font-size:16px">🔍 Fuel Request vs Recommended vs Pump Issue Cross-Check</h3>
            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
              <select id="tfcc_flag" class="input sm">
                <option value="ALL">All Cross-Check Rows</option>
                <option value="FLAGGED">⚠️ All Discrepancies Only</option>
                <option value="OVER_RECOMMENDED">🔴 Over Recommended (&gt;15%)</option>
                <option value="UNDER_RECOMMENDED">🟠 Under Recommended</option>
                <option value="OVER_REQUESTED">🚨 Over Requested (&gt;10%)</option>
                <option value="METER_MISMATCH">🛑 Meter Unchanged / Mismatch</option>
                <option value="METER_FAULTY">⚠️ Meter Faulty</option>
                <option value="OK">🟢 OK Only</option>
              </select>
              <input type="date" id="tfcc_from" class="input sm">
              <input type="date" id="tfcc_to" class="input sm">
              <input type="text" id="tfcc_search" class="input sm" placeholder="Search Req, Issue, Vehicle, Chart...">
              <button type="button" class="btn sm" id="tfcc_print">🖨️ Print / PDF</button>
              <button type="button" class="btn sm" id="tfcc_export" style="background:#0f766e;color:#fff">📥 Export Excel (.xlsx)</button>
            </div>
          </div>

          <div id="tfcc_audit_summary" class="tf-audit-summary-box">
            <div class="muted" style="font-size:12px">Loading Cross-Check &amp; Variance Audit summary...</div>
          </div>

          <div style="overflow-x:auto">
            <table class="table" style="width:100%;font-size:12px">
              <thead>
                <tr>
                  <th>Request / Issue</th>
                  <th>Site &amp; Pump/Station</th>
                  <th>Vehicle &amp; Chart #</th>
                  <th>Meter Movement</th>
                  <th style="text-align:right">Total Running</th>
                  <th style="text-align:right">Recommended</th>
                  <th style="text-align:right">Requested</th>
                  <th style="text-align:right">Actual / Full Tank</th>
                  <th style="text-align:right">Actual Consumption</th>
                  <th style="text-align:right">Variance</th>
                  <th>Cross-Check Flag</th>
                </tr>
              </thead>
              <tbody id="tfcc_tbody">
                <tr><td colspan="11" class="muted" style="text-align:center;padding:24px">Loading cross-check report...</td></tr>
              </tbody>
            </table>
          </div>
        </div>
      `;

      const flagEl = qs('#tfcc_flag', box);
      const fromEl = qs('#tfcc_from', box);
      const toEl = qs('#tfcc_to', box);
      const searchEl = qs('#tfcc_search', box);

      function buildQuery() {
        const q = new URLSearchParams();
        if (siteSel.value !== 'ALL') q.set('projectId', siteSel.value);
        if (tankSel.value !== 'ALL') q.set('tankId', tankSel.value);
        if (flagEl.value !== 'ALL') q.set('flag', flagEl.value);
        if (fromEl.value) q.set('fromDate', fromEl.value);
        if (toEl.value) q.set('toDate', toEl.value);
        if (searchEl.value.trim()) q.set('search', searchEl.value.trim());
        return q.toString();
      }

      qs('#tfcc_export', box).onclick = () => {
        window.open(`/api/fuel/cross-check.xlsx?${buildQuery()}`, '_blank');
      };
      qs('#tfcc_print', box).onclick = () => {
        window.open(`/api/fuel/cross-check/print.html?${buildQuery()}`, '_blank');
      };

      function renderAuditSummaryBox(summary) {
        const sumEl = qs('#tfcc_audit_summary', box);
        if (!sumEl) return;
        const s = summary || {};
        const ac = s.actualConsumption || {};
        const km = ac.km || null;
        const hr = ac.hr || null;

        const renderBucketLine = (title, bucket) => {
          if (!bucket) return '';
          const statusCls = bucket.status === 'HIGH' ? 'high' : (bucket.status === 'NORMAL' ? 'ok' : (bucket.status === 'WATCH' ? 'watch' : ''));
          const valCls = bucket.status === 'HIGH' ? 'high' : (bucket.status === 'NORMAL' ? 'ok' : (bucket.status === 'WATCH' ? 'watch' : ''));
          const inputsBreakdown = bucket.validCount > 0
            ? (bucket.basis === 'km'
              ? `Total Running: <b>${fmtNum(bucket.totalRunning, 1)} km</b> ÷ Fuel Qty: <b>${fmtNum(bucket.totalFuelLitres, 1)} L</b> (${bucket.validCount} issue${bucket.validCount === 1 ? '' : 's'})`
              : `Fuel Qty: <b>${fmtNum(bucket.totalFuelLitres, 1)} L</b> ÷ Total Running: <b>${fmtNum(bucket.totalRunning, 1)} hr</b> (${bucket.validCount} issue${bucket.validCount === 1 ? '' : 's'})`)
            : 'Requires positive Total Running &amp; Fuel / Full Tank Qty (guarded against zero/missing values)';
          const fullTankHelper = bucket.fullTankCount > 0
            ? `<div class="muted" style="font-size:11px;margin-top:2px">⛽ Full Tank Subset (${bucket.fullTankCount}): <b>${esc(bucket.fullTankActualConsumptionDisplay)}</b> (${bucket.basis === 'km' ? `${fmtNum(bucket.fullTankRunning, 1)} km ÷ ${fmtNum(bucket.fullTankFuelLitres, 1)} L` : `${fmtNum(bucket.fullTankFuelLitres, 1)} L ÷ ${fmtNum(bucket.fullTankRunning, 1)} hr`})</div>`
            : '';

          return `
            <div class="tf-audit-line tf-audit-line-actual ${statusCls}" data-actual-consumption-line="${esc(bucket.basis)}">
              <div>
                <div style="font-weight:700;display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                  <span>⛽ ${esc(title)}</span>
                  ${consumptionStatusBadge(bucket.status, bucket.overPct)}
                </div>
                <div class="muted" style="font-size:11.5px;margin-top:2px">${inputsBreakdown}</div>
                ${fullTankHelper}
              </div>
              <div style="text-align:right">
                <div class="tf-cons-val ${valCls}">${esc(bucket.actualConsumptionDisplay || '—')}</div>
                <div class="muted" style="font-size:11px">Standard / Expected: <b>${esc(bucket.standardConsumptionDisplay || '—')}</b></div>
              </div>
            </div>
          `;
        };

        sumEl.innerHTML = `
          <div class="tf-audit-lines">
            <div class="tf-audit-line" style="border-bottom:1px dashed var(--border);padding-bottom:8px">
              <div>
                <b>Cross-Check &amp; Variance Audit Totals</b>
                <span class="muted" style="font-size:11.5px;margin-left:6px">(${s.fulfilledCount || 0} fulfilled · ${s.fullTankCount || 0} Full Tank · ${s.flaggedCount || 0} flagged)</span>
              </div>
              <div style="display:flex;gap:14px;flex-wrap:wrap;font-size:12px">
                <span>Recommended: <b style="color:#0369a1">${fmtNum(s.totalRecommendedLitres || 0, 1)} L</b></span>
                <span>Actual Issued / Full Tank: <b>${fmtNum(s.totalActualLitres || 0, 1)} L</b></span>
                <span>Net Variance: <b style="color:${(s.netVarianceLitres || 0) > 0 ? '#dc2626' : '#059669'}">${(s.netVarianceLitres || 0) > 0 ? '+' : ''}${fmtNum(s.netVarianceLitres || 0, 1)} L</b></span>
              </div>
            </div>
            ${renderBucketLine('Actual Consumption — Vehicles (km/L)', km)}
            ${renderBucketLine('Actual Consumption — Machinery (L/hr)', hr)}
          </div>
        `;
      }

      async function loadCrossCheck() {
        const tbody = qs('#tfcc_tbody', box);
        try {
          const res = await api(`/fuel/cross-check?${buildQuery()}`);
          renderAuditSummaryBox(res.summary);
          const rows = res.rows || [];
          if (!rows.length) {
            tbody.innerHTML = '<tr><td colspan="11" class="muted" style="text-align:center;padding:24px">No cross-check records found for this filter.</td></tr>';
            return;
          }
          tbody.innerHTML = rows.map((r) => {
            const consColor = r.consumption_status === 'HIGH'
              ? '#dc2626'
              : (r.consumption_status === 'NORMAL' ? '#059669' : (r.consumption_status === 'WATCH' ? '#d97706' : 'inherit'));
            const breakdownTxt = r.actual_consumption != null
              ? (r.consumption_basis_resolved === 'km'
                ? `${fmtNum(r.total_running, 1)} km ÷ ${fmtNum(r.fuel_qty_litres, 1)} L`
                : `${fmtNum(r.fuel_qty_litres, 1)} L ÷ ${fmtNum(r.total_running, 1)} hr`)
              : '';
            return `
            <tr>
              <td>
                <div style="font-family:monospace;font-weight:700">${esc(r.request_no)}</div>
                <div class="muted" style="font-size:11px">${r.issue_no ? esc(r.issue_no) + ' · ' + esc(String(r.issue_date || '').slice(0, 10)) : 'Req: ' + esc(reqDateDisplay(r)) + ' · Awaiting pump issue'}</div>
                ${r.issue_no && r.request_date && r.request_date !== String(r.issue_date || '').slice(0, 10) ? `<div class="muted" style="font-size:10px">Req Date: ${esc(r.request_date)}</div>` : ''}
              </td>
              <td>
                <div><b>${esc(r.project_name)}</b></div>
                <div class="muted" style="font-size:11px">${esc(r.pump_or_station)}</div>
              </td>
              <td>
                ${vehBadge(r, { stacked: true })}
                <div class="muted" style="font-size:11px;margin-top:2px">RC: ${esc(r.running_chart_no || 'Site Log')}${r.driver_name ? ' · ' + esc(r.driver_name) : ''}</div>
              </td>
              <td>${r.meter_faulty ? `<span class="badge warn" title="${esc(r.meter_fault_reason || 'Meter Faulty')}">⚠️ FAULTY</span>` : (r.prev_meter_reading != null ? fmtNum(r.prev_meter_reading, 1) + ' → ' : '') + (r.issue_meter_reading || r.request_meter_reading ? '<b>' + fmtNum(r.issue_meter_reading || r.request_meter_reading, 1) + '</b>' : '—')}</td>
              <td style="text-align:right">${r.total_running != null ? `<b>${fmtNum(r.total_running, 1)}</b> <span class="muted">${esc(r.running_unit || '')}</span>` : '—'}</td>
              <td style="text-align:right;font-weight:700;color:#0369a1">${r.recommended_litres != null ? fmtNum(r.recommended_litres, 1) + ' L' : '—'}</td>
              <td style="text-align:right">${r.is_full_tank ? '<span class="badge" style="background:#7c3aed;color:#fff">FULL TANK</span>' : fmtNum(r.requested_litres, 1) + ' L'}</td>
              <td style="text-align:right;font-weight:700">${r.actual_litres != null ? fmtNum(r.actual_litres, 1) + ' L' : '—'}</td>
              <td style="text-align:right">
                <div style="font-weight:800;color:${consColor}">${esc(r.actual_consumption_display || '—')}</div>
                ${breakdownTxt ? `<div class="muted" style="font-size:10px">${esc(breakdownTxt)}</div>` : ''}
                ${r.standard_consumption_display && r.standard_consumption_display !== '—' ? `<div class="muted" style="font-size:10px">Std: ${esc(r.standard_consumption_display)}</div>` : ''}
              </td>
              <td style="text-align:right;font-weight:700;color:${(r.variance_litres || 0) > 0 ? '#dc2626' : '#059669'}">${r.variance_litres != null ? (r.variance_litres > 0 ? '+' : '') + fmtNum(r.variance_litres, 1) + ' L' : '—'}</td>
              <td>${r.actual_litres != null ? crossCheckBadge(r.cross_check_status, null, r.variance_pct) : statusBadge({ status: r.request_status })}</td>
            </tr>
          `;
          }).join('');
        } catch (err) {
          tbody.innerHTML = `<tr><td colspan="11" class="err">${esc(err.message)}</td></tr>`;
        }
      }

      flagEl.onchange = loadCrossCheck;
      fromEl.onchange = loadCrossCheck;
      toEl.onchange = loadCrossCheck;
      let cTimer = null;
      searchEl.oninput = () => { clearTimeout(cTimer); cTimer = setTimeout(loadCrossCheck, 220); };
      loadCrossCheck();
    }

    await refreshSummary();
    await renderActiveTab();

    if (window.LiveERP && typeof window.LiveERP.on === 'function') {
      let rtTimer = null;
      const onLiveFuel = () => {
        if (!document.body.contains(content)) return;
        clearTimeout(rtTimer);
        rtTimer = setTimeout(() => {
          if (!document.body.contains(content)) return;
          refreshSummary();
          if (activeTab === 'queue' || activeTab === 'request' || activeTab === 'transfers' || activeTab === 'crosscheck') renderActiveTab();
        }, 350);
      };
      const onAssetChanged = async (p) => {
        if (!p || p.entity !== 'asset' || !document.body.contains(content)) return;
        try {
          const fresh = await api('/fuel/requests/bootstrap');
          if (!document.body.contains(content)) return;
          if (fresh && Array.isArray(fresh.vehicles)) {
            bootstrap.vehicles = fresh.vehicles;
            const dl = qs('#tfr_veh_list', content);
            const inp = qs('#tfr_asset', content);
            if (dl && document.activeElement !== inp) {
              dl.innerHTML = bootstrap.vehicles.map((v) => `<option value="${esc(v.display || vehText(v))}">${esc(v.code || '')} · ${esc(v.registration || 'No Reg')} · ${esc(v.category || '')} · ${esc(v.current_site || '')}</option>`).join('');
            }
          }
        } catch (_) {}
      };
      window.LiveERP.on('fuel_request_updated', onLiveFuel);
      window.LiveERP.on('fuel_issue_updated', onLiveFuel);
      window.LiveERP.on('fuel_tank_transfer_updated', onLiveFuel);
      window.LiveERP.on('data_changed', onAssetChanged);
    }
  }

  if (typeof window !== 'undefined') {
    window.routes = window.routes || {};
    window.routes['transport-fuel'] = renderTransportFuel;
  }
})();
