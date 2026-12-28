'use strict';
/* ============================================================================
 * Unique Part Number Master, Bulk Assignment, Bin Card Drawer,
 * Opening Stock Baseline, 1-Click Map / Quick-Create, and Unmapped MRN Queue.
 *
 * Uses relative /api/stores/* calls via WorkshopOne's global api() helper
 * so localhost:1949 and LAN clients work identically.
 * ============================================================================ */

(function () {
  const PN_STATE = {
    q: '',
    section: '',
    prefix: '',
    filter: 'all', // all | missing | assigned | instock
    storeId: '',
    selectedIds: new Set(),
    lastItems: [],
  };

  function pnBadge(partNumber, mappingStatus, stockItemId) {
    if (partNumber) {
      return `<span class="stamp pn-chip" ${stockItemId ? `data-open-bincard="${stockItemId}" style="cursor:pointer;background:#ecfdf5;color:#065f46;border:1px solid #a7f3d0;font-family:monospace;font-weight:700" title="Click to open Bin Card & movement history"` : 'style="background:#ecfdf5;color:#065f46;border:1px solid #a7f3d0;font-family:monospace;font-weight:700"'}>${esc(partNumber)}</span>`;
    }
    const st = String(mappingStatus || '').toUpperCase();
    if (st === 'NON_STOCK') return '<span class="badge blue" title="Direct Purchase / Non-Stock">Non-Stock</span>';
    if (st === 'PENDING_MAPPING') return '<span class="badge amber" title="Awaiting Storekeeper Part Number Mapping">⏳ Pending Map</span>';
    if (st === 'LEGACY_UNMAPPED') return '<span class="badge" style="opacity:0.75" title="Legacy record prior to Part Number linking">Legacy</span>';
    return '<span class="badge amber">Unassigned</span>';
  }

  function txnTypeBadge(t) {
    switch (t) {
      case 'OPENING_BALANCE': return '<span class="badge blue">Opening</span>';
      case 'GRN_IN': return '<span class="badge green">GRN In</span>';
      case 'ISSUE_OUT': return '<span class="badge red">Issue Out</span>';
      case 'RETURN_IN': return '<span class="badge green">Return In</span>';
      case 'ADJUSTMENT': return '<span class="badge amber">Adjustment</span>';
      case 'TRANSFER_IN': return '<span class="badge violet">Transfer In</span>';
      case 'TRANSFER_OUT': return '<span class="badge violet">Transfer Out</span>';
      default: return `<span class="badge">${esc(t || '')}</span>`;
    }
  }

  function wireBinCardLinks(root) {
    qsa('[data-open-bincard]', root).forEach((el) => {
      el.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        openBinCardDrawer(Number(el.dataset.openBincard), PN_STATE.storeId || null);
      };
    });
  }

  // ---- 1. Bin Card / Movement History Slide-Over Drawer ---------------------
  async function openBinCardDrawer(stockItemId, storeId = null) {
    if (!stockItemId) return;
    let existing = document.getElementById('wo-bincard-drawer');
    if (existing) existing.remove();

    const wrap = document.createElement('div');
    wrap.id = 'wo-bincard-drawer';
    wrap.style.cssText = 'position:fixed;inset:0;z-index:1200;display:flex;justify-content:flex-end;background:rgba(15,23,42,0.45);backdrop-filter:blur(1px)';
    wrap.innerHTML = `
      <div id="wo-bincard-panel" style="width:min(780px,96vw);height:100%;background:var(--surface,#fff);color:var(--text,#0f172a);box-shadow:-8px 0 28px rgba(0,0,0,0.22);display:flex;flex-direction:column;overflow:hidden">
        <div style="padding:14px 18px;border-bottom:1px solid var(--border,#e2e8f0);display:flex;align-items:center;gap:10px">
          <div style="flex:1">
            <div style="font-weight:700;font-size:15px" id="bc-title">📋 Bin Card — Loading…</div>
            <div class="muted" style="font-size:12px" id="bc-sub"></div>
          </div>
          <button class="sm" id="bc-close">✕ Close</button>
        </div>
        <div id="bc-body" style="padding:16px 18px;overflow:auto;flex:1"><div class="muted">Loading ledger…</div></div>
      </div>`;
    document.body.appendChild(wrap);

    const close = () => {
      document.removeEventListener('keydown', onKey);
      wrap.remove();
    };
    const onKey = (e) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    wrap.onclick = (e) => { if (e.target === wrap) close(); };
    qs('#bc-close', wrap).onclick = close;

    let activeStore = storeId || '';

    const load = async () => {
      const bcBody = qs('#bc-body', wrap);
      try {
        const qsParam = activeStore && activeStore !== 'all' ? `?store_id=${encodeURIComponent(activeStore)}` : '';
        const d = await api(`/stores/stock-master/${stockItemId}/bin-card${qsParam}`);
        const it = d.item;
        qs('#bc-title', wrap).innerHTML = `📋 Bin Card · ${it.part_number ? `<span class="stamp" style="font-family:monospace;background:#ecfdf5;color:#065f46;border:1px solid #a7f3d0">${esc(it.part_number)}</span>` : '<span class="badge amber">Unassigned</span>'} ${esc(it.name)}`;
        qs('#bc-sub', wrap).textContent = [
          it.category_name || it.section,
          it.oem_part_numbers ? `OEM/Alias: ${it.oem_part_numbers}` : null,
          it.unit ? `Unit: ${it.unit}` : null,
          it.rack ? `Rack: ${it.rack}` : null,
        ].filter(Boolean).join(' · ');

        const storeOpts = `<option value="">All stores (Combined)</option>`
          + (d.store_balances || []).map((sb) => `<option value="${sb.store_id}" ${String(activeStore) === String(sb.store_id) ? 'selected' : ''}>${esc(sb.store_name)} (${num(sb.on_hand_qty)})</option>`).join('');

        bcBody.innerHTML = `
          <div class="toolbar" style="margin:0 0 12px;flex-wrap:wrap;gap:8px">
            <label class="muted" style="font-size:12px">Store:</label>
            <select id="bc-store" style="max-width:250px">${storeOpts}</select>
            <div class="spacer"></div>
            ${canDo('stores.items.edit') ? '<button class="sm" id="bc-edit-pn">✎ Edit Part No.</button>' : ''}
            ${canDo('stores.items.edit') || canDo('stores.stock.count') ? '<button class="sm primary" id="bc-open-bal">📦 Set Physical / Opening Stock</button>' : ''}
          </div>
          <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-bottom:12px">
            <div class="card" style="margin:0;padding:10px 12px">
              <div class="muted" style="font-size:11px">ON-HAND STOCK</div>
              <div style="font-size:20px;font-weight:700;color:${it.on_hand_qty < 0 ? 'var(--danger,#dc2626)' : 'inherit'}">${num(it.on_hand_qty)} <span class="muted" style="font-size:12px">${esc(it.unit || 'nos')}</span></div>
            </div>
            <div class="card" style="margin:0;padding:10px 12px">
              <div class="muted" style="font-size:11px">RESERVED (APPROVED MRNs)</div>
              <div style="font-size:20px;font-weight:700;color:#b45309">${num(it.reserved_qty)} <span class="muted" style="font-size:12px">${esc(it.unit || 'nos')}</span></div>
            </div>
            <div class="card" style="margin:0;padding:10px 12px">
              <div class="muted" style="font-size:11px">AVAILABLE TO ISSUE</div>
              <div style="font-size:20px;font-weight:700;color:#047857">${num(it.available_qty)} <span class="muted" style="font-size:12px">${esc(it.unit || 'nos')}</span></div>
            </div>
          </div>
          <div class="muted" style="font-size:12px;margin-bottom:12px">
            ${it.baseline_at
              ? `<span class="badge green">✔ Physical Baseline Locked (${esc(String(it.baseline_at).slice(0, 10))})</span> Negative-stock protection active.`
              : `<span class="badge amber">⏳ Not Baselined Yet</span> Record an Opening Stock count to lock live physical accuracy & negative-stock protection.`}
          </div>
          ${(d.active_reservations && d.active_reservations.length) ? `
            <div class="card" style="margin:0 0 12px;padding:10px 12px">
              <div style="font-weight:700;font-size:13px;margin-bottom:6px">🔒 Active MRN Reservations (${d.active_reservations.length})</div>
              ${tableWrap(
                [{ label: 'MRN No.' }, { label: 'Date' }, { label: 'Vehicle / Job' }, { label: 'Appr', num: true }, { label: 'Issued', num: true }, { label: 'Reserved', num: true }],
                d.active_reservations.map((r) => `<tr>
                  <td><a href="#/stores?tab=mrn&id=${r.mrn_id}" onclick="document.getElementById('wo-bincard-drawer')?.remove()"><b>${esc(r.mrn_no)}</b></a></td>
                  <td>${esc((r.req_date || '').slice(0, 10))}</td>
                  <td>${esc([r.asset_code, r.job_no].filter(Boolean).join(' · ') || '—')}</td>
                  <td class="num">${num(r.qty_approved || r.qty)}</td>
                  <td class="num">${num(r.qty_issued || 0)}</td>
                  <td class="num"><span class="badge amber">${num(r.reserved_qty)}</span></td>
                </tr>`),
                { scroll: true }
              )}
            </div>` : ''}
          <div style="font-weight:700;font-size:13px;margin-bottom:6px">📜 Immutable Stock Transaction Ledger (${d.total_transactions ?? (d.transactions ? d.transactions.length : 0)})</div>
          ${d.transactions && d.transactions.length
            ? tableWrap(
                [{ label: 'Date / Txn' }, { label: 'Type' }, { label: 'Ref / Job' }, { label: 'Recipient' }, { label: 'Qty Δ', num: true }, { label: 'Before → After', num: true }, { label: 'Unit Cost', num: true }, { label: 'Notes' }],
                d.transactions.map((t) => `<tr>
                  <td style="white-space:nowrap"><div>${esc((t.created_at || '').slice(0, 16).replace('T', ' '))}</div><div class="muted" style="font-size:10.5px;font-family:monospace">${esc(t.txn_no)}</div></td>
                  <td>${txnTypeBadge(t.txn_type)}<div class="muted" style="font-size:10.5px">${esc(t.store_name || '')}</div></td>
                  <td><b>${esc(t.ref_no || '—')}</b>${t.job_no ? `<div class="muted" style="font-size:11px">${esc(t.job_no)}${t.asset_code ? ' · ' + esc(t.asset_code) : ''}</div>` : ''}</td>
                  <td>${esc(t.recipient_name || t.created_by_name || '—')}</td>
                  <td class="num" style="font-weight:700;color:${t.qty_delta < 0 ? 'var(--danger,#dc2626)' : '#047857'}">${t.qty_delta > 0 ? '+' : ''}${num(t.qty_delta)}</td>
                  <td class="num" style="white-space:nowrap">${num(t.balance_before)} → <b>${num(t.balance_after)}</b></td>
                  <td class="num">${t.unit_cost != null ? money(t.unit_cost) : '—'}</td>
                  <td style="font-size:11.5px;max-width:180px">${esc(t.notes || '')}</td>
                </tr>`),
                { scroll: true }
              )
            : '<div class="card"><p class="muted" style="margin:0">No immutable StockTransaction entries recorded for this Part Number yet. Record an Opening Balance, GRN receipt, or Issue to start the Bin Card audit trail.</p></div>'}
        `;

        qs('#bc-store', bcBody).onchange = (e) => { activeStore = e.target.value; load(); };
        const editBtn = qs('#bc-edit-pn', bcBody);
        if (editBtn) editBtn.onclick = () => openAssignPartNumberModal(it, load);
        const openBalBtn = qs('#bc-open-bal', bcBody);
        if (openBalBtn) openBalBtn.onclick = () => openOpeningBaselineModal([it], activeStore || null, load);
      } catch (e) {
        bcBody.innerHTML = `<div class="card err">${esc(e.message)}</div>`;
      }
    };
    await load();
  }

  // ---- 2. Single-Item Part Number Assignment Modal --------------------------
  async function openAssignPartNumberModal(item, onDone) {
    let prefixes = [];
    try { prefixes = await api('/stores/stock-master/prefixes'); } catch (_) {}
    const curPrefix = item.category_prefix || 'GEN';

    modal(`Assign Part Number · ${item.name}`, `
      <div class="muted" style="font-size:12px;margin-bottom:10px">
        Section: <b>${esc(item.section || 'general')}</b> · Legacy Code: <span class="stamp">${esc(item.code || '—')}</span>
      </div>
      <div class="row">
        <div class="fld">
          <label>Category Prefix</label>
          <select name="category_prefix" id="apn-prefix">
            ${(prefixes.length ? prefixes : [{ prefix: curPrefix, label: curPrefix }]).map((p) =>
              `<option value="${esc(p.prefix)}" ${p.prefix === curPrefix ? 'selected' : ''}>${esc(p.prefix)}- · ${esc(p.label)}</option>`
            ).join('')}
          </select>
        </div>
        <div class="fld">
          <label>Unique Part Number *</label>
          <div style="display:flex;gap:6px">
            <input type="text" name="part_number" id="apn-val" value="${esc(item.part_number || '')}" placeholder="e.g. FLT-0001" style="font-family:monospace;font-weight:700;text-transform:uppercase;flex:1">
            <button type="button" class="sm" id="apn-auto" title="Auto-generate next sequential Part Number for selected category prefix">⚡ Auto</button>
          </div>
          <div id="apn-status" style="font-size:11.5px;margin-top:4px"></div>
        </div>
      </div>
      <div class="fld" style="margin-top:8px">
        <label>OEM / Alias Search Codes <span class="muted" style="font-weight:400">(optional, pipe or comma separated — e.g. C-1121 | LF3000)</span></label>
        <input type="text" name="oem_part_numbers" value="${esc(item.oem_part_numbers || '')}" placeholder="OEM numbers, cross-references, or manufacturer codes">
      </div>
      <div class="row" style="margin-top:8px">
        <div class="fld">${field('Unit', 'unit', { value: item.unit || 'nos' })}</div>
        <div class="fld">${field('Unit Cost (Rs.)', 'unit_price', { type: 'number', value: item.unit_price ?? '' })}</div>
        <div class="fld">${field('Min Stock', 'min_stock', { type: 'number', value: item.min_stock ?? 0 })}</div>
        <div class="fld">${field('Rack / Bin', 'rack', { value: item.rack || '' })}</div>
      </div>
      <div style="margin-top:14px;text-align:right">
        <button class="primary" id="apn-save">Save Part Number</button>
      </div>`, (body, close) => {
      const inp = qs('#apn-val', body);
      const prefSel = qs('#apn-prefix', body);
      const statusEl = qs('#apn-status', body);
      const saveBtn = qs('#apn-save', body);
      let deb = null;
      let isDupBlocked = false;

      const checkDup = async () => {
        const v = inp.value.trim();
        if (!v) {
          isDupBlocked = false;
          statusEl.innerHTML = '<span class="muted">Enter a unique Part Number or click ⚡ Auto.</span>';
          saveBtn.disabled = false;
          return;
        }
        try {
          const chk = await api(`/stores/stock-master/check-part-number?part_number=${encodeURIComponent(v)}&exclude_id=${encodeURIComponent(item.stock_item_id || item.id)}`);
          if (chk.valid === false || !chk.available) {
            isDupBlocked = true;
            statusEl.innerHTML = `<span style="color:var(--danger,#dc2626);font-weight:600">✕ ${esc(chk.error || 'Part Number is already assigned or invalid')}</span>`;
            saveBtn.disabled = true;
          } else {
            isDupBlocked = false;
            statusEl.innerHTML = `<span style="color:#047857;font-weight:600">✓ Unique &amp; available (${esc(chk.display || v.toUpperCase())})</span>`;
            saveBtn.disabled = false;
          }
        } catch (e) {
          statusEl.textContent = '';
        }
      };

      inp.oninput = () => { clearTimeout(deb); deb = setTimeout(checkDup, 200); };
      qs('#apn-auto', body).onclick = async () => {
        try {
          const nxt = await api(`/stores/stock-master/next-part-number?prefix=${encodeURIComponent(prefSel.value)}`);
          inp.value = nxt.part_number;
          await checkDup();
        } catch (e) { toast(e.message, 'err'); }
      };
      checkDup();

      saveBtn.onclick = async () => {
        if (isDupBlocked) return toast('Fix duplicate Part Number first', 'err');
        const f = formData(body);
        if (!String(f.part_number || '').trim()) return toast('Enter a Part Number or click ⚡ Auto', 'err');
        saveBtn.disabled = true;
        try {
          const updated = await api(`/stores/stock-master/${item.stock_item_id || item.id}/part-number`, {
            method: 'PATCH',
            body: {
              part_number: f.part_number,
              oem_part_numbers: f.oem_part_numbers,
              category_prefix: f.category_prefix,
              unit: f.unit,
              unit_price: f.unit_price,
              min_stock: f.min_stock,
              rack: f.rack,
            },
          });
          toast(`Part Number ${updated.part_number} saved for ${updated.name}`);
          close();
          if (onDone) onDone(updated);
        } catch (e) {
          saveBtn.disabled = false;
          toast(e.message, 'err');
        }
      };
    });
  }

  // ---- 3. Bulk Auto-Assign Part Numbers Modal -------------------------------
  async function openBulkAssignModal(sourceItems, onDone) {
    const candidates = (sourceItems || []).filter((x) => !x.part_number).slice(0, 100);
    if (!candidates.length) {
      return toast('Select unassigned stock items (or filter "Missing Part No.") first.', 'err');
    }
    let prefixes = [];
    try { prefixes = await api('/stores/stock-master/prefixes'); } catch (_) {}
    // Local dry-run preview counter per prefix
    const seqMap = new Map();
    for (const p of prefixes) {
      const m = String(p.next_preview || '').match(/-(\d+)$/);
      seqMap.set(p.prefix, m ? parseInt(m[1], 10) : 1);
    }
    const rows = candidates.map((it) => {
      const pref = it.category_prefix || 'GEN';
      const n = seqMap.get(pref) || 1;
      seqMap.set(pref, n + 1);
      return {
        stock_item_id: it.stock_item_id || it.id,
        name: it.name,
        category_prefix: pref,
        part_number: `${pref}-${String(n).padStart(4, '0')}`,
        oem_part_numbers: it.oem_part_numbers || '',
        auto: false,
      };
    });

    const bg = modal(`⚡ Bulk Assign Unique Part Numbers (${rows.length} items)`, `
      <p class="muted" style="margin:0 0 10px;font-size:12.5px">
        Review or edit the proposed unique Part Numbers below. All rows save atomically inside one transaction with duplicate protection.
      </p>
      <div style="max-height:52vh;overflow:auto;border:1px solid var(--border);border-radius:8px">
        <table class="ni-tab" style="width:100%">
          <thead><tr><th>Item</th><th style="width:100px">Prefix</th><th style="width:150px">Proposed Part No.</th><th>OEM / Alias</th></tr></thead>
          <tbody id="bulk-pn-rows">
            ${rows.map((r, i) => `<tr>
              <td><b>${esc(r.name)}</b></td>
              <td><input type="text" class="bpn-pref" data-i="${i}" value="${esc(r.category_prefix)}" style="width:76px;text-transform:uppercase;font-family:monospace"></td>
              <td><input type="text" class="bpn-num" data-i="${i}" value="${esc(r.part_number)}" style="width:136px;text-transform:uppercase;font-family:monospace;font-weight:700"></td>
              <td><input type="text" class="bpn-oem" data-i="${i}" value="${esc(r.oem_part_numbers)}" placeholder="optional OEM codes" style="width:100%"></td>
            </tr>`).join('')}
          </tbody>
        </table>
      </div>
      <div style="margin-top:12px;display:flex;gap:8px;justify-content:flex-end;align-items:center">
        <span class="muted" id="bulk-pn-err" style="margin-right:auto;color:var(--danger,#dc2626);font-size:12px"></span>
        <button class="sm" id="bulk-pn-cancel">Cancel</button>
        <button class="primary" id="bulk-pn-save">Apply ${rows.length} Part Numbers</button>
      </div>`, (body, close) => {
      qs('#bulk-pn-cancel', body).onclick = close;
      qsa('.bpn-pref', body).forEach((el) => { el.onchange = () => { rows[+el.dataset.i].category_prefix = el.value.trim().toUpperCase(); }; });
      qsa('.bpn-num', body).forEach((el) => { el.onchange = () => { rows[+el.dataset.i].part_number = el.value.trim().toUpperCase(); }; });
      qsa('.bpn-oem', body).forEach((el) => { el.onchange = () => { rows[+el.dataset.i].oem_part_numbers = el.value.trim(); }; });
      qs('#bulk-pn-save', body).onclick = async () => {
        const btn = qs('#bulk-pn-save', body);
        const errEl = qs('#bulk-pn-err', body);
        errEl.textContent = '';
        btn.disabled = true;
        try {
          const payload = rows.map((r) => ({
            stock_item_id: r.stock_item_id,
            category_prefix: r.category_prefix,
            part_number: r.part_number,
            oem_part_numbers: r.oem_part_numbers,
            auto: !r.part_number,
          }));
          const res = await api('/stores/stock-master/bulk-assign-part-numbers', { method: 'POST', body: { items: payload } });
          toast(`Assigned ${res.count} unique Part Numbers`);
          PN_STATE.selectedIds.clear();
          close();
          if (onDone) onDone(res);
        } catch (e) {
          btn.disabled = false;
          errEl.textContent = e.message;
          toast(e.message, 'err');
        }
      };
    });
    const box = qs('.modal', bg);
    if (box) { box.style.width = 'min(860px, 96vw)'; box.style.maxWidth = 'none'; }
  }

  // ---- 4. Quick-Create Stock Item Modal (1-click from Issue or Stock Master) -
  async function openQuickCreateStockModal(prefill = {}, onCreated = null) {
    let prefixes = [];
    try { prefixes = await api('/stores/stock-master/prefixes'); } catch (_) {}
    const guessPrefix = (() => {
      const s = String(prefill.category_prefix || '').toUpperCase();
      if (s) return s;
      const d = String(prefill.name || prefill.description || prefill.category || '').toLowerCase();
      if (/filter/.test(d)) return 'FLT';
      if (/oil|lube|grease|fluid/.test(d)) return 'LUB';
      if (/hydraul|hose|seal|ram/.test(d)) return 'HYD';
      if (/engine|piston|gasket|injector/.test(d)) return 'ENG';
      if (/bulb|wire|fuse|relay|sensor|alternator|starter|electr/.test(d)) return 'ELC';
      if (/tape|cloth|sand ?paper|paint|bolt|nut|consum/.test(d)) return 'CON';
      return 'GEN';
    })();
    const firstNext = (prefixes.find((p) => p.prefix === guessPrefix) || {}).next_preview || `${guessPrefix}-0001`;

    modal('➕ Quick-Create Stock Item', `
      <div class="fld">${field('Item Name / Description *', 'name', { value: prefill.name || prefill.description || '' })}</div>
      <div class="row" style="margin-top:8px">
        <div class="fld">
          <label>Category Prefix *</label>
          <select name="category_prefix" id="qc-prefix">
            ${(prefixes.length ? prefixes : [{ prefix: guessPrefix, label: guessPrefix }]).map((p) =>
              `<option value="${esc(p.prefix)}" ${p.prefix === guessPrefix ? 'selected' : ''}>${esc(p.prefix)}- · ${esc(p.label)}</option>`
            ).join('')}
          </select>
        </div>
        <div class="fld">
          <label>Unique Part Number *</label>
          <div style="display:flex;gap:6px">
            <input type="text" name="part_number" id="qc-pn" value="${esc(firstNext)}" style="font-family:monospace;font-weight:700;text-transform:uppercase;flex:1">
            <button type="button" class="sm" id="qc-auto">⚡ Auto</button>
          </div>
          <div id="qc-pn-st" style="font-size:11.5px;margin-top:3px"></div>
        </div>
      </div>
      <div class="fld" style="margin-top:8px">${field('OEM / Cross-Ref Codes (optional)', 'oem_part_numbers', { value: prefill.oem_part_numbers || '', placeholder: 'e.g. C-1121 | LF3000' })}</div>
      <div class="row" style="margin-top:8px">
        <div class="fld">${field('Unit', 'unit', { value: prefill.unit || 'nos' })}</div>
        <div class="fld">${field('Unit Cost (Rs.)', 'unit_price', { type: 'number', value: prefill.unit_price ?? '' })}</div>
        <div class="fld">${field('Opening Stock Qty (optional)', 'opening_qty', { type: 'number', value: prefill.opening_qty ?? '', placeholder: 'leave blank if 0' })}</div>
        <div class="fld">${field('Rack / Bin', 'rack', { value: prefill.rack || '' })}</div>
      </div>
      <div style="margin-top:14px;text-align:right">
        <button class="primary" id="qc-save">Create &amp; Link Stock Item</button>
      </div>`, (body, close) => {
      const pnInp = qs('#qc-pn', body);
      const prefSel = qs('#qc-prefix', body);
      const stEl = qs('#qc-pn-st', body);
      const btn = qs('#qc-save', body);
      let dup = false;
      let deb = null;

      const check = async () => {
        const v = pnInp.value.trim();
        if (!v) { dup = false; stEl.innerHTML = ''; btn.disabled = false; return; }
        try {
          const chk = await api(`/stores/stock-master/check-part-number?part_number=${encodeURIComponent(v)}`);
          if (chk.valid === false || !chk.available) {
            dup = true;
            stEl.innerHTML = `<span style="color:var(--danger,#dc2626);font-weight:600">✕ ${esc(chk.error || 'Part Number is already assigned or invalid')}</span>`;
            btn.disabled = true;
          } else {
            dup = false;
            stEl.innerHTML = `<span style="color:#047857">✓ Unique (${esc(chk.display || v.toUpperCase())})</span>`;
            btn.disabled = false;
          }
        } catch (_) {}
      };
      const loadNext = async () => {
        try {
          const nxt = await api(`/stores/stock-master/next-part-number?prefix=${encodeURIComponent(prefSel.value)}`);
          pnInp.value = nxt.part_number;
          await check();
        } catch (_) {}
      };
      prefSel.onchange = loadNext;
      qs('#qc-auto', body).onclick = loadNext;
      pnInp.oninput = () => { clearTimeout(deb); deb = setTimeout(check, 200); };
      check();

      btn.onclick = async () => {
        if (dup) return toast('Part Number is already in use', 'err');
        const f = formData(body);
        if (!String(f.name || '').trim()) return toast('Enter an item name', 'err');
        btn.disabled = true;
        try {
          const created = await api('/stores/stock-master/quick-create', {
            method: 'POST',
            body: {
              name: f.name,
              category_prefix: f.category_prefix,
              part_number: f.part_number,
              oem_part_numbers: f.oem_part_numbers,
              unit: f.unit || 'nos',
              unit_price: f.unit_price,
              opening_qty: f.opening_qty,
              rack: f.rack,
              store_id: prefill.store_id || undefined,
            },
          });
          toast(`Created ${created.part_number} · ${created.name}`);
          close();
          if (onCreated) onCreated(created);
        } catch (e) {
          btn.disabled = false;
          toast(e.message, 'err');
        }
      };
    });
  }

  // ---- 5. 1-Click Map / Quick-Create / Non-Stock Modal (MRN & Issue Gate) ---
  function openMapToStockModal({ mrnLineId = null, description = '', unit = 'nos', unitPrice = null, onMapped = null } = {}) {
    const bg = modal(`🔗 Map Line to Unique Part Number`, `
      <div class="card" style="margin:0 0 10px;padding:8px 12px;background:rgba(245,158,11,0.08);border-left:3px solid #d97706">
        <div class="muted" style="font-size:11px">UNMAPPED ITEM DESCRIPTION</div>
        <div style="font-weight:700">${esc(description || '(no description)')}</div>
      </div>
      <div class="pill-row" style="margin-bottom:10px;gap:6px">
        <button type="button" class="sm primary" id="map-t-exist">🔍 Map to Stock Part No.</button>
        <button type="button" class="sm" id="map-t-new">➕ Quick-Create Stock Item</button>
        <button type="button" class="sm" id="map-t-non">🧾 Mark Direct / Non-Stock</button>
      </div>
      <div id="map-p-exist">
        <input type="search" id="map-q" value="${esc(description || '')}" placeholder="Search by Part Number, Item Name, Category, or OEM code…" autocomplete="off">
        <div id="map-res" style="margin-top:8px;max-height:300px;overflow:auto;border:1px solid var(--border);border-radius:8px"><div class="muted" style="padding:10px">Searching…</div></div>
      </div>
      <div id="map-p-non" style="display:none">
        <p class="muted" style="font-size:12.5px;margin:0 0 8px">
          Use <b>Direct / Non-Stock</b> only for one-off direct purchases or external services that are not held in workshop inventory. Cost still posts to the Job Card, while inventory stock is not deducted.
        </p>
        ${field('Reason for Non-Stock / Direct Purchase *', 'non_stock_reason', { placeholder: 'e.g. One-off custom fabricated pin bought directly for this job' })}
        <div style="margin-top:12px;text-align:right">
          <button class="primary" id="map-non-save">Confirm Direct / Non-Stock</button>
        </div>
      </div>`, (body, close) => {
      const pExist = qs('#map-p-exist', body);
      const pNon = qs('#map-p-non', body);
      const qInp = qs('#map-q', body);
      const resBox = qs('#map-res', body);

      const finishMap = async (stockItem) => {
        if (mrnLineId) {
          await api(`/stores/mrn/line/${mrnLineId}/map-stock`, {
            method: 'POST',
            body: { stock_item_id: stockItem.stock_item_id || stockItem.id },
          });
        }
        toast(`Mapped to ${stockItem.part_number} · ${stockItem.name}`);
        close();
        if (onMapped) onMapped({ mode: 'MAPPED', stock_item: stockItem });
      };

      const search = async () => {
        const term = qInp.value.trim();
        try {
          const d = await api(`/stores/stock-master?limit=30${term ? '&q=' + encodeURIComponent(term) : ''}`);
          const rows = d.items || [];
          if (!rows.length) {
            resBox.innerHTML = `<div class="muted" style="padding:12px">No matching stock items. Click <b>➕ Quick-Create Stock Item</b> above to create and assign a Part Number immediately.</div>`;
            return;
          }
          resBox.innerHTML = rows.map((r) => `
            <div style="display:flex;align-items:center;gap:10px;padding:8px 10px;border-bottom:1px solid var(--border)">
              <div style="flex:1;min-width:0">
                <div>${pnBadge(r.part_number, null, null)} <b>${esc(r.name)}</b></div>
                <div class="muted" style="font-size:11px;margin-top:2px">
                  ${esc(r.category_name || r.section)}${r.oem_part_numbers ? ' · OEM: ' + esc(r.oem_part_numbers) : ''}
                  · <b style="color:${r.available_qty > 0 ? '#047857' : '#b45309'}">Avail: ${num(r.available_qty)} ${esc(r.unit || 'nos')}</b>
                  (On-Hand: ${num(r.on_hand_qty)}, Res: ${num(r.reserved_qty)})
                </div>
              </div>
              ${r.part_number
                ? `<button type="button" class="sm primary" data-pick-sk="${r.stock_item_id}">Select</button>`
                : `<button type="button" class="sm" data-assign-then-pick="${r.stock_item_id}" title="Assign a Part Number to this existing stock item and map it">⚡ Assign &amp; Map</button>`}
            </div>`).join('');

          qsa('[data-pick-sk]', resBox).forEach((b) => {
            b.onclick = async () => {
              const sk = rows.find((x) => String(x.stock_item_id) === b.dataset.pickSk);
              if (!sk) return;
              b.disabled = true;
              try { await finishMap(sk); }
              catch (e) { b.disabled = false; toast(e.message, 'err'); }
            };
          });
          qsa('[data-assign-then-pick]', resBox).forEach((b) => {
            b.onclick = () => {
              const sk = rows.find((x) => String(x.stock_item_id) === b.dataset.assignThenPick);
              if (!sk) return;
              openAssignPartNumberModal(sk, async (updated) => {
                try { await finishMap(updated); } catch (e) { toast(e.message, 'err'); }
              });
            };
          });
        } catch (e) {
          resBox.innerHTML = `<div class="err" style="padding:10px">${esc(e.message)}</div>`;
        }
      };

      qs('#map-t-exist', body).onclick = () => {
        qs('#map-t-exist', body).classList.add('primary');
        qs('#map-t-non', body).classList.remove('primary');
        pExist.style.display = '';
        pNon.style.display = 'none';
      };
      qs('#map-t-non', body).onclick = () => {
        qs('#map-t-non', body).classList.add('primary');
        qs('#map-t-exist', body).classList.remove('primary');
        pExist.style.display = 'none';
        pNon.style.display = '';
      };
      qs('#map-t-new', body).onclick = () => {
        openQuickCreateStockModal({ name: description, unit, unit_price: unitPrice }, async (created) => {
          try { await finishMap(created); } catch (e) { toast(e.message, 'err'); }
        });
      };
      qs('#map-non-save', body).onclick = async () => {
        const reason = (qs('[name=non_stock_reason]', body)?.value || '').trim();
        if (!reason) return toast('Enter a reason for Direct / Non-Stock', 'err');
        try {
          if (mrnLineId) {
            await api(`/stores/mrn/line/${mrnLineId}/map-stock`, {
              method: 'POST',
              body: { mapping_status: 'NON_STOCK', non_stock_reason: reason },
            });
          }
          toast('Line flagged as Direct / Non-Stock');
          close();
          if (onMapped) onMapped({ mode: 'NON_STOCK', non_stock_reason: reason });
        } catch (e) { toast(e.message, 'err'); }
      };

      let deb;
      qInp.oninput = () => { clearTimeout(deb); deb = setTimeout(search, 220); };
      search();
    });
    const box = qs('.modal', bg);
    if (box) { box.style.width = 'min(760px, 96vw)'; box.style.maxWidth = 'none'; }
  }

  // ---- 6. Opening Stock Baseline / Physical Audit Modal ---------------------
  async function openOpeningBaselineModal(preselectedItems = null, defaultStoreId = null, onDone = null) {
    let items = Array.isArray(preselectedItems) && preselectedItems.length ? preselectedItems.filter((x) => x.part_number) : [];
    let stores = [];
    try {
      const resp = await api(`/stores/stock-master?assigned_only=1&limit=150${defaultStoreId ? '&store_id=' + encodeURIComponent(defaultStoreId) : ''}`);
      stores = resp.stores || [];
      if (!items.length) items = resp.items || [];
    } catch (e) {
      return toast(e.message, 'err');
    }

    if (!items.length) {
      return toast('Assign unique Part Numbers to at least one stock item before recording an Opening Stock Baseline.', 'err');
    }

    const today = new Date().toISOString().slice(0, 10);
    const countsMap = new Map();
    items.forEach((it) => {
      countsMap.set(it.stock_item_id || it.id, {
        stock_item_id: it.stock_item_id || it.id,
        part_number: it.part_number,
        name: it.name,
        unit: it.unit || 'nos',
        book: Number(it.on_hand_qty || 0),
        counted_qty: preselectedItems ? Math.max(0, Number(it.on_hand_qty || 0)) : '',
        unit_cost: it.unit_price ?? '',
      });
    });

    const bg = modal('📦 Opening Stock Baseline / Physical Stock Audit', `
      <p class="muted" style="margin:0 0 10px;font-size:12.5px">
        Enter verified physical shelf counts for Part-Numbered items. Submitting posts immutable <b>OPENING_BALANCE</b> ledger entries, resets historical drift, and activates negative-stock protection on each counted Part Number.
      </p>
      <div class="row" style="margin-bottom:10px">
        <div class="fld">
          <label>Store Location *</label>
          <select id="ob-store">${stores.map((s) => `<option value="${s.id}" ${(defaultStoreId ? String(s.id) === String(defaultStoreId) : s.is_default) ? 'selected' : ''}>${esc(s.name)}</option>`).join('')}</select>
        </div>
        <div class="fld">${field('Audit / Cutover Date *', 'baseline_date', { type: 'date', value: today })}</div>
        <div class="fld">${field('Audit Reference / Notes', 'notes', { placeholder: 'e.g. Initial Physical Stock Count' })}</div>
      </div>
      <div style="max-height:48vh;overflow:auto;border:1px solid var(--border);border-radius:8px">
        <table class="ni-tab" style="width:100%">
          <thead><tr><th>Part No.</th><th>Item</th><th class="r">Current Book</th><th class="r" style="width:120px">Physical Count *</th><th class="r" style="width:110px">Unit Cost</th></tr></thead>
          <tbody>
            ${[...countsMap.values()].map((r) => `<tr>
              <td style="font-family:monospace;font-weight:700">${esc(r.part_number)}</td>
              <td><b>${esc(r.name)}</b> <span class="muted">(${esc(r.unit)})</span></td>
              <td class="r">${num(r.book)}</td>
              <td class="r"><input type="number" step="0.01" min="0" class="ob-qty" data-id="${r.stock_item_id}" value="${r.counted_qty}" placeholder="enter qty" style="width:105px;text-align:right"></td>
              <td class="r"><input type="number" step="0.01" min="0" class="ob-cost" data-id="${r.stock_item_id}" value="${r.unit_cost}" style="width:98px;text-align:right"></td>
            </tr>`).join('')}
          </tbody>
        </table>
      </div>
      <div style="margin-top:12px;display:flex;justify-content:flex-end;gap:8px;align-items:center">
        <span class="muted" style="margin-right:auto;font-size:12px">Only rows where you enter a Physical Count will be posted.</span>
        <button class="sm" id="ob-cancel">Cancel</button>
        <button class="primary" id="ob-save">Post Opening Stock Baseline</button>
      </div>`, (body, close) => {
      qs('#ob-cancel', body).onclick = close;
      qsa('.ob-qty', body).forEach((el) => { el.onchange = () => { countsMap.get(Number(el.dataset.id)).counted_qty = el.value === '' ? '' : Number(el.value); }; });
      qsa('.ob-cost', body).forEach((el) => { el.onchange = () => { countsMap.get(Number(el.dataset.id)).unit_cost = el.value === '' ? '' : Number(el.value); }; });
      qs('#ob-save', body).onclick = async () => {
        const toPost = [...countsMap.values()]
          .filter((r) => r.counted_qty !== '' && r.counted_qty !== null && Number.isFinite(Number(r.counted_qty)))
          .map((r) => ({ stock_item_id: r.stock_item_id, counted_qty: Number(r.counted_qty), unit_cost: r.unit_cost === '' ? undefined : Number(r.unit_cost) }));
        if (!toPost.length) return toast('Enter at least one Physical Count quantity', 'err');
        const btn = qs('#ob-save', body);
        btn.disabled = true;
        try {
          const f = formData(body);
          const res = await api('/stores/stock-master/opening-baseline', {
            method: 'POST',
            body: {
              store_id: Number(qs('#ob-store', body).value),
              baseline_date: f.baseline_date,
              notes: f.notes,
              items: toPost,
            },
          });
          toast(`Opening Stock Baseline posted for ${res.count} Part Number(s)`);
          close();
          if (onDone) onDone(res);
        } catch (e) {
          btn.disabled = false;
          toast(e.message, 'err');
        }
      };
    });
    const box = qs('.modal', bg);
    if (box) { box.style.width = 'min(880px, 96vw)'; box.style.maxWidth = 'none'; }
  }

  // ---- 7. Unmapped MRN Queue Triage Modal -----------------------------------
  async function openUnmappedMrnQueueModal(onDone = null) {
    const bg = modal('⚠ Unmapped MRN Queue — Storekeeper Triage', `
      <div class="toolbar" style="margin:0 0 10px">
        <span class="muted" style="font-size:12.5px">Map unmapped MRN lines to a unique Stock Part Number (or flag Direct / Non-Stock) before issuing.</span>
        <div class="spacer"></div>
        <label class="muted" style="font-size:12px;display:flex;align-items:center;gap:5px">
          <input type="checkbox" id="umq-leg" checked style="width:auto;margin:0"> Include legacy awaiting-issue
        </label>
      </div>
      <div id="umq-body"><div class="muted">Loading queue…</div></div>`, (body) => {
      const load = async () => {
        const inc = qs('#umq-leg', body).checked ? '1' : '0';
        const box = qs('#umq-body', body);
        try {
          const d = await api(`/stores/mrn/unmapped-queue?include_legacy=${inc}&limit=200`);
          const rows = d.items || [];
          if (!rows.length) {
            box.innerHTML = '<div class="card"><p class="muted" style="margin:0">🎉 Zero unmapped MRN lines waiting for triage!</p></div>';
            if (onDone) onDone();
            return;
          }
          box.innerHTML = `<div style="max-height:58vh;overflow:auto">${tableWrap(
            [{ label: 'MRN / Date' }, { label: 'Vehicle / Job' }, { label: 'Requested Item' }, { label: 'Status' }, { label: 'Qty / Recv / Iss', num: true }, { label: 'Actions', num: true }],
            rows.map((r) => `<tr>
              <td style="white-space:nowrap"><a href="#/stores?tab=mrn&id=${r.mrn_id}" onclick="document.querySelector('.modal-bg')?.remove()"><b>${esc(r.mrn_no)}</b></a><div class="muted" style="font-size:11px">${esc((r.req_date || '').slice(0, 10))}</div></td>
              <td>${esc([r.asset_code, r.job_no].filter(Boolean).join(' · ') || '—')}</td>
              <td><b>${esc(r.description || '')}</b><div class="muted" style="font-size:11px">${esc(r.category || '')}${r.requested_by ? ' · by ' + esc(r.requested_by) : ''}</div></td>
              <td>${pnBadge(r.part_number, r.mapping_status, null)}</td>
              <td class="num" style="white-space:nowrap">${num(r.qty)} / ${num(r.qty_received || 0)} / ${num(r.qty_issued || 0)} ${esc(r.unit || '')}</td>
              <td class="num" style="white-space:nowrap">
                ${r.photo_count > 0 ? `<button class="sm" data-umq-photo="${r.mrn_line_id}" data-desc="${esc(r.description || '')}" title="View mechanic evidence photo">📷 ${r.photo_count}</button> ` : ''}
                <button class="sm primary" data-umq-map="${r.mrn_line_id}">🔗 Map / Create</button>
              </td>
            </tr>`),
            { scroll: true }
          )}</div>`;

          qsa('[data-umq-photo]', box).forEach((b) => {
            b.onclick = () => {
              if (typeof openSideBySidePhotoModal === 'function') {
                openSideBySidePhotoModal({ mrnLineId: b.dataset.umqPhoto, description: b.dataset.desc });
              }
            };
          });
          qsa('[data-umq-map]', box).forEach((b) => {
            b.onclick = () => {
              const row = rows.find((x) => String(x.mrn_line_id) === b.dataset.umqMap);
              if (!row) return;
              openMapToStockModal({
                mrnLineId: row.mrn_line_id,
                description: row.description,
                unit: row.unit,
                unitPrice: row.latest_unit_price,
                onMapped: () => { load(); if (onDone) onDone(); },
              });
            };
          });
        } catch (e) {
          box.innerHTML = `<div class="card err">${esc(e.message)}</div>`;
        }
      };
      qs('#umq-leg', body).onchange = load;
      load();
    });
    const box = qs('.modal', bg);
    if (box) { box.style.width = 'min(980px, 96vw)'; box.style.maxWidth = 'none'; }
  }

  // ---- 8. Main Stock Part Number Master Panel (#/stores?tab=stock&kind=partmaster)
  async function renderStockPartMaster(host) {
    let prefixes = [];
    let unmappedCount = 0;
    try { prefixes = await api('/stores/stock-master/prefixes'); } catch (_) {}
    try { const u = await api('/stores/mrn/unmapped-queue?limit=1'); unmappedCount = (u.counts && u.counts.total_actionable) || 0; } catch (_) {}

    const canEditMaster = canDo('stores.items.edit');
    host.innerHTML = `
      <div class="card" style="margin-bottom:10px;padding:12px 14px">
        <div class="toolbar" style="margin:0 0 10px;flex-wrap:wrap;gap:8px">
          <div>
            <h3 style="margin:0">🏷️ Unique Part Number Stock Master</h3>
            <div class="muted" style="font-size:12px">Assign unique category-prefix Part Numbers (<code>FLT-</code>, <code>LUB-</code>, <code>HYD-</code>, <code>ENG-</code>, <code>ELC-</code>, <code>CON-</code>) · Track live On-Hand, Reserved &amp; Available stock</div>
          </div>
          <div class="spacer"></div>
          ${unmappedCount > 0 ? `<button class="sm" id="pm-unmapped" style="border-color:#d97706;color:#b45309;font-weight:700">⚠ Unmapped MRNs (${unmappedCount})</button>` : ''}
          ${canEditMaster ? '<button class="sm" id="pm-bulk">⚡ Bulk Assign Part No.</button>' : ''}
          ${canEditMaster || canDo('stores.stock.count') ? '<button class="sm" id="pm-baseline">📦 Opening Stock / Audit</button>' : ''}
          ${canEditMaster ? '<button class="sm primary" id="pm-new">➕ New Stock Item</button>' : ''}
        </div>
        <div id="pm-kpis" class="pill-row" style="margin-bottom:10px;gap:6px;flex-wrap:wrap"></div>
        <div class="toolbar" style="margin:0;flex-wrap:wrap;gap:6px">
          <input type="search" id="pm-q" value="${esc(PN_STATE.q)}" placeholder="Search Part No., OEM code, item name, or category…" style="min-width:240px;flex:1;max-width:360px">
          <select id="pm-store" style="max-width:210px"><option value="">All stores</option></select>
          <select id="pm-prefix" style="max-width:170px">
            <option value="">All prefixes</option>
            ${prefixes.map((p) => `<option value="${esc(p.prefix)}" ${PN_STATE.prefix === p.prefix ? 'selected' : ''}>${esc(p.prefix)}- · ${esc(p.label)}</option>`).join('')}
          </select>
          <select id="pm-sec" style="max-width:140px">
            <option value="">All sections</option>
            ${[['general', 'Parts & General'], ['oil', 'Lubricants'], ['filter', 'Filters'], ['tyre', 'Tyres'], ['battery', 'Batteries']]
              .map(([k, l]) => `<option value="${k}" ${PN_STATE.section === k ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
          <div class="pill-row" style="gap:4px">
            ${[['all', 'All'], ['missing', 'Missing Part No.'], ['assigned', 'Assigned'], ['instock', 'In Stock']]
              .map(([k, l]) => `<button type="button" class="sm ${PN_STATE.filter === k ? 'primary' : ''}" data-pmf="${k}">${l}</button>`).join('')}
          </div>
        </div>
      </div>
      <div id="pm-table"><div class="muted">Loading Stock Master…</div></div>`;

    let storesLoaded = false;

    const load = async () => {
      const p = new URLSearchParams({ limit: '200' });
      if (PN_STATE.q) p.set('q', PN_STATE.q);
      if (PN_STATE.section) p.set('section', PN_STATE.section);
      if (PN_STATE.prefix) p.set('category_prefix', PN_STATE.prefix);
      if (PN_STATE.storeId) p.set('store_id', PN_STATE.storeId);
      if (PN_STATE.filter === 'missing') p.set('missing_part_no', '1');
      if (PN_STATE.filter === 'assigned') p.set('assigned_only', '1');
      if (PN_STATE.filter === 'instock') p.set('has_stock', '1');

      try {
        const d = await api('/stores/stock-master?' + p.toString());
        PN_STATE.lastItems = d.items || [];

        if (!storesLoaded && d.stores && d.stores.length) {
          storesLoaded = true;
          const sel = qs('#pm-store', host);
          sel.innerHTML = `<option value="">All stores</option>` + d.stores.map((s) =>
            `<option value="${s.id}" ${String(PN_STATE.storeId) === String(s.id) ? 'selected' : ''}>${esc(s.name)}</option>`
          ).join('');
        }

        const c = d.counts || {};
        qs('#pm-kpis', host).innerHTML = `
          <span class="badge">Total Matching: <b>${num(c.total || 0)}</b></span>
          <span class="badge green">Assigned Part No.: <b>${num(c.assigned || 0)}</b></span>
          <span class="badge amber" style="cursor:pointer" id="pm-kpi-miss" title="Click to filter items missing Part Numbers">Missing Part No.: <b>${num(c.unassigned || 0)}</b></span>
          <span class="badge blue">Baselined &amp; Protected: <b>${num(c.baselined || 0)}</b></span>
          ${PN_STATE.selectedIds.size ? `<span class="badge violet">Selected: <b>${PN_STATE.selectedIds.size}</b></span>` : ''}`;

        const missKpi = qs('#pm-kpi-miss', host);
        if (missKpi) missKpi.onclick = () => {
          PN_STATE.filter = 'missing';
          qsa('[data-pmf]', host).forEach((b) => b.classList.toggle('primary', b.dataset.pmf === 'missing'));
          load();
        };

        const rows = d.items || [];
        qs('#pm-table', host).innerHTML = rows.length ? tableWrap(
          [
            { label: '<input type="checkbox" id="pm-chk-all" style="width:auto;margin:0">' },
            { label: 'Part Number' },
            { label: 'Item Name & OEM / Alias', cls: 'desc-col' },
            { label: 'Prefix / Category' },
            { label: 'On-Hand', num: true },
            { label: 'Reserved', num: true },
            { label: 'Available', num: true },
            { label: 'Unit Cost', num: true },
            { label: 'Actions', num: true },
          ],
          rows.map((r) => {
            const id = Number(r.stock_item_id || r.id);
            const checked = PN_STATE.selectedIds.has(id) ? 'checked' : '';
            const availColor = r.available_qty > 0 ? '#047857' : (r.on_hand_qty < 0 ? 'var(--danger,#dc2626)' : '#64748b');
            return `<tr>
              <td><input type="checkbox" class="pm-chk" data-id="${id}" ${checked} style="width:auto;margin:0"></td>
              <td style="white-space:nowrap">
                ${r.part_number
                  ? pnBadge(r.part_number, 'MAPPED', id)
                  : (canEditMaster
                    ? `<button class="sm" data-assign-pn="${id}" style="border-color:#d97706;color:#b45309">+ Assign</button>`
                    : '<span class="badge amber">Unassigned</span>')}
              </td>
              <td class="desc-col">
                <b>${esc(r.name)}</b>
                <div class="muted" style="font-size:11px">
                  ${r.oem_part_numbers ? `OEM/Alias: <span style="font-family:monospace">${esc(String(r.oem_part_numbers).slice(0, 75))}</span> · ` : ''}
                  Code: ${esc(r.code || '—')}${r.rack ? ' · Rack ' + esc(r.rack) : ''}
                  ${r.baseline_at ? ` · <span style="color:#047857">✔ Baselined</span>` : ''}
                </div>
              </td>
              <td style="white-space:nowrap"><span class="badge">${esc(r.category_prefix || 'GEN')}-</span> <span class="muted" style="font-size:11.5px">${esc(r.category_name || r.section)}</span></td>
              <td class="num" style="font-weight:600;color:${r.on_hand_qty < 0 ? 'var(--danger,#dc2626)' : 'inherit'}">${num(r.on_hand_qty)} <span class="muted" style="font-size:11px">${esc(r.unit || '')}</span></td>
              <td class="num" style="color:${r.reserved_qty > 0 ? '#b45309' : 'var(--muted)'}">${num(r.reserved_qty)}</td>
              <td class="num" style="font-weight:700;color:${availColor}">${num(r.available_qty)}</td>
              <td class="num">${r.unit_price ? money(r.unit_price) : '—'}</td>
              <td class="num" style="white-space:nowrap">
                <button class="sm" data-open-bincard="${id}" title="View Bin Card & immutable StockTransaction ledger">📋 Bin Card</button>
                ${canEditMaster ? `<button class="sm" data-assign-pn="${id}" title="Edit Part Number & OEM codes">✎</button>` : ''}
              </td>
            </tr>`;
          }),
          { scroll: true }
        ) : '<div class="card"><p class="muted">No stock items match your filter.</p></div>';

        const chkAll = qs('#pm-chk-all', host);
        if (chkAll) {
          chkAll.onchange = () => {
            rows.forEach((r) => {
              const rid = Number(r.stock_item_id || r.id);
              if (chkAll.checked) PN_STATE.selectedIds.add(rid);
              else PN_STATE.selectedIds.delete(rid);
            });
            qsa('.pm-chk', host).forEach((el) => { el.checked = chkAll.checked; });
          };
        }
        qsa('.pm-chk', host).forEach((el) => {
          el.onchange = () => {
            const id = Number(el.dataset.id);
            if (el.checked) PN_STATE.selectedIds.add(id); else PN_STATE.selectedIds.delete(id);
          };
        });
        qsa('[data-assign-pn]', host).forEach((b) => {
          b.onclick = () => {
            const row = rows.find((x) => String(x.stock_item_id || x.id) === b.dataset.assignPn);
            if (row) openAssignPartNumberModal(row, load);
          };
        });
        wireBinCardLinks(host);
      } catch (e) {
        qs('#pm-table', host).innerHTML = `<div class="card err">${esc(e.message)}</div>`;
      }
    };

    let deb;
    qs('#pm-q', host).oninput = (e) => { PN_STATE.q = e.target.value.trim(); clearTimeout(deb); deb = setTimeout(load, 220); };
    qs('#pm-store', host).onchange = (e) => { PN_STATE.storeId = e.target.value; load(); };
    qs('#pm-prefix', host).onchange = (e) => { PN_STATE.prefix = e.target.value; load(); };
    qs('#pm-sec', host).onchange = (e) => { PN_STATE.section = e.target.value; load(); };
    qsa('[data-pmf]', host).forEach((b) => {
      b.onclick = () => {
        PN_STATE.filter = b.dataset.pmf;
        qsa('[data-pmf]', host).forEach((x) => x.classList.toggle('primary', x === b));
        load();
      };
    });
    if (qs('#pm-new', host)) qs('#pm-new', host).onclick = () => openQuickCreateStockModal({ store_id: PN_STATE.storeId || undefined }, load);
    if (qs('#pm-bulk', host)) qs('#pm-bulk', host).onclick = () => {
      const picked = PN_STATE.selectedIds.size
        ? PN_STATE.lastItems.filter((x) => PN_STATE.selectedIds.has(Number(x.stock_item_id || x.id)))
        : PN_STATE.lastItems.filter((x) => !x.part_number);
      openBulkAssignModal(picked, load);
    };
    if (qs('#pm-baseline', host)) qs('#pm-baseline', host).onclick = () => {
      const picked = PN_STATE.selectedIds.size
        ? PN_STATE.lastItems.filter((x) => PN_STATE.selectedIds.has(Number(x.stock_item_id || x.id)) && x.part_number)
        : null;
      openOpeningBaselineModal(picked && picked.length ? picked : null, PN_STATE.storeId || null, load);
    };
    if (qs('#pm-unmapped', host)) qs('#pm-unmapped', host).onclick = () => openUnmappedMrnQueueModal(load);

    await load();
  }

  window.PartNumberUI = {
    pnBadge,
    txnTypeBadge,
    wireBinCardLinks,
    openBinCardDrawer,
    openAssignPartNumberModal,
    openBulkAssignModal,
    openQuickCreateStockModal,
    openMapToStockModal,
    openOpeningBaselineModal,
    openUnmappedMrnQueueModal,
    renderStockPartMaster,
  };
})();
