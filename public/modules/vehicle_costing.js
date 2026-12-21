'use strict';

/**
 * Native WorkshopOne Vehicle Costing & Master P&L Module
 *
 * Mounts at window.routes['vehicle-costing']
 * Integrates:
 * 1. Fleet-wide Monthly Costing & P&L Summary
 * 2. Printable Single-Vehicle Monthly Final Costing Report (combining Revenue, Workshop, Diesel, Driver Costs)
 * 3. Vehicle Hiring Revenue Entry & Management
 * 4. Driver & Other Vehicle Costs Entry & Management
 */

(function () {
  function notify(msg, kind = 'err') {
    if (typeof toast === 'function') toast(msg, kind);
    else console[kind === 'err' ? 'error' : 'log'](msg);
  }

  async function renderVehicleCosting(content) {
    const today = new Date().toISOString().slice(0, 7);
    const hashSp = new URLSearchParams((location.hash.split('?')[1]) || '');
    let selectedMonth = hashSp.get('month') || today;
    let selectedProjectId = hashSp.get('project_id') || hashSp.get('site_id') || '';
    let currentTab = 'fleet-summary';
    let fleetSummaryData = null;
    let selectedVehicleId = null;

    let siteList = [];
    try {
      const meta = await api('/reports/teardown/periods');
      if (meta && Array.isArray(meta.projects)) siteList = meta.projects;
    } catch (_) {}
    if (!siteList.length) {
      try {
        const ps = await api('/projects');
        if (Array.isArray(ps)) {
          siteList = ps.map((p) => ({ id: p.id, code: p.code, name: p.name, current_vehicle_count: p.asset_count || 0 }));
        }
      } catch (_) {}
    }
    const siteOptsHtml = `<option value="">All Sites / Projects (${siteList.length})</option>` +
      siteList.map((p) => {
        const cur = Number(p.current_vehicle_count || 0);
        return `<option value="${p.id}" ${String(p.id) === String(selectedProjectId) ? 'selected' : ''}>${esc(p.name)} (${cur === 0 ? '0 cur · Empty' : `${cur} cur`})</option>`;
      }).join('');

    content.innerHTML = `
      <div class="crumb"><a href="#/dashboard">Dashboard</a> / <a href="#/master-dashboard">Master Cockpit</a> / Vehicle Final Costing</div>
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;flex-wrap:wrap;gap:12px">
        <div>
          <h1 style="margin:0;font-size:24px;font-weight:700">Vehicle Costing &amp; Profitability P&amp;L</h1>
          <p class="muted" style="margin:4px 0 0 0">Authoritative combined costing: Hiring Revenue, Workshop Repairs, Diesel Burn, and Driver/Other Expenses</p>
        </div>
        <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
          <label style="font-size:12px;font-weight:600">Site:</label>
          <select id="costing_filter_project" class="input sm" style="max-width:225px">${siteOptsHtml}</select>
          <label style="font-size:12px;font-weight:600">Month:</label>
          <input type="month" id="costing_filter_month" class="input sm" value="${selectedMonth}" style="width:140px">
          <button class="btn sm" id="btn_sync_hire_to_costing" style="background:#059669;color:#fff;border-color:#059669">⚡ Sync from Hire Rate Cards</button>
          <button class="btn primary sm" id="btn_refresh_costing">🔄 Reload</button>
        </div>
      </div>

      <!-- Navigation Tabs -->
      <div class="tabs" style="display:flex;gap:4px;margin-bottom:16px;border-bottom:1px solid var(--border);flex-wrap:wrap">
        <button class="tab active" id="tab_fleet_summary" style="padding:8px 16px;font-weight:600;border:none;background:none;cursor:pointer;border-bottom:2px solid var(--primary,#0066ff)">📊 Fleet Summary</button>
        <button class="tab" id="tab_single_vehicle" style="padding:8px 16px;font-weight:600;border:none;background:none;cursor:pointer;color:var(--muted)">🚗 Single Vehicle Report</button>
        <button class="tab" id="tab_annual_vehicle" style="padding:8px 16px;font-weight:600;border:none;background:none;cursor:pointer;color:var(--muted)">📅 Annual P&amp;L, Fuel &amp; Hrs/KM</button>
        <button class="tab" id="tab_revenue" style="padding:8px 16px;font-weight:600;border:none;background:none;cursor:pointer;color:var(--muted)">💵 Hiring Revenue</button>
        <button class="tab" id="tab_driver_costs" style="padding:8px 16px;font-weight:600;border:none;background:none;cursor:pointer;color:var(--muted)">👨‍✈️ Driver &amp; Other Costs</button>
        <button class="tab" id="tab_hydraulic_recon" style="padding:8px 16px;font-weight:600;border:none;background:none;cursor:pointer;color:var(--muted)">⚖️ Hydraulic Reconciliation</button>
      </div>

      <!-- Tab Content Container -->
      <div id="costing_tab_content">Loading costing data...</div>
    `;

    function setActiveTab(tabId) {
      currentTab = tabId;
      ['fleet_summary', 'single_vehicle', 'annual_vehicle', 'revenue', 'driver_costs', 'hydraulic_recon'].forEach(t => {
        const btn = qs('#tab_' + t);
        if (btn) {
          if (t === tabId.replace(/-/g, '_')) {
            btn.style.borderBottom = '2px solid var(--primary,#0066ff)';
            btn.style.color = 'var(--text)';
            btn.classList.add('active');
          } else {
            btn.style.borderBottom = 'none';
            btn.style.color = 'var(--muted)';
            btn.classList.remove('active');
          }
        }
      });
      renderCurrentTab();
    }

    qs('#tab_fleet_summary').onclick = () => setActiveTab('fleet-summary');
    qs('#tab_single_vehicle').onclick = () => setActiveTab('single-vehicle');
    qs('#tab_annual_vehicle').onclick = () => setActiveTab('annual-vehicle');
    qs('#tab_revenue').onclick = () => setActiveTab('revenue');
    qs('#tab_driver_costs').onclick = () => setActiveTab('driver-costs');
    qs('#tab_hydraulic_recon').onclick = () => setActiveTab('hydraulic-recon');

    qs('#costing_filter_month').onchange = (e) => {
      selectedMonth = e.target.value;
      renderCurrentTab();
    };
    if (qs('#costing_filter_project')) {
      qs('#costing_filter_project').onchange = (e) => {
        selectedProjectId = e.target.value;
        renderCurrentTab();
      };
    }
    qs('#btn_refresh_costing').onclick = () => renderCurrentTab();
    if (qs('#btn_sync_hire_to_costing')) {
      qs('#btn_sync_hire_to_costing').onclick = async () => {
        try {
          const r = await api('/hire/sync-to-costing', { method: 'POST', body: { month: selectedMonth } });
          toast(`Synced ${r.generatedBills} new rental bills (${r.totalMonthBills} active for ${selectedMonth})!`);
          renderCurrentTab();
        } catch (err) {
          notify('Sync error: ' + err.message, 'err');
        }
      };
    }

    async function renderCurrentTab() {
      const container = qs('#costing_tab_content');
      if (!container) return;
      container.innerHTML = `<div class="card muted" style="padding:30px;text-align:center">Loading ${esc(currentTab)}...</div>`;

      try {
        if (currentTab === 'fleet-summary') {
          await renderFleetSummaryTab(container);
        } else if (currentTab === 'single-vehicle') {
          await renderSingleVehicleTab(container);
        } else if (currentTab === 'annual-vehicle') {
          await renderAnnualVehicleTab(container);
        } else if (currentTab === 'revenue') {
          await renderRevenueTab(container);
        } else if (currentTab === 'driver-costs') {
          await renderDriverCostsTab(container);
        } else if (currentTab === 'hydraulic-recon') {
          await renderHydraulicReconTab(container);
        }
      } catch (err) {
        container.innerHTML = `<div class="card" style="padding:20px;border-left:4px solid var(--red,#ef4444)">Error loading costing tab: ${esc(err.message)}</div>`;
      }
    }

    // --- Tab 1: Fleet Summary ---
    async function renderFleetSummaryTab(container) {
      const qStr = new URLSearchParams({ month: selectedMonth });
      if (selectedProjectId) qStr.set('project_id', selectedProjectId);
      const res = await api(`/vehicle-costing/fleet-summary?${qStr.toString()}`);
      fleetSummaryData = res;

      const totals = res.totals || {};
      const vehicles = res.vehicles || [];
      const hasSiteFilter = Boolean(res.project_id);
      const curSiteCnt = Number(res.current_assets_count || 0);
      const histSiteCnt = Number(res.transferred_out_assets_count || 0);
      const [selYr, selMo] = String(selectedMonth || '').split('-');

      let siteBannerHtml = '';
      if (hasSiteFilter) {
        const tdHref = `#/teardown?group_by=project&project_id=${res.project_id}&mode=month&year=${selYr || ''}&month=${Number(selMo) || 1}`;
        let bCls = '';
        let bMsg = `<b>📍 Site Scope: ${esc(res.project_name || 'Site #' + res.project_id)}</b> · <span class="ct-site-badge current">📍 Current: ${curSiteCnt}</span>${histSiteCnt > 0 ? ` <span class="ct-site-badge transferred">↗ Transferred Out: ${histSiteCnt}</span>` : ''} <span class="muted">Strict transaction-level attribution</span>`;
        if (curSiteCnt === 0 && histSiteCnt > 0) {
          bCls = 'amber';
          bMsg = `<span class="ct-site-badge empty" style="margin-right:6px">Empty Site Today (0 Current)</span><b>${esc(res.project_name || 'Site #' + res.project_id)}</b> — Displaying historical costs/revenue from <b>${histSiteCnt}</b> Transferred-Out vehicle${histSiteCnt === 1 ? '' : 's'} for ${esc(selectedMonth)}.`;
        } else if (vehicles.length === 0) {
          bCls = 'slate';
          bMsg = `<b>📍 ${esc(res.project_name || 'Site #' + res.project_id)}</b> — Zero vehicles or transactions recorded for ${esc(selectedMonth)} (explicit Rs 0.00 totals).`;
        }
        siteBannerHtml = `
          <div class="ct-site-banner ${bCls}">
            <div>${bMsg}</div>
            <div class="ct-site-banner-actions">
              <a class="btn sm" href="${tdHref}">📊 Open in Cost Teardown →</a>
              <button type="button" class="btn sm" id="vc_site_clear">× All Sites</button>
            </div>
          </div>
        `;
      }

      container.innerHTML = `
        ${siteBannerHtml}
        <!-- KPI Cards -->
        <div style="display:grid;grid-template-columns:repeat(auto-fit, minmax(200px, 1fr));gap:12px;margin-bottom:16px">
          <div class="card" style="padding:14px;border-left:4px solid var(--primary,#0066ff)">
            <div class="muted" style="font-size:11px;font-weight:600">HIRING REVENUE</div>
            <div style="font-size:20px;font-weight:800;margin-top:4px;color:var(--primary,#0066ff)">${moneyC(totals.total_hiring_revenue || 0)}</div>
          </div>
          <div class="card" style="padding:14px;border-left:4px solid var(--cost-amber,#b45309)">
            <div class="muted" style="font-size:11px;font-weight:600">WORKSHOP REPAIRS &amp; SERVICE</div>
            <div style="font-size:20px;font-weight:800;margin-top:4px;color:var(--cost-amber,#b45309)">${moneyC(totals.total_repair_cost || 0)}</div>
            ${(totals.total_service_cost || 0) > 0 ? `<div class="muted" style="font-size:10.5px;margin-top:2px">Incl. Service: <b class="ct-svc">${moneyC(totals.total_service_cost)}</b></div>` : ''}
          </div>
          <div class="card" style="padding:14px;border-left:4px solid var(--cost-diesel,#4f46e5)">
            <div class="muted" style="font-size:11px;font-weight:600">DIESEL COST (${num(totals.total_diesel_litres || 0)} L)</div>
            <div style="font-size:20px;font-weight:800;margin-top:4px;color:var(--cost-diesel,#4f46e5)">${moneyC(totals.total_diesel_cost || 0)}</div>
          </div>
          <div class="card" style="padding:14px;border-left:4px solid var(--cost-driver,#be185d)">
            <div class="muted" style="font-size:11px;font-weight:600">DRIVER &amp; OTHER COSTS</div>
            <div style="font-size:20px;font-weight:800;margin-top:4px;color:var(--cost-driver,#be185d)">${moneyC(totals.total_driver_other_cost || 0)}</div>
          </div>
          <div class="card" style="padding:14px;border-left:4px solid ${(totals.total_net_profit || 0) >= 0 ? 'var(--cost-pos,#047857)' : 'var(--cost-neg,#dc2626)'}">
            <div class="muted" style="font-size:11px;font-weight:600">NET FLEET PROFIT / LOSS</div>
            <div style="font-size:20px;font-weight:800;margin-top:4px;color:${(totals.total_net_profit || 0) >= 0 ? 'var(--cost-pos,#047857)' : 'var(--cost-neg,#dc2626)'}">${moneyC(totals.total_net_profit || 0)}</div>
          </div>
          <div class="card" style="padding:14px;border-left:4px solid #dc2626">
            <div class="muted" style="font-size:11px;font-weight:600">BREAKDOWN IMPACT (LESS BD = LESS COST)</div>
            <div style="font-size:20px;font-weight:800;margin-top:4px;color:#dc2626">${moneyC(totals.total_breakdown_impact || 0)}</div>
            <div class="muted" style="font-size:10.5px;margin-top:2px">${num(totals.total_breakdown_days || 0)} BD d · ${num(totals.fleet_availability_percent != null ? totals.fleet_availability_percent : 100)}% Avail · Lost Hire ${moneyC(totals.total_lost_hire_revenue || 0)}</div>
          </div>
        </div>

        <!-- Filter and Search -->
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;gap:10px;flex-wrap:wrap">
          <input type="text" id="costing_search_input" class="input sm" placeholder="Search vehicle code, reg no, category..." style="width:280px">
          <div class="muted" style="font-size:12px">${vehicles.length} vehicle${vehicles.length === 1 ? '' : 's'}${hasSiteFilter ? ` at ${esc(res.project_name || 'selected site')} (${curSiteCnt} cur · ${histSiteCnt} hist)` : ' in fleet summary'}</div>
        </div>

        <!-- Table -->
        <div class="card" style="overflow-x:auto;padding:0">
          <table class="table" style="width:100%;margin:0;font-size:13px" id="costing_fleet_table">
            <thead>
              <tr>
                <th>Asset Code</th>
                <th>Registration</th>
                <th>Category / Site Status</th>
                <th style="text-align:right">Revenue</th>
                <th style="text-align:right">Repair / Service</th>
                <th style="text-align:right">BD / Avail</th>
                <th style="text-align:right">Lost Hire</th>
                <th style="text-align:right">Diesel (L)</th>
                <th style="text-align:right">Diesel Cost</th>
                <th style="text-align:right">Driver/Other</th>
                <th style="text-align:right">Net Profit / Loss</th>
                <th style="text-align:center">Action</th>
              </tr>
            </thead>
            <tbody>
              ${vehicles.length ? vehicles.slice(0, 150).map(v => {
                const profit = v.net_profit || 0;
                const profitColor = profit > 0 ? 'var(--cost-pos,#047857)' : (profit < 0 ? 'var(--cost-neg,#dc2626)' : 'inherit');
                const vId = v.id || v.asset_id;
                const bdDays = v.breakdown_days || 0;
                const availPct = v.availability_percent != null ? v.availability_percent : 100;
                let siteStatusSub = '';
                if (hasSiteFilter) {
                  siteStatusSub = v.is_transferred_out
                    ? `<div style="margin-top:2px"><span class="ct-site-badge transferred">↗ Transferred Out</span> <span class="muted" style="font-size:10.5px">Now: ${esc(v.current_project_name || 'Unassigned')}</span></div>`
                    : `<div style="margin-top:2px"><span class="ct-site-badge current">📍 Current</span></div>`;
                }
                return `
                  <tr class="${v.is_transferred_out ? 'ct-transferred-row' : ''}">
                    <td><b>${esc(v.code || '-')}</b></td>
                    <td>${esc(v.registration || '-')}</td>
                    <td class="muted">${esc(v.category || '-')}${siteStatusSub}</td>
                    <td style="text-align:right;color:var(--primary,#0066ff)">${money(v.hiring_revenue || 0)}</td>
                    <td style="text-align:right;color:var(--cost-amber,#b45309)">
                      ${money(v.repair_cost || 0)}
                      ${(v.service_cost || 0) > 0 ? `<div style="font-size:10.5px" class="ct-svc">Svc ${money(v.service_cost)}</div>` : ''}
                    </td>
                    <td style="text-align:right;white-space:nowrap">${bdDays > 0 ? `<span class="badge red" style="font-size:10.5px">${bdDays}d · ${availPct}%</span>` : `<span class="muted">${availPct}%</span>`}</td>
                    <td style="text-align:right;color:${v.lost_hire_revenue > 0 ? '#dc2626' : 'var(--muted)'}">${money(v.lost_hire_revenue || 0)}</td>
                    <td style="text-align:right">${num(v.diesel_litres || 0)}</td>
                    <td style="text-align:right;color:var(--cost-diesel,#4f46e5)">${money(v.diesel_cost || 0)}</td>
                    <td style="text-align:right;color:var(--cost-driver,#be185d)">${money(v.driver_other_cost || 0)}</td>
                    <td style="text-align:right;font-weight:700;color:${profitColor}">${money(profit)}</td>
                    <td style="text-align:center">
                      <button class="btn sm" data-view-report="${vId}" style="padding:2px 8px;font-size:11px">📄 Costing Report</button>
                    </td>
                  </tr>
                `;
              }).join('') : `<tr><td colspan="12" class="ct-empty-state">${hasSiteFilter ? `No vehicles with recorded transactions at <b>${esc(res.project_name || 'this site')}</b> for ${esc(selectedMonth)}.` : 'No vehicle costing data recorded for this month.'}</td></tr>`}
            </tbody>
          </table>
        </div>
      `;

      const vcClear = qs('#vc_site_clear', container);
      if (vcClear) {
        vcClear.onclick = () => {
          selectedProjectId = '';
          if (qs('#costing_filter_project')) qs('#costing_filter_project').value = '';
          renderCurrentTab();
        };
      }

      // Wire search filter
      qs('#costing_search_input').oninput = (e) => {
        const q = e.target.value.toLowerCase();
        const rows = qsa('#costing_fleet_table tbody tr');
        rows.forEach(r => {
          r.style.display = r.textContent.toLowerCase().includes(q) ? '' : 'none';
        });
      };

      // Wire action buttons
      qsa('#costing_fleet_table [data-view-report]').forEach(btn => {
        btn.onclick = () => {
          selectedVehicleId = btn.getAttribute('data-view-report');
          setActiveTab('single-vehicle');
        };
      });
    }

    // --- Tab 2: Single Vehicle Costing Report ---
    async function renderSingleVehicleTab(container) {
      if (!selectedVehicleId) {
        // Look up first vehicle with data from summary
        if (fleetSummaryData && fleetSummaryData.vehicles && fleetSummaryData.vehicles.length) {
          selectedVehicleId = fleetSummaryData.vehicles[0].id || fleetSummaryData.vehicles[0].asset_id;
        } else {
          selectedVehicleId = 1;
        }
      }

      const rep = await api(`/vehicle-costing/single-vehicle?asset_id=${selectedVehicleId}&month=${selectedMonth}`);
      const asset = rep.asset || {};
      const financial = rep.summary || rep.financial || {};
      const breakdown = rep.breakdown || {};
      const repairIssues = breakdown.repair_costs ? (breakdown.repair_costs.store_issues || []) : (breakdown.issues || []);
      const dieselIssues = breakdown.diesel_costs ? (breakdown.diesel_costs.issues || []) : (breakdown.fuel_issues || []);
      const profit = financial.net_profit || 0;
      const profitColor = profit >= 0 ? 'var(--cost-pos,#047857)' : 'var(--cost-neg,#dc2626)';

      container.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;flex-wrap:wrap;gap:10px">
          <div style="display:flex;gap:8px;align-items:center">
            <label style="font-size:12px;font-weight:600">Select Vehicle:</label>
            <select id="single_vehicle_picker" class="input sm" style="width:280px">
              ${(fleetSummaryData && fleetSummaryData.vehicles || []).map(v => {
                const vid = v.id || v.asset_id;
                return `<option value="${vid}" ${String(vid) === String(selectedVehicleId) ? 'selected' : ''}>${esc(v.code)} - ${esc(v.registration || v.category || '')}</option>`;
              }).join('')}
            </select>
          </div>
          <button class="btn primary sm" id="btn_print_costing_sheet">🖨️ Print Costing Sheet</button>
        </div>

        <!-- Printable Costing Sheet Section -->
        <div id="printable_costing_card" class="card" style="padding:24px;background:var(--surface);color:var(--text);border:1px solid var(--border);border-radius:8px">
          <!-- Letterhead -->
          <div style="display:flex;justify-content:space-between;border-bottom:2px solid var(--border);padding-bottom:14px;margin-bottom:16px">
            <div>
              <h2 style="margin:0;font-size:20px;font-weight:800;letter-spacing:0.5px;color:var(--text)">CENTRAL WORKSHOP &amp; FLEET MANAGEMENT</h2>
              <div class="muted" style="font-size:12px;margin-top:2px">Authoritative Monthly Vehicle Operational &amp; Financial Costing Statement</div>
            </div>
            <div style="text-align:right">
              <div style="font-size:14px;font-weight:700;color:var(--text)">PERIOD: ${esc(rep.month || selectedMonth)}</div>
              <div class="muted" style="font-size:11px">Generated: ${new Date().toLocaleDateString('en-GB')}</div>
            </div>
          </div>

          <!-- Vehicle Meta Box -->
          <div style="display:grid;grid-template-columns:repeat(auto-fit, minmax(180px, 1fr));gap:12px;padding:12px 14px;background:var(--surface-2);border:1px solid var(--border);border-radius:6px;margin-bottom:20px;color:var(--text)">
            <div><span class="muted" style="font-size:11px;font-weight:600">ASSET CODE:</span><br><b>${esc(asset.code || '-')}</b></div>
            <div><span class="muted" style="font-size:11px;font-weight:600">REGISTRATION NO:</span><br><b>${esc(asset.registration || '-')}</b></div>
            <div><span class="muted" style="font-size:11px;font-weight:600">CATEGORY / MAKE:</span><br><b>${esc(asset.category || '-')}</b></div>
            <div><span class="muted" style="font-size:11px;font-weight:600">CURRENT METER:</span><br><b>${num(asset.current_hours || 0)} hrs / km</b></div>
            <div><span class="muted" style="font-size:11px;font-weight:600">ALLOCATED PROJECT:</span><br><b>${esc(asset.project_name || 'Central Workshop')}</b></div>
            <div><span class="muted" style="font-size:11px;font-weight:600">AVAILABILITY / REPAIR DAYS:</span><br><b>${num(financial.availability_percent != null ? financial.availability_percent : 100)}% (${num(financial.breakdown_days || 0)} BD d)</b></div>
          </div>

          <!-- Financial Statement P&L Summary Table -->
          <h3 style="margin:0 0 8px 0;font-size:15px;font-weight:700;color:var(--text);text-transform:none;letter-spacing:0">1. Operational Contribution &amp; Net Margin Statement</h3>
          <table class="table" style="width:100%;margin-bottom:24px;border:1px solid var(--border)">
            <thead>
              <tr>
                <th>Cost / Revenue Component</th>
                <th>Reference Details</th>
                <th style="text-align:right">Amount (LKR)</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td><b>(+) Gross Vehicle Hiring Revenue</b></td>
                <td class="muted">Monthly machine hire, client billing &amp; hourly rental</td>
                <td style="text-align:right;font-weight:700;color:var(--primary,#0066ff)">${moneyC(financial.hiring_revenue || 0)}</td>
              </tr>
              <tr>
                <td><b>(−) Workshop Maintenance &amp; Spare Parts</b></td>
                <td class="muted">Direct material issues, job card parts, filters and servicing</td>
                <td style="text-align:right;font-weight:700;color:var(--cost-amber,#b45309)">${moneyC(financial.repair_cost || 0)}</td>
              </tr>
              <tr>
                <td><b>(−) Diesel Fuel Consumption</b></td>
                <td class="muted">Total ${num(financial.diesel_litres || 0)} Litres dispensed via Bowser/Bulk Tanks</td>
                <td style="text-align:right;font-weight:700;color:var(--cost-diesel,#4f46e5)">${moneyC(financial.diesel_cost || 0)}</td>
              </tr>
              <tr>
                <td><b>(−) Driver Salary, Bata &amp; Other Expenses</b></td>
                <td class="muted">Operator salaries, daily allowance/bata &amp; statutory vehicle costs</td>
                <td style="text-align:right;font-weight:700;color:var(--cost-driver,#be185d)">${moneyC(financial.driver_other_cost || 0)}</td>
              </tr>
              <tr style="border-top:2px solid var(--border);background:var(--surface-2);color:var(--text);font-size:15px">
                <td><b>(=) FINAL NET OPERATING PROFIT / LOSS</b></td>
                <td class="muted">Revenue − Total Operational Costs</td>
                <td style="text-align:right;font-weight:900;color:${profitColor}">${moneyC(profit)}</td>
              </tr>
              ${(financial.breakdown_days || 0) > 0 || (financial.repair_cost || 0) > 0 ? `
              <tr style="background:rgba(220,38,38,0.05)">
                <td><b style="color:#b91c1c">Company Breakdown Cost Impact (Non-Billable)</b></td>
                <td class="muted">${num(financial.breakdown_days || 0)} BD day(s) (${num(financial.availability_percent != null ? financial.availability_percent : 100)}% Avail) · Repairs ${moneyC(financial.repair_cost || 0)} + Lost Hire ${moneyC(financial.lost_hire_revenue || 0)}</td>
                <td style="text-align:right;font-weight:800;color:#b91c1c">${moneyC(financial.total_breakdown_impact || 0)}</td>
              </tr>
              ` : ''}
              ${(rep.breakdown && rep.breakdown.hydraulic_hose && rep.breakdown.hydraulic_hose.count > 0) ? (() => {
                const hh = rep.breakdown.hydraulic_hose;
                const verCnt = Number(hh.verified_count || 0);
                const verTot = Number(hh.verified_total || 0);
                const penCnt = Number(hh.pending_count || 0);
                const penTot = Number(hh.pending_total || 0);
                const excCnt = Number(hh.excluded_count || 0);
                const excTot = Number(hh.excluded_total || 0);
                let titleTxt = '🔩 Hydraulic Hose Shop (Pending Finance Reconciliation)';
                if (verCnt > 0 && penCnt === 0) titleTxt = '🔩 Hydraulic Hose Shop (Verified — Folded into Repair Cost)';
                else if (verCnt > 0 && penCnt > 0) titleTxt = '🔩 Hydraulic Hose Shop (Partially Reconciled)';
                else if (verCnt === 0 && penCnt === 0 && excCnt > 0) titleTxt = '🔩 Hydraulic Hose Shop (Excluded Duplicate / Overhead)';
                const parts = [];
                if (verCnt > 0) parts.push(`<b style="color:#047857">Verified &amp; Folded: ${moneyC(verTot)} (${verCnt})</b>`);
                if (penCnt > 0) parts.push(`<b style="color:#b45309">Pending Review: ${moneyC(penTot)} (${penCnt})</b>`);
                if (excCnt > 0) parts.push(`Excluded: ${moneyC(excTot)} (${excCnt})`);
                parts.push(`Market savings: ${moneyC(hh.market_savings || 0)}`);
                return `
              <tr style="background:rgba(79,70,229,0.05)">
                <td><b style="color:#4338ca">${titleTxt}</b></td>
                <td class="muted">${num(hh.count)} finalized internal bill(s) · ${parts.join(' · ')}${hh.double_count_warning ? ' · <b style="color:#b45309">⚠ Potential overlap with WorkshopOne hose/hydraulic job or issue</b>' : ''} <button type="button" class="btn sm" id="btn_goto_hyd_recon" style="margin-left:6px;padding:2px 8px;font-size:11px">⚖️ Reconcile →</button></td>
                <td style="text-align:right;font-weight:800;color:#4338ca">${moneyC(verCnt > 0 ? verTot : (hh.total || 0))}</td>
              </tr>`;
              })() : ''}
            </tbody>
          </table>

          <!-- 2. Itemized Workshop Issues -->
          <h3 style="margin:0 0 8px 0;font-size:15px;font-weight:700;color:var(--text);text-transform:none;letter-spacing:0">2. Itemized Workshop Material Issues &amp; Job Card Spares</h3>
          <div style="overflow-x:auto;margin-bottom:24px;border:1px solid var(--border);border-radius:6px">
            <table class="table" style="width:100%;font-size:12px;margin:0">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Issue Slip</th>
                  <th>Item / Spare Part Name</th>
                  <th>Recipient</th>
                  <th style="text-align:right">Qty</th>
                  <th style="text-align:right">Unit Price</th>
                  <th style="text-align:right">Total (LKR)</th>
                </tr>
              </thead>
              <tbody>
                ${repairIssues.length === 0 ? '<tr><td colspan="7" class="muted" style="text-align:center;padding:12px">No workshop material issues recorded for this vehicle in this period.</td></tr>' :
                  repairIssues.map(it => `
                    <tr>
                      <td>${esc(it.date || it.issue_date || '-')}</td>
                      <td>${esc(it.slip_no || it.issue_no || '-')}</td>
                      <td><b>${esc(it.item_name || it.description || '-')}</b></td>
                      <td class="muted">${esc(it.recipient || it.recipient_name || '-')}</td>
                      <td style="text-align:right">${num(it.quantity || it.qty || 1)}</td>
                      <td style="text-align:right">${money(it.unit_price || 0)}</td>
                      <td style="text-align:right;font-weight:600">${money(it.total_cost || it.total_price || (it.quantity * it.unit_price) || 0)}</td>
                    </tr>
                  `).join('')
                }
              </tbody>
            </table>
          </div>

          <!-- 3. Itemized Diesel Dispense Logs -->
          <h3 style="margin:0 0 8px 0;font-size:15px;font-weight:700;color:var(--text);text-transform:none;letter-spacing:0">3. Itemized Diesel Dispense &amp; Bowser Fuel Logs</h3>
          <div style="overflow-x:auto;border:1px solid var(--border);border-radius:6px">
            <table class="table" style="width:100%;font-size:12px;margin:0">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Slip No</th>
                  <th>Dispensing Bowser / Tank</th>
                  <th>Meter Reading</th>
                  <th style="text-align:right">Litres</th>
                  <th style="text-align:right">Rate / Litre</th>
                  <th style="text-align:right">Total Cost (LKR)</th>
                </tr>
              </thead>
              <tbody>
                ${dieselIssues.length === 0 ? '<tr><td colspan="7" class="muted" style="text-align:center;padding:12px">No diesel dispense logs recorded for this vehicle in this period.</td></tr>' :
                  dieselIssues.map(f => `
                    <tr>
                      <td>${esc(f.issue_date || f.date || '-')}</td>
                      <td><b>${esc(f.issue_no || f.slip_no || '-')}</b></td>
                      <td class="muted">${esc(f.tank_name || f.bowser_name || 'Bowser')}</td>
                      <td>${num(f.meter_reading || 0)}</td>
                      <td style="text-align:right">${num(f.litres || 0)} L</td>
                      <td style="text-align:right">${money(f.unit_price || (f.price_per_litre_cents ? f.price_per_litre_cents / 100 : 0))}</td>
                      <td style="text-align:right;font-weight:600">${money(f.total_price || (f.cost_cents ? f.cost_cents / 100 : 0))}</td>
                    </tr>
                  `).join('')
                }
              </tbody>
            </table>
          </div>

          ${(rep.breakdown && rep.breakdown.hydraulic_hose && rep.breakdown.hydraulic_hose.count > 0) ? `
          <!-- 4. Hydraulic Hose Shop Internal Bills (Double-Count Guarded & Reconciled) -->
          <div style="display:flex;justify-content:space-between;align-items:center;margin:24px 0 8px 0;gap:8px;flex-wrap:wrap">
            <h3 style="margin:0;font-size:15px;font-weight:700;color:var(--text);text-transform:none;letter-spacing:0">4. Hydraulic Hose Shop Internal Bills (Verified P&amp;L: ${moneyC(rep.breakdown.hydraulic_hose.verified_total || 0)} · Pending: ${moneyC(rep.breakdown.hydraulic_hose.pending_total || 0)})</h3>
            <button type="button" class="btn sm" id="btn_goto_hyd_recon_2">⚖️ Open Hydraulic Reconciliation Queue →</button>
          </div>
          ${rep.breakdown.hydraulic_hose.double_count_warning ? `
            <div style="background:#fffbeb;border:1px solid #fde68a;border-left:4px solid #f59e0b;color:#92400e;padding:10px 14px;border-radius:6px;margin-bottom:10px;font-size:12px">
              <b>⚠ Double-Count Guard:</b> This vehicle also has ${(rep.breakdown.hydraulic_hose.potential_overlaps || []).length} WorkshopOne job card / store issue mentioning "hydraulic" or "hose" in this period
              (${(rep.breakdown.hydraulic_hose.potential_overlaps || []).slice(0, 3).map(o => `${esc(o.ref)}: ${esc(o.description || '')}`).join(' · ')}).
              Review in the Hydraulic Reconciliation tab to approve or exclude duplicates.
            </div>
          ` : ''}
          <div style="overflow-x:auto;border:1px solid var(--border);border-radius:6px">
            <table class="table" style="width:100%;font-size:12px;margin:0">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Hydraulic Invoice #</th>
                  <th>Machine Label</th>
                  <th>P&amp;L Reconciliation</th>
                  <th style="text-align:right">Our Cost (LKR)</th>
                  <th style="text-align:right">Internal Bill (LKR)</th>
                  <th style="text-align:right">Outside Benchmark (LKR)</th>
                </tr>
              </thead>
              <tbody>
                ${(rep.breakdown.hydraulic_hose.invoices || []).map(hi => {
                  const st = hi.W1CostStatus || 'PENDING_REVIEW';
                  const stBadge = (st === 'INCLUDE_OUR_COST' || st === 'INCLUDE_BILLED')
                    ? `<span class="badge ok">Verified (${st === 'INCLUDE_OUR_COST' ? 'Shop Cost' : 'Billed'})</span>`
                    : (st === 'EXCLUDE_DUPLICATE' || st === 'SHOP_OVERHEAD')
                      ? '<span class="badge">Excluded</span>'
                      : '<span class="badge warn">Pending Review</span>';
                  return `
                  <tr>
                    <td>${esc(hi.InvoiceDate || '-')}</td>
                    <td><a href="/api/hydraulic/invoices/${hi.InvoiceID}/html" target="_blank" rel="noreferrer"><b>${esc(hi.InvoiceNo || '-')}</b></a></td>
                    <td class="muted">${esc(hi.MachineName || hi.MachineCode || '-')}</td>
                    <td>${stBadge}</td>
                    <td style="text-align:right">${money(hi.OurCostTotal || 0)}</td>
                    <td style="text-align:right;font-weight:700;color:#4338ca">${money(hi.GrandTotal || 0)}</td>
                    <td style="text-align:right" class="muted">${money(hi.OutsideMarketTotal || 0)}</td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>
          ` : ''}
        </div>
      `;

      // Wire vehicle picker
      qs('#single_vehicle_picker').onchange = (e) => {
        selectedVehicleId = e.target.value;
        renderSingleVehicleTab(container);
      };
      if (qs('#btn_goto_hyd_recon')) qs('#btn_goto_hyd_recon').onclick = () => setActiveTab('hydraulic-recon');
      if (qs('#btn_goto_hyd_recon_2')) qs('#btn_goto_hyd_recon_2').onclick = () => setActiveTab('hydraulic-recon');

      // Wire Print Button
      qs('#btn_print_costing_sheet').onclick = () => {
        const printContent = qs('#printable_costing_card').innerHTML;
        const printWin = window.open('', '_blank', 'width=900,height=750');
        if (!printWin) {
          notify('Pop-up blocked — allow pop-ups to print this report.');
          return;
        }
        printWin.document.write(`
          <!DOCTYPE html>
          <html>
          <head>
            <title>Vehicle Costing Report - ${esc(asset.code || '')}</title>
            <style>
              :root { --surface: #ffffff; --surface-2: #f1f5f9; --border: #cbd5e1; --text: #111827; --muted: #4b5563; --primary: #0052cc; --cost-amber: #b45309; --cost-diesel: #4f46e5; --cost-driver: #be185d; --cost-pos: #047857; --cost-neg: #dc2626; }
              body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; background: #fff; color: #111827; padding: 20px; line-height: 1.4; }
              table { width: 100%; border-collapse: collapse; margin-top: 8px; font-size: 12px; }
              th, td { border: 1px solid #cbd5e1; padding: 6px 10px; text-align: left; }
              th { background: #f1f5f9; color: #334155; }
              .muted { color: #4b5563; font-size: 11px; }
              @media print {
                body { padding: 0; }
                button { display: none !important; }
              }
            </style>
          </head>
          <body>
            ${printContent}
            <div style="margin-top:40px;display:flex;justify-content:space-between;padding-top:20px;font-size:12px">
              <div>____________________________<br>Prepared By (Cost Accountant)</div>
              <div>____________________________<br>Certified By (Mechanical Engineer)</div>
              <div>____________________________<br>Approved By (Managing Director)</div>
            </div>
          </body>
          </html>
        `);
        printWin.document.close();
        printWin.focus();
        setTimeout(() => printWin.print(), 300);
      };
    }

    // --- Tab 3: Hiring Revenue Management ---
    async function renderRevenueTab(container) {
      const res = await api(`/vehicle-costing/hiring-revenue?month=${selectedMonth}`);
      const rows = res.rows || [];

      container.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;flex-wrap:wrap;gap:12px">
          <div>
            <h2 style="margin:0;font-size:18px;font-weight:700">Vehicle Hiring Revenue Entries</h2>
            <div class="muted" style="font-size:12px">Record machine rental contracts, hourly billable work, and project hiring revenues</div>
          </div>
          <button class="btn primary sm" id="btn_new_revenue_entry">+ Record Hiring Revenue</button>
        </div>

        <div class="card" style="padding:0;overflow-x:auto">
          <table class="table" style="width:100%;margin:0;font-size:13px">
            <thead>
              <tr>
                <th>Date</th>
                <th>Vehicle Code</th>
                <th>Project / Hirer</th>
                <th>Rate Basis</th>
                <th style="text-align:right">Hours / Days</th>
                <th style="text-align:right">Rate (LKR)</th>
                <th style="text-align:right">Total Revenue (LKR)</th>
                <th>Notes</th>
              </tr>
            </thead>
            <tbody>
              ${rows.length === 0 ? '<tr><td colspan="8" class="muted" style="text-align:center;padding:20px">No hiring revenue entries recorded for this month.</td></tr>' :
                rows.map(r => `
                  <tr>
                    <td>${esc(r.revenue_date || '-')}</td>
                    <td><b>${esc(r.asset_code || '-')}</b></td>
                    <td>${esc(r.project_name || r.hirer_name || '-')}</td>
                    <td><span class="badge blue">${esc(r.rate_type || 'HOURLY')}</span></td>
                    <td style="text-align:right">${num(r.hours_or_days || 0)}</td>
                    <td style="text-align:right">${money(r.rate || 0)}</td>
                    <td style="text-align:right;font-weight:700;color:var(--primary,#0066ff)">${moneyC(r.total_revenue || 0)}</td>
                    <td class="muted">${esc(r.notes || '-')}</td>
                  </tr>
                `).join('')
              }
            </tbody>
          </table>
        </div>
      `;

      qs('#btn_new_revenue_entry').onclick = () => showRevenueEntryModal();
    }

    // --- Tab 4: Driver & Other Costs ---
    async function renderDriverCostsTab(container) {
      const res = await api(`/vehicle-costing/driver-costs?month=${selectedMonth}`);
      const rows = res.rows || [];

      container.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:16px;flex-wrap:wrap;gap:12px">
          <div>
            <h2 style="margin:0;font-size:18px;font-weight:700">Driver Salaries &amp; Vehicle Operating Expenses</h2>
            <div class="muted" style="font-size:12px">Track operator wages, OT/bata, road tax, insurance, and direct machine overheads</div>
          </div>
          <button class="btn primary sm" id="btn_new_driver_cost_entry">+ Record Driver / Vehicle Cost</button>
        </div>

        <div class="card" style="padding:0;overflow-x:auto">
          <table class="table" style="width:100%;margin:0;font-size:13px">
            <thead>
              <tr>
                <th>Date</th>
                <th>Vehicle Code</th>
                <th>Cost Category</th>
                <th>Recipient / Payee</th>
                <th style="text-align:right">Amount (LKR)</th>
                <th>Reference / Description</th>
              </tr>
            </thead>
            <tbody>
              ${rows.length === 0 ? '<tr><td colspan="6" class="muted" style="text-align:center;padding:20px">No driver or other vehicle costs recorded for this month.</td></tr>' :
                rows.map(r => `
                  <tr>
                    <td>${esc(r.cost_date || '-')}</td>
                    <td><b>${esc(r.asset_code || '-')}</b></td>
                    <td><span class="badge ${r.cost_type === 'SALARY' ? 'green' : 'amber'}">${esc(r.cost_type || 'DRIVER_EXPENSE')}</span></td>
                    <td>${esc(r.driver_name || r.payee || '-')}</td>
                    <td style="text-align:right;font-weight:700;color:var(--cost-driver,#be185d)">${moneyC(r.amount || 0)}</td>
                    <td class="muted">${esc(r.description || r.notes || '-')}</td>
                  </tr>
                `).join('')
              }
            </tbody>
          </table>
        </div>
      `;

      qs('#btn_new_driver_cost_entry').onclick = () => showDriverCostEntryModal();
    }

    // Modal: Record Hiring Revenue
    function showRevenueEntryModal() {
      const modal = document.createElement('div');
      modal.className = 'modal-bg modal-backdrop';
      modal.innerHTML = `
        <div class="modal card" style="max-width:480px;padding:24px">
          <h2 style="margin:0 0 16px 0;font-size:18px">Record Vehicle Hiring Revenue</h2>
          <div style="display:flex;flex-direction:column;gap:12px">
            <div>
              <label class="label">Vehicle Asset ID or Code:</label>
              <input type="text" id="rev_asset_id" class="input" placeholder="e.g. 101 or DA-4251">
            </div>
            <div>
              <label class="label">Date:</label>
              <input type="date" id="rev_date" class="input" value="${new Date().toISOString().slice(0, 10)}">
            </div>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
              <div>
                <label class="label">Hours / Days:</label>
                <input type="number" id="rev_hours" class="input" value="1" step="0.5">
              </div>
              <div>
                <label class="label">Rate per Unit (LKR):</label>
                <input type="number" id="rev_rate" class="input" placeholder="e.g. 12000">
              </div>
            </div>
            <div>
              <label class="label">Total Hiring Revenue (LKR):</label>
              <input type="number" id="rev_total" class="input" placeholder="Auto-calculated" readonly style="background:var(--surface-2);color:var(--text)">
            </div>
            <div>
              <label class="label">Notes / Client:</label>
              <input type="text" id="rev_notes" class="input" placeholder="Project or client contract details">
            </div>
            <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:10px">
              <button class="btn" id="btn_cancel_rev">Cancel</button>
              <button class="btn primary" id="btn_save_rev">Save Revenue</button>
            </div>
          </div>
        </div>
      `;
      document.body.appendChild(modal);

      const calcTotal = () => {
        const h = parseFloat(modal.querySelector('#rev_hours').value) || 0;
        const r = parseFloat(modal.querySelector('#rev_rate').value) || 0;
        modal.querySelector('#rev_total').value = (h * r).toFixed(2);
      };
      modal.querySelector('#rev_hours').oninput = calcTotal;
      modal.querySelector('#rev_rate').oninput = calcTotal;

      modal.querySelector('#btn_cancel_rev').onclick = () => modal.remove();
      modal.querySelector('#btn_save_rev').onclick = async () => {
        const assetId = modal.querySelector('#rev_asset_id').value.trim();
        const revDate = modal.querySelector('#rev_date').value;
        const hours = parseFloat(modal.querySelector('#rev_hours').value) || 0;
        const rate = parseFloat(modal.querySelector('#rev_rate').value) || 0;
        const total = parseFloat(modal.querySelector('#rev_total').value) || 0;
        const notes = modal.querySelector('#rev_notes').value;

        if (!assetId || total <= 0) {
          notify('Please enter valid vehicle and revenue amounts.', 'err');
          return;
        }

        try {
          await api('/vehicle-costing/hiring-revenue', {
            method: 'POST',
            body: { asset_id: assetId, revenue_date: revDate, hours_or_days: hours, rate, total_revenue: total, notes }
          });
          modal.remove();
          renderCurrentTab();
        } catch (e) {
          notify('Failed to save revenue: ' + e.message, 'err');
        }
      };
    }

    // Modal: Record Driver Cost
    function showDriverCostEntryModal() {
      const modal = document.createElement('div');
      modal.className = 'modal-bg modal-backdrop';
      modal.innerHTML = `
        <div class="modal card" style="max-width:480px;padding:24px">
          <h2 style="margin:0 0 16px 0;font-size:18px">Record Driver / Vehicle Expense</h2>
          <div style="display:flex;flex-direction:column;gap:12px">
            <div>
              <label class="label">Vehicle Asset ID or Code:</label>
              <input type="text" id="dc_asset_id" class="input" placeholder="e.g. 101 or DA-4251">
            </div>
            <div>
              <label class="label">Date:</label>
              <input type="date" id="dc_date" class="input" value="${new Date().toISOString().slice(0, 10)}">
            </div>
            <div>
              <label class="label">Cost Category:</label>
              <select id="dc_type" class="input">
                <option value="SALARY">Driver Salary</option>
                <option value="BATA">Driver Bata / Daily Allowance</option>
                <option value="OVERTIME">Driver OT</option>
                <option value="REVENUE_LICENCE">Revenue Licence</option>
                <option value="INSURANCE">Insurance Premium</option>
                <option value="OTHER">Other Operational Expense</option>
              </select>
            </div>
            <div>
              <label class="label">Driver Name / Payee:</label>
              <input type="text" id="dc_payee" class="input" placeholder="Name of driver or payee">
            </div>
            <div>
              <label class="label">Amount (LKR):</label>
              <input type="number" id="dc_amount" class="input" placeholder="e.g. 35000">
            </div>
            <div>
              <label class="label">Description / Receipt Ref:</label>
              <input type="text" id="dc_notes" class="input" placeholder="Voucher / Cheque / Reason">
            </div>
            <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:10px">
              <button class="btn" id="btn_cancel_dc">Cancel</button>
              <button class="btn primary" id="btn_save_dc">Save Cost</button>
            </div>
          </div>
        </div>
      `;
      document.body.appendChild(modal);

      modal.querySelector('#btn_cancel_dc').onclick = () => modal.remove();
      modal.querySelector('#btn_save_dc').onclick = async () => {
        const assetId = modal.querySelector('#dc_asset_id').value.trim();
        const costDate = modal.querySelector('#dc_date').value;
        const costType = modal.querySelector('#dc_type').value;
        const payee = modal.querySelector('#dc_payee').value;
        const amount = parseFloat(modal.querySelector('#dc_amount').value) || 0;
        const notes = modal.querySelector('#dc_notes').value;

        if (!assetId || amount <= 0) {
          notify('Please enter valid vehicle and cost amount.', 'err');
          return;
        }

        try {
          await api('/vehicle-costing/driver-costs', {
            method: 'POST',
            body: { asset_id: assetId, cost_date: costDate, cost_type: costType, driver_name: payee, amount, notes }
          });
          modal.remove();
          renderCurrentTab();
        } catch (e) {
          notify('Failed to save cost: ' + e.message, 'err');
        }
      };
    }

    // --- Tab 5: Hydraulic Hose Shop Double-Count Reconciliation & P&L Fold-In ---
    let reconStatusFilter = 'ALL';
    let reconMonthScope = 'ALL';

    async function renderHydraulicReconTab(container) {
      const params = new URLSearchParams();
      if (reconMonthScope === 'MONTH' && selectedMonth) params.set('month', selectedMonth);
      if (reconStatusFilter && reconStatusFilter !== 'ALL') params.set('status', reconStatusFilter);
      const data = await api(`/hydraulic/reconciliation/w1-vehicle-costs?${params.toString()}`);
      const s = data.summary || {};
      const items = data.items || [];
      const canReconcile = (typeof isAdmin === 'function' && isAdmin()) ||
        (typeof canDo === 'function' && (canDo('costing.manage') || canDo('hydraulic.report.reconcile')));

      const badgeFor = (st) => {
        if (st === 'INCLUDE_OUR_COST') return '<span class="badge ok">Included (Shop Cost)</span>';
        if (st === 'INCLUDE_BILLED') return '<span class="badge ok">Included (Billed)</span>';
        if (st === 'EXCLUDE_DUPLICATE') return '<span class="badge">Excluded (Duplicate)</span>';
        if (st === 'SHOP_OVERHEAD') return '<span class="badge">Shop Overhead</span>';
        return '<span class="badge warn">Pending Review</span>';
      };

      container.innerHTML = `
        <div class="card" style="padding:14px;margin-bottom:14px;border-left:4px solid #4f46e5">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px">
            <div>
              <h3 style="margin:0;font-size:15px;font-weight:800">⚖️ Hydraulic Hose Shop → Vehicle P&amp;L Reconciliation Queue</h3>
              <div class="muted" style="font-size:12px">Review internal hose bills against WorkshopOne Job Cards &amp; Store Issues before folding into authoritative Vehicle Final Costing, Fleet Profitability, and Cost Teardown.</div>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
              <select id="hyd_recon_scope" class="input sm">
                <option value="ALL" ${reconMonthScope === 'ALL' ? 'selected' : ''}>All Months</option>
                <option value="MONTH" ${reconMonthScope === 'MONTH' ? 'selected' : ''}>Only ${esc(selectedMonth)}</option>
              </select>
              <select id="hyd_recon_status" class="input sm">
                <option value="ALL" ${reconStatusFilter === 'ALL' ? 'selected' : ''}>All (${s.total || 0})</option>
                <option value="PENDING_REVIEW" ${reconStatusFilter === 'PENDING_REVIEW' ? 'selected' : ''}>Pending Review (${s.pendingReview || 0})</option>
                <option value="OVERLAPS" ${reconStatusFilter === 'OVERLAPS' ? 'selected' : ''}>⚠ Overlaps Only (${s.overlapPendingCount || 0})</option>
                <option value="INCLUDED" ${reconStatusFilter === 'INCLUDED' ? 'selected' : ''}>Verified Included (${s.includedCount || 0})</option>
                <option value="EXCLUDE_DUPLICATE" ${reconStatusFilter === 'EXCLUDE_DUPLICATE' ? 'selected' : ''}>Excluded Duplicates (${s.excludedCount || 0})</option>
                <option value="SHOP_OVERHEAD" ${reconStatusFilter === 'SHOP_OVERHEAD' ? 'selected' : ''}>Shop Overhead (${s.shopOverheadCount || 0})</option>
              </select>
              ${canReconcile && (s.cleanPendingCount || 0) > 0 ? `<button type="button" class="btn primary sm" id="btn_hyd_bulk_approve">✅ Approve ${s.cleanPendingCount} Clean Bill(s) at Shop Cost</button>` : ''}
            </div>
          </div>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(175px,1fr));gap:10px;margin-top:12px">
            <div class="card" style="padding:10px 12px;background:rgba(245,158,11,0.06)">
              <div class="muted" style="font-size:11px;font-weight:600">PENDING REVIEW</div>
              <div style="font-size:17px;font-weight:800;color:#b45309">${s.pendingReview || 0} bill(s)</div>
              <div class="muted" style="font-size:11px">${s.cleanPendingCount || 0} clean · ${s.overlapPendingCount || 0} with W1 overlap</div>
            </div>
            <div class="card" style="padding:10px 12px;background:rgba(16,185,129,0.06)">
              <div class="muted" style="font-size:11px;font-weight:600">VERIFIED IN VEHICLE P&amp;L</div>
              <div style="font-size:17px;font-weight:800;color:#059669">${moneyC(s.includedAmount || 0)}</div>
              <div class="muted" style="font-size:11px">${s.includedCount || 0} bill(s) included</div>
            </div>
            <div class="card" style="padding:10px 12px;background:rgba(100,116,139,0.06)">
              <div class="muted" style="font-size:11px;font-weight:600">EXCLUDED DUPLICATES</div>
              <div style="font-size:17px;font-weight:800;color:#475569">${s.excludedCount || 0} bill(s)</div>
              <div class="muted" style="font-size:11px">${moneyC(s.excludedAmount || 0)} prevented from double-count</div>
            </div>
            <div class="card" style="padding:10px 12px;background:rgba(79,70,229,0.05)">
              <div class="muted" style="font-size:11px;font-weight:600">SHOP OVERHEAD</div>
              <div style="font-size:17px;font-weight:800;color:#4f46e5">${s.shopOverheadCount || 0} bill(s)</div>
              <div class="muted" style="font-size:11px">${moneyC(s.shopOverheadAmount || 0)} non-vehicle hoses</div>
            </div>
          </div>
        </div>

        <div class="card" style="padding:0;overflow:hidden">
          <div style="overflow-x:auto">
            <table class="table" style="width:100%;margin:0;font-size:12.5px">
              <thead>
                <tr>
                  <th style="padding:9px 12px">Hydraulic Bill</th>
                  <th style="padding:9px 12px">Vehicle / W1 Job</th>
                  <th style="padding:9px 12px;text-align:right">Shop Cost</th>
                  <th style="padding:9px 12px;text-align:right">Billed Value</th>
                  <th style="padding:9px 12px">WorkshopOne Same-Month Evidence</th>
                  <th style="padding:9px 12px">Status</th>
                  ${canReconcile ? '<th style="padding:9px 12px;text-align:right">Decision</th>' : ''}
                </tr>
              </thead>
              <tbody>
                ${items.length ? items.map((it) => {
                  const ovHtml = it.overlaps && it.overlaps.length
                    ? it.overlaps.map((o) => `
                        <div style="font-size:11.5px;padding:3px 6px;margin-bottom:3px;border-radius:5px;background:rgba(245,158,11,0.1);border:1px solid rgba(245,158,11,0.3)">
                          <b>${o.source === 'job_card' ? `<a href="#/jobs/${o.id}">Job ${esc(o.ref)}</a>` : `Issue ${esc(o.ref)}`}</b>
                          (${esc(o.date || '')}) · ${moneyC(o.amount)} — <span class="muted">${esc((o.description || '').slice(0, 60))}</span>
                        </div>
                      `).join('')
                    : '<span class="badge ok" style="font-size:11px">No W1 overlap</span>';
                  return `
                    <tr>
                      <td style="padding:9px 12px;white-space:nowrap">
                        <a href="/api/hydraulic/invoices/${it.InvoiceID}/html" target="_blank" rel="noreferrer"><b>${esc(it.InvoiceNo)}</b></a>
                        <div class="muted" style="font-size:11px">${esc(it.InvoiceDate || '')} · ${it.LineCount || 0} lines</div>
                      </td>
                      <td style="padding:9px 12px">
                        ${it.w1Asset
                          ? `<a href="#/assets/${it.w1Asset.id}"><b>${esc(it.w1Asset.code)}</b></a> <span class="muted" style="font-size:11px">${esc(it.w1Asset.type || '')}</span>`
                          : `<span class="muted">${esc(it.MachineName || it.BilledToName || 'Unlinked')}</span>`}
                        ${it.w1JobCard ? `<div style="font-size:11px"><a href="#/jobs/${it.w1JobCard.id}" class="badge">W1 ${esc(it.w1JobCard.job_no)}</a></div>` : ''}
                      </td>
                      <td style="padding:9px 12px;text-align:right;white-space:nowrap"><b>${moneyC(it.OurCostEffective)}</b></td>
                      <td style="padding:9px 12px;text-align:right;white-space:nowrap">
                        ${moneyC(it.GrandTotal)}
                        ${it.MarketSavings > 0 ? `<div style="font-size:10.5px;color:#059669">Saved ${moneyC(it.MarketSavings)}</div>` : ''}
                      </td>
                      <td style="padding:9px 12px;max-width:320px">${ovHtml}</td>
                      <td style="padding:9px 12px;white-space:nowrap">
                        ${badgeFor(it.W1CostStatus)}
                        ${it.W1CostBasisAmount != null && (it.W1CostStatus === 'INCLUDE_OUR_COST' || it.W1CostStatus === 'INCLUDE_BILLED') ? `<div style="font-size:11px;font-weight:700;margin-top:2px">P&amp;L: ${moneyC(it.W1CostBasisAmount)}</div>` : ''}
                        ${it.W1CostReviewNote ? `<div class="muted" style="font-size:10.5px;max-width:160px;white-space:normal">${esc(it.W1CostReviewNote)}</div>` : ''}
                      </td>
                      ${canReconcile ? `<td style="padding:9px 12px;text-align:right;white-space:nowrap">
                        ${it.w1Asset ? `
                          <button type="button" class="btn sm primary" data-rec-act="INCLUDE_OUR_COST" data-rec-id="${it.InvoiceID}" title="Fold actual shop cost into Vehicle P&L">✓ Shop Cost</button>
                          <button type="button" class="btn sm" data-rec-act="INCLUDE_BILLED" data-rec-id="${it.InvoiceID}" title="Fold internal billed amount into Vehicle P&L">Billed</button>
                          <button type="button" class="btn sm" data-rec-act="EXCLUDE_DUPLICATE" data-rec-id="${it.InvoiceID}" title="Exclude because already captured in WorkshopOne">✕ Dup</button>
                        ` : '<span class="muted" style="font-size:11px">Overhead</span>'}
                      </td>` : ''}
                    </tr>
                  `;
                }).join('') : '<tr><td colspan="7" style="padding:24px;text-align:center" class="muted">No internal Hydraulic bills match this filter.</td></tr>'}
              </tbody>
            </table>
          </div>
        </div>
      `;

      qs('#hyd_recon_scope', container).onchange = (e) => { reconMonthScope = e.target.value; renderCurrentTab(); };
      qs('#hyd_recon_status', container).onchange = (e) => { reconStatusFilter = e.target.value; renderCurrentTab(); };

      const bulkBtn = qs('#btn_hyd_bulk_approve', container);
      if (bulkBtn) {
        bulkBtn.onclick = async () => {
          bulkBtn.disabled = true;
          try {
            const r = await api('/hydraulic/reconciliation/w1-vehicle-costs/bulk-approve-clean', {
              method: 'POST',
              body: {
                basis: 'INCLUDE_OUR_COST',
                month: reconMonthScope === 'MONTH' ? selectedMonth : null,
              },
            });
            notify(`Approved ${r.approvedCount} clean bill(s) (${moneyC(r.approvedTotal)}) into Vehicle P&L!`, 'ok');
            renderCurrentTab();
          } catch (err) {
            notify(err.message || 'Bulk approval failed', 'err');
            bulkBtn.disabled = false;
          }
        };
      }

      container.querySelectorAll('[data-rec-act]').forEach((btn) => {
        btn.onclick = async () => {
          const act = btn.dataset.recAct;
          const invId = btn.dataset.recId;
          let note = '';
          if (act === 'EXCLUDE_DUPLICATE') {
            const reason = window.prompt('Reason for excluding as duplicate (e.g. "Already billed in W1 Job 2026/7/R/397"):');
            if (!reason || !reason.trim()) return;
            note = reason.trim();
          }
          btn.disabled = true;
          try {
            await api(`/hydraulic/reconciliation/w1-vehicle-costs/${invId}`, {
              method: 'POST',
              body: { status: act, note },
            });
            notify('Reconciliation updated — Vehicle P&L refreshed.', 'ok');
            renderCurrentTab();
          } catch (err) {
            notify(err.message || 'Update failed', 'err');
            btn.disabled = false;
          }
        };
      });
    }

    let annualYear = Number(String(selectedMonth || '2026').slice(0, 4)) || new Date().getFullYear();
    let annualRevenueBasis = 'earned';
    let annualRateTier = 'WET';
    let annualIncludeDrafts = false;
    let annualFleetSearch = '';
    let annualSubMode = 'fleet'; // 'fleet' | 'vehicle' | 'anomalies'

    async function renderAnnualVehicleTab(container) {
      let assets = [];
      try {
        const res = await api('/assets?limit=1500');
        assets = Array.isArray(res) ? res : (res.assets || res.rows || []);
      } catch (_) {}
      if (!selectedVehicleId && assets.length) {
        selectedVehicleId = assets[0].id;
      }

      const yearOpts = [annualYear + 1, annualYear, annualYear - 1, annualYear - 2]
        .filter((y, idx, arr) => arr.indexOf(y) === idx && y >= 2023)
        .map((y) => `<option value="${y}" ${y === annualYear ? 'selected' : ''}>${y}</option>`)
        .join('');

      const draftParam = annualIncludeDrafts ? '1' : '0';
      const qsProj = selectedProjectId ? `&project_id=${encodeURIComponent(selectedProjectId)}` : '';

      container.innerHTML = `
        <div class="card" style="padding:14px 16px;margin-bottom:14px;display:flex;gap:10px;align-items:center;flex-wrap:wrap">
          <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
            <button class="btn sm ${annualSubMode === 'fleet' ? 'primary' : ''}" id="ann_mode_fleet">📊 Fleet Annual P&amp;L (All Vehicles)</button>
            <button class="btn sm ${annualSubMode === 'vehicle' ? 'primary' : ''}" id="ann_mode_vehicle">🚗 Single Vehicle Annual P&amp;L</button>
            <button class="btn sm ${annualSubMode === 'anomalies' ? 'primary' : ''}" id="ann_mode_anomalies" style="${annualSubMode === 'anomalies' ? '' : 'border-color:#d97706;color:#b45309'}">⚠️ Fuel vs Revenue Audit</button>
            <a class="btn sm" href="#/hire-billing?tab=rebuilder" style="border-color:#0284c7;color:#0369a1;font-weight:600">⚡ Rebuild &amp; Approve Bills →</a>
          </div>
          <div style="display:flex;gap:8px;align-items:center;margin-left:auto;flex-wrap:wrap">
            <label style="font-size:12px;font-weight:600">Year:</label>
            <select id="ann_year" class="input sm" style="width:84px">${yearOpts}</select>
            ${annualSubMode !== 'anomalies' ? `
              <label style="font-size:12px;font-weight:600">Rate:</label>
              <select id="ann_rate_tier" class="input sm" style="width:115px">
                <option value="WET" ${annualRateTier === 'WET' ? 'selected' : ''}>Wet (Default)</option>
                <option value="DRY" ${annualRateTier === 'DRY' ? 'selected' : ''}>Dry</option>
                <option value="FULLY_WET" ${annualRateTier === 'FULLY_WET' ? 'selected' : ''}>Fully Wet</option>
              </select>
              <label style="font-size:11.5px;display:flex;align-items:center;gap:4px;cursor:pointer" title="Unapproved DRAFT bills are excluded from Confirmed Revenue by default">
                <input type="checkbox" id="ann_inc_drafts" ${annualIncludeDrafts ? 'checked' : ''} style="width:auto;margin:0"> Include DRAFT Bills
              </label>
            ` : ''}
            ${annualSubMode === 'fleet' ? `
              <input type="search" id="ann_fleet_q" class="input sm" value="${esc(annualFleetSearch)}" placeholder="Filter code/reg/site…" style="width:165px">
              <a class="btn sm" href="/api/vehicle-costing/annual-fleet/export.xlsx?year=${annualYear}&rate_tier=${annualRateTier}&include_drafts=${draftParam}${qsProj}">📥 Export Fleet Excel</a>
            ` : ''}
            ${annualSubMode === 'vehicle' ? `
              <select id="ann_asset" class="input sm" style="min-width:210px;max-width:280px">
                ${assets.map((a) => `<option value="${a.id}" ${String(a.id) === String(selectedVehicleId) ? 'selected' : ''}>${esc(a.code)}${a.registration ? ' · ' + esc(a.registration) : ''}${a.category ? ' (' + esc(a.category) + ')' : ''}</option>`).join('')}
              </select>
              <select id="ann_rev_basis" class="input sm" style="width:175px">
                <option value="earned" ${annualRevenueBasis === 'earned' ? 'selected' : ''}>Fuel-Validated Earned</option>
                <option value="billed" ${annualRevenueBasis === 'billed' ? 'selected' : ''}>Confirmed Billed</option>
              </select>
              <a class="btn sm" target="_blank" href="/api/vehicle-costing/annual-report/print.html?asset_id=${encodeURIComponent(selectedVehicleId || '')}&year=${annualYear}&revenue_basis=${annualRevenueBasis}&rate_tier=${annualRateTier}&include_drafts=${draftParam}">🖨 Print / PDF</a>
              <a class="btn sm" href="/api/vehicle-costing/annual-report/export.xlsx?asset_id=${encodeURIComponent(selectedVehicleId || '')}&year=${annualYear}&revenue_basis=${annualRevenueBasis}&rate_tier=${annualRateTier}&include_drafts=${draftParam}">📥 Excel</a>
            ` : ''}
          </div>
        </div>
        <div id="ann_body"><div class="card muted" style="padding:24px;text-align:center">Loading annual analytics…</div></div>
      `;

      qs('#ann_mode_fleet', container).onclick = () => { annualSubMode = 'fleet'; renderAnnualVehicleTab(container); };
      qs('#ann_mode_vehicle', container).onclick = () => { annualSubMode = 'vehicle'; renderAnnualVehicleTab(container); };
      qs('#ann_mode_anomalies', container).onclick = () => { annualSubMode = 'anomalies'; renderAnnualVehicleTab(container); };
      qs('#ann_year', container).onchange = (e) => { annualYear = Number(e.target.value) || annualYear; renderAnnualVehicleTab(container); };
      if (qs('#ann_rate_tier', container)) {
        qs('#ann_rate_tier', container).onchange = (e) => { annualRateTier = e.target.value; renderAnnualVehicleTab(container); };
      }
      if (qs('#ann_inc_drafts', container)) {
        qs('#ann_inc_drafts', container).onchange = (e) => { annualIncludeDrafts = e.target.checked; renderAnnualVehicleTab(container); };
      }
      if (qs('#ann_asset', container)) {
        qs('#ann_asset', container).onchange = (e) => { selectedVehicleId = e.target.value; renderAnnualVehicleTab(container); };
      }
      if (qs('#ann_rev_basis', container)) {
        qs('#ann_rev_basis', container).onchange = (e) => { annualRevenueBasis = e.target.value; renderAnnualVehicleTab(container); };
      }
      if (qs('#ann_fleet_q', container)) {
        let deb;
        qs('#ann_fleet_q', container).oninput = (e) => {
          annualFleetSearch = e.target.value.trim();
          clearTimeout(deb);
          deb = setTimeout(() => renderAnnualVehicleTab(container), 250);
        };
      }

      const bodyEl = qs('#ann_body', container);
      const moneyC = (v) => 'Rs ' + (Number(v) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

      if (annualSubMode === 'fleet') {
        const qParam = annualFleetSearch ? `&q=${encodeURIComponent(annualFleetSearch)}` : '';
        const fleet = await api(`/vehicle-costing/annual-fleet?year=${annualYear}&rate_tier=${annualRateTier}&include_drafts=${draftParam}${qsProj}${qParam}`);
        const t = fleet.totals || {};
        const rows = fleet.rows || [];
        bodyEl.innerHTML = `
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(185px,1fr));gap:10px;margin-bottom:14px">
            <div class="card" style="padding:12px"><div class="muted" style="font-size:11px;font-weight:600;text-transform:uppercase">Active Vehicles (${annualYear})</div><div style="font-size:20px;font-weight:800;margin-top:3px">${fleet.count || 0}</div><div class="muted" style="font-size:11px">Fuel: ${num(t.fuel_litres || 0)} L</div></div>
            <div class="card" style="padding:12px"><div class="muted" style="font-size:11px;font-weight:600;text-transform:uppercase">Realistic Earned Revenue (${esc(annualRateTier)})</div><div style="font-size:20px;font-weight:800;margin-top:3px;color:#0284c7">${moneyC(t.earned_revenue || 0)}</div><div class="muted" style="font-size:11px">Running Chart + Fuel-Validated</div></div>
            <div class="card" style="padding:12px"><div class="muted" style="font-size:11px;font-weight:600;text-transform:uppercase">Confirmed Final Bills</div><div style="font-size:20px;font-weight:800;margin-top:3px;color:#059669">${moneyC(t.confirmed_billed_revenue || 0)}</div><div class="muted" style="font-size:11px">Drafts Excluded: ${moneyC(t.draft_billed_revenue || 0)}</div></div>
            <div class="card" style="padding:12px"><div class="muted" style="font-size:11px;font-weight:600;text-transform:uppercase">Total Operating Cost</div><div style="font-size:20px;font-weight:800;margin-top:3px;color:#b45309">${moneyC(t.total_cost || 0)}</div><div class="muted" style="font-size:11px">Maint ${moneyC(t.maintenance_cost || 0)} · Fuel ${moneyC(t.fuel_cost || 0)}</div></div>
            <div class="card" style="padding:12px"><div class="muted" style="font-size:11px;font-weight:600;text-transform:uppercase">True Net Profit (Earned)</div><div style="font-size:20px;font-weight:800;margin-top:3px;color:${(t.net_profit_earned || 0) >= 0 ? '#059669' : '#dc2626'}">${moneyC(t.net_profit_earned || 0)}</div><div class="muted" style="font-size:11px">Zero draft-bill inflation</div></div>
          </div>
          <div class="card" style="padding:14px">
            <div style="overflow-x:auto">
              <table class="table" style="width:100%;font-size:12px">
                <thead>
                  <tr>
                    <th>Vehicle</th><th>Site / Category</th><th>Truth Source</th>
                    <th style="text-align:right">Fuel (L)</th>
                    <th style="text-align:right">Working Hrs/KM</th>
                    <th style="text-align:right">Equiv. Mo</th>
                    <th style="text-align:right">Earned Rev (${esc(annualRateTier)})</th>
                    <th style="text-align:right">Final Bills</th>
                    <th style="text-align:right">Draft Bills (Excl.)</th>
                    <th style="text-align:right">Total Cost</th>
                    <th style="text-align:right">True Net Profit</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  ${rows.length === 0 ? '<tr><td colspan="12" class="muted" style="text-align:center;padding:18px">No active vehicles match your filter.</td></tr>' :
                    rows.map((r) => {
                      const tBadge = r.truth_level === 'RUNNING_CHART_EXACT'
                        ? '<span class="badge green">Running Chart Exact</span>'
                        : (r.truth_level === 'FINAL_BILL_VALIDATED' ? '<span class="badge blue">Final Bill</span>' : '<span class="badge amber">Fuel-Derived</span>');
                      return `<tr>
                        <td><b>${esc(r.code)}</b>${r.registration ? `<div class="muted" style="font-size:11px">${esc(r.registration)}</div>` : ''}</td>
                        <td>${esc(r.project_name)}<div class="muted" style="font-size:11px">${esc(r.category)}</div></td>
                        <td>${tBadge}</td>
                        <td style="text-align:right">${num(r.fuel_litres)} L</td>
                        <td style="text-align:right;font-weight:600">${num(r.verified_units)} ${esc(r.unit_label)}</td>
                        <td style="text-align:right">${num(r.equivalent_working_months)} mo</td>
                        <td style="text-align:right;color:#0284c7;font-weight:700">${moneyC(r.earned_revenue)}</td>
                        <td style="text-align:right">${moneyC(r.confirmed_billed_revenue)}</td>
                        <td style="text-align:right" class="muted">${r.draft_billed_revenue > 0 ? moneyC(r.draft_billed_revenue) : '—'}</td>
                        <td style="text-align:right;font-weight:600">${moneyC(r.total_cost)}</td>
                        <td style="text-align:right;font-weight:700;color:${r.net_profit_earned >= 0 ? '#059669' : '#dc2626'}">${moneyC(r.net_profit_earned)}</td>
                        <td><button class="btn sm primary ann-open-veh" data-aid="${r.asset_id}">Inspect →</button></td>
                      </tr>`;
                    }).join('')}
                </tbody>
              </table>
            </div>
          </div>
        `;
        qsa('.ann-open-veh', bodyEl).forEach((btn) => {
          btn.onclick = () => {
            selectedVehicleId = btn.dataset.aid;
            annualSubMode = 'vehicle';
            renderAnnualVehicleTab(container);
          };
        });
        return;
      }

      if (annualSubMode === 'anomalies') {
        const qsProj = selectedProjectId ? `&project_id=${encodeURIComponent(selectedProjectId)}` : '';
        const scan = await api(`/vehicle-costing/annual-anomalies?year=${annualYear}${qsProj}`);
        const rows = scan.flagged || [];
        bodyEl.innerHTML = `
          <div class="card" style="padding:16px">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;flex-wrap:wrap;gap:8px">
              <div>
                <h3 style="margin:0;font-size:16px">⚠️ ${annualYear} Fuel-vs-Revenue Anomaly Audit</h3>
                <div class="muted" style="font-size:12px">Flags vehicles whose billed revenue exceeds what their annual fuel burn &amp; standard consumption norm physically support (e.g., minimum standby hours).</div>
              </div>
              <div style="text-align:right">
                <span class="badge red" style="font-size:12px">${rows.length} Flagged of ${scan.total_billed_assets || 0} Billed Vehicles</span>
                <div style="font-size:12px;margin-top:4px;font-weight:700;color:#b91c1c">Total Standby / Unvalidated Gap: ${moneyC(scan.total_revenue_gap_lkr || 0)}</div>
              </div>
            </div>
            <div style="overflow-x:auto">
              <table class="table" style="width:100%;font-size:12.5px">
                <thead>
                  <tr>
                    <th>Vehicle</th><th>Category / Site</th><th>Status</th>
                    <th style="text-align:right">Fuel (L)</th>
                    <th style="text-align:right">Actual / Fuel Max</th>
                    <th style="text-align:right">Billed Units</th>
                    <th style="text-align:right">Billed Rev</th>
                    <th style="text-align:right">Earned Est.</th>
                    <th style="text-align:right">Revenue Gap</th>
                    <th></th>
                  </tr>
                </thead>
                <tbody>
                  ${rows.length === 0 ? '<tr><td colspan="10" class="muted" style="text-align:center;padding:18px">No fuel-vs-revenue anomalies detected for this year.</td></tr>' :
                    rows.map((r) => `<tr>
                      <td><b>${esc(r.code)}</b>${r.registration ? `<div class="muted" style="font-size:11px">${esc(r.registration)}</div>` : ''}</td>
                      <td>${esc(r.category)}<div class="muted" style="font-size:11px">${esc(r.project_name)}</div></td>
                      <td><span class="badge ${r.status === 'MINIMUM_BILLING_INFLATION' ? 'red' : 'amber'}">${esc(r.status.replace(/_/g, ' '))}</span></td>
                      <td style="text-align:right;font-weight:600">${num(r.fuel_litres)} L</td>
                      <td style="text-align:right">${num(r.actual_units)} / ${r.fuel_max_units > 0 ? num(r.fuel_max_units) : '—'} ${esc(r.unit_basis)}</td>
                      <td style="text-align:right;font-weight:700;color:#b91c1c">${num(r.billable_units)} ${esc(r.unit_basis)}</td>
                      <td style="text-align:right">${moneyC(r.billed_revenue)}</td>
                      <td style="text-align:right;color:#047857;font-weight:600">${moneyC(r.estimated_earned_revenue)}</td>
                      <td style="text-align:right;color:#b91c1c;font-weight:700">${moneyC(r.revenue_gap)}</td>
                      <td><button class="btn sm primary ann-open-veh" data-aid="${r.asset_id}">Inspect →</button></td>
                    </tr>`).join('')}
                </tbody>
              </table>
            </div>
          </div>
        `;
        qsa('.ann-open-veh', bodyEl).forEach((btn) => {
          btn.onclick = () => {
            selectedVehicleId = btn.dataset.aid;
            annualSubMode = 'vehicle';
            renderAnnualVehicleTab(container);
          };
        });
        return;
      }

      if (!selectedVehicleId) {
        bodyEl.innerHTML = '<div class="card muted" style="padding:24px;text-align:center">Select a vehicle above to generate its Annual P&amp;L, Fuel &amp; Working Hrs/KM report.</div>';
        return;
      }

      const rep = await api(`/vehicle-costing/annual-report?asset_id=${encodeURIComponent(selectedVehicleId)}&year=${annualYear}&revenue_basis=${annualRevenueBasis}&rate_tier=${annualRateTier}&include_drafts=${draftParam}`);
      const ul = rep.rate_card.unit_label;
      const sa = rep.sanity_audit || {};
      const ebt = rep.revenue.earned_by_tier || {};
      const bannerStyle = sa.validated
        ? 'background:rgba(5,150,105,0.1);border:1px solid #059669;color:#065f46'
        : (sa.status === 'MINIMUM_BILLING_INFLATION'
          ? 'background:rgba(220,38,38,0.09);border:1px solid #dc2626;color:#991b1b'
          : 'background:rgba(217,119,6,0.1);border:1px solid #d97706;color:#92400e');
      const srcSummary = Object.entries(rep.working_units.source_months || {})
        .map(([k, v]) => `${k.replace(/_/g, ' ')}: ${v}m`).join(' · ') || 'No active months';

      bodyEl.innerHTML = `
        <div style="padding:12px 14px;border-radius:8px;margin-bottom:14px;${bannerStyle}">
          <div style="font-weight:700;font-size:13.5px">${sa.validated ? '✅' : '⚠️'} Fuel-Revenue Sanity Audit — ${esc(sa.status || '')}</div>
          <div style="font-size:12.5px;margin-top:3px">${esc(sa.headline || '')}</div>
          <div style="font-size:12px;margin-top:4px">
            Equivalent Working Months: <b>${num(rep.working_units.equivalent_working_months || 0)} mo</b> ·
            Earned by Tier — Dry: <b>${moneyC(ebt.dry || 0)}</b> · Wet: <b>${moneyC(ebt.wet || 0)}</b> · Fully Wet: <b>${moneyC(ebt.fully_wet || 0)}</b> ·
            Confirmed Final Bills: <b>${moneyC(rep.revenue.confirmed_billed_revenue || 0)}</b> (${rep.revenue.confirmed_bill_count || 0})
            ${(rep.revenue.draft_billed_revenue || 0) > 0 ? ` · <span style="opacity:.85">Unapproved DRAFT Bills (${annualIncludeDrafts ? 'included' : 'excluded'}): <b>${moneyC(rep.revenue.draft_billed_revenue)}</b> (${rep.revenue.draft_bill_count || 0})</span>` : ''}
          </div>
        </div>

        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:10px;margin-bottom:16px">
          <div class="card" style="padding:12px">
            <div class="muted" style="font-size:11px;font-weight:600;text-transform:uppercase">Total Working ${esc(ul)} (${rep.year})</div>
            <div style="font-size:20px;font-weight:800;margin-top:4px">${num(rep.working_units.total_verified)} ${esc(ul)}</div>
            <div class="muted" style="font-size:11px;margin-top:3px">Fuel Max: ${num(rep.working_units.total_fuel_max)} · Billed: ${num(rep.working_units.total_billable_billed)}</div>
            <div class="muted" style="font-size:10.5px">${esc(srcSummary)}</div>
          </div>
          <div class="card" style="padding:12px">
            <div class="muted" style="font-size:11px;font-weight:600;text-transform:uppercase">Annual Fuel Burn</div>
            <div style="font-size:20px;font-weight:800;margin-top:4px;color:#4f46e5">${num(rep.fuel.total_litres)} L</div>
            <div class="muted" style="font-size:11px;margin-top:3px">${moneyC(rep.fuel.total_cost)} (avg ${moneyC(rep.fuel.avg_price_per_litre)}/L)</div>
            <div class="muted" style="font-size:10.5px">Actual: <b>${rep.fuel.actual_burn_rate ?? '—'} ${esc(rep.fuel.burn_rate_unit)}</b> · Norm: ${rep.fuel.norm_burn_rate ?? '—'}</div>
          </div>
          <div class="card" style="padding:12px">
            <div class="muted" style="font-size:11px;font-weight:600;text-transform:uppercase">Earned Work Revenue</div>
            <div style="font-size:20px;font-weight:800;margin-top:4px;color:#0284c7">${moneyC(rep.revenue.earned_work_revenue)}</div>
            <div class="muted" style="font-size:11px;margin-top:3px">Rate: ${moneyC(rep.rate_card.hire_rate)} / ${esc(ul)} (${esc(rep.rate_card.hire_rate_basis)})</div>
            <div class="muted" style="font-size:10.5px">Billed: ${moneyC(rep.revenue.contractual_billed_revenue)}</div>
          </div>
          <div class="card" style="padding:12px">
            <div class="muted" style="font-size:11px;font-weight:600;text-transform:uppercase">Total Annual Cost</div>
            <div style="font-size:20px;font-weight:800;margin-top:4px;color:#b45309">${moneyC(rep.costs.grand_total_cost)}</div>
            <div class="muted" style="font-size:11px;margin-top:3px">Cost / ${esc(ul)}: <b>${moneyC(rep.unit_economics.total_cost_per_unit)}</b></div>
            <div class="muted" style="font-size:10.5px">Maint: ${moneyC(rep.costs.maintenance_total)} · Fuel: ${moneyC(rep.costs.fuel_cost)}</div>
          </div>
          <div class="card" style="padding:12px">
            <div class="muted" style="font-size:11px;font-weight:600;text-transform:uppercase">Net Profit (${annualRevenueBasis === 'billed' ? 'Billed' : 'Earned'})</div>
            <div style="font-size:20px;font-weight:800;margin-top:4px;color:${rep.pnl.active_net_profit >= 0 ? '#059669' : '#dc2626'}">${moneyC(rep.pnl.active_net_profit)}</div>
            <div class="muted" style="font-size:11px;margin-top:3px">Earned: ${moneyC(rep.pnl.net_profit_earned)} (${rep.pnl.roi_earned_pct ?? '—'}% ROI)</div>
            <div class="muted" style="font-size:10.5px">Billed: ${moneyC(rep.pnl.net_profit_billed)}</div>
          </div>
        </div>

        <div class="card" style="padding:16px;margin-bottom:14px">
          <h3 style="margin:0 0 10px 0;font-size:15px">1 · 12-Month Breakdown (Jan–Dec ${rep.year})</h3>
          <div style="overflow-x:auto">
            <table class="table" style="width:100%;font-size:12px">
              <thead>
                <tr>
                  <th>Month</th>
                  <th style="text-align:right">Working ${esc(ul)}</th>
                  <th>Source</th>
                  <th style="text-align:right">Billed ${esc(ul)}</th>
                  <th style="text-align:right">Fuel (L)</th>
                  <th style="text-align:right">Fuel Cost</th>
                  <th style="text-align:right">Earned Rev</th>
                  <th style="text-align:right">Billed Rev</th>
                  <th style="text-align:right">Maintenance</th>
                  <th style="text-align:right">Driver/Other</th>
                  <th style="text-align:right">Total Cost</th>
                  <th style="text-align:right">Net (${annualRevenueBasis === 'billed' ? 'Billed' : 'Earned'})</th>
                  <th>Flag</th>
                </tr>
              </thead>
              <tbody>
                ${rep.monthly.map((mRow) => {
                  const np = annualRevenueBasis === 'billed' ? mRow.net_profit_billed : mRow.net_profit_earned;
                  const fBadge = mRow.flag === 'INFLATED'
                    ? '<span class="badge red">INFLATED</span>'
                    : (mRow.flag === 'NO_FUEL' ? '<span class="badge amber">NO FUEL</span>' : '<span class="muted">OK</span>');
                  return `<tr>
                    <td><b>${esc(mRow.label)}</b></td>
                    <td style="text-align:right;font-weight:600">${num(mRow.working_units)}</td>
                    <td class="muted" style="font-size:11px">${esc(mRow.unit_source)}</td>
                    <td style="text-align:right">${num(mRow.billable_units)}</td>
                    <td style="text-align:right">${num(mRow.fuel_litres)}</td>
                    <td style="text-align:right">${moneyC(mRow.fuel_cost)}</td>
                    <td style="text-align:right;color:#0284c7;font-weight:600">${moneyC(mRow.earned_revenue)}</td>
                    <td style="text-align:right">${moneyC(mRow.billed_revenue)}</td>
                    <td style="text-align:right">${moneyC(mRow.maintenance_total)}</td>
                    <td style="text-align:right">${moneyC(mRow.driver_other_cost)}</td>
                    <td style="text-align:right;font-weight:600">${moneyC(mRow.total_cost)}</td>
                    <td style="text-align:right;font-weight:700;color:${np >= 0 ? '#059669' : '#dc2626'}">${moneyC(np)}</td>
                    <td>${fBadge}</td>
                  </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>
        </div>

        <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(320px,1fr));gap:14px">
          <div class="card" style="padding:16px">
            <h3 style="margin:0 0 10px 0;font-size:15px">2 · Annual Cost Breakdown (Zero Double-Count)</h3>
            <table class="table" style="width:100%;font-size:12.5px">
              <thead><tr><th>Cost Stream</th><th style="text-align:right">Annual (LKR)</th><th style="text-align:right">Per ${esc(ul)}</th></tr></thead>
              <tbody>
                <tr><td>Repair Job Cards (Labour + Parts + Oil)</td><td style="text-align:right">${moneyC(rep.costs.repair_job_cards)}</td><td style="text-align:right">${rep.working_units.total_verified > 0 ? moneyC(rep.costs.repair_job_cards / rep.working_units.total_verified) : '—'}</td></tr>
                <tr><td>Preventive Services</td><td style="text-align:right">${moneyC(rep.costs.preventive_services)}</td><td style="text-align:right">${rep.working_units.total_verified > 0 ? moneyC(rep.costs.preventive_services / rep.working_units.total_verified) : '—'}</td></tr>
                <tr><td>Direct Store &amp; General Stock Issues</td><td style="text-align:right">${moneyC(rep.costs.direct_store_general)}</td><td style="text-align:right">${rep.working_units.total_verified > 0 ? moneyC(rep.costs.direct_store_general / rep.working_units.total_verified) : '—'}</td></tr>
                <tr><td>Direct Oil / Lubricants</td><td style="text-align:right">${moneyC(rep.costs.direct_oil_lubricants)}</td><td style="text-align:right">${rep.working_units.total_verified > 0 ? moneyC(rep.costs.direct_oil_lubricants / rep.working_units.total_verified) : '—'}</td></tr>
                <tr><td>Tyres &amp; Batteries</td><td style="text-align:right">${moneyC(rep.costs.tyres_batteries)}</td><td style="text-align:right">${rep.working_units.total_verified > 0 ? moneyC(rep.costs.tyres_batteries / rep.working_units.total_verified) : '—'}</td></tr>
                <tr><td>Hydraulic Internal Hoses</td><td style="text-align:right">${moneyC(rep.costs.hydraulic_hoses)}</td><td style="text-align:right">${rep.working_units.total_verified > 0 ? moneyC(rep.costs.hydraulic_hoses / rep.working_units.total_verified) : '—'}</td></tr>
                <tr><td>Fuel Burn (${num(rep.fuel.total_litres)} L)</td><td style="text-align:right">${moneyC(rep.costs.fuel_cost)}</td><td style="text-align:right">${moneyC(rep.unit_economics.fuel_cost_per_unit)}</td></tr>
                <tr><td>Driver &amp; Other Costs</td><td style="text-align:right">${moneyC(rep.costs.driver_other_cost)}</td><td style="text-align:right">${moneyC(rep.unit_economics.driver_cost_per_unit)}</td></tr>
                <tr style="font-weight:800;border-top:2px solid var(--border)"><td>TOTAL OPERATING COST</td><td style="text-align:right">${moneyC(rep.costs.grand_total_cost)}</td><td style="text-align:right">${moneyC(rep.unit_economics.total_cost_per_unit)}</td></tr>
              </tbody>
            </table>
          </div>

          <div class="card" style="padding:16px">
            <h3 style="margin:0 0 10px 0;font-size:15px">3 · Maintenance &amp; Fleet Bills (${rep.job_cards.length} Jobs · ${rep.service_jobs.length} Services · ${rep.fleet_bills.length} Bills)</h3>
            <div style="max-height:320px;overflow-y:auto">
              <table class="table" style="width:100%;font-size:12px">
                <thead><tr><th>Date / Mo</th><th>Type / Ref</th><th>Details</th><th style="text-align:right">Amount</th></tr></thead>
                <tbody>
                  ${rep.job_cards.slice(0, 15).map((j) => `<tr><td>${esc(j.job_date)}</td><td><span class="badge amber">Job</span> ${esc(j.job_no)}</td><td>${esc(String(j.description || '').slice(0, 50))}</td><td style="text-align:right">${moneyC(j.total_cost)}</td></tr>`).join('')}
                  ${rep.service_jobs.slice(0, 15).map((sv) => `<tr><td>${esc(sv.service_date)}</td><td><span class="badge blue">Svc</span> ${esc(sv.job_no || 'SVC-' + sv.id)}</td><td>${esc(sv.service_type || 'Service')}</td><td style="text-align:right">${moneyC(sv.grand_total)}</td></tr>`).join('')}
                  ${rep.fleet_bills.map((b) => `<tr><td>${rep.year}-${String(b.month).padStart(2, '0')}</td><td><span class="badge green">Bill</span> ${esc(b.invoice_number || '')}</td><td>Actual ${num(b.actual_units)} / Billed ${num(b.billable_units)}</td><td style="text-align:right">${moneyC(b.billed_lkr)}</td></tr>`).join('')}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      `;
    }

    // Initial load (respect optional ?tab= query in hash, e.g. #/vehicle-costing?tab=hydraulic-recon)
    const hashQuery = String(location.hash || '').split('?')[1] || '';
    const spInit = new URLSearchParams(hashQuery);
    const reqTab = spInit.get('tab');
    const validTabs = ['fleet-summary', 'single-vehicle', 'annual-vehicle', 'revenue', 'driver-costs', 'hydraulic-recon'];
    if (reqTab && validTabs.includes(reqTab)) {
      setActiveTab(reqTab);
    } else {
      renderCurrentTab();
    }
  }

  // Register route
  if (typeof window !== 'undefined') {
    window.routes = window.routes || {};
    window.routes['vehicle-costing'] = renderVehicleCosting;
  }
})();
