'use strict';

/**
 * WorkshopOne Upgraded Cost Teardown & Fleet Financial Analytics UI (Stage 2)
 *
 * Mounts at `window.routes.teardown` (#/teardown).
 * Consumes Stage 1 canonical APIs under `/api/reports/teardown/*`:
 *   - Complete 5-stream financial visibility: General Repair, Hose Repair, Fuel,
 *     Total Cost, Hiring Revenue, and Net Profit / Loss (+ Margin %).
 *   - Time modes: Monthly (Year + Month), Yearly (FY + 12-Month Jan-Dec series),
 *     Year-over-Year (multi-year comparison), and Custom Date Range.
 *   - Dimensions: Fleet Section-wise & Project/Site-wise rollups + Vehicle-wise
 *     sortable table + Single-Vehicle Deep Teardown across all 4 itemized ledgers.
 *   - Strictly CSP-compliant (zero inline event handlers or inline scripts).
 */

(function () {
  const MONTH_NAMES = [
    '', 'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December',
  ];

  // Active Chart.js instances (destroyed before every redraw to prevent canvas leaks)
  const charts = { main: null, donut: null, vehicleTrend: null };

  function destroyChart(key) {
    if (charts[key]) {
      try { charts[key].destroy(); } catch (_) {}
      charts[key] = null;
    }
  }

  function destroyAllCharts() {
    destroyChart('main');
    destroyChart('donut');
    destroyChart('vehicleTrend');
  }

  function fmtRs(val) {
    const n = Number(val) || 0;
    const sign = n < 0 ? '-' : '';
    return `${sign}Rs ${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  function fmtRsCompact(val) {
    const n = Number(val) || 0;
    const abs = Math.abs(n);
    const sign = n < 0 ? '-' : '';
    if (abs >= 1e6) return `${sign}Rs ${(abs / 1e6).toFixed(2)}M`;
    if (abs >= 1e3) return `${sign}Rs ${(abs / 1e3).toFixed(1)}k`;
    return `${sign}Rs ${abs.toFixed(0)}`;
  }

  function fmtNum(val, dp = 1) {
    const n = Number(val) || 0;
    return n.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: dp });
  }

  function fmtPct(val) {
    if (val == null || !Number.isFinite(Number(val))) return '—';
    return `${Number(val).toFixed(1)}%`;
  }

  function fmtDeltaBadge(pct, { invertGood = false } = {}) {
    if (pct == null || !Number.isFinite(Number(pct))) return '';
    const v = Number(pct);
    const arrow = v > 0 ? '▲' : (v < 0 ? '▼' : '•');
    const isGood = invertGood ? v <= 0 : v >= 0;
    const cls = v === 0 ? 'ct-delta neutral' : (isGood ? 'ct-delta pos' : 'ct-delta neg');
    return `<span class="${cls}">${arrow} ${Math.abs(v).toFixed(1)}%</span>`;
  }

  function canEditTeardown() {
    if (typeof isAdmin === 'function' && isAdmin()) return true;
    if (typeof canDo === 'function' && (canDo('costing.manage') || canDo('cost_teardown.export'))) return true;
    return false;
  }

  function notify(msg, kind = 'ok') {
    if (typeof toast === 'function') toast(msg, kind);
    else console[kind === 'err' ? 'error' : 'log'](msg);
  }

  function isDarkMode() {
    return typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  }

  function chartPalette() {
    const dark = isDarkMode();
    return {
      text: dark ? '#cbd5e1' : '#334155',
      grid: dark ? 'rgba(148,163,184,0.12)' : 'rgba(15,23,42,0.08)',
      general: '#d97706',
      hose: '#6366f1',
      service: '#0d9488',
      otherMaint: '#64748b',
      fuel: '#0284c7',
      revenue: '#10b981',
      drain: '#ef4444',
      netLine: dark ? '#f8fafc' : '#0f172a',
    };
  }

  function formatFleetRoleLabel(role) {
    if (role === 'SUPPORT_NON_HIRING') return 'Support / Non-Hiring';
    if (role === 'SITE_TRANSFER') return 'Site Transfer';
    return 'Hiring Fleet';
  }

  function renderFleetRoleBadge(role) {
    if (role === 'SUPPORT_NON_HIRING') return '<span class="badge blue" title="Internal Support / Non-Hiring Vehicle">Support</span>';
    if (role === 'SITE_TRANSFER') return '<span class="badge" title="Bulk / Site Fuel Transfer Account">Site Transfer</span>';
    return '<span class="badge" title="Revenue-Generating Hiring Fleet">Hiring Fleet</span>';
  }

  function renderOperationalStatusBadge(v) {
    const op = v.operational_status || v.activity_status || 'ZERO_ACTIVITY';
    const ws = v.working_signals || {};
    const tipParts = [];
    if (ws.fuel_slips) tipParts.push(`${ws.fuel_slips} fuel slip(s), ${fmtNum(ws.fuel_litres, 1)} L`);
    if (ws.meter_delta > 0) tipParts.push(`Meter +${fmtNum(ws.meter_delta, 1)}`);
    if (ws.working_condition_days > 0) tipParts.push(`${ws.working_condition_days} working day(s)`);
    const tip = tipParts.length ? ` title="${esc(tipParts.join(' · '))}"` : '';

    if (op === 'WORKING_BILLED' || op === 'ACTIVE_EARNING') {
      return `<span class="ct-op-badge ok"${tip}>✅ Active Earning</span>`;
    }
    if (op === 'WORKING_UNBILLED') {
      return `<span class="ct-op-badge warn"${tip}>⛽ Working — Unbilled!</span>`;
    }
    if (op === 'IDLE_COST_DRAIN') {
      return `<span class="ct-op-badge drain"${tip}>⚠️ Idle Cost Drain</span>`;
    }
    if (op === 'SUPPORT_WORKING') {
      return `<span class="ct-op-badge info"${tip}>🛠️ Support (Working)</span>`;
    }
    if (op === 'HIRED_IN_WORKING') {
      return `<span class="ct-op-badge info"${tip}>🚛 Hired-In (Working)</span>`;
    }
    if (op === 'SITE_TRANSFER') {
      return `<span class="ct-op-badge muted"${tip}>📦 Site Fuel Transfer</span>`;
    }
    if (op === 'IDLE_YARD_FUEL' || op === 'FUEL_ONLY') {
      return `<span class="ct-op-badge muted"${tip}>⛽ Fuel Only (Yard)</span>`;
    }
    return `<span class="ct-op-badge muted">Zero Activity</span>`;
  }

  // -------------------------------------------------------------------------
  // Modals: Date Anomalies Viewer & Fleet Sections Manager
  // -------------------------------------------------------------------------

  function openAnomaliesModal(anomalies) {
    const modal = document.createElement('div');
    modal.className = 'modal-bg modal-backdrop';
    modal.innerHTML = `
      <div class="modal" style="max-width:740px;width:94vw;padding:22px">
        <div class="ct-modal-head">
          <div>
            <h2 style="margin:0;font-size:18px">Quarantined Date Anomalies (${anomalies.length})</h2>
            <div class="muted" style="font-size:12px">Records outside 2020–2035 are excluded from YoY &amp; normal summaries to prevent ghost years.</div>
          </div>
          <button type="button" class="btn sm" data-close-modal>✕</button>
        </div>
        <div class="ct-table-scroll" style="max-height:360px">
          <table class="table ct-table">
            <thead>
              <tr>
                <th>Table</th>
                <th>Row ID</th>
                <th>Reference</th>
                <th>Bad Date</th>
                <th>Asset ID</th>
                <th class="num">Amount (LKR)</th>
              </tr>
            </thead>
            <tbody>
              ${anomalies.length ? anomalies.map((a) => `
                <tr>
                  <td><code>${esc(a.table)}</code></td>
                  <td class="mono">${esc(String(a.row_id))}</td>
                  <td>${esc(a.ref || '—')}</td>
                  <td><span class="badge red">${esc(a.bad_date || '—')}</span></td>
                  <td>${a.asset_id != null ? esc(String(a.asset_id)) : '—'}</td>
                  <td class="num">${fmtRs(a.amount)}</td>
                </tr>
              `).join('') : '<tr><td colspan="6" class="muted" style="text-align:center;padding:18px">No date anomalies detected.</td></tr>'}
            </tbody>
          </table>
        </div>
        <div style="display:flex;justify-content:flex-end;margin-top:14px">
          <button type="button" class="btn primary sm" data-close-modal>Close</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
    const close = () => modal.remove();
    qsa('[data-close-modal]', modal).forEach((b) => { b.onclick = close; });
    modal.onclick = (e) => { if (e.target === modal) close(); };
  }

  function openServiceOverlapModal(warnings, totalCount, totalAmount, assetById, onInspectVehicle) {
    const modal = document.createElement('div');
    modal.className = 'modal-bg modal-backdrop';
    modal.innerHTML = `
      <div class="modal" style="max-width:860px;width:95vw;padding:22px">
        <div class="ct-modal-head">
          <div>
            <h2 style="margin:0;font-size:18px">⚠️ Service / Direct-Issue Overlap Advisory (${Number(totalCount || warnings.length).toLocaleString()})</h2>
            <div class="muted" style="font-size:12px;margin-top:2px">
              Unlinked direct oil/filter store issues posted within &plusmn;2 days of an active Vehicle Service on the same vehicle
              (Total flagged: <b>${fmtRs(totalAmount || 0)}</b>). Advisory only — these lines are <b>not</b> auto-deleted because top-ups can be legitimate; inspect to confirm no manual duplicate exists.
            </div>
          </div>
          <button type="button" class="btn sm" data-close-modal>✕</button>
        </div>
        <div class="ct-table-scroll" style="max-height:390px">
          <table class="table ct-table">
            <thead>
              <tr>
                <th>Issue Date</th>
                <th>Vehicle</th>
                <th>Source / Ref</th>
                <th>Description</th>
                <th class="num">Issue Amount</th>
                <th>Nearby Service (&plusmn;2d)</th>
                <th style="text-align:right">Inspect</th>
              </tr>
            </thead>
            <tbody>
              ${warnings.length ? warnings.map((w) => {
                const v = assetById && w.asset_id != null ? assetById.get(Number(w.asset_id)) : null;
                const vehCode = v ? v.code : (w.asset_id != null ? `#${w.asset_id}` : '—');
                return `
                  <tr>
                    <td class="mono">${esc(w.date || '—')}</td>
                    <td><b>${esc(vehCode)}</b></td>
                    <td><span class="badge ${w.source === 'direct_oil' ? 'blue' : ''}">${w.source === 'direct_oil' ? 'Direct Oil' : 'Store Issue'}</span> <span class="mono muted">${esc(w.ref || '')}</span></td>
                    <td style="white-space:normal;min-width:160px">${esc(w.description || '—')}</td>
                    <td class="num"><b>${fmtRs(w.amount)}</b></td>
                    <td>
                      <a href="#/services/${w.nearby_service_id}" data-close-nav><b>${esc(w.nearby_service_no || `SVC-${w.nearby_service_id}`)}</b></a>
                      <span class="muted mono" style="font-size:11px">(${esc(w.nearby_service_date || '')})</span>
                    </td>
                    <td style="text-align:right">
                      ${w.asset_id != null ? `<button type="button" class="btn sm" data-ov-veh="${w.asset_id}">🔍 Vehicle</button>` : '—'}
                    </td>
                  </tr>
                `;
              }).join('') : '<tr><td colspan="7" class="muted" style="text-align:center;padding:18px">No potential service overlaps detected in this period.</td></tr>'}
            </tbody>
          </table>
        </div>
        ${totalCount > warnings.length ? `<div class="muted" style="font-size:11.5px;margin-top:8px">Showing first ${warnings.length} of ${totalCount} flagged items.</div>` : ''}
        <div style="display:flex;justify-content:space-between;align-items:center;margin-top:14px">
          <a href="#/services" class="btn sm" data-close-nav>🛠️ Open Service Data</a>
          <button type="button" class="btn primary sm" data-close-modal>Close</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
    const close = () => modal.remove();
    qsa('[data-close-modal]', modal).forEach((b) => { b.onclick = close; });
    qsa('[data-close-nav]', modal).forEach((a) => { a.onclick = close; });
    qsa('[data-ov-veh]', modal).forEach((b) => {
      b.onclick = () => {
        const aid = Number(b.dataset.ovVeh);
        close();
        if (onInspectVehicle && aid) onInspectVehicle(aid);
      };
    });
    modal.onclick = (e) => { if (e.target === modal) close(); };
  }

  function openSectionsManagerModal(onSaved) {
    const modal = document.createElement('div');
    modal.className = 'modal-bg modal-backdrop';
    modal.innerHTML = `
      <div class="modal" style="max-width:760px;width:95vw;padding:22px">
        <div class="ct-modal-head">
          <div>
            <h2 style="margin:0;font-size:18px">Fleet Sections &amp; Hydraulic Links Manager</h2>
            <div class="muted" style="font-size:12px">Manage operational cost-teardown sections and synchronize unlinked Hydraulic hose invoices.</div>
          </div>
          <button type="button" class="btn sm" data-close-modal>✕</button>
        </div>
        <div id="ct_sec_mgr_body" class="muted" style="padding:18px 0">Loading sections...</div>
      </div>
    `;
    document.body.appendChild(modal);
    const close = () => modal.remove();
    qsa('[data-close-modal]', modal).forEach((b) => { b.onclick = close; });
    modal.onclick = (e) => { if (e.target === modal) close(); };

    async function drawSections() {
      const body = qs('#ct_sec_mgr_body', modal);
      try {
        const res = await api('/reports/teardown/sections');
        const list = res.sections || [];
        body.innerHTML = `
          <div class="ct-table-scroll" style="max-height:280px;margin-bottom:16px">
            <table class="table ct-table">
              <thead>
                <tr>
                  <th>Code</th>
                  <th>Section Name</th>
                  <th class="num">Sort</th>
                  <th class="num">Assets</th>
                  <th style="text-align:right">Action</th>
                </tr>
              </thead>
              <tbody>
                ${list.map((s) => `
                  <tr data-sec-row="${s.id}">
                    <td><code>${esc(s.code)}</code></td>
                    <td><input type="text" class="input sm" data-sec-name="${s.id}" value="${esc(s.name)}" style="min-width:210px"></td>
                    <td class="num"><input type="number" class="input sm" data-sec-sort="${s.id}" value="${Number(s.sort_order) || 100}" style="width:72px;text-align:right"></td>
                    <td class="num"><b>${Number(s.asset_count || 0).toLocaleString()}</b></td>
                    <td style="text-align:right"><button type="button" class="btn sm" data-save-sec="${s.id}">Save</button></td>
                  </tr>
                `).join('')}
              </tbody>
            </table>
          </div>
          <div class="card" style="padding:12px;margin-bottom:14px;background:var(--surface-2)">
            <div style="font-weight:700;font-size:12.5px;margin-bottom:8px">+ Add New Fleet Section</div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
              <input type="text" id="ct_new_sec_code" class="input sm" placeholder="Code (e.g. CRUSHING)" style="width:150px">
              <input type="text" id="ct_new_sec_name" class="input sm" placeholder="Section Name (e.g. Crusher & Quarry)" style="flex:1;min-width:200px">
              <input type="number" id="ct_new_sec_sort" class="input sm" value="45" style="width:76px" title="Sort order">
              <button type="button" class="btn primary sm" id="ct_btn_create_sec">Create Section</button>
            </div>
          </div>
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;border-top:1px solid var(--border);padding-top:12px">
            <button type="button" class="btn sm" id="ct_btn_sync_hyd">🔩 Sync Hydraulic Unlinked Invoices</button>
            <button type="button" class="btn sm" data-close-inner>Done</button>
          </div>
        `;

        qs('[data-close-inner]', body).onclick = close;

        qsa('[data-save-sec]', body).forEach((btn) => {
          btn.onclick = async () => {
            const id = btn.dataset.saveSec;
            const name = qs(`[data-sec-name="${id}"]`, body).value.trim();
            const sort_order = Number(qs(`[data-sec-sort="${id}"]`, body).value) || 100;
            if (!name) return notify('Section name cannot be empty', 'err');
            btn.disabled = true;
            try {
              await api(`/reports/teardown/sections/${id}`, { method: 'PATCH', body: { name, sort_order } });
              notify(`Updated section "${name}"`);
              if (onSaved) onSaved();
              await drawSections();
            } catch (e) {
              notify(e.message || 'Update failed', 'err');
              btn.disabled = false;
            }
          };
        });

        qs('#ct_btn_create_sec', body).onclick = async () => {
          const code = qs('#ct_new_sec_code', body).value.trim();
          const name = qs('#ct_new_sec_name', body).value.trim();
          const sort_order = Number(qs('#ct_new_sec_sort', body).value) || 100;
          if (!name) return notify('Section name is required', 'err');
          try {
            await api('/reports/teardown/sections', { method: 'POST', body: { code, name, sort_order } });
            notify(`Created section "${name}"`);
            if (onSaved) onSaved();
            await drawSections();
          } catch (e) {
            notify(e.message || 'Create failed', 'err');
          }
        };

        qs('#ct_btn_sync_hyd', body).onclick = async () => {
          const btn = qs('#ct_btn_sync_hyd', body);
          btn.disabled = true;
          btn.textContent = 'Syncing Hydraulic links...';
          try {
            const r = await api('/reports/teardown/sync-hydraulic-links', { method: 'POST', body: {} });
            const linked = (r.invoiceSync && r.invoiceSync.linked) || 0;
            const autoM = (r.machineSync && r.machineSync.autoMatched) || 0;
            notify(`Hydraulic sync complete: ${autoM} machine(s) matched, ${linked} invoice(s) linked.`);
            if (onSaved) onSaved();
          } catch (e) {
            notify(e.message || 'Hydraulic sync failed', 'err');
          } finally {
            btn.disabled = false;
            btn.textContent = '🔩 Sync Hydraulic Unlinked Invoices';
          }
        };
      } catch (e) {
        body.innerHTML = `<div class="err">Failed to load sections: ${esc(e.message)}</div>`;
      }
    }

    drawSections();
  }

  function openAssignSectionModal(vehicle, sectionsList, onAssigned) {
    const modal = document.createElement('div');
    modal.className = 'modal-bg modal-backdrop';
    const curRole = vehicle.fleet_role || 'HIRING_FLEET';
    modal.innerHTML = `
      <div class="modal" style="max-width:460px;width:92vw;padding:22px">
        <div class="ct-modal-head">
          <h2 style="margin:0;font-size:17px">Edit Vehicle Section &amp; Fleet Role</h2>
          <button type="button" class="btn sm" data-close-modal>✕</button>
        </div>
        <div style="margin-bottom:12px">
          Vehicle: <b>${esc(vehicle.code)}</b>${vehicle.registration && vehicle.registration !== vehicle.code ? ` · <span class="muted">${esc(vehicle.registration)}</span>` : ''}
          <div class="muted" style="font-size:12px">${esc([vehicle.brand, vehicle.type].filter(Boolean).join(' ') || 'Fleet Asset')}</div>
        </div>
        <label class="label">Fleet Section:</label>
        <select id="ct_assign_sec_sel" class="input" style="margin-bottom:12px">
          ${sectionsList.map((s) => `<option value="${s.id}" ${Number(s.id) === Number(vehicle.section_id) ? 'selected' : ''}>${esc(s.name)} (${esc(s.code)})</option>`).join('')}
        </select>
        <label class="label">Permanent Fleet Role:</label>
        <select id="ct_assign_role_sel" class="input" style="margin-bottom:6px">
          <option value="HIRING_FLEET" ${curRole === 'HIRING_FLEET' ? 'selected' : ''}>Hiring Fleet (Revenue-Generating Machine / Vehicle)</option>
          <option value="SUPPORT_NON_HIRING" ${curRole === 'SUPPORT_NON_HIRING' ? 'selected' : ''}>Support / Non-Hiring (Internal Cab, Service Truck, Staff Utility)</option>
          <option value="SITE_TRANSFER" ${curRole === 'SITE_TRANSFER' ? 'selected' : ''}>Site / Bulk Fuel Transfer Account</option>
        </select>
        <div class="muted" style="font-size:11.5px;margin-bottom:16px">
          Support / Non-Hiring vehicles stay visible in Repair Drain reports without triggering "Missed Billing" alerts.
        </div>
        <div style="display:flex;justify-content:flex-end;gap:8px">
          <button type="button" class="btn sm" data-close-modal>Cancel</button>
          <button type="button" class="btn primary sm" id="ct_assign_sec_save">Save Changes</button>
        </div>
      </div>
    `;
    document.body.appendChild(modal);
    const close = () => modal.remove();
    qsa('[data-close-modal]', modal).forEach((b) => { b.onclick = close; });
    modal.onclick = (e) => { if (e.target === modal) close(); };

    qs('#ct_assign_sec_save', modal).onclick = async () => {
      const secId = Number(qs('#ct_assign_sec_sel', modal).value);
      const nextRole = qs('#ct_assign_role_sel', modal).value;
      const saveBtn = qs('#ct_assign_sec_save', modal);
      saveBtn.disabled = true;
      try {
        if (secId && secId !== Number(vehicle.section_id)) {
          await api(`/reports/teardown/sections/${secId}/assign-assets`, {
            method: 'POST',
            body: { asset_ids: [vehicle.asset_id] },
          });
        }
        if (nextRole && nextRole !== curRole) {
          await api(`/reports/teardown/assets/${vehicle.asset_id}/fleet-role`, {
            method: 'PATCH',
            body: { fleet_role: nextRole },
          });
        }
        notify(`Updated ${vehicle.code} classification`);
        close();
        if (onAssigned) onAssigned();
      } catch (e) {
        notify(e.message || 'Update failed', 'err');
        saveBtn.disabled = false;
      }
    };
  }

  // -------------------------------------------------------------------------
  // Main Route Handler: window.routes.teardown
  // -------------------------------------------------------------------------

  async function renderCostTeardown(content) {
    destroyAllCharts();

    const sp = new URLSearchParams((location.hash.split('?')[1]) || '');
    const initialAssetId = sp.get('asset') ? Number(sp.get('asset')) : null;
    const initialMode = sp.get('mode') || (initialAssetId ? 'year' : 'month');

    const state = {
      meta: null,
      summary: null,
      vehicleData: null,
      activeTab: initialAssetId ? 'vehicle' : (sp.get('tab') || 'sections'),
      mode: ['month', 'year', 'yoy', 'custom'].includes(initialMode) ? initialMode : 'month',
      year: sp.get('year') ? Number(sp.get('year')) : null,
      month: sp.get('month') ? Number(sp.get('month')) : null,
      from: sp.get('from') || '',
      to: sp.get('to') || '',
      groupBy: sp.get('group_by') === 'project' ? 'project' : 'section',
      sectionId: sp.get('section_id') || '',
      projectId: sp.get('project_id') || sp.get('site_id') || '',
      fleetRole: sp.get('fleet_role') || '',
      activityStatus: sp.get('activity_status') || 'all',
      siteStatusFilter: 'all', // 'all' | 'CURRENT' | 'TRANSFERRED_OUT' (when projectId is active)
      vehicleSiteScope: 'site', // 'site' | 'all' (for Single-Vehicle Deep Teardown when projectId is active)
      search: sp.get('search') || '',
      hideZeroActivity: true,
      includeDraftBills: true,
      revenueBasis: 'net_ex_tax',
      hoseBasis: 'effective',
      pendingHoseBasis: 'billed',
      includeServices: true,
      includeTyreBattery: true,
      includeDriverWages: false,
      workingFuelLitres: 50,
      workingFuelSlips: 3,
      mainChartView: 'pnl', // 'pnl' (Maintenance vs Revenue Excl. Fuel) | 'fuel' (Separate Fuel Trend)
      showAdvancedBasis: false,
      selectedAssetId: initialAssetId,
      vehiclePeriodMode: 'year',
      vehicleSubTab: 'general',
      vehSortCol: 'total_maintenance_cost',
      vehSortDir: 'desc',
      vehPage: 1,
      vehPageSize: 50,
      vehShowAll: false,
      secSortCol: 'sort_order',
      secSortDir: 'asc',
      reportCfg: null,
      reportPreview: null,
    };

    content.innerHTML = `
      <div class="crumb"><a href="#/dashboard">Dashboard</a> / Finance &amp; Costing / Cost Teardown</div>
      <div class="ct-header">
        <div>
          <h1 style="margin:0;font-size:24px;font-weight:800">Cost Teardown &amp; Fleet P&amp;L (Excl. Fuel)</h1>
          <div class="muted" style="font-size:12.5px;margin-top:3px">
            <b>Total Maintenance</b> = General + Hose + <b class="ct-svc">Service</b> + Other Maint · <b>Net Profit (Excl. Fuel)</b> = Hiring Revenue − Total Maintenance · <span class="ct-fuel-inline-tag">⛽ Fuel tracked separately (never deducted)</span>
          </div>
        </div>
        <div class="ct-header-actions">
          <a class="btn sm" href="#/services">🛠️ Service Data</a>
          ${canEditTeardown() ? '<button type="button" class="btn sm" id="ct_btn_sections_mgr">⚙️ Manage Sections</button>' : ''}
          <button type="button" class="btn sm" id="ct_btn_basis_toggle">🎛️ Basis Options</button>
          <button type="button" class="btn sm" id="ct_btn_open_reports">📑 Final Report</button>
          <button type="button" class="btn primary sm" id="ct_btn_reload">🔄 Refresh</button>
        </div>
      </div>

      <!-- Filter & Period Control Panel -->
      <div class="card ct-filter-card" id="ct_filter_panel">
        <div class="ct-filter-row">
          <div class="ct-mode-pills" role="tablist" aria-label="Time Breakdown Mode">
            <button type="button" class="ct-pill" data-ct-mode="month">📅 Monthly</button>
            <button type="button" class="ct-pill" data-ct-mode="year">📆 Yearly (12-Mo)</button>
            <button type="button" class="ct-pill" data-ct-mode="yoy">📊 Year-over-Year</button>
            <button type="button" class="ct-pill" data-ct-mode="custom">🗓️ Custom Range</button>
          </div>
          <div class="ct-period-controls" id="ct_period_controls"></div>
          <div class="ct-spacer"></div>
          <div class="ct-group-toggle">
            <span class="muted" style="font-size:11.5px;font-weight:600">Group:</span>
            <button type="button" class="ct-pill sm" data-ct-group="section">Sections</button>
            <button type="button" class="ct-pill sm" data-ct-group="project">Projects / Sites</button>
          </div>
        </div>
        <div class="ct-filter-row ct-filter-row-sub">
          <div class="ct-field">
            <label class="ct-lbl" for="ct_project_select">Project / Site</label>
            <select id="ct_project_select" class="input sm" style="min-width:205px"></select>
          </div>
          <div class="ct-field">
            <label class="ct-lbl" for="ct_section_select">Fleet Section</label>
            <select id="ct_section_select" class="input sm" style="min-width:175px"></select>
          </div>
          <div class="ct-field">
            <label class="ct-lbl">Fleet Role</label>
            <select id="ct_role_select" class="input sm" style="min-width:145px">
              <option value="">All Roles</option>
              <option value="HIRING_FLEET">Hiring Fleet</option>
              <option value="SUPPORT_NON_HIRING">Support / Non-Hiring</option>
              <option value="SITE_TRANSFER">Site Fuel Transfer</option>
            </select>
          </div>
          <div class="ct-field" style="flex:1;min-width:160px;max-width:240px">
            <label class="ct-lbl">Search Vehicle</label>
            <input type="text" id="ct_search_input" class="input sm" placeholder="Code, reg no, type, brand...">
          </div>
          <label class="ct-check">
            <input type="checkbox" id="ct_chk_active_only" checked>
            <span>Hide zero-activity</span>
          </label>
          <label class="ct-check">
            <input type="checkbox" id="ct_chk_draft_bills" checked>
            <span>Include draft hire bills</span>
          </label>
          <button type="button" class="btn sm" id="ct_btn_clear_filters" style="display:none">✕ Clear Filters</button>
        </div>

        <!-- Quick Activity & Operational Status Filter Strip -->
        <div class="ct-activity-strip" id="ct_activity_strip"></div>

        <!-- Collapsible Accounting Basis & Working-Detection Drawer -->
        <div id="ct_basis_drawer" class="ct-basis-drawer" style="display:none">
          <div class="ct-field">
            <label class="ct-lbl">Hiring Revenue Basis</label>
            <select id="ct_rev_basis" class="input sm">
              <option value="net_ex_tax">Net Hire Ex-Tax &amp; Ex-Fuel (Rental − BD − CN)</option>
              <option value="subtotal_ex_tax">Subtotal Ex-Tax (Incl. Fuel Recharge)</option>
              <option value="gross_incl_tax">Gross Billed (Incl. SSCL + VAT)</option>
            </select>
          </div>
          <div class="ct-field">
            <label class="ct-lbl">Hose Repair Cost Basis</label>
            <select id="ct_hose_basis" class="input sm">
              <option value="effective">Verified + Pending Fallback (Recommended)</option>
              <option value="verified_only">Finance-Verified Only</option>
              <option value="billed">All Finalized Internal Billed</option>
              <option value="our_cost">All Finalized Shop Landed Cost</option>
            </select>
          </div>
          <div class="ct-field">
            <label class="ct-lbl">Pending Hose Fallback</label>
            <select id="ct_pending_hose_basis" class="input sm">
              <option value="billed">Internal Billed Rate</option>
              <option value="our_cost">Shop Landed Cost</option>
            </select>
          </div>
          <div class="ct-field" style="width:125px">
            <label class="ct-lbl">Working Fuel (L)</label>
            <input type="number" id="ct_thr_litres" class="input sm" min="0" step="10" value="50" title="Litres threshold separating Working-Unbilled from Yard Test Fuel">
          </div>
          <div class="ct-field" style="width:110px">
            <label class="ct-lbl">Working Slips</label>
            <input type="number" id="ct_thr_slips" class="input sm" min="1" step="1" value="3" title="Fuel slips threshold separating Working-Unbilled from Yard Test Fuel">
          </div>
          <label class="ct-check">
            <input type="checkbox" id="ct_chk_services" checked>
            <span>Preventive Services</span>
          </label>
          <label class="ct-check">
            <input type="checkbox" id="ct_chk_tb" checked>
            <span>Tyre &amp; Battery</span>
          </label>
          <label class="ct-check">
            <input type="checkbox" id="ct_chk_drv_wages">
            <span>Include Driver Wages/Bata</span>
          </label>
        </div>
      </div>

      <!-- Site Attribution Context Banner -->
      <div id="ct_site_banner"></div>

      <!-- Data Integrity Banner -->
      <div id="ct_diag_banner"></div>

      <!-- 6-Card Executive KPI Ribbon (Excl. Fuel + Active/Idle Split + Separate Fuel) -->
      <div id="ct_kpi_ribbon" class="ct-kpi-grid">
        <div class="card ct-kpi-skeleton">Loading financial totals...</div>
      </div>

      <!-- Primary Visual Charts (Fuel Strictly Separated) -->
      <div id="ct_charts_row" class="ct-charts-grid">
        <div class="card ct-chart-card">
          <div class="ct-card-head">
            <div>
              <h3 id="ct_main_chart_title" style="margin:0">Maintenance vs Hiring Revenue (Excl. Fuel)</h3>
              <span class="muted" id="ct_main_chart_sub" style="font-size:11.5px"></span>
            </div>
            <div class="ct-mode-pills">
              <button type="button" class="ct-pill sm active" data-ct-chartview="pnl">Maintenance &amp; P/L</button>
              <button type="button" class="ct-pill sm" data-ct-chartview="fuel">⛽ Separate Fuel</button>
            </div>
          </div>
          <div class="ct-chart-wrap"><canvas id="ct_main_canvas"></canvas></div>
        </div>
        <div class="card ct-chart-card">
          <div class="ct-card-head">
            <h3 style="margin:0">Maintenance Mix (Excl. Fuel)</h3>
            <span class="muted" id="ct_donut_sub" style="font-size:11.5px">Share of Total Maintenance</span>
          </div>
          <div class="ct-chart-wrap ct-donut-wrap"><canvas id="ct_donut_canvas"></canvas></div>
          <div id="ct_donut_legend" class="ct-donut-legend"></div>
        </div>
      </div>

      <!-- View Tabs -->
      <div class="ct-tabs" role="tablist">
        <button type="button" class="ct-tab" data-ct-tab="sections" id="ct_tab_dim_btn">🏢 Section Summary</button>
        <button type="button" class="ct-tab" data-ct-tab="vehicles">🚜 Vehicle Summary</button>
        <button type="button" class="ct-tab" data-ct-tab="vehicle">🔍 Vehicle Deep Teardown</button>
        <button type="button" class="ct-tab" data-ct-tab="reports">📑 Final Reports</button>
      </div>

      <!-- Active Tab Body -->
      <div id="ct_tab_body"></div>
    `;

    // Bootstrap available periods & sections first
    try {
      state.meta = await api('/reports/teardown/periods');
    } catch (err) {
      qs('#ct_kpi_ribbon', content).innerHTML = `<div class="card err">Failed to load Cost Teardown metadata: ${esc(err.message)}</div>`;
      return;
    }

    const latestYm = state.meta.latest_month || new Date().toISOString().slice(0, 7);
    const [latY, latM] = latestYm.split('-').map(Number);
    if (!state.year) state.year = latY || new Date().getFullYear();
    if (!state.month) state.month = latM || (new Date().getMonth() + 1);
    if (!state.from) state.from = `${state.year}-01-01`;
    if (!state.to) state.to = `${state.year}-12-31`;

    function makeReportCfgFromDashboard() {
      const preset = state.mode === 'year' || state.mode === 'yoy'
        ? 'year'
        : (state.mode === 'custom' ? 'custom' : 'month');
      return {
        reportType: state.mode === 'year' ? 'year_end' : 'manual',
        periodPreset: preset,
        year: state.year,
        month: state.month,
        quarter: Math.floor((state.month - 1) / 3) + 1,
        from: state.from,
        to: state.to,
        groupBy: state.groupBy,
        sectionId: state.sectionId,
        projectId: state.projectId,
        fleetRole: state.fleetRole || '',
        assetId: '',
        hideZeroActivity: state.hideZeroActivity !== false,
        partCMode: 'itemized',
      };
    }
    state.reportCfg = makeReportCfgFromDashboard();

    // -----------------------------------------------------------------------
    // Controls Sync & Wiring
    // -----------------------------------------------------------------------

    function syncUrlHash() {
      if (!content.isConnected) return;
      const p = new URLSearchParams();
      if (state.activeTab === 'vehicle' && state.selectedAssetId) {
        p.set('asset', String(state.selectedAssetId));
      } else {
        p.set('tab', state.activeTab);
      }
      p.set('mode', state.mode);
      if (state.mode === 'month') {
        p.set('year', String(state.year));
        p.set('month', String(state.month));
      } else if (state.mode === 'year') {
        p.set('year', String(state.year));
      } else if (state.mode === 'custom') {
        p.set('from', state.from);
        p.set('to', state.to);
      }
      if (state.groupBy !== 'section') p.set('group_by', state.groupBy);
      if (state.sectionId) p.set('section_id', state.sectionId);
      if (state.projectId) p.set('project_id', state.projectId);
      history.replaceState(null, '', `#/teardown?${p.toString()}`);
    }

    function renderPeriodControls() {
      const box = qs('#ct_period_controls', content);
      const years = (state.meta.years && state.meta.years.length) ? [...state.meta.years].reverse() : [state.year];
      if (!years.includes(state.year)) years.unshift(state.year);

      qsa('[data-ct-mode]', content).forEach((b) => {
        b.classList.toggle('active', b.dataset.ctMode === state.mode);
      });
      qsa('[data-ct-group]', content).forEach((b) => {
        b.classList.toggle('active', b.dataset.ctGroup === state.groupBy);
      });

      if (state.mode === 'month') {
        box.innerHTML = `
          <select id="ct_sel_year" class="input sm" aria-label="Year">
            ${years.map((y) => `<option value="${y}" ${y === state.year ? 'selected' : ''}>${y}</option>`).join('')}
          </select>
          <select id="ct_sel_month" class="input sm" aria-label="Month">
            ${Array.from({ length: 12 }, (_, i) => i + 1).map((m) => `<option value="${m}" ${m === state.month ? 'selected' : ''}>${MONTH_NAMES[m]}</option>`).join('')}
          </select>
        `;
        qs('#ct_sel_year', box).onchange = (e) => { state.year = Number(e.target.value); loadSummaryAndRender(); };
        qs('#ct_sel_month', box).onchange = (e) => { state.month = Number(e.target.value); loadSummaryAndRender(); };
      } else if (state.mode === 'year') {
        box.innerHTML = `
          <select id="ct_sel_year" class="input sm" aria-label="Financial Year">
            ${years.map((y) => `<option value="${y}" ${y === state.year ? 'selected' : ''}>FY ${y} (Jan–Dec)</option>`).join('')}
          </select>
        `;
        qs('#ct_sel_year', box).onchange = (e) => { state.year = Number(e.target.value); loadSummaryAndRender(); };
      } else if (state.mode === 'yoy') {
        const yList = (state.meta.years || []).join(', ');
        box.innerHTML = `<span class="badge blue" style="font-size:12px">Comparing FY ${esc(yList || String(state.year))}</span>`;
      } else {
        box.innerHTML = `
          <input type="date" id="ct_from_date" class="input sm" value="${esc(state.from)}" aria-label="From Date">
          <span class="muted" style="font-size:12px">to</span>
          <input type="date" id="ct_to_date" class="input sm" value="${esc(state.to)}" aria-label="To Date">
          <button type="button" class="btn sm primary" id="ct_apply_range">Apply</button>
        `;
        qs('#ct_apply_range', box).onclick = () => {
          state.from = qs('#ct_from_date', box).value;
          state.to = qs('#ct_to_date', box).value;
          if (!state.from || !state.to) return notify('Choose both From and To dates', 'err');
          loadSummaryAndRender();
        };
      }
    }

    function renderDimensionDropdown() {
      const projSel = qs('#ct_project_select', content);
      const secSel = qs('#ct_section_select', content);
      const projs = (state.meta && state.meta.projects) || [];
      const secs = (state.meta && state.meta.sections) || [];

      if (projSel) {
        projSel.innerHTML = `<option value="">All Projects / Sites (${projs.length})</option>` +
          projs.map((p) => {
            const cur = Number(p.current_vehicle_count || 0);
            const curTag = cur === 0 ? '0 cur · Empty' : `${cur} cur`;
            return `<option value="${p.id}" ${String(p.id) === String(state.projectId) ? 'selected' : ''}>${esc(p.name)}${p.code ? ` [${esc(p.code)}]` : ''} (${curTag})</option>`;
          }).join('');
        // Preserve an explicit invalid/unknown project_id from URL so strict zero-fallback is visible
        if (state.projectId && !projs.some((p) => String(p.id) === String(state.projectId))) {
          projSel.insertAdjacentHTML('beforeend', `<option value="${esc(state.projectId)}" selected>Invalid Site (#${esc(state.projectId)})</option>`);
        }
      }
      if (secSel) {
        secSel.innerHTML = `<option value="">All Sections (${secs.length})</option>` +
          secs.map((s) => `<option value="${s.id}" ${String(s.id) === String(state.sectionId) ? 'selected' : ''}>${esc(s.name)} (${s.asset_count})</option>`).join('');
      }

      const dimBtn = qs('#ct_tab_dim_btn', content);
      if (dimBtn) {
        dimBtn.textContent = state.groupBy === 'project' ? '📍 Site Summary' : '🏢 Section Summary';
      }

      const hasAnyFilter = Boolean(state.sectionId || state.projectId || state.fleetRole || (state.activityStatus && state.activityStatus !== 'all') || state.search);
      qs('#ct_btn_clear_filters', content).style.display = hasAnyFilter ? '' : 'none';
      const roleSel = qs('#ct_role_select', content);
      if (roleSel) roleSel.value = state.fleetRole || '';
    }

    function renderActivityStrip(data) {
      const strip = qs('#ct_activity_strip', content);
      if (!strip) return;
      const c = (data && data.counts) || {};
      const items = [
        { key: 'all', label: `All Active (${(c.active_vehicles || 0).toLocaleString()})`, cls: '' },
        { key: 'ACTIVE_EARNING', label: `✅ Active Earning (${(c.active_earning || 0).toLocaleString()})`, cls: 'ok' },
        { key: 'IDLE_COST_DRAIN', label: `⚠️ Idle / Non-Hiring Drain (${(c.idle_cost_drain || 0).toLocaleString()})`, cls: 'drain' },
        { key: 'WORKING_UNBILLED', label: `⛽ Working — Unbilled! (${(c.working_unbilled || 0).toLocaleString()})`, cls: 'warn' },
        { key: 'FUEL_ONLY', label: `⛽ Fuel Only (${(c.fuel_only || 0).toLocaleString()})`, cls: 'muted' },
      ];
      strip.innerHTML = `
        <span class="ct-lbl" style="margin-right:2px">Vehicle Status:</span>
        ${items.map((it) => `
          <button type="button" class="ct-act-pill ${it.cls} ${String(state.activityStatus).toUpperCase() === it.key.toUpperCase() ? 'active' : ''}" data-ct-act="${it.key}">
            ${it.label}
          </button>
        `).join('')}
        ${c.zero_activity ? `<span class="muted" style="font-size:11.5px;margin-left:auto">${c.zero_activity.toLocaleString()} zero-activity vehicle(s) ${state.hideZeroActivity ? 'hidden' : 'shown'}</span>` : ''}
      `;
      qsa('[data-ct-act]', strip).forEach((btn) => {
        btn.onclick = () => {
          state.activityStatus = btn.dataset.ctAct;
          if (state.activityStatus !== 'all' && state.activeTab === 'sections') {
            state.activeTab = 'vehicles';
            updateTabHighlight();
          }
          state.vehPage = 1;
          renderDimensionDropdown();
          loadSummaryAndRender();
        };
      });
    }

    function updateTabHighlight() {
      qsa('[data-ct-tab]', content).forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.ctTab === state.activeTab);
      });
      const chartsRow = qs('#ct_charts_row', content);
      const kpiRibbon = qs('#ct_kpi_ribbon', content);
      const hideOverview = state.activeTab === 'vehicle' || state.activeTab === 'reports';
      if (chartsRow) chartsRow.style.display = hideOverview ? 'none' : '';
      if (kpiRibbon) kpiRibbon.style.display = state.activeTab === 'vehicle' ? 'none' : '';
    }

    function buildSummaryQuery() {
      const p = new URLSearchParams();
      p.set('mode', state.mode);
      if (state.mode === 'month') {
        p.set('year', String(state.year));
        p.set('month', String(state.month));
      } else if (state.mode === 'year') {
        p.set('year', String(state.year));
      } else if (state.mode === 'custom') {
        p.set('from', state.from);
        p.set('to', state.to);
      }
      p.set('group_by', state.groupBy);
      if (state.sectionId) p.set('section_id', state.sectionId);
      if (state.projectId) p.set('project_id', state.projectId);
      if (state.fleetRole) p.set('fleet_role', state.fleetRole);
      if (state.activityStatus && state.activityStatus !== 'all') p.set('activity_status', state.activityStatus);
      if (state.search.trim()) p.set('search', state.search.trim());
      p.set('hide_zero_activity', state.hideZeroActivity ? '1' : '0');
      p.set('include_draft_bills', state.includeDraftBills ? '1' : '0');
      p.set('revenue_basis', state.revenueBasis);
      p.set('hose_basis', state.hoseBasis);
      p.set('pending_hose_basis', state.pendingHoseBasis);
      p.set('include_services', state.includeServices ? '1' : '0');
      p.set('include_tyre_battery', state.includeTyreBattery ? '1' : '0');
      p.set('include_driver_wages', state.includeDriverWages ? '1' : '0');
      p.set('working_fuel_litres', String(state.workingFuelLitres));
      p.set('working_fuel_slips', String(state.workingFuelSlips));
      if (state.projectId && state.vehicleSiteScope === 'site') {
        p.set('project_id', String(state.projectId));
      }
      return p.toString();
    }

    // -----------------------------------------------------------------------
    // Render: Site Context Banner, Diagnostics Banner, Executive KPI Strip, Charts
    // -----------------------------------------------------------------------

    function renderSiteContextBanner(data) {
      const el = qs('#ct_site_banner', content);
      if (!el) return;
      const sc = data && data.site_context;
      if (!sc) {
        el.innerHTML = '';
        return;
      }

      const t = (data && data.totals) || {};
      const periodLbl = (data && data.period && data.period.label) || '';
      const hasAnyFinancials = (Number(t.total_maintenance_cost) || 0) > 0
        || (Number(t.hiring_revenue) || 0) > 0
        || (Number(t.fuel_cost) || 0) > 0;

      if (sc.invalid) {
        el.innerHTML = `
          <div class="ct-site-banner red">
            <div>
              <b>🚫 Invalid Site Filter:</b> No matching project/site found for <code>${esc(String(state.projectId))}</code>.
              Showing explicit <b>Rs 0.00</b> totals and an empty vehicle list (never falls back to all fleet vehicles).
            </div>
            <div class="ct-site-banner-actions">
              <button type="button" class="btn sm" id="ct_site_clear">× Clear Site Filter</button>
            </div>
          </div>
        `;
      } else if (sc.is_empty_site_currently && sc.has_historical_costs) {
        el.innerHTML = `
          <div class="ct-site-banner amber">
            <div>
              <span class="ct-site-badge empty" style="margin-right:6px">Empty Site Today (0 Current)</span>
              <b>${esc(sc.project_name)}</b>${sc.project_code ? ` <span class="muted">[${esc(sc.project_code)}]</span>` : ''}
              — Currently has <b>0</b> vehicles assigned, but incurred historical transaction-level costs/revenue from
              <b>${sc.historical_vehicle_count}</b> Transferred-Out vehicle${sc.historical_vehicle_count === 1 ? '' : 's'} during <b>${esc(periodLbl)}</b>.
            </div>
            <div class="ct-site-banner-actions">
              <button type="button" class="btn sm" id="ct_site_view_transferred">↗ View ${sc.historical_vehicle_count} Transferred-Out Vehicle${sc.historical_vehicle_count === 1 ? '' : 's'}</button>
              <button type="button" class="btn sm" id="ct_site_clear">× All Sites</button>
            </div>
          </div>
        `;
      } else if (!hasAnyFinancials && (sc.active_in_period_count || 0) === 0) {
        el.innerHTML = `
          <div class="ct-site-banner slate">
            <div>
              <b>📍 ${esc(sc.project_name)}</b>${sc.project_code ? ` <span class="muted">[${esc(sc.project_code)}]</span>` : ''}
              — <b>Zero Financial Activity</b> in <b>${esc(periodLbl)}</b>
              (${sc.current_vehicle_count || 0} currently assigned vehicle${sc.current_vehicle_count === 1 ? '' : 's'}, 0 historical transactions · explicit Rs 0.00 totals).
            </div>
            <div class="ct-site-banner-actions">
              <button type="button" class="btn sm" id="ct_site_clear">× All Sites</button>
            </div>
          </div>
        `;
      } else {
        el.innerHTML = `
          <div class="ct-site-banner">
            <div>
              <b>📍 Site Scope: ${esc(sc.project_name)}</b>${sc.project_code ? ` <span class="muted">[${esc(sc.project_code)}]</span>` : ''}
              · <span class="ct-site-badge current">📍 Current at Site: ${sc.current_in_scope_count || 0} (${sc.current_vehicle_count || 0} assigned today)</span>
              ${sc.historical_vehicle_count > 0 ? ` <span class="ct-site-badge transferred">↗ Transferred Out / Historical: ${sc.historical_vehicle_count}</span>` : ''}
              <span class="muted" style="margin-left:6px">Strict transaction-level attribution for ${esc(periodLbl)}</span>
            </div>
            <div class="ct-site-banner-actions">
              ${sc.historical_vehicle_count > 0 ? `<button type="button" class="btn sm" id="ct_site_view_transferred">↗ Transferred Out (${sc.historical_vehicle_count})</button>` : ''}
              <button type="button" class="btn sm" id="ct_site_clear">× All Sites</button>
            </div>
          </div>
        `;
      }

      const clr = qs('#ct_site_clear', el);
      if (clr) {
        clr.onclick = () => {
          state.projectId = '';
          state.siteStatusFilter = 'all';
          state.vehPage = 1;
          renderDimensionDropdown();
          loadSummaryAndRender();
        };
      }
      const btnHist = qs('#ct_site_view_transferred', el);
      if (btnHist) {
        btnHist.onclick = () => {
          state.siteStatusFilter = 'TRANSFERRED_OUT';
          state.activeTab = 'vehicles';
          state.vehPage = 1;
          updateTabHighlight();
          syncUrlHash();
          renderActiveTab();
        };
      }
    }

    function renderDiagnosticsBanner(data) {
      const el = qs('#ct_diag_banner', content);
      const d = data.diagnostics || {};
      const sp = data.financial_split || {};
      const unpricedTotal =
        (d.unpriced_job_parts || 0) +
        (d.unpriced_direct_issues || 0) +
        (d.unpriced_oil_issues || 0) +
        (d.unpriced_general_issues || 0) +
        (d.unpriced_tyre_battery || 0) +
        (d.unpriced_labour_lines || 0);

      const pills = [];
      if (sp.counts && sp.counts.working_unbilled > 0) {
        pills.push(`<button type="button" class="ct-diag-pill amber ct-diag-btn" id="ct_btn_jump_unbilled">⛽ ${sp.counts.working_unbilled} Working Vehicle(s) With Rs 0 Hire Bill — Check Billing →</button>`);
      }
      if ((d.service_overlap_count || 0) > 0) {
        pills.push(`<button type="button" class="ct-diag-pill amber ct-diag-btn" id="ct_btn_view_overlaps">🛠️ ${d.service_overlap_count} Potential Service / Direct-Issue Overlap${d.service_overlap_count === 1 ? '' : 's'} (${fmtRsCompact(d.service_overlap_amount || 0)}) →</button>`);
      }
      if (d.draft_hire_bills_count > 0) {
        pills.push(`<span class="ct-diag-pill amber">📝 ${d.draft_hire_bills_count.toLocaleString()} Draft Hire Bills (${fmtRsCompact(d.draft_hire_bills_amount)})</span>`);
      }
      if (d.hose_pending_count > 0) {
        pills.push(`<span class="ct-diag-pill violet">🔩 ${d.hose_pending_count} Hose Bills Pending Finance Recon</span>`);
      }
      if (d.hose_overhead_count > 0) {
        pills.push(`<span class="ct-diag-pill slate">🏭 ${d.hose_overhead_count} Shop Overhead Hoses (${fmtRs(d.hose_overhead_amount)})</span>`);
      }
      if (unpricedTotal > 0) {
        pills.push(`<span class="ct-diag-pill red">⚠️ ${unpricedTotal.toLocaleString()} Unpriced Line(s)</span>`);
      }
      if ((d.unallocated_total_maintenance || 0) > 0) {
        pills.push(`<span class="ct-diag-pill slate">📦 Unallocated Workshop Maint: ${fmtRsCompact(d.unallocated_total_maintenance)}</span>`);
      }
      const anomalies = d.date_anomalies || [];
      if (anomalies.length > 0) {
        pills.push(`<button type="button" class="ct-diag-pill red ct-diag-btn" id="ct_btn_view_anomalies">🗓️ ${anomalies.length} Quarantined Date Anomal${anomalies.length === 1 ? 'y' : 'ies'} →</button>`);
      }

      if (!pills.length) {
        el.innerHTML = '';
        return;
      }
      el.innerHTML = `<div class="ct-diag-bar">${pills.join('')}</div>`;
      const btnAnom = qs('#ct_btn_view_anomalies', el);
      if (btnAnom) btnAnom.onclick = () => openAnomaliesModal(anomalies);
      const btnOv = qs('#ct_btn_view_overlaps', el);
      if (btnOv) {
        btnOv.onclick = () => {
          const assetById = new Map((data.vehicles || []).map((v) => [Number(v.asset_id), v]));
          openServiceOverlapModal(
            d.service_overlap_warnings || [],
            d.service_overlap_count || 0,
            d.service_overlap_amount || 0,
            assetById,
            (aid) => {
              state.selectedAssetId = aid;
              state.vehiclePeriodMode = state.mode === 'yoy' ? 'year' : state.mode;
              state.vehicleSubTab = 'services';
              state.activeTab = 'vehicle';
              updateTabHighlight();
              syncUrlHash();
              renderActiveTab();
            }
          );
        };
      }
      const btnUnb = qs('#ct_btn_jump_unbilled', el);
      if (btnUnb) {
        btnUnb.onclick = () => {
          state.activityStatus = 'WORKING_UNBILLED';
          state.activeTab = 'vehicles';
          state.vehPage = 1;
          updateTabHighlight();
          renderDimensionDropdown();
          loadSummaryAndRender();
        };
      }
    }

    function renderKpiRibbon(data) {
      const el = qs('#ct_kpi_ribbon', content);
      const t = data.totals || {};
      const sp = data.financial_split || {};
      const spC = sp.counts || {};
      const idb = sp.idle_drain_breakdown || {};
      const hrb = t.hiring_breakdown || {};
      const svb = t.service_breakdown || {};
      const cmp = data.comparison && data.comparison.deltas ? data.comparison.deltas : null;
      const cmpLabel = data.comparison ? `vs ${data.comparison.period.label}` : '';

      const overallNet = sp.overall_net_excl_fuel != null ? sp.overall_net_excl_fuel : t.net_profit_excl_fuel;
      const activeNet = sp.active_fleet_net_profit != null ? sp.active_fleet_net_profit : overallNet;
      const idleDrain = sp.idle_repair_drain || 0;
      const unallocMaint = sp.unallocated_maintenance_cost || 0;
      const profitCls = overallNet >= 0 ? 'pos' : 'neg';
      const avgFuelRate = t.fuel_litres > 0 ? (t.fuel_cost / t.fuel_litres) : 0;
      const svcCost = t.service_cost || 0;
      const svcSharePct = (t.total_maintenance_cost || 0) > 0 ? ((svcCost / t.total_maintenance_cost) * 100) : 0;
      const svcCount = (t.counts && t.counts.services) || 0;
      const nonSvcMaint = (t.general_repair_cost || 0) + (t.hose_repair_cost || 0) + (t.other_maintenance_cost || 0);

      el.innerHTML = `
        <div class="card ct-kpi kpi-rev">
          <div class="ct-kpi-top">
            <span class="ct-kpi-label">1. Hiring Revenue</span>
            ${cmp ? fmtDeltaBadge(cmp.hiring_revenue_pct) : ''}
          </div>
          <div class="ct-kpi-val">${fmtRs(t.hiring_revenue)}</div>
          <div class="ct-kpi-sub">
            <b>${spC.active_earning || 0}</b> earning veh · ${hrb.bill_count || 0} bill(s)${hrb.breakdown_deductions > 0 ? ` · BD −${fmtRsCompact(hrb.breakdown_deductions)}` : ''}
          </div>
        </div>

        <div class="card ct-kpi kpi-total">
          <div class="ct-kpi-top">
            <span class="ct-kpi-label">2. Total Maintenance (Excl. Fuel)</span>
            ${cmp ? fmtDeltaBadge(cmp.total_maintenance_pct, { invertGood: true }) : ''}
          </div>
          <div class="ct-kpi-val">${fmtRs(t.total_maintenance_cost)}</div>
          <div class="ct-kpi-sub">
            Gen ${fmtRsCompact(t.general_repair_cost)} · Hose ${fmtRsCompact(t.hose_repair_cost)} · <b class="ct-svc">Svc ${fmtRsCompact(svcCost)}</b> · Oth ${fmtRsCompact(t.other_maintenance_cost)}
          </div>
        </div>

        <div class="card ct-kpi kpi-active-net ${activeNet >= 0 ? 'pos' : 'neg'}">
          <div class="ct-kpi-top">
            <span class="ct-kpi-label">3. Active Fleet Net Profit</span>
            <span class="badge ${activeNet >= 0 ? 'green' : 'red'}">${fmtPct(sp.active_margin_pct)}</span>
          </div>
          <div class="ct-kpi-val">${fmtRs(activeNet)}</div>
          <div class="ct-kpi-sub">
            Rev − Active Maint (${fmtRsCompact(sp.active_maintenance_cost || 0)}) on <b>${spC.active_earning || 0}</b> earning veh
          </div>
        </div>

        <div class="card ct-kpi kpi-net ${profitCls}">
          <div class="ct-kpi-top">
            <span class="ct-kpi-label">4. Overall Net (Excl. Fuel)</span>
            <span class="badge ${overallNet >= 0 ? 'green' : 'red'}">Margin ${fmtPct(t.profit_margin_pct)}</span>
          </div>
          <div class="ct-kpi-val">${fmtRs(overallNet)}</div>
          <div class="ct-kpi-sub">
            Active Net − Idle Drain${unallocMaint > 0 ? ` − Unalloc ${fmtRsCompact(unallocMaint)}` : ''}${cmp ? ` · Δ ${fmtRsCompact(cmp.net_profit_delta)} ${esc(cmpLabel)}` : ''}
          </div>
        </div>

        <div class="card ct-kpi kpi-drain ct-kpi-clickable" id="ct_kpi_idle_drain" title="Click to inspect all 0-Revenue Cost-Drain vehicles">
          <div class="ct-kpi-top">
            <span class="ct-kpi-label">5. Idle / Non-Hiring Maint Drain</span>
            <span class="badge ${idleDrain > 0 ? 'amber' : ''}">${spC.idle_cost_drain || 0} veh →</span>
          </div>
          <div class="ct-kpi-val">${fmtRs(idleDrain)}</div>
          <div class="ct-kpi-sub">
            Idle ${fmtRsCompact(idb.truly_idle_hiring || 0)} · Unbilled ${fmtRsCompact(idb.working_unbilled_hiring || 0)} · Support ${fmtRsCompact(idb.support_non_hiring || 0)}
          </div>
        </div>

        <div class="card ct-kpi kpi-service ct-kpi-clickable" id="ct_kpi_service_cost" title="Click to view vehicles ranked by Service Cost">
          <div class="ct-kpi-top">
            <span class="ct-kpi-label">6. 🛠️ Service Cost (Dedicated)</span>
            ${cmp && cmp.service_cost_pct != null ? fmtDeltaBadge(cmp.service_cost_pct, { invertGood: true }) : `<span class="badge">${svcSharePct.toFixed(1)}% of Maint</span>`}
          </div>
          <div class="ct-kpi-val">${fmtRs(svcCost)}</div>
          <div class="ct-kpi-sub">
            <b>${svcCount}</b> svc · Oils ${fmtRsCompact(svb.oils || 0)} · Flt ${fmtRsCompact(svb.filters || 0)}${(svb.external_vendor || 0) > 0 ? ` · Ext ${fmtRsCompact(svb.external_vendor)}` : ''}${(svb.service_job_cards || 0) > 0 ? ` · JC ${fmtRsCompact(svb.service_job_cards)}` : ''}
          </div>
        </div>

        <div class="card ct-kpi kpi-general">
          <div class="ct-kpi-top">
            <span class="ct-kpi-label">7. Repairs &amp; Other Maint</span>
            <span class="badge">${(t.total_maintenance_cost || 0) > 0 ? ((nonSvcMaint / t.total_maintenance_cost) * 100).toFixed(1) : '0.0'}%</span>
          </div>
          <div class="ct-kpi-val">${fmtRs(nonSvcMaint)}</div>
          <div class="ct-kpi-sub">
            General ${fmtRsCompact(t.general_repair_cost)} · Hose ${fmtRsCompact(t.hose_repair_cost)} · Other ${fmtRsCompact(t.other_maintenance_cost)}
          </div>
        </div>

        <div class="card ct-kpi kpi-fuel-sep">
          <div class="ct-kpi-top">
            <span class="ct-kpi-label">⛽ Separate Fuel Cost</span>
            <span class="ct-not-deducted-badge">NOT DEDUCTED</span>
          </div>
          <div class="ct-kpi-val">${fmtRs(t.fuel_cost)}</div>
          <div class="ct-kpi-sub">
            ${fmtNum(t.fuel_litres, 1)} L · Avg ${avgFuelRate > 0 ? fmtRs(avgFuelRate) + '/L' : '—'} · Tracked separately
          </div>
        </div>
      `;

      const drainCard = qs('#ct_kpi_idle_drain', el);
      if (drainCard) {
        drainCard.onclick = () => {
          state.activityStatus = 'IDLE_COST_DRAIN';
          state.activeTab = 'vehicles';
          state.vehPage = 1;
          updateTabHighlight();
          renderDimensionDropdown();
          loadSummaryAndRender();
        };
      }
      const svcCard = qs('#ct_kpi_service_cost', el);
      if (svcCard) {
        svcCard.onclick = () => {
          state.vehSortCol = 'service_cost';
          state.vehSortDir = 'desc';
          state.activeTab = 'vehicles';
          state.vehPage = 1;
          updateTabHighlight();
          syncUrlHash();
          renderActiveTab();
        };
      }
    }

    function renderCharts(data) {
      destroyChart('main');
      destroyChart('donut');
      if (typeof Chart === 'undefined') return;
      if (state.activeTab === 'vehicle' || state.activeTab === 'reports') return;

      const pal = chartPalette();
      const mainCanvas = qs('#ct_main_canvas', content);
      const donutCanvas = qs('#ct_donut_canvas', content);
      if (!mainCanvas || !donutCanvas) return;

      qsa('[data-ct-chartview]', content).forEach((b) => {
        b.classList.toggle('active', b.dataset.ctChartview === state.mainChartView);
      });

      const titleEl = qs('#ct_main_chart_title', content);
      const subEl = qs('#ct_main_chart_sub', content);

      // 1. Main Chart — EITHER 4-Pillar Maintenance vs Hiring Revenue (Excl. Fuel) OR Separate Fuel View
      let labels = [];
      let genData = [];
      let hoseData = [];
      let serviceData = [];
      let otherData = [];
      let revData = [];
      let netData = [];
      let fuelData = [];
      let fuelLitresData = [];
      let clickableMonths = null;

      if (state.mode === 'year' && (data.monthly_series || []).length) {
        clickableMonths = data.monthly_series;
        labels = data.monthly_series.map((m) => m.label);
        genData = data.monthly_series.map((m) => m.general_repair_cost);
        hoseData = data.monthly_series.map((m) => m.hose_repair_cost);
        serviceData = data.monthly_series.map((m) => m.service_cost || 0);
        otherData = data.monthly_series.map((m) => m.other_maintenance_cost);
        revData = data.monthly_series.map((m) => m.hiring_revenue);
        netData = data.monthly_series.map((m) => m.net_profit_excl_fuel);
        fuelData = data.monthly_series.map((m) => m.fuel_cost);
        fuelLitresData = data.monthly_series.map((m) => m.fuel_litres);
        titleEl.textContent = state.mainChartView === 'fuel'
          ? `12-Month Separate Fuel Cost — FY ${data.period.year} (Not Deducted)`
          : `12-Month Maintenance vs Hiring Revenue — FY ${data.period.year} (Excl. Fuel)`;
        subEl.textContent = 'Click any month bar to open that month';
      } else if (state.mode === 'yoy' && (data.yearly_series || []).length) {
        labels = data.yearly_series.map((y) => y.label);
        genData = data.yearly_series.map((y) => y.general_repair_cost);
        hoseData = data.yearly_series.map((y) => y.hose_repair_cost);
        serviceData = data.yearly_series.map((y) => y.service_cost || 0);
        otherData = data.yearly_series.map((y) => y.other_maintenance_cost);
        revData = data.yearly_series.map((y) => y.hiring_revenue);
        netData = data.yearly_series.map((y) => y.net_profit_excl_fuel);
        fuelData = data.yearly_series.map((y) => y.fuel_cost);
        fuelLitresData = data.yearly_series.map((y) => y.fuel_litres);
        titleEl.textContent = state.mainChartView === 'fuel'
          ? 'Year-over-Year Separate Fuel Expenditure (Informational)'
          : 'Year-over-Year Maintenance vs Hiring Revenue (Excl. Fuel)';
        subEl.textContent = state.mainChartView === 'fuel'
          ? 'Annual fuel spend tracked independently from Hiring Revenue'
          : 'Annual stacked maintenance (General + Hose + Service + Other), hiring revenue, and Net P/L (Excl. Fuel)';
      } else {
        const secs = (data.sections || [])
          .filter((s) => state.mainChartView === 'fuel' ? s.fuel_cost > 0 : (s.total_maintenance_cost > 0 || s.hiring_revenue > 0))
          .slice(0, 10);
        labels = secs.map((s) => s.name.length > 20 ? s.name.slice(0, 19) + '…' : s.name);
        genData = secs.map((s) => s.general_repair_cost);
        hoseData = secs.map((s) => s.hose_repair_cost);
        serviceData = secs.map((s) => s.service_cost || 0);
        otherData = secs.map((s) => s.other_maintenance_cost);
        revData = secs.map((s) => s.hiring_revenue);
        netData = secs.map((s) => s.net_profit_excl_fuel);
        fuelData = secs.map((s) => s.fuel_cost);
        fuelLitresData = secs.map((s) => s.fuel_litres);
        const dimTxt = state.groupBy === 'project' ? 'Project / Site' : 'Section';
        titleEl.textContent = state.mainChartView === 'fuel'
          ? `${dimTxt}-wise Separate Fuel Spend — ${data.period.label}`
          : `${dimTxt}-wise Maintenance vs Revenue — ${data.period.label} (Excl. Fuel)`;
        subEl.textContent = secs.length ? `Top ${secs.length} active group(s)` : 'No activity in period';
      }

      const datasets = state.mainChartView === 'fuel'
        ? [
            { label: 'Separate Fuel Cost (Rs)', data: fuelData, backgroundColor: pal.fuel, borderRadius: 4 },
          ]
        : [
            { label: 'General Repair', data: genData, backgroundColor: pal.general, stack: 'maint', borderRadius: 3 },
            { label: 'Hose Repair', data: hoseData, backgroundColor: pal.hose, stack: 'maint', borderRadius: 3 },
            { label: 'Service Cost', data: serviceData, backgroundColor: pal.service, stack: 'maint', borderRadius: 3 },
            { label: 'Other Maint', data: otherData, backgroundColor: pal.otherMaint, stack: 'maint', borderRadius: 3 },
            { label: 'Hiring Revenue', data: revData, backgroundColor: pal.revenue, stack: 'rev', borderRadius: 3 },
            {
              label: 'Net P/L (Excl. Fuel)',
              data: netData,
              type: 'line',
              borderColor: pal.netLine,
              backgroundColor: pal.netLine,
              borderWidth: 2,
              pointRadius: 3.5,
              tension: 0.2,
              yAxisID: 'y',
            },
          ];

      charts.main = new Chart(mainCanvas.getContext('2d'), {
        type: 'bar',
        data: { labels, datasets },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: 'index', intersect: false },
          onClick: (_evt, elements) => {
            if (clickableMonths && elements && elements.length) {
              const idx = elements[0].index;
              const picked = clickableMonths[idx];
              if (picked && picked.month) {
                state.mode = 'month';
                state.month = picked.month;
                renderPeriodControls();
                loadSummaryAndRender();
              }
            }
          },
          plugins: {
            legend: { position: 'bottom', labels: { color: pal.text, boxWidth: 12, font: { size: 11 } } },
            tooltip: {
              callbacks: {
                label: (ctx) => {
                  if (state.mainChartView === 'fuel') {
                    const lit = fuelLitresData[ctx.dataIndex] || 0;
                    return `${ctx.dataset.label}: ${fmtRs(ctx.parsed.y)} (${fmtNum(lit, 1)} L)`;
                  }
                  return `${ctx.dataset.label}: ${fmtRs(ctx.parsed.y)}`;
                },
              },
            },
          },
          scales: {
            x: { ticks: { color: pal.text, font: { size: 11 } }, grid: { display: false } },
            y: {
              ticks: { color: pal.text, font: { size: 11 }, callback: (v) => fmtRsCompact(v) },
              grid: { color: pal.grid },
            },
          },
        },
      });

      // 2. Maintenance Composition Doughnut (4 Maintenance Pillars Excl. Fuel + Separate Fuel Footer)
      const t = data.totals || {};
      const parts = [
        { label: 'General Repair', value: t.general_repair_cost || 0, color: pal.general },
        { label: 'Hose Repair', value: t.hose_repair_cost || 0, color: pal.hose },
        { label: 'Service Cost', value: t.service_cost || 0, color: pal.service },
        { label: 'Other Maintenance', value: t.other_maintenance_cost || 0, color: pal.otherMaint },
      ];
      const totMaint = t.total_maintenance_cost || 0;
      charts.donut = new Chart(donutCanvas.getContext('2d'), {
        type: 'doughnut',
        data: {
          labels: parts.map((p) => p.label),
          datasets: [{
            data: totMaint > 0 ? parts.map((p) => p.value) : [1],
            backgroundColor: totMaint > 0 ? parts.map((p) => p.color) : ['rgba(148,163,184,0.25)'],
            borderWidth: 0,
          }],
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          cutout: '64%',
          plugins: {
            legend: { display: false },
            tooltip: {
              enabled: totMaint > 0,
              callbacks: {
                label: (ctx) => {
                  const pct = totMaint > 0 ? ((ctx.parsed / totMaint) * 100).toFixed(1) : '0.0';
                  return `${ctx.label}: ${fmtRs(ctx.parsed)} (${pct}%)`;
                },
              },
            },
          },
        },
      });

      qs('#ct_donut_legend', content).innerHTML = parts.map((p) => {
        const pct = totMaint > 0 ? ((p.value / totMaint) * 100).toFixed(1) : '0.0';
        return `
          <div class="ct-donut-row">
            <span><span class="ct-dot" style="background:${p.color}"></span>${esc(p.label)}</span>
            <span class="mono"><b>${fmtRsCompact(p.value)}</b> <span class="muted">(${pct}%)</span></span>
          </div>
        `;
      }).join('') + `
        <div class="ct-donut-fuel-sep">
          <span>⛽ Separate Fuel <span class="muted">(Not Deducted)</span></span>
          <span class="mono"><b>${fmtRsCompact(t.fuel_cost || 0)}</b></span>
        </div>
      `;
    }

    // -----------------------------------------------------------------------
    // Tab 1: Section Summary (+ 12-Month Jan-Dec Matrix / YoY Matrix — Excl. Fuel)
    // -----------------------------------------------------------------------

    function renderSectionsTab(container, data) {
      const t = data.totals || {};
      const sp = data.financial_split || {};
      const secs = [...(data.sections || [])];

      const secMetric = (row, col) => {
        if (col === 'active_fleet_net_profit') return (row.financial_split && row.financial_split.active_fleet_net_profit) || 0;
        if (col === 'idle_repair_drain') return (row.financial_split && row.financial_split.idle_repair_drain) || 0;
        return Number(row[col]) || 0;
      };

      secs.sort((a, b) => {
        if (a.is_unallocated !== b.is_unallocated) return a.is_unallocated ? 1 : -1;
        const dir = state.secSortDir === 'asc' ? 1 : -1;
        const col = state.secSortCol;
        if (col === 'name') return dir * String(a.name).localeCompare(String(b.name));
        return dir * (secMetric(a, col) - secMetric(b, col));
      });

      const sortArrow = (col) => (state.secSortCol === col ? (state.secSortDir === 'asc' ? ' ↑' : ' ↓') : '');
      const dimLabel = state.groupBy === 'project' ? 'Project / Site' : 'Fleet Section';

      // Optional YoY Matrix when in YoY mode
      let yoyHtml = '';
      if (state.mode === 'yoy' && (data.yearly_series || []).length) {
        yoyHtml = `
          <div class="card" style="padding:0;margin-bottom:16px;overflow:hidden">
            <div class="ct-section-bar">
              <h3 style="margin:0">Year-over-Year Annual Comparison (Excl. Fuel)</h3>
              <span class="muted" style="font-size:12px">Click any year to open its 12-month breakdown · Fuel shown separately (never deducted)</span>
            </div>
            <div class="ct-table-scroll">
              <table class="table ct-table">
                <thead>
                  <tr>
                    <th>Financial Year</th>
                    <th class="num">General</th>
                    <th class="num">Hose</th>
                    <th class="num">Service</th>
                    <th class="num">Other Maint</th>
                    <th class="num">Total Maint</th>
                    <th class="num">Hiring Rev</th>
                    <th class="num">Active Net</th>
                    <th class="num">Idle Drain</th>
                    <th class="num">Overall Net (Excl. Fuel)</th>
                    <th class="num">Margin</th>
                    <th class="num ct-fuel-col-head">⛽ Fuel (Separate)</th>
                  </tr>
                </thead>
                <tbody>
                  ${data.yearly_series.map((y) => {
                    const ysp = y.financial_split || {};
                    const pCls = y.net_profit_excl_fuel >= 0 ? 'ct-pos' : 'ct-neg';
                    return `
                      <tr class="ct-row-click" data-open-year="${y.year}">
                        <td><b>${esc(y.label)}</b></td>
                        <td class="num">${fmtRs(y.general_repair_cost)}</td>
                        <td class="num">${fmtRs(y.hose_repair_cost)}</td>
                        <td class="num">${(y.service_cost || 0) > 0 ? `<span class="ct-svc">${fmtRs(y.service_cost)}</span>` : '<span class="muted">Rs 0.00</span>'}</td>
                        <td class="num">${fmtRs(y.other_maintenance_cost)}</td>
                        <td class="num"><b>${fmtRs(y.total_maintenance_cost)}</b></td>
                        <td class="num ct-rev">${fmtRs(y.hiring_revenue)}</td>
                        <td class="num ct-pos">${fmtRs(ysp.active_fleet_net_profit || 0)}</td>
                        <td class="num ${(ysp.idle_repair_drain || 0) > 0 ? 'ct-neg' : 'muted'}">${fmtRs(ysp.idle_repair_drain || 0)}</td>
                        <td class="num ${pCls}"><b>${fmtRs(y.net_profit_excl_fuel)}</b></td>
                        <td class="num">${fmtPct(y.profit_margin_pct)}</td>
                        <td class="num ct-fuel-col">${fmtRs(y.fuel_cost)}<div class="muted" style="font-size:10px">${fmtNum(y.fuel_litres, 0)} L</div></td>
                      </tr>
                    `;
                  }).join('')}
                </tbody>
              </table>
            </div>
          </div>
        `;
      }

      // Optional 12-Month Matrix when in Year mode
      let monthMatrixHtml = '';
      if (state.mode === 'year' && (data.monthly_series || []).length) {
        monthMatrixHtml = `
          <div class="card" style="padding:0;margin-top:16px;overflow:hidden">
            <div class="ct-section-bar">
              <h3 style="margin:0">12-Month Financial Series — FY ${data.period.year} (Excl. Fuel)</h3>
              <span class="muted" style="font-size:12px">Click any month row to drill into that month · Fuel tracked separately</span>
            </div>
            <div class="ct-table-scroll">
              <table class="table ct-table">
                <thead>
                  <tr>
                    <th>Month</th>
                    <th class="num">General</th>
                    <th class="num">Hose</th>
                    <th class="num">Service</th>
                    <th class="num">Other Maint</th>
                    <th class="num">Total Maint</th>
                    <th class="num">Hiring Rev</th>
                    <th class="num">Active Net</th>
                    <th class="num">Idle Drain</th>
                    <th class="num">Overall Net (Excl. Fuel)</th>
                    <th class="num">Margin</th>
                    <th class="num ct-fuel-col-head">⛽ Fuel (Separate)</th>
                  </tr>
                </thead>
                <tbody>
                  ${data.monthly_series.map((m) => {
                    const msp = m.financial_split || {};
                    const pCls = m.net_profit_excl_fuel >= 0 ? 'ct-pos' : 'ct-neg';
                    const emptyCls = (m.total_maintenance_cost === 0 && m.hiring_revenue === 0 && m.fuel_cost === 0) ? 'muted' : '';
                    return `
                      <tr class="ct-row-click ${emptyCls}" data-open-month="${m.month}">
                        <td><b>${esc(m.full_label)}</b></td>
                        <td class="num">${fmtRs(m.general_repair_cost)}</td>
                        <td class="num">${fmtRs(m.hose_repair_cost)}</td>
                        <td class="num">${(m.service_cost || 0) > 0 ? `<span class="ct-svc">${fmtRs(m.service_cost)}</span>` : '<span class="muted">Rs 0.00</span>'}</td>
                        <td class="num">${fmtRs(m.other_maintenance_cost)}</td>
                        <td class="num"><b>${fmtRs(m.total_maintenance_cost)}</b></td>
                        <td class="num ct-rev">${fmtRs(m.hiring_revenue)}</td>
                        <td class="num ct-pos">${fmtRs(msp.active_fleet_net_profit || 0)}</td>
                        <td class="num ${(msp.idle_repair_drain || 0) > 0 ? 'ct-neg' : 'muted'}">${fmtRs(msp.idle_repair_drain || 0)}</td>
                        <td class="num ${pCls}"><b>${fmtRs(m.net_profit_excl_fuel)}</b></td>
                        <td class="num">${fmtPct(m.profit_margin_pct)}</td>
                        <td class="num ct-fuel-col">${fmtRs(m.fuel_cost)}<div class="muted" style="font-size:10px">${fmtNum(m.fuel_litres, 1)} L</div></td>
                      </tr>
                    `;
                  }).join('')}
                </tbody>
                <tfoot>
                  <tr class="ct-tfoot-row">
                    <td><b>FY ${data.period.year} Total</b></td>
                    <td class="num"><b>${fmtRs(t.general_repair_cost)}</b></td>
                    <td class="num"><b>${fmtRs(t.hose_repair_cost)}</b></td>
                    <td class="num ct-svc"><b>${fmtRs(t.service_cost || 0)}</b></td>
                    <td class="num"><b>${fmtRs(t.other_maintenance_cost)}</b></td>
                    <td class="num"><b>${fmtRs(t.total_maintenance_cost)}</b></td>
                    <td class="num ct-rev"><b>${fmtRs(t.hiring_revenue)}</b></td>
                    <td class="num ct-pos"><b>${fmtRs(sp.active_fleet_net_profit || 0)}</b></td>
                    <td class="num ct-neg"><b>${fmtRs(sp.idle_repair_drain || 0)}</b></td>
                    <td class="num ${t.net_profit_excl_fuel >= 0 ? 'ct-pos' : 'ct-neg'}"><b>${fmtRs(t.net_profit_excl_fuel)}</b></td>
                    <td class="num"><b>${fmtPct(t.profit_margin_pct)}</b></td>
                    <td class="num ct-fuel-col"><b>${fmtRs(t.fuel_cost)}</b><div class="muted" style="font-size:10px">${fmtNum(t.fuel_litres, 1)} L</div></td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
        `;
      }

      container.innerHTML = `
        ${yoyHtml}
        <div class="card" style="padding:0;overflow:hidden">
          <div class="ct-section-bar">
            <h3 style="margin:0">${esc(dimLabel)}-wise Financial Summary — ${esc(data.period.label)} (Excl. Fuel)</h3>
            <span class="muted" style="font-size:12px">Click any ${esc(dimLabel.toLowerCase())} to inspect its Active &amp; Idle vehicles</span>
          </div>
          <div class="ct-table-scroll">
            <table class="table ct-table">
              <thead>
                <tr>
                  <th class="ct-sort" data-sec-sort="name">${esc(dimLabel)}${sortArrow('name')}</th>
                  <th class="num">Active / Idle</th>
                  <th class="num ct-sort" data-sec-sort="general_repair_cost">General${sortArrow('general_repair_cost')}</th>
                  <th class="num ct-sort" data-sec-sort="hose_repair_cost">Hose${sortArrow('hose_repair_cost')}</th>
                  <th class="num ct-sort" data-sec-sort="service_cost">Service${sortArrow('service_cost')}</th>
                  <th class="num ct-sort" data-sec-sort="other_maintenance_cost">Other Maint${sortArrow('other_maintenance_cost')}</th>
                  <th class="num ct-sort" data-sec-sort="total_maintenance_cost">Total Maint${sortArrow('total_maintenance_cost')}</th>
                  <th class="num ct-sort" data-sec-sort="hiring_revenue">Hiring Rev${sortArrow('hiring_revenue')}</th>
                  <th class="num ct-sort" data-sec-sort="active_fleet_net_profit">Active Net${sortArrow('active_fleet_net_profit')}</th>
                  <th class="num ct-sort" data-sec-sort="idle_repair_drain">Idle Drain${sortArrow('idle_repair_drain')}</th>
                  <th class="num ct-sort" data-sec-sort="net_profit_excl_fuel">Overall Net${sortArrow('net_profit_excl_fuel')}</th>
                  <th class="num ct-sort" data-sec-sort="profit_margin_pct">Margin${sortArrow('profit_margin_pct')}</th>
                  <th class="num ct-sort ct-fuel-col-head" data-sec-sort="fuel_cost">⛽ Fuel (Sep.)${sortArrow('fuel_cost')}</th>
                </tr>
              </thead>
              <tbody>
                ${secs.length ? secs.map((s) => {
                  const ssp = s.financial_split || {};
                  const sc = ssp.counts || {};
                  const pCls = s.net_profit_excl_fuel >= 0 ? 'ct-pos' : 'ct-neg';
                  const rowCls = s.is_unallocated ? 'ct-unalloc-row' : 'ct-row-click';
                  const drillId = state.groupBy === 'project'
                    ? (s.project_id != null ? s.project_id : s.section_id)
                    : s.section_id;
                  const isProjRow = state.groupBy === 'project' && !s.is_unallocated;
                  const curVehCnt = Number(s.current_vehicle_count || 0);
                  const histVehCnt = Number(s.transferred_out_vehicle_count || 0);
                  const siteMetaLine = isProjRow
                    ? `${curVehCnt} cur${histVehCnt > 0 ? ` · ${histVehCnt} hist` : ''}${sc.working_unbilled > 0 ? ` · <span class="ct-warn-txt">${sc.working_unbilled} unbilled</span>` : ''}`
                    : `${esc(s.code)}${sc.working_unbilled > 0 ? ` · <span class="ct-warn-txt">${sc.working_unbilled} unbilled</span>` : ''}`;
                  const emptyHistBadge = isProjRow && s.is_empty_site_currently && (s.active_vehicle_count || 0) > 0
                    ? ' <span class="ct-site-badge empty" title="0 vehicles currently assigned here; showing historical costs from transferred-out vehicles">Empty Site (Historical)</span>'
                    : '';
                  return `
                    <tr class="${rowCls}" ${!s.is_unallocated && drillId != null ? `data-drill-dim="${drillId}"` : ''}>
                      <td>
                        <b>${esc(s.name)}</b>${emptyHistBadge}
                        <div class="muted" style="font-size:11px">${siteMetaLine}</div>
                      </td>
                      <td class="num">
                        ${s.is_unallocated
                          ? '<span class="muted">Overhead</span>'
                          : `<span class="ct-pos"><b>${sc.active_earning || 0}</b></span> / <span class="${(sc.idle_cost_drain || 0) > 0 ? 'ct-neg' : 'muted'}"><b>${sc.idle_cost_drain || 0}</b></span>`}
                      </td>
                      <td class="num">${fmtRs(s.general_repair_cost)}</td>
                      <td class="num">${s.hose_repair_cost > 0 ? `<span class="ct-hose">${fmtRs(s.hose_repair_cost)}</span>` : '<span class="muted">Rs 0.00</span>'}</td>
                      <td class="num">${(s.service_cost || 0) > 0 ? `<span class="ct-svc">${fmtRs(s.service_cost)}</span>` : '<span class="muted">Rs 0.00</span>'}</td>
                      <td class="num">${fmtRs(s.other_maintenance_cost)}</td>
                      <td class="num"><b>${fmtRs(s.total_maintenance_cost)}</b></td>
                      <td class="num ct-rev">${fmtRs(s.hiring_revenue)}</td>
                      <td class="num ct-pos">${s.is_unallocated ? '<span class="muted">—</span>' : fmtRs(ssp.active_fleet_net_profit || 0)}</td>
                      <td class="num ${(ssp.idle_repair_drain || 0) > 0 ? 'ct-neg' : 'muted'}">${s.is_unallocated ? '<span class="muted">—</span>' : fmtRs(ssp.idle_repair_drain || 0)}</td>
                      <td class="num ${pCls}"><b>${fmtRs(s.net_profit_excl_fuel)}</b></td>
                      <td class="num"><span class="badge ${s.profit_margin_pct == null ? '' : (s.net_profit_excl_fuel >= 0 ? 'green' : 'red')}">${fmtPct(s.profit_margin_pct)}</span></td>
                      <td class="num ct-fuel-col">
                        ${fmtRs(s.fuel_cost)}
                        ${s.fuel_litres > 0 ? `<div class="muted" style="font-size:10px">${fmtNum(s.fuel_litres, 1)} L</div>` : ''}
                      </td>
                    </tr>
                  `;
                }).join('') : `<tr><td colspan="13" class="ct-empty-state">${data.site_context && data.site_context.project_name ? `No financial transactions recorded for <b>${esc(data.site_context.project_name)}</b> in ${esc(data.period.label)}.` : 'No data matches the current filters.'}</td></tr>`}
              </tbody>
              <tfoot>
                <tr class="ct-tfoot-row">
                  <td><b>Grand Total (Reconciled)</b></td>
                  <td class="num"><span class="ct-pos"><b>${(sp.counts && sp.counts.active_earning) || 0}</b></span> / <span class="ct-neg"><b>${(sp.counts && sp.counts.idle_cost_drain) || 0}</b></span></td>
                  <td class="num"><b>${fmtRs(t.general_repair_cost)}</b></td>
                  <td class="num ct-hose"><b>${fmtRs(t.hose_repair_cost)}</b></td>
                  <td class="num ct-svc"><b>${fmtRs(t.service_cost || 0)}</b></td>
                  <td class="num"><b>${fmtRs(t.other_maintenance_cost)}</b></td>
                  <td class="num"><b>${fmtRs(t.total_maintenance_cost)}</b></td>
                  <td class="num ct-rev"><b>${fmtRs(t.hiring_revenue)}</b></td>
                  <td class="num ct-pos"><b>${fmtRs(sp.active_fleet_net_profit || 0)}</b></td>
                  <td class="num ct-neg"><b>${fmtRs(sp.idle_repair_drain || 0)}</b></td>
                  <td class="num ${t.net_profit_excl_fuel >= 0 ? 'ct-pos' : 'ct-neg'}"><b>${fmtRs(t.net_profit_excl_fuel)}</b></td>
                  <td class="num"><b>${fmtPct(t.profit_margin_pct)}</b></td>
                  <td class="num ct-fuel-col"><b>${fmtRs(t.fuel_cost)}</b><div class="muted" style="font-size:10px">${fmtNum(t.fuel_litres, 1)} L</div></td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
        ${monthMatrixHtml}
      `;

      // Wire sorting
      qsa('[data-sec-sort]', container).forEach((th) => {
        th.onclick = () => {
          const col = th.dataset.secSort;
          if (state.secSortCol === col) state.secSortDir = state.secSortDir === 'asc' ? 'desc' : 'asc';
          else { state.secSortCol = col; state.secSortDir = col === 'name' ? 'asc' : 'desc'; }
          renderSectionsTab(container, data);
        };
      });

      // Wire section drill-down -> switches to Vehicle tab filtered by that section/project
      qsa('[data-drill-dim]', container).forEach((tr) => {
        tr.onclick = () => {
          const val = tr.dataset.drillDim;
          if (state.groupBy === 'project') {
            state.projectId = val;
            state.siteStatusFilter = 'all';
          } else {
            state.sectionId = val;
          }
          state.activeTab = 'vehicles';
          state.vehPage = 1;
          renderDimensionDropdown();
          updateTabHighlight();
          loadSummaryAndRender();
        };
      });

      // Wire month click (Year mode -> Month mode)
      qsa('[data-open-month]', container).forEach((tr) => {
        tr.onclick = () => {
          state.mode = 'month';
          state.month = Number(tr.dataset.openMonth);
          renderPeriodControls();
          loadSummaryAndRender();
        };
      });

      // Wire year click (YoY mode -> Year mode)
      qsa('[data-open-year]', container).forEach((tr) => {
        tr.onclick = () => {
          state.mode = 'year';
          state.year = Number(tr.dataset.openYear);
          renderPeriodControls();
          loadSummaryAndRender();
        };
      });
    }

    // -----------------------------------------------------------------------
    // Tab 2: Vehicle Summary (Active vs Idle Badges, Excl. Fuel, Separate Fuel, Role Edit)
    // -----------------------------------------------------------------------

    function renderVehiclesTab(container, data) {
      const rawList = [...(data.vehicles || [])];
      const editable = canEditTeardown();
      const hasSiteFilter = Boolean(state.projectId && data.site_context && !data.site_context.invalid);
      const curSiteCount = rawList.filter((v) => !v.is_transferred_out).length;
      const histSiteCount = rawList.filter((v) => v.is_transferred_out).length;

      const list = hasSiteFilter && state.siteStatusFilter !== 'all'
        ? rawList.filter((v) => (state.siteStatusFilter === 'TRANSFERRED_OUT' ? Boolean(v.is_transferred_out) : !v.is_transferred_out))
        : rawList;

      list.sort((a, b) => {
        const dir = state.vehSortDir === 'asc' ? 1 : -1;
        const col = state.vehSortCol;
        if (['code', 'section_name', 'project_name', 'operational_status'].includes(col)) {
          return dir * String(a[col] || '').localeCompare(String(b[col] || ''));
        }
        return dir * ((Number(a[col]) || 0) - (Number(b[col]) || 0));
      });

      const total = list.length;
      const totalPages = state.vehShowAll ? 1 : Math.max(1, Math.ceil(total / state.vehPageSize));
      if (state.vehPage > totalPages) state.vehPage = totalPages;
      const start = state.vehShowAll ? 0 : (state.vehPage - 1) * state.vehPageSize;
      const pageRows = state.vehShowAll ? list : list.slice(start, start + state.vehPageSize);
      const sortArrow = (col) => (state.vehSortCol === col ? (state.vehSortDir === 'asc' ? ' ↑' : ' ↓') : '');

      const statusFilterLabel = state.activityStatus && state.activityStatus !== 'all'
        ? ` · Filter: ${state.activityStatus.replace(/_/g, ' ')}`
        : '';
      const siteScopeName = data.site_context && data.site_context.project_name ? data.site_context.project_name : '';

      const siteSplitBarHtml = hasSiteFilter ? `
        <div class="ct-site-split-strip">
          <span class="ct-lbl" style="margin-right:4px">Site Assignment (${esc(siteScopeName)}):</span>
          <button type="button" class="ct-act-pill ${state.siteStatusFilter === 'all' ? 'active' : ''}" data-ct-sitest="all">
            All at Site (${rawList.length})
          </button>
          <button type="button" class="ct-act-pill ok ${state.siteStatusFilter === 'CURRENT' ? 'active' : ''}" data-ct-sitest="CURRENT">
            📍 Current at Site (${curSiteCount})
          </button>
          <button type="button" class="ct-act-pill warn ${state.siteStatusFilter === 'TRANSFERRED_OUT' ? 'active' : ''}" data-ct-sitest="TRANSFERRED_OUT">
            ↗ Transferred Out / Historical (${histSiteCount})
          </button>
        </div>
      ` : '';

      const emptyMsgHtml = data.site_context && data.site_context.invalid
        ? `Invalid site filter — explicit <b>0</b> vehicles returned.`
        : (siteScopeName
          ? `No matching vehicles with recorded transactions at <b>${esc(siteScopeName)}</b> for <b>${esc(data.period.label)}</b>.`
          : 'No vehicles match the active filters.');

      container.innerHTML = `
        <div class="card" style="padding:0;overflow:hidden">
          <div class="ct-section-bar">
            <h3 style="margin:0">Vehicle-wise Financial Summary${siteScopeName ? ` — ${esc(siteScopeName)}` : ''} — ${esc(data.period.label)} (${total.toLocaleString()} vehicle${total === 1 ? '' : 's'}${esc(statusFilterLabel)})</h3>
            <span class="muted" style="font-size:12px">Net P/L strictly excludes Fuel · Click any vehicle for full itemized teardown</span>
          </div>
          ${siteSplitBarHtml}
          <div class="ct-table-scroll">
            <table class="table ct-table">
              <thead>
                <tr>
                  <th class="ct-sort" data-veh-sort="code">Vehicle${sortArrow('code')}</th>
                  <th class="ct-sort" data-veh-sort="operational_status">Status / Role${sortArrow('operational_status')}</th>
                  <th class="ct-sort" data-veh-sort="section_name">Section / Site Status${sortArrow('section_name')}</th>
                  <th class="num ct-sort" data-veh-sort="general_repair_cost">General${sortArrow('general_repair_cost')}</th>
                  <th class="num ct-sort" data-veh-sort="hose_repair_cost">Hose${sortArrow('hose_repair_cost')}</th>
                  <th class="num ct-sort" data-veh-sort="service_cost">Service${sortArrow('service_cost')}</th>
                  <th class="num ct-sort" data-veh-sort="other_maintenance_cost">Other Maint${sortArrow('other_maintenance_cost')}</th>
                  <th class="num ct-sort" data-veh-sort="total_maintenance_cost">Total Maint${sortArrow('total_maintenance_cost')}</th>
                  <th class="num ct-sort" data-veh-sort="hiring_revenue">Hiring Rev${sortArrow('hiring_revenue')}</th>
                  <th class="num ct-sort" data-veh-sort="net_profit_excl_fuel">Net (Excl. Fuel)${sortArrow('net_profit_excl_fuel')}</th>
                  <th class="num ct-sort ct-fuel-col-head" data-veh-sort="fuel_cost">⛽ Fuel (Sep.)${sortArrow('fuel_cost')}</th>
                  <th style="text-align:center">Action</th>
                </tr>
              </thead>
              <tbody>
                ${pageRows.length ? pageRows.map((v) => {
                  const pCls = v.net_profit_excl_fuel >= 0 ? 'ct-pos' : 'ct-neg';
                  const rowCls = v.operational_status === 'IDLE_COST_DRAIN'
                    ? 'ct-idle-drain-row'
                    : (v.operational_status === 'WORKING_UNBILLED'
                      ? 'ct-unbilled-row'
                      : (v.is_transferred_out ? 'ct-transferred-row' : ''));
                  const subIdent = [v.registration && v.registration !== v.code ? v.registration : '', v.type || ''].filter(Boolean).join(' · ');
                  const ws = v.working_signals || {};
                  const svcCnt = (v.counts && v.counts.services) || 0;
                  let siteSubHtml = `<div class="muted" style="font-size:11px;margin-top:2px">${esc(v.project_name || 'Unassigned Site')}</div>`;
                  if (hasSiteFilter) {
                    if (v.is_transferred_out) {
                      siteSubHtml = `
                        <div style="margin-top:3px"><span class="ct-site-badge transferred">↗ Transferred Out / Historical</span></div>
                        <div class="muted" style="font-size:10.5px;margin-top:2px">Now at: <b>${esc(v.current_project_name || 'Unassigned')}</b></div>
                      `;
                    } else {
                      siteSubHtml = `<div style="margin-top:3px"><span class="ct-site-badge current">📍 Current at Site</span></div>`;
                    }
                  } else if (v.multi_site_in_period && Array.isArray(v.sites_visited) && v.sites_visited.length > 1) {
                    const siteNamesTip = v.sites_visited.map((sv) => sv.project_name || `Site #${sv.project_id}`).join(', ');
                    siteSubHtml = `
                      <div class="muted" style="font-size:11px;margin-top:2px">
                        ${esc(v.current_project_name || v.project_name || 'Unassigned Site')}
                        <span class="ct-site-badge multisite" style="margin-left:4px" title="Transactions across: ${esc(siteNamesTip)}">🔀 ${v.sites_visited.length} Sites</span>
                      </div>
                    `;
                  }
                  return `
                    <tr class="${rowCls}">
                      <td>
                        <button type="button" class="ct-link-btn" data-open-veh="${v.asset_id}"><b>${esc(v.code || '#' + v.asset_id)}</b></button>
                        ${subIdent ? `<div class="muted" style="font-size:11px">${esc(subIdent)}</div>` : ''}
                      </td>
                      <td>
                        <div>${renderOperationalStatusBadge(v)}</div>
                        <div style="margin-top:3px;display:flex;gap:4px;align-items:center;flex-wrap:wrap">
                          ${renderFleetRoleBadge(v.fleet_role)}
                          ${v.ownership === 'HIRED' ? '<span class="badge amber">HIRED</span>' : ''}
                        </div>
                      </td>
                      <td>
                        <span class="badge">${esc(v.section_name || 'Unclassified')}</span>
                        ${siteSubHtml}
                      </td>
                      <td class="num">${fmtRs(v.general_repair_cost)}</td>
                      <td class="num">${v.hose_repair_cost > 0 ? `<span class="ct-hose">${fmtRs(v.hose_repair_cost)}</span>` : '<span class="muted">Rs 0.00</span>'}</td>
                      <td class="num">
                        ${(v.service_cost || 0) > 0 ? `<span class="ct-svc">${fmtRs(v.service_cost)}</span>` : '<span class="muted">Rs 0.00</span>'}
                        ${svcCnt > 0 ? `<div class="muted" style="font-size:10px">${svcCnt} svc</div>` : ''}
                      </td>
                      <td class="num">${fmtRs(v.other_maintenance_cost)}</td>
                      <td class="num"><b>${fmtRs(v.total_maintenance_cost)}</b></td>
                      <td class="num ct-rev">${v.hiring_revenue > 0 ? fmtRs(v.hiring_revenue) : '<span class="muted">Rs 0.00</span>'}</td>
                      <td class="num ${pCls}">
                        <b>${fmtRs(v.net_profit_excl_fuel)}</b>
                        ${v.profit_margin_pct != null ? `<div class="muted" style="font-size:10px">${fmtPct(v.profit_margin_pct)}</div>` : ''}
                      </td>
                      <td class="num ct-fuel-col">
                        ${fmtRs(v.fuel_cost)}
                        ${v.fuel_litres > 0 ? `<div class="muted" style="font-size:10px">${fmtNum(v.fuel_litres, 1)} L${ws.fuel_slips ? ` · ${ws.fuel_slips}x` : ''}</div>` : ''}
                      </td>
                      <td style="text-align:center;white-space:nowrap">
                        <button type="button" class="btn sm" data-open-veh="${v.asset_id}">🔍 Inspect</button>
                        ${editable ? `<button type="button" class="btn sm" data-reassign-veh="${v.asset_id}" title="Edit Section &amp; Fleet Role">🏷️</button>` : ''}
                      </td>
                    </tr>
                  `;
                }).join('') : `<tr><td colspan="12" class="ct-empty-state">${emptyMsgHtml}</td></tr>`}
              </tbody>
            </table>
          </div>
          <div class="ct-pager">
            <div class="muted" style="font-size:12px">
              ${total ? `Showing <b>${(start + 1).toLocaleString()}–${Math.min(start + pageRows.length, total).toLocaleString()}</b> of <b>${total.toLocaleString()}</b>` : '0 vehicles'}
            </div>
            <div style="display:flex;gap:6px;align-items:center">
              <button type="button" class="btn sm" id="ct_veh_prev" ${state.vehShowAll || state.vehPage <= 1 ? 'disabled' : ''}>◀ Prev</button>
              <span class="muted" style="font-size:12px">Page <b>${state.vehPage}</b> / <b>${totalPages}</b></span>
              <button type="button" class="btn sm" id="ct_veh_next" ${state.vehShowAll || state.vehPage >= totalPages ? 'disabled' : ''}>Next ▶</button>
              <button type="button" class="btn sm" id="ct_veh_toggle_all">${state.vehShowAll ? `Paginate (${state.vehPageSize})` : 'Show All'}</button>
            </div>
          </div>
        </div>
      `;

      qsa('[data-ct-sitest]', container).forEach((btn) => {
        btn.onclick = () => {
          state.siteStatusFilter = btn.dataset.ctSitest;
          state.vehPage = 1;
          renderVehiclesTab(container, data);
        };
      });

      qsa('[data-veh-sort]', container).forEach((th) => {
        th.onclick = () => {
          const col = th.dataset.vehSort;
          if (state.vehSortCol === col) state.vehSortDir = state.vehSortDir === 'asc' ? 'desc' : 'asc';
          else { state.vehSortCol = col; state.vehSortDir = ['code', 'section_name', 'project_name', 'operational_status'].includes(col) ? 'asc' : 'desc'; }
          state.vehPage = 1;
          renderVehiclesTab(container, data);
        };
      });

      qsa('[data-open-veh]', container).forEach((btn) => {
        btn.onclick = () => {
          state.selectedAssetId = Number(btn.dataset.openVeh);
          state.vehiclePeriodMode = state.mode === 'yoy' ? 'year' : state.mode;
          state.activeTab = 'vehicle';
          updateTabHighlight();
          syncUrlHash();
          loadVehicleDetail(qs('#ct_tab_body', content));
        };
      });

      qsa('[data-reassign-veh]', container).forEach((btn) => {
        btn.onclick = () => {
          const aid = Number(btn.dataset.reassignVeh);
          const veh = list.find((x) => x.asset_id === aid);
          if (veh) {
            openAssignSectionModal(veh, state.meta.sections || [], async () => {
              state.meta = await api('/reports/teardown/periods');
              renderDimensionDropdown();
              loadSummaryAndRender();
            });
          }
        };
      });

      const prevBtn = qs('#ct_veh_prev', container);
      if (prevBtn) prevBtn.onclick = () => { if (state.vehPage > 1) { state.vehPage--; renderVehiclesTab(container, data); } };
      const nextBtn = qs('#ct_veh_next', container);
      if (nextBtn) nextBtn.onclick = () => { if (state.vehPage < totalPages) { state.vehPage++; renderVehiclesTab(container, data); } };
      const allBtn = qs('#ct_veh_toggle_all', container);
      if (allBtn) allBtn.onclick = () => { state.vehShowAll = !state.vehShowAll; state.vehPage = 1; renderVehiclesTab(container, data); };
    }

    // -----------------------------------------------------------------------
    // Tab 3: Single-Vehicle Deep Teardown (All 5 Streams + Itemized Ledgers)
    // -----------------------------------------------------------------------

    async function loadVehicleDetail(container) {
      destroyChart('vehicleTrend');
      const vehiclesPool = (state.summary && state.summary.vehicles) || [];
      if (!state.selectedAssetId && vehiclesPool.length) {
        state.selectedAssetId = vehiclesPool[0].asset_id;
      }

      if (!state.selectedAssetId) {
        container.innerHTML = `
          <div class="card" style="padding:28px;text-align:center">
            <div style="font-size:28px;margin-bottom:8px">🔍</div>
            <h3 style="margin:0 0 6px">Select a Vehicle to Inspect</h3>
            <p class="muted" style="margin:0 0 14px">Pick any vehicle from the Vehicle Summary tab to view its itemized General Repairs, Hose Repairs, Fuel, and Hiring Revenue.</p>
            <button type="button" class="btn primary sm" id="ct_back_to_vehs">Open Vehicle Summary</button>
          </div>
        `;
        qs('#ct_back_to_vehs', container).onclick = () => {
          state.activeTab = 'vehicles';
          updateTabHighlight();
          syncUrlHash();
          renderActiveTab();
        };
        return;
      }

      container.innerHTML = `<div class="card muted" style="padding:26px;text-align:center">Loading itemized vehicle teardown...</div>`;

      const p = new URLSearchParams();
      const vMode = state.vehiclePeriodMode || (state.mode === 'yoy' ? 'year' : state.mode);
      p.set('mode', vMode);
      if (vMode === 'month') {
        p.set('year', String(state.year));
        p.set('month', String(state.month));
      } else if (vMode === 'year') {
        p.set('year', String(state.year));
      } else if (vMode === 'custom') {
        p.set('from', state.from);
        p.set('to', state.to);
      }
      p.set('include_draft_bills', state.includeDraftBills ? '1' : '0');
      p.set('revenue_basis', state.revenueBasis);
      p.set('hose_basis', state.hoseBasis);
      p.set('pending_hose_basis', state.pendingHoseBasis);
      p.set('include_services', state.includeServices ? '1' : '0');
      p.set('include_tyre_battery', state.includeTyreBattery ? '1' : '0');
      p.set('include_driver_wages', state.includeDriverWages ? '1' : '0');
      p.set('working_fuel_litres', String(state.workingFuelLitres));
      p.set('working_fuel_slips', String(state.workingFuelSlips));
      if (state.projectId && state.vehicleSiteScope === 'site') {
        p.set('project_id', String(state.projectId));
      }

      let vd;
      try {
        vd = await api(`/reports/teardown/vehicle/${state.selectedAssetId}?${p.toString()}`);
      } catch (err) {
        container.innerHTML = `<div class="card err">Failed to load vehicle teardown: ${esc(err.message)}</div>`;
        return;
      }
      state.vehicleData = vd;
      renderVehicleDetailBody(container, vd, vehiclesPool, vMode);
    }

    function renderVehicleDetailBody(container, vd, vehiclesPool, vMode) {
      const a = vd.asset || {};
      const s = vd.summary || {};
      const cls = vd.classification || {};
      const ws = cls.working_signals || {};
      const gb = s.general_breakdown || {};
      const sb = s.service_breakdown || {};
      const ob = s.other_maintenance_breakdown || {};
      const vDiag = vd.diagnostics || {};
      const items = vd.items || {};
      const gr = items.general_repairs || {};
      const svcRecords = items.service_records || [];
      const om = items.other_maintenance || {};
      const hose = items.hose_repairs || [];
      const fuel = items.fuel_logs || [];
      const hire = items.hiring_revenue || [];

      const pickerOptions = vehiclesPool.length
        ? vehiclesPool.map((v) => `<option value="${v.asset_id}" ${Number(v.asset_id) === Number(a.id) ? 'selected' : ''}>${esc(v.code)}${v.registration && v.registration !== v.code ? ' · ' + esc(v.registration) : ''} (${esc(v.section_name)})</option>`).join('')
        : `<option value="${a.id}" selected>${esc(a.code)}</option>`;

      // Maintenance Composition bar breakdown (4 Maintenance Pillars, Excl. Fuel)
      const maintBuckets = [
        ['Job Labour (General)', gb.job_labour],
        ['Job Parts / Spares (General)', gb.job_parts],
        ['Job Oil & Lube (General)', gb.job_oil],
        ['Direct Store Issues (General)', gb.direct_issues],
        ['Direct Oil Issues (General)', gb.direct_oil],
        ['Hydraulic Hose Shop (Hose)', s.hose_repair_cost],
        ['Service Oils & Lubricants (Service)', sb.oils],
        ['Service Filters (Service)', sb.filters],
        ['Service Parts & Consumables (Service)', sb.parts_consumables],
        ['Service Labour & Sundry (Service)', sb.labour_sundry],
        ['External Vendor Services (Service)', sb.external_vendor],
        ['Service Job Cards (Service)', sb.service_job_cards],
        ['Service Total Fallback (Service)', sb.fallback_grand],
        ['Tyre & Battery (Other)', ob.tyre_battery],
        ['Direct General Items (Other)', ob.direct_general],
        ['Job General / Other (Other)', (ob.job_general || 0) + (ob.job_other || 0)],
        ['External / CCOM Outsourcing (Other)', (ob.job_external || 0) + (ob.ccom_outsourcing || 0)],
        ['Vehicle Other / Driver Costs (Other)', ob.driver_other],
      ].filter(([, val]) => Math.abs(Number(val) || 0) > 0.005);

      const maintTotal = s.total_maintenance_cost || 0;
      const maintBarsHtml = maintBuckets.length
        ? maintBuckets.map(([lbl, val]) => {
            const pct = maintTotal > 0 ? Math.min(100, Math.max(0, (Number(val) / maintTotal) * 100)) : 0;
            return `
              <div class="cost-line"><span>${esc(lbl)}</span><span class="mono">${fmtRs(val)} · ${pct.toFixed(1)}%</span></div>
              <div class="bar-track"><div class="bar" style="width:${pct}%"></div></div>
            `;
          }).join('')
        : '<div class="muted" style="font-size:12.5px">No maintenance expenses in this period.</div>';

      const omTb = om.tyre_battery || gr.tyre_battery || [];
      const omDirectGen = om.direct_general || gr.direct_general || [];
      const omCcom = om.ccom_outsourcing || gr.ccom_outsourcing || [];
      const omDriverOther = om.driver_other_costs || gr.driver_other_costs || [];
      const omJobOther = om.job_other_cards || [];

      const subTabCount = {
        general: (gr.job_cards || []).length + (gr.direct_issues || []).length + (gr.direct_oil || []).length,
        hose: hose.length,
        services: svcRecords.length,
        other: omTb.length + omDirectGen.length + omCcom.length + omDriverOther.length + omJobOther.length,
        hire: hire.length,
        fuel: fuel.length,
      };

      const editable = canEditTeardown();
      const vOverlaps = vDiag.service_overlap_warnings || [];
      const siteBreakdown = vd.site_breakdown || [];
      const activeSiteSliceId = (state.projectId && state.vehicleSiteScope === 'site') ? String(state.projectId) : '';
      const selectedSiteMeta = state.projectId
        ? ((state.meta && state.meta.projects) || []).find((pr) => String(pr.id) === String(state.projectId))
        : null;
      const selectedSiteLabel = a.selected_project_name || (selectedSiteMeta && selectedSiteMeta.name) || (state.projectId ? `Site #${state.projectId}` : '');

      const siteBreakdownHtml = siteBreakdown.length ? `
        <div class="card ct-site-breakdown-card">
          <div class="ct-section-bar">
            <h3 style="margin:0">📍 Site-by-Site Cost &amp; Revenue Attribution (${siteBreakdown.length} site${siteBreakdown.length === 1 ? '' : 's'})</h3>
            <span class="muted" style="font-size:11.5px">${activeSiteSliceId ? `Currently sliced to <b>${esc(selectedSiteLabel)}</b>` : 'Click any site to slice this vehicle strictly to that site'}</span>
          </div>
          <div class="ct-table-scroll">
            <table class="table ct-table">
              <thead>
                <tr>
                  <th>Project / Site</th>
                  <th>Assignment</th>
                  <th class="num">General</th>
                  <th class="num">Hose</th>
                  <th class="num">Service</th>
                  <th class="num">Other</th>
                  <th class="num">Total Maint</th>
                  <th class="num">Hiring Rev</th>
                  <th class="num">Net (Excl. Fuel)</th>
                  <th class="num ct-fuel-col-head">⛽ Fuel (Sep.)</th>
                </tr>
              </thead>
              <tbody>
                ${siteBreakdown.map((sbRow) => {
                  const isCur = Number(sbRow.project_id || 0) > 0 && Number(sbRow.project_id) === Number(a.current_project_id || 0);
                  const isSliced = activeSiteSliceId && String(sbRow.project_id || '') === activeSiteSliceId;
                  return `
                    <tr class="${sbRow.project_id ? 'ct-row-click' : ''}" ${sbRow.project_id ? `data-vd-pick-site="${sbRow.project_id}"` : ''}>
                      <td>
                        <b>${esc(sbRow.project_name || 'Unassigned / General')}</b>
                        ${isSliced ? ' <span class="badge blue">Viewing</span>' : ''}
                      </td>
                      <td>${sbRow.project_id ? (isCur ? '<span class="ct-site-badge current">📍 Current</span>' : '<span class="ct-site-badge transferred">↗ Historical</span>') : '<span class="muted">—</span>'}</td>
                      <td class="num">${fmtRs(sbRow.general_repair_cost)}</td>
                      <td class="num">${fmtRs(sbRow.hose_repair_cost)}</td>
                      <td class="num">${(sbRow.service_cost || 0) > 0 ? `<span class="ct-svc">${fmtRs(sbRow.service_cost)}</span>` : '<span class="muted">Rs 0.00</span>'}</td>
                      <td class="num">${fmtRs(sbRow.other_maintenance_cost)}</td>
                      <td class="num"><b>${fmtRs(sbRow.total_maintenance_cost)}</b></td>
                      <td class="num ct-rev">${fmtRs(sbRow.hiring_revenue)}</td>
                      <td class="num ${sbRow.net_profit_excl_fuel >= 0 ? 'ct-pos' : 'ct-neg'}"><b>${fmtRs(sbRow.net_profit_excl_fuel)}</b></td>
                      <td class="num ct-fuel-col">${fmtRs(sbRow.fuel_cost)}${sbRow.fuel_litres > 0 ? `<div class="muted" style="font-size:10px">${fmtNum(sbRow.fuel_litres, 1)} L</div>` : ''}</td>
                    </tr>
                  `;
                }).join('')}
              </tbody>
            </table>
          </div>
        </div>
      ` : '';

      container.innerHTML = `
        <!-- Vehicle Picker & Scope Toolbar -->
        <div class="card ct-veh-toolbar">
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <button type="button" class="btn sm" id="ct_vd_back">← All Vehicles</button>
            <select id="ct_vd_picker" class="input sm" style="min-width:250px">${pickerOptions}</select>
            <div class="ct-mode-pills">
              <button type="button" class="ct-pill sm ${vMode === 'month' ? 'active' : ''}" data-vd-mode="month">Month</button>
              <button type="button" class="ct-pill sm ${vMode === 'year' ? 'active' : ''}" data-vd-mode="year">FY ${state.year}</button>
              <button type="button" class="ct-pill sm ${vMode === 'lifetime' ? 'active' : ''}" data-vd-mode="lifetime">Lifetime</button>
            </div>
            ${state.projectId ? `
              <div class="ct-mode-pills" title="Toggle between transactions at this site only vs all sites">
                <button type="button" class="ct-pill sm ${state.vehicleSiteScope === 'site' ? 'active' : ''}" data-vd-sitescope="site">📍 ${esc(selectedSiteLabel.slice(0, 22))}</button>
                <button type="button" class="ct-pill sm ${state.vehicleSiteScope === 'all' ? 'active' : ''}" data-vd-sitescope="all">🌐 All Sites</button>
              </div>
            ` : ''}
          </div>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <a class="btn sm" href="#/services/new?asset_id=${a.id}">🛠️ + Log Service</a>
            ${editable ? '<button type="button" class="btn sm" id="ct_vd_btn_edit_role">🏷️ Section / Role</button>' : ''}
            <a class="btn sm" href="#/assets/${a.id}">🚜 Asset 360</a>
            <button type="button" class="btn sm" id="ct_vd_btn_print_final">🖨️ Final Print</button>
            <button type="button" class="btn sm primary" id="ct_vd_btn_xlsx_final">📥 Vehicle Excel</button>
            <a class="btn sm" href="/api/reports/teardown/asset/${a.id}/print.html" target="_blank" rel="noreferrer">Legacy Print</a>
          </div>
        </div>

        ${(vDiag.service_overlap_count || 0) > 0 ? `
          <div class="ct-overlap-banner">
            <div>
              <b>⚠️ Potential Service / Direct-Issue Overlap (${vDiag.service_overlap_count}):</b>
              ${fmtRs(vDiag.service_overlap_amount || 0)} in unlinked direct oil/filter store issues occurred within &plusmn;2 days of a service on <b>${esc(a.code)}</b>.
              ${vOverlaps[0] ? `<span class="muted">e.g. ${esc(vOverlaps[0].description)} (${esc(vOverlaps[0].date)}) near ${esc(vOverlaps[0].nearby_service_no)} (${esc(vOverlaps[0].nearby_service_date)})</span>` : ''}
            </div>
            <button type="button" class="btn sm" id="ct_vd_btn_overlaps">Inspect Overlaps →</button>
          </div>
        ` : ''}

        <!-- Vehicle Identity Banner -->
        <div class="card ct-veh-identity">
          <div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              <h2 style="margin:0;font-size:20px">${esc(a.code)}</h2>
              ${a.registration && a.registration !== a.code ? `<span class="badge">${esc(a.registration)}</span>` : ''}
              ${renderOperationalStatusBadge(cls)}
              ${renderFleetRoleBadge(a.fleet_role)}
              <span class="badge blue">${esc(a.section_name || 'Unclassified')}</span>
              ${a.is_transferred_out
                ? `<span class="ct-site-badge transferred">↗ Transferred Out from ${esc(a.selected_project_name || selectedSiteLabel)}</span><span class="badge">Now at: ${esc(a.current_project_name || 'Unassigned')}</span>`
                : (a.selected_project_name
                  ? `<span class="ct-site-badge current">📍 Current at ${esc(a.selected_project_name)}</span>`
                  : `<span class="badge">${esc(a.current_project_name || a.project_name || 'Unassigned Site')}</span>`)}
              ${a.ownership === 'HIRED' ? '<span class="badge amber">HIRED</span>' : ''}
            </div>
            <div class="muted" style="font-size:12.5px;margin-top:5px">
              ${esc([a.brand, a.type, a.asset_class].filter(Boolean).join(' · '))} · Period: <b>${esc(vd.period.label)}</b>
              ${activeSiteSliceId ? ` · Scope: <b>${esc(selectedSiteLabel)} (Site-Strict)</b>` : ''}
              ${cls.possible_missed_billing ? ` · <span class="ct-warn-txt"><b>Check Missed Billing:</b> ${ws.fuel_slips || 0} fuel slip(s), ${fmtNum(ws.fuel_litres, 1)} L${ws.meter_delta > 0 ? `, meter +${fmtNum(ws.meter_delta, 1)}` : ''} with Rs 0 hire bill</span>` : ''}
            </div>
          </div>
          <div style="text-align:right">
            <div class="muted" style="font-size:11px;font-weight:700;text-transform:uppercase">Net Profit / Loss (Excl. Fuel)</div>
            <div class="${s.net_profit_excl_fuel >= 0 ? 'ct-pos' : 'ct-neg'}" style="font-size:22px;font-weight:800">${fmtRs(s.net_profit_excl_fuel)}</div>
            <div class="muted" style="font-size:11.5px">Margin ${fmtPct(s.profit_margin_pct)}</div>
          </div>
        </div>

        ${siteBreakdownHtml}

        <!-- Vehicle 8-KPI Strip (4 Maintenance Pillars + Totals + Separate Fuel) -->
        <div class="ct-kpi-grid" style="margin-bottom:14px">
          <div class="card ct-kpi kpi-general"><div class="ct-kpi-label">1. General Repair</div><div class="ct-kpi-val">${fmtRs(s.general_repair_cost)}</div><div class="ct-kpi-sub">${subTabCount.general} record(s)</div></div>
          <div class="card ct-kpi kpi-hose"><div class="ct-kpi-label">2. Hose Repair</div><div class="ct-kpi-val">${fmtRs(s.hose_repair_cost)}</div><div class="ct-kpi-sub">${hose.length} invoice(s)</div></div>
          <div class="card ct-kpi kpi-service"><div class="ct-kpi-label">3. 🛠️ Service Cost</div><div class="ct-kpi-val">${fmtRs(s.service_cost || 0)}</div><div class="ct-kpi-sub">${svcRecords.length} service(s) · Oils ${fmtRsCompact(sb.oils || 0)} · Flt ${fmtRsCompact(sb.filters || 0)}</div></div>
          <div class="card ct-kpi kpi-other"><div class="ct-kpi-label">4. Other Maintenance</div><div class="ct-kpi-val">${fmtRs(s.other_maintenance_cost)}</div><div class="ct-kpi-sub">${subTabCount.other} record(s)</div></div>
          <div class="card ct-kpi kpi-total"><div class="ct-kpi-label">Total Maint (Excl. Fuel)</div><div class="ct-kpi-val">${fmtRs(s.total_maintenance_cost)}</div><div class="ct-kpi-sub">Gen + Hose + Service + Other</div></div>
          <div class="card ct-kpi kpi-rev"><div class="ct-kpi-label">Hiring Revenue</div><div class="ct-kpi-val">${fmtRs(s.hiring_revenue)}</div><div class="ct-kpi-sub">${hire.length} bill(s)</div></div>
          <div class="card ct-kpi kpi-net ${s.net_profit_excl_fuel >= 0 ? 'pos' : 'neg'}"><div class="ct-kpi-label">Net P/L (Excl. Fuel)</div><div class="ct-kpi-val">${fmtRs(s.net_profit_excl_fuel)}</div><div class="ct-kpi-sub">Margin ${fmtPct(s.profit_margin_pct)}</div></div>
          <div class="card ct-kpi kpi-fuel-sep">
            <div class="ct-kpi-top"><span class="ct-kpi-label">⛽ Separate Fuel</span><span class="ct-not-deducted-badge">NOT DEDUCTED</span></div>
            <div class="ct-kpi-val">${fmtRs(s.fuel_cost)}</div>
            <div class="ct-kpi-sub">${fmtNum(s.fuel_litres, 1)} L · ${fuel.length} slip(s)${ws.meter_delta > 0 ? ` · Δ+${fmtNum(ws.meter_delta, 0)}` : ''}</div>
          </div>
        </div>

        <!-- Vehicle Trend Chart (Excl. Fuel) + Maintenance Composition -->
        <div class="ct-charts-grid" style="margin-bottom:16px">
          <div class="card ct-chart-card">
            <div class="ct-card-head"><h3 style="margin:0">Monthly Maintenance vs Hiring Revenue — ${esc(a.code)} (Excl. Fuel)</h3></div>
            <div class="ct-chart-wrap"><canvas id="ct_veh_trend_canvas"></canvas></div>
          </div>
          <div class="card ct-chart-card">
            <div class="ct-card-head"><h3 style="margin:0">Maintenance Cost Composition (Excl. Fuel)</h3></div>
            <div style="overflow-y:auto;max-height:260px">${maintBarsHtml}</div>
          </div>
        </div>

        <!-- 6 Itemized Stream Sub-Tabs -->
        <div class="ct-tabs" style="margin-bottom:12px">
          <button type="button" class="ct-tab ${state.vehicleSubTab === 'general' ? 'active' : ''}" data-vd-sub="general">🔧 General Repairs (${subTabCount.general})</button>
          <button type="button" class="ct-tab ${state.vehicleSubTab === 'hose' ? 'active' : ''}" data-vd-sub="hose">🔩 Hose Repairs (${subTabCount.hose})</button>
          <button type="button" class="ct-tab ${state.vehicleSubTab === 'services' ? 'active' : ''}" data-vd-sub="services">🛠️ Service Records (${subTabCount.services})</button>
          <button type="button" class="ct-tab ${state.vehicleSubTab === 'other' ? 'active' : ''}" data-vd-sub="other">📦 Other Maintenance (${subTabCount.other})</button>
          <button type="button" class="ct-tab ${state.vehicleSubTab === 'hire' ? 'active' : ''}" data-vd-sub="hire">💵 Hiring Revenue (${subTabCount.hire})</button>
          <button type="button" class="ct-tab ${state.vehicleSubTab === 'fuel' ? 'active' : ''}" data-vd-sub="fuel">⛽ Separate Fuel Log (${subTabCount.fuel})</button>
        </div>
        <div id="ct_vd_ledger"></div>
      `;

      // Render Vehicle Monthly Trend Chart (4 Maintenance Pillars, Strictly Excl. Fuel)
      const vCanvas = qs('#ct_veh_trend_canvas', container);
      if (vCanvas && typeof Chart !== 'undefined' && (vd.monthly_series || []).length) {
        const pal = chartPalette();
        const ms = vd.monthly_series;
        charts.vehicleTrend = new Chart(vCanvas.getContext('2d'), {
          type: 'bar',
          data: {
            labels: ms.map((m) => m.label),
            datasets: [
              { label: 'General', data: ms.map((m) => m.general_repair_cost), backgroundColor: pal.general, stack: 'maint' },
              { label: 'Hose', data: ms.map((m) => m.hose_repair_cost), backgroundColor: pal.hose, stack: 'maint' },
              { label: 'Service', data: ms.map((m) => m.service_cost || 0), backgroundColor: pal.service, stack: 'maint' },
              { label: 'Other Maint', data: ms.map((m) => m.other_maintenance_cost), backgroundColor: pal.otherMaint, stack: 'maint' },
              { label: 'Hiring Rev', data: ms.map((m) => m.hiring_revenue), backgroundColor: pal.revenue, stack: 'rev' },
              { label: 'Net P/L (Excl. Fuel)', data: ms.map((m) => m.net_profit_excl_fuel), type: 'line', borderColor: pal.netLine, borderWidth: 2, pointRadius: 3, tension: 0.2 },
            ],
          },
          options: {
            responsive: true,
            maintainAspectRatio: false,
            interaction: { mode: 'index', intersect: false },
            plugins: {
              legend: { position: 'bottom', labels: { color: pal.text, boxWidth: 11, font: { size: 10.5 } } },
              tooltip: { callbacks: { label: (ctx) => `${ctx.dataset.label}: ${fmtRs(ctx.parsed.y)}` } },
            },
            scales: {
              x: { ticks: { color: pal.text, font: { size: 10.5 } }, grid: { display: false } },
              y: { ticks: { color: pal.text, font: { size: 10.5 }, callback: (v) => fmtRsCompact(v) }, grid: { color: pal.grid } },
            },
          },
        });
      }

      // Render Itemized Sub-Ledger (5 streams)
      function drawVehicleLedger() {
        const lEl = qs('#ct_vd_ledger', container);
        qsa('[data-vd-sub]', container).forEach((b) => b.classList.toggle('active', b.dataset.vdSub === state.vehicleSubTab));

        if (state.vehicleSubTab === 'general') {
          const jc = gr.job_cards || [];
          const di = gr.direct_issues || [];
          const doil = gr.direct_oil || [];
          const topParts = gr.top_parts || [];
          const topMechs = gr.top_mechanics || [];

          lEl.innerHTML = `
            <div class="card" style="padding:0;margin-bottom:14px;overflow:hidden">
              <div class="ct-section-bar"><h3 style="margin:0">Workshop Job Cards — General Repair Pillar (${jc.length})</h3></div>
              <div class="ct-table-scroll">
                <table class="table ct-table">
                  <thead>
                    <tr>
                      <th>Date</th><th>Job No</th><th>Site</th><th>Type / Status</th><th>Description</th>
                      <th class="num">Labour</th><th class="num">Parts</th><th class="num">Oil</th><th class="num">General Pillar</th><th class="num">Other/Ext</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${jc.length ? jc.map((j) => `
                      <tr>
                        <td class="mono">${esc(j.date)}</td>
                        <td><a href="#/jobs/${j.id}"><b>${esc(j.job_no)}</b></a></td>
                        <td class="muted">${esc(j.project_name || '—')}</td>
                        <td>${esc(j.type)} · <span class="badge">${esc(j.status)}</span></td>
                        <td class="muted">${esc(String(j.description || '—').slice(0, 75))}</td>
                        <td class="num">${fmtRs(j.labour_cost)}</td>
                        <td class="num">${fmtRs(j.material_cost)}</td>
                        <td class="num">${fmtRs(j.oil_cost)}</td>
                        <td class="num"><b>${fmtRs(j.general_pillar_cost != null ? j.general_pillar_cost : ((j.labour_cost || 0) + (j.material_cost || 0) + (j.oil_cost || 0)))}</b></td>
                        <td class="num muted">${fmtRs(j.other_pillar_cost != null ? j.other_pillar_cost : ((j.general_cost || 0) + (j.external_cost || 0) + (j.other_cost || 0)))}</td>
                      </tr>
                    `).join('') : '<tr><td colspan="10" class="muted" style="text-align:center;padding:16px">No job cards in this period.</td></tr>'}
                  </tbody>
                </table>
              </div>
            </div>

            ${(di.length || doil.length) ? `
              <div class="card" style="padding:0;margin-bottom:14px;overflow:hidden">
                <div class="ct-section-bar"><h3 style="margin:0">Direct Non-Job Store &amp; Lubricant Issues (${di.length + doil.length})</h3></div>
                <div class="ct-table-scroll">
                  <table class="table ct-table">
                    <thead><tr><th>Date</th><th>Site</th><th>Source</th><th>Item / Description</th><th class="num">Qty</th><th class="num">Unit Price</th><th class="num">Total</th></tr></thead>
                    <tbody>
                      ${di.map((x) => `<tr><td class="mono">${esc(x.date)}</td><td class="muted">${esc(x.project_name || '—')}</td><td><span class="badge">Store Issue</span></td><td>${esc(x.description)}</td><td class="num">${fmtNum(x.qty, 2)}</td><td class="num">${x.unit_price != null ? fmtRs(x.unit_price) : '<span class="badge amber">Unpriced</span>'}</td><td class="num"><b>${fmtRs(x.total_cost)}</b></td></tr>`).join('')}
                      ${doil.map((x) => `<tr><td class="mono">${esc(x.date)}</td><td class="muted">${esc(x.project_name || '—')}</td><td><span class="badge blue">Direct Oil</span></td><td>${esc(x.product_name)}</td><td class="num">${fmtNum(x.qty, 2)} ${esc(x.unit)}</td><td class="num">${x.unit_price != null ? fmtRs(x.unit_price) : '<span class="badge amber">Unpriced</span>'}</td><td class="num"><b>${fmtRs(x.total_cost)}</b></td></tr>`).join('')}
                    </tbody>
                  </table>
                </div>
              </div>
            ` : ''}

            <div class="ct-two-col">
              <div class="card">
                <h3 style="margin-top:0">Top Parts by Value</h3>
                ${topParts.length ? topParts.slice(0, 12).map((p) => `<div class="cost-line"><span>${esc(p.description)} <span class="muted">×${p.lines}</span></span><span class="mono">${fmtRs(p.value)}</span></div>`).join('') : '<div class="muted">No priced job parts in period.</div>'}
              </div>
              <div class="card">
                <h3 style="margin-top:0">Labour by Mechanic</h3>
                ${topMechs.length ? topMechs.slice(0, 12).map((m) => `<div class="cost-line"><span>${esc(m.mechanic)} <span class="muted">${fmtNum(m.hours, 1)}h</span></span><span class="mono">${fmtRs(m.amount)}</span></div>`).join('') : '<div class="muted">No labour lines in period.</div>'}
              </div>
            </div>
          `;
        } else if (state.vehicleSubTab === 'services') {
          lEl.innerHTML = `
            <div class="card" style="padding:0;overflow:hidden">
              <div class="ct-section-bar">
                <h3 style="margin:0">🛠️ Vehicle Service Records — Dedicated Service Cost Pillar (${svcRecords.length} record${svcRecords.length === 1 ? '' : 's'} · ${fmtRs(s.service_cost || 0)})</h3>
                <a class="btn sm primary" href="#/services/new">+ Log Vehicle Service</a>
              </div>
              <div class="ct-table-scroll">
                <table class="table ct-table">
                  <thead>
                    <tr>
                      <th>Date</th>
                      <th>Job / Invoice #</th>
                      <th>Site</th>
                      <th>Service Type</th>
                      <th>Performed By</th>
                      <th>Meter / Next Due</th>
                      <th class="num">Oils</th>
                      <th class="num">Filters</th>
                      <th class="num">Parts</th>
                      <th class="num">Labour/Sun</th>
                      <th class="num">External</th>
                      <th class="num">Service Cost</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${svcRecords.length ? svcRecords.map((x) => {
                      const isExt = String(x.performed_by_type || '').toUpperCase() === 'EXTERNAL_VENDOR';
                      const refHref = x.is_job_card
                        ? `#/jobs/${x.job_card_id || x.id}`
                        : `#/services/${x.id}`;
                      const perfBadge = x.is_job_card
                        ? '<span class="badge blue">Service Job Card</span>'
                        : (isExt
                          ? `<span class="badge amber">External Vendor</span>${x.vendor_name ? `<div class="muted" style="font-size:10.5px">${esc(x.vendor_name)}</div>` : ''}`
                          : `<span class="badge green">Internal Workshop</span>${x.site_location ? `<div class="muted" style="font-size:10.5px">${esc(x.site_location)}</div>` : ''}`);
                      const meterStr = x.meter_reading != null
                        ? `${fmtNum(x.meter_reading, 0)} ${esc(x.meter_unit || 'KM')}`
                        : '—';
                      const nextStr = [
                        x.next_service_meter != null ? `Next: ${fmtNum(x.next_service_meter, 0)} ${esc(x.meter_unit || 'KM')}` : '',
                        x.next_service_date ? `Due: ${esc(x.next_service_date)}` : '',
                      ].filter(Boolean).join(' · ');
                      return `
                        <tr>
                          <td class="mono">${esc(x.date)}</td>
                          <td>
                            <a href="${refHref}"><b>${esc(x.job_no || `SVC-${x.id}`)}</b></a>
                            ${x.invoice_no ? `<div class="muted mono" style="font-size:10.5px">Inv: ${esc(x.invoice_no)}</div>` : ''}
                          </td>
                          <td class="muted">${esc(x.project_name || x.site_location || '—')}</td>
                          <td>
                            <b>${esc(x.service_type || 'Preventive Service')}</b>
                            ${x.notes ? `<div class="muted" style="font-size:10.5px;max-width:210px;white-space:normal">${esc(String(x.notes).slice(0, 75))}</div>` : ''}
                          </td>
                          <td>${perfBadge}</td>
                          <td>
                            <div class="mono">${meterStr}</div>
                            ${nextStr ? `<div class="muted" style="font-size:10.5px">${nextStr}</div>` : ''}
                          </td>
                          <td class="num">${fmtRs(x.oils_cost || 0)}</td>
                          <td class="num">${fmtRs(x.filters_cost || 0)}</td>
                          <td class="num">${fmtRs(x.service_parts_cost || 0)}</td>
                          <td class="num">${fmtRs(x.labour_sundry_cost || 0)}</td>
                          <td class="num">${fmtRs(x.external_service_charge || 0)}</td>
                          <td class="num ct-svc"><b>${fmtRs(x.total_cost || 0)}</b></td>
                        </tr>
                      `;
                    }).join('') : '<tr><td colspan="12" class="muted" style="text-align:center;padding:20px">No vehicle service records logged in this period.</td></tr>'}
                  </tbody>
                  ${svcRecords.length ? `
                    <tfoot>
                      <tr class="ct-tfoot-row">
                        <td colspan="6"><b>TOTAL SERVICE COST (${svcRecords.length})</b></td>
                        <td class="num"><b>${fmtRs(svcRecords.reduce((acc, r) => acc + (Number(r.oils_cost) || 0), 0))}</b></td>
                        <td class="num"><b>${fmtRs(svcRecords.reduce((acc, r) => acc + (Number(r.filters_cost) || 0), 0))}</b></td>
                        <td class="num"><b>${fmtRs(svcRecords.reduce((acc, r) => acc + (Number(r.service_parts_cost) || 0), 0))}</b></td>
                        <td class="num"><b>${fmtRs(svcRecords.reduce((acc, r) => acc + (Number(r.labour_sundry_cost) || 0), 0))}</b></td>
                        <td class="num"><b>${fmtRs(svcRecords.reduce((acc, r) => acc + (Number(r.external_service_charge) || 0), 0))}</b></td>
                        <td class="num ct-svc"><b>${fmtRs(s.service_cost || 0)}</b></td>
                      </tr>
                    </tfoot>
                  ` : ''}
                </table>
              </div>
            </div>
          `;
        } else if (state.vehicleSubTab === 'other') {
          lEl.innerHTML = `
            ${(omTb.length || omDirectGen.length || omCcom.length || omDriverOther.length || omJobOther.length) ? `
              <div class="card" style="padding:0;overflow:hidden">
                <div class="ct-section-bar"><h3 style="margin:0">Tyre &amp; Battery, General Items, External/CCOM &amp; Other Maintenance (${omTb.length + omDirectGen.length + omCcom.length + omDriverOther.length + omJobOther.length})</h3></div>
                <div class="ct-table-scroll">
                  <table class="table ct-table">
                    <thead><tr><th>Date</th><th>Site</th><th>Source</th><th>Item / Description</th><th class="num">Qty</th><th class="num">Unit / Rate</th><th class="num">Total</th></tr></thead>
                    <tbody>
                      ${omTb.map((x) => `<tr><td class="mono">${esc(x.date)}</td><td class="muted">${esc(x.project_name || '—')}</td><td><span class="badge amber">${esc(x.kind)}</span></td><td>${esc(x.category || x.kind)}${x.serial_no ? ' · SN ' + esc(x.serial_no) : ''}</td><td class="num">${fmtNum(x.qty, 1)}</td><td class="num">${x.unit_price != null ? fmtRs(x.unit_price) : '<span class="badge amber">Unpriced</span>'}</td><td class="num"><b>${fmtRs(x.total_cost)}</b></td></tr>`).join('')}
                      ${omDirectGen.map((x) => `<tr><td class="mono">${esc(x.date)}</td><td class="muted">${esc(x.project_name || '—')}</td><td><span class="badge">General Item</span></td><td>${esc(x.item_name)}</td><td class="num">${fmtNum(x.qty, 2)}</td><td class="num">${x.unit_price != null ? fmtRs(x.unit_price) : '<span class="badge amber">Unpriced</span>'}</td><td class="num"><b>${fmtRs(x.total_cost)}</b></td></tr>`).join('')}
                      ${omCcom.map((x) => `<tr><td class="mono">${esc(x.date)}</td><td class="muted">${esc(x.project_name || '—')}</td><td><span class="badge violet">CCOM</span></td><td>${esc(x.ref_no)} ${esc(x.invoice_no || '')} ${esc(x.notes || '')}</td><td class="num">1</td><td class="num">${fmtRs(x.amount)}</td><td class="num"><b>${fmtRs(x.amount)}</b></td></tr>`).join('')}
                      ${omDriverOther.map((x) => `<tr><td class="mono">${esc(x.date)}</td><td class="muted">${esc(x.project_name || '—')}</td><td><span class="badge blue">${esc(x.cost_type || 'Other Exp')}</span></td><td>${esc(x.description)}</td><td class="num">1</td><td class="num">${fmtRs(x.amount)}</td><td class="num"><b>${fmtRs(x.amount)}</b></td></tr>`).join('')}
                      ${omJobOther.map((j) => `<tr><td class="mono">${esc(j.date)}</td><td class="muted">${esc(j.project_name || '—')}</td><td><span class="badge">Job Ext/Other</span></td><td><a href="#/jobs/${j.id}"><b>${esc(j.job_no)}</b></a> · ${esc(String(j.description || '').slice(0, 60))}</td><td class="num">1</td><td class="num">${fmtRs(j.other_pillar_cost)}</td><td class="num"><b>${fmtRs(j.other_pillar_cost)}</b></td></tr>`).join('')}
                    </tbody>
                  </table>
                </div>
              </div>
            ` : '<div class="card muted" style="padding:20px;text-align:center">No other maintenance expenses recorded in this period.</div>'}
          `;
        } else if (state.vehicleSubTab === 'hose') {
          lEl.innerHTML = `
            <div class="card" style="padding:0;overflow:hidden">
              <div class="ct-section-bar"><h3 style="margin:0">Hydraulic Hose Shop Internal Invoices (${hose.length})</h3></div>
              <div class="ct-table-scroll">
                <table class="table ct-table">
                  <thead>
                    <tr>
                      <th>Date</th><th>Invoice #</th><th>Site</th><th>Status</th><th>Items</th>
                      <th class="num">Our Cost</th><th class="num">Billed</th><th class="num">Effective Cost</th><th class="num">Savings</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${hose.length ? hose.map((h) => {
                      const lineSummary = (h.items || []).map((it) => `${it.description} (${it.qty} ${it.unit || ''})`).join('; ');
                      const stCls = (h.cost_status === 'INCLUDE_OUR_COST' || h.cost_status === 'INCLUDE_BILLED') ? 'green' : 'amber';
                      return `
                        <tr>
                          <td class="mono">${esc(h.date)}</td>
                          <td><a href="/api/hydraulic/invoices/${h.invoice_id}/html" target="_blank" rel="noreferrer"><b>${esc(h.invoice_no)}</b></a></td>
                          <td class="muted">${esc(h.project_name || '—')}</td>
                          <td><span class="badge ${stCls}">${esc(h.cost_status)}</span>${h.is_warranty ? ' <span class="badge blue">Warranty</span>' : ''}</td>
                          <td class="muted" style="max-width:300px">${esc(lineSummary || `${h.line_count} line(s)`)}</td>
                          <td class="num">${fmtRs(h.our_cost)}</td>
                          <td class="num">${fmtRs(h.billed_amount)}</td>
                          <td class="num ct-hose"><b>${fmtRs(h.effective_cost)}</b></td>
                          <td class="num ct-pos">${fmtRs(h.market_savings)}</td>
                        </tr>
                      `;
                    }).join('') : '<tr><td colspan="9" class="muted" style="text-align:center;padding:18px">No hydraulic hose repair invoices for this vehicle in this period.</td></tr>'}
                  </tbody>
                </table>
              </div>
            </div>
          `;
        } else if (state.vehicleSubTab === 'fuel') {
          lEl.innerHTML = `
            <div class="card" style="padding:0;overflow:hidden">
              <div class="ct-section-bar">
                <h3 style="margin:0">⛽ Separate Fuel Dispense Log (${fuel.length} slip${fuel.length === 1 ? '' : 's'} · ${fmtNum(s.fuel_litres, 1)} L · ${fmtRs(s.fuel_cost)})</h3>
                <span class="ct-not-deducted-badge">TRACKED SEPARATELY · NOT DEDUCTED</span>
              </div>
              <div class="ct-table-scroll">
                <table class="table ct-table">
                  <thead>
                    <tr>
                      <th>Date</th><th>Slip #</th><th>Site</th><th>Tank / Bowser</th><th>Fuel Type</th><th>Driver</th>
                      <th class="num">Meter</th><th class="num">Litres</th><th class="num">Rate/L</th><th class="num">Cost</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${fuel.length ? fuel.map((f) => `
                      <tr>
                        <td class="mono">${esc(f.date)}</td>
                        <td><b>${esc(f.issue_no || '—')}</b></td>
                        <td class="muted">${esc(f.project_name || '—')}</td>
                        <td>${esc(f.tank_name || 'Bowser')}</td>
                        <td>${esc(f.fuel_type || 'AUTO_DIESEL')}</td>
                        <td class="muted">${esc(f.driver_name || '—')}</td>
                        <td class="num">${f.meter_reading != null ? fmtNum(f.meter_reading, 1) : '—'}</td>
                        <td class="num">${fmtNum(f.litres, 2)} L</td>
                        <td class="num">${fmtRs(f.rate_per_litre)}</td>
                        <td class="num"><b>${fmtRs(f.total_cost)}</b></td>
                      </tr>
                    `).join('') : '<tr><td colspan="10" class="muted" style="text-align:center;padding:18px">No fuel dispatches in this period.</td></tr>'}
                  </tbody>
                </table>
              </div>
            </div>
          `;
        } else {
          lEl.innerHTML = `
            <div class="card" style="padding:0;overflow:hidden">
              <div class="ct-section-bar"><h3 style="margin:0">Hiring Revenue Bills &amp; Manual Entries (${hire.length})</h3></div>
              <div class="ct-table-scroll">
                <table class="table ct-table">
                  <thead>
                    <tr>
                      <th>Period</th><th>Invoice / Ref</th><th>Site / Project</th><th>Basis</th><th>Status</th>
                      <th class="num">Units</th><th class="num">Rate</th><th class="num">BD Deduct</th><th class="num">Credit Notes</th><th class="num">Fuel Rech (Memo)</th><th class="num">Hiring Revenue</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${hire.length ? hire.map((h) => `
                      <tr>
                        <td class="mono">${esc(h.month || h.date)}</td>
                        <td><b>${esc(h.invoice_no)}</b></td>
                        <td>${esc(h.project_name || '—')}</td>
                        <td><span class="badge">${esc(h.rate_basis)}</span></td>
                        <td><span class="badge ${h.status === 'ISSUED' || h.status === 'PAID' ? 'green' : 'amber'}">${esc(h.status)}</span></td>
                        <td class="num">${fmtNum(h.billable_units, 1)}</td>
                        <td class="num">${fmtRs(h.rate)}</td>
                        <td class="num">${h.breakdown_deduction > 0 ? '−' + fmtRs(h.breakdown_deduction) : '—'}</td>
                        <td class="num">${h.credit_notes > 0 ? '−' + fmtRs(h.credit_notes) : '—'}</td>
                        <td class="num muted">${h.fuel_recharge > 0 ? fmtRs(h.fuel_recharge) : '—'}</td>
                        <td class="num ct-rev"><b>${fmtRs(h.hiring_revenue)}</b></td>
                      </tr>
                    `).join('') : '<tr><td colspan="11" class="muted" style="text-align:center;padding:18px">No hiring revenue bills or manual entries in this period.</td></tr>'}
                  </tbody>
                </table>
              </div>
            </div>
          `;
        }
      }

      qs('#ct_vd_back', container).onclick = () => {
        state.activeTab = 'vehicles';
        updateTabHighlight();
        syncUrlHash();
        renderActiveTab();
      };
      const vdOvBtn = qs('#ct_vd_btn_overlaps', container);
      if (vdOvBtn) {
        vdOvBtn.onclick = () => {
          const singleMap = new Map([[Number(a.id), { asset_id: a.id, code: a.code }]]);
          openServiceOverlapModal(vOverlaps, vDiag.service_overlap_count || 0, vDiag.service_overlap_amount || 0, singleMap, null);
        };
      }
      const editRoleBtn = qs('#ct_vd_btn_edit_role', container);
      if (editRoleBtn) {
        editRoleBtn.onclick = () => {
          openAssignSectionModal(
            { asset_id: a.id, code: a.code, registration: a.registration, brand: a.brand, type: a.type, section_id: a.section_id, fleet_role: a.fleet_role },
            (state.meta && state.meta.sections) || [],
            async () => {
              state.meta = await api('/reports/teardown/periods');
              renderDimensionDropdown();
              await loadSummaryAndRender();
            }
          );
        };
      }
      qs('#ct_vd_btn_print_final', container).onclick = () => {
        const vq = buildFinalReportQuery({
          reportType: 'manual',
          periodPreset: vMode,
          year: state.year,
          month: state.month,
          quarter: Math.floor((state.month - 1) / 3) + 1,
          from: state.from,
          to: state.to,
          groupBy: state.groupBy,
          sectionId: '',
          projectId: activeSiteSliceId,
          fleetRole: '',
          assetId: String(a.id),
          hideZeroActivity: false,
          partCMode: 'itemized',
        });
        window.open(`/api/reports/teardown/final-report/print.html?${vq}`, '_blank', 'noopener');
      };
      qs('#ct_vd_btn_xlsx_final', container).onclick = () => {
        const btn = qs('#ct_vd_btn_xlsx_final', container);
        const vq = buildFinalReportQuery({
          reportType: 'manual',
          periodPreset: vMode,
          year: state.year,
          month: state.month,
          quarter: Math.floor((state.month - 1) / 3) + 1,
          from: state.from,
          to: state.to,
          groupBy: state.groupBy,
          sectionId: '',
          projectId: activeSiteSliceId,
          fleetRole: '',
          assetId: String(a.id),
          hideZeroActivity: false,
          partCMode: 'itemized',
        });
        downloadBinaryReport(`/api/reports/teardown/final-report.xlsx?${vq}`, `Cost-Teardown-${a.code}.xlsx`, btn, '📥 Vehicle Excel');
      };
      qs('#ct_vd_picker', container).onchange = (e) => {
        state.selectedAssetId = Number(e.target.value);
        syncUrlHash();
        loadVehicleDetail(container);
      };
      qsa('[data-vd-mode]', container).forEach((b) => {
        b.onclick = () => {
          state.vehiclePeriodMode = b.dataset.vdMode;
          loadVehicleDetail(container);
        };
      });
      qsa('[data-vd-sitescope]', container).forEach((b) => {
        b.onclick = () => {
          state.vehicleSiteScope = b.dataset.vdSitescope;
          loadVehicleDetail(container);
        };
      });
      qsa('[data-vd-pick-site]', container).forEach((tr) => {
        tr.onclick = () => {
          state.projectId = tr.dataset.vdPickSite;
          state.vehicleSiteScope = 'site';
          renderDimensionDropdown();
          loadSummaryAndRender();
        };
      });
      qsa('[data-vd-sub]', container).forEach((b) => {
        b.onclick = () => {
          state.vehicleSubTab = b.dataset.vdSub;
          drawVehicleLedger();
        };
      });

      drawVehicleLedger();
    }

    // -----------------------------------------------------------------------
    // Tab 4: Final Report Generator (Manual & Year-End — PDF/Print + Excel)
    // -----------------------------------------------------------------------

    function buildFinalReportQuery(cfg) {
      const c = cfg || state.reportCfg;
      const p = new URLSearchParams();
      p.set('report_type', c.reportType === 'year_end' ? 'year_end' : 'manual');
      if (c.reportType === 'year_end') {
        p.set('year', String(c.year || state.year));
      } else {
        const preset = c.periodPreset || 'month';
        p.set('period_preset', preset);
        if (preset === 'month') {
          p.set('year', String(c.year || state.year));
          p.set('month', String(c.month || state.month));
        } else if (preset === 'quarter') {
          p.set('year', String(c.year || state.year));
          p.set('quarter', String(c.quarter || 1));
        } else if (preset === 'year') {
          p.set('year', String(c.year || state.year));
        } else if (preset === 'custom') {
          p.set('from', c.from || state.from);
          p.set('to', c.to || state.to);
        }
      }
      p.set('group_by', c.groupBy === 'project' ? 'project' : 'section');
      if (c.projectId) p.set('project_id', String(c.projectId));
      if (c.sectionId) p.set('section_id', String(c.sectionId));
      if (c.fleetRole) p.set('fleet_role', String(c.fleetRole));
      if (c.assetId) p.set('asset_ids', String(c.assetId));
      const hideZero = c.hideZeroActivity !== undefined ? Boolean(c.hideZeroActivity) : (c.activeOnly !== false);
      p.set('hide_zero_activity', hideZero ? '1' : '0');

      if (c.partCMode === 'summary_only') {
        p.set('include_part_c', '0');
      } else {
        p.set('include_part_c', '1');
        p.set('fuel_detail_mode', c.partCMode === 'monthly_rollup' ? 'monthly_rollup' : 'itemized');
      }

      // Inherit active Accounting Basis & Working-Detection options from the dashboard
      p.set('include_draft_bills', state.includeDraftBills ? '1' : '0');
      p.set('revenue_basis', state.revenueBasis);
      p.set('hose_basis', state.hoseBasis);
      p.set('pending_hose_basis', state.pendingHoseBasis);
      p.set('include_services', state.includeServices ? '1' : '0');
      p.set('include_tyre_battery', state.includeTyreBattery ? '1' : '0');
      p.set('include_driver_wages', state.includeDriverWages ? '1' : '0');
      p.set('working_fuel_litres', String(state.workingFuelLitres));
      p.set('working_fuel_slips', String(state.workingFuelSlips));
      if (state.projectId && state.vehicleSiteScope === 'site') {
        p.set('project_id', String(state.projectId));
      }
      return p.toString();
    }

    async function downloadBinaryReport(url, fallbackName, btn, idleLabel) {
      if (btn) {
        btn.disabled = true;
        btn.textContent = '⏳ Generating…';
      }
      try {
        const res = await fetch(url, { credentials: 'same-origin' });
        if (!res.ok) {
          let msg = `Download failed (${res.status})`;
          try {
            const j = await res.json();
            if (j && j.error) msg = j.error;
          } catch (_) {}
          throw new Error(msg);
        }
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        // Handle graceful HTML print fallback if host has no Chrome/Edge binary
        if (ct.includes('text/html') && fallbackName.endsWith('.pdf')) {
          const html = await res.text();
          const w = window.open('', '_blank', 'noopener');
          if (w) {
            w.document.open();
            w.document.write(html);
            w.document.close();
          }
          notify('Opened printable report view (server PDF fallback). Use Ctrl+P to Save as PDF.');
          return;
        }
        const blob = await res.blob();
        const disp = res.headers.get('content-disposition') || '';
        const match = /filename="?([^";\r\n]+)"?/i.exec(disp);
        const filename = (match && match[1]) || fallbackName;
        const objUrl = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = objUrl;
        link.download = filename;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(objUrl), 5000);
        notify(`Downloaded ${filename}`);
      } catch (err) {
        notify(err.message || 'Report generation failed', 'err');
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = idleLabel;
        }
      }
    }

    let reportPreviewSeq = 0;
    function renderFinalReportsTab(container) {
      const cfg = state.reportCfg || makeReportCfgFromDashboard();
      state.reportCfg = cfg;
      const years = (state.meta && state.meta.years && state.meta.years.length)
        ? [...state.meta.years].reverse()
        : [state.year];
      if (!years.includes(cfg.year)) years.unshift(cfg.year);

      const sectionsList = (state.meta && state.meta.sections) || [];
      const projectsList = (state.meta && state.meta.projects) || [];
      const vehPool = (state.summary && state.summary.vehicles) || [];

      const projOptions = `<option value="">All Projects / Sites (${projectsList.length})</option>` +
        projectsList.map((p) => {
          const cur = Number(p.current_vehicle_count || 0);
          return `<option value="${p.id}" ${String(p.id) === String(cfg.projectId) ? 'selected' : ''}>${esc(p.name)} (${cur === 0 ? '0 cur · Empty' : `${cur} cur`})</option>`;
        }).join('');
      const secOptions = `<option value="">All Fleet Sections (${sectionsList.length})</option>` +
        sectionsList.map((s) => `<option value="${s.id}" ${String(s.id) === String(cfg.sectionId) ? 'selected' : ''}>${esc(s.name)} (${esc(s.code)})</option>`).join('');

      const vehOptions = `<option value="">All Vehicles in Scope</option>` +
        vehPool.slice(0, 400).map((v) => `<option value="${v.asset_id}" ${String(v.asset_id) === String(cfg.assetId) ? 'selected' : ''}>${esc(v.code)}${v.registration && v.registration !== v.code ? ' · ' + esc(v.registration) : ''} (${esc(v.section_name)})</option>`).join('');

      let periodInputsHtml = '';
      if (cfg.reportType === 'year_end') {
        periodInputsHtml = `
          <div class="ct-field">
            <label class="ct-lbl">Financial Year (Jan 1 – Dec 31)</label>
            <select id="ct_rpt_year" class="input sm" style="min-width:170px">
              ${years.map((y) => `<option value="${y}" ${y === cfg.year ? 'selected' : ''}>FY ${y} (Full Year)</option>`).join('')}
            </select>
          </div>
        `;
      } else {
        const pr = cfg.periodPreset || 'month';
        let subInputs = '';
        if (pr === 'month') {
          subInputs = `
            <div class="ct-field">
              <label class="ct-lbl">Year</label>
              <select id="ct_rpt_year" class="input sm">${years.map((y) => `<option value="${y}" ${y === cfg.year ? 'selected' : ''}>${y}</option>`).join('')}</select>
            </div>
            <div class="ct-field">
              <label class="ct-lbl">Month</label>
              <select id="ct_rpt_month" class="input sm">${Array.from({ length: 12 }, (_, i) => i + 1).map((m) => `<option value="${m}" ${m === cfg.month ? 'selected' : ''}>${MONTH_NAMES[m]}</option>`).join('')}</select>
            </div>
          `;
        } else if (pr === 'quarter') {
          subInputs = `
            <div class="ct-field">
              <label class="ct-lbl">Year</label>
              <select id="ct_rpt_year" class="input sm">${years.map((y) => `<option value="${y}" ${y === cfg.year ? 'selected' : ''}>${y}</option>`).join('')}</select>
            </div>
            <div class="ct-field">
              <label class="ct-lbl">Quarter</label>
              <select id="ct_rpt_quarter" class="input sm">
                <option value="1" ${cfg.quarter === 1 ? 'selected' : ''}>Q1 (Jan – Mar)</option>
                <option value="2" ${cfg.quarter === 2 ? 'selected' : ''}>Q2 (Apr – Jun)</option>
                <option value="3" ${cfg.quarter === 3 ? 'selected' : ''}>Q3 (Jul – Sep)</option>
                <option value="4" ${cfg.quarter === 4 ? 'selected' : ''}>Q4 (Oct – Dec)</option>
              </select>
            </div>
          `;
        } else if (pr === 'year') {
          subInputs = `
            <div class="ct-field">
              <label class="ct-lbl">Year</label>
              <select id="ct_rpt_year" class="input sm">${years.map((y) => `<option value="${y}" ${y === cfg.year ? 'selected' : ''}>FY ${y}</option>`).join('')}</select>
            </div>
          `;
        } else {
          subInputs = `
            <div class="ct-field">
              <label class="ct-lbl">From Date</label>
              <input type="date" id="ct_rpt_from" class="input sm" value="${esc(cfg.from || state.from)}">
            </div>
            <div class="ct-field">
              <label class="ct-lbl">To Date</label>
              <input type="date" id="ct_rpt_to" class="input sm" value="${esc(cfg.to || state.to)}">
            </div>
          `;
        }

        periodInputsHtml = `
          <div class="ct-field">
            <label class="ct-lbl">Manual Period Type</label>
            <div class="ct-mode-pills">
              <button type="button" class="ct-pill sm ${pr === 'month' ? 'active' : ''}" data-rpt-preset="month">Monthly</button>
              <button type="button" class="ct-pill sm ${pr === 'quarter' ? 'active' : ''}" data-rpt-preset="quarter">Quarterly</button>
              <button type="button" class="ct-pill sm ${pr === 'custom' ? 'active' : ''}" data-rpt-preset="custom">Custom Range</button>
              <button type="button" class="ct-pill sm ${pr === 'year' ? 'active' : ''}" data-rpt-preset="year">Full Year</button>
            </div>
          </div>
          ${subInputs}
        `;
      }

      container.innerHTML = `
        <div class="card ct-rpt-builder">
          <div class="ct-rpt-head">
            <div>
              <h2 style="margin:0 0 3px;font-size:18px">Final Financial Report Generator — Excl. Fuel (Manual &amp; Year-End)</h2>
              <div class="muted" style="font-size:12.5px">
                Generates cent-reconciled corporate reports with <b>Section 1 (Executive + Active/Idle Split + 12-Mo Matrix)</b>, <b>Section 2 (Section Summary)</b>, <b>Section 3 (Active vs. Idle Vehicles)</b>, and <b>Section 4 (Vehicle Detailed Breakdown + Separate Fuel Log)</b>.
              </div>
            </div>
            <button type="button" class="btn sm" id="ct_rpt_sync_dash">↺ Sync from Dashboard</button>
          </div>

          <!-- Step 1: Report Type Selector Cards -->
          <div class="ct-rpt-type-grid">
            <button type="button" class="ct-rpt-type-card ${cfg.reportType === 'manual' ? 'active' : ''}" data-rpt-type="manual">
              <div class="ct-rpt-type-title">📋 Manual Period Report</div>
              <div class="ct-rpt-type-desc">Any Month, Quarter (Q1–Q4), Custom Date Range, Section, Fleet Role, or Single Vehicle with Excl.-Fuel P&amp;L, Active/Idle separation &amp; Separate Fuel Log.</div>
            </button>
            <button type="button" class="ct-rpt-type-card ${cfg.reportType === 'year_end' ? 'active' : ''}" data-rpt-type="year_end">
              <div class="ct-rpt-type-title">🏁 Year-End Financial Report (FY)</div>
              <div class="ct-rpt-type-desc">Full Fiscal Year (Jan 1 – Dec 31) corporate pack with 12-Month Jan–Dec Matrix, Prior-Year YoY, Active vs. Idle Cost-Drain register, Itemized Ledgers &amp; Sign-Off Block.</div>
            </button>
          </div>

          <!-- Step 2: Period & Scope Controls -->
          <div class="ct-rpt-controls">
            ${periodInputsHtml}
            <div class="ct-field">
              <label class="ct-lbl">Group Summary By</label>
              <select id="ct_rpt_group" class="input sm">
                <option value="section" ${cfg.groupBy !== 'project' ? 'selected' : ''}>Fleet Sections</option>
                <option value="project" ${cfg.groupBy === 'project' ? 'selected' : ''}>Projects / Sites</option>
              </select>
            </div>
            <div class="ct-field">
              <label class="ct-lbl">Project / Site Filter</label>
              <select id="ct_rpt_project" class="input sm" style="min-width:190px">${projOptions}</select>
            </div>
            <div class="ct-field">
              <label class="ct-lbl">Section Filter</label>
              <select id="ct_rpt_section" class="input sm" style="min-width:170px">${secOptions}</select>
            </div>
            <div class="ct-field">
              <label class="ct-lbl">Fleet Role</label>
              <select id="ct_rpt_role" class="input sm" style="min-width:155px">
                <option value="" ${!cfg.fleetRole ? 'selected' : ''}>All Fleet Roles</option>
                <option value="HIRING_FLEET" ${cfg.fleetRole === 'HIRING_FLEET' ? 'selected' : ''}>Hiring Fleet</option>
                <option value="SUPPORT_NON_HIRING" ${cfg.fleetRole === 'SUPPORT_NON_HIRING' ? 'selected' : ''}>Support / Non-Hiring</option>
                <option value="SITE_TRANSFER" ${cfg.fleetRole === 'SITE_TRANSFER' ? 'selected' : ''}>Site Fuel Transfer</option>
              </select>
            </div>
            <div class="ct-field">
              <label class="ct-lbl">Single Vehicle (Optional)</label>
              <select id="ct_rpt_asset" class="input sm" style="min-width:200px">${vehOptions}</select>
            </div>
          </div>

          <div class="ct-rpt-controls ct-rpt-controls-sub">
            <div class="ct-field" style="min-width:300px;flex:1">
              <label class="ct-lbl">Section 4 — Vehicle-wise Detailed Breakdown Mode</label>
              <select id="ct_rpt_partc" class="input sm">
                <option value="itemized" ${cfg.partCMode === 'itemized' ? 'selected' : ''}>Full Itemized Ledgers (General + Hose + Other Maint + Hiring + Separate Fuel Slips)</option>
                <option value="monthly_rollup" ${cfg.partCMode === 'monthly_rollup' ? 'selected' : ''}>Itemized Maint/Hire + Monthly Fuel Rollup in PDF (Excel stays 100% itemized)</option>
                <option value="summary_only" ${cfg.partCMode === 'summary_only' ? 'selected' : ''}>Executive &amp; Summary Only (Sections 1, 2 &amp; 3 — omit Section 4)</option>
              </select>
            </div>
            <label class="ct-check">
              <input type="checkbox" id="ct_rpt_active_only" ${cfg.hideZeroActivity !== false ? 'checked' : ''}>
              <span>Hide zero-activity vehicles</span>
            </label>
            <div class="ct-spacer"></div>
            <button type="button" class="btn sm" id="ct_rpt_btn_preview">🔍 Refresh Preview</button>
          </div>

          <!-- Active Basis Chips -->
          <div class="ct-rpt-basis-strip">
            <span class="muted" style="font-size:11.5px;font-weight:700">Active Accounting Basis:</span>
            <span class="badge blue">⛽ Fuel: Separate (Never Deducted)</span>
            <span class="badge">Revenue: ${esc(state.revenueBasis)}</span>
            <span class="badge">${state.includeDraftBills ? 'Draft Hire Bills: Included' : 'Issued/Paid Hire Bills Only'}</span>
            <span class="badge">Hose: ${esc(state.hoseBasis)}</span>
            <span class="badge">Working Threshold: &ge;${state.workingFuelSlips} slips / ${state.workingFuelLitres}L</span>
            <span class="badge">${state.includeDriverWages ? 'Driver Wages: Included' : 'Driver Wages: Excluded'}</span>
            <button type="button" class="ct-link-btn" id="ct_rpt_open_basis" style="font-size:11.5px">Adjust Basis Options</button>
          </div>

          <!-- Export Action Bar -->
          <div class="ct-rpt-actions">
            <button type="button" class="btn primary" id="ct_rpt_btn_xlsx">📥 Download Excel (.xlsx — 11 Sheets)</button>
            <button type="button" class="btn" id="ct_rpt_btn_pdf">📄 Download PDF Report</button>
            <button type="button" class="btn" id="ct_rpt_btn_print">🖨️ Open Printable Report</button>
          </div>
        </div>

        <!-- Live Preview Area -->
        <div id="ct_rpt_preview_box">
          <div class="card muted" style="padding:26px;text-align:center">Building live Final Report preview…</div>
        </div>
      `;

      async function loadReportPreview() {
        const seq = ++reportPreviewSeq;
        const pBox = qs('#ct_rpt_preview_box', container);
        if (!pBox) return;
        pBox.innerHTML = '<div class="card muted" style="padding:24px;text-align:center">Calculating cent-reconciled Excl.-Fuel preview across all streams…</div>';
        try {
          const qsStr = buildFinalReportQuery(cfg);
          const prev = await api(`/reports/teardown/final-report?${qsStr}`);
          if (seq !== reportPreviewSeq) return;
          state.reportPreview = prev;
          renderPreviewBox(pBox, prev);
        } catch (err) {
          if (seq !== reportPreviewSeq) return;
          pBox.innerHTML = `<div class="card err">Preview failed: ${esc(err.message)}</div>`;
        }
      }

      function renderPreviewBox(pBox, prev) {
        const m = prev.meta || {};
        const sc = m.site_context || prev.site_context || null;
        const t = (prev.executive && prev.executive.totals) || {};
        const sp = (prev.executive && prev.executive.financial_split) || {};
        const idb = sp.idle_drain_breakdown || {};
        const st = prev.stats || {};
        const rec = (prev.reconciliation && prev.reconciliation.check) || {};
        const secs = prev.part_2_sections || prev.part_a_sections || [];
        const topIdle = (prev.part_3_summary && prev.part_3_summary.top_idle_drain) || [];

        let previewSiteNotice = '';
        if (sc) {
          if (sc.invalid) {
            previewSiteNotice = `<div class="ct-site-banner red" style="margin-bottom:12px"><div><b>🚫 Invalid Site Filter:</b> Explicit Rs 0.00 totals and 0 vehicles (never falls back to all fleet vehicles).</div></div>`;
          } else if (sc.is_empty_site_currently && sc.has_historical_costs) {
            previewSiteNotice = `<div class="ct-site-banner amber" style="margin-bottom:12px"><div><span class="ct-site-badge empty" style="margin-right:6px">Empty Site Today (0 Current)</span><b>${esc(sc.project_name)}</b> — Report includes historical transactions from <b>${sc.historical_vehicle_count}</b> Transferred-Out vehicle(s).</div></div>`;
          } else {
            previewSiteNotice = `<div class="ct-site-banner" style="margin-bottom:12px"><div><b>📍 Site Scope: ${esc(sc.project_name)}</b> · <span class="ct-site-badge current">Current: ${sc.current_in_scope_count || 0}</span>${sc.historical_vehicle_count > 0 ? ` · <span class="ct-site-badge transferred">Transferred Out: ${sc.historical_vehicle_count}</span>` : ''}</div></div>`;
          }
        }

        pBox.innerHTML = `
          ${previewSiteNotice}
          <div class="card" style="padding:18px;margin-bottom:14px">
            <div style="display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:10px;margin-bottom:14px">
              <div>
                <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                  <h3 style="margin:0;font-size:16px">${esc(m.title)}</h3>
                  <span class="badge ${m.report_type === 'year_end' ? 'blue' : ''}">${m.report_type === 'year_end' ? 'YEAR-END' : 'MANUAL'}</span>
                </div>
                <div class="muted" style="font-size:12px;margin-top:3px">
                  Period: <b>${esc(m.period && m.period.fromDate)}</b> to <b>${esc(m.period && m.period.toDate)}</b> · Scope: <b>${esc(m.scope_label)}</b> · File: <code>${esc(m.filename_slug)}.xlsx / .pdf</code>
                </div>
              </div>
              <span class="badge ${rec.is_exact ? 'green' : 'amber'}" style="font-size:12px;padding:5px 10px">
                ${rec.is_exact ? '✓ Reconciled to Rs 0.00 (Sec 1 = Sec 2 = Sec 3 = Sec 4)' : '⚠ Check Reconciliation Notes'}
              </span>
            </div>

            ${st.large_pdf_warning ? `
              <div class="ct-rpt-warn">
                <div>
                  <b>Large PDF Advisory:</b> Current Section 4 selection contains <b>${fmtNum(st.pdf_detail_rows, 0)}</b> itemized rows (~${st.estimated_pdf_pages} PDF pages).
                  <b>Excel (.xlsx)</b> exports all 100% itemized rows rapidly across 11 sheets. For a faster, print-friendly PDF, switch PDF fuel detail to <i>Monthly Rollup</i> or filter by Section.
                </div>
                <button type="button" class="btn sm" id="ct_rpt_switch_rollup">Switch PDF Fuel to Monthly Rollup</button>
              </div>
            ` : ''}

            <!-- 8-KPI Excl.-Fuel Preview Strip (Matches 4-Pillar strict accounting rules) -->
            <div class="ct-kpi-grid" style="margin-bottom:14px">
              <div class="card ct-kpi kpi-rev">
                <div class="ct-kpi-label">1. Hiring Revenue</div>
                <div class="ct-kpi-val">${fmtRs(t.hiring_revenue)}</div>
                <div class="ct-kpi-sub">${fmtNum(st.active_earning_count || 0, 0)} active veh · ${fmtNum(st.hire_rows, 0)} bill(s)</div>
              </div>
              <div class="card ct-kpi kpi-total">
                <div class="ct-kpi-label">2. Total Maint (Excl. Fuel)</div>
                <div class="ct-kpi-val">${fmtRs(t.total_maintenance_cost)}</div>
                <div class="ct-kpi-sub">Gen ${fmtRsCompact(t.general_repair_cost)} · Hose ${fmtRsCompact(t.hose_repair_cost)} · <b class="ct-svc">Svc ${fmtRsCompact(t.service_cost || 0)}</b> · Oth ${fmtRsCompact(t.other_maintenance_cost)}</div>
              </div>
              <div class="card ct-kpi kpi-active-net ${(sp.active_fleet_net_profit || 0) >= 0 ? 'pos' : 'neg'}">
                <div class="ct-kpi-label">3. Active Fleet Net Profit</div>
                <div class="ct-kpi-val">${fmtRs(sp.active_fleet_net_profit || 0)}</div>
                <div class="ct-kpi-sub">Active Rev − Active Maint (${fmtNum(st.active_earning_count || 0, 0)} veh)</div>
              </div>
              <div class="card ct-kpi kpi-net ${(t.net_profit_excl_fuel || 0) >= 0 ? 'pos' : 'neg'}">
                <div class="ct-kpi-label">4. Overall Net (Excl. Fuel)</div>
                <div class="ct-kpi-val">${fmtRs(t.net_profit_excl_fuel)}</div>
                <div class="ct-kpi-sub">Margin ${fmtPct(t.profit_margin_pct)} · Unalloc ${fmtRsCompact(sp.unallocated_maintenance_cost || 0)}</div>
              </div>
              <div class="card ct-kpi kpi-drain">
                <div class="ct-kpi-label">5. Idle / Non-Hiring Drain</div>
                <div class="ct-kpi-val">${fmtRs(sp.idle_repair_drain || 0)}</div>
                <div class="ct-kpi-sub">${fmtNum(st.idle_cost_drain_count || 0, 0)} veh · ${fmtNum(st.working_unbilled_count || 0, 0)} working-unbilled</div>
              </div>
              <div class="card ct-kpi kpi-service">
                <div class="ct-kpi-label">6. 🛠️ Service Cost</div>
                <div class="ct-kpi-val">${fmtRs(t.service_cost || 0)}</div>
                <div class="ct-kpi-sub">${fmtNum((t.counts && t.counts.services) || 0, 0)} service(s) · Dedicated Pillar</div>
              </div>
              <div class="card ct-kpi kpi-general">
                <div class="ct-kpi-label">7. Repairs &amp; Other Maint</div>
                <div class="ct-kpi-val">${fmtRs((t.general_repair_cost || 0) + (t.hose_repair_cost || 0) + (t.other_maintenance_cost || 0))}</div>
                <div class="ct-kpi-sub">Gen ${fmtRsCompact(t.general_repair_cost)} · Hose ${fmtRsCompact(t.hose_repair_cost)} · Oth ${fmtRsCompact(t.other_maintenance_cost)}</div>
              </div>
              <div class="card ct-kpi kpi-fuel-sep">
                <div class="ct-kpi-top"><span class="ct-kpi-label">⛽ Separate Fuel</span><span class="ct-not-deducted-badge">NOT DEDUCTED</span></div>
                <div class="ct-kpi-val">${fmtRs(t.fuel_cost)}</div>
                <div class="ct-kpi-sub">${fmtNum(t.fuel_litres, 1)} L · ${fmtNum(st.fuel_rows, 0)} slip(s)</div>
              </div>
            </div>

            <!-- 4-Section Report Manifest -->
            <div class="ct-report-preview-grid" style="grid-template-columns:repeat(auto-fit,minmax(210px,1fr));margin-bottom:14px">
              <div class="card" style="background:var(--surface-2);padding:12px">
                <div style="font-weight:700;margin-bottom:3px">1. Executive Summary</div>
                <div class="muted" style="font-size:12px">Active Net, Idle Drain, Overall Net (Excl. Fuel), Separate Fuel${m.report_type === 'year_end' ? ', 12-Month Matrix &amp; YoY' : ' &amp; Monthly Trend'}.</div>
              </div>
              <div class="card" style="background:var(--surface-2);padding:12px">
                <div style="font-weight:700;margin-bottom:3px">2. Section-wise Summary</div>
                <div class="muted" style="font-size:12px"><b>${st.sections_count}</b> section row(s) with 4 maintenance pillars (incl. dedicated Service), Active/Idle split &amp; Separate Fuel column.</div>
              </div>
              <div class="card" style="background:var(--surface-2);padding:12px">
                <div style="font-weight:700;margin-bottom:3px">3. Vehicle Summary (Active vs. Idle)</div>
                <div class="muted" style="font-size:12px"><b>${st.active_earning_count || 0}</b> Active Earning (3A) · <b>${st.idle_cost_drain_count || 0}</b> Idle/Non-Hiring Drain (3B) · <b>${st.fuel_only_count || 0}</b> Fuel-Only.</div>
              </div>
              <div class="card" style="background:var(--surface-2);padding:12px">
                <div style="font-weight:700;margin-bottom:3px">4. Vehicle Detailed Breakdown</div>
                <div class="muted" style="font-size:12px">${cfg.partCMode === 'summary_only'
                  ? 'Omitted (Summary Only selected).'
                  : `<b>${st.part_4_vehicles_count || st.part_c_vehicles_count}</b> vehicle(s) · <b>${fmtNum(st.total_detail_rows, 0)}</b> itemized rows (Gen ${fmtNum(st.general_rows, 0)}, Hose ${fmtNum(st.hose_rows, 0)}, Svc ${fmtNum(st.service_rows || 0, 0)}, Other ${fmtNum(st.other_maint_rows, 0)}, Hire ${fmtNum(st.hire_rows, 0)}, Separate Fuel ${fmtNum(st.fuel_rows, 0)}) · ~${st.estimated_pdf_pages} PDF pages.`}</div>
              </div>
            </div>

            ${topIdle.length ? `
              <div style="background:rgba(220,38,38,0.06);border:1px solid rgba(220,38,38,0.22);border-radius:8px;padding:10px 12px;margin-bottom:14px;font-size:12px">
                <div style="font-weight:700;color:#b91c1c;margin-bottom:4px">
                  ⚠️ Idle / Non-Hiring Cost-Drain Highlight (${st.idle_cost_drain_count} vehicle(s) = ${fmtRs(sp.idle_repair_drain)}):
                  <span style="font-weight:500;color:var(--text-muted)">
                    Truly Idle ${fmtRs(idb.truly_idle_hiring || 0)} · Working-Unbilled ${fmtRs(idb.working_unbilled_hiring || 0)} · Support ${fmtRs(idb.support_non_hiring || 0)}
                  </span>
                </div>
                <div style="display:flex;flex-wrap:wrap;gap:6px">
                  ${topIdle.slice(0, 6).map((v) => `
                    <span class="badge ${v.operational_status === 'WORKING_UNBILLED' ? 'amber' : 'red'}" style="font-size:11px">
                      ${esc(v.code)} (${esc(v.section_code || v.section_name)}): ${fmtRs(v.total_maintenance_cost)}${v.operational_status === 'WORKING_UNBILLED' ? ' · UNBILLED!' : ''}
                    </span>
                  `).join('')}
                </div>
              </div>
            ` : ''}

            <!-- Compact Section 2 Live Verification Table -->
            <div class="ct-table-scroll">
              <table class="table ct-table">
                <thead>
                  <tr>
                    <th>Section 2 Preview — ${cfg.groupBy === 'project' ? 'Project / Site' : 'Section'}</th>
                    <th class="num">Act / Idle</th>
                    <th class="num">General</th>
                    <th class="num">Hose</th>
                    <th class="num">Service</th>
                    <th class="num">Other Maint</th>
                    <th class="num">Total Maint</th>
                    <th class="num">Hiring Rev</th>
                    <th class="num">Active Net</th>
                    <th class="num">Idle Drain</th>
                    <th class="num">Overall Net (Excl. Fuel)</th>
                    <th class="num">Margin</th>
                    <th class="num ct-fuel-col-head">⛽ Fuel (Sep.)</th>
                  </tr>
                </thead>
                <tbody>
                  ${secs.length ? secs.map((s) => {
                    const ssp = s.financial_split || {};
                    const sc = ssp.counts || {};
                    return `
                      <tr class="${s.is_unallocated ? 'ct-unalloc-row' : ''}">
                        <td><b>${esc(s.name)}</b> <span class="muted" style="font-size:11px">${esc(s.code)}</span></td>
                        <td class="num">${s.is_unallocated ? '—' : `${sc.active_earning || 0} / ${sc.idle_cost_drain || 0}`}</td>
                        <td class="num">${fmtRs(s.general_repair_cost)}</td>
                        <td class="num ct-hose">${fmtRs(s.hose_repair_cost)}</td>
                        <td class="num ct-svc">${fmtRs(s.service_cost || 0)}</td>
                        <td class="num">${fmtRs(s.other_maintenance_cost)}</td>
                        <td class="num"><b>${fmtRs(s.total_maintenance_cost)}</b></td>
                        <td class="num ct-rev">${fmtRs(s.hiring_revenue)}</td>
                        <td class="num ct-pos">${s.is_unallocated ? '—' : fmtRs(ssp.active_fleet_net_profit || 0)}</td>
                        <td class="num ${(ssp.idle_repair_drain || 0) > 0 ? 'ct-neg' : 'muted'}">${s.is_unallocated ? '—' : fmtRs(ssp.idle_repair_drain || 0)}</td>
                        <td class="num ${s.net_profit_excl_fuel >= 0 ? 'ct-pos' : 'ct-neg'}"><b>${fmtRs(s.net_profit_excl_fuel)}</b></td>
                        <td class="num">${fmtPct(s.profit_margin_pct)}</td>
                        <td class="num ct-fuel-col">${fmtRs(s.fuel_cost)}</td>
                      </tr>
                    `;
                  }).join('') : '<tr><td colspan="13" class="muted" style="text-align:center;padding:16px">No financial activity in this report period/scope.</td></tr>'}
                </tbody>
                <tfoot>
                  <tr class="ct-tfoot-row">
                    <td><b>GRAND TOTAL</b></td>
                    <td class="num"><b>${st.active_earning_count || 0} / ${st.idle_cost_drain_count || 0}</b></td>
                    <td class="num"><b>${fmtRs(t.general_repair_cost)}</b></td>
                    <td class="num ct-hose"><b>${fmtRs(t.hose_repair_cost)}</b></td>
                    <td class="num ct-svc"><b>${fmtRs(t.service_cost || 0)}</b></td>
                    <td class="num"><b>${fmtRs(t.other_maintenance_cost)}</b></td>
                    <td class="num"><b>${fmtRs(t.total_maintenance_cost)}</b></td>
                    <td class="num ct-rev"><b>${fmtRs(t.hiring_revenue)}</b></td>
                    <td class="num ct-pos"><b>${fmtRs(sp.active_fleet_net_profit || 0)}</b></td>
                    <td class="num ct-neg"><b>${fmtRs(sp.idle_repair_drain || 0)}</b></td>
                    <td class="num ${(t.net_profit_excl_fuel || 0) >= 0 ? 'ct-pos' : 'ct-neg'}"><b>${fmtRs(t.net_profit_excl_fuel)}</b></td>
                    <td class="num"><b>${fmtPct(t.profit_margin_pct)}</b></td>
                    <td class="num ct-fuel-col"><b>${fmtRs(t.fuel_cost)}</b></td>
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>
        `;

        const rollBtn = qs('#ct_rpt_switch_rollup', pBox);
        if (rollBtn) {
          rollBtn.onclick = () => {
            cfg.partCMode = 'monthly_rollup';
            renderFinalReportsTab(container);
          };
        }
      }

      // Bind Report Builder Controls (100% CSP-Safe)
      qsa('[data-rpt-type]', container).forEach((b) => {
        b.onclick = () => {
          cfg.reportType = b.dataset.rptType;
          if (cfg.reportType === 'year_end') cfg.periodPreset = 'year';
          renderFinalReportsTab(container);
        };
      });
      qsa('[data-rpt-preset]', container).forEach((b) => {
        b.onclick = () => {
          cfg.periodPreset = b.dataset.rptPreset;
          renderFinalReportsTab(container);
        };
      });

      const rYear = qs('#ct_rpt_year', container);
      if (rYear) rYear.onchange = (e) => { cfg.year = Number(e.target.value); loadReportPreview(); };
      const rMonth = qs('#ct_rpt_month', container);
      if (rMonth) rMonth.onchange = (e) => { cfg.month = Number(e.target.value); loadReportPreview(); };
      const rQuarter = qs('#ct_rpt_quarter', container);
      if (rQuarter) rQuarter.onchange = (e) => { cfg.quarter = Number(e.target.value); loadReportPreview(); };
      const rFrom = qs('#ct_rpt_from', container);
      if (rFrom) rFrom.onchange = (e) => { cfg.from = e.target.value; loadReportPreview(); };
      const rTo = qs('#ct_rpt_to', container);
      if (rTo) rTo.onchange = (e) => { cfg.to = e.target.value; loadReportPreview(); };

      qs('#ct_rpt_group', container).onchange = (e) => {
        cfg.groupBy = e.target.value;
        loadReportPreview();
      };
      qs('#ct_rpt_project', container).onchange = (e) => {
        cfg.projectId = e.target.value;
        loadReportPreview();
      };
      qs('#ct_rpt_section', container).onchange = (e) => {
        cfg.sectionId = e.target.value;
        loadReportPreview();
      };
      qs('#ct_rpt_role', container).onchange = (e) => {
        cfg.fleetRole = e.target.value;
        loadReportPreview();
      };
      qs('#ct_rpt_asset', container).onchange = (e) => {
        cfg.assetId = e.target.value;
        loadReportPreview();
      };
      qs('#ct_rpt_partc', container).onchange = (e) => {
        cfg.partCMode = e.target.value;
        loadReportPreview();
      };
      qs('#ct_rpt_active_only', container).onchange = (e) => {
        cfg.hideZeroActivity = e.target.checked;
        loadReportPreview();
      };

      qs('#ct_rpt_sync_dash', container).onclick = () => {
        state.reportCfg = makeReportCfgFromDashboard();
        renderFinalReportsTab(container);
      };
      qs('#ct_rpt_open_basis', container).onclick = () => {
        state.showAdvancedBasis = true;
        qs('#ct_basis_drawer', content).style.display = 'flex';
        qs('#ct_basis_drawer', content).scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      };
      qs('#ct_rpt_btn_preview', container).onclick = () => loadReportPreview();

      qs('#ct_rpt_btn_print', container).onclick = () => {
        const qsStr = buildFinalReportQuery(cfg);
        window.open(`/api/reports/teardown/final-report/print.html?${qsStr}`, '_blank', 'noopener');
      };
      qs('#ct_rpt_btn_pdf', container).onclick = () => {
        const btn = qs('#ct_rpt_btn_pdf', container);
        const qsStr = buildFinalReportQuery(cfg);
        const slug = (state.reportPreview && state.reportPreview.meta && state.reportPreview.meta.filename_slug) || 'Cost-Teardown-Report';
        downloadBinaryReport(`/api/reports/teardown/final-report.pdf?${qsStr}`, `${slug}.pdf`, btn, '📄 Download PDF Report');
      };
      qs('#ct_rpt_btn_xlsx', container).onclick = () => {
        const btn = qs('#ct_rpt_btn_xlsx', container);
        const qsStr = buildFinalReportQuery(cfg);
        const slug = (state.reportPreview && state.reportPreview.meta && state.reportPreview.meta.filename_slug) || 'Cost-Teardown-Report';
        downloadBinaryReport(`/api/reports/teardown/final-report.xlsx?${qsStr}`, `${slug}.xlsx`, btn, '📥 Download Excel (.xlsx — 11 Sheets)');
      };

      loadReportPreview();
    }

    // -----------------------------------------------------------------------
    // Data Loader & Tab Router
    // -----------------------------------------------------------------------

    function renderActiveTab() {
      const body = qs('#ct_tab_body', content);
      if (!body) return;
      if (state.activeTab === 'vehicle') {
        loadVehicleDetail(body);
        return;
      }
      if (!state.summary) return;
      if (state.activeTab === 'sections') renderSectionsTab(body, state.summary);
      else if (state.activeTab === 'vehicles') renderVehiclesTab(body, state.summary);
      else if (state.activeTab === 'reports') renderFinalReportsTab(body);
    }

    let loadSeq = 0;
    async function loadSummaryAndRender() {
      const seq = ++loadSeq;
      syncUrlHash();
      updateTabHighlight();

      const body = qs('#ct_tab_body', content);
      if (state.activeTab !== 'vehicle') {
        body.innerHTML = `<div class="card muted" style="padding:28px;text-align:center">Calculating financial teardown for ${esc(state.mode)}...</div>`;
      }

      try {
        const data = await api(`/reports/teardown/summary?${buildSummaryQuery()}`);
        if (seq !== loadSeq) return;
        state.summary = data;
        renderActivityStrip(data);
        renderSiteContextBanner(data);
        renderDiagnosticsBanner(data);
        renderKpiRibbon(data);
        renderCharts(data);
        renderActiveTab();
      } catch (err) {
        if (seq !== loadSeq) return;
        qs('#ct_kpi_ribbon', content).innerHTML = `<div class="card err">Error loading Cost Teardown: ${esc(err.message)}</div>`;
        body.innerHTML = '';
      }
    }

    // -----------------------------------------------------------------------
    // Bind Persistent Event Handlers (100% CSP-Safe)
    // -----------------------------------------------------------------------

    qsa('[data-ct-mode]', content).forEach((btn) => {
      btn.onclick = () => {
        state.mode = btn.dataset.ctMode;
        if (state.mode !== 'yoy') state.vehiclePeriodMode = state.mode;
        renderPeriodControls();
        loadSummaryAndRender();
      };
    });

    qsa('[data-ct-group]', content).forEach((btn) => {
      btn.onclick = () => {
        state.groupBy = btn.dataset.ctGroup;
        renderPeriodControls();
        renderDimensionDropdown();
        loadSummaryAndRender();
      };
    });

    qsa('[data-ct-tab]', content).forEach((btn) => {
      btn.onclick = () => {
        state.activeTab = btn.dataset.ctTab;
        updateTabHighlight();
        syncUrlHash();
        if (state.activeTab !== 'vehicle' && state.activeTab !== 'reports' && state.summary) {
          renderCharts(state.summary);
        }
        renderActiveTab();
      };
    });

    qs('#ct_project_select', content).onchange = (e) => {
      state.projectId = e.target.value;
      state.siteStatusFilter = 'all';
      state.vehicleSiteScope = 'site';
      state.vehPage = 1;
      renderDimensionDropdown();
      loadSummaryAndRender();
    };

    qs('#ct_section_select', content).onchange = (e) => {
      state.sectionId = e.target.value;
      state.vehPage = 1;
      renderDimensionDropdown();
      loadSummaryAndRender();
    };

    qs('#ct_role_select', content).onchange = (e) => {
      state.fleetRole = e.target.value;
      state.vehPage = 1;
      renderDimensionDropdown();
      loadSummaryAndRender();
    };

    qsa('[data-ct-chartview]', content).forEach((btn) => {
      btn.onclick = () => {
        state.mainChartView = btn.dataset.ctChartview;
        if (state.summary) renderCharts(state.summary);
      };
    });

    let searchTimer = null;
    const searchInp = qs('#ct_search_input', content);
    searchInp.value = state.search;
    searchInp.oninput = (e) => {
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        state.search = e.target.value;
        state.vehPage = 1;
        renderDimensionDropdown();
        loadSummaryAndRender();
      }, 260);
    };

    qs('#ct_chk_active_only', content).onchange = (e) => {
      state.hideZeroActivity = e.target.checked;
      state.vehPage = 1;
      loadSummaryAndRender();
    };
    qs('#ct_chk_draft_bills', content).onchange = (e) => {
      state.includeDraftBills = e.target.checked;
      loadSummaryAndRender();
    };
    qs('#ct_btn_clear_filters', content).onclick = () => {
      state.sectionId = '';
      state.projectId = '';
      state.siteStatusFilter = 'all';
      state.fleetRole = '';
      state.activityStatus = 'all';
      state.search = '';
      searchInp.value = '';
      state.vehPage = 1;
      renderDimensionDropdown();
      loadSummaryAndRender();
    };

    qs('#ct_btn_basis_toggle', content).onclick = () => {
      state.showAdvancedBasis = !state.showAdvancedBasis;
      qs('#ct_basis_drawer', content).style.display = state.showAdvancedBasis ? 'flex' : 'none';
    };
    qs('#ct_rev_basis', content).onchange = (e) => { state.revenueBasis = e.target.value; loadSummaryAndRender(); };
    qs('#ct_hose_basis', content).onchange = (e) => { state.hoseBasis = e.target.value; loadSummaryAndRender(); };
    qs('#ct_pending_hose_basis', content).onchange = (e) => { state.pendingHoseBasis = e.target.value; loadSummaryAndRender(); };
    qs('#ct_chk_services', content).onchange = (e) => { state.includeServices = e.target.checked; loadSummaryAndRender(); };
    qs('#ct_chk_tb', content).onchange = (e) => { state.includeTyreBattery = e.target.checked; loadSummaryAndRender(); };
    qs('#ct_chk_drv_wages', content).onchange = (e) => { state.includeDriverWages = e.target.checked; loadSummaryAndRender(); };
    qs('#ct_thr_litres', content).onchange = (e) => {
      const v = Number(e.target.value);
      state.workingFuelLitres = Number.isFinite(v) && v >= 0 ? v : 50;
      loadSummaryAndRender();
    };
    qs('#ct_thr_slips', content).onchange = (e) => {
      const v = Number(e.target.value);
      state.workingFuelSlips = Number.isFinite(v) && v >= 1 ? Math.floor(v) : 3;
      loadSummaryAndRender();
    };

    qs('#ct_btn_reload', content).onclick = () => loadSummaryAndRender();
    qs('#ct_btn_open_reports', content).onclick = () => {
      state.reportCfg = makeReportCfgFromDashboard();
      state.activeTab = 'reports';
      updateTabHighlight();
      syncUrlHash();
      renderActiveTab();
      const tabBody = qs('#ct_tab_body', content);
      if (tabBody) tabBody.scrollIntoView({ behavior: 'smooth', block: 'start' });
    };
    const secMgrBtn = qs('#ct_btn_sections_mgr', content);
    if (secMgrBtn) {
      secMgrBtn.onclick = () => openSectionsManagerModal(async () => {
        state.meta = await api('/reports/teardown/periods');
        renderDimensionDropdown();
        loadSummaryAndRender();
      });
    }

    // Initial render
    renderPeriodControls();
    renderDimensionDropdown();
    updateTabHighlight();
    await loadSummaryAndRender();
  }

  if (typeof window !== 'undefined') {
    window.routes = window.routes || {};
    window.routes.teardown = renderCostTeardown;
  }
})();
