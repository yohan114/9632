'use strict';

/**
 * Server-side invoice → print-ready HTML for headless-Chromium PDF rendering.
 *
 * Self-contained A4 document (inline CSS, logo + signature embedded as data
 * URIs) styled to match the app's printed bill: dark header strip, full dark
 * footer (brand / phone / email / location + VAT REG) and an e-signature block.
 * The tax breakdown is recomputed with the billing engine so the total always
 * matches the stored bill (legacy tax invoices keep their SSCL/VAT).
 *
 * Supports two views (display only — nothing is read from or written to the DB
 * differently): `inside` (full internal copy, default) and `outside` (simplified
 * customer copy — part numbers/spec codes replaced with friendly descriptions).
 */

const fs = require('fs');
const path = require('path');
const billing = require('./billing');
const money = require('../lib/money');
const warrantyLib = require('../lib/warranty');

const INK = '#0f172a';
const ACCENT = '#2563eb';

const BUSINESS = {
  name: 'Edward and Christie',
  tagline: 'HYDRAULIC HOSE REPAIR',
  address: 'No. 64/9, Nawala Road,<br>Nugegoda, Sri Lanka',
  phone: '+94-11 2812990, 2812991<br>Fax: +94-11 2812441',
  email: 'edchrist@sltnet.lk<br>reply.enc@gmail.com',
  vat: '174042756-7000',
};

// Read an asset once and cache it as a data URI (best-effort; '' if absent).
const _assets = {};
function assetDataUri(file) {
  if (_assets[file] !== undefined) return _assets[file];
  try {
    const buf = fs.readFileSync(path.join(__dirname, '..', 'assets', file));
    _assets[file] = `data:image/png;base64,${buf.toString('base64')}`;
  } catch (_) {
    _assets[file] = '';
  }
  return _assets[file];
}

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function fmt(v) { return money.formatLKR(v); }
function fmtDate(v) {
  if (!v) return '';
  const m = String(v).match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : String(v);
}

// Simplified customer-facing description for the Outside bill (mirrors the
// frontend getOutsideDesc). Display-only — the stored ItemDescription is intact.
function outsideDesc(desc, unit) {
  const d = String(desc || '');
  const dl = d.toLowerCase();
  const u = String(unit || '').toLowerCase();
  if (dl.includes('crimping')) return d;
  if (dl.includes('welding')) return 'Welding charge';
  if (dl.includes('lathe')) return d;
  if (dl.includes('technical charge')) return 'Service charge';
  if (u === 'm' || u === 'ft') return 'Hydraulic hose supply & fitting';
  if (dl.includes('bsp straight') || d.includes('22611')) return 'Union fitting (BSP Straight)';
  if (dl.includes('bsp 90') || d.includes('22692') || dl.includes('elbow')) return 'Elbow fitting (BSP 90°)';
  if (dl.includes('ferrule') || d.includes('00210') || dl.includes('2sn')) return 'Ferrule fitting';
  if (dl.includes('flange')) return 'Flange fitting';
  if (dl.includes('union')) return 'Union fitting';
  const i = d.indexOf(' - ');
  return (i >= 0 ? d.slice(0, i) : d).trim();
}

function getInvoiceStyles(isBulk = false) {
  return `
  * { box-sizing: border-box; }
  @page { size: A4; margin: 0; }
  html, body { margin: 0; padding: 0; }
  body { font-family: 'Segoe UI', Arial, sans-serif; color: #1f2937; font-size: 12px; }
  /* Full-A4 flex sheet: content grows to fill, footer pinned to the bottom. */
  .sheet { min-height: 297mm; display: flex; flex-direction: column; page-break-after: always; break-after: page; }
  .sheet:last-child { page-break-after: auto; break-after: auto; }
  .wrap { flex: 1 0 auto; padding: 26px 34px 0; }
  .head { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid ${INK}; padding-bottom: 12px; }
  .brand img { max-height: 44px; display: block; margin-bottom: 6px; }
  .brand .name { font-size: 18px; font-weight: 700; color: ${INK}; }
  .brand .strip { display: inline-block; margin-top: 6px; background: ${INK}; color: #fff; font-size: 11px; font-weight: 700; letter-spacing: 3px; text-transform: uppercase; padding: 4px 12px; }
  .brand .strip .dot { color: ${ACCENT}; }
  .doc { text-align: right; }
  .doc .title { font-size: 22px; font-weight: 800; letter-spacing: 1px; color: ${INK}; }
  .doc .title span { color: ${ACCENT}; }
  .doc .ref { font-size: 12px; margin-top: 4px; }
  .doc .copy { display:inline-block; margin-top:8px; font-size:9px; font-weight:700; letter-spacing:1.5px; text-transform:uppercase; padding:3px 9px; border-radius:3px; background:${INK}; color:#fff; }
  .doc .copy.outside { background:${ACCENT}; }
  .parties { display: flex; gap: 24px; margin: 18px 0; }
  .parties .box { flex: 1; background: #f8fafc; border: 1px solid #e5e7eb; border-radius: 8px; padding: 10px 12px; }
  .parties h4 { margin: 0 0 4px; font-size: 10px; text-transform: uppercase; letter-spacing: .5px; color: #6b7280; }
  .parties .v { font-weight: 600; }
  table.items { width: 100%; border-collapse: collapse; margin-top: 6px; }
  table.items th { background: ${INK}; color: #fff; font-weight: 600; text-align: left; padding: 8px 10px; font-size: 11px; }
  table.items td { padding: 7px 10px; border-bottom: 1px solid #eef2f7; }
  table.items td.c, table.items th.c { text-align: center; }
  table.items td.r, table.items th.r { text-align: right; }
  .totals { width: 300px; margin-left: auto; margin-top: 14px; }
  .totals table { width: 100%; border-collapse: collapse; }
  .totals td { padding: 5px 10px; }
  .totals td.r { text-align: right; }
  .totals tr.grand td { border-top: 2px solid ${INK}; font-size: 15px; font-weight: 700; color: ${INK}; padding-top: 8px; }
  .notes { margin-top: 16px; font-size: 11px; color: #4b5563; }
  .sign { margin: 28px 0 18px; display: flex; justify-content: flex-end; }
  .sign .box { text-align: center; }
  .sign img { max-height: 56px; display: block; margin: 0 auto 4px; }
  .sign .line { border-top: 1px dashed #94a3b8; width: 210px; margin: 0 auto 6px; }
  .sign .label { font-size: 11px; color: #64748b; font-weight: 500; }
  .footer { flex-shrink: 0; background: ${INK}; color: #fff; border-top: 3px solid ${ACCENT}; padding: 12px 34px; display: flex; align-items: center; gap: 18px; font-size: 10px; }
  .footer .brandmini { font-weight: 700; font-size: 14px; white-space: nowrap; }
  .footer .brandmini span { color: ${ACCENT}; }
  .footer .col { display: flex; gap: 7px; align-items: flex-start; line-height: 1.4; flex: 1; }
  .footer .ic { width: 15px; height: 15px; border-radius: 50%; background: ${ACCENT}; flex-shrink: 0; display: flex; align-items: center; justify-content: center; font-size: 8px; color: #fff; margin-top: 1px; }
  .footer .vat { text-align: right; letter-spacing: 1.5px; font-size: 9px; white-space: nowrap; }
  .footer .vat .k { color: ${ACCENT}; display: block; margin-bottom: 2px; }
  .voided { background: #7f1d1d; color: #fff; text-align: center; font-weight: 800; letter-spacing: 2px;
            text-transform: uppercase; font-size: 12px; padding: 8px 12px; }
  .warranty-banner { background: #FEF3C7; color: #92400E; border-bottom: 2px solid #D97706; text-align: center;
                     font-weight: 800; letter-spacing: 1.4px; text-transform: uppercase; font-size: 11px; padding: 7px 12px;
                     -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .warranty-box { background: #FFFBEB; border: 1.5px solid #F59E0B; border-left: 5px solid #D97706; border-radius: 6px;
                  padding: 9px 12px; margin: 0 0 14px; font-size: 11px; color: #78350F;
                  -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .warranty-box .w-grid { display: flex; flex-wrap: wrap; gap: 16px; }
  .warranty-box .w-item strong { color: #92400E; }
  .warranty-box .w-internal { margin-top: 6px; padding-top: 6px; border-top: 1px dashed #F59E0B; color: #1E293B; font-size: 10.5px; }
  .doc .copy.warranty { background: #D97706; color: #fff; }
  ${isBulk ? `
  @media screen {
    body { background: #0f172a; padding-bottom: 40px; }
    .bulk-toolbar { position: sticky; top: 0; z-index: 999; background: #1e293b; color: #f8fafc; padding: 12px 24px; display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid #334155; box-shadow: 0 4px 12px rgba(0,0,0,0.3); }
    .bulk-toolbar h2 { margin: 0; font-size: 15px; font-weight: 700; display: flex; align-items: center; gap: 8px; }
    .bulk-toolbar .badge { background: #3b82f6; color: #fff; font-size: 11px; padding: 2px 8px; border-radius: 999px; }
    .bulk-toolbar-actions { display: flex; gap: 10px; align-items: center; }
    .bulk-toolbar-btn { background: #2563eb; color: #fff; border: none; padding: 8px 18px; border-radius: 8px; font-weight: 700; cursor: pointer; font-size: 13px; display: flex; align-items: center; gap: 6px; box-shadow: 0 2px 4px rgba(37,99,235,0.4); }
    .bulk-toolbar-btn:hover { background: #1d4ed8; }
    .bulk-close-btn { background: #475569; color: #f8fafc; border: none; padding: 8px 14px; border-radius: 8px; font-weight: 600; cursor: pointer; font-size: 13px; }
    .bulk-close-btn:hover { background: #64748b; }
    .sheet { background: #fff; margin: 24px auto; max-width: 210mm; box-shadow: 0 10px 25px -5px rgba(0, 0, 0, 0.4); border-radius: 2px; }
  }
  @media print {
    body { background: #fff; padding: 0; }
    .bulk-toolbar { display: none !important; }
    .sheet { margin: 0; box-shadow: none; border-radius: 0; }
  }
  ` : ''}
  `;
}

/**
 * Build one A4 invoice sheet HTML fragment.
 */
function buildInvoiceSheet(invoice, items, opts = {}) {
  const docView = opts.documentView || (opts.billType === 'outside' ? 'CUSTOMER' : 'COMPANY_DETAILED');
  const outside = docView === 'CUSTOMER' || opts.billType === 'outside';
  const isDetailed = docView === 'COMPANY_DETAILED';

  const isWarranty = !!invoice.IsWarranty;
  const faultText = isWarranty ? warrantyLib.faultLabel(invoice.WarrantyFaultType) : '';
  const payTechLabour = isWarranty ? Boolean(invoice.PayTechnicianLabour) : true;

  const rows = (items || []).map((it) => ({
    desc: it.ItemDescription || it.ProductName || '',
    unit: it.Unit || '',
    qty: money.num(it.Qty),
    rate: isWarranty ? 0 : money.num(it.Rate),
    cost: money.num(it.UnitCostAtBilling != null ? it.UnitCostAtBilling : it.Cost),
    labourPayAmount: isWarranty && payTechLabour ? money.round2(money.num(it.LabourPayAmount)) : 0,
  }));

  const totals = billing.computeTotals({
    items: rows.map((r) => ({ qty: r.qty, rate: r.rate })),
    ssclRate: isWarranty ? 0 : money.num(invoice.SSCLRate),
    vatRate: isWarranty ? 0 : money.num(invoice.VATRate),
    discount: isWarranty ? 0 : money.num(invoice.Discount),
    roundToRupee: !isWarranty && Math.abs(money.num(invoice.RoundOff)) > 0,
  });

  const totalCost = money.round2(rows.reduce((a, r) => a + money.round2(r.qty * r.cost), 0));
  const totalWarrantyLabour = money.round2(rows.reduce((a, r) => a + money.num(r.labourPayAmount), 0));

  const itemRows = rows.map((r, i) => {
    const desc = outside ? outsideDesc(r.desc, r.unit) : r.desc;
    const qtyCell = outside ? `${r.qty}` : `${r.qty}${r.unit ? ' ' + esc(r.unit) : ''}`;
    return `
    <tr>
      <td class="c">${i + 1}</td>
      <td>${esc(desc)}</td>
      <td class="c">${qtyCell}</td>
      <td class="r">${isWarranty ? 'Warranty' : fmt(r.rate)}</td>
      ${isDetailed ? `<td class="r">${fmt(r.cost)}</td><td class="r">${fmt(money.round2(r.qty * r.cost))}</td>` : ''}
      <td class="r">${isWarranty ? 'Rs. 0.00' : fmt(money.round2(r.qty * r.rate))}</td>
    </tr>`;
  }).join('');

  const taxRow = (label, val) => `<tr><td>${label}</td><td class="r">${fmt(val)}</td></tr>`;
  const logo = assetDataUri('logo.png');
  const sign = assetDataUri('signature.png');

  const isInternal = !!invoice.IsInternal;
  const copyBadge = isWarranty
    ? `WARRANTY REPAIR — No Charge (${faultText})`
    : isInternal
      ? 'INTERNAL SERVICE / COST STATEMENT — Own Fleet'
      : isDetailed
        ? 'COMPANY DETAILED COPY — Internal Review'
        : outside
          ? 'OUTSIDE BILL — Customer Copy'
          : 'INTERNAL BILL — Company Copy';

  const voidBanner = invoice.Status === 'Revised'
    ? 'NOT VALID — this invoice has been revised and replaced'
    : invoice.Status === 'Cancelled'
      ? 'CANCELLED — this invoice is void'
      : null;

  return `
  <div class="sheet">
  ${voidBanner ? `<div class="voided">${esc(voidBanner)}</div>` : ''}
  ${isWarranty && !voidBanner ? `<div class="warranty-banner">WARRANTY REPAIR — NO CHARGE (Rs. 0.00) &nbsp;·&nbsp; ${esc(faultText)}</div>` : ''}
  <div class="wrap">
    <div class="head">
      <div class="brand">
        ${logo ? `<img src="${logo}" alt="logo">` : ''}
        <div class="name">${esc(BUSINESS.name)}</div>
        <div class="strip"><span class="dot">·</span> ${esc(BUSINESS.tagline)}</div>
      </div>
      <div class="doc">
        <div class="title">${isWarranty ? 'WARRANTY <span>REPAIR</span> NOTE' : 'IN<span>V</span>OICE'}</div>
        <div class="ref">Ref: <strong>${esc(invoice.InvoiceNo || '')}</strong></div>
        <div class="ref">Date: ${fmtDate(invoice.InvoiceDate)}</div>
        <div class="copy${isWarranty ? ' warranty' : (outside ? ' outside' : '')}">${esc(copyBadge)}</div>
      </div>
    </div>

    <div class="parties">
      <div class="box"><h4>${isWarranty ? 'Customer / Machine Unit' : 'Billed To'}</h4><div class="v">${esc(invoice.BilledToName || 'Walk-in Customer')}</div><div>${esc(invoice.BilledToAddress || '')}</div></div>
      ${invoice.DeliveredToName ? `<div class="box"><h4>Delivered To</h4><div class="v">${esc(invoice.DeliveredToName)}</div><div>${esc(invoice.DeliveredToAddress || '')}</div></div>` : ''}
    </div>

    ${isWarranty ? `
    <div class="warranty-box">
      <div class="w-grid">
        <div class="w-item"><strong>Fault Category:</strong> ${esc(faultText)}</div>
        ${invoice.OriginalInvoiceNo ? `<div class="w-item"><strong>Original Invoice Ref:</strong> ${esc(invoice.OriginalInvoiceNo)}</div>` : ''}
        <div class="w-item"><strong>Customer Charge:</strong> Rs. 0.00 (Covered Under Warranty)</div>
      </div>
      ${invoice.WarrantyNotes ? `<div style="margin-top:5px;"><strong>Fault / Inspection Notes:</strong> ${esc(invoice.WarrantyNotes)}</div>` : ''}
      ${isDetailed ? `
      <div class="w-internal">
        <strong>Internal Workshop Accounting (GL 6500):</strong>
        Absorbed Material Cost: <strong>${fmt(totalCost)}</strong> &nbsp;|&nbsp;
        Technician Labour Payout: <strong>${payTechLabour ? `${fmt(totalWarrantyLabour)} (Payable via Labour Bills)` : 'Rs. 0.00 (Unpaid Workmanship Rework)'}</strong>
      </div>
      ` : ''}
    </div>
    ` : ''}

    <table class="items">
      <thead><tr><th class="c">#</th><th>Description</th><th class="c">Qty</th><th class="r">Rate</th>${isDetailed ? '<th class="r">Unit Cost</th><th class="r">Total Cost</th>' : ''}<th class="r">Amount</th></tr></thead>
      <tbody>${itemRows || `<tr><td colspan="${isDetailed ? 7 : 5}" class="c">No items</td></tr>`}</tbody>
    </table>

    <div class="totals"><table>
      ${isWarranty ? `
      <tr class="grand"><td>Total Payable (Warranty)</td><td class="r">Rs. 0.00</td></tr>
      ${isDetailed ? `<tr><td>Absorbed Replacement Cost</td><td class="r">${fmt(totalCost)}</td></tr><tr><td>Payable Tech Labour</td><td class="r">${payTechLabour ? fmt(totalWarrantyLabour) : 'Rs. 0.00 (Unpaid)'}</td></tr>` : ''}
      ` : `
      ${taxRow('Sub Total', totals.subTotal)}
      ${totals.ssclAmount ? taxRow(`SSCL (${totals.ssclRate}%)`, totals.ssclAmount) : ''}
      ${totals.vatAmount ? taxRow(`VAT (${totals.vatRate}%)`, totals.vatAmount) : ''}
      ${totals.discount ? taxRow('Discount', -totals.discount) : ''}
      ${totals.roundOff ? taxRow('Round Off', totals.roundOff) : ''}
      <tr class="grand"><td>Total Due</td><td class="r">${fmt(totals.grandTotal)}</td></tr>
      ${isDetailed ? `<tr><td>Total Cost</td><td class="r">${fmt(totalCost)}</td></tr><tr><td>Gross Margin</td><td class="r">${fmt(totals.grandTotal - totalCost)}</td></tr>` : ''}
      `}
    </table></div>

    ${invoice.Notes ? `<div class="notes"><strong>Notes:</strong> ${esc(invoice.Notes)}</div>` : ''}

    <div class="sign">
      <div class="box">
        ${sign ? `<img src="${sign}" alt="signature">` : ''}
        <div class="line"></div>
        <div class="label">${isWarranty ? 'Warranty Repair Authorized Signatory' : 'System Generated Invoice'}</div>
      </div>
    </div>
  </div>

  <div class="footer">
    <div class="brandmini">Edward and <span>Christie</span></div>
    <div class="col"><div class="ic">✆</div><div>${BUSINESS.phone}</div></div>
    <div class="col"><div class="ic">✉</div><div>${BUSINESS.email}</div></div>
    <div class="col"><div class="ic">◎</div><div>${BUSINESS.address}</div></div>
    <div class="vat"><span class="k">VAT REG</span>${esc(BUSINESS.vat)}</div>
  </div>
  </div>`;
}

/**
 * Build the full HTML document for one invoice.
 * @param {object} invoice invoice header row (as returned by GET /api/invoices/:id)
 * @param {Array<object>} items InvoiceItems rows (ItemDescription, Qty, Rate, Unit)
 * @param {object} [opts]
 * @param {'inside'|'outside'} [opts.billType='inside']
 * @returns {string}
 */
function buildInvoiceHtml(invoice, items, opts = {}) {
  const sheet = buildInvoiceSheet(invoice, items, opts);
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(invoice.InvoiceNo || 'Invoice')}</title>
<style>
${getInvoiceStyles(false)}
</style></head><body>
${sheet}
</body></html>`;
}

/**
 * Build a single print-friendly HTML document containing multiple invoices sequentially.
 * @param {Array<{invoice: object, items: Array<object>}>} invoicesWithItems
 * @param {object} [opts]
 * @returns {string}
 */
function buildBulkInvoiceHtml(invoicesWithItems, opts = {}) {
  const sheets = (invoicesWithItems || []).map((entry) => buildInvoiceSheet(entry.invoice, entry.items, opts)).join('\n');
  const count = invoicesWithItems.length;
  const title = `Bulk Print — ${count} Finalized Invoices`;

  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>
${getInvoiceStyles(true)}
</style></head><body>
  <div class="bulk-toolbar">
    <h2>
      <span>Bulk Invoice Print</span>
      <span class="badge">${count} Invoices</span>
    </h2>
    <div class="bulk-toolbar-actions">
      <button type="button" class="bulk-toolbar-btn" data-print>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9V2h12v7"/><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>
        Print All Invoices
      </button>
      <button type="button" class="bulk-close-btn" data-close-window>Close Window</button>
    </div>
  </div>
  ${sheets}
  <script src="/js/dom-actions.js"></script>
</body></html>`;
}

module.exports = { buildInvoiceHtml, buildBulkInvoiceHtml, buildInvoiceSheet, BUSINESS, outsideDesc };
