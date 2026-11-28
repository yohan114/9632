'use strict';

/**
 * WorkshopOne Host Module for Integrated Hydraulic Hose Shop (:1949).
 *
 * Responsibilities:
 *   1. Embeds the CSP-hardened Hydraulic React SPA (`/hydraulic/<section>?embed=1`)
 *      inside WorkshopOne's persistent shell with bidirectional route & deep-link sync.
 *   2. Provides an inline searchable Machine <-> WorkshopOne Fleet Asset Linker modal
 *      (zero browser prompt/confirm popups).
 *   3. Renders & wires the "Hydraulic Hose Shop Work" card inside WorkshopOne Job Cards
 *      (`#/jobs/:id`), enabling 1-click Dispatch to Hydraulic Shop and 1-click Attach
 *      for existing same-vehicle hose bills.
 */
(function () {
  const ROUTE_TO_SECTION = {
    'hydraulic': 'dashboard',
    'hydraulic-dashboard': 'dashboard',
    'hydraulic-invoices': 'invoices',
    'hydraulic-jobs': 'jobs',
    'hydraulic-inventory': 'inventory',
    'hydraulic-profit': 'job-profit',
    'hydraulic-labour-bills': 'labour-bills',
    'hydraulic-procurement': 'procurement',
    'hydraulic-ledger': 'ledger',
  };

  const SECTION_TO_ROUTE = {
    'dashboard': 'hydraulic-dashboard',
    'invoices': 'hydraulic-invoices',
    'jobs': 'hydraulic-jobs',
    'inventory': 'hydraulic-inventory',
    'job-profit': 'hydraulic-profit',
    'labour-bills': 'hydraulic-labour-bills',
    'procurement': 'hydraulic-procurement',
    'ledger': 'hydraulic-ledger',
  };

  const SECTION_LABELS = {
    'dashboard': 'Hydraulic Overview',
    'invoices': 'Invoices & Billing',
    'jobs': 'Bench Jobs & Quotes',
    'inventory': 'Stock & Rate Card',
    'job-profit': 'Job Profit Analysis',
    'labour-bills': 'Labour Bills Workflow',
    'procurement': 'Procurement & POs',
    'ledger': 'General Ledger',
  };

  function fmtRs(n) {
    return 'Rs. ' + Number(n || 0).toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  // ---- Inline Searchable Asset Picker Modal (replaces browser prompt) -------
  function openAssetPickerSubModal(machineId, machineLabel, onLinked) {
    const picker = document.createElement('div');
    picker.className = 'modal-bg modal-backdrop';
    picker.style.zIndex = '1060';
    picker.innerHTML = `
      <div class="modal" style="max-width:560px;width:94vw;padding:20px">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;gap:10px">
          <div>
            <h3 style="margin:0;font-size:16px;font-weight:800">Select WorkshopOne Vehicle / Asset</h3>
            <div class="muted" style="font-size:12px">Linking Hydraulic Machine: <b>${esc(machineLabel)}</b></div>
          </div>
          <button type="button" class="btn sm" id="btn_hyd_ap_close">✕</button>
        </div>
        <div style="display:flex;gap:8px;margin-bottom:10px">
          <input type="text" id="hyd_ap_q" class="input" style="flex:1" placeholder="Type vehicle code, reg no, or type (e.g. HEX-18, VR-64, ZA-7092)..." value="${esc(machineLabel)}">
          <button type="button" class="btn primary sm" id="btn_hyd_ap_go">Search</button>
        </div>
        <div id="hyd_ap_list" style="max-height:300px;overflow-y:auto;border:1px solid var(--border);border-radius:8px;padding:4px">
          <div class="muted" style="padding:18px;text-align:center">Searching WorkshopOne register…</div>
        </div>
        <div style="display:flex;justify-content:flex-end;margin-top:12px">
          <button type="button" class="btn sm" id="btn_hyd_ap_cancel">Cancel</button>
        </div>
      </div>
    `;
    document.body.appendChild(picker);

    const close = () => picker.remove();
    picker.querySelector('#btn_hyd_ap_close').onclick = close;
    picker.querySelector('#btn_hyd_ap_cancel').onclick = close;
    picker.onclick = (e) => { if (e.target === picker) close(); };

    const qInput = picker.querySelector('#hyd_ap_q');
    const listEl = picker.querySelector('#hyd_ap_list');

    async function runSearch() {
      const q = (qInput.value || '').trim();
      listEl.innerHTML = '<div class="muted" style="padding:16px;text-align:center">Searching…</div>';
      try {
        const rows = await api(`/hydraulic/w1-assets/search?limit=25&q=${encodeURIComponent(q)}`);
        if (!Array.isArray(rows) || !rows.length) {
          listEl.innerHTML = '<div class="muted" style="padding:18px;text-align:center">No matching WorkshopOne assets found. Try a shorter code.</div>';
          return;
        }
        listEl.innerHTML = rows.map((a) => `
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 10px;border-bottom:1px solid var(--border)">
            <div>
              <div style="font-weight:700;font-size:13px">${esc(a.code)}${a.registration && a.registration !== a.code ? ` <span class="muted">(${esc(a.registration)})</span>` : ''}</div>
              <div class="muted" style="font-size:11.5px">${esc([a.brand, a.type, a.status].filter(Boolean).join(' · ') || 'WorkshopOne Asset')}</div>
            </div>
            <button type="button" class="btn primary sm" data-pick-aid="${a.id}" data-pick-code="${esc(a.code)}">Link</button>
          </div>
        `).join('');

        listEl.querySelectorAll('[data-pick-aid]').forEach((btn) => {
          btn.onclick = async () => {
            btn.disabled = true;
            try {
              await api(`/hydraulic/machines/${machineId}/link-w1-asset`, {
                method: 'POST',
                body: { w1AssetId: Number(btn.dataset.pickAid) },
              });
              if (typeof toast === 'function') toast(`Linked ${machineLabel} → ${btn.dataset.pickCode}`);
              close();
              if (typeof onLinked === 'function') onLinked();
            } catch (err) {
              if (typeof toast === 'function') toast(err.message || 'Link failed', 'err');
              btn.disabled = false;
            }
          };
        });
      } catch (err) {
        listEl.innerHTML = `<div class="err" style="padding:12px">${esc(err.message || err)}</div>`;
      }
    }

    picker.querySelector('#btn_hyd_ap_go').onclick = runSearch;
    qInput.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); runSearch(); } };
    runSearch();
    setTimeout(() => qInput.focus(), 40);
  }

  // ---- Machine <-> Fleet Links Modal ----------------------------------------
  function openMachineLinksModal() {
    const modal = document.createElement('div');
    modal.className = 'modal-bg modal-backdrop';
    modal.innerHTML = `
      <div class="modal" style="max-width:880px;width:95vw;padding:22px">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;gap:12px">
          <div>
            <h2 style="margin:0;font-size:18px;font-weight:800">🔗 Hydraulic Machines ↔ WorkshopOne Fleet Assets</h2>
            <div class="muted" style="font-size:12px">Links internal hydraulic hose bills to canonical WorkshopOne vehicles without creating duplicate assets</div>
          </div>
          <button type="button" class="btn sm" id="btn_hyd_links_x">✕</button>
        </div>
        <div id="hyd_links_body" style="min-height:180px">
          <div class="muted" style="padding:24px 0;text-align:center">Loading hydraulic machine links…</div>
        </div>
      </div>
    `;
    document.body.appendChild(modal);

    const closeModal = () => modal.remove();
    modal.querySelector('#btn_hyd_links_x').onclick = closeModal;
    modal.onclick = (e) => { if (e.target === modal) closeModal(); };

    async function loadLinks() {
      const bodyEl = modal.querySelector('#hyd_links_body');
      try {
        const res = await api('/hydraulic/machines/w1-links');
        const sum = res.summary || {};
        const rows = res.machines || [];
        const canEdit = (typeof isAdmin === 'function' && isAdmin()) || (typeof canDo === 'function' && canDo('hydraulic.customer.manage'));

        bodyEl.innerHTML = `
          <div style="display:flex;gap:10px;flex-wrap:wrap;align-items:center;justify-content:space-between;margin-bottom:12px">
            <div style="display:flex;gap:8px;flex-wrap:wrap;font-size:12px">
              <span class="badge ok">Linked: ${Number(sum.linked || 0)}</span>
              <span class="badge">Shop Overhead: ${Number(sum.shop_overhead || 0)}</span>
              <span class="badge ${Number(sum.unmatched || 0) > 0 ? 'warn' : 'ok'}">Unmatched: ${Number(sum.unmatched || 0)}</span>
              <span class="muted">Total: ${Number(sum.total || 0)}</span>
            </div>
            ${canEdit ? '<button type="button" class="btn primary sm" id="btn_hyd_auto_sync">⚡ Auto-Match Unlinked Machines</button>' : ''}
          </div>
          <div style="max-height:420px;overflow-y:auto;border:1px solid var(--border);border-radius:8px">
            <table class="table" style="width:100%;margin:0;font-size:12.5px">
              <thead style="position:sticky;top:0;background:var(--card,#fff)">
                <tr>
                  <th style="padding:8px 10px">Hydraulic Machine</th>
                  <th style="padding:8px 10px">Status</th>
                  <th style="padding:8px 10px">Linked WorkshopOne Asset</th>
                  <th style="padding:8px 10px;text-align:right">Finalized Bills</th>
                  ${canEdit ? '<th style="padding:8px 10px;text-align:right">Action</th>' : ''}
                </tr>
              </thead>
              <tbody>
                ${rows.map((m) => {
                  const st = m.LinkStatus || 'unmatched';
                  const badgeCls = m.w1Asset ? 'ok' : (st === 'shop_overhead' ? '' : 'warn');
                  const assetTxt = m.w1Asset
                    ? `<a href="#/assets/${m.w1Asset.id}" data-close-modal style="font-weight:700">${esc(m.w1Asset.code)}</a>${m.w1Asset.registration ? ` (${esc(m.w1Asset.registration)})` : ''}`
                    : (st === 'shop_overhead' ? '<span class="muted">Shop / Standby Overhead</span>' : '<span class="muted">Not linked</span>');
                  return `
                    <tr>
                      <td style="padding:7px 10px">
                        <div style="font-weight:600">${esc(m.Name || m.Code)}</div>
                        <div class="muted" style="font-size:11px">${esc(m.Code)} · ${esc(m.CustomerName || '')}</div>
                      </td>
                      <td style="padding:7px 10px"><span class="badge ${badgeCls}">${esc(st)}</span></td>
                      <td style="padding:7px 10px">${assetTxt}</td>
                      <td style="padding:7px 10px;text-align:right">
                        ${Number(m.FinalizedInvoices || 0)} · ${fmtRs(m.FinalizedTotal)}
                      </td>
                      ${canEdit ? `<td style="padding:7px 10px;text-align:right;white-space:nowrap">
                        <button type="button" class="btn sm" data-link-mid="${m.MachineID}" data-link-name="${esc(m.Name || m.Code)}">Link Asset</button>
                        ${st !== 'shop_overhead' ? `<button type="button" class="btn sm" data-oh-mid="${m.MachineID}" title="Tag as non-vehicle shop overhead">Overhead</button>` : ''}
                      </td>` : ''}
                    </tr>
                  `;
                }).join('')}
              </tbody>
            </table>
          </div>
          <div style="display:flex;justify-content:flex-end;margin-top:12px">
            <button type="button" class="btn" id="btn_hyd_links_close">Close</button>
          </div>
        `;

        bodyEl.querySelector('#btn_hyd_links_close').onclick = closeModal;
        const autoBtn = bodyEl.querySelector('#btn_hyd_auto_sync');
        if (autoBtn) {
          autoBtn.onclick = async () => {
            autoBtn.disabled = true;
            try {
              const r = await api('/hydraulic/machines/sync-w1-links', { method: 'POST', body: {} });
              const st = r.stats || {};
              if (typeof toast === 'function') toast(`Auto-matched ${st.autoMatched || 0} machine(s), ${st.shopOverhead || 0} shop overhead.`);
              await loadLinks();
            } catch (err) {
              if (typeof toast === 'function') toast(err.message || 'Auto-match failed', 'err');
              autoBtn.disabled = false;
            }
          };
        }

        bodyEl.querySelectorAll('[data-oh-mid]').forEach((btn) => {
          btn.onclick = async () => {
            try {
              await api(`/hydraulic/machines/${btn.dataset.ohMid}/link-w1-asset`, {
                method: 'POST',
                body: { linkStatus: 'shop_overhead' },
              });
              if (typeof toast === 'function') toast('Tagged as Shop Overhead');
              await loadLinks();
            } catch (err) {
              if (typeof toast === 'function') toast(err.message || 'Update failed', 'err');
            }
          };
        });

        bodyEl.querySelectorAll('[data-link-mid]').forEach((btn) => {
          btn.onclick = () => {
            openAssetPickerSubModal(Number(btn.dataset.linkMid), btn.dataset.linkName || '', loadLinks);
          };
        });
      } catch (err) {
        bodyEl.innerHTML = `<div class="err" style="padding:14px">Failed to load machine links: ${esc(err.message || err)}</div>`;
      }
    }

    loadLinks();
  }

  // ---- WorkshopOne Job Card <-> Hydraulic Hose Shop Section -----------------
  function renderHydraulicJobSectionHtml(job, hydraulicWork) {
    if (!hydraulicWork) return '';
    const canHyd = (typeof isAdmin === 'function' && isAdmin()) || (typeof canView === 'function' && canView('hydraulic')) || (typeof canDo === 'function' && canDo('hydraulic.view'));
    if (!canHyd) return '';

    const linkedInvs = hydraulicWork.linkedInvoices || [];
    const linkedJobs = hydraulicWork.linkedBenchJobs || [];
    const candidates = hydraulicWork.candidateUnlinkedInvoices || [];
    const totals = hydraulicWork.totals || {};
    const canLink = (typeof isAdmin === 'function' && isAdmin()) || (typeof canDo === 'function' && canDo('hydraulic.job.manage'));
    const canBill = (typeof isAdmin === 'function' && isAdmin()) || (typeof canDo === 'function' && canDo('hydraulic.invoice.create'));

    const statusBadge = (st) => {
      if (st === 'INCLUDE_OUR_COST' || st === 'INCLUDE_BILLED') return '<span class="badge ok">Verified P&amp;L</span>';
      if (st === 'EXCLUDE_DUPLICATE') return '<span class="badge">Excluded Dup</span>';
      return '<span class="badge warn">Pending P&amp;L Review</span>';
    };

    return `
      <div class="card section" id="w1_hyd_job_section" style="border-left:4px solid #4f46e5">
        <div class="toolbar" style="margin:0 0 10px;flex-wrap:wrap;gap:8px">
          <div>
            <h3 style="margin:0">🔩 Hydraulic Hose Shop Work
              <span class="muted" style="font-size:12px;font-weight:500">(${linkedInvs.length} bill(s) · ${linkedJobs.length} bench job(s))</span>
            </h3>
            <div class="muted" style="font-size:11.5px">
              ${linkedInvs.length ? `Billed: <b>${fmtRs(totals.billedTotal)}</b> · Shop Landed Cost: <b>${fmtRs(totals.ourCostTotal)}</b> · Market Savings: <b style="color:#059669">${fmtRs(totals.marketSavings)}</b>` : 'No Hydraulic Hose Shop bills linked to this job card yet.'}
            </div>
          </div>
          <div class="spacer"></div>
          ${canLink && job.asset_id ? `<button type="button" class="btn sm primary" id="btn_w1_dispatch_hyd_job">🔧 Send Bench Job to Hose Shop</button>` : ''}
          ${canBill && job.asset_id ? `<button type="button" class="btn sm" id="btn_w1_dispatch_hyd_inv">🧾 Create Hose Invoice</button>` : ''}
        </div>

        ${linkedJobs.length ? `
          <div style="margin-bottom:10px">
            <div class="muted" style="font-size:11px;font-weight:700;text-transform:uppercase;margin-bottom:4px">Linked Hydraulic Bench Jobs</div>
            <div class="table-wrap"><table>
              <thead><tr><th>Job No</th><th>Received</th><th>Hose Spec / Work</th><th>Status</th><th class="num">Est. Total</th><th>Invoice</th></tr></thead>
              <tbody>
                ${linkedJobs.map((bj) => `<tr>
                  <td><a href="#/hydraulic-jobs"><b>${esc(bj.JobNo)}</b></a></td>
                  <td>${esc(bj.ReceivedAt || '—')}</td>
                  <td>${esc([bj.HoseSpec, bj.Description].filter(Boolean).join(' — ') || '—')}</td>
                  <td><span class="badge">${esc(bj.Status || 'open')}</span></td>
                  <td class="num">${fmtRs(bj.EstimatedTotal)}</td>
                  <td>${bj.InvoiceNo ? esc(bj.InvoiceNo) : '<span class="muted">Not invoiced</span>'}</td>
                </tr>`).join('')}
              </tbody>
            </table></div>
          </div>` : ''}

        ${linkedInvs.length ? `
          <div class="table-wrap" style="margin-bottom:8px"><table>
            <thead><tr><th>Hydraulic Bill</th><th>Date</th><th>Status</th><th class="num">Shop Cost</th><th class="num">Internal Billed</th><th>P&amp;L Status</th><th class="num">Action</th></tr></thead>
            <tbody>
              ${linkedInvs.map((inv) => `<tr>
                <td><a href="/api/hydraulic/invoices/${inv.InvoiceID}/html" target="_blank" rel="noreferrer"><b>${esc(inv.InvoiceNo)}</b></a></td>
                <td>${esc(inv.InvoiceDate || '—')}</td>
                <td><span class="badge ok">${esc(inv.Status)}</span></td>
                <td class="num">${fmtRs(inv.OurCostTotal)}</td>
                <td class="num"><b>${fmtRs(inv.GrandTotal)}</b></td>
                <td>${statusBadge(inv.W1CostStatus)}</td>
                <td class="num" style="white-space:nowrap">
                  <a class="btn sm" href="/api/hydraulic/invoices/${inv.InvoiceID}/html" target="_blank" rel="noreferrer">🖨 Print</a>
                  ${canLink ? `<button type="button" class="btn sm" data-hyd-unlink-inv="${inv.InvoiceID}">Unlink</button>` : ''}
                </td>
              </tr>`).join('')}
            </tbody>
          </table></div>` : ''}

        ${candidates.length && canLink ? `
          <div style="margin-top:8px;padding:10px 12px;border-radius:8px;background:rgba(245,158,11,0.08);border:1px solid rgba(245,158,11,0.35)">
            <div style="font-size:12px;font-weight:700;color:#92400e;margin-bottom:6px">
              ⚡ ${candidates.length} unlinked Hydraulic Hose bill(s) found for ${esc(job.asset_code || 'this vehicle')} in this job window — attach to link records:
            </div>
            <div style="display:flex;flex-direction:column;gap:6px">
              ${candidates.map((c) => `
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;background:#fff;padding:6px 10px;border-radius:6px;border:1px solid #fde68a">
                  <div>
                    <a href="/api/hydraulic/invoices/${c.InvoiceID}/html" target="_blank" rel="noreferrer"><b>${esc(c.InvoiceNo)}</b></a>
                    <span class="muted"> · ${esc(c.InvoiceDate)} · Shop Cost ${fmtRs(c.OurCostTotal)} · Billed ${fmtRs(c.GrandTotal)}</span>
                  </div>
                  <button type="button" class="btn sm primary" data-hyd-attach-inv="${c.InvoiceID}">+ Attach to Job ${esc(job.job_no)}</button>
                </div>
              `).join('')}
            </div>
          </div>` : ''}
      </div>
    `;
  }

  function wireHydraulicJobSection(container, job, hydraulicWork, onReload) {
    const sec = qs('#w1_hyd_job_section', container);
    if (!sec || !job) return;

    async function dispatchToHydraulic(targetRoute) {
      try {
        let machineId = hydraulicWork && hydraulicWork.machine ? hydraulicWork.machine.MachineID : null;
        let machineName = hydraulicWork && hydraulicWork.machine ? hydraulicWork.machine.Name : (job.asset_code || '');
        if (!machineId && job.asset_id) {
          const ensured = await api('/hydraulic/machines/ensure-for-w1-asset', {
            method: 'POST',
            body: { w1AssetId: job.asset_id },
          });
          if (ensured && ensured.machine) {
            machineId = ensured.machine.MachineID;
            machineName = ensured.machine.Name;
          }
        }
        const params = new URLSearchParams();
        params.set('new', '1');
        if (machineId) params.set('machineId', String(machineId));
        if (machineName) params.set('machineName', machineName);
        params.set('w1JobCardId', String(job.id));
        if (job.job_no) params.set('w1JobNo', job.job_no);
        if (job.description) params.set('desc', String(job.description).slice(0, 140));
        location.hash = `#/${targetRoute}?${params.toString()}`;
      } catch (err) {
        if (typeof toast === 'function') toast(err.message || 'Could not launch Hydraulic Shop', 'err');
      }
    }

    const btnJob = qs('#btn_w1_dispatch_hyd_job', sec);
    if (btnJob) btnJob.onclick = () => dispatchToHydraulic('hydraulic-jobs');

    const btnInv = qs('#btn_w1_dispatch_hyd_inv', sec);
    if (btnInv) btnInv.onclick = () => dispatchToHydraulic('hydraulic-invoices');

    sec.querySelectorAll('[data-hyd-attach-inv]').forEach((btn) => {
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          await api(`/hydraulic/invoices/${btn.dataset.hydAttachInv}/link-w1-job`, {
            method: 'POST',
            body: { w1JobCardId: job.id },
          });
          if (typeof toast === 'function') toast('Hydraulic bill attached to Job Card');
          if (typeof onReload === 'function') onReload();
        } catch (err) {
          if (typeof toast === 'function') toast(err.message || 'Attach failed', 'err');
          btn.disabled = false;
        }
      };
    });

    sec.querySelectorAll('[data-hyd-unlink-inv]').forEach((btn) => {
      btn.onclick = async () => {
        btn.disabled = true;
        try {
          await api(`/hydraulic/invoices/${btn.dataset.hydUnlinkInv}/link-w1-job`, {
            method: 'POST',
            body: { w1JobCardId: null },
          });
          if (typeof toast === 'function') toast('Unlinked Hydraulic bill from Job Card');
          if (typeof onReload === 'function') onReload();
        } catch (err) {
          if (typeof toast === 'function') toast(err.message || 'Unlink failed', 'err');
          btn.disabled = false;
        }
      };
    });
  }

  // ---- Native Single-Shell Mount (Zero Iframe, Zero "Full Window" Split) ----
  let hydAssetsPromise = null;
  let hydMountedEl = null;

  function getBuildQueryToken() {
    try {
      const scripts = document.querySelectorAll('script[src*="/app.js"]');
      for (const s of scripts) {
        const m = String(s.getAttribute('src') || '').match(/[?&]v=([^&]+)/);
        if (m) return m[1];
      }
    } catch (_) {}
    return String(Date.now());
  }

  function ensureHydraulicBundleLoaded() {
    if (window.WOHydraulicApp && typeof window.WOHydraulicApp.mount === 'function') {
      return Promise.resolve(window.WOHydraulicApp);
    }
    if (hydAssetsPromise) return hydAssetsPromise;

    const v = getBuildQueryToken();
    hydAssetsPromise = new Promise((resolve, reject) => {
      if (!document.getElementById('wo_hyd_module_css')) {
        const link = document.createElement('link');
        link.id = 'wo_hyd_module_css';
        link.rel = 'stylesheet';
        link.href = `/hydraulic/hyd-module.css?v=${encodeURIComponent(v)}`;
        document.head.appendChild(link);
      }

      const existingScript = document.getElementById('wo_hyd_module_js');
      if (existingScript) {
        if (window.WOHydraulicApp && typeof window.WOHydraulicApp.mount === 'function') {
          resolve(window.WOHydraulicApp);
          return;
        }
        existingScript.remove();
      }

      const script = document.createElement('script');
      script.id = 'wo_hyd_module_js';
      script.src = `/hydraulic/hyd-module.js?v=${encodeURIComponent(v)}`;
      script.onload = () => {
        if (window.WOHydraulicApp && typeof window.WOHydraulicApp.mount === 'function') {
          resolve(window.WOHydraulicApp);
        } else {
          hydAssetsPromise = null;
          reject(new Error('Hydraulic module loaded without WOHydraulicApp export. Run npm run build:hydraulic.'));
        }
      };
      script.onerror = () => {
        hydAssetsPromise = null;
        reject(new Error('Failed to load /hydraulic/hyd-module.js. Run npm run build:hydraulic.'));
      };
      document.head.appendChild(script);
    });

    return hydAssetsPromise;
  }

  function extractHashQuery() {
    const h = String(location.hash || '');
    const qi = h.indexOf('?');
    return qi >= 0 ? h.slice(qi + 1) : '';
  }

  function unmountHydraulicView() {
    if (window.WOHydraulicApp && typeof window.WOHydraulicApp.unmount === 'function') {
      try {
        window.WOHydraulicApp.unmount();
      } catch (_) {}
    }
    hydMountedEl = null;
  }

  function buildHostProps(section, extraQuery) {
    return {
      section,
      query: extraQuery || '',
      me: window.woShellBridge && typeof window.woShellBridge.getMe === 'function'
        ? window.woShellBridge.getMe()
        : null,
      navigate: (hash) => {
        if (!hash) return;
        const normalized = hash.startsWith('#') ? hash : `#/${hash.replace(/^\/+/, '')}`;
        if (location.hash === normalized) {
          if (window.woShellBridge && typeof window.woShellBridge.render === 'function') {
            window.woShellBridge.render();
          }
        } else {
          location.hash = normalized;
        }
      },
      onSectionChange: (targetSection, queryStr, replace) => {
        if (targetSection === 'users') {
          location.hash = '#/access';
          return;
        }
        const targetRoute = SECTION_TO_ROUTE[targetSection] || 'hydraulic-dashboard';
        const nextHash = `#/${targetRoute}${queryStr ? `?${queryStr}` : ''}`;
        const lbl = qs('#hyd_host_title');
        if (lbl) lbl.textContent = SECTION_LABELS[targetSection] || 'Hydraulic Hose Shop';
        if (location.hash !== nextHash) {
          if (replace) {
            history.replaceState(null, '', nextHash);
            if (window.WONav && typeof window.WONav.syncShell === 'function') {
              window.WONav.syncShell(targetRoute, nextHash, []);
            }
            if (window.WOHydraulicApp && typeof window.WOHydraulicApp.update === 'function') {
              window.WOHydraulicApp.update(buildHostProps(targetSection, queryStr || ''));
            }
          } else {
            location.hash = nextHash;
          }
        } else if (window.WOHydraulicApp && typeof window.WOHydraulicApp.update === 'function') {
          window.WOHydraulicApp.update(buildHostProps(targetSection, queryStr || ''));
        }
      },
      toast: (msg, kind) => {
        if (typeof toast === 'function') toast(msg, kind || 'ok');
      },
      openMachineLinks: openMachineLinksModal,
    };
  }

  async function renderHydraulicRoute(content, section) {
    const extraQuery = extractHashQuery();
    const title = SECTION_LABELS[section] || 'Hydraulic Hose Shop';
    const hostProps = buildHostProps(section, extraQuery);

    const existingMount = qs('#wo-hyd-root', content);
    if (existingMount && hydMountedEl === existingMount && window.WOHydraulicApp && typeof window.WOHydraulicApp.update === 'function') {
      const lbl = qs('#hyd_host_title', content);
      if (lbl) lbl.textContent = title;
      window.WOHydraulicApp.update(hostProps);
      return;
    }

    unmountHydraulicView();

    content.innerHTML = `
      <div class="wo-hyd-shell" style="display:flex;flex-direction:column;gap:12px">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;padding:10px 14px;background:var(--surface,#fff);border:1px solid var(--border,#e2e8f0);border-radius:10px">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
            <span style="font-size:18px">🔩</span>
            <div>
              <div style="font-weight:800;font-size:15px;line-height:1.2" id="hyd_host_title">${esc(title)}</div>
              <div class="muted" style="font-size:11.5px">Hydraulic Hose Repair &amp; Smart Billing · Unified WorkshopOne ERP</div>
            </div>
          </div>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <button type="button" class="btn sm" id="btn_hyd_machine_links" title="Review and link Hydraulic Machines to WorkshopOne Fleet Assets">🔗 Machine ↔ Fleet Links</button>
            <a class="btn sm" href="#/vehicle-costing?tab=hydraulic-recon" title="Reconcile internal Hydraulic hose bills into Vehicle Final Costing & P&L">⚖️ P&amp;L Reconciliation</a>
          </div>
        </div>
        <div id="wo-hyd-root" style="min-height:420px">
          <div class="card" style="padding:36px;text-align:center">
            <div class="muted">Loading Hydraulic Hose Shop…</div>
          </div>
        </div>
      </div>
    `;

    const linkBtn = qs('#btn_hyd_machine_links', content);
    if (linkBtn) linkBtn.onclick = openMachineLinksModal;

    const mountEl = qs('#wo-hyd-root', content);
    try {
      const appMod = await ensureHydraulicBundleLoaded();
      // Abort mount if the user navigated away while bundle was downloading
      if (!document.body.contains(mountEl)) return;
      hydMountedEl = mountEl;
      appMod.mount(mountEl, hostProps);
    } catch (err) {
      if (document.body.contains(mountEl)) {
        mountEl.innerHTML = `<div class="card err" style="padding:20px"><b>Hydraulic UI failed to load:</b> ${esc(err.message || err)}</div>`;
      }
    }
  }

  // ---- 3-System Dashboard, Asset 360 & Needs Attention Renderers ------------
  function renderHydraulicDashboardStatusHtml(hs) {
    if (!hs) return '';
    const recPending = (hs.reconciliation && hs.reconciliation.pending) || 0;
    const fmtC = typeof moneyC === 'function' ? moneyC : fmtRs;
    const fmtN = typeof num === 'function' ? num : (v) => String(v || 0);
    return `
      <div class="card section" style="margin-bottom:14px;border-top:3px solid #4f46e5">
        <div class="toolbar" style="margin:0 0 8px;flex-wrap:wrap;gap:6px">
          <h3 style="margin:0">🔩 Hydraulic Hose Shop Status (${esc(hs.monthKey || 'MTD')})</h3>
          <div class="spacer"></div>
          <a class="sm btn" href="#/vehicle-costing?tab=hydraulic-recon">⚖️ P&amp;L Recon (${recPending})</a>
          <a class="sm btn primary" href="#/hydraulic-dashboard">Open Hydraulic Shop →</a>
        </div>
        <div class="grid" style="grid-template-columns:repeat(auto-fit,minmax(165px,1fr));gap:8px">
          <a class="card stat" href="#/hydraulic-invoices" style="text-decoration:none;margin:0;padding:10px 12px">
            <span class="n" style="font-size:18px;color:#059669">${fmtC(hs.monthExternalRevenue || 0)}</span>
            <span class="l">External Revenue (${fmtN(hs.monthExternalInvoices || 0)} inv)</span>
          </a>
          <a class="card stat" href="#/hydraulic-invoices" style="text-decoration:none;margin:0;padding:10px 12px">
            <span class="n" style="font-size:18px;color:#4f46e5">${fmtC(hs.monthInternalWorkValue || 0)}</span>
            <span class="l">Own-Fleet Hose Work (${fmtN(hs.monthInternalInvoices || 0)} inv)</span>
          </a>
          <a class="card stat" href="#/hydraulic-labour-bills?tab=my_actions" style="text-decoration:none;margin:0;padding:10px 12px">
            <span class="n" style="font-size:18px;color:${hs.pendingLabourBillsCount ? 'var(--red)' : 'inherit'}">${fmtN(hs.pendingLabourBillsCount || 0)}</span>
            <span class="l">Pending Labour Bills (${fmtC(hs.pendingLabourBillsAmount || 0)})</span>
          </a>
          <a class="card stat" href="#/hydraulic-inventory" style="text-decoration:none;margin:0;padding:10px 12px">
            <span class="n" style="font-size:18px;color:${hs.lowStockCount ? 'var(--amber)' : 'var(--green)'}">${fmtN(hs.lowStockCount || 0)}</span>
            <span class="l">Low Stock Hose SKUs (of ${fmtN(hs.inventorySkuCount || 0)})</span>
          </a>
          <a class="card stat" href="#/vehicle-costing?tab=hydraulic-recon" style="text-decoration:none;margin:0;padding:10px 12px">
            <span class="n" style="font-size:18px;color:${recPending ? 'var(--amber)' : 'var(--green)'}">${fmtN(recPending)}</span>
            <span class="l">P&amp;L Recon Pending</span>
          </a>
        </div>
      </div>`;
  }

  function renderAsset3SystemPanelsHtml(a, opts) {
    const fs = a && a.fuel_summary ? a.fuel_summary : null;
    const hh = a && a.hydraulic_hose_history ? a.hydraulic_hose_history : null;
    const canHydJob = !!(opts && opts.canHydJob);
    const canHydBill = !!(opts && opts.canHydBill);
    const canFuelView = !!(opts && opts.canFuelView);
    const fmtM = typeof money === 'function' ? money : fmtRs;
    const fmtN = typeof num === 'function' ? num : (v) => String(v || 0);
    const tbl = typeof tableWrap === 'function' ? tableWrap : () => '';

    const fuelCard = fs ? `
      <div class="card section" style="border-left:4px solid #0ea5e9">
        <div class="toolbar" style="margin:0 0 10px;flex-wrap:wrap;gap:8px">
          <div>
            <h3 style="margin:0">⛽ Fuel Burn &amp; Recent Dispenses</h3>
            <div class="muted" style="font-size:12px">
              Lifetime: <b>${fmtN(fs.lifetime_litres || 0)} L</b> (${fmtM(fs.lifetime_cost || 0)} across ${fmtN(fs.lifetime_count || 0)} issue${fs.lifetime_count === 1 ? '' : 's'})
              · ${esc(fs.month_key || 'This Month')}: <b>${fmtN(fs.month_litres || 0)} L</b> (${fmtM(fs.month_cost || 0)})
            </div>
          </div>
          <div class="spacer"></div>
          ${canFuelView ? '<a class="btn sm" href="#/fuel">Open Fuel Operations →</a>' : ''}
        </div>
        ${(fs.recent_issues || []).length ? tbl(
          [{ label: 'Date' }, { label: 'Slip No' }, { label: 'Tank / Bowser' }, { label: 'Driver / Recipient' }, { label: 'Meter', num: true }, { label: 'Litres', num: true }, { label: 'Cost', num: true }],
          fs.recent_issues.map((fi) => `<tr>
            <td>${esc(fi.issue_date || '—')}</td>
            <td class="mono">${esc(fi.issue_no || ('#' + fi.id))}</td>
            <td>${esc(fi.tank_name || 'Bowser')}</td>
            <td class="muted">${esc(fi.recipient_name || '—')}</td>
            <td class="num">${fi.meter_reading != null ? fmtN(fi.meter_reading) : '<span class="muted">—</span>'}</td>
            <td class="num"><b>${fmtN(fi.litres || 0)} L</b></td>
            <td class="num"><b>${fmtM(fi.total_price || 0)}</b></td>
          </tr>`),
          { scroll: true }
        ) : '<span class="muted">No fuel dispenses recorded for this vehicle yet.</span>'}
      </div>` : '';

    const reconBadge = (st) => {
      if (st === 'INCLUDE_OUR_COST' || st === 'INCLUDE_BILLED') return '<span class="badge green">Verified P&amp;L</span>';
      if (st === 'EXCLUDE_DUPLICATE' || st === 'SHOP_OVERHEAD') return '<span class="badge">Excluded</span>';
      return '<span class="badge amber">Pending Review</span>';
    };

    const hydCard = hh ? `
      <div class="card section" style="border-left:4px solid #4f46e5">
        <div class="toolbar" style="margin:0 0 10px;flex-wrap:wrap;gap:8px">
          <div>
            <h3 style="margin:0">🔩 Hydraulic Hose Shop History
              <span class="muted" style="font-size:12px;font-weight:500">(${fmtN(hh.count || 0)} bill${hh.count === 1 ? '' : 's'})</span>
            </h3>
            <div class="muted" style="font-size:12px">
              Shop Cost: <b>${fmtM(hh.our_cost_total || 0)}</b> · Internal Billed: <b>${fmtM(hh.total || 0)}</b> · Market Savings: <b style="color:#059669">${fmtM(hh.market_savings || 0)}</b>
              · Verified in P&amp;L: <b style="color:#4338ca">${fmtM(hh.verified_total || 0)}</b>${hh.pending_count ? ` · <span style="color:#b45309">${hh.pending_count} pending reconciliation</span>` : ''}
            </div>
          </div>
          <div class="spacer"></div>
          ${canHydJob ? '<button type="button" class="btn sm primary" id="asset_new_hyd_job_2">🔧 New Bench Job</button>' : ''}
          ${canHydBill ? '<button type="button" class="btn sm" id="asset_new_hyd_inv_2">🧾 New Hose Bill</button>' : ''}
          <a class="btn sm" href="#/vehicle-costing?tab=hydraulic-recon">⚖️ P&amp;L Recon</a>
        </div>
        ${(hh.invoices || []).length ? tbl(
          [{ label: 'Hydraulic Bill' }, { label: 'Date' }, { label: 'W1 Job Card' }, { label: 'Shop Cost', num: true }, { label: 'Internal Billed', num: true }, { label: 'P&L Status' }, { label: 'Action', num: true }],
          hh.invoices.map((hi) => `<tr>
            <td><a href="/api/hydraulic/invoices/${hi.InvoiceID}/html" target="_blank" rel="noreferrer"><b>${esc(hi.InvoiceNo)}</b></a></td>
            <td>${esc(hi.InvoiceDate || '—')}</td>
            <td>${hi.W1JobCardID ? `<a href="#/jobs/${hi.W1JobCardID}" class="badge blue">${esc(hi.w1JobNo || ('Job #' + hi.W1JobCardID))}</a>` : '<span class="muted">—</span>'}</td>
            <td class="num">${fmtM(hi.OurCostTotal || 0)}</td>
            <td class="num"><b>${fmtM(hi.GrandTotal || 0)}</b></td>
            <td>${reconBadge(hi.W1CostStatus)}</td>
            <td class="num"><a class="btn sm" href="/api/hydraulic/invoices/${hi.InvoiceID}/html" target="_blank" rel="noreferrer">🖨 Print</a></td>
          </tr>`),
          { scroll: true }
        ) : '<span class="muted">No finalized Hydraulic Hose Shop bills linked to this vehicle yet.</span>'}
      </div>` : '';

    return fuelCard + hydCard;
  }

  function wireAsset3SystemPanels(container, asset) {
    if (!container || !asset) return;
    const launch = async (targetRoute) => {
      try {
        const ensured = await api('/hydraulic/machines/ensure-for-w1-asset', {
          method: 'POST',
          body: { w1AssetId: asset.id },
        });
        const m = ensured && ensured.machine;
        const params = new URLSearchParams({ new: '1' });
        if (m && m.MachineID) params.set('machineId', String(m.MachineID));
        params.set('machineName', (m && m.Name) || asset.code || '');
        location.hash = `#/${targetRoute}?${params.toString()}`;
      } catch (err) {
        if (typeof toast === 'function') toast(err.message || 'Could not launch Hydraulic Hose Shop', 'err');
      }
    };
    const b1 = qs('#asset_new_hyd_job', container);
    const b2 = qs('#asset_new_hyd_job_2', container);
    const b3 = qs('#asset_new_hyd_inv_2', container);
    if (b1) b1.onclick = () => launch('hydraulic-jobs');
    if (b2) b2.onclick = () => launch('hydraulic-jobs');
    if (b3) b3.onclick = () => launch('hydraulic-invoices');
  }

  function renderHydraulicAttentionHtml(hy) {
    if (!hy) return '';
    const lbs = hy.pending_labour_bills || [];
    const lows = hy.low_stock || [];
    const ovs = hy.recon_overlaps || [];
    const recs = hy.pending_reclassifications || [];
    const totalHyd = lbs.length + lows.length + ovs.length + recs.length;
    const fmtM = typeof money === 'function' ? money : fmtRs;
    const fmtN = typeof num === 'function' ? num : (v) => String(v || 0);
    const tbl = typeof tableWrap === 'function' ? tableWrap : () => '';
    return `
      <div class="card section" style="border-left:4px solid #4f46e5">
        <div class="toolbar" style="margin:0 0 8px;flex-wrap:wrap;gap:8px">
          <h3 style="margin:0">🔩 Hydraulic Hose Shop Attention (${totalHyd})</h3>
          <div class="spacer"></div>
          <a class="btn sm" href="#/hydraulic-labour-bills?tab=my_actions">Labour Bills (${lbs.length}) →</a>
          <a class="btn sm" href="#/hydraulic-inventory">Low Stock (${lows.length}) →</a>
          <a class="btn sm" href="#/vehicle-costing?tab=hydraulic-recon">P&amp;L Overlaps (${ovs.length}) →</a>
        </div>
        ${lbs.length ? `<div style="margin-bottom:10px"><div class="muted" style="font-size:11.5px;font-weight:700;margin-bottom:4px">OPEN LABOUR BILLS AWAITING APPROVAL / PAYOUT (${lbs.length})</div>
          ${tbl([{ label: 'Bill No' }, { label: 'Stage' }, { label: 'Jobs', num: true }, { label: 'Amount', num: true }, { label: 'Action' }],
            lbs.map((b) => `<tr><td><b>${esc(b.BillNo)}</b></td><td><span class="badge amber">${esc(b.Status)}</span></td><td class="num">${fmtN(b.JobCount || 0)}</td><td class="num"><b>${fmtM(b.TotalAmount || 0)}</b></td><td><a class="btn sm" href="#/hydraulic-labour-bills?tab=my_actions">Open →</a></td></tr>`), { scroll: true })}</div>` : ''}
        ${ovs.length ? `<div style="margin-bottom:10px"><div class="muted" style="font-size:11.5px;font-weight:700;margin-bottom:4px">POTENTIAL DOUBLE-COUNT OVERLAPS WITH WORKSHOPONE (${ovs.length})</div>
          ${tbl([{ label: 'Hydraulic Bill' }, { label: 'Vehicle' }, { label: 'Date' }, { label: 'Billed', num: true }, { label: 'WorkshopOne Overlap' }],
            ovs.map((o) => `<tr><td><b>${esc(o.InvoiceNo)}</b></td><td>${o.w1Asset ? `<a href="#/assets/${o.w1Asset.id}">${esc(o.w1Asset.code)}</a>` : esc(o.MachineName || '—')}</td><td>${esc(o.InvoiceDate || '—')}</td><td class="num">${fmtM(o.GrandTotal || 0)}</td><td>${esc((o.overlaps || []).slice(0, 2).map((x) => x.ref).join(', '))} <a class="btn sm" href="#/vehicle-costing?tab=hydraulic-recon">Reconcile →</a></td></tr>`), { scroll: true })}</div>` : ''}
        ${lows.length ? `<div style="margin-bottom:10px"><div class="muted" style="font-size:11.5px;font-weight:700;margin-bottom:4px">HYDRAULIC LOW-STOCK HOSES &amp; FITTINGS (${lows.length})</div>
          ${tbl([{ label: 'SKU' }, { label: 'Product' }, { label: 'On Hand', num: true }, { label: 'Reorder Level', num: true }],
            lows.slice(0, 15).map((s) => `<tr><td class="mono">${esc(s.UniqueID || ('#' + s.InventoryID))}</td><td>${esc(s.ProductName)}${s.SpecificationCode ? ' <span class="muted">(' + esc(s.SpecificationCode) + ')</span>' : ''}</td><td class="num"><span class="badge red">${fmtN(s.Qty || 0)} ${esc(s.Unit || '')}</span></td><td class="num">${fmtN(s.ReorderLevel ?? 5)}</td></tr>`), { scroll: true })}</div>` : ''}
        ${recs.length ? `<div><div class="muted" style="font-size:11.5px;font-weight:700;margin-bottom:4px">PENDING INVOICE RECLASSIFICATIONS (${recs.length})</div>
          ${recs.map((r) => `<div class="cost-line"><span><b>${esc(r.InvoiceNo)}</b> · ${esc(r.BilledToName || '')} (${fmtM(r.GrandTotal || 0)})</span><a class="btn sm" href="#/hydraulic-invoices">Authorize →</a></div>`).join('')}</div>` : ''}
        ${totalHyd === 0 ? '<span class="ok">✓ Hydraulic Hose Shop has zero pending attention flags.</span>' : ''}
      </div>`;
  }

  window.routes = window.routes || {};
  for (const [routeKey, sec] of Object.entries(ROUTE_TO_SECTION)) {
    window.routes[routeKey] = (content) => renderHydraulicRoute(content, sec);
  }
  window.unmountHydraulicView = unmountHydraulicView;
  window.openHydraulicMachineLinksModal = openMachineLinksModal;
  window.renderHydraulicJobSectionHtml = renderHydraulicJobSectionHtml;
  window.wireHydraulicJobSection = wireHydraulicJobSection;
  window.renderHydraulicDashboardStatusHtml = renderHydraulicDashboardStatusHtml;
  window.renderAsset3SystemPanelsHtml = renderAsset3SystemPanelsHtml;
  window.wireAsset3SystemPanels = wireAsset3SystemPanels;
  window.renderHydraulicAttentionHtml = renderHydraulicAttentionHtml;
})();
