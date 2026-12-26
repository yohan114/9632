'use strict';

/**
 * PostgreSQL Async Stores Printable Document & Worksheet HTML Renderers
 *
 * CSP-compliant (uses data-print + /js/dom-actions.js, zero inline event handlers).
 * Matches Edward & Christie (Pvt) Ltd printed form layouts (MRN, GRN, MIN, MTN)
 * and browser print / headless PDF export via src/lib/pdf_generator.js.
 */

const esc = (v) => String(v == null ? '' : v).replace(/[&<>"]/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
}[c]));
const d10 = (v) => (v ? String(v).slice(0, 10) : '');
const fmtNum = (v) => (v == null || v === '' ? '' : Number(v).toLocaleString('en-US', { maximumFractionDigits: 3 }));
const fmtMoney = (v) => (v == null || v === '' ? '' : Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const sigSrc = (v) => (/^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(String(v || '')) ? String(v) : '');

const BASE_DOC_CSS = `
  @page { size: A4 landscape; margin: 8mm 12mm; }
  * { box-sizing: border-box; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
  html, body { margin: 0; padding: 0; background: #f4f6f8; font-family: Arial, "Helvetica Neue", Helvetica, sans-serif; color: #000; font-size: 11px; line-height: 1.3; }
  .toolbar { max-width: 1060px; margin: 10px auto 0; display: flex; justify-content: flex-end; gap: 8px; }
  .toolbar button { padding: 7px 14px; font-size: 13px; cursor: pointer; background: #1e293b; color: #fff; border: 0; border-radius: 4px; }
  .sheet { border: 1.5px solid #000; width: 100%; max-width: 1060px; margin: 10px auto 18px; background: #fff; box-shadow: 0 4px 14px rgba(0,0,0,0.12); }
  .hd { display: flex; align-items: stretch; border-bottom: 1.5px solid #000; min-height: 38px; }
  .hd .co { flex: 1; padding: 6px 12px; font-family: "Times New Roman", Times, Georgia, serif; font-weight: bold; font-size: 17px; border-right: 1.5px solid #000; display: flex; align-items: center; justify-content: center; text-align: center; }
  .hd .ti { flex: 1; padding: 6px 12px; font-weight: bold; font-size: 15px; display: flex; align-items: center; justify-content: center; text-align: center; }
  .addr-sub { border-bottom: 1.5px solid #000; padding: 3px 12px; font-size: 10px; text-align: center; }
  .meta { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6px 12px; padding: 8px 10px; border-bottom: 1px solid #000; font-size: 11px; }
  .meta .k { font-weight: bold; color: #222; }
  table.lines { width: 100%; border-collapse: collapse; font-size: 11px; }
  table.lines th, table.lines td { border: 1px solid #222; padding: 4px 6px; vertical-align: top; }
  table.lines th { background: #eef1f5; text-align: left; }
  table.lines td.num, table.lines th.num { text-align: right; font-variant-numeric: tabular-nums; }
  table.sigs { width: 100%; border-collapse: collapse; margin-top: 8px; font-size: 10.5px; }
  table.sigs th, table.sigs td { border: 1px solid #222; padding: 4px 6px; text-align: center; }
  table.sigs th { background: #f8fafc; }
  table.sigs td.lbl { text-align: left; font-weight: bold; width: 90px; background: #f8fafc; }
  .sig-img { max-height: 36px; max-width: 140px; object-fit: contain; }
  .foot { display: flex; justify-content: space-between; padding: 4px 10px; font-size: 9.5px; border-top: 1px solid #000; color: #333; }
  @media print { body { background: #fff; } .noprint { display: none !important; } .sheet { margin: 0; box-shadow: none; max-width: none; } }
`;

function wrapDoc({ title, docHeading, addrSub, metaPairs, columns, rows, totalRowHtml = '', sigCols = [], docNo = '', forPdf = false }) {
  const toolbar = forPdf ? '' : '<div class="toolbar noprint"><button type="button" data-print>Print / Save PDF</button></div><script src="/js/dom-actions.js"></script>';
  const metaHtml = metaPairs.map(([k, v]) => `<div><span class="k">${esc(k)}:</span> ${esc(v || '—')}</div>`).join('');
  const theadHtml = columns.map((c) => `<th class="${c.num ? 'num' : ''}">${esc(c.label)}</th>`).join('');
  const tbodyHtml = rows.length
    ? rows.map((r, idx) => `<tr>${columns.map((c) => `<td class="${c.num ? 'num' : ''}">${esc(c.get(r, idx))}</td>`).join('')}</tr>`).join('')
    : `<tr><td colspan="${columns.length}" style="text-align:center;color:#666;padding:12px">No line items recorded.</td></tr>`;

  const sigHtml = sigCols.length ? `
    <table class="sigs">
      <thead><tr><th></th>${sigCols.map((s) => `<th>${esc(s.label)}</th>`).join('')}</tr></thead>
      <tbody>
        <tr><td class="lbl">Name</td>${sigCols.map((s) => `<td>${esc(s.name || '')}</td>`).join('')}</tr>
        <tr><td class="lbl">Signature</td>${sigCols.map((s) => `<td>${sigSrc(s.sig) ? `<img class="sig-img" src="${sigSrc(s.sig)}" alt="sig">` : ''}</td>`).join('')}</tr>
        <tr><td class="lbl">Date</td>${sigCols.map((s) => `<td>${esc(d10(s.date) || '')}</td>`).join('')}</tr>
      </tbody>
    </table>` : '';

  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title><style>${BASE_DOC_CSS}</style></head>
<body>${toolbar}<div class="sheet">
  <div class="hd"><div class="co">EDWARD &amp; CHRISTIE (PVT) LTD</div><div class="ti">${esc(docHeading)}</div></div>
  ${addrSub ? `<div class="addr-sub">${esc(addrSub)}</div>` : ''}
  <div class="meta">${metaHtml}</div>
  <table class="lines"><thead><tr>${theadHtml}</tr></thead><tbody>${tbodyHtml}${totalRowHtml}</tbody></table>
  ${sigHtml}
  <div class="foot"><span>${esc(docNo || 'Edward & Christie — WorkshopOne')}</span><span>Printed: ${esc(new Date().toISOString().slice(0, 16).replace('T', ' '))}</span></div>
</div></body></html>`;
}

async function renderMrnDocumentHtmlPg(repo, idOrNo, { forPdf = false } = {}) {
  const numId = parseInt(idOrNo, 10) || -1;
  const mrn = await repo.get(`
    SELECT m.*, a.code AS asset_code, a.registration AS asset_reg, j.job_no, p.name AS project_name,
           sl.name AS target_store_name
      FROM mrn m
      LEFT JOIN core.assets a ON a.id = m.asset_id
      LEFT JOIN job_cards j ON j.id = m.job_id
      LEFT JOIN core.projects p ON p.id = COALESCE(m.project_id, j.project_id)
      LEFT JOIN core.store_locations sl ON sl.id = m.target_store_location_id
     WHERE m.id = ? OR m.mrn_no = ?
     ORDER BY (m.id = ?) DESC LIMIT 1
  `, numId, String(idOrNo), numId);
  if (!mrn) return null;

  const lines = await repo.all('SELECT * FROM mrn_lines WHERE mrn_id = ? ORDER BY id ASC', mrn.id);
  return {
    mrn,
    html: wrapDoc({
      title: `MRN ${mrn.mrn_no || mrn.id}`,
      docHeading: 'MATERIAL REQUISITION NOTE (MRN)',
      addrSub: 'Central Workshop — Badalgama',
      docNo: 'Doc. No.: EC1.ST.FO.01 · Issue No.: 04',
      forPdf,
      metaPairs: [
        ['MRN No', mrn.mrn_no || `#${mrn.id}`],
        ['Date', d10(mrn.req_date)],
        ['Vehicle / Asset', [mrn.asset_reg, mrn.asset_code].filter(Boolean).join(' / ') || 'General'],
        ['Job Card', mrn.job_no || '—'],
        ['Project / Site', mrn.project_name || '—'],
        ['Target Store', mrn.target_store_name || '—'],
        ['Status', `${mrn.approval_status || 'requested'} / ${mrn.status || 'open'}`],
        ['Chain Ref', mrn.chain_no || '—'],
      ],
      columns: [
        { label: '#', num: true, get: (_r, i) => i + 1 },
        { label: 'Part No', get: (r) => r.part_number || '' },
        { label: 'Description', get: (r) => r.description || '' },
        { label: 'Category', get: (r) => r.category || '' },
        { label: 'Unit', get: (r) => r.unit || 'nos' },
        { label: 'Qty Req', num: true, get: (r) => fmtNum(r.qty) },
        { label: 'Qty Recd', num: true, get: (r) => fmtNum(r.qty_received || 0) },
        { label: 'Route / Source', get: (r) => r.supply_route || r.purchase_source || '' },
      ],
      rows: lines,
      sigCols: [
        { label: 'Requested By', name: mrn.requested_by, sig: mrn.requested_sig, date: mrn.req_date },
        { label: 'Certified By', name: mrn.certified_by, sig: mrn.certified_sig, date: mrn.certified_at },
        { label: 'Approved By', name: mrn.approved_by, sig: mrn.approved_sig, date: mrn.approved_at },
      ],
    }),
  };
}

async function renderGrnDocumentHtmlPg(repo, idOrNo, { forPdf = false, isVoucher = false } = {}) {
  const numId = parseInt(idOrNo, 10) || -1;
  let voucher = null;
  let lines = [];

  if (isVoucher) {
    voucher = await repo.get(`
      SELECT gv.*, sl.name AS store_name
        FROM grn_vouchers gv
        LEFT JOIN core.store_locations sl ON sl.id = gv.physical_store_id
       WHERE gv.id = ? OR gv.grn_no = ?
       ORDER BY (gv.id = ?) DESC LIMIT 1
    `, numId, String(idOrNo), numId);
    if (!voucher) return null;
    lines = await repo.all(`
      SELECT g.*, m.mrn_no, a.code AS asset_code, a.registration AS asset_reg
        FROM grn g
        LEFT JOIN mrn m ON m.id = g.mrn_id
        LEFT JOIN core.assets a ON a.id = m.asset_id
       WHERE g.voucher_id = ?
       ORDER BY g.id ASC
    `, voucher.id);
  } else {
    const grn = await repo.get(`
      SELECT g.*, m.mrn_no, a.code AS asset_code, a.registration AS asset_reg, sl.name AS store_name
        FROM grn g
        LEFT JOIN mrn m ON m.id = g.mrn_id
        LEFT JOIN core.assets a ON a.id = m.asset_id
        LEFT JOIN core.store_locations sl ON sl.id = g.physical_store_id
       WHERE g.id = ? OR g.grn_no = ?
       ORDER BY (g.id = ?) DESC LIMIT 1
    `, numId, String(idOrNo), numId);
    if (!grn) return null;
    if (grn.voucher_id) {
      voucher = await repo.get('SELECT * FROM grn_vouchers WHERE id = ?', grn.voucher_id);
      lines = await repo.all(`
        SELECT g.*, m.mrn_no, a.code AS asset_code, a.registration AS asset_reg
          FROM grn g
          LEFT JOIN mrn m ON m.id = g.mrn_id
          LEFT JOIN core.assets a ON a.id = m.asset_id
         WHERE g.voucher_id = ?
         ORDER BY g.id ASC
      `, grn.voucher_id);
    }
    if (!lines.length) lines = [grn];
    if (!voucher) voucher = grn;
  }

  const grandTotal = lines.reduce((sum, l) => sum + (Number(l.qty || 0) * Number(l.unit_price || 0)), 0);
  const totalRowHtml = `<tr><td colspan="7" class="num"><b>Total Value (Rs.)</b></td><td class="num"><b>${esc(fmtMoney(grandTotal))}</b></td></tr>`;

  return {
    voucher,
    html: wrapDoc({
      title: `GRN ${voucher.grn_no || voucher.id}`,
      docHeading: 'GOODS RECEIVED NOTE (GRN)',
      addrSub: 'Edward & Christie (Pvt) Ltd — Stores Department',
      docNo: 'Doc. No.: EC1.ST.FO.2:5:21.12',
      forPdf,
      metaPairs: [
        ['GRN No', voucher.grn_no || `#${voucher.id}`],
        ['GRN Date', d10(voucher.received_date || voucher.grn_date || voucher.delivery_date)],
        ['Supplier', voucher.supplier || (lines[0] && lines[0].supplier) || '—'],
        ['Invoice No', voucher.invoice_no || (lines[0] && lines[0].invoice_no) || '—'],
        ['Store', voucher.store_name || (lines[0] && lines[0].store_name) || '—'],
        ['Status', voucher.status || 'pending_approval'],
        ['Purchase Source', voucher.purchase_source || (lines[0] && lines[0].purchase_source_norm) || '—'],
        ['Chain Ref', voucher.chain_no || (lines[0] && lines[0].chain_no) || '—'],
      ],
      columns: [
        { label: '#', num: true, get: (_r, i) => i + 1 },
        { label: 'MRN No', get: (r) => r.mrn_no || '' },
        { label: 'Vehicle', get: (r) => r.asset_reg || r.asset_code || '' },
        { label: 'Description', get: (r) => r.description || '' },
        { label: 'Unit', get: (r) => r.unit || 'nos' },
        { label: 'Qty', num: true, get: (r) => fmtNum(r.qty) },
        { label: 'Unit Price (Rs)', num: true, get: (r) => r.unit_price != null ? fmtMoney(r.unit_price) : 'Pending' },
        { label: 'Line Total (Rs)', num: true, get: (r) => r.unit_price != null ? fmtMoney(Number(r.qty || 0) * Number(r.unit_price || 0)) : '' },
      ],
      rows: lines,
      totalRowHtml,
      sigCols: [
        { label: 'Received / Prepared By', name: voucher.prepared_by || voucher.received_by, sig: voucher.prepared_sig || voucher.received_sig, date: voucher.prepared_at || voucher.received_date || voucher.grn_date || voucher.delivery_date },
        { label: 'Checked / Approved By', name: voucher.approved_by, sig: voucher.approved_sig, date: voucher.approved_at },
      ],
    }),
  };
}

async function renderMinDocumentHtmlPg(repo, idOrNo, { forPdf = false, isIssue = false } = {}) {
  const numId = parseInt(idOrNo, 10) || -1;
  let note = null;
  let lines = [];

  if (isIssue) {
    const iss = await repo.get(`
      SELECT i.*, a.code AS asset_code, a.registration AS asset_reg, j.job_no, sl.name AS store_name
        FROM issues i
        LEFT JOIN core.assets a ON a.id = i.asset_id
        LEFT JOIN job_cards j ON j.id = i.job_id
        LEFT JOIN core.store_locations sl ON sl.id = i.physical_store_id
       WHERE i.id = ?
    `, numId);
    if (!iss) return null;
    if (iss.min_id) {
      note = await repo.get('SELECT * FROM min_notes WHERE id = ?', iss.min_id);
      lines = await repo.all('SELECT * FROM issues WHERE min_id = ? ORDER BY id ASC', iss.min_id);
    }
    if (!lines.length) lines = [iss];
    if (!note) note = { id: iss.id, min_no: `ISS-${iss.id}`, issue_date: iss.issue_date, received_by: iss.received_by, issued_by: iss.issued_by, asset_code: iss.asset_code, asset_reg: iss.asset_reg, job_no: iss.job_no, store_name: iss.store_name, status: 'issued' };
  } else {
    note = await repo.get(`
      SELECT n.*, a.code AS asset_code, a.registration AS asset_reg, j.job_no
        FROM min_notes n
        LEFT JOIN core.assets a ON a.id = n.asset_id
        LEFT JOIN job_cards j ON j.id = n.job_id
       WHERE n.id = ? OR n.min_no = ?
       ORDER BY (n.id = ?) DESC LIMIT 1
    `, numId, String(idOrNo), numId);
    if (!note) return null;
    lines = await repo.all('SELECT * FROM issues WHERE min_id = ? ORDER BY id ASC', note.id);
  }

  const grandTotal = lines.reduce((sum, l) => sum + (Number(l.qty || 0) * Number(l.unit_price || 0)), 0);
  const totalRowHtml = `<tr><td colspan="6" class="num"><b>Total Issued Value (Rs.)</b></td><td class="num"><b>${esc(fmtMoney(grandTotal))}</b></td></tr>`;

  return {
    note,
    html: wrapDoc({
      title: `MIN ${note.min_no || note.id}`,
      docHeading: 'MATERIAL ISSUE NOTE (MIN)',
      addrSub: 'Edward & Christie (Pvt) Ltd — Stores Department',
      docNo: 'Doc. No.: EC1.ST.FO.03',
      forPdf,
      metaPairs: [
        ['MIN No', note.min_no || `#${note.id}`],
        ['Issue Date', d10(note.issue_date)],
        ['Vehicle / Asset', [note.asset_reg, note.asset_code].filter(Boolean).join(' / ') || 'General'],
        ['Job Card', note.job_no || '—'],
        ['Status', note.status || 'issued'],
        ['Issued By', note.issued_by || '—'],
        ['Received By', note.received_by || '—'],
        ['Store', note.store_name || '—'],
      ],
      columns: [
        { label: '#', num: true, get: (_r, i) => i + 1 },
        { label: 'Description', get: (r) => r.description || '' },
        { label: 'Category', get: (r) => r.category || '' },
        { label: 'Unit', get: (r) => r.unit || 'nos' },
        { label: 'Qty', num: true, get: (r) => fmtNum(r.qty) },
        { label: 'Unit Price (Rs)', num: true, get: (r) => r.unit_price != null ? fmtMoney(r.unit_price) : 'Pending' },
        { label: 'Line Total (Rs)', num: true, get: (r) => r.unit_price != null ? fmtMoney(Number(r.qty || 0) * Number(r.unit_price || 0)) : '' },
      ],
      rows: lines,
      totalRowHtml,
      sigCols: [
        { label: 'Issued / Requested By', name: note.issued_by || note.requested_by, sig: note.issued_sig || note.requested_sig, date: note.requested_at || note.issue_date },
        { label: 'Approved By', name: note.approved_by, sig: note.approved_sig, date: note.approved_at },
        { label: 'Received By', name: note.received_by, sig: note.received_sig, date: note.received_at || note.issue_date },
      ],
    }),
  };
}

async function renderMtnDocumentHtmlPg(repo, idOrNo, { forPdf = false } = {}) {
  const numId = parseInt(idOrNo, 10) || -1;
  const mtn = await repo.get(`
    SELECT t.*, fs.name AS from_store_name, ts.name AS to_store_name, m.mrn_no
      FROM mtn t
      LEFT JOIN core.store_locations fs ON fs.id = t.from_store_location_id
      LEFT JOIN core.store_locations ts ON ts.id = t.to_store_location_id
      LEFT JOIN mrn m ON m.id = t.mrn_id
     WHERE t.id = ? OR t.mtn_no = ?
     ORDER BY (t.id = ?) DESC LIMIT 1
  `, numId, String(idOrNo), numId);
  if (!mtn) return null;

  const lines = await repo.all('SELECT * FROM mtn_lines WHERE mtn_id = ? ORDER BY id ASC', mtn.id);
  const rows = lines.length ? lines : [{ description: mtn.description, category: mtn.category, unit: 'nos', qty: mtn.qty, remarks: mtn.reason }];

  return {
    mtn,
    html: wrapDoc({
      title: `MTN ${mtn.mtn_no || mtn.id}`,
      docHeading: 'MATERIALS TRANSFER NOTE (MTN)',
      addrSub: 'Edward & Christie (Pvt) Ltd — Inter-Store Transfer',
      docNo: 'Doc. No.: EC1.ST.FO.04',
      forPdf,
      metaPairs: [
        ['MTN No', mtn.mtn_no || `#${mtn.id}`],
        ['Transfer Date', d10(mtn.txn_date || mtn.created_at)],
        ['From Store', mtn.from_store_name || mtn.from_place || mtn.from_location || '—'],
        ['To Store', mtn.to_store_name || mtn.to_place || mtn.to_location || '—'],
        ['Status', mtn.status || 'pending'],
        ['MRN Ref', mtn.mrn_no || mtn.mr_no || '—'],
        ['Driver / Vehicle', [mtn.driver_name, mtn.vehicle_no].filter(Boolean).join(' / ') || '—'],
        ['Chain Ref', mtn.chain_no || '—'],
      ],
      columns: [
        { label: '#', num: true, get: (_r, i) => i + 1 },
        { label: 'Description', get: (r) => r.description || '' },
        { label: 'Category', get: (r) => r.category || '' },
        { label: 'Unit', get: (r) => r.unit || 'nos' },
        { label: 'Qty Sent', num: true, get: (r) => fmtNum(r.qty) },
        { label: 'Qty Received', num: true, get: (r) => r.qty_received != null ? fmtNum(r.qty_received) : '' },
        { label: 'Remarks', get: (r) => r.remarks || r.reason || '' },
      ],
      rows,
      sigCols: [
        { label: 'Prepared By', name: mtn.prepared_by || mtn.transferred_by, sig: mtn.prepared_sig, date: mtn.prepared_at || mtn.txn_date },
        { label: 'Approved By', name: mtn.approved_by, sig: mtn.approved_sig, date: mtn.approved_at },
        { label: 'Dispatched By', name: mtn.dispatched_by || mtn.transferred_by, sig: mtn.dispatched_sig, date: mtn.dispatched_at },
        { label: 'Received / Accepted By', name: mtn.accepted_by || mtn.received_by, sig: mtn.accepted_sig || mtn.received_sig, date: mtn.accepted_at || mtn.received_at },
      ],
    }),
  };
}

function renderGroupedListHtml({ title, subtitle, rows, source, columns }) {
  const SRC_LABEL = { head_office: 'Head Office', local_purchase: 'Local Purchase' };
  const buckets = { head_office: [], local_purchase: [], unsourced: [] };
  for (const r of rows) (buckets[r.source] || buckets.unsourced).push(r);
  const sections = source && (SRC_LABEL[source] || source === 'unsourced')
    ? [[source === 'unsourced' ? 'Not Sourced Yet' : SRC_LABEL[source], buckets[source] || []]]
    : [['Head Office', buckets.head_office], ['Local Purchase', buckets.local_purchase], ['Not Sourced Yet', buckets.unsourced]];

  const body = sections.filter(([, list]) => list.length).map(([name, list]) => `
    <h2>${esc(name)} — ${list.length} item(s)</h2>
    <table><thead><tr>${columns.map((c) => `<th class="${c.num ? 'num' : ''}">${esc(c.header)}</th>`).join('')}</tr></thead>
    <tbody>${list.map((r) => `<tr>${columns.map((c) => `<td class="${c.num ? 'num' : ''}">${esc(c.get(r))}</td>`).join('')}</tr>`).join('')}</tbody></table>`).join('');

  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{font-family:system-ui,Arial,sans-serif;margin:22px;color:#111}h1{font-size:19px;margin:0 0 2px}
h2{font-size:14px;margin:18px 0 6px;border-bottom:2px solid #333;padding-bottom:3px}
.meta{color:#555;font-size:12px;margin-bottom:8px}table{width:100%;border-collapse:collapse;font-size:12px;margin-bottom:8px}
th,td{border:1px solid #bbb;padding:4px 7px;text-align:left}th{background:#eee}td.num,th.num{text-align:right}
button{padding:8px 14px;font-size:14px;cursor:pointer;margin-bottom:10px}@media print{.noprint{display:none}}</style></head>
<body><button type="button" class="noprint" data-print>Print / Save PDF</button><script src="/js/dom-actions.js"></script>
<h1>${esc(title)}</h1><div class="meta">Edward &amp; Christie (Pvt) Ltd — Badalgama W/S · ${esc(subtitle)} · ${rows.length} item(s)</div>
${body || '<p>No items.</p>'}</body></html>`;
}

module.exports = {
  renderMrnDocumentHtmlPg,
  renderGrnDocumentHtmlPg,
  renderMinDocumentHtmlPg,
  renderMtnDocumentHtmlPg,
  renderGroupedListHtml,
};
