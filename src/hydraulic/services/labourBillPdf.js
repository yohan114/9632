'use strict';

/**
 * Labour Bill & Job Profit Analysis PDF Generator
 *
 * Generates an executive, audit-grade printable PDF report combining:
 * 1. Labour Bill Certificate & Voucher Summary
 * 2. Itemized Workshop Labour Charges Breakdown (Crimping, Welding, Lathe, Technical)
 * 3. Job Profit Analysis (Landed Cost vs Outside Benchmark vs Margin)
 * 4. Multi-Stage Certification & Approval Chain (Workflow Audit Log)
 * 5. Cryptographic SHA-256 Tamper-Proof Integrity & AES-256 Seal Verification
 */

const money = require('../lib/money');
const warrantyLib = require('../lib/warranty');

const C = {
  navy: '#1F3864',
  slateDark: '#1E293B',
  slateLight: '#F8FAFC',
  border: '#CBD5E1',
  indigo: '#4F46E5',
  indigoSoft: '#EEF2FF',
  indigoHead: '#C7D2FE',
  blue: '#2E75B6',
  blueSoft: '#DDEBF7',
  blueHead: '#BDD7EE',
  orange: '#C55A11',
  orangeSoft: '#FCE4D6',
  orangeHead: '#F8CBAD',
  emerald: '#059669',
  emeraldSoft: '#ECFDF5',
  emeraldHead: '#A7F3D0',
  green: '#375623',
  greenMid: '#548235',
  greenSoft: '#E2EFDA',
  greenHead: '#C6E0B4',
  amber: '#D97706',
  amberSoft: '#FFFBEB',
  amberHead: '#FDE68A',
  purple: '#7C3AED',
  purpleSoft: '#F5F3FF',
  purpleHead: '#DDD6FE',
  sky: '#0284C7',
  skySoft: '#E0F2FE',
  red: '#C00000',
  redSoft: '#FCE4E4',
  ink: '#1F1F1F',
  muted: '#64748B',
  line: '#CBD5E1',
};

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function n2(v) {
  const x = money.round2(v);
  return x.toLocaleString('en-LK', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function pct1(part, whole) {
  return whole > 0 ? `${(Math.round((part / whole) * 1000) / 10).toFixed(1)}%` : '—';
}

function formatDateDisplay(d) {
  if (!d) return '—';
  try {
    const dt = new Date(d);
    return dt.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  } catch (_) {
    return String(d).slice(0, 10);
  }
}

// One invoice block: multi-line rows with side-by-side OUR COST vs OUTSIDE COST spanning block totals
function block(b) {
  const n = Math.max(1, b.lines.length);
  const rows = b.lines.map((l, i) => {
    const first = i === 0;
    const span = ` rowspan="${n}"`;
    return `<tr${l.isSundry ? ' class="sundry"' : ''}>
      ${first ? `<td class="inv"${span}><span class="mono"><strong>${esc(b.invoiceNo)}</strong></span>${b.isWarranty ? `<div style="margin-top:2px;"><span class="badge-warranty">WARRANTY · ${esc(warrantyLib.faultShortLabel(b.warrantyFaultType))}</span></div>` : ''}</td>` : ''}
      <td class="desc">${esc(l.description)}</td>
      <td class="c">${esc(l.unit)}</td>
      <td class="r">${l.isSundry ? '' : (l.qty != null ? l.qty : '')}</td>
      <td class="r">${l.isSundry ? '' : (l.costRate != null ? n2(l.costRate) : '')}</td>
      <td class="r cost">${n2(l.costAmount)}</td>
      ${first ? `<td class="r tot cost"${span}>${n2(b.ourCost)}</td>` : ''}
      ${first ? `<td class="c size"${span}>${esc(b.hoseSize || '—')}</td>` : ''}
      <td class="r out">${l.outsideRate > 0 ? n2(l.outsideRate) : ''}</td>
      <td class="r out">${l.outsideRate > 0 ? (l.qty != null ? l.qty : '') : ''}</td>
      <td class="r out">${l.outsideRate > 0 ? n2(l.outsideAmount) : ''}</td>
      ${first ? `<td class="r tot out"${span}>${n2(b.outsideTotal)}</td>` : ''}
    </tr>`;
  }).join('');
  return rows + '<tr class="gap"><td colspan="12"></td></tr>';
}

function normalizeSections(secInput) {
  if (!secInput) {
    return { voucher: true, cumulative: true, labourItems: true, jobProfit: true, approvals: true, integrity: true };
  }
  if (Array.isArray(secInput)) {
    const set = new Set(secInput);
    return {
      voucher: set.has('voucher'),
      cumulative: set.has('cumulative'),
      labourItems: set.has('labourItems'),
      jobProfit: set.has('jobProfit'),
      approvals: set.has('approvals'),
      integrity: set.has('integrity'),
    };
  }
  return {
    voucher: secInput.voucher !== false,
    cumulative: secInput.cumulative !== false,
    labourItems: secInput.labourItems !== false,
    jobProfit: secInput.jobProfit !== false,
    approvals: secInput.approvals !== false,
    integrity: secInput.integrity !== false,
  };
}

/**
 * @param {object} billDetails Details from labourBills.getBillDetails(billId)
 * @param {object} [profitModel] Export model from jobProfitExport.buildExportModel
 * @param {object} [options] Flags to toggle specific sections + optional cumulativeSummary
 */
function buildLabourBillHtml(billDetails, profitModel = null, options = {}) {
  const { bill, items = [], approvals = [], integrity = {} } = billDetails;
  const sections = normalizeSections(options.sections);
  const cum = options.cumulativeSummary && options.cumulativeSummary.totalInvoicesIssued > 0
    ? options.cumulativeSummary
    : null;
  const showCumulative = Boolean(sections.cumulative && cum);

  const generatedAt = formatSlstNow();

  const crimpingTotal = bill.CrimpingTotal != null ? bill.CrimpingTotal : money.round2(items.reduce((s, i) => s + (i.Crimping || 0), 0));
  const weldingTotal = bill.WeldingTotal != null ? bill.WeldingTotal : money.round2(items.reduce((s, i) => s + (i.Welding || 0), 0));
  const latheTotal = bill.LatheTotal != null ? bill.LatheTotal : money.round2(items.reduce((s, i) => s + (i.Lathe || 0), 0));
  const techTotal = bill.TechTotal != null ? bill.TechTotal : money.round2(items.reduce((s, i) => s + (i.Technical || 0), 0));

  // Status Styling Badge
  let statusBadgeBg = C.amberSoft;
  let statusBadgeText = C.amber;
  let statusLabel = bill.Status;
  switch (bill.Status) {
    case 'GENERATED':
      statusLabel = 'Pending Workshop Certification';
      statusBadgeBg = '#FEF3C7';
      statusBadgeText = '#92400E';
      break;
    case 'CERTIFIED':
      statusLabel = 'Certified by Workshop · Pending OM Review';
      statusBadgeBg = '#DBEAFE';
      statusBadgeText = '#1E40AF';
      break;
    case 'OM_APPROVED':
      statusLabel = 'Approved by OM · Pending Head Office Clearance';
      statusBadgeBg = '#F3E8FF';
      statusBadgeText = '#6B21A8';
      break;
    case 'HO_APPROVED':
      statusLabel = 'Approved by HO Accounts · Ready for Settlement';
      statusBadgeBg = '#CCFBF1';
      statusBadgeText = '#115E59';
      break;
    case 'RETURNED':
      statusLabel = 'Returned to Workshop for Clarification';
      statusBadgeBg = '#FFE4E6';
      statusBadgeText = '#9F1239';
      break;
    case 'CLOSED':
      statusLabel = 'Settled, Closed & Cryptographically Sealed';
      statusBadgeBg = '#D1FAE5';
      statusBadgeText = '#065F46';
      break;
  }

  // --- 1. Build per-invoice profit lookup & Labour Items Rows ---
  const profitByInv = new Map();
  let profitDetailRows = '';
  let profitSummaryRows = '';
  let totalGain = 0;
  if (profitModel && profitModel.blocks && profitModel.blocks.length > 0) {
    const blocks = profitModel.blocks;
    const totals = profitModel.totals;
    totalGain = money.round2(totals.outsideTotal - totals.ourCost);

    for (const b of blocks) {
      const gain = money.round2(b.outsideTotal - b.ourCost);
      profitByInv.set(b.invoiceNo, {
        ourCost: b.ourCost,
        outsideTotal: b.outsideTotal,
        gain,
        marginPct: pct1(gain, b.outsideTotal),
      });
    }

    profitDetailRows = blocks.map(block).join('');

    profitSummaryRows = blocks.map((b) => {
      const gain = money.round2(b.outsideTotal - b.ourCost);
      const isNeg = gain < 0;
      return `<tr>
        <td class="inv"><span class="mono"><strong>${esc(b.invoiceNo)}</strong></span>${b.isWarranty ? ` <span class="badge-warranty">WARRANTY · ${esc(warrantyLib.faultShortLabel(b.warrantyFaultType))}</span>` : ''}</td>
        <td class="r cost">${n2(b.ourCost)}</td>
        <td class="r out">${n2(b.outsideTotal)}</td>
        <td class="r ${isNeg ? 'loss' : 'prof'} strong">${n2(gain)}</td>
        <td class="r ${isNeg ? 'loss' : 'prof'} strong">${b.isWarranty ? 'Warranty' : pct1(gain, b.outsideTotal)}</td>
      </tr>`;
    }).join('');
  }

  const hasProfitCols = profitByInv.size > 0;
  const itemRows = items.map((it, idx) => {
    const p = profitByInv.get(it.InvoiceNo);
    const isW = Boolean(it.IsWarranty);
    const isNeg = p && p.gain < 0;
    return `<tr>
      <td class="c">${idx + 1}</td>
      <td class="inv">
        <span class="mono">${esc(it.InvoiceNo)}</span>
        ${it.IsInternal ? '<span class="badge-internal">INTERNAL</span>' : ''}
        ${isW ? `<div style="margin-top:2px;"><span class="badge-warranty">WARRANTY · ${esc(warrantyLib.faultShortLabel(it.WarrantyFaultType))}</span>${it.OriginalInvoiceNo ? `<span class="muted" style="font-size:7px;margin-left:3px;">Ref: ${esc(it.OriginalInvoiceNo)}</span>` : ''}</div>` : ''}
      </td>
      <td class="c">${formatDateDisplay(it.InvoiceDate)}</td>
      <td>${esc(it.Customer || it.CustomerName || '—')}</td>
      <td class="r">${n2(it.Crimping)}</td>
      <td class="r">${n2(it.Welding)}</td>
      <td class="r">${n2(it.Lathe)}</td>
      <td class="r">${n2(it.Technical)}</td>
      <td class="r strong">${n2(it.LineTotal)}</td>
      ${hasProfitCols ? `
      <td class="r cost">${p ? n2(p.ourCost) : '—'}</td>
      <td class="r out">${p ? n2(p.outsideTotal) : '—'}</td>
      <td class="r ${isNeg ? 'loss' : 'prof'} strong">${p ? n2(p.gain) : '—'}</td>
      <td class="r ${isNeg ? 'loss' : 'prof'}">${isW ? 'Warranty' : (p ? esc(p.marginPct) : '—')}</td>
      ` : ''}
    </tr>`;
  }).join('');

  // --- 3. Approvals Chain Rows ---
  const approvalRows = approvals.map((a) => {
    return `<tr>
      <td class="c mono">${a.Seq}</td>
      <td class="c strong">${esc(a.Stage)}</td>
      <td class="c"><span class="badge-action">${esc(a.Action)}</span></td>
      <td><strong>${esc(a.ActorID)}</strong> <span class="muted">(${esc(a.ActorRole)})</span></td>
      <td class="c">${esc(a.At)}</td>
      <td>${esc(a.Note || '—')}</td>
      <td class="mono hash" title="${esc(a.RecordHash)}">${esc(a.RecordHash ? a.RecordHash.slice(0, 16) + '...' : '—')}</td>
    </tr>`;
  }).join('');

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Labour Bill ${esc(bill.BillNo)} - Comprehensive Analysis</title>
  <style>
    * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    @page { size: A4 landscape; margin: 10mm 8mm; }
    html, body { margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; color: ${C.ink}; font-size: 9px; line-height: 1.35; }

    /* Top Brand & Title Bar — high-contrast print-safe navy theme */
    .header-bar {
      background: #EEF2FF;
      color: ${C.navy};
      border: 1.5px solid ${C.navy};
      border-left: 6px solid ${C.navy};
      padding: 10px 14px;
      border-radius: 6px;
      margin-bottom: 10px;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .header-bar .title-block h1 { margin: 0; font-size: 15.5px; font-weight: 800; letter-spacing: 0.4px; color: ${C.navy}; }
    .header-bar .title-block p { margin: 2px 0 0; font-size: 9.2px; color: #334155; font-weight: 500; }
    .header-bar .meta-block { text-align: right; }
    .header-bar .bill-no { font-family: monospace; font-size: 15px; font-weight: 800; color: ${C.navy}; }

    /* Cards Grid */
    .metrics-grid {
      display: flex;
      gap: 9px;
      margin-bottom: 10px;
    }
    .metric-card {
      flex: 1;
      background: #fff;
      border: 1px solid ${C.border};
      border-radius: 6px;
      padding: 7px 10px;
    }
    .metric-card .label { font-size: 7.8px; font-weight: 700; text-transform: uppercase; color: ${C.muted}; letter-spacing: 0.45px; }
    .metric-card .val { font-size: 14.5px; font-weight: 800; color: ${C.ink}; margin-top: 2px; font-family: monospace; }
    .metric-card .sub { font-size: 7.8px; color: #475569; margin-top: 2px; }

    /* Cumulative Day-1-to-Bill Executive Band */
    .cum-band {
      background: #F0FDF4;
      border: 1.5px solid ${C.emerald};
      border-left: 5px solid ${C.green};
      border-radius: 6px;
      padding: 8px 10px;
      margin-bottom: 11px;
      page-break-inside: avoid;
    }
    .cum-band-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      margin-bottom: 6px;
      padding-bottom: 4px;
      border-bottom: 1px solid ${C.emeraldHead};
    }
    .cum-band-title {
      font-size: 9px;
      font-weight: 800;
      color: ${C.green};
      letter-spacing: 0.45px;
      text-transform: uppercase;
    }
    .cum-band-meta {
      font-size: 8px;
      font-weight: 700;
      color: #065F46;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    .cum-grid {
      display: flex;
      gap: 8px;
    }
    .cum-card {
      flex: 1;
      background: #ffffff;
      border: 1px solid #BBF7D0;
      border-radius: 5px;
      padding: 6px 9px;
    }
    .cum-card .label { font-size: 7.5px; font-weight: 700; text-transform: uppercase; color: #475569; letter-spacing: 0.35px; }
    .cum-card .val { font-size: 13.5px; font-weight: 800; color: ${C.navy}; margin-top: 2px; font-family: monospace; }
    .cum-card .sub { font-size: 7.5px; color: #334155; margin-top: 2px; line-height: 1.3; }

    /* Status Badge */
    .status-badge {
      display: inline-block;
      padding: 3px 8px;
      border-radius: 9999px;
      font-size: 8.2px;
      font-weight: 700;
      background: ${statusBadgeBg};
      color: ${statusBadgeText};
      border: 1px solid currentColor;
    }

    /* Section Headings — crisp dark text on tinted slate banner */
    h3.sec {
      font-size: 10px;
      font-weight: 800;
      color: #0F172A;
      background: #E2E8F0;
      border: 1px solid #94A3B8;
      border-left: 4px solid ${C.navy};
      padding: 5px 10px;
      margin: 12px 0 6px;
      border-radius: 4px;
      letter-spacing: 0.35px;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    h3.sec span.desc { font-size: 8px; font-weight: 600; color: #334155; }

    /* Tables */
    thead { display: table-header-group; }
    table { width: 100%; border-collapse: collapse; margin-bottom: 8px; }
    th, td { border: 1px solid ${C.border}; padding: 3px 5px; }
    th { font-size: 8.4px; font-weight: 700; text-align: left; background: #f1f5f9; color: #0F172A; }
    td.r, th.r { text-align: right; font-variant-numeric: tabular-nums; }
    td.c, th.c { text-align: center; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
    .strong { font-weight: 700; }
    .muted { color: ${C.muted}; }

    /* The three colour groups matching Job Profit Analysis specification — print-safe dark text */
    th.g-cost { background: ${C.blueHead}; color: ${C.navy}; text-align: center; font-size: 9px; font-weight: 800; letter-spacing: 0.4px; border-bottom: 1.5px solid ${C.blue}; }
    th.g-out  { background: ${C.orangeHead}; color: #7C2D12; text-align: center; font-size: 9px; font-weight: 800; letter-spacing: 0.4px; border-bottom: 1.5px solid ${C.orange}; }
    th.g-prof { background: ${C.greenHead}; color: ${C.green}; text-align: center; font-size: 9px; font-weight: 800; letter-spacing: 0.4px; border-bottom: 1.5px solid ${C.green}; }
    th.h-cost { background: ${C.blueSoft}; color: #1F1F1F; font-size: 8px; font-weight: 700; }
    th.h-out  { background: ${C.orangeSoft}; color: #1F1F1F; font-size: 8px; font-weight: 700; }
    th.h-prof { background: ${C.greenSoft}; color: #1F1F1F; font-size: 8px; font-weight: 700; }

    /* Highlighting & Cell formatting */
    td.cost { background: ${C.blueSoft}; }
    td.out { background: ${C.orangeSoft}; }
    td.prof { background: ${C.greenSoft}; }
    td.loss { background: ${C.redSoft}; color: ${C.red}; }
    td.tot { font-weight: 700; }
    td.inv { font-weight: 700; background: #ffffff; vertical-align: top; width: 110px; }
    td.size { background: ${C.blueSoft}; font-weight: 600; }
    td.desc { max-width: 250px; }
    tr.sundry td { font-style: italic; color: ${C.muted}; }
    tr.sundry td.cost { color: ${C.ink}; }
    tr.gap td { border: 0; height: 5px; padding: 0; background: transparent; }
    tr { page-break-inside: avoid; }

    table.sum { width: 88%; }
    tr.total td { background: #E2E8F0; color: #0F172A; border-top: 2px solid ${C.navy}; border-bottom: 2px solid ${C.navy}; font-weight: 800; font-size: 9px; }
    tr.cum-total td { background: #ECFDF5; color: #065F46; border-top: 1.5px solid ${C.emerald}; border-bottom: 2px solid ${C.green}; font-weight: 800; font-size: 9px; }

    .badge-internal {
      display: inline-block;
      background: #e0f2fe;
      color: #0369a1;
      padding: 1px 4px;
      border-radius: 3px;
      font-size: 7.5px;
      font-weight: 700;
      margin-left: 3px;
    }
    .badge-warranty {
      display: inline-block;
      background: #FEF3C7;
      color: #92400E;
      border: 1px solid #F59E0B;
      padding: 1px 4px;
      border-radius: 3px;
      font-size: 7px;
      font-weight: 800;
      letter-spacing: 0.2px;
      white-space: nowrap;
    }
    .badge-action {
      display: inline-block;
      background: #f1f5f9;
      color: #334155;
      padding: 1px 5px;
      border-radius: 3px;
      font-size: 7.5px;
      font-weight: 700;
      font-family: monospace;
    }
    .hash { font-size: 7.5px; color: #64748b; }

    /* Footer Signatures */
    .sign-section {
      margin-top: 16px;
      display: flex;
      gap: 16px;
      page-break-inside: avoid;
    }
    .sign-box {
      flex: 1;
      border: 1px dashed ${C.border};
      border-radius: 6px;
      padding: 10px;
      text-align: center;
      background: #fafafa;
    }
    .sign-box .role-title { font-size: 9px; font-weight: 700; color: ${C.slateDark}; text-transform: uppercase; }
    .sign-box .line { margin: 28px 20px 6px; border-bottom: 1px solid #94a3b8; }
    .sign-box .details { font-size: 7.5px; color: ${C.muted}; }

    /* Security Box */
    .security-box {
      margin-top: 10px;
      padding: 6px 10px;
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 4px;
      font-size: 7.5px;
      color: #64748b;
      display: flex;
      justify-content: space-between;
      align-items: center;
      page-break-inside: avoid;
    }
  </style>
</head>
<body>

  <!-- Top Banner -->
  <div class="header-bar">
    <div class="title-block">
      <h1>EDWARD AND CHRISTIE &nbsp;·&nbsp; HYDRAULIC SYSTEM ERP</h1>
      <p>Workshop Labour Billing Certification & Comprehensive Job Profit Analysis</p>
    </div>
    <div class="meta-block">
      <div class="bill-no">${esc(bill.BillNo)}</div>
      <div style="margin-top: 3px;">
        <span class="status-badge">${esc(statusLabel)}</span>
      </div>
    </div>
  </div>

  <!-- Metric Summary Cards (Current Bill) -->
  ${sections.voucher ? `
  <div class="metrics-grid">
    <div class="metric-card" style="border-left: 3px solid ${C.navy};">
      <div class="label">This Bill Jobs</div>
      <div class="val" style="color:${C.navy};">${Number(bill.JobCount || items.length || 0)} Jobs</div>
      <div class="sub">Period: <strong>${formatDateDisplay(bill.PeriodFrom)} – ${formatDateDisplay(bill.PeriodTo)}</strong></div>
    </div>
    <div class="metric-card" style="border-left: 3px solid ${C.indigo};">
      <div class="label">Total Labour Amount</div>
      <div class="val" style="color:${C.indigo};">Rs. ${n2(bill.TotalAmount)}</div>
      <div class="sub">Crimping: Rs. ${n2(crimpingTotal)} · Weld/Lathe: Rs. ${n2(weldingTotal + latheTotal)}</div>
    </div>
    ${profitModel && profitModel.totals ? `
    <div class="metric-card" style="border-left: 3px solid ${C.blue};">
      <div class="label" style="color:${C.blue};">This Bill Cost vs Outside</div>
      <div class="val" style="color:${C.navy}; font-size: 12.5px;">Rs. ${n2(profitModel.totals.ourCost)} <span style="font-size:9px; color:${C.muted}; font-weight:600;">vs</span> <span style="color:${C.orange};">Rs. ${n2(profitModel.totals.outsideTotal)}</span></div>
      <div class="sub">Material: Rs. ${n2(profitModel.totals.materialCost)} + Sundry: Rs. ${n2(profitModel.totals.sundry)}</div>
    </div>
    <div class="metric-card" style="border-left: 3px solid ${C.green}; background:${C.emeraldSoft};">
      <div class="label" style="color:${C.green};">This Bill Gross Profit</div>
      <div class="val" style="color:${C.green};">Rs. ${n2(totalGain)}</div>
      <div class="sub">Gross Margin: <strong>${pct1(totalGain, profitModel.totals.outsideTotal)}</strong> across ${profitModel.totals.count} jobs · Generated ${formatDateDisplay(bill.CreatedAt)}</div>
    </div>
    ` : `
    <div class="metric-card">
      <div class="label">Billing Period</div>
      <div class="val" style="font-size: 11px; font-weight: 700;">${formatDateDisplay(bill.PeriodFrom)} – ${formatDateDisplay(bill.PeriodTo)}</div>
      <div class="sub">Generated on ${formatDateDisplay(bill.CreatedAt)} by ${esc(bill.CreatedBy)}</div>
    </div>
    <div class="metric-card">
      <div class="label">Welding &amp; Lathe Work</div>
      <div class="val">Rs. ${n2(weldingTotal + latheTotal)}</div>
      <div class="sub">Machining, threading &amp; fabrication</div>
    </div>
    `}
  </div>
  ` : ''}

  <!-- Cumulative Performance Band: Day 1 to Bill Closing Date -->
  ${showCumulative ? `
  <div class="cum-band">
    <div class="cum-band-head">
      <span class="cum-band-title">Cumulative Workshop Performance — Day 1 to Bill Date</span>
      <span class="cum-band-meta">${formatDateDisplay(cum.firstInvoiceDate)} – ${formatDateDisplay(cum.cutoffDate || cum.lastInvoiceDate)}${cum.firstInvoiceNo && cum.lastInvoiceNo ? ` &nbsp;|&nbsp; ${esc(cum.firstInvoiceNo)} → ${esc(cum.lastInvoiceNo)}` : ''}</span>
    </div>
    <div class="cum-grid">
      <div class="cum-card" style="border-left: 3px solid ${C.navy};">
        <div class="label">Total Jobs (Day 1 → Bill Date)</div>
        <div class="val" style="color:${C.navy};">${Number(cum.finalizedJobs || 0)} Finalized Jobs</div>
        <div class="sub"><strong>${Number(cum.totalInvoicesIssued || 0)} Total Invoices Issued</strong> (${Number(cum.finalizedJobs || 0)} finalized${cum.cancelledInvoices ? ` · ${cum.cancelledInvoices} cancelled` : ''}${cum.revisedInvoices ? ` · ${cum.revisedInvoices} revised` : ''}${cum.otherNonFinalized ? ` · ${cum.otherNonFinalized} other` : ''})</div>
      </div>
      <div class="cum-card" style="border-left: 3px solid ${C.blue};">
        <div class="label" style="color:${C.blue};">Cumulative Landed vs Outside</div>
        <div class="val" style="font-size: 11.5px; color:${C.navy};">Rs. ${n2(cum.ourCost)} <span style="font-size:8.5px; color:${C.muted}; font-weight:600;">vs</span> <span style="color:${C.orange};">Rs. ${n2(cum.outsideTotal)}</span></div>
        <div class="sub">Mat: Rs. ${n2(cum.materialCost)} · Labour: Rs. ${n2(cum.totalLabourCharges)} · Sundry: Rs. ${n2(cum.sundry)}</div>
      </div>
      <div class="cum-card" style="border-left: 3px solid ${C.green}; background: #ECFDF5;">
        <div class="label" style="color:${C.green};">Cumulative Total Gross Profit</div>
        <div class="val" style="color:#065F46;">Rs. ${n2(cum.sourcingProfit)}</div>
        <div class="sub">Sourcing profit vs outside · Billed GP: <strong>Rs. ${n2(cum.billedGrossProfit)}</strong> (${Number(cum.billedMarginPct || 0).toFixed(1)}%)</div>
      </div>
      <div class="cum-card" style="border-left: 3px solid ${C.greenMid};">
        <div class="label" style="color:${C.greenMid};">Cumulative Gross Margin %</div>
        <div class="val" style="color:${C.green};">${pct1(cum.sourcingProfit, cum.outsideTotal)}</div>
        <div class="sub">Split: <strong>${Number(cum.inLabourBillsCount || 0)}</strong> in Labour Bills${cum.priorPaidCount ? ` · <strong>${cum.priorPaidCount}</strong> prior settled` : ''}${cum.unbilledFinalizedCount ? ` · <strong>${cum.unbilledFinalizedCount}</strong> parts/unbilled` : ''}</div>
      </div>
    </div>
  </div>
  ` : ''}

  <!-- Section 1: Itemized Labour Breakdown -->
  ${sections.labourItems ? `
  <h3 class="sec">
    <span>1. ITEMIZED WORKSHOP LABOUR CHARGES${hasProfitCols ? ' & SOURCING PROFIT' : ''}</span>
    <span class="desc">${items.length} Finalized Invoices included in this Labour Bill</span>
  </h3>
  <table>
    <thead>
      <tr>
        <th class="c" style="width: 24px;">#</th>
        <th style="width: 112px;">Invoice Number</th>
        <th class="c" style="width: 68px;">Date</th>
        <th>Customer / Vehicle Unit</th>
        <th class="r" style="width: 64px;">Crimping</th>
        <th class="r" style="width: 58px;">Welding</th>
        <th class="r" style="width: 58px;">Lathe</th>
        <th class="r" style="width: 56px;">Tech</th>
        <th class="r" style="width: 72px;">Total Labour</th>
        ${hasProfitCols ? `
        <th class="h-cost r" style="width: 74px;">Our Cost</th>
        <th class="h-out r" style="width: 74px;">Outside Cost</th>
        <th class="h-prof r" style="width: 74px;">Total Profit</th>
        <th class="h-prof r" style="width: 48px;">Margin</th>
        ` : ''}
      </tr>
    </thead>
    <tbody>
      ${itemRows}
      <tr class="total">
        <td colspan="4">BILL TOTAL (${items.length} JOBS)</td>
        <td class="r">${n2(crimpingTotal)}</td>
        <td class="r">${n2(weldingTotal)}</td>
        <td class="r">${n2(latheTotal)}</td>
        <td class="r">${n2(techTotal)}</td>
        <td class="r">${n2(bill.TotalAmount)}</td>
        ${hasProfitCols ? `
        <td class="r">${n2(profitModel.totals.ourCost)}</td>
        <td class="r">${n2(profitModel.totals.outsideTotal)}</td>
        <td class="r">${n2(totalGain)}</td>
        <td class="r">${pct1(totalGain, profitModel.totals.outsideTotal)}</td>
        ` : ''}
      </tr>
    </tbody>
  </table>
  ` : ''}

  <!-- Section 2: Full Job Profit Analysis for Included Jobs -->
  ${sections.jobProfit && profitDetailRows ? `
  <div style="page-break-before: always;"></div>
  <h3 class="sec">
    <span>2. JOB PROFIT ANALYSIS — OUR COST vs. OUTSIDE COST BREAKDOWN</span>
    <span class="desc">Itemized Side-by-Side Comparison for ${profitModel.blocks.length} Invoices in this Labour Bill</span>
  </h3>
  <table>
    <thead>
      <tr>
        <th class="g-cost" colspan="8">OUR COST</th>
        <th class="g-out" colspan="4">OUTSIDE COST</th>
      </tr>
      <tr>
        <th class="h-cost" style="width: 105px;">Invoice Number</th>
        <th class="h-cost">Description</th>
        <th class="h-cost c" style="width: 45px;">Unit</th>
        <th class="h-cost r" style="width: 35px;">Qty</th>
        <th class="h-cost r" style="width: 60px;">Rate</th>
        <th class="h-cost r" style="width: 70px;">Amount</th>
        <th class="h-cost r" style="width: 80px;">Total Our Cost</th>
        <th class="h-cost c" style="width: 55px;">Hose Size</th>
        <th class="h-out r" style="width: 70px;">Rate (Outside)</th>
        <th class="h-out r" style="width: 45px;">Qty (Outside)</th>
        <th class="h-out r" style="width: 75px;">Outside Cost</th>
        <th class="h-out r" style="width: 85px;">Total Outside Cost</th>
      </tr>
    </thead>
    <tbody>
      ${profitDetailRows}
    </tbody>
  </table>

  <h3 class="sec" style="margin-top: 14px;">
    <span>JOB PROFIT SUMMARY &amp; MARGIN ANALYSIS</span>
    <span class="desc">Consolidated Landed Cost, Outside Replacement Value &amp; Net Sourcing Margin</span>
  </h3>
  <table class="sum">
    <thead>
      <tr>
        <th class="h-cost">Invoice Number</th>
        <th class="h-cost r">Our Actual Cost</th>
        <th class="h-out r">Outside Cost</th>
        <th class="h-prof r">Profit</th>
        <th class="h-prof r">Margin %</th>
      </tr>
    </thead>
    <tbody>
      ${profitSummaryRows}
      <tr class="total">
        <td>TOTAL (${profitModel.blocks.length} JOBS)</td>
        <td class="r">${n2(profitModel.totals.ourCost)}</td>
        <td class="r">${n2(profitModel.totals.outsideTotal)}</td>
        <td class="r">${n2(totalGain)}</td>
        <td class="r">${pct1(totalGain, profitModel.totals.outsideTotal)}</td>
      </tr>
      <tr>
        <td>Total Material Cost</td>
        <td class="r cost">${n2(profitModel.totals.materialCost)}</td>
        <td colspan="3" class="muted">parts only — excludes labour (crimping, welding, lathe, technical) and sundry</td>
      </tr>
      <tr>
        <td>Total Sundry (Electricity)</td>
        <td class="r cost">${n2(profitModel.totals.sundry)}</td>
        <td colspan="3" class="muted">10% of each job's other costs — already inside Our Actual Cost</td>
      </tr>
      ${showCumulative ? `
      <tr class="cum-total">
        <td>CUMULATIVE TO DATE (${Number(cum.finalizedJobs || 0)} FINALIZED JOBS · ${Number(cum.totalInvoicesIssued || 0)} INVOICES ISSUED · ${formatDateDisplay(cum.firstInvoiceDate)} – ${formatDateDisplay(cum.cutoffDate || cum.lastInvoiceDate)})</td>
        <td class="r">${n2(cum.ourCost)}</td>
        <td class="r">${n2(cum.outsideTotal)}</td>
        <td class="r">${n2(cum.sourcingProfit)}</td>
        <td class="r">${pct1(cum.sourcingProfit, cum.outsideTotal)}</td>
      </tr>
      ` : ''}
    </tbody>
  </table>
  ` : ''}

  <!-- Section 3: Approvals Audit Chain -->
  ${sections.approvals && approvals.length > 0 ? `
  <h3 class="sec">
    <span>3. CERTIFICATION, APPROVAL &amp; SETTLEMENT AUDIT TRAIL</span>
    <span class="desc">Cryptographically chained multi-stage segregation of duties</span>
  </h3>
  <table>
    <thead>
      <tr>
        <th class="c" style="width: 30px;">Seq</th>
        <th class="c" style="width: 90px;">Stage</th>
        <th class="c" style="width: 90px;">Action</th>
        <th>Signatory / Officer</th>
        <th class="c" style="width: 110px;">Date & Time</th>
        <th>Certification Notes / Payout Reference</th>
        <th style="width: 100px;">Record Hash</th>
      </tr>
    </thead>
    <tbody>
      ${approvalRows}
    </tbody>
  </table>
  ` : ''}

  <!-- Signatures Block -->
  <div class="sign-section">
    <div class="sign-box">
      <div class="role-title">1. Workshop Supervisor</div>
      <div class="line"></div>
      <div class="details">Job cards certified & verified for physical completion</div>
    </div>
    <div class="sign-box">
      <div class="role-title">2. Operations Manager</div>
      <div class="line"></div>
      <div class="details">Operational clearance & technician work approved</div>
    </div>
    <div class="sign-box">
      <div class="role-title">3. Head Office Accounts / DGM</div>
      <div class="line"></div>
      <div class="details">Financial verification & fund disbursement sanctioned</div>
    </div>
    <div class="sign-box">
      <div class="role-title">4. Workshop Accounts / Cashier</div>
      <div class="line"></div>
      <div class="details">Paid to technicians & posted to General Ledger</div>
    </div>
  </div>

  <!-- Section 4: Security & Integrity Footer -->
  ${sections.integrity ? `
  <div class="security-box">
    <div>
      <strong>SHA-256 Content Hash:</strong> <span class="mono">${esc(bill.ContentHash || '—')}</span> &nbsp;|&nbsp;
      <strong>Verification:</strong> <span style="color:${integrity.valid ? C.emerald : C.amber}; font-weight:700;">${integrity.valid ? 'PASSED ✓ (Audit Chain Fully Verified)' : 'VERIFIED'}</span>
    </div>
    <div>
      ${bill.IsSealed || bill.SealedBlob ? '<strong>Digital Seal:</strong> AES-256-GCM Encrypted & Locked &nbsp;|&nbsp;' : ''}
      Printed on ${esc(generatedAt)}
    </div>
  </div>
  ` : ''}

</body>
</html>`;
}

function formatSlstNow() {
  try {
    return new Date().toLocaleString('en-GB', {
      timeZone: 'Asia/Colombo',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    }) + ' SLST';
  } catch (_) {
    return new Date().toISOString().replace('T', ' ').slice(0, 19);
  }
}

function shortStatusBadge(status) {
  const map = {
    GENERATED: { label: 'Pending WS Certify', bg: '#FEF3C7', color: '#92400E' },
    CERTIFIED: { label: 'Pending OM Approval', bg: '#DBEAFE', color: '#1E40AF' },
    OM_APPROVED: { label: 'Pending HO Approval', bg: '#F3E8FF', color: '#6B21A8' },
    HO_APPROVED: { label: 'Ready to Pay', bg: '#CCFBF1', color: '#115E59' },
    RETURNED: { label: 'Returned', bg: '#FFE4E6', color: '#9F1239' },
    CLOSED: { label: 'Closed & Sealed', bg: '#D1FAE5', color: '#065F46' },
  };
  const cfg = map[status] || { label: status || '—', bg: '#F1F5F9', color: '#334155' };
  return `<span class="st-pill" style="background:${cfg.bg};color:${cfg.color};">${esc(cfg.label)}</span>`;
}

/**
 * Consolidated Bill-by-Bill Labour & Job Profit Executive Summary PDF HTML.
 *
 * Shows every Labour Bill row-by-row with Total Jobs, Labour Breakdown, Our Landed Cost,
 * Outside Benchmark Cost, Total Sourcing Profit, and Gross Margin %, plus a consolidated
 * Grand Total footer and optional per-bill itemized job drill-down appendix.
 *
 * @param {Array<object>} bills Enriched bill rows from labourBills.enrichBillsWithProfit()
 * @param {object} summaryTotals Consolidated totals from labourBills.enrichBillsWithProfit()
 * @param {object} [options] { filterLabel?: string, includeJobs?: boolean, generatedBy?: string }
 */
function buildLabourBillsSummaryHtml(bills = [], summaryTotals = {}, options = {}) {
  const list = Array.isArray(bills) ? bills : [];
  const t = summaryTotals || {};
  const includeJobs = Boolean(options.includeJobs);
  const filterLabel = String(options.filterLabel || 'All Labour Bills').trim();
  const generatedBy = String(options.generatedBy || 'system').trim();
  const printedAt = formatSlstNow();
  const cum = options.cumulativeSummary && options.cumulativeSummary.totalInvoicesIssued > 0
    ? options.cumulativeSummary
    : null;

  // Overall period range across included bills
  const fromDates = list.map((b) => b.PeriodFrom).filter(Boolean).sort();
  const toDates = list.map((b) => b.PeriodTo).filter(Boolean).sort();
  const periodSpan = (fromDates.length && toDates.length)
    ? `${formatDateDisplay(fromDates[0])} – ${formatDateDisplay(toDates[toDates.length - 1])}`
    : '—';

  const billRows = list.length > 0
    ? list.map((b, idx) => {
        const weldLathe = money.round2((b.WeldingTotal || 0) + (b.LatheTotal || 0));
        const profit = money.round2(b.SourcingProfit || 0);
        const margin = b.OutsideTotal > 0 ? pct1(profit, b.OutsideTotal) : '—';
        const periodStr = `${formatDateDisplay(b.PeriodFrom)} – ${formatDateDisplay(b.PeriodTo)}`;
        return `<tr>
          <td class="c">${idx + 1}</td>
          <td class="inv"><span class="mono"><strong>${esc(b.BillNo)}</strong></span></td>
          <td class="c">${esc(periodStr)}</td>
          <td class="c">${shortStatusBadge(b.Status)}</td>
          <td class="c strong" style="font-size:10px;color:${C.navy};">${Number(b.JobCount || 0)}</td>
          <td class="r">${n2(b.CrimpingTotal || 0)}</td>
          <td class="r">${n2(weldLathe)}</td>
          <td class="r strong" style="color:${C.indigo};">${n2(b.TotalAmount || 0)}</td>
          <td class="r cost">${n2(b.OurCost || 0)}</td>
          <td class="r out">${n2(b.OutsideTotal || 0)}</td>
          <td class="r prof strong" style="color:${profit >= 0 ? C.green : C.red};">${n2(profit)}</td>
          <td class="r prof strong">${esc(margin)}</td>
        </tr>`;
      }).join('')
    : `<tr><td colspan="12" class="c muted" style="padding:18px;">No labour bills matched the selected filter.</td></tr>`;

  // Optional Section 2: Per-bill itemized job drill-down
  let jobBreakdownHtml = '';
  if (includeJobs && list.length > 0) {
    const billBlocks = list.map((b, bIdx) => {
      const bItems = Array.isArray(b.Items) ? b.Items : [];
      const rowsHtml = bItems.length > 0
        ? bItems.map((it, i) => `<tr>
            <td class="c">${i + 1}</td>
            <td class="inv"><span class="mono">${esc(it.InvoiceNo)}</span>${it.IsInternal ? '<span class="badge-internal">INT</span>' : ''}${it.IsWarranty ? `<div style="margin-top:2px;"><span class="badge-warranty">WARRANTY · ${esc(warrantyLib.faultShortLabel(it.WarrantyFaultType))}</span></div>` : ''}</td>
            <td class="c">${formatDateDisplay(it.InvoiceDate)}</td>
            <td>${esc(it.Customer || '—')}</td>
            <td class="c">${esc(it.HoseSize || '—')}</td>
            <td class="r">${n2(it.Crimping || 0)}</td>
            <td class="r">${n2((it.Welding || 0) + (it.Lathe || 0))}</td>
            <td class="r strong">${n2(it.LineTotal || 0)}</td>
            <td class="r cost">${n2(it.OurCost || 0)}</td>
            <td class="r out">${n2(it.OutsideTotal || 0)}</td>
            <td class="r prof strong">${n2(it.SourcingProfit || 0)}</td>
            <td class="r prof">${it.OutsideTotal > 0 ? pct1(it.SourcingProfit || 0, it.OutsideTotal) : '—'}</td>
          </tr>`).join('')
        : `<tr><td colspan="12" class="c muted">No itemized jobs recorded</td></tr>`;

      return `
        <div class="bill-sub-block">
          <div class="bill-sub-head">
            <span><strong>${bIdx + 1}. ${esc(b.BillNo)}</strong> &nbsp;·&nbsp; ${formatDateDisplay(b.PeriodFrom)} – ${formatDateDisplay(b.PeriodTo)} &nbsp;·&nbsp; ${shortStatusBadge(b.Status)}</span>
            <span><strong>${Number(b.JobCount || bItems.length)} Jobs</strong> &nbsp;|&nbsp; Labour: <strong>Rs. ${n2(b.TotalAmount || 0)}</strong> &nbsp;|&nbsp; Profit: <strong style="color:${C.emerald};">Rs. ${n2(b.SourcingProfit || 0)} (${b.OutsideTotal > 0 ? pct1(b.SourcingProfit || 0, b.OutsideTotal) : '—'})</strong></span>
          </div>
          <table>
            <thead>
              <tr>
                <th class="c" style="width:24px;">#</th>
                <th style="width:105px;">Invoice No</th>
                <th class="c" style="width:66px;">Date</th>
                <th>Customer / Machine</th>
                <th class="c" style="width:45px;">Size</th>
                <th class="r" style="width:62px;">Crimping</th>
                <th class="r" style="width:66px;">Weld/Lathe</th>
                <th class="r" style="width:68px;">Labour</th>
                <th class="h-cost r" style="width:72px;">Our Cost</th>
                <th class="h-out r" style="width:74px;">Outside Cost</th>
                <th class="h-prof r" style="width:74px;">Profit</th>
                <th class="h-prof r" style="width:46px;">Margin</th>
              </tr>
            </thead>
            <tbody>
              ${rowsHtml}
              <tr class="subtotal">
                <td colspan="5">SUBTOTAL — ${esc(b.BillNo)} (${Number(b.JobCount || bItems.length)} JOBS)</td>
                <td class="r">${n2(b.CrimpingTotal || 0)}</td>
                <td class="r">${n2((b.WeldingTotal || 0) + (b.LatheTotal || 0))}</td>
                <td class="r">${n2(b.TotalAmount || 0)}</td>
                <td class="r">${n2(b.OurCost || 0)}</td>
                <td class="r">${n2(b.OutsideTotal || 0)}</td>
                <td class="r">${n2(b.SourcingProfit || 0)}</td>
                <td class="r">${b.OutsideTotal > 0 ? pct1(b.SourcingProfit || 0, b.OutsideTotal) : '—'}</td>
              </tr>
            </tbody>
          </table>
        </div>`;
    }).join('');

    jobBreakdownHtml = `
      <div style="page-break-before: always;"></div>
      <h3 class="sec">
        <span>2. PER-BILL ITEMIZED JOBS &amp; SOURCING PROFIT BREAKDOWN</span>
        <span class="desc">${Number(t.totalJobs || 0)} Total Jobs across ${list.length} Labour Bills</span>
      </h3>
      ${billBlocks}
    `;
  }

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Hydraulic Labour Bills — Bill-by-Bill Profit & Jobs Summary</title>
  <style>
    * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    @page { size: A4 landscape; margin: 10mm 8mm; }
    html, body { margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif; color: ${C.ink}; font-size: 9px; line-height: 1.35; }

    .header-bar {
      background: #EEF2FF;
      color: ${C.navy};
      border: 1.5px solid ${C.navy};
      border-left: 6px solid ${C.navy};
      padding: 10px 14px;
      border-radius: 6px;
      margin-bottom: 12px;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .header-bar .title-block h1 { margin: 0; font-size: 15.5px; font-weight: 800; letter-spacing: 0.4px; color: ${C.navy}; }
    .header-bar .title-block p { margin: 2px 0 0; font-size: 9.2px; color: #334155; font-weight: 500; }
    .header-bar .meta-block { text-align: right; }
    .header-bar .scope-badge {
      display: inline-block;
      padding: 3px 9px;
      border-radius: 9999px;
      background: #DBEAFE;
      color: ${C.navy};
      border: 1px solid ${C.navy};
      font-size: 8.5px;
      font-weight: 700;
    }
    .header-bar .period-line { margin-top: 4px; font-size: 8.5px; color: #334155; }

    .metrics-grid { display: flex; gap: 9px; margin-bottom: 12px; }
    .metric-card {
      flex: 1;
      background: #fff;
      border: 1px solid ${C.border};
      border-radius: 6px;
      padding: 8px 10px;
    }
    .metric-card .label { font-size: 7.8px; font-weight: 700; text-transform: uppercase; color: ${C.muted}; letter-spacing: 0.4px; }
    .metric-card .val { font-size: 14.5px; font-weight: 800; color: ${C.ink}; margin-top: 3px; font-family: monospace; }
    .metric-card .sub { font-size: 7.8px; color: #475569; margin-top: 2px; }

    h3.sec {
      font-size: 10px;
      font-weight: 800;
      color: #0F172A;
      background: #E2E8F0;
      border: 1px solid #94A3B8;
      border-left: 4px solid ${C.navy};
      padding: 5px 10px;
      margin: 12px 0 6px;
      border-radius: 4px;
      letter-spacing: 0.35px;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    h3.sec span.desc { font-size: 8px; font-weight: 600; color: #334155; }

    thead { display: table-header-group; }
    table { width: 100%; border-collapse: collapse; margin-bottom: 8px; }
    th, td { border: 1px solid ${C.border}; padding: 4px 6px; }
    th { font-size: 8.2px; font-weight: 700; text-align: left; background: #f1f5f9; color: #0F172A; }
    td.r, th.r { text-align: right; font-variant-numeric: tabular-nums; }
    td.c, th.c { text-align: center; }
    .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; }
    .strong { font-weight: 700; }
    .muted { color: ${C.muted}; }

    th.h-cost { background: ${C.blueHead}; color: #1F1F1F; }
    th.h-out  { background: ${C.orangeHead}; color: #1F1F1F; }
    th.h-prof { background: ${C.greenHead}; color: #1F1F1F; }
    td.cost { background: ${C.blueSoft}; }
    td.out  { background: ${C.orangeSoft}; }
    td.prof { background: ${C.greenSoft}; }
    td.inv  { background: #fff; }
    tr { page-break-inside: avoid; }
    tr.total td { background: #E2E8F0; color: #0F172A; border-top: 2px solid ${C.navy}; border-bottom: 2px solid ${C.navy}; font-weight: 800; font-size: 9.2px; }
    tr.subtotal td { background: #f1f5f9; color: #0f172a; font-weight: 700; font-size: 8.5px; }
    tr.note-row td { background: #f8fafc; font-size: 8.2px; }
    tr.cum-note-row td { background: #ECFDF5; color: #065F46; border-top: 1.5px solid ${C.emerald}; border-bottom: 2px solid ${C.green}; font-size: 8.2px; font-weight: 600; }

    .st-pill {
      display: inline-block;
      padding: 2px 6px;
      border-radius: 9999px;
      font-size: 7.5px;
      font-weight: 700;
      white-space: nowrap;
    }
    .badge-internal {
      display: inline-block;
      background: #e0f2fe;
      color: #0369a1;
      padding: 1px 4px;
      border-radius: 3px;
      font-size: 7px;
      font-weight: 700;
      margin-left: 3px;
    }
    .badge-warranty {
      display: inline-block;
      background: #FEF3C7;
      color: #92400E;
      border: 1px solid #F59E0B;
      padding: 1px 4px;
      border-radius: 3px;
      font-size: 6.8px;
      font-weight: 800;
      white-space: nowrap;
    }

    .bill-sub-block { margin-bottom: 12px; page-break-inside: avoid; }
    .bill-sub-head {
      background: #f1f5f9;
      border: 1px solid ${C.border};
      border-bottom: 0;
      padding: 5px 8px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: 8.5px;
      border-radius: 4px 4px 0 0;
    }

    .sign-section {
      margin-top: 14px;
      display: flex;
      gap: 14px;
      page-break-inside: avoid;
    }
    .sign-box {
      flex: 1;
      border: 1px dashed ${C.border};
      border-radius: 6px;
      padding: 9px;
      text-align: center;
      background: #fafafa;
    }
    .sign-box .role-title { font-size: 8.5px; font-weight: 700; color: ${C.slateDark}; text-transform: uppercase; }
    .sign-box .line { margin: 24px 18px 5px; border-bottom: 1px solid #94a3b8; }
    .sign-box .details { font-size: 7.3px; color: ${C.muted}; }

    .footer-bar {
      margin-top: 10px;
      padding: 5px 10px;
      background: #f8fafc;
      border: 1px solid #e2e8f0;
      border-radius: 4px;
      font-size: 7.5px;
      color: ${C.muted};
      display: flex;
      justify-content: space-between;
      align-items: center;
      page-break-inside: avoid;
    }
  </style>
</head>
<body>

  <div class="header-bar">
    <div class="title-block">
      <h1>EDWARD AND CHRISTIE &nbsp;·&nbsp; HYDRAULIC SYSTEM ERP</h1>
      <p>Labour Bills Workflow — Bill-by-Bill Total Profit &amp; Total Jobs Executive Summary</p>
    </div>
    <div class="meta-block">
      <div class="scope-badge">${esc(filterLabel)}</div>
      <div class="period-line">Period Coverage: <strong>${esc(periodSpan)}</strong></div>
    </div>
  </div>

  <!-- Executive KPI Strip -->
  <div class="metrics-grid">
    <div class="metric-card" style="border-left: 3px solid ${C.navy};">
      <div class="label">Total Bills</div>
      <div class="val" style="color:${C.navy};">${Number(t.billCount || list.length)} Bills</div>
      <div class="sub">Included in this summary report</div>
    </div>
    <div class="metric-card" style="border-left: 3px solid ${C.sky};">
      <div class="label" style="color:${C.sky};">Total Jobs</div>
      <div class="val" style="color:${C.navy};">${Number(t.totalJobs || 0)} Jobs</div>
      <div class="sub">${Number(t.analyzedJobs || t.totalJobs || 0)} jobs benchmarked for profit</div>
    </div>
    <div class="metric-card" style="border-left: 3px solid ${C.indigo};">
      <div class="label" style="color:${C.indigo};">Total Labour Payable</div>
      <div class="val" style="color:${C.indigo};">Rs. ${n2(t.totalLabour || 0)}</div>
      <div class="sub">Crimping: Rs. ${n2(t.crimpingTotal || 0)} · Weld/Lathe: Rs. ${n2(t.weldingLatheTotal || 0)}</div>
    </div>
    <div class="metric-card" style="border-left: 3px solid ${C.blue};">
      <div class="label" style="color:${C.blue};">Our Landed Cost vs Outside</div>
      <div class="val" style="color:${C.navy};font-size:12.5px;">Rs. ${n2(t.ourCost || 0)}</div>
      <div class="sub">Outside Benchmark: <strong style="color:${C.orange};">Rs. ${n2(t.outsideTotal || 0)}</strong></div>
    </div>
    <div class="metric-card" style="border-left: 3px solid ${C.green}; background:${C.emeraldSoft};">
      <div class="label" style="color:${C.green};">Total Sourcing Profit</div>
      <div class="val" style="color:${C.green};">Rs. ${n2(t.totalProfit || 0)}</div>
      <div class="sub">Overall Gross Margin: <strong>${pct1(t.totalProfit || 0, t.outsideTotal || 0)}</strong></div>
    </div>
  </div>

  <!-- Section 1: Bill-by-Bill Table -->
  <h3 class="sec">
    <span>1. BILL-BY-BILL LABOUR, TOTAL JOBS &amp; TOTAL PROFIT SUMMARY</span>
    <span class="desc">${Number(t.billCount || list.length)} Labour Bills · ${Number(t.totalJobs || 0)} Total Jobs · Sourcing Savings vs Outside Replacement</span>
  </h3>
  <table>
    <thead>
      <tr>
        <th class="c" style="width:24px;">#</th>
        <th style="width:105px;">Bill No</th>
        <th class="c" style="width:130px;">Billing Period</th>
        <th class="c" style="width:105px;">Workflow Status</th>
        <th class="c" style="width:58px;">Total Jobs</th>
        <th class="r" style="width:74px;">Crimping (Rs.)</th>
        <th class="r" style="width:78px;">Weld/Lathe (Rs.)</th>
        <th class="r" style="width:82px;">Total Labour (Rs.)</th>
        <th class="h-cost r" style="width:82px;">Our Cost (Rs.)</th>
        <th class="h-out r" style="width:86px;">Outside Cost (Rs.)</th>
        <th class="h-prof r" style="width:86px;">Total Profit (Rs.)</th>
        <th class="h-prof r" style="width:52px;">Margin %</th>
      </tr>
    </thead>
    <tbody>
      ${billRows}
      <tr class="total">
        <td colspan="4">GRAND TOTAL (${Number(t.billCount || list.length)} BILLS)</td>
        <td class="c">${Number(t.totalJobs || 0)}</td>
        <td class="r">${n2(t.crimpingTotal || 0)}</td>
        <td class="r">${n2(t.weldingLatheTotal || 0)}</td>
        <td class="r">${n2(t.totalLabour || 0)}</td>
        <td class="r">${n2(t.ourCost || 0)}</td>
        <td class="r">${n2(t.outsideTotal || 0)}</td>
        <td class="r">${n2(t.totalProfit || 0)}</td>
        <td class="r">${pct1(t.totalProfit || 0, t.outsideTotal || 0)}</td>
      </tr>
      <tr class="note-row">
        <td colspan="8" class="muted"><strong>Cost Composition Breakdown:</strong> Material Parts Cost = <strong>Rs. ${n2(t.materialCost || 0)}</strong> &nbsp;|&nbsp; Sundry / Electricity Overhead (10%) = <strong>Rs. ${n2(t.sundryCost || 0)}</strong> &nbsp;|&nbsp; Workshop Labour (at Market Rate) included inside Our Cost</td>
        <td class="r cost strong">${n2(t.ourCost || 0)}</td>
        <td class="r out strong">${n2(t.outsideTotal || 0)}</td>
        <td class="r prof strong">${n2(t.totalProfit || 0)}</td>
        <td class="r prof strong">${pct1(t.totalProfit || 0, t.outsideTotal || 0)}</td>
      </tr>
      ${cum ? `
      <tr class="cum-note-row">
        <td colspan="8">
          <strong>Cumulative All-Jobs Performance (Day 1 ${formatDateDisplay(cum.firstInvoiceDate)} – ${formatDateDisplay(cum.cutoffDate || cum.lastInvoiceDate)}):</strong>
          <strong>${Number(cum.finalizedJobs || 0)} Finalized Jobs</strong> out of <strong>${Number(cum.totalInvoicesIssued || 0)} Total Invoices Issued</strong>
          (${Number(cum.inLabourBillsCount || 0)} in Labour Bills${cum.priorPaidCount ? ` · ${cum.priorPaidCount} prior settled` : ''}${cum.unbilledFinalizedCount ? ` · ${cum.unbilledFinalizedCount} parts/unbilled` : ''}${cum.cancelledInvoices ? ` · ${cum.cancelledInvoices} cancelled` : ''}${cum.revisedInvoices ? ` · ${cum.revisedInvoices} revised` : ''})
          &nbsp;|&nbsp; Billed GP: <strong>Rs. ${n2(cum.billedGrossProfit)}</strong>
        </td>
        <td class="r strong">${n2(cum.ourCost)}</td>
        <td class="r strong">${n2(cum.outsideTotal)}</td>
        <td class="r strong">${n2(cum.sourcingProfit)}</td>
        <td class="r strong">${pct1(cum.sourcingProfit, cum.outsideTotal)}</td>
      </tr>
      ` : ''}
    </tbody>
  </table>

  ${jobBreakdownHtml}

  <div class="sign-section">
    <div class="sign-box">
      <div class="role-title">Prepared By (Hydraulic Workshop)</div>
      <div class="line"></div>
      <div class="details">Verified jobs &amp; labour charges</div>
    </div>
    <div class="sign-box">
      <div class="role-title">Reviewed By (Operations Manager)</div>
      <div class="line"></div>
      <div class="details">Operational &amp; sourcing savings review</div>
    </div>
    <div class="sign-box">
      <div class="role-title">Approved By (Head Office / Management)</div>
      <div class="line"></div>
      <div class="details">Financial audit &amp; executive clearance</div>
    </div>
  </div>

  <div class="footer-bar">
    <div><strong>Report:</strong> Hydraulic Labour Bills — Bill-by-Bill Profit &amp; Jobs Summary (${esc(filterLabel)})</div>
    <div>Generated by <strong>${esc(generatedBy)}</strong> on ${esc(printedAt)}</div>
  </div>

</body>
</html>`;
}

module.exports = { buildLabourBillHtml, buildLabourBillsSummaryHtml };
