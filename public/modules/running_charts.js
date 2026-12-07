'use strict';

/**
 * WorkshopOne Running Charts & Standard Fuel Consumption Audit UI
 * Mounts at window.routes.runningcharts / window.routes['running-charts']
 */
(function () {
  function fmtDec(v, d = 2) {
    if (v === null || v === undefined || v === '' || Number.isNaN(Number(v))) return '—';
    return Number(v).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: d });
  }

  function statusBadge(status) {
    const map = {
      PASS: { cls: 'ok', label: 'PASS' },
      OVER_CONSUMPTION: { cls: 'danger', label: 'OVER CONSUMPTION' },
      UNDER_EFFICIENCY: { cls: 'warn', label: 'UNDER EFFICIENCY' },
      NO_METER: { cls: 'warn', label: 'NO METER' },
      NO_STANDARD: { cls: 'muted', label: 'NO STANDARD' },
      IDLE: { cls: 'muted', label: 'IDLE' },
    };
    const m = map[status] || { cls: 'muted', label: status || '—' };
    return `<span class="badge ${m.cls}">${esc(m.label)}</span>`;
  }

  function runStatusBadge(status) {
    if (status === 'RUNNING') return '<span class="badge ok">RUNNING</span>';
    if (status === 'STANDBY') return '<span class="badge warn">STANDBY</span>';
    return `<span class="badge muted">${esc(status || 'IDLE')}</span>`;
  }

  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('Failed to read selected file'));
      reader.readAsDataURL(file);
    });
  }

  async function renderRunningCharts(content) {
    const admin = typeof isAdmin === 'function' && isAdmin();
    const canImport = admin || (typeof canDo === 'function' && canDo('running_charts.import'));
    const canCorrect = admin || (typeof canDo === 'function' && canDo('running_charts.correct'));
    const canVerify = admin || (typeof canDo === 'function' && canDo('running_charts.verify'));
    const canExport = admin || (typeof canDo === 'function' && canDo('running_charts.export'));

    const state = {
      projects: [],
      rates: [],
      projectId: '',
      month: '2026-10',
      sheetKind: '',
      vehicle: '',
      sort: 'vehicle_date',
      rChartNo: '',
      anomalyOnly: false,
      activeTab: 'register',
      preview: null,
      data: null,
      audit: null,
      recon: null,
    };

    content.innerHTML = `
      <div class="crumb"><a href="#/dashboard">Dashboard</a> / <a href="#/fuel">Fuel Management</a> / Running Charts &amp; Consumption</div>
      <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;margin-bottom:14px">
        <div>
          <h1 style="margin:0;font-size:24px;font-weight:800">📈 Running Charts &amp; Standard Consumption Audit</h1>
          <p class="muted" style="margin:4px 0 0 0">Excel/CSV daily running charts (hours &amp; km), meter coherence anomalies, standard fuel rate audit, and fuel/store reconciliation</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap">
          ${canImport ? '<button class="btn primary" id="rc_btn_goto_upload">📤 Import Running Chart</button>' : ''}
          ${canExport ? '<button class="btn" id="rc_btn_export">⬇️ Export Excel</button>' : ''}
        </div>
      </div>

      <div class="card" style="padding:12px;margin-bottom:14px;display:flex;gap:10px;align-items:flex-end;flex-wrap:wrap">
        <div style="min-width:210px;flex:1">
          <label style="font-size:11px;font-weight:700;display:block;margin-bottom:4px">Project / Site</label>
          <select id="rc_project" class="input sm" style="width:100%"><option value="">Loading...</option></select>
        </div>
        <div>
          <label style="font-size:11px;font-weight:700;display:block;margin-bottom:4px">Billing Month</label>
          <input type="month" id="rc_month" class="input sm" value="${esc(state.month)}">
        </div>
        <div>
          <label style="font-size:11px;font-weight:700;display:block;margin-bottom:4px">Sheet Type</label>
          <select id="rc_sheet_kind" class="input sm">
            <option value="">All Sheets</option>
            <option value="COMPANY_MACHINE">Company Machines (Hours)</option>
            <option value="HIRE_VEHICLE">Vehicles / Hire (KM)</option>
          </select>
        </div>
        <div>
          <label style="font-size:11px;font-weight:700;display:block;margin-bottom:4px">Vehicle / Machine</label>
          <select id="rc_vehicle" class="input sm" style="min-width:165px">
            <option value="">All Vehicles / Machines</option>
          </select>
        </div>
        <div>
          <label style="font-size:11px;font-weight:700;display:block;margin-bottom:4px">Order</label>
          <select id="rc_sort" class="input sm">
            <option value="vehicle_date">Vehicle-Wise &amp; Date-Wise</option>
            <option value="date_desc">Latest Date First</option>
          </select>
        </div>
        <div>
          <label style="font-size:11px;font-weight:700;display:block;margin-bottom:4px">R Chart No</label>
          <input type="text" id="rc_chart_no" class="input sm" placeholder="e.g. 15810" style="width:120px">
        </div>
        <label style="display:flex;align-items:center;gap:6px;font-size:12px;padding:6px 4px;cursor:pointer">
          <input type="checkbox" id="rc_anomaly_only"> Anomalies only
        </label>
        <button class="btn sm primary" id="rc_btn_reload">🔄 Apply Filters</button>
      </div>

      <div style="display:flex;gap:8px;border-bottom:1px solid var(--border);margin-bottom:14px;flex-wrap:wrap" id="rc_tabs">
        <button class="btn sm primary" data-tab="register">📒 Daily Register &amp; Corrections</button>
        <button class="btn sm" data-tab="audit">📊 Standard Consumption Audit</button>
        <button class="btn sm" data-tab="recon">⚖️ Fuel, Lubes &amp; Service Cross-Check</button>
        ${canImport ? '<button class="btn sm" data-tab="upload">📤 Upload &amp; Preview (.xlsx / .csv)</button>' : ''}
        <button class="btn sm" data-tab="rates">📐 Standard Fuel Rates</button>
      </div>

      <div id="rc_panel"><div class="card muted" style="padding:24px;text-align:center">Loading running charts...</div></div>
    `;

    const projSel = qs('#rc_project', content);
    const monthInp = qs('#rc_month', content);
    const kindSel = qs('#rc_sheet_kind', content);
    const vehSel = qs('#rc_vehicle', content);
    const sortSel = qs('#rc_sort', content);
    const chartInp = qs('#rc_chart_no', content);
    const anomChk = qs('#rc_anomaly_only', content);
    const panel = qs('#rc_panel', content);

    function syncFilterState() {
      state.projectId = projSel.value;
      state.month = monthInp.value.trim();
      state.sheetKind = kindSel.value;
      state.vehicle = vehSel.value;
      state.sort = sortSel.value || 'vehicle_date';
      state.rChartNo = chartInp.value.trim();
      state.anomalyOnly = anomChk.checked;
    }

    function updateVehicleOptions(summaries = []) {
      const seen = new Set();
      const opts = [];
      for (const s of summaries) {
        const label = s.raw_vehicle_label || s.asset_code;
        if (!label || seen.has(label)) continue;
        seen.add(label);
        const disp = s.asset_code && s.asset_code !== s.raw_vehicle_label
          ? `${s.raw_vehicle_label} -> ${s.asset_code}`
          : label;
        opts.push(`<option value="${esc(label)}">${esc(disp)}</option>`);
      }
      const cur = state.vehicle;
      vehSel.innerHTML = `<option value="">All Vehicles / Machines (${seen.size})</option>${opts.join('')}`;
      if (cur && seen.has(cur)) vehSel.value = cur;
      else if (cur) {
        const extra = document.createElement('option');
        extra.value = cur;
        extra.textContent = cur;
        vehSel.appendChild(extra);
        vehSel.value = cur;
      }
    }

    function setActiveTab(tab) {
      state.activeTab = tab;
      qsa('#rc_tabs [data-tab]', content).forEach((btn) => {
        btn.classList.toggle('primary', btn.dataset.tab === tab);
      });
      renderCurrentTab();
    }

    async function loadMeta() {
      const meta = await api('/running-charts/meta');
      state.projects = meta.projects || [];
      state.rates = meta.standard_rates || [];
      if (state.projects.length === 0) {
        projSel.innerHTML = '<option value="">No active projects</option>';
        return;
      }
      const gal = state.projects.find((p) => /CEP-03F|GALA/i.test(`${p.code} ${p.name}`));
      const defaultProj = meta.active_project_id
        ? state.projects.find((p) => Number(p.id) === Number(meta.active_project_id))
        : gal || state.projects[0];
      state.projectId = defaultProj ? String(defaultProj.id) : String(state.projects[0].id);
      projSel.innerHTML = `${meta.is_all_sites ? '<option value="">All Sites</option>' : ''}` +
        state.projects.map((p) => `<option value="${esc(p.id)}">${esc(p.code)} — ${esc(p.name)}</option>`).join('');
      projSel.value = state.projectId;
    }

    async function loadTabData() {
      syncFilterState();
      const params = new URLSearchParams();
      if (state.projectId) params.set('project_id', state.projectId);
      if (state.month) params.set('month', state.month);
      if (state.sheetKind) params.set('sheet_kind', state.sheetKind);
      if (state.vehicle) params.set('vehicle', state.vehicle);
      if (state.sort) params.set('sort', state.sort);
      if (state.rChartNo) params.set('r_chart_no', state.rChartNo);
      if (state.anomalyOnly) params.set('anomaly_only', '1');
      params.set('limit', '5000');

      if (state.activeTab === 'register') {
        state.data = await api(`/running-charts?${params.toString()}`);
        updateVehicleOptions((state.data && state.data.summaries) || []);
      } else if (state.activeTab === 'audit') {
        state.audit = await api(`/running-charts/consumption-audit?${params.toString()}`);
        updateVehicleOptions((state.audit && state.audit.items) || []);
      } else if (state.activeTab === 'recon') {
        if (!state.projectId || !/^\d{4}-\d{2}$/.test(state.month)) {
          state.recon = { error: 'Select a specific Project/Site and Month (YYYY-MM) to view reconciliation.' };
        } else {
          state.recon = await api(`/running-charts/reconciliation?project_id=${encodeURIComponent(state.projectId)}&month=${encodeURIComponent(state.month)}`);
        }
      }
    }

    function openCorrectionModal(entry) {
      const html = `
        <form id="rc_corr_form" style="display:flex;flex-direction:column;gap:12px">
          <div class="card" style="padding:10px;background:var(--bg2,#f8fafc);font-size:12.5px">
            <b>${esc(entry.asset_code || entry.raw_vehicle_label)}</b> · Date: <b>${esc(entry.entry_date)}</b> · R Chart: <b>${esc(entry.r_chart_no || '—')}</b><br>
            Raw Start: <b>${fmtDec(entry.start_meter)}</b> → Raw End: <b>${fmtDec(entry.end_meter)}</b> · Raw Worked: <b>${fmtDec(entry.worked_units)} ${esc(entry.unit_type)}</b> · Raw Clock: <b>${fmtDec(entry.clock_hours)}</b>
          </div>
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
            <div>
              <label style="font-size:12px;font-weight:600">Corrected Start Meter</label>
              <input type="number" step="0.01" id="rc_c_start" class="input" style="width:100%" value="${entry.corrected_start_meter != null ? esc(entry.corrected_start_meter) : (entry.start_meter != null ? esc(entry.start_meter) : '')}">
            </div>
            <div>
              <label style="font-size:12px;font-weight:600">Corrected Day End Meter</label>
              <input type="number" step="0.01" id="rc_c_end" class="input" style="width:100%" value="${entry.corrected_end_meter != null ? esc(entry.corrected_end_meter) : (entry.end_meter != null ? esc(entry.end_meter) : '')}">
            </div>
            <div>
              <label style="font-size:12px;font-weight:600">Corrected Worked (${esc(entry.unit_type)})</label>
              <input type="number" step="0.01" id="rc_c_worked" class="input" style="width:100%" value="${entry.corrected_worked_units != null ? esc(entry.corrected_worked_units) : (entry.worked_units != null ? esc(entry.worked_units) : '')}">
            </div>
            <div>
              <label style="font-size:12px;font-weight:600">Corrected Clock Hours</label>
              <input type="number" step="0.01" id="rc_c_clock" class="input" style="width:100%" value="${entry.corrected_clock_hours != null ? esc(entry.corrected_clock_hours) : (entry.clock_hours != null ? esc(entry.clock_hours) : '')}">
            </div>
          </div>
          <div>
            <label style="font-size:12px;font-weight:600">Audit Reason / Justification *</label>
            <input type="text" required id="rc_c_reason" class="input" style="width:100%" placeholder="e.g. Fixed end meter digit typo from logsheet" value="${esc(entry.correction_note || '')}">
          </div>
          <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:6px">
            <button type="button" class="btn" id="rc_c_cancel">Cancel</button>
            <button type="submit" class="btn primary">Save Audited Correction</button>
          </div>
        </form>
      `;
      modal('Correct Running Chart Entry', html, (mbody, close) => {
        const sInp = qs('#rc_c_start', mbody);
        const eInp = qs('#rc_c_end', mbody);
        const wInp = qs('#rc_c_worked', mbody);
        const recalcWorked = () => {
          const s = sInp.value === '' ? null : Number(sInp.value);
          const e = eInp.value === '' ? null : Number(eInp.value);
          if (s !== null && e !== null && Number.isFinite(s) && Number.isFinite(e)) {
            wInp.value = String(Math.round((e - s) * 100) / 100);
          }
        };
        sInp.onchange = recalcWorked;
        eInp.onchange = recalcWorked;
        qs('#rc_c_cancel', mbody).onclick = close;
        qs('#rc_corr_form', mbody).onsubmit = async (ev) => {
          ev.preventDefault();
          try {
            const out = await api(`/running-charts/entries/${entry.id}`, {
              method: 'PATCH',
              body: {
                start_meter: sInp.value === '' ? null : Number(sInp.value),
                end_meter: eInp.value === '' ? null : Number(eInp.value),
                worked_units: wInp.value === '' ? null : Number(wInp.value),
                clock_hours: qs('#rc_c_clock', mbody).value === '' ? null : Number(qs('#rc_c_clock', mbody).value),
                reason: qs('#rc_c_reason', mbody).value.trim(),
              },
            });
            toast(out.entry && out.entry.asset_meter_synced
              ? 'Correction saved and asset meter synced!'
              : 'Audited correction saved.');
            close();
            await refresh();
          } catch (err) {
            toast(err.message, 'err');
          }
        };
      });
    }

    function renderRegisterTab() {
      const data = state.data || { imports: [], entries: [], service_hints: [] };
      const imports = data.imports || [];
      const entries = data.entries || [];

      const batchesHtml = imports.length
        ? `<div class="card" style="padding:12px;margin-bottom:14px">
            <div style="font-weight:700;font-size:13px;margin-bottom:8px">Committed Import Batches (${imports.length})</div>
            <div style="display:grid;gap:8px">
              ${imports.map((imp) => {
                const st = imp.summary_totals || {};
                const anom = st.anomaly_counts || {};
                const verifiedBadge = st.verified_at
                  ? `<span class="badge ok">Verified ${esc(String(st.verified_at).slice(0, 10))}</span>`
                  : (canVerify ? `<button class="btn sm primary rc-verify-btn" data-id="${imp.id}">✔ Verify Batch</button>` : '<span class="badge muted">Pending Verification</span>');
                return `
                  <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;padding:8px 10px;border:1px solid var(--border);border-radius:8px">
                    <div>
                      <b>${esc(imp.project_code)}</b> · <b>${esc(imp.year_month)}</b> · <span class="badge">${esc(imp.sheet_kind)}</span>
                      · <span>${esc(imp.filename)}</span>
                      <span class="muted" style="font-size:12px">(${imp.entry_count || 0} rows · ${anom.error || 0} errors / ${anom.warning || 0} warnings)</span>
                    </div>
                    <div>${verifiedBadge}</div>
                  </div>
                `;
              }).join('')}
            </div>
          </div>`
        : '';

      if (!entries.length) {
        panel.innerHTML = batchesHtml + '<div class="card muted" style="padding:28px;text-align:center">No committed running chart entries match the current filters. Use <b>Upload &amp; Preview</b> to import an Excel/CSV running chart workbook.</div>';
      } else {
        panel.innerHTML = batchesHtml + `
          <div class="card" style="padding:0;overflow-x:auto">
            <table class="table" style="width:100%;margin:0;font-size:12.5px">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Vehicle / Machine</th>
                  <th>R Chart No</th>
                  <th>Status</th>
                  <th style="text-align:right">Start Meter</th>
                  <th style="text-align:right">Day End Meter</th>
                  <th style="text-align:right">Working Hrs / Dist</th>
                  <th>Time Run</th>
                  <th style="text-align:right">Clock (Sheet / HH.MM)</th>
                  <th style="text-align:right">Fuel Meter</th>
                  <th style="text-align:right">Fuel (L)</th>
                  <th>Lubes / Grease</th>
                  <th>Flags / Remarks</th>
                  ${canCorrect ? '<th>Action</th>' : ''}
                </tr>
              </thead>
              <tbody>
                ${entries.map((r) => {
                  const lubes = [
                    r.oil_15w40_l ? `15W40:${fmtDec(r.oil_15w40_l)}` : '',
                    r.oil_ds40_l ? `DS40:${fmtDec(r.oil_ds40_l)}` : '',
                    r.oil_hydraulic_l ? `Hyd:${fmtDec(r.oil_hydraulic_l)}` : '',
                    r.oil_gear_l ? `Gear:${fmtDec(r.oil_gear_l)}` : '',
                    r.adblue_l ? `AdB:${fmtDec(r.adblue_l)}` : '',
                    r.oil_diff_l ? `Diff:${fmtDec(r.oil_diff_l)}` : '',
                    r.grease_kg ? `Grs:${fmtDec(r.grease_kg)}` : '',
                  ].filter(Boolean).join(', ');
                  const flagHtml = (r.flags || []).map((f) =>
                    `<div class="badge ${f.severity === 'error' ? 'danger' : 'warn'}" style="margin:2px 2px 0 0;white-space:normal;text-align:left">${esc(f.code)}: ${esc(f.message)}</div>`
                  ).join('');
                  const corrTag = r.is_corrected
                    ? `<div class="muted" style="font-size:11px">Corrected (raw ${fmtDec(r.worked_units)}): ${esc(r.correction_note || '')}</div>`
                    : '';
                  const timeWindow = r.start_time_raw || r.end_time_raw
                    ? `${esc(r.start_time_raw || '—')}–${esc(r.end_time_raw || '—')}`
                    : '—';
                  return `
                    <tr>
                      <td>${esc(r.entry_date)}</td>
                      <td><b>${esc(r.asset_code || r.raw_vehicle_label)}</b>${r.asset_code && r.asset_code !== r.raw_vehicle_label ? `<div class="muted" style="font-size:11px">Sheet: ${esc(r.raw_vehicle_label)}</div>` : ''}</td>
                      <td>${esc(r.r_chart_no || '—')}</td>
                      <td>${runStatusBadge(r.run_status)}</td>
                      <td style="text-align:right">${fmtDec(r.effective_start_meter)}</td>
                      <td style="text-align:right">${fmtDec(r.effective_end_meter)}</td>
                      <td style="text-align:right"><b>${fmtDec(r.effective_worked_units)}</b> ${esc(r.unit_type)}${r.is_corrected ? `<div class="muted" style="font-size:11px">raw ${fmtDec(r.worked_units)}</div>` : ''}</td>
                      <td>${timeWindow}</td>
                      <td style="text-align:right">${fmtDec(r.effective_clock_hours)}h <span class="muted">/ ${fmtDec(r.normalized_clock_hours)}h</span></td>
                      <td style="text-align:right">${fmtDec(r.fuel_issue_meter)}</td>
                      <td style="text-align:right">${r.fuel_litres ? `<b>${fmtDec(r.fuel_litres)}</b>` : '—'}</td>
                      <td style="font-size:11.5px">${esc(lubes || '—')}</td>
                      <td>${flagHtml}${corrTag}${r.remarks ? `<div style="font-size:11.5px;margin-top:2px">${esc(r.remarks)}</div>` : ''}</td>
                      ${canCorrect ? `<td><button class="btn sm rc-corr-btn" data-entry-id="${r.id}">✏️ Correct</button></td>` : ''}
                    </tr>
                  `;
                }).join('')}
              </tbody>
            </table>
          </div>
        `;
      }

      qsa('.rc-verify-btn', panel).forEach((btn) => {
        btn.onclick = async () => {
          try {
            await api(`/running-charts/imports/${btn.dataset.id}/verify`, { method: 'POST', body: {} });
            toast('Running chart batch marked verified.');
            await refresh();
          } catch (err) {
            toast(err.message, 'err');
          }
        };
      });
      qsa('.rc-corr-btn', panel).forEach((btn) => {
        btn.onclick = () => {
          const id = Number(btn.dataset.entryId);
          const entry = entries.find((x) => Number(x.id) === id);
          if (entry) openCorrectionModal(entry);
        };
      });
    }

    function renderAuditTab() {
      const audit = state.audit || { items: [], counts: {} };
      const allItems = audit.items || [];
      const items = state.vehicle
        ? allItems.filter((it) => it.raw_vehicle_label === state.vehicle || it.asset_code === state.vehicle)
        : allItems;
      if (!items.length) {
        panel.innerHTML = '<div class="card muted" style="padding:28px;text-align:center">No monthly running chart summaries available for the selected filters.</div>';
        return;
      }
      panel.innerHTML = `
        <div class="card" style="padding:12px;margin-bottom:14px;display:flex;gap:14px;flex-wrap:wrap;font-size:13px">
          <span><b>PASS:</b> ${num(audit.counts.PASS || 0)}</span>
          <span><b>OVER CONSUMPTION:</b> ${num(audit.counts.OVER_CONSUMPTION || 0)}</span>
          <span><b>UNDER EFFICIENCY:</b> ${num(audit.counts.UNDER_EFFICIENCY || 0)}</span>
          <span><b>NO METER:</b> ${num(audit.counts.NO_METER || 0)}</span>
          <span><b>NO STANDARD:</b> ${num(audit.counts.NO_STANDARD || 0)}</span>
        </div>
        <div class="card" style="padding:0;overflow-x:auto">
          <table class="table" style="width:100%;margin:0;font-size:12.5px">
            <thead>
              <tr>
                <th>Project</th>
                <th>Month</th>
                <th>Asset</th>
                <th>Sheet Type</th>
                <th>Driver</th>
                <th style="text-align:right">Days</th>
                <th style="text-align:right">Start Meter</th>
                <th style="text-align:right">Day End Meter</th>
                <th style="text-align:right">Working (Raw / Coh)</th>
                <th style="text-align:right">Fuel (L)</th>
                <th style="text-align:right">Std Rule</th>
                <th style="text-align:right">Actual (Raw / Coh)</th>
                <th>Status</th>
                <th>Variance Notes</th>
              </tr>
            </thead>
            <tbody>
              ${items.map((it) => `
                <tr>
                  <td>${esc(it.project_code || '')}</td>
                  <td>${esc(it.year_month)}</td>
                  <td><b>${esc(it.asset_code || it.raw_vehicle_label)}</b>${it.asset_code && it.asset_code !== it.raw_vehicle_label ? `<div class="muted" style="font-size:11px">Sheet: ${esc(it.raw_vehicle_label)}</div>` : ''}</td>
                  <td>${esc(it.sheet_vehicle_type || '—')}</td>
                  <td>${esc(it.driver_name || '—')}</td>
                  <td style="text-align:right">${fmtDec(it.working_days, 1)}</td>
                  <td style="text-align:right">${fmtDec(it.opening_start_meter)}</td>
                  <td style="text-align:right">${fmtDec(it.closing_end_meter)}</td>
                  <td style="text-align:right">${fmtDec(it.raw_worked_units)} / <b>${fmtDec(it.coherent_worked_units)}</b> ${esc(it.unit_type || '')}</td>
                  <td style="text-align:right"><b>${fmtDec(it.fuel_litres)}</b></td>
                  <td style="text-align:right">${it.threshold_value != null ? `${esc(it.threshold_value)} ${esc(it.unit)}` : '—'}</td>
                  <td style="text-align:right">${fmtDec(it.actual_rate_raw)} / <b>${fmtDec(it.actual_rate_coherent)}</b></td>
                  <td>${statusBadge(it.status)}</td>
                  <td style="font-size:11.5px">${esc((it.variance_notes || []).join('; ') || '—')}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `;
    }

    function renderReconTab() {
      const recon = state.recon || {};
      if (recon.error) {
        panel.innerHTML = `<div class="card muted" style="padding:24px;text-align:center">${esc(recon.error)}</div>`;
        return;
      }
      const fuelRows = recon.fuel_comparison || [];
      const rcLubes = (recon.lubricants && recon.lubricants.running_chart_totals) || {};
      const storeIssues = (recon.lubricants && recon.lubricants.store_issues && recon.lubricants.store_issues.issue_totals_by_product) || [];
      const hints = recon.service_hints || [];

      panel.innerHTML = `
        <div class="card" style="padding:12px;margin-bottom:14px">
          <div style="font-weight:700;margin-bottom:6px">Fuel Reconciliation — Side-by-Side (No Double Counting into Fuel Stock)</div>
          <div class="muted" style="font-size:12px">
            Fuel System Issues recorded in month: <b>${fmtDec(recon.fuel_system && recon.fuel_system.total_l)} L</b>
            ${recon.fuel_system && recon.fuel_system.latest_date ? ` · Latest fuel_issues entry: ${esc(recon.fuel_system.latest_date)}` : ''}
          </div>
          <div style="overflow-x:auto;margin-top:10px">
            <table class="table" style="width:100%;margin:0;font-size:12.5px">
              <thead>
                <tr>
                  <th>Asset</th>
                  <th style="text-align:right">Running Chart Fuel (L)</th>
                  <th style="text-align:right">Fuel System Issues (L)</th>
                  <th style="text-align:right">Variance (RC - System)</th>
                </tr>
              </thead>
              <tbody>
                ${fuelRows.length ? fuelRows.map((r) => `
                  <tr>
                    <td><b>${esc(r.asset_code)}</b></td>
                    <td style="text-align:right">${fmtDec(r.running_chart_fuel_l)}</td>
                    <td style="text-align:right">${fmtDec(r.fuel_system_l)}</td>
                    <td style="text-align:right"><b>${fmtDec(r.variance_l)}</b></td>
                  </tr>
                `).join('') : '<tr><td colspan="4" class="muted" style="text-align:center;padding:16px">No fuel comparison rows for this project &amp; month.</td></tr>'}
              </tbody>
            </table>
          </div>
        </div>

        <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px">
          <div class="card" style="padding:12px">
            <div style="font-weight:700;margin-bottom:8px">Lubricants &amp; Grease Cross-Check</div>
            <div style="font-size:12.5px;display:grid;grid-template-columns:1fr 1fr;gap:6px">
              <div>15W40 Oil: <b>${fmtDec(rcLubes.oil_15w40_l)} L</b></div>
              <div>DS40 Oil: <b>${fmtDec(rcLubes.oil_ds40_l)} L</b></div>
              <div>Hydraulic Oil: <b>${fmtDec(rcLubes.oil_hydraulic_l)} L</b></div>
              <div>Gear Oil: <b>${fmtDec(rcLubes.oil_gear_l)} L</b></div>
              <div>AdBlue: <b>${fmtDec(rcLubes.adblue_l)} L</b></div>
              <div>Diff Oil: <b>${fmtDec(rcLubes.oil_diff_l)} L</b></div>
              <div>Grease: <b>${fmtDec(rcLubes.grease_kg)} kg</b></div>
            </div>
            <hr style="margin:10px 0;border:none;border-top:1px solid var(--border)">
            <div style="font-weight:600;font-size:12px;margin-bottom:6px">Store Ledger Lubricant Issues (month)</div>
            ${storeIssues.length ? `<ul style="margin:0;padding-left:18px;font-size:12px">${storeIssues.map((x) => `<li>${esc(x.item_name)}: <b>${fmtDec(x.qty)}</b></li>`).join('')}</ul>` : '<div class="muted" style="font-size:12px">No matching store lubricant issues recorded in stock ledger for this month.</div>'}
          </div>
          <div class="card" style="padding:12px">
            <div style="font-weight:700;margin-bottom:8px">Remarks Service Meter Hints (${hints.length})</div>
            ${hints.length ? `<ul style="margin:0;padding-left:18px;font-size:12px">${hints.map((h) => `
              <li style="margin-bottom:6px">
                <b>${esc(h.asset_code)}</b> (${esc(h.entry_date)}, Chart ${esc(h.r_chart_no || '—')}):
                Hint <b>${fmtDec(h.service_meter_hint)}</b> · ${esc(h.remarks || '')}
                ${h.matched_service_job ? `<div class="muted">Matched Service Job: ${esc(h.matched_service_job.job_no || '')} on ${esc(h.matched_service_job.service_date)} (${esc(h.matched_service_job.meter_reading || '—')})</div>` : ''}
              </li>
            `).join('')}</ul>` : '<div class="muted" style="font-size:12px">No service-meter remarks detected for this month.</div>'}
          </div>
        </div>
      `;
    }

    function renderUploadTab() {
      const pv = state.preview;
      const projOptions = state.projects.map((p) => `<option value="${esc(p.id)}" ${String(p.id) === String(state.projectId) ? 'selected' : ''}>${esc(p.code)} — ${esc(p.name)}</option>`).join('');
      panel.innerHTML = `
        <div class="card" style="padding:16px;margin-bottom:14px">
          <h3 style="margin:0 0 10px 0">Upload Galagedara / Site Running Chart Workbook (.xlsx / .csv)</h3>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px;margin-bottom:12px">
            <div>
              <label style="font-size:12px;font-weight:600">Target Project *</label>
              <select id="rc_up_proj" class="input" style="width:100%">${projOptions}</select>
            </div>
            <div>
              <label style="font-size:12px;font-weight:600">Month Override (optional)</label>
              <input type="month" id="rc_up_month" class="input" style="width:100%" value="">
            </div>
            <div>
              <label style="font-size:12px;font-weight:600">Sheet Kind Hint</label>
              <select id="rc_up_kind" class="input" style="width:100%">
                <option value="">Auto-detect from workbook</option>
                <option value="COMPANY_MACHINE">Company Machine (Hours)</option>
                <option value="HIRE_VEHICLE">Vehicle / Hire (KM)</option>
              </select>
            </div>
            <div>
              <label style="font-size:12px;font-weight:600">Workbook File (.xlsx / .csv) *</label>
              <input type="file" id="rc_up_file" accept=".xlsx,.xls,.csv" class="input" style="width:100%">
            </div>
          </div>
          <div>
            <label style="font-size:12px;font-weight:600">Import Notes</label>
            <input type="text" id="rc_up_notes" class="input" style="width:100%" placeholder="e.g. CEP-03F Galagedara October running charts">
          </div>
          <div style="display:flex;gap:8px;margin-top:12px;flex-wrap:wrap">
            <button class="btn primary" id="rc_btn_preview">🔍 Parse &amp; Preview Anomalies</button>
            ${pv ? '<button class="btn" id="rc_btn_commit" style="background:var(--green,#16a34a);color:#fff">✅ Commit to Database &amp; Sync Clean Meters</button>' : ''}
          </div>
        </div>
        ${pv ? `
          <div class="card" style="padding:14px">
            <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:10px;margin-bottom:10px">
              <div>
                <b>${esc(pv.filename)}</b> · Detected Month: <b>${esc(pv.year_month || 'Unknown')}</b> · Sheet Kind: <span class="badge">${esc(pv.sheet_kind)} (${esc(pv.unit_type)})</span>
              </div>
              <div>
                Blocks: <b>${(pv.blocks || []).length}</b> ·
                Anomalies: <span class="badge danger">${pv.anomaly_counts.error || 0} errors</span>
                <span class="badge warn">${pv.anomaly_counts.warning || 0} warnings</span>
              </div>
            </div>
            ${pv.same_file_already_committed ? '<div class="badge warn" style="margin-bottom:10px">Exact SHA-256 workbook already committed — Commit will idempotently replay existing batch.</div>' : ''}
            ${(pv.merged_redirects || []).length ? `<div style="margin-bottom:8px;font-size:12.5px"><b>Merged Redirects:</b> ${pv.merged_redirects.map((m) => `${esc(m.raw_label)} → ${esc(m.to_code)}`).join(', ')}</div>` : ''}
            ${(pv.unresolved_assets || []).length ? `<div style="margin-bottom:8px;font-size:12.5px;color:#b45309"><b>Unresolved Labels (queued to Alias Queue on commit):</b> ${pv.unresolved_assets.map(esc).join(', ')}</div>` : ''}
            <div style="overflow-x:auto">
              <table class="table" style="width:100%;margin:0;font-size:12.5px">
                <thead>
                  <tr>
                    <th>Sheet Label</th>
                    <th>Resolved Asset</th>
                    <th>Type</th>
                    <th style="text-align:right">Days</th>
                    <th style="text-align:right">Start Meter</th>
                    <th style="text-align:right">Day End Meter</th>
                    <th style="text-align:right">Working (Raw / Coh)</th>
                    <th style="text-align:right">Fuel (L)</th>
                    <th>Std Status</th>
                  </tr>
                </thead>
                <tbody>
                  ${(pv.monthly_summaries || []).map((s) => `
                    <tr>
                      <td><b>${esc(s.raw_vehicle_label)}</b></td>
                      <td>${s.resolved_asset && s.resolved_asset.resolved ? `<span class="badge ok">${esc(s.resolved_asset.asset_code)}</span>` : '<span class="badge warn">Unresolved</span>'}</td>
                      <td>${esc(s.sheet_vehicle_type || '—')}</td>
                      <td style="text-align:right">${fmtDec(s.working_days, 1)}</td>
                      <td style="text-align:right">${fmtDec(s.opening_start_meter)}</td>
                      <td style="text-align:right">${fmtDec(s.closing_end_meter)}</td>
                      <td style="text-align:right">${fmtDec(s.computed_worked_units)} / <b>${fmtDec(s.coherent_worked_units)}</b></td>
                      <td style="text-align:right">${fmtDec(s.computed_fuel_litres)}</td>
                      <td>${statusBadge(s.standard_rate_status)}</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
          </div>
        ` : ''}
      `;

      let chosenPayload = state._pendingUploadPayload || null;

      qs('#rc_btn_preview', panel).onclick = async () => {
        try {
          const fInp = qs('#rc_up_file', panel);
          const file = fInp && fInp.files && fInp.files[0];
          if (file) {
            const b64 = await fileToBase64(file);
            chosenPayload = { filename: file.name, base64: b64 };
            state._pendingUploadPayload = chosenPayload;
          }
          if (!chosenPayload) {
            toast('Please select an .xlsx or .csv running chart file first.', 'warn');
            return;
          }
          const body = {
            ...chosenPayload,
            project_id: qs('#rc_up_proj', panel).value || undefined,
            year_month: qs('#rc_up_month', panel).value || undefined,
            sheet_kind: qs('#rc_up_kind', panel).value || undefined,
          };
          state.preview = await api('/running-charts/preview', { method: 'POST', body });
          toast('Running chart parsed cleanly — review preview and click Commit.');
          renderUploadTab();
        } catch (err) {
          toast(err.message, 'err');
        }
      };

      const commitBtn = qs('#rc_btn_commit', panel);
      if (commitBtn) {
        commitBtn.onclick = async () => {
          try {
            if (!state._pendingUploadPayload) {
              toast('Select and preview a file first.', 'warn');
              return;
            }
            const body = {
              ...state._pendingUploadPayload,
              project_id: qs('#rc_up_proj', panel).value,
              year_month: qs('#rc_up_month', panel).value || undefined,
              sheet_kind: qs('#rc_up_kind', panel).value || undefined,
              notes: qs('#rc_up_notes', panel).value.trim() || undefined,
            };
            const res = await api('/running-charts/commit', { method: 'POST', body });
            toast(`Committed ${res.entries_committed} entries (${res.updated_asset_meters || 0} asset meters updated)!`);
            state.projectId = String(res.project_id);
            state.month = res.year_month;
            projSel.value = state.projectId;
            monthInp.value = state.month;
            setActiveTab('register');
            await loadTabData();
            renderCurrentTab();
          } catch (err) {
            toast(err.message, 'err');
          }
        };
      }
    }

    function renderRatesTab() {
      const rates = state.rates || [];
      panel.innerHTML = `
        <div class="card" style="padding:0;overflow-x:auto">
          <table class="table" style="width:100%;margin:0;font-size:12.5px">
            <thead>
              <tr>
                <th>Fleet Kind</th>
                <th>Equipment / Vehicle Type</th>
                <th>Rule</th>
                <th style="text-align:right">Threshold</th>
                <th>Unit</th>
                <th>Prepared By</th>
                <th>Decided By</th>
              </tr>
            </thead>
            <tbody>
              ${rates.map((r) => `
                <tr>
                  <td><span class="badge">${esc(r.fleet_kind)}</span></td>
                  <td><b>${esc(r.type_name)}</b></td>
                  <td>${esc(r.rule_operator)}</td>
                  <td style="text-align:right"><b>${r.threshold_value != null ? esc(r.threshold_value) : '—'}</b></td>
                  <td>${esc(r.unit)}</td>
                  <td>${esc(r.prepared_by || '—')}</td>
                  <td>${esc(r.decided_by || '—')}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `;
    }

    function renderCurrentTab() {
      if (state.activeTab === 'register') renderRegisterTab();
      else if (state.activeTab === 'audit') renderAuditTab();
      else if (state.activeTab === 'recon') renderReconTab();
      else if (state.activeTab === 'upload') renderUploadTab();
      else if (state.activeTab === 'rates') renderRatesTab();
    }

    async function refresh() {
      try {
        await loadTabData();
        if (!content.isConnected) return;
        renderCurrentTab();
      } catch (err) {
        if (!content.isConnected) return;
        panel.innerHTML = `<div class="card err" style="padding:20px">${esc(err.message)}</div>`;
      }
    }

    qsa('#rc_tabs [data-tab]', content).forEach((btn) => {
      btn.onclick = async () => {
        state.activeTab = btn.dataset.tab;
        qsa('#rc_tabs [data-tab]', content).forEach((b) => b.classList.toggle('primary', b === btn));
        if (state.activeTab === 'upload' || state.activeTab === 'rates') {
          renderCurrentTab();
        } else {
          await refresh();
        }
      };
    });

    qs('#rc_btn_reload', content).onclick = refresh;
    projSel.onchange = refresh;
    kindSel.onchange = refresh;
    vehSel.onchange = refresh;
    sortSel.onchange = refresh;
    const goUpBtn = qs('#rc_btn_goto_upload', content);
    if (goUpBtn) goUpBtn.onclick = () => setActiveTab('upload');
    const expBtn = qs('#rc_btn_export', content);
    if (expBtn) {
      expBtn.onclick = () => {
        syncFilterState();
        const q = new URLSearchParams();
        if (state.projectId) q.set('project_id', state.projectId);
        if (state.month) q.set('month', state.month);
        window.open(`/api/running-charts/export.xlsx?${q.toString()}`, '_blank');
      };
    }

    try {
      await loadMeta();
      await refresh();
    } catch (err) {
      panel.innerHTML = `<div class="card err" style="padding:20px">${esc(err.message)}</div>`;
    }
  }

  window.routes = window.routes || {};
  window.routes.runningcharts = renderRunningCharts;
  window.routes['running-charts'] = renderRunningCharts;
})();
