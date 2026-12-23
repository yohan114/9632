'use strict';

/**
 * Fuel-Confirmed Working Vehicles & Machinery Register UI
 *
 * Mounted inside Fuel -> Reports (#/fuel-reports?tab=working-fleet) via
 * `window.renderWorkingFleetReportTab(container, ctx)`.
 * Also supports direct hash route `#/working-fleet-report`.
 */

(function () {
  function fmtLkr(val, costVisible) {
    if (!costVisible || val === null || val === undefined) return '<span class="muted">Restricted</span>';
    return 'Rs ' + Number(val || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function fmtNum(val, dec = 2) {
    if (val === null || val === undefined || isNaN(Number(val))) return '—';
    return Number(val).toLocaleString(undefined, { minimumFractionDigits: dec, maximumFractionDigits: dec });
  }

  function statusBadge(status) {
    const st = String(status || '').toUpperCase();
    let cls = 'badge';
    let style = 'background:#fef3c7;color:#92400e';
    if (st === 'WORK-VERIFIED-SAME-DAY') style = 'background:#dcfce7;color:#166534';
    else if (st === 'WORK-VERIFIED-INTERVAL') style = 'background:#dbeafe;color:#1e40af';
    else if (st === 'CONDITION-CONFLICT' || st === 'SITE-UNRESOLVED' || st === 'ASSET-UNMATCHED') style = 'background:#fee2e2;color:#991b1b';
    return `<span class="${cls}" style="font-size:10.5px;padding:2px 6px;border-radius:4px;font-weight:700;white-space:nowrap;${style}">${esc(st || '—')}</span>`;
  }

  function todayLocalIso() {
    const d = new Date(Date.now() + 330 * 60000);
    return d.toISOString().slice(0, 10);
  }

  function monthStartEnd(offsetMonths = 0) {
    const nowSlst = new Date(Date.now() + 330 * 60000);
    const y = nowSlst.getUTCFullYear();
    const m = nowSlst.getUTCMonth() + offsetMonths;
    const first = new Date(Date.UTC(y, m, 1));
    const last = new Date(Date.UTC(y, m + 1, 0));
    return {
      from: first.toISOString().slice(0, 10),
      to: last.toISOString().slice(0, 10),
    };
  }

  function addDaysIso(iso, delta) {
    const d = new Date(`${iso}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + delta);
    return d.toISOString().slice(0, 10);
  }

  function buildQueryParams(state, extra = {}) {
    const p = new URLSearchParams();
    if (state.fromDate) p.set('fromDate', state.fromDate);
    if (state.toDate) p.set('toDate', state.toDate);
    if (state.projectId) p.set('projectId', state.projectId);
    if (state.category) p.set('category', state.category);
    if (state.ownership) p.set('ownership', state.ownership);
    if (state.fuelType) p.set('fuelType', state.fuelType);
    if (state.operationStatus) p.set('operationStatus', state.operationStatus);
    if (state.assetSearch) p.set('assetSearch', state.assetSearch);
    Object.entries(extra).forEach(([k, v]) => {
      if (v !== undefined && v !== null && v !== '') p.set(k, String(v));
    });
    return p;
  }

  function renderPaginationBar(pg, onPageChange, container) {
    if (!pg || pg.totalPages <= 1) {
      return pg ? `<div class="muted" style="font-size:12px;padding:8px 12px">Showing all <b>${pg.total.toLocaleString()}</b> record(s)</div>` : '';
    }
    const start = (pg.page - 1) * pg.pageSize + 1;
    const end = Math.min(pg.total, pg.page * pg.pageSize);
    const idPrefix = 'wfr_pg_' + Math.random().toString(36).slice(2, 7);
    setTimeout(() => {
      const prevBtn = container.querySelector(`#${idPrefix}_prev`);
      const nextBtn = container.querySelector(`#${idPrefix}_next`);
      if (prevBtn) prevBtn.onclick = () => onPageChange(Math.max(1, pg.page - 1));
      if (nextBtn) nextBtn.onclick = () => onPageChange(Math.min(pg.totalPages, pg.page + 1));
    }, 0);
    return `
      <div style="display:flex;justify-content:space-between;align-items:center;padding:10px 12px;border-top:1px solid var(--border);font-size:12px;gap:8px;flex-wrap:wrap">
        <span class="muted">Showing <b>${start.toLocaleString()}–${end.toLocaleString()}</b> of <b>${pg.total.toLocaleString()}</b> record(s)</span>
        <div style="display:flex;gap:6px;align-items:center">
          <button type="button" class="btn sm" id="${idPrefix}_prev" ${pg.hasPrev ? '' : 'disabled'}>← Prev</button>
          <span>Page <b>${pg.page}</b> / ${pg.totalPages}</span>
          <button type="button" class="btn sm" id="${idPrefix}_next" ${pg.hasNext ? '' : 'disabled'}>Next →</button>
        </div>
      </div>
    `;
  }

  function renderIssueLink(issueNo) {
    return `<a href="#/fuel?tab=issues&search=${encodeURIComponent(issueNo)}" style="font-family:monospace;font-size:11px;text-decoration:none" title="Open Fuel Issues Register">${esc(issueNo)}</a>`;
  }

  function renderAssetLink(row) {
    const code = row.assetCode || row.ecCode || row.registration || '';
    const display = row.assetDisplay || code;
    return `<a href="#/fuel?tab=vehicle-360&vehicle=${encodeURIComponent(code)}" style="font-weight:700;text-decoration:none" title="Open Vehicle Fuel 360° Profile">${esc(display)}</a>`;
  }

  async function renderWorkingFleetReportTab(box, opts = {}) {
    const today = todayLocalIso();
    const hashParts = (location.hash || '').split('?');
    const q = new URLSearchParams(hashParts[1] || '');

    const state = {
      fromDate: q.get('fromDate') || `${today.slice(0, 4)}-01-01`,
      toDate: q.get('toDate') || today,
      projectId: q.get('projectId') || '',
      category: q.get('category') || '',
      ownership: q.get('ownership') || '',
      fuelType: q.get('fuelType') || '',
      operationStatus: q.get('operationStatus') || '',
      assetSearch: q.get('assetSearch') || '',
      subTab: q.get('wftab') || 'daily',
      assetsView: 'working',
      page: 1,
      pageSize: 50,
      sortBy: 'date',
      sortDirection: 'asc',
      excType: '',
      drillDay: '',
    };

    box.innerHTML = `
      <div class="card" style="padding:14px;margin-bottom:12px">
        <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap;margin-bottom:10px">
          <div>
            <h2 style="margin:0;font-size:19px;font-weight:800">🚛 Fuel-Confirmed Working Vehicles &amp; Machinery Register</h2>
            <div class="muted" style="font-size:12px;margin-top:2px">
              Lists every vehicle/machine with at least one valid positive-litre fuel issue in the period. Operating site is resolved historically (not from current site or tank).
            </div>
          </div>
          <div style="display:flex;gap:6px;flex-wrap:wrap">
            <button type="button" class="btn sm" id="wfr_btn_excel">⬇ Export 11-Sheet Excel</button>
            <button type="button" class="btn sm" id="wfr_btn_print">🖨 Print / Save PDF</button>
          </div>
        </div>

        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">
          <span class="muted" style="font-size:11px;align-self:center;font-weight:600">Quick Range:</span>
          <button type="button" class="btn sm ghost" data-preset="this-month">This Month</button>
          <button type="button" class="btn sm ghost" data-preset="last-month">Last Month</button>
          <button type="button" class="btn sm ghost" data-preset="last-90">Last 90 Days</button>
          <button type="button" class="btn sm ghost" data-preset="ytd">Current Year</button>
        </div>

        <div style="display:grid;grid-template-columns:repeat(auto-fit, minmax(145px, 1fr));gap:8px;align-items:end">
          <div>
            <label style="font-size:11px;font-weight:700;display:block;margin-bottom:2px">From Date (SLST)</label>
            <input type="date" id="wfr_from" class="input sm" style="width:100%" value="${esc(state.fromDate)}">
          </div>
          <div>
            <label style="font-size:11px;font-weight:700;display:block;margin-bottom:2px">To Date (SLST)</label>
            <input type="date" id="wfr_to" class="input sm" style="width:100%" value="${esc(state.toDate)}">
          </div>
          <div>
            <label style="font-size:11px;font-weight:700;display:block;margin-bottom:2px">Operating Site / Project</label>
            <select id="wfr_project" class="input sm" style="width:100%"><option value="">All Permitted Sites</option></select>
          </div>
          <div>
            <label style="font-size:11px;font-weight:700;display:block;margin-bottom:2px">Category / Group</label>
            <select id="wfr_category" class="input sm" style="width:100%"><option value="">All Categories</option></select>
          </div>
          <div>
            <label style="font-size:11px;font-weight:700;display:block;margin-bottom:2px">Ownership</label>
            <select id="wfr_ownership" class="input sm" style="width:100%">
              <option value="">All Ownership</option>
              <option value="OWNED">Company-owned</option>
              <option value="HIRED">Hired/leased</option>
              <option value="THIRD_PARTY">Third-party/other</option>
              <option value="UNKNOWN">Ownership unknown</option>
            </select>
          </div>
          <div>
            <label style="font-size:11px;font-weight:700;display:block;margin-bottom:2px">Fuel Type</label>
            <select id="wfr_fuel" class="input sm" style="width:100%"><option value="">All Fuel Types</option></select>
          </div>
          <div>
            <label style="font-size:11px;font-weight:700;display:block;margin-bottom:2px">Operation Status</label>
            <select id="wfr_status" class="input sm" style="width:100%">
              <option value="">All Statuses</option>
              <option value="WORK-VERIFIED-SAME-DAY">Work Verified (Same-Day)</option>
              <option value="WORK-VERIFIED-INTERVAL">Work Verified (Interval)</option>
              <option value="FUEL-ISSUED-ONLY">Fuel Issued Only</option>
              <option value="CONDITION-CONFLICT">Condition Conflict</option>
              <option value="SITE-UNRESOLVED">Site Unresolved</option>
            </select>
          </div>
          <div>
            <label style="font-size:11px;font-weight:700;display:block;margin-bottom:2px">Search Asset / Slip / Driver</label>
            <input type="text" id="wfr_search" class="input sm" style="width:100%" placeholder="Code, reg, slip..." value="${esc(state.assetSearch)}">
          </div>
          <div style="display:flex;gap:6px">
            <button type="button" class="btn sm primary" id="wfr_apply" style="flex:1">Apply</button>
            <button type="button" class="btn sm" id="wfr_reset">Reset</button>
          </div>
        </div>
      </div>

      <div id="wfr_meta_strip" style="margin-bottom:10px"></div>
      <div id="wfr_kpi_grid" style="display:grid;grid-template-columns:repeat(auto-fit, minmax(155px, 1fr));gap:8px;margin-bottom:12px"></div>

      <div id="wfr_subtabs" style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px;border-bottom:1px solid var(--border);padding-bottom:8px">
        <button type="button" class="btn sm" data-sub="daily">📅 Daily Working Register</button>
        <button type="button" class="btn sm" data-sub="assets">🚛 All Working Vehicles &amp; Machinery</button>
        <button type="button" class="btn sm" data-sub="sites">🏗 Site-Wise Fleet</button>
        <button type="button" class="btn sm" data-sub="site-day">🗓 Day-Wise Site Summary</button>
        <button type="button" class="btn sm" data-sub="evidence">✅ Operation Verification</button>
        <button type="button" class="btn sm" data-sub="exceptions">⚠ Exceptions</button>
      </div>

      <div id="wfr_body"></div>
    `;

    let lastSummary = null;

    function syncFilterStateFromInputs() {
      state.fromDate = box.querySelector('#wfr_from').value;
      state.toDate = box.querySelector('#wfr_to').value;
      state.projectId = box.querySelector('#wfr_project').value;
      state.category = box.querySelector('#wfr_category').value;
      state.ownership = box.querySelector('#wfr_ownership').value;
      state.fuelType = box.querySelector('#wfr_fuel').value;
      state.operationStatus = box.querySelector('#wfr_status').value;
      state.assetSearch = box.querySelector('#wfr_search').value.trim();
      state.page = 1;
      state.drillDay = '';
    }

    function populateFilterOptions(optsData) {
      if (!optsData) return;
      const projSel = box.querySelector('#wfr_project');
      const curP = state.projectId;
      const pOptions = ['<option value="">All Permitted Sites</option>']
        .concat((optsData.projects || []).map((p) => `<option value="${esc(p.id)}">${esc(p.name)} (${esc(p.code)})</option>`));
      projSel.innerHTML = pOptions.join('');
      projSel.value = curP;

      const catSel = box.querySelector('#wfr_category');
      const curC = state.category;
      const grpOpts = (optsData.classificationGroups || []).map((g) => `<option value="${esc(g.key)}">[Group] ${esc(g.label)}</option>`);
      const catOpts = (optsData.categories || []).map((c) => `<option value="${esc(c)}">${esc(c)}</option>`);
      catSel.innerHTML = ['<option value="">All Categories</option>'].concat(grpOpts, catOpts).join('');
      catSel.value = curC;

      const fuelSel = box.querySelector('#wfr_fuel');
      const curF = state.fuelType;
      fuelSel.innerHTML = ['<option value="">All Fuel Types</option>']
        .concat((optsData.fuelTypes || []).map((f) => `<option value="${esc(f)}">${esc(f)}</option>`)).join('');
      fuelSel.value = curF;
    }

    function renderMetaAndKpis(data) {
      const m = data.runMeta || {};
      const S = data.summary || {};
      const R = data.reconciliation || {};
      const costVis = Boolean(S.costVisible);

      const recPill = R.ok
        ? `<span style="background:#dcfce7;color:#166534;padding:2px 7px;border-radius:4px;font-weight:700;font-size:11px">✓ RECONCILED</span>`
        : `<span style="background:#fee2e2;color:#991b1b;padding:2px 7px;border-radius:4px;font-weight:700;font-size:11px">CHECK TOTALS</span>`;

      box.querySelector('#wfr_meta_strip').innerHTML = `
        <div class="card" style="padding:8px 12px;display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;font-size:11.5px">
          <div>
            <b>Run:</b> <code>${esc(m.runId || '—')}</code> &nbsp;|&nbsp;
            <b>Period:</b> ${esc(m.fromDate)} → ${esc(m.toDate)} &nbsp;|&nbsp;
            <b>Scope:</b> ${m.scope && m.scope.scoped ? `Site-Locked (Project ${esc(m.scope.projectId || 'N/A')})` : 'All Permitted Sites'} &nbsp;|&nbsp;
            <b>Generated:</b> ${esc(m.generatedAtSlst || '')} &nbsp;|&nbsp;
            <b>Cut-off:</b> ${esc(m.sourceCutoff || 'Live')}
          </div>
          <div>${recPill}</div>
        </div>
      `;

      box.querySelector('#wfr_kpi_grid').innerHTML = `
        <div class="card" style="padding:10px 12px"><div class="muted" style="font-size:10.5px;font-weight:700">UNIQUE WORKING ASSETS</div><div style="font-size:20px;font-weight:800;color:#0f2744">${(S.uniqueAssets || 0).toLocaleString()}</div><div class="muted" style="font-size:11px">${S.uniqueVehicles || 0} Vehicles · ${S.uniqueMachinery || 0} Machinery${S.uniqueUnclassified ? ` · ${S.uniqueUnclassified} Unclass.` : ''}</div></div>
        <div class="card" style="padding:10px 12px"><div class="muted" style="font-size:10.5px;font-weight:700">ASSET-DAYS / SITE-DAYS</div><div style="font-size:20px;font-weight:800;color:#1d4ed8">${(S.totalAssetDays || 0).toLocaleString()}</div><div class="muted" style="font-size:11px">${(S.totalSiteAssetDays || 0).toLocaleString()} site-days · avg ${fmtNum(S.avgActiveAssetsPerDay, 1)}/day</div></div>
        <div class="card" style="padding:10px 12px"><div class="muted" style="font-size:10.5px;font-weight:700">ACTIVE SITES / SLIPS</div><div style="font-size:20px;font-weight:800;color:#047857">${S.activeSitesCount || 0} Sites</div><div class="muted" style="font-size:11px">${(S.totalFuelIssues || 0).toLocaleString()} valid slips${S.unresolvedOperatingSiteIssueCount ? ` · ${S.unresolvedOperatingSiteIssueCount} unresolved` : ''}</div></div>
        <div class="card" style="padding:10px 12px"><div class="muted" style="font-size:10.5px;font-weight:700">TOTAL FUEL LITRES</div><div style="font-size:20px;font-weight:800;color:#0284c7">${fmtNum(S.totalLitres, 1)} L</div><div class="muted" style="font-size:11px">Avg ${fmtNum(S.avgLitresPerIssue, 1)} L / slip</div></div>
        <div class="card" style="padding:10px 12px"><div class="muted" style="font-size:10.5px;font-weight:700">TOTAL FUEL COST</div><div style="font-size:18px;font-weight:800;color:#166534">${fmtLkr(S.totalCostLkr, costVis)}</div><div class="muted" style="font-size:11px">${costVis ? 'Valid slips total' : 'Cost restricted'}</div></div>
        <div class="card" style="padding:10px 12px"><div class="muted" style="font-size:10.5px;font-weight:700">OPERATION EVIDENCE</div><div style="font-size:13px;font-weight:700;margin-top:4px;color:#166534">${S.assetsWithSameDayEvidence || 0} Same-Day · <span style="color:#1e40af">${S.assetsWithIntervalEvidenceOnly || 0} Interval</span></div><div class="muted" style="font-size:11px">${S.assetsFuelIssuedOnly || 0} Fuel-Only · <span style="color:#b91c1c">${S.assetsWithConditionConflict || 0} Conflict</span></div></div>
        <div class="card" style="padding:10px 12px"><div class="muted" style="font-size:10.5px;font-weight:700">EXCEPTIONS / EXCLUDED</div><div style="font-size:18px;font-weight:800;color:${(S.unmatchedFuelAssetCount || 0) > 0 ? '#b91c1c' : '#d97706'}">${S.unmatchedFuelAssetCount || 0} Unmatched</div><div class="muted" style="font-size:11px">${S.excludedVoidedCount || 0} void · ${S.excludedNonMachineCount || 0} non-machine</div></div>
      `;
    }

    async function loadSummary() {
      const p = buildQueryParams(state);
      const data = await api(`/fuel/working-fleet/summary?${p.toString()}`);
      lastSummary = data;
      populateFilterOptions(data.filterOptions);
      renderMetaAndKpis(data);
      return data;
    }

    async function renderSubTab() {
      box.querySelectorAll('#wfr_subtabs button').forEach((b) => {
        b.classList.toggle('primary', b.getAttribute('data-sub') === state.subTab);
      });
      const body = box.querySelector('#wfr_body');
      body.innerHTML = `<div class="card muted" style="padding:24px;text-align:center">Loading Working Fleet Register…</div>`;
      try {
        if (!lastSummary) await loadSummary();
        const costVis = Boolean(lastSummary && lastSummary.summary && lastSummary.summary.costVisible);

        if (state.subTab === 'daily') {
          const p = buildQueryParams(state, {
            view: 'asset-site',
            page: state.page,
            pageSize: state.pageSize,
            sortBy: state.sortBy,
            sortDirection: state.sortDirection,
            day: state.drillDay,
          });
          const data = await api(`/fuel/working-fleet/daily?${p.toString()}`);
          const rows = data.rows || [];
          body.innerHTML = `
            <div class="card" style="padding:0;overflow:hidden">
              <div style="display:flex;justify-content:space-between;align-items:center;padding:10px 12px;border-bottom:1px solid var(--border);gap:8px;flex-wrap:wrap">
                <div style="font-size:12.5px;font-weight:700">Daily Asset-Site Register ${state.drillDay ? `(Date: ${esc(state.drillDay)} <button type="button" class="btn sm ghost" id="wfr_clear_day">Clear</button>)` : ''}</div>
                <div style="display:flex;gap:6px;align-items:center">
                  <select id="wfr_daily_sort" class="input sm">
                    <option value="date:asc">Date (Oldest First)</option>
                    <option value="date:desc">Date (Newest First)</option>
                    <option value="litres:desc">Highest Litres</option>
                    <option value="project:asc">Operating Site</option>
                    <option value="asset:asc">Asset Code</option>
                  </select>
                </div>
              </div>
              <div style="overflow-x:auto">
                <table class="table" style="width:100%;margin:0;font-size:12px">
                  <thead>
                    <tr>
                      <th>Date (SLST)</th><th>Operating Project / Site</th><th>Asset / Vehicle</th><th>Category</th>
                      <th>Ownership</th><th>Fuel</th><th style="text-align:right">Slips</th><th style="text-align:right">Litres</th>
                      <th style="text-align:right">Cost</th><th style="text-align:right">Meter</th><th>Driver</th>
                      <th>Fuel Source (Tank Project)</th><th>Issue #</th><th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${rows.length ? rows.map((r) => `
                      <tr>
                        <td style="white-space:nowrap">${esc(r.date)}</td>
                        <td>
                          <b>${esc(r.operatingProjectName)}</b>
                          ${r.operatingSiteName && r.operatingSiteName !== 'Not recorded' ? `<div class="muted" style="font-size:10.5px">${esc(r.operatingSiteName)}</div>` : ''}
                          <div class="muted" style="font-size:10px">${esc(r.operatingSiteSourceLabel)}</div>
                        </td>
                        <td>${renderAssetLink(r)}<div class="muted" style="font-size:10.5px">${esc(r.makeModel || '')}</div></td>
                        <td>${esc(r.category)}</td>
                        <td>${esc(r.ownershipLabel)}</td>
                        <td>${esc(r.fuelType)}</td>
                        <td style="text-align:right">${r.issueCount}</td>
                        <td style="text-align:right;font-weight:700">${fmtNum(r.totalLitres, 2)} L</td>
                        <td style="text-align:right">${fmtLkr(r.totalCostLkr, costVis)}</td>
                        <td style="text-align:right;white-space:nowrap">${r.meterReading != null ? `${fmtNum(r.meterReading, 1)} ${esc(r.meterType)}` : (r.meterFaulty ? '<span style="color:#b91c1c">Faulty</span>' : '—')}</td>
                        <td>${esc(r.driverName || '—')}</td>
                        <td>${esc(r.fuelSource || '—')}${r.fuelSourceProject ? `<div class="muted" style="font-size:10px">Tank proj: ${esc(r.fuelSourceProject)}</div>` : ''}</td>
                        <td>${(r.issueNos || []).map(renderIssueLink).join(', ')}</td>
                        <td>
                          ${statusBadge(r.operationStatus)}
                          ${r.siteUnresolved ? `<div style="margin-top:2px">${statusBadge('SITE-UNRESOLVED')}</div>` : ''}
                          ${r.multiSiteDay ? `<div class="muted" style="font-size:10px;color:#b45309;font-weight:700">MULTI-SITE DAY</div>` : ''}
                          ${r.sourceDiffersFromOperating ? `<div class="muted" style="font-size:10px;color:#1d4ed8">Tank ≠ Operating</div>` : ''}
                        </td>
                      </tr>`).join('') : '<tr><td colspan="14" class="muted" style="padding:24px;text-align:center">No valid fuel issues match these filters.</td></tr>'}
                  </tbody>
                </table>
              </div>
              ${renderPaginationBar(data.pagination, (nextPage) => { state.page = nextPage; renderSubTab(); }, body)}
            </div>
          `;
          const clearDay = body.querySelector('#wfr_clear_day');
          if (clearDay) clearDay.onclick = () => { state.drillDay = ''; state.page = 1; renderSubTab(); };
          const sortSel = body.querySelector('#wfr_daily_sort');
          sortSel.value = `${state.sortBy}:${state.sortDirection}`;
          sortSel.onchange = () => {
            const [sb, sd] = sortSel.value.split(':');
            state.sortBy = sb; state.sortDirection = sd; state.page = 1; renderSubTab();
          };
        } else if (state.subTab === 'assets') {
          const p = buildQueryParams(state, {
            view: state.assetsView,
            page: state.page,
            pageSize: state.pageSize,
            sortBy: state.sortBy === 'date' ? 'assetCode' : state.sortBy,
            sortDirection: state.sortDirection,
          });
          const data = await api(`/fuel/working-fleet/assets?${p.toString()}`);
          const rows = data.rows || [];
          const isNoFuel = state.assetsView === 'no-fuel';
          body.innerHTML = `
            <div class="card" style="padding:0;overflow:hidden">
              <div style="display:flex;justify-content:space-between;align-items:center;padding:10px 12px;border-bottom:1px solid var(--border);gap:8px;flex-wrap:wrap">
                <div style="display:flex;gap:6px;align-items:center">
                  <button type="button" class="btn sm ${!isNoFuel ? 'primary' : ''}" id="wfr_av_working">Working Fleet (${(lastSummary.summary.uniqueAssets || 0).toLocaleString()})</button>
                  <button type="button" class="btn sm ${isNoFuel ? 'primary' : ''}" id="wfr_av_nofuel">No Fuel Activity Reconciliation (${(lastSummary.summary.noFuelRegisteredFleetCount || 0).toLocaleString()})</button>
                </div>
                ${!isNoFuel ? `
                  <select id="wfr_asset_sort" class="input sm">
                    <option value="assetCode:asc">Asset Code (A–Z)</option>
                    <option value="activeDays:desc">Most Active Days</option>
                    <option value="lastFuelDate:desc">Most Recent Fuel Issue</option>
                    <option value="litres:desc">Highest Fuel Litres</option>
                    <option value="cost:desc">Highest Fuel Cost</option>
                    <option value="sitesVisited:desc">Most Sites Visited</option>
                    <option value="category:asc">Category</option>
                  </select>
                ` : ''}
              </div>
              <div style="overflow-x:auto">
                ${isNoFuel ? `
                  <table class="table" style="width:100%;margin:0;font-size:12px">
                    <thead><tr><th>Asset / Vehicle</th><th>Category</th><th>Make / Model</th><th>Ownership</th><th>Lifecycle</th><th>Current Project</th><th>Period Status</th></tr></thead>
                    <tbody>
                      ${rows.length ? rows.map((r) => `
                        <tr>
                          <td>${renderAssetLink(r)}</td>
                          <td>${esc(r.category)}</td>
                          <td>${esc(r.makeModel || '—')}</td>
                          <td>${esc(r.ownershipLabel)}</td>
                          <td>${esc(r.lifecycleStatus)}</td>
                          <td>${esc(r.currentProjectName)}</td>
                          <td class="muted">${esc(r.status)}</td>
                        </tr>`).join('') : '<tr><td colspan="7" class="muted" style="padding:20px;text-align:center">Every registered fleet asset received fuel in this period.</td></tr>'}
                    </tbody>
                  </table>
                ` : `
                  <table class="table" style="width:100%;margin:0;font-size:12px">
                    <thead>
                      <tr>
                        <th>#</th><th>Asset / Vehicle</th><th>Category</th><th>Ownership</th><th>Lifecycle</th>
                        <th>First Fuel</th><th>Last Fuel</th><th style="text-align:right">Days</th><th style="text-align:right">Sites</th>
                        <th style="text-align:right">Slips</th><th style="text-align:right">Litres</th><th style="text-align:right">Cost</th>
                        <th style="text-align:right">Avg L/Day</th><th style="text-align:right">Latest Meter</th><th>Driver</th><th>Status</th><th>Historical Sites</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${rows.length ? rows.map((a, idx) => `
                        <tr>
                          <td class="muted">${((data.pagination.page - 1) * data.pagination.pageSize) + idx + 1}</td>
                          <td>${renderAssetLink(a)}<div class="muted" style="font-size:10px">${esc(a.makeModel || '')}</div></td>
                          <td>${esc(a.category)}</td>
                          <td>${esc(a.ownershipLabel)}</td>
                          <td>${esc(a.lifecycleStatus)}</td>
                          <td style="white-space:nowrap">${esc(a.firstFuelDate)}</td>
                          <td style="white-space:nowrap">${esc(a.lastFuelDate)}</td>
                          <td style="text-align:right;font-weight:700">${a.activeDays}</td>
                          <td style="text-align:right">${a.sitesVisited}</td>
                          <td style="text-align:right">${a.issueCount}</td>
                          <td style="text-align:right;font-weight:700">${fmtNum(a.totalLitres, 2)} L</td>
                          <td style="text-align:right">${fmtLkr(a.totalCostLkr, costVis)}</td>
                          <td style="text-align:right">${fmtNum(a.avgLitresPerDay, 1)}</td>
                          <td style="text-align:right;white-space:nowrap">${a.latestMeter != null ? `${fmtNum(a.latestMeter, 1)} ${esc(a.meterType)}` : '—'}</td>
                          <td>${esc(a.latestDriver || '—')}</td>
                          <td>${statusBadge(a.operationStatus)}<div class="muted" style="font-size:10px">SD:${a.sameDayVerifiedDays} IV:${a.intervalVerifiedDays} FO:${a.fuelOnlyDays} CF:${a.conflictDays}</div></td>
                          <td>${esc((a.historicalSites || []).join(', ') || 'Unresolved')}</td>
                        </tr>`).join('') : '<tr><td colspan="17" class="muted" style="padding:24px;text-align:center">No unique working assets match these filters.</td></tr>'}
                    </tbody>
                  </table>
                `}
              </div>
              ${renderPaginationBar(data.pagination, (nextPage) => { state.page = nextPage; renderSubTab(); }, body)}
            </div>
          `;
          body.querySelector('#wfr_av_working').onclick = () => { state.assetsView = 'working'; state.page = 1; renderSubTab(); };
          body.querySelector('#wfr_av_nofuel').onclick = () => { state.assetsView = 'no-fuel'; state.page = 1; renderSubTab(); };
          const sortSel = body.querySelector('#wfr_asset_sort');
          if (sortSel) {
            sortSel.value = `${state.sortBy === 'date' ? 'assetCode' : state.sortBy}:${state.sortDirection}`;
            sortSel.onchange = () => {
              const [sb, sd] = sortSel.value.split(':');
              state.sortBy = sb; state.sortDirection = sd; state.page = 1; renderSubTab();
            };
          }
        } else if (state.subTab === 'sites') {
          const p = buildQueryParams(state);
          const data = await api(`/fuel/working-fleet/sites?${p.toString()}`);
          const sites = data.sites || [];
          body.innerHTML = sites.length ? sites.map((s) => `
            <details class="card" style="margin-bottom:10px;padding:0;overflow:hidden">
              <summary style="padding:12px 14px;cursor:pointer;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;font-size:13px">
                <div>
                  <b>${esc(s.projectName)}</b> <span class="muted">(${esc(s.projectCode)})</span>
                  ${s.unresolved ? statusBadge('SITE-UNRESOLVED') : ''}
                  <div class="muted" style="font-size:11px">${esc(s.firstFuelDate)} → ${esc(s.lastFuelDate)} · ${s.distinctActiveDays} active day(s)</div>
                </div>
                <div style="display:flex;gap:14px;font-size:12px;align-items:center;flex-wrap:wrap">
                  <span><b>${s.totalUniqueAssets}</b> unique (${s.distinctVehicles}V / ${s.distinctMachinery}M)</span>
                  <span><b>${s.issueCount}</b> slips</span>
                  <span><b>${fmtNum(s.totalLitres, 1)} L</b></span>
                  <span>${fmtLkr(s.totalCostLkr, costVis)}</span>
                </div>
              </summary>
              <div style="overflow-x:auto;border-top:1px solid var(--border)">
                <table class="table" style="width:100%;margin:0;font-size:12px">
                  <thead><tr><th>Asset / Vehicle</th><th>Category</th><th>Ownership</th><th>First Date</th><th>Last Date</th><th style="text-align:right">Days</th><th style="text-align:right">Slips</th><th style="text-align:right">Litres</th><th style="text-align:right">Cost</th></tr></thead>
                  <tbody>
                    ${(s.assets || []).map((a) => `
                      <tr>
                        <td>${renderAssetLink(a)}</td>
                        <td>${esc(a.category)}</td>
                        <td>${esc(a.ownershipLabel)}</td>
                        <td>${esc(a.firstFuelDate)}</td>
                        <td>${esc(a.lastFuelDate)}</td>
                        <td style="text-align:right">${a.activeDays}</td>
                        <td style="text-align:right">${a.issueCount}</td>
                        <td style="text-align:right;font-weight:700">${fmtNum(a.totalLitres, 2)} L</td>
                        <td style="text-align:right">${fmtLkr(a.totalCostLkr, costVis)}</td>
                      </tr>`).join('')}
                  </tbody>
                </table>
              </div>
            </details>`).join('') : '<div class="card muted" style="padding:24px;text-align:center">No site-wise fuel activity found.</div>';
        } else if (state.subTab === 'site-day') {
          const p = buildQueryParams(state, { view: 'site-day', page: state.page, pageSize: state.pageSize, sortBy: 'date', sortDirection: 'desc' });
          const data = await api(`/fuel/working-fleet/daily?${p.toString()}`);
          const rows = data.rows || [];
          body.innerHTML = `
            <div class="card" style="padding:0;overflow:hidden">
              <div style="padding:10px 12px;border-bottom:1px solid var(--border);font-size:12px" class="muted">
                Click any date/site row to drill into the exact vehicles, machines, and fuel slip numbers on that day.
              </div>
              <div style="overflow-x:auto">
                <table class="table" style="width:100%;margin:0;font-size:12px">
                  <thead>
                    <tr>
                      <th>Date</th><th>Site / Project</th><th style="text-align:right">Vehicles</th><th style="text-align:right">Machinery</th>
                      <th style="text-align:right">Total Unique</th><th style="text-align:right">Co. Distinct (Date)</th><th style="text-align:right">Multi-Site</th>
                      <th style="text-align:right">Slips</th><th style="text-align:right">Litres</th><th style="text-align:right">Cost</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${rows.length ? rows.map((r) => `
                      <tr class="wfr-drill-row" data-date="${esc(r.date)}" data-project="${esc(r.projectId || '')}" style="cursor:pointer">
                        <td style="font-weight:700">${esc(r.date)}</td>
                        <td>${esc(r.projectName)} <span class="muted">(${esc(r.projectCode)})</span></td>
                        <td style="text-align:right">${r.vehicles}</td>
                        <td style="text-align:right">${r.machinery}</td>
                        <td style="text-align:right;font-weight:700">${r.totalUniqueAssets}</td>
                        <td style="text-align:right">${r.companyWideDistinctAssetsOnDate}</td>
                        <td style="text-align:right">${r.multiSiteAssets ? `<span style="color:#b45309;font-weight:700">${r.multiSiteAssets}</span>` : '0'}</td>
                        <td style="text-align:right">${r.issueCount}</td>
                        <td style="text-align:right;font-weight:700">${fmtNum(r.totalLitres, 2)} L</td>
                        <td style="text-align:right">${fmtLkr(r.totalCostLkr, costVis)}</td>
                      </tr>`).join('') : '<tr><td colspan="10" class="muted" style="padding:24px;text-align:center">No daily site activity found.</td></tr>'}
                  </tbody>
                </table>
              </div>
              ${renderPaginationBar(data.pagination, (nextPage) => { state.page = nextPage; renderSubTab(); }, body)}
            </div>
          `;
          body.querySelectorAll('.wfr-drill-row').forEach((tr) => {
            tr.onclick = () => {
              state.drillDay = tr.getAttribute('data-date') || '';
              const pid = tr.getAttribute('data-project');
              if (pid) {
                state.projectId = pid;
                box.querySelector('#wfr_project').value = pid;
              }
              state.subTab = 'daily';
              state.page = 1;
              renderSubTab();
            };
          });
        } else if (state.subTab === 'evidence') {
          const p = buildQueryParams(state, { view: 'evidence', page: state.page, pageSize: state.pageSize });
          const data = await api(`/fuel/working-fleet/exceptions?${p.toString()}`);
          const rows = data.rows || [];
          body.innerHTML = `
            <div class="card" style="padding:0;overflow:hidden">
              <div style="padding:10px 12px;border-bottom:1px solid var(--border);font-size:12px" class="muted">
                Meter deltas are labeled as <b>interval evidence</b>, not proof of work on one exact day. Breakdown/idle conflicts never silently drop a fuel slip.
              </div>
              <div style="overflow-x:auto">
                <table class="table" style="width:100%;margin:0;font-size:12px">
                  <thead><tr><th>Asset</th><th>Date</th><th>Operating Project</th><th>Fuel Issue</th><th>Running Chart</th><th>Daily Condition</th><th>Work / Breakdown / Interval</th><th>Result</th><th>Detail</th></tr></thead>
                  <tbody>
                    ${rows.length ? rows.map((e) => `
                      <tr>
                        <td>${renderAssetLink(e)}</td>
                        <td style="white-space:nowrap">${esc(e.date)}</td>
                        <td>${esc(e.operatingProjectName)}</td>
                        <td>${esc(e.fuelIssueSummary)}</td>
                        <td>${esc(e.runningChart)}</td>
                        <td>${esc(e.dailyCondition)}</td>
                        <td>${esc(e.workRecord)}</td>
                        <td>${statusBadge(e.result)}</td>
                        <td class="muted" style="font-size:11px">${esc(e.resultDetail)}</td>
                      </tr>`).join('') : '<tr><td colspan="9" class="muted" style="padding:24px;text-align:center">No asset-day evidence records found.</td></tr>'}
                  </tbody>
                </table>
              </div>
              ${renderPaginationBar(data.pagination, (nextPage) => { state.page = nextPage; renderSubTab(); }, body)}
            </div>
          `;
        } else {
          const p = buildQueryParams(state, { view: 'exceptions', page: state.page, pageSize: state.pageSize, type: state.excType });
          const data = await api(`/fuel/working-fleet/exceptions?${p.toString()}`);
          const rows = data.rows || [];
          const counts = data.exceptionCounts || {};
          const chips = [`<button type="button" class="btn sm ${!state.excType ? 'primary' : ''}" data-etype="">All (${Object.values(counts).reduce((a, b) => a + b, 0)})</button>`]
            .concat(Object.entries(counts).sort().map(([k, v]) => `<button type="button" class="btn sm ${state.excType === k ? 'primary' : ''}" data-etype="${esc(k)}">${esc(k)} (${v})</button>`));
          body.innerHTML = `
            <div class="card" style="padding:10px 12px;margin-bottom:10px;display:flex;gap:6px;flex-wrap:wrap" id="wfr_exc_chips">${chips.join('')}</div>
            <div class="card" style="padding:0;overflow:hidden">
              <div style="overflow-x:auto">
                <table class="table" style="width:100%;margin:0;font-size:12px">
                  <thead><tr><th>ID</th><th>Type</th><th>Severity</th><th>Excl.?</th><th>Date</th><th>Issue Ref</th><th>Asset</th><th>Operating Site</th><th>Dispensing Site</th><th style="text-align:right">Litres</th><th>Reason</th></tr></thead>
                  <tbody>
                    ${rows.length ? rows.map((x) => `
                      <tr>
                        <td style="font-family:monospace;font-size:11px">${esc(x.id)}</td>
                        <td style="font-weight:700">${esc(x.type)}</td>
                        <td>${esc(x.severity)}</td>
                        <td>${x.excludedFromMain ? '<b>YES</b>' : 'NO'}</td>
                        <td style="white-space:nowrap">${esc(x.localDate || '—')}</td>
                        <td>${x.issueNo ? renderIssueLink(x.issueNo) : '—'}</td>
                        <td>${x.assetCode ? renderAssetLink(x) : esc(x.assetDisplay)}</td>
                        <td>${esc(x.operatingProjectName)}</td>
                        <td>${esc(x.dispensingProjectName)}</td>
                        <td style="text-align:right">${x.litres != null ? `${fmtNum(x.litres, 2)} L` : '—'}</td>
                        <td style="font-size:11.5px">${esc(x.reason)}</td>
                      </tr>`).join('') : '<tr><td colspan="11" class="muted" style="padding:24px;text-align:center">No exceptions in this filter.</td></tr>'}
                  </tbody>
                </table>
              </div>
              ${renderPaginationBar(data.pagination, (nextPage) => { state.page = nextPage; renderSubTab(); }, body)}
            </div>
          `;
          body.querySelectorAll('#wfr_exc_chips button').forEach((b) => {
            b.onclick = () => { state.excType = b.getAttribute('data-etype') || ''; state.page = 1; renderSubTab(); };
          });
        }
      } catch (err) {
        body.innerHTML = `<div class="card err" style="padding:18px"><b>Unable to load Working Fleet Register:</b> ${esc(err.message || String(err))}</div>`;
      }
    }

    async function runReload() {
      try {
        await loadSummary();
        await renderSubTab();
      } catch (err) {
        box.querySelector('#wfr_body').innerHTML = `<div class="card err" style="padding:18px"><b>Report Error:</b> ${esc(err.message || String(err))}</div>`;
      }
    }

    box.querySelector('#wfr_apply').onclick = () => { syncFilterStateFromInputs(); runReload(); };
    box.querySelector('#wfr_reset').onclick = () => {
      state.fromDate = `${today.slice(0, 4)}-01-01`;
      state.toDate = today;
      state.projectId = ''; state.category = ''; state.ownership = '';
      state.fuelType = ''; state.operationStatus = ''; state.assetSearch = '';
      state.drillDay = ''; state.excType = ''; state.page = 1;
      box.querySelector('#wfr_from').value = state.fromDate;
      box.querySelector('#wfr_to').value = state.toDate;
      box.querySelector('#wfr_project').value = '';
      box.querySelector('#wfr_category').value = '';
      box.querySelector('#wfr_ownership').value = '';
      box.querySelector('#wfr_fuel').value = '';
      box.querySelector('#wfr_status').value = '';
      box.querySelector('#wfr_search').value = '';
      runReload();
    };
    box.querySelectorAll('[data-preset]').forEach((btn) => {
      btn.onclick = () => {
        const preset = btn.getAttribute('data-preset');
        if (preset === 'this-month') {
          const r = monthStartEnd(0);
          state.fromDate = r.from; state.toDate = r.to;
        } else if (preset === 'last-month') {
          const r = monthStartEnd(-1);
          state.fromDate = r.from; state.toDate = r.to;
        } else if (preset === 'last-90') {
          state.fromDate = addDaysIso(today, -89); state.toDate = today;
        } else {
          state.fromDate = `${today.slice(0, 4)}-01-01`; state.toDate = today;
        }
        box.querySelector('#wfr_from').value = state.fromDate;
        box.querySelector('#wfr_to').value = state.toDate;
        state.page = 1;
        runReload();
      };
    });
    box.querySelectorAll('#wfr_subtabs button').forEach((b) => {
      b.onclick = () => {
        state.subTab = b.getAttribute('data-sub');
        state.page = 1;
        if (state.subTab === 'assets' && state.sortBy === 'date') state.sortBy = 'assetCode';
        if (state.subTab === 'daily' && state.sortBy === 'assetCode') state.sortBy = 'date';
        renderSubTab();
      };
    });
    box.querySelector('#wfr_btn_excel').onclick = () => {
      syncFilterStateFromInputs();
      const p = buildQueryParams(state);
      window.open(`/api/fuel/working-fleet/export.xlsx?${p.toString()}`, '_blank');
    };
    box.querySelector('#wfr_btn_print').onclick = () => {
      syncFilterStateFromInputs();
      const p = buildQueryParams(state);
      window.open(`/api/fuel/working-fleet/print.html?${p.toString()}`, '_blank');
    };

    await runReload();
  }

  if (typeof window !== 'undefined') {
    window.renderWorkingFleetReportTab = renderWorkingFleetReportTab;
    window.routes = window.routes || {};
    window.routes['working-fleet-report'] = async (content) => {
      content.innerHTML = `<div class="crumb"><a href="#/dashboard">Dashboard</a> / <a href="#/fuel">Fuel System</a> / <a href="#/fuel-reports">Fuel Reports</a> / Working Fleet Register</div><div id="wfr_standalone"></div>`;
      await renderWorkingFleetReportTab(content.querySelector('#wfr_standalone'));
    };
  }
})();
