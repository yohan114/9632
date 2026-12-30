'use strict';

// Reports & Analytics Router (PostgreSQL 16+).

const express = require('express');
const { requireAuth, requireCap, hasCap } = require('../lib/auth');
const { asyncHandler, toInt } = require('../lib/http');
const config = require('../config');
const intelligence = require('../lib/intelligence');
const { sendXlsx } = require('../lib/export');
const scope = require('../lib/scope');
const audit = require('../lib/audit');
const permissions = require('../lib/permissions');
const delayReport = require('../lib/request_delay_report');
const reportsRepo = require('../db/repos/reportsRepo');
const reportsExtrasPg = require('../db/repos/reportsExtrasPostgres');

const { requireModule, requireView } = permissions;

const router = express.Router();
router.use(requireAuth);

const MONTHS = ['', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MONTH_RE = /^\d{4}-\d{2}$/;
const MDATE = /^\d{4}-\d{2}-\d{2}$/;

const COST_COLS = [
  { header: 'Labour', key: 'labour' }, { header: 'Material', key: 'material' },
  { header: 'Oil', key: 'oil' }, { header: 'General', key: 'general' },
  { header: 'External', key: 'external' }, { header: 'Other/Recorded', key: 'other' },
  { header: 'Total', key: 'total' },
];

const MONTHLY_SHEETS = [
  'fuel', 'other', 'salary', 'daily_outside', 'pending', 'settings',
  'mechanic_override', 'adj_service', 'adj_battery', 'adj_tyre', 'adj_oils', 'adj_general',
];

const KINDS = ['pending_parts', 'job_summary', 'pending_price', 'day_tally', 'daily_cost'];
const kindOf = (v) => (KINDS.includes(v) ? v : null);

function validPeriod(year, month) {
  return Number.isInteger(year) && year >= 2000 && year <= 2100 && Number.isInteger(month) && month >= 1 && month <= 12;
}

const canViewJobCost = (req, res, next) => {
  if (req.user && req.user.roles && req.user.roles.includes('admin')) return next();
  if (permissions.meets(permissions.effectiveLevel(req.user, 'jobs'), 'view') ||
      permissions.meets(permissions.effectiveLevel(req.user, 'reports'), 'view') ||
      permissions.meets(permissions.effectiveLevel(req.user, 'cost_teardown'), 'view')) {
    return next();
  }
  return res.status(403).json({ error: 'Your account does not have view access to job costs' });
};

const canEditMonthlyInputs = (req, res, next) => {
  if (req.user && req.user.roles && req.user.roles.includes('admin')) return next();
  const have = permissions.effectiveLevel(req.user, 'reports');
  const hasEditCap = (req.user.caps || []).includes('reports.monthly_cost.edit');
  if (permissions.meets(have, 'edit') || hasEditCap) return next();
  return res.status(403).json({ error: 'Your account does not have edit access to reports' });
};

const canEditServiceOutside = (req, res, next) => {
  if (req.user && req.user.roles && req.user.roles.includes('admin')) return next();
  if (
    permissions.meets(permissions.effectiveLevel(req.user, 'filters'), 'edit') ||
    permissions.meets(permissions.effectiveLevel(req.user, 'services'), 'edit') ||
    permissions.meets(permissions.effectiveLevel(req.user, 'reports'), 'edit')
  ) return next();
  return res.status(403).json({ error: 'Your account does not have edit access to services' });
};

function mayReadKind(req, res, kind) {
  if (req.user && req.user.roles && req.user.roles.includes('admin')) return true;
  if (kind !== 'day_tally') {
    if (permissions.meets(permissions.effectiveLevel(req.user, 'reports'), 'view')) return true;
    res.status(403).json({ error: 'Your account has no view access to reports' });
    return false;
  }
  if (permissions.meets(permissions.effectiveLevel(req.user, 'dailywork'), 'view')) return true;
  res.status(403).json({ error: 'Your account has no view access to dailywork' });
  return false;
}

function mayReadDelayReport(req, res) {
  if (req.user && req.user.roles && req.user.roles.includes('admin')) return true;
  if (
    permissions.meets(permissions.effectiveLevel(req.user, 'reports'), 'view') ||
    permissions.meets(permissions.effectiveLevel(req.user, 'stores'), 'view') ||
    permissions.meets(permissions.effectiveLevel(req.user, 'purchasing'), 'view')
  ) {
    return true;
  }
  res.status(403).json({ error: 'Your account has no view access to reports or stores' });
  return false;
}

// ---- dashboard & advisory intelligence ------------------------------------
router.get('/dashboard', asyncHandler(async (req, res) => {
  res.json(await reportsRepo.dashboard(req));
}));

router.get('/service-due', requireModule('service_plan'), asyncHandler(async (_req, res) => {
  res.json(await intelligence.serviceDueAsync());
}));

router.get('/anomalies', requireModule('attention'), asyncHandler(async (req, res) => {
  const isAdm = req.user && Array.isArray(req.user.roles) && req.user.roles.includes('admin');
  const seesHyd = isAdm
    || permissions.meets(permissions.effectiveLevel(req.user, 'hydraulic'), 'view')
    || hasCap(req.user, 'hydraulic.view');
  const ws = req.query && req.query.workshop_id ? Number(req.query.workshop_id) : null;
  res.json({
    unusual_consumption: await intelligence.unusualConsumptionAsync(req.user, undefined, { ws }),
    duplicate_mrn: await intelligence.duplicateMrnAsync(req.user, { ws }),
    grn_price_spikes: await intelligence.grnPriceSpikesAsync(req.user, undefined, { ws }),
    hydraulic: (config.hydraulicEnabled && seesHyd) ? await intelligence.hydraulicAttentionDetailsAsync() : null,
    thresholds: {
      consumption_factor: config.anomalyConsumptionFactor,
      price_spike_factor: config.anomalyPriceSpikeFactor,
      note: 'Thresholds are business calls — set ANOMALY_CONSUMPTION_FACTOR / ANOMALY_PRICE_SPIKE_FACTOR in .env',
    },
  });
}));

router.get('/integrity', requireModule('attention'), asyncHandler(async (req, res) => {
  const ws = req.query && req.query.workshop_id ? Number(req.query.workshop_id) : null;
  res.json(await intelligence.integrityCheckAsync(req.user, { ws }));
}));

// ---- cost reports ---------------------------------------------------------
router.get('/cost/by-asset', requireModule('reports'), asyncHandler(async (req, res) => {
  const ws = req.query && req.query.workshop_id ? Number(req.query.workshop_id) : null;
  const rows = await reportsRepo.costByAsset(req.user, { ws });
  if (req.query.format === 'xlsx') {
    return sendXlsx(res, `cost-by-asset${await reportsRepo.wsFile(ws)}.xlsx`, [{
      name: 'By Asset',
      columns: [{ header: 'Asset', key: 'asset_code' }, ...COST_COLS, { header: 'Jobs', key: 'job_count' }],
      rows,
    }]);
  }
  res.json(rows);
}));

router.get('/cost/by-project', requireModule('reports'), asyncHandler(async (req, res) => {
  const ws = req.query && req.query.workshop_id ? Number(req.query.workshop_id) : null;
  const rows = await reportsRepo.costByProject(req.user, { ws });
  if (req.query.format === 'xlsx') {
    return sendXlsx(res, `cost-by-project${await reportsRepo.wsFile(ws)}.xlsx`, [{
      name: 'By Project',
      columns: [{ header: 'Project', key: 'project' }, ...COST_COLS],
      rows,
    }]);
  }
  res.json(rows);
}));

router.get('/cost/by-site', requireModule('reports'), asyncHandler(async (req, res) => {
  const ws = req.query && req.query.workshop_id ? Number(req.query.workshop_id) : null;
  const rows = await reportsRepo.costBySite(req.user, { ws });
  if (req.query.format === 'xlsx') {
    return sendXlsx(res, `cost-by-site${await reportsRepo.wsFile(ws)}.xlsx`, [{
      name: 'By Site',
      columns: [{ header: 'Site', key: 'site' }, ...COST_COLS, { header: 'Jobs', key: 'jobs' }],
      rows,
    }]);
  }
  res.json(rows);
}));

router.get('/cost/by-source', requireModule('reports'), asyncHandler(async (req, res) => {
  const ws = req.query && req.query.workshop_id ? Number(req.query.workshop_id) : null;
  const rows = await reportsRepo.costBySource(req.user, { ws });
  if (req.query.format === 'xlsx') {
    return sendXlsx(res, `cost-by-source${await reportsRepo.wsFile(ws)}.xlsx`, [{
      name: 'By Source',
      columns: [{ header: 'Purchase Source', key: 'purchase_source' }, { header: 'Total', key: 'total' }, { header: 'Lines', key: 'lines' }],
      rows,
    }]);
  }
  res.json(rows);
}));

// ---- variance -------------------------------------------------------------
router.get('/variance', requireModule('attention'), asyncHandler(async (req, res) => {
  res.json(await reportsExtrasPg.variancePg(req));
}));

// ---- job report & cost sheet ----------------------------------------------
router.get('/job/:id/report', requireView('jobs', 'reports'), asyncHandler(async (req, res) => {
  const r = await reportsExtrasPg.jobReportPg(req, toInt(req.params.id));
  if (!r) return res.status(404).json({ error: 'Job not found' });
  res.json(r);
}));

router.get('/job/:id/report.html', requireView('jobs', 'reports'), asyncHandler(async (req, res) => {
  const jobId = toInt(req.params.id);
  const no = await scope.jobRefusalAsync(req.user, jobId);
  if (no) return res.status(no.status || 403).json(no);
  const s = await reportsExtrasPg.jobReportPg(req, jobId);
  if (!s) return res.status(404).send('Job not found');
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const m = (n) => 'Rs ' + (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const d = (v) => (v ? String(v).slice(0, 10) : '');
  const SRC = { head_office: 'Head Office', local_purchase: 'Local Purchase' };
  const j = s.job;
  const t = s.totals;
  const veh = [j.asset_reg, (j.asset_ec && j.asset_ec !== j.asset_reg) ? j.asset_ec : ''].filter(Boolean).join(' · ') || j.asset_code || '—';
  const sect = (n, title, cols, rows, empty) => `<h2>${n}. ${esc(title)}</h2><table>
    <thead><tr>${cols.map((c) => `<th class="${c.num ? 'num' : ''}">${esc(c.h)}</th>`).join('')}</tr></thead>
    <tbody>${rows || `<tr><td colspan="${cols.length}" style="text-align:center;color:#666">${esc(empty)}</td></tr>`}</tbody></table>`;

  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Job Report ${esc(j.job_no)}</title>
<style>
  @page { size: A4; margin: 12mm; }
  body{font-family:Arial,sans-serif;color:#000;font-size:12px;margin:0}
  h1{font-size:19px;margin:0 0 2px} h2{font-size:13px;margin:16px 0 5px;border-bottom:2px solid #333;padding-bottom:3px}
  .sub{color:#444;margin-bottom:8px}
  table{width:100%;border-collapse:collapse;margin-bottom:8px}
  th,td{border:1px solid #999;padding:4px 6px;vertical-align:top;text-align:left}
  th{background:#eee} td.num,th.num{text-align:right;white-space:nowrap}
  .hdr{display:flex;flex-wrap:wrap;gap:0;border:1px solid #999;margin-bottom:10px}
  .hdr div{padding:5px 9px;border-right:1px solid #ccc;min-width:120px} .hdr b{display:block;font-size:13px}
  .hdr span{color:#555;font-size:10px;text-transform:uppercase;letter-spacing:.05em}
  .tot{display:flex;gap:0;flex-wrap:wrap;border:1px solid #000;margin:8px 0}
  .tot div{padding:6px 10px;border-right:1px solid #ccc;min-width:110px} .tot b{display:block;font-size:14px}
  .insp-badge{display:inline-block;padding:2px 7px;border-radius:10px;font-size:10px;font-weight:700;border:1px solid #999;margin-right:6px}
  .insp-done{background:#dcfce7;color:#166534;border-color:#86efac}
  .insp-pend{background:#fef3c7;color:#92400e;border-color:#fcd34d}
  .insp-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:6px}
  .insp-thumbs{display:flex;flex-wrap:wrap;gap:6px;margin-top:4px}
  .insp-thumb{width:115px;border:1px solid #ccc;border-radius:4px;overflow:hidden;background:#fafafa;page-break-inside:avoid}
  .insp-thumb img{width:100%;height:78px;object-fit:cover;display:block}
  .insp-thumb-meta{font-size:9px;color:#444;padding:3px 4px;line-height:1.25}
  .insp-sec-box{border:1px solid #bbb;border-radius:4px;padding:6px 8px;margin-bottom:8px;page-break-inside:avoid}
  button{padding:8px 14px;font-size:14px;margin:10px 0;cursor:pointer}
  @media print{.noprint{display:none}}
</style></head><body>
<button class="noprint" data-print>🖨 Print / Save as PDF</button><script src="/js/dom-actions.js"></script>
<h1>Edward &amp; Christie (Pvt) Ltd — Job Report</h1>
<div class="sub">Job <b>${esc(j.job_no)}</b> · ${esc(veh)}${j.asset_type ? ' · ' + esc(j.asset_type) : ''}${j.project_name ? ' · ' + esc(j.project_name) : ''}</div>
<div class="hdr">
  <div><span>Status</span><b>${esc(j.status)}</b></div>
  <div><span>Type</span><b>${esc(j.type || '')}</b></div>
  <div><span>Requested</span><b>${d(j.requested_at) || '—'}</b></div>
  <div><span>Completed</span><b>${d(j.completed_at) || '—'}</b></div>
  <div><span>Mechanic-hours</span><b>${t.hours}</b></div>
  <div><span>Items requested</span><b>${t.requested_lines}</b></div>
</div>
<h2>Complaint / work requested</h2>
<p style="border:1px solid #999;padding:6px 9px;margin:0 0 6px">${esc(j.description || '—')}</p>

${sect(1, 'Spare parts REQUESTED (material requisitions)',
  [{ h: 'MRN No' }, { h: 'Req Date' }, { h: 'Item' }, { h: 'Category' }, { h: 'Source' }, { h: 'Qty', num: true }, { h: 'Received', num: true }, { h: 'Pending', num: true }],
  s.requested.map((r) => `<tr><td>${esc(r.mrn_no || '')}</td><td>${d(r.req_date)}</td><td>${esc(r.description || '')}</td><td>${esc(r.category || '')}</td><td>${esc(SRC[r.source] || '')}</td><td class="num">${r.qty}</td><td class="num">${r.qty_received}</td><td class="num">${r.pending > 0 ? '<b>' + r.pending + '</b>' : '—'}</td></tr>`).join(''),
  'No material requisitions raised against this job.')}

${sect(2, 'Spare parts RECEIVED (goods received)',
  [{ h: 'GRN / MRN' }, { h: 'Delivered' }, { h: 'Item' }, { h: 'Supplier' }, { h: 'Invoice' }, { h: 'Qty', num: true }, { h: 'Unit Price', num: true }, { h: 'Value', num: true }],
  s.received.map((g) => `<tr><td>${esc(g.grn_no || g.mrn_no || '')}</td><td>${d(g.delivery_date)}</td><td>${esc(g.description || '')}</td><td>${esc(g.supplier || '')}</td><td>${esc(g.invoice_no || '')}</td><td class="num">${g.qty}</td><td class="num">${g.unit_price == null ? 'awaiting' : m(g.unit_price)}</td><td class="num">${g.unit_price == null ? '—' : m((Number(g.qty) || 0) * g.unit_price)}</td></tr>`).join(''),
  'Nothing received against this job yet.')}

${sect(3, 'What we did — daily work',
  [{ h: 'Date' }, { h: 'Mechanic(s)' }, { h: 'Work done' }, { h: 'Hours', num: true }, { h: 'Outside labor', num: true }],
  s.dailyWork.map((w) => `<tr><td>${d(w.work_date)}</td><td>${esc(w.mechanic || (w.is_external ? '(outside)' : '—'))}</td><td>${esc(w.description || '')}</td><td class="num">${w.hours || 0}</td><td class="num">${w.outside_labour ? m(w.outside_labour) : '—'}</td></tr>`).join(''),
  'No daily work logged against this job.')}

${s.oil.length ? sect(4, 'Oil & lubricants issued',
  [{ h: 'Date' }, { h: 'Product' }, { h: 'Qty', num: true }, { h: 'Unit Price', num: true }, { h: 'Value', num: true }],
  s.oil.map((o) => `<tr><td>${d(o.txn_date)}</td><td>${esc(o.product_name)}</td><td class="num">${Math.abs(Number(o.qty) || 0)} ${esc(o.unit || '')}</td><td class="num">${o.unit_price == null ? '—' : m(o.unit_price)}</td><td class="num">${m(Math.abs(Number(o.qty) || 0) * (Number(o.unit_price) || 0))}</td></tr>`).join(''), '') : ''}

${s.general.length ? sect(5, 'General / store items issued',
  [{ h: 'Date' }, { h: 'Item' }, { h: 'Qty', num: true }, { h: 'Value', num: true }],
  s.general.map((g) => `<tr><td>${d(g.txn_date)}</td><td>${esc(g.item_name)}</td><td class="num">${Math.abs(Number(g.qty) || 0)}</td><td class="num">${m(Math.abs(Number(g.qty) || 0) * (Number(g.unit_price) || 0))}</td></tr>`).join(''), '') : ''}

${(() => {
  const insp = s.inspections;
  if (!insp) return '';
  const bf = insp.stages.BEFORE_WORK;
  const af = insp.stages.AFTER_WORK;
  const activeSections = (insp.section_definitions || []).filter((sec) => {
    const bSec = bf.sections[sec.key];
    const aSec = af.sections[sec.key];
    return (bSec && (bSec.photo_count > 0 || bSec.notes)) || (aSec && (aSec.photo_count > 0 || aSec.notes));
  });
  if (!activeSections.length && insp.total_photos === 0) return '';
  const renderStageCol = (title, secData) => `<div>
    <div style="font-weight:700;font-size:11px;color:#333;border-bottom:1px solid #ddd;padding-bottom:2px;margin-bottom:4px">${esc(title)} (${secData.photo_count} photo${secData.photo_count === 1 ? '' : 's'})</div>
    ${secData.notes ? `<div style="font-size:10.5px;margin-bottom:4px;color:#222"><b>Remarks:</b> ${esc(secData.notes)}</div>` : ''}
    ${secData.photos.length
      ? `<div class="insp-thumbs">${secData.photos.map((p) => `<div class="insp-thumb">
          <img src="${esc(p.image_url)}" alt="${esc(p.caption || secData.label)}">
          <div class="insp-thumb-meta">
            ${p.caption ? `<div><b>${esc(p.caption)}</b></div>` : ''}
            <div>${esc(p.uploaded_by_name || '')}</div>
            <div>${esc(String(p.created_at || '').slice(0, 16).replace('T', ' '))}</div>
          </div>
        </div>`).join('')}</div>`
      : '<div style="font-size:10.5px;color:#777">No photos recorded</div>'}
  </div>`;
  return `<h2>6. Vehicle Photo Inspection Summary (Before &amp; After Work)</h2>
    <div style="margin-bottom:8px">
      <span class="insp-badge ${bf.status === 'DONE' ? 'insp-done' : 'insp-pend'}">Before Inspection: ${esc(bf.status_label)} (${bf.photo_count} photo${bf.photo_count === 1 ? '' : 's'})</span>
      <span class="insp-badge ${af.status === 'DONE' ? 'insp-done' : 'insp-pend'}">After Inspection: ${esc(af.status_label)} (${af.photo_count} photo${af.photo_count === 1 ? '' : 's'})</span>
    </div>
    ${activeSections.map((sec) => `<div class="insp-sec-box">
      <div style="font-weight:700;font-size:11.5px;margin-bottom:4px">${esc(sec.label)} <span style="font-weight:400;color:#666">— ${esc(sec.hint)}</span></div>
      <div class="insp-grid">
        ${renderStageCol('Before Work', bf.sections[sec.key])}
        ${renderStageCol('After Work', af.sections[sec.key])}
      </div>
    </div>`).join('')}`;
})()}

<h2>Cost summary</h2>
<div class="tot">
  <div><span>Labour</span><b>${m(t.labour_cost)}</b></div>
  <div><span>Spare parts</span><b>${m(t.material_cost)}</b></div>
  <div><span>Oil &amp; lube</span><b>${m(t.oil_cost)}</b></div>
  <div><span>General</span><b>${m(t.general_cost)}</b></div>
  <div><span>TOTAL</span><b>${m(t.total_cost)}</b></div>
</div>
<p style="color:#555;font-size:11px;margin:4px 0 0">
  Requested ${t.requested_qty} item(s) · received ${t.received_qty} · pending ${t.pending_qty}${t.unpriced ? ` · ${t.unpriced} receipt(s) awaiting a price` : ''}${t.outside_labour ? ` · outside labor value ${m(t.outside_labour)}` : ''}.
</p>
<div style="margin-top:26px;display:flex;gap:40px">
  <div>…................................<br>Prepared By</div>
  <div>…................................<br>Checked By</div>
  <div>…................................<br>Approved By</div>
</div>
</body></html>`;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}));

router.get('/ongoing-jobs.xlsx', requireModule('reports', 'view'), asyncHandler(async (req, res) => {
  const out = await reportsExtrasPg.ongoingJobsPg(req);
  await sendXlsx(res, 'ongoing-jobs.xlsx', [{
    name: 'Ongoing Jobs',
    columns: [
      { header: 'Job No', key: 'job_no', width: 16 },
      { header: 'Vehicle', key: 'asset_code', width: 16 },
      { header: 'Status', key: 'status', width: 14 },
      { header: 'Opened', key: 'requested_at', width: 14 },
      { header: 'Total Cost', key: 'total_cost', width: 16 },
    ],
    rows: out.rows,
  }]);
}));

router.get('/ongoing-jobs.html', requireModule('reports', 'view'), asyncHandler(async (req, res) => {
  const out = await reportsExtrasPg.ongoingJobsPg(req);
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const m = (n) => 'Rs ' + (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const veh = (j) => [j.asset_reg, (j.asset_ec && j.asset_ec !== j.asset_reg) ? j.asset_ec : ''].filter(Boolean).join(' · ') || j.asset_code || '—';
  const trs = (out.rows || []).map((j) => `<tr>
    <td>${esc(j.job_no)}</td><td>${esc(veh(j))}</td><td>${esc(j.description || '')}</td><td>${esc(j.status)}</td>
    <td>${esc(j.requested_at || '')}</td><td class="num">${j.age_days ?? ''}</td><td>${esc(j.last_work || '—')}</td>
    <td class="num">${m(j.total_cost)}</td></tr>`).join('') || '<tr><td colspan="8">No open jobs.</td></tr>';
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!doctype html><html><head><meta charset="utf-8"><title>Ongoing Jobs (${out.count})</title>
<style>body{font-family:Arial,sans-serif;font-size:11.5px;margin:14px}table{width:100%;border-collapse:collapse}th,td{border:1px solid #bbb;padding:4px 6px}th{background:#f1f5f9;text-align:left}.num{text-align:right}@media print{.noprint{display:none}}</style>
</head><body><div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px"><h2 style="margin:0">Ongoing Jobs &amp; Delays (${out.count})</h2><button class="noprint" data-print>🖨 Print / PDF</button><script src="/js/dom-actions.js"></script></div>
<table><thead><tr><th>Job No</th><th>Vehicle</th><th>Description</th><th>Status</th><th>Opened</th><th class="num">Days</th><th>Last Worked</th><th class="num">Total Cost</th></tr></thead><tbody>${trs}</tbody></table></body></html>`);
}));

router.get('/jobs-summary.html', requireModule('reports', 'view'), asyncHandler(async (req, res) => {
  const out = await reportsExtrasPg.jobsSummaryPg(req);
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const m = (n) => 'Rs ' + (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const veh = (j) => [j.asset_reg, (j.asset_ec && j.asset_ec !== j.asset_reg) ? j.asset_ec : ''].filter(Boolean).join(' · ') || j.asset_code || '—';
  const trs = (out.rows || []).map((j) => `<tr>
    <td>${esc(j.job_no)}</td><td>${esc(veh(j))}</td><td>${esc(j.description || '')}</td><td>${esc(j.status)}</td>
    <td>${esc(j.requested_at || '')}</td><td>${esc(j.last_work || '—')}</td>
    <td class="num">${m(j.labour_cost)}</td><td class="num">${m(j.material_cost)}</td><td class="num"><b>${m(j.total_cost)}</b></td></tr>`).join('') || '<tr><td colspan="9">No jobs found.</td></tr>';
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(`<!doctype html><html><head><meta charset="utf-8"><title>Jobs Attended (${out.count})</title>
<style>body{font-family:Arial,sans-serif;font-size:11.5px;margin:14px}table{width:100%;border-collapse:collapse}th,td{border:1px solid #bbb;padding:4px 6px}th{background:#f1f5f9;text-align:left}.num{text-align:right}@media print{.noprint{display:none}}</style>
</head><body><div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px"><h2 style="margin:0">Jobs Attended${out.from ? ` (from ${esc(out.from)})` : ''} — ${out.count} job(s)</h2><button class="noprint" data-print>🖨 Print / PDF</button><script src="/js/dom-actions.js"></script></div>
<table><thead><tr><th>Job No</th><th>Vehicle</th><th>Description</th><th>Status</th><th>Opened</th><th>Last Attended</th><th class="num">Labour</th><th class="num">Parts</th><th class="num">Total Cost</th></tr></thead><tbody>${trs}</tbody></table></body></html>`);
}));

router.get('/job/:id/costsheet', canViewJobCost, asyncHandler(async (req, res) => {
  const jobId = toInt(req.params.id);
  const no = await scope.jobRefusalAsync(req.user, jobId);
  if (no) return res.status(no.status || 403).json(no);
  const sheet = await reportsExtrasPg.jobCostsheetPg(req, jobId);
  if (!sheet) return res.status(404).json({ error: 'Job not found' });
  res.json(sheet);
}));

router.get('/job/:id/costsheet.html', canViewJobCost, asyncHandler(async (req, res) => {
  const jobId = toInt(req.params.id);
  const no = await scope.jobRefusalAsync(req.user, jobId);
  if (no) return res.status(no.status || 403).json(no);
  const s = await reportsExtrasPg.jobCostsheetPg(req, jobId);
  if (!s) return res.status(404).send('Job not found');
  const money = (n) => (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const t = s.totals;
  const rows = (arr, cells) => arr.map((r) => `<tr>${cells(r).map((c) => `<td>${c}</td>`).join('')}</tr>`).join('') || '<tr><td colspan="9" class="muted">— none —</td></tr>';
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Job Cost Sheet ${esc(s.job.job_no)}</title>
<style>
  body{font-family:system-ui,Arial,sans-serif;margin:24px;color:#1a1a1a}
  h1{font-size:20px;margin:0 0 4px} h2{font-size:14px;margin:18px 0 6px;border-bottom:2px solid #333;padding-bottom:3px}
  .meta{color:#555;font-size:13px;margin-bottom:8px} .meta b{color:#111}
  table{width:100%;border-collapse:collapse;font-size:13px} th,td{border:1px solid #ccc;padding:5px 8px;text-align:left}
  th{background:#f0f0f0} td.num,th.num{text-align:right} .muted{color:#999;text-align:center}
  .grand{margin-top:16px;font-size:15px} .grand table{width:auto;margin-left:auto} .grand td{border:none;padding:3px 10px}
  .grand .tot{font-weight:bold;font-size:18px;border-top:2px solid #333}
  @media print{.noprint{display:none}}
  button{padding:8px 14px;font-size:14px;cursor:pointer;margin-bottom:12px}
</style></head><body>
<button class="noprint" data-print>Print / Save PDF</button><script src="/js/dom-actions.js"></script>
<h1>Job Cost Sheet — ${esc(s.job.job_no)}</h1>
<div class="meta">
  <b>Asset:</b> ${esc(s.asset_code || '—')} &nbsp; <b>Project:</b> ${esc(s.job.project_name || '—')} &nbsp;
  <b>Type:</b> ${esc(s.job.type)} &nbsp; <b>Status:</b> ${esc(s.job.status)}<br>
  <b>Description:</b> ${esc(s.job.description || '')}
</div>
<h2>Labour</h2>
<table><thead><tr><th>Date</th><th>Mechanic</th><th class="num">Hours</th><th class="num">Rate</th><th class="num">Amount</th></tr></thead>
<tbody>${rows(s.labour_lines, (r) => [esc(r.work_date || ''), esc(r.mechanic || ''), `<div class="num">${r.hours}</div>`, `<div class="num">${money(r.rate)}</div>`, `<div class="num">${money(r.amount)}</div>`])}</tbody></table>
<h2>Material (Spare Parts)</h2>
<table><thead><tr><th>Description</th><th>Source</th><th class="num">Qty</th><th class="num">Unit Price</th><th class="num">Amount</th></tr></thead>
<tbody>${rows(s.part_lines, (r) => [esc(r.description || ''), esc(r.source_type), `<div class="num">${r.qty}</div>`, `<div class="num">${money(r.unit_price)}</div>`, `<div class="num">${money((r.qty || 0) * (r.unit_price || 0))}</div>`])}</tbody></table>
<h2>Oil &amp; Lubricant</h2>
<table><thead><tr><th>Product</th><th class="num">Qty</th><th>Unit</th><th class="num">Unit Price</th><th class="num">Amount</th></tr></thead>
<tbody>${rows(s.oil_lines, (r) => [esc(r.product_name), `<div class="num">${Math.abs(r.qty)}</div>`, esc(r.unit), `<div class="num">${money(r.unit_price)}</div>`, `<div class="num">${money(Math.abs(r.qty) * (r.unit_price || 0))}</div>`])}</tbody></table>
<h2>General Items</h2>
<table><thead><tr><th>Item</th><th class="num">Qty</th><th class="num">Unit Price</th><th class="num">Amount</th></tr></thead>
<tbody>${rows(s.general_lines, (r) => [esc(r.item_name), `<div class="num">${Math.abs(r.qty)}</div>`, `<div class="num">${money(r.unit_price)}</div>`, `<div class="num">${money(Math.abs(r.qty) * (r.unit_price || 0))}</div>`])}</tbody></table>
<h2>External Repairs</h2>
<table><thead><tr><th>Description</th><th class="num">Value</th></tr></thead>
<tbody>${rows(s.external_lines, (r) => [esc(r.description || ''), `<div class="num">${money(r.value)}</div>`])}</tbody></table>
<div class="grand"><table>
  <tr><td>Labour</td><td class="num">${money(t.labour_cost)}</td></tr>
  <tr><td>Material</td><td class="num">${money(t.material_cost)}</td></tr>
  <tr><td>Oil</td><td class="num">${money(t.oil_cost)}</td></tr>
  <tr><td>General</td><td class="num">${money(t.general_cost)}</td></tr>
  <tr><td>External</td><td class="num">${money(t.external_cost)}</td></tr>
  ${t.other_cost ? `<tr><td>Other / Recorded</td><td class="num">${money(t.other_cost)}</td></tr>` : ''}
  <tr class="tot"><td>TOTAL</td><td class="num">${money(t.total_cost)}</td></tr>
</table></div>
</body></html>`;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}));

// ---- monthly cost analytics -----------------------------------------------
router.get('/monthly', requireModule('reports'), asyncHandler(async (req, res) => {
  res.json(await reportsExtrasPg.monthlyRollupPg(req));
}));

router.get('/monthly/:month/assets', requireModule('reports'), asyncHandler(async (req, res) => {
  const month = String(req.params.month);
  if (!MONTH_RE.test(month)) return res.status(400).json({ error: 'month must be YYYY-MM' });
  res.json(await reportsExtrasPg.monthlyAssetsPg(req, month));
}));

router.get('/monthly/:month/asset/:id', requireModule('reports'), asyncHandler(async (req, res) => {
  const month = String(req.params.month);
  const id = toInt(req.params.id);
  if (!MONTH_RE.test(month)) return res.status(400).json({ error: 'month must be YYYY-MM' });
  res.json(await reportsExtrasPg.monthlyAssetDetailPg(req, month, id));
}));

// ---- pending approvals & daily progress -----------------------------------
router.get('/pending-approvals', asyncHandler(async (req, res) => {
  const pg = await reportsExtrasPg.pendingApprovalsPg(req);
  res.json({ certify: pg.mrns, approve: [], transport: [], ops: [], jr_certify: pg.job_requests, jr_approve: [], reopen: [], signoff: [], ...pg });
}));

router.get('/daily-progress', requireModule('daily_progress'), asyncHandler(async (req, res) => {
  res.json(await reportsExtrasPg.dailyProgressPg(req));
}));

router.get('/daily-progress/print.html', requireModule('daily_progress'), asyncHandler(async (req, res) => {
  const date = String(req.query.date || '').slice(0, 10);
  if (!MDATE.test(date)) return res.status(400).send('A valid ?date=YYYY-MM-DD is required');
  const html = await reportsExtrasPg.dailyProgressPrintHtmlPg(req, date);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}));

// ---- cost teardown --------------------------------------------------------
router.use('/teardown', require('./cost_teardown'));

router.get('/teardown/asset/:id', requireModule('cost_teardown'), asyncHandler(async (req, res) => {
  const t = await reportsExtrasPg.teardownAssetPg(req, toInt(req.params.id));
  if (!t) return res.status(404).json({ error: 'Asset not found' });
  res.json(t);
}));

router.get('/teardown/asset/:id/print.html', requireModule('cost_teardown'), asyncHandler(async (req, res) => {
  const t = await reportsExtrasPg.teardownAssetPg(req, toInt(req.params.id));
  if (!t) return res.status(404).send('Asset not found');
  const wsTitleStr = t.workshop_name ? ` · ${t.workshop_name}` : '';
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const m = (n) => 'Rs ' + (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const b = t.buckets;
  const veh = [t.asset.registration, (t.asset.ec_code && t.asset.ec_code !== t.asset.registration) ? t.asset.ec_code : ''].filter(Boolean).join(' · ') || t.asset.code;
  const pc = (n) => (b.total > 0 ? (100 * (Number(n) || 0) / b.total).toFixed(1) + '%' : '—');
  const bucketRow = (label, val) => `<tr><td>${label}</td><td class="num">${m(val)}</td><td class="num">${pc(val)}</td></tr>`;
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Cost Teardown ${esc(veh)}</title>
<style>
  @page { size: A4; margin: 12mm; } body { font-family: Arial, sans-serif; color:#000; font-size:12px; margin:0; }
  h1 { font-size:18px; margin:0 0 2px; } .sub { color:#444; margin-bottom:10px; }
  table { width:100%; border-collapse:collapse; margin-bottom:14px; } th,td { border:1px solid #000; padding:4px 6px; } th { background:#f0f0f0; text-align:left; }
  td.num, th.num { text-align:right; } button { padding:8px 14px; font-size:14px; margin:10px 0; cursor:pointer; }
  @media print { .noprint { display:none; } }
</style></head><body>
<button class="noprint" data-print>🖨 Print / Save as PDF</button><script src="/js/dom-actions.js"></script>
<h1>Edward &amp; Christie (Pvt) Ltd — Cost Teardown${esc(wsTitleStr)}</h1>
<div class="sub">Vehicle: <b>${esc(veh)}</b> · ${esc([t.asset.brand, t.asset.type].filter(Boolean).join(' '))} · ${b.jobs} job(s) · lifetime <b>${m(b.total)}</b></div>
<table><thead><tr><th>Cost bucket</th><th class="num">Amount</th><th class="num">Share</th></tr></thead><tbody>
  ${bucketRow('Labour', b.labour)}${bucketRow('Material', b.material)}${bucketRow('Oil &amp; Lube', b.oil)}${bucketRow('General', b.general)}${bucketRow('External repair', b.external)}${b.hydraulic_hose ? bucketRow('Hydraulic Hose Shop (Verified)', b.hydraulic_hose) : ''}${bucketRow('Other', b.other)}
  <tr><td><b>Total</b></td><td class="num"><b>${m(b.total)}</b></td><td class="num">100%</td></tr></tbody></table>
${t.jobs.length ? `<h3>Jobs by cost</h3><table><thead><tr><th>Job No</th><th>Type</th><th class="num">Labour</th><th class="num">Material</th><th class="num">Oil</th><th class="num">External</th><th class="num">Total</th></tr></thead><tbody>${t.jobs.map((j) => `<tr><td>${esc(j.job_no)}</td><td>${esc(j.type)}</td><td class="num">${m(j.labour_cost)}</td><td class="num">${m(j.material_cost)}</td><td class="num">${m(j.oil_cost)}</td><td class="num">${m(j.external_cost)}</td><td class="num"><b>${m(j.total_cost)}</b></td></tr>`).join('')}</tbody></table>` : ''}
${t.parts.length ? `<h3>Top parts by value</h3><table><thead><tr><th>Part</th><th class="num">Lines</th><th class="num">Value</th></tr></thead><tbody>${t.parts.map((p) => `<tr><td>${esc(p.description)}</td><td class="num">${p.lines}</td><td class="num">${m(p.value)}</td></tr>`).join('')}</tbody></table>` : ''}
</body></html>`;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}));

// ---- rollup, valuation & analysis reports ---------------------------------
router.get('/vehicle-cost-complete', requireAuth, requireModule('reports'), asyncHandler(async (req, res) => {
  res.json(await reportsExtrasPg.vehicleCostCompletePg(req));
}));

router.get('/stock-valuation', requireAuth, requireModule('reports'), asyncHandler(async (req, res) => {
  res.json(await reportsExtrasPg.stockValuationPg(req));
}));

router.get('/mrn-analysis', requireAuth, requireModule('reports'), asyncHandler(async (req, res) => {
  res.json(await reportsExtrasPg.mrnAnalysisPg(req));
}));

router.get('/issues-by-vehicle', requireAuth, requireModule('reports'), asyncHandler(async (req, res) => {
  res.json(await reportsExtrasPg.issuesByVehiclePg(req));
}));

// ---- monthly cost workbook & manual inputs --------------------------------
router.get('/workshops-compared', requireAuth, requireModule('reports'), asyncHandler(async (req, res) => {
  const year = toInt(req.query.year);
  const month = toInt(req.query.month);
  if (!validPeriod(year, month)) return res.status(400).json({ error: 'year (YYYY) and month (1-12) are required' });
  res.json({ year, month, ...(await reportsExtrasPg.workshopsComparedPg(req)) });
}));

router.get('/monthly-cost.xlsx', requireAuth, requireModule('reports'), asyncHandler(async (req, res) => {
  const year = toInt(req.query.year);
  const month = toInt(req.query.month);
  if (!validPeriod(year, month)) return res.status(400).json({ error: 'year (YYYY) and month (1-12) are required' });
  const { wb } = await reportsExtrasPg.monthlyCostWorkbookPg(req, year, month);
  const fname = `Job-cost-report-${MONTHS[month]}-${year}.xlsx`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
  await wb.xlsx.write(res);
  res.end();
}));

router.get('/monthly-inputs', requireAuth, requireModule('reports'), asyncHandler(async (req, res) => {
  const year = toInt(req.query.year);
  const month = toInt(req.query.month);
  if (!validPeriod(year, month)) return res.status(400).json({ error: 'year and month are required' });
  res.json(await reportsExtrasPg.monthlyInputsPg(req, year, month));
}));

router.post('/monthly-inputs', requireAuth, canEditMonthlyInputs, asyncHandler(async (req, res) => {
  const b = req.body || {};
  const year = toInt(b.year);
  const month = toInt(b.month);
  const sheet = String(b.sheet || '');
  if (!validPeriod(year, month)) return res.status(400).json({ error: 'year and month are required' });
  if (!MONTHLY_SHEETS.includes(sheet)) return res.status(400).json({ error: 'sheet must be one of ' + MONTHLY_SHEETS.join(', ') });
  const out = await reportsExtrasPg.saveMonthlyInputsPg(req, year, month, sheet, b.lines);
  await audit.recordAsync({
    userId: req.user && req.user.id,
    entity: 'monthly_report_inputs',
    action: 'replace',
    after: { year, month, sheet, workshop_id: out.workshop_id, saved: out.saved },
  });
  res.json(out);
}));

router.post('/monthly-inputs/copy-prev', requireAuth, canEditMonthlyInputs, asyncHandler(async (req, res) => {
  const b = req.body || {};
  const year = toInt(b.year);
  const month = toInt(b.month);
  if (!validPeriod(year, month)) return res.status(400).json({ error: 'year and month are required' });
  res.json(await reportsExtrasPg.copyPreviousMonthlyInputsPg(req, year, month));
}));

router.patch('/repair-job/:id', requireAuth, canEditMonthlyInputs, asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Valid job id is required' });
  const out = await reportsExtrasPg.patchRepairJobPg(req, id, req.body || {});
  if (!out) return res.status(404).json({ error: 'Job card not found' });
  await audit.recordAsync({
    userId: req.user && req.user.id,
    entity: 'job_cards',
    entityId: id,
    action: 'report_manual_edit',
    before: out.before,
    after: out.after,
  });
  res.json(out);
}));

router.patch('/daily-outside', requireAuth, canEditMonthlyInputs, asyncHandler(async (req, res) => {
  const b = req.body || {};
  const year = toInt(b.year);
  const month = toInt(b.month);
  if (!validPeriod(year, month)) return res.status(400).json({ error: 'year and month are required' });
  const out = await reportsExtrasPg.upsertDailyOutsideVehiclePg(req, year, month, b);
  await audit.recordAsync({
    userId: req.user && req.user.id,
    entity: 'monthly_report_inputs',
    action: 'daily_outside_upsert',
    after: out,
  });
  res.json(out);
}));

router.get('/sheet-lines', requireAuth, requireModule('reports'), asyncHandler(async (req, res) => {
  const year = toInt(req.query.year);
  const month = toInt(req.query.month);
  const sheet = String(req.query.sheet || '').toLowerCase();
  if (!validPeriod(year, month)) return res.status(400).json({ error: 'year and month are required' });
  res.json(await reportsExtrasPg.sheetLinesPg(req, year, month, sheet));
}));

router.patch('/sheet-line', requireAuth, canEditMonthlyInputs, asyncHandler(async (req, res) => {
  const b = req.body || {};
  const out = await reportsExtrasPg.patchSheetLinePg(req, b);
  if (!out) return res.status(404).json({ error: 'Sheet row not found' });
  await audit.recordAsync({
    userId: req.user && req.user.id,
    entity: `report_sheet_${String(b.sheet || 'line')}`,
    entityId: b.id ? toInt(b.id) : null,
    action: 'report_sheet_inline_edit',
    before: out.before || null,
    after: b,
  });
  res.json(out);
}));

router.post('/service-outside', requireAuth, canEditServiceOutside, asyncHandler(async (req, res) => {
  const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];
  const out = await reportsExtrasPg.saveServiceOutsidePg(req, items);
  await audit.recordAsync({ userId: req.user && req.user.id, entity: 'service_outside', action: 'update', after: { saved: out.saved } });
  res.json(out);
}));

router.get('/monthly-repair-detail.html', requireAuth, requireModule('reports'), asyncHandler(async (req, res) => {
  const year = toInt(req.query.year);
  const month = toInt(req.query.month);
  if (!validPeriod(year, month)) return res.status(400).send('year (YYYY) and month (1-12) are required');
  const html = await reportsExtrasPg.monthlyRepairDetailHtmlPg(req, year, month);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}));

// ---- repair sections reconciler -------------------------------------------
router.get('/repair-sections', requireAuth, requireModule('reports'), asyncHandler(async (req, res) => {
  const year = toInt(req.query.year);
  const month = toInt(req.query.month);
  if (!validPeriod(year, month)) return res.status(400).json({ error: 'year (YYYY) and month (1-12) are required' });
  res.json(await reportsExtrasPg.repairSectionsPg(req, year, month));
}));

router.post('/repair-sections/sync-labour', requireCap('reports.repair_sections.sync'), asyncHandler(async (req, res) => {
  const year = toInt(req.body.year);
  const month = toInt(req.body.month);
  if (!validPeriod(year, month)) return res.status(400).json({ error: 'year (YYYY) and month (1-12) are required' });
  const ym = `${year}-${String(month).padStart(2, '0')}`;
  const syncRes = await reportsExtrasPg.syncRepairLabourPg(req, ym);
  await audit.recordAsync({ userId: req.user && req.user.id, entity: 'job_labour', action: 'sync_month', after: { ym, ...syncRes } });
  res.json({ ok: true, ...syncRes, message: `Re-synchronized labour for ${ym} (${syncRes.rows_inserted} lines, ${syncRes.jobs_refreshed} jobs)` });
}));

// ---- workshop overhead vehicles -------------------------------------------
router.get('/workshop-overhead-vehicles', requireAuth, requireModule('reports'), asyncHandler(async (req, res) => {
  const year = toInt(req.query.year);
  const month = toInt(req.query.month);
  if (!validPeriod(year, month)) return res.status(400).json({ error: 'year and month are required' });
  res.json(await reportsExtrasPg.workshopOverheadVehiclesPg(req, year, month));
}));

router.get('/workshop-overhead-vehicles/preview-cost', requireAuth, requireModule('reports'), asyncHandler(async (req, res) => {
  res.json(await reportsExtrasPg.overheadPreviewCostPg(req));
}));

router.post('/workshop-overhead-vehicles/preview-cost', requireAuth, requireModule('reports'), asyncHandler(async (req, res) => {
  const b = req.body || {};
  const fakeReq = {
    user: req.user,
    query: {
      asset_id: b.asset_id,
      month: String(b.date_from || (Array.isArray(b.ranges) && b.ranges[0] && b.ranges[0].date_from) || '').slice(0, 7),
    },
  };
  const prev = await reportsExtrasPg.overheadPreviewCostPg(fakeReq);
  res.json({ ok: true, ...prev });
}));

router.post('/workshop-overhead-vehicles/fixed', requireAuth, canEditMonthlyInputs, asyncHandler(async (req, res) => {
  const b = req.body || {};
  const assetId = toInt(b.asset_id);
  if (!assetId) return res.status(400).json({ error: 'asset_id is required' });
  res.json(await reportsExtrasPg.upsertFixedOverheadVehicle(req, b));
}));

router.put('/workshop-overhead-vehicles/fixed/:id', requireAuth, canEditMonthlyInputs, asyncHandler(async (req, res) => {
  res.json(await reportsExtrasPg.updateFixedOverheadVehicle(toInt(req.params.id), req.body || {}));
}));

router.delete('/workshop-overhead-vehicles/fixed/:id', requireAuth, canEditMonthlyInputs, asyncHandler(async (req, res) => {
  res.json(await reportsExtrasPg.deleteFixedOverheadVehicle(toInt(req.params.id)));
}));

router.post('/workshop-overhead-vehicles/stays', requireAuth, canEditMonthlyInputs, asyncHandler(async (req, res) => {
  const b = req.body || {};
  if (!toInt(b.asset_id)) return res.status(400).json({ error: 'asset_id is required' });
  res.status(201).json(await reportsExtrasPg.createTempStay(req, b));
}));

router.put('/workshop-overhead-vehicles/stays/:id', requireAuth, canEditMonthlyInputs, asyncHandler(async (req, res) => {
  res.json(await reportsExtrasPg.updateTempStay(toInt(req.params.id), req.body || {}));
}));

router.delete('/workshop-overhead-vehicles/stays/:id', requireAuth, canEditMonthlyInputs, asyncHandler(async (req, res) => {
  res.json(await reportsExtrasPg.deleteTempStay(toInt(req.params.id)));
}));

// ---- daily report snapshots & notes ---------------------------------------
router.get('/daily/:kind', requireAuth, asyncHandler(async (req, res) => {
  const kind = kindOf(req.params.kind);
  if (!kind) return res.status(404).json({ error: 'Unknown report' });
  if (!mayReadKind(req, res, kind)) return;
  res.json(await reportsExtrasPg.dailyReportPg(req, kind));
}));

router.post('/daily/:kind/save', requireAuth, asyncHandler(async (req, res) => {
  const kind = kindOf(req.params.kind);
  if (!kind) return res.status(404).json({ error: 'Unknown report' });
  if (!mayReadKind(req, res, kind)) return;
  const snap = await reportsExtrasPg.saveDailySnapshotPg(req, kind);
  await audit.recordAsync({
    userId: req.user.id,
    entity: 'daily_report_snapshots',
    action: 'save',
    after: { kind, as_of: snap.as_of, ws: snap.workshop_id },
  });
  res.json(snap);
}));

router.get('/daily/:kind/history', requireAuth, asyncHandler(async (req, res) => {
  const kind = kindOf(req.params.kind);
  if (!kind) return res.status(404).json({ error: 'Unknown report' });
  if (!mayReadKind(req, res, kind)) return;
  res.json(await reportsExtrasPg.dailyHistoryPg(req, kind));
}));

router.get('/daily/:kind/export.xlsx', requireAuth, asyncHandler(async (req, res) => {
  const kind = kindOf(req.params.kind);
  if (!kind) return res.status(404).send('Unknown report');
  if (!mayReadKind(req, res, kind)) return;
  const data = await reportsExtrasPg.dailyReportPg(req, kind);
  const name = { pending_parts: 'Pending parts', pending_price: 'Pending price', day_tally: 'Day tally', daily_cost: 'Daily Cost Report' }[kind] || 'Job report';
  const rows = Array.isArray(data.rows) ? data.rows : [];
  const keys = rows.length ? Object.keys(rows[0]) : ['kind', 'date'];
  await sendXlsx(res, `${name} ${data.as_of || data.date}.xlsx`, [{
    name: name.slice(0, 31),
    columns: keys.map((k) => ({ header: k, key: k, width: 18 })),
    rows,
  }]);
}));

router.put('/daily/job-summary/notes/:jobId', requireAuth, requireCap('reports.daily.notes'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.jobId);
  const out = await reportsExtrasPg.upsertJobSummaryNotesPg(req, id, req.body || {});
  if (out.notFound) return res.status(404).json({ error: 'Job not found' });
  await audit.recordAsync({ userId: req.user.id, entity: 'job_summary_notes', entityId: id, action: 'upsert', after: out.notes });
  res.json(out);
}));

router.put('/daily/pending-parts/notes/:lineId', requireAuth, requireCap('reports.daily.notes'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.lineId);
  const out = await reportsExtrasPg.upsertPendingPartNotesPg(req, id, req.body && req.body.remarks);
  if (out.notFound) return res.status(404).json({ error: 'Request line not found' });
  await audit.recordAsync({ userId: req.user.id, entity: 'pending_part_notes', entityId: id, action: 'upsert', after: { remarks: req.body && req.body.remarks } });
  res.json(out);
}));

router.put('/daily/pending-price/notes/:grnId', requireAuth, requireCap('reports.daily.notes'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.grnId);
  const out = await reportsExtrasPg.upsertPendingPriceNotesPg(req, id, req.body && req.body.remarks);
  if (out.notFound) return res.status(404).json({ error: 'Receipt not found' });
  await audit.recordAsync({ userId: req.user.id, entity: 'receipt_price_notes', entityId: id, action: 'upsert', after: { remarks: req.body && req.body.remarks } });
  res.json(out);
}));

// ---- request items delay & lead-time report -------------------------------
router.get('/request-delays', requireAuth, asyncHandler(async (req, res) => {
  if (!mayReadDelayReport(req, res)) return;
  res.json(await reportsExtrasPg.requestDelaysPg(req));
}));

router.get('/request-delays/export.xlsx', requireAuth, asyncHandler(async (req, res) => {
  if (!mayReadDelayReport(req, res)) return;
  const data = await reportsExtrasPg.requestDelaysPg({ ...req, query: { ...(req.query || {}), limit: 10000 } }, { includeAllRows: true });
  const ws = await scope.reportWsAsync(req.user, req.query && req.query.workshop_id);
  const wb = delayReport.buildRequestDelayWorkbook(data, ws ? `Workshop #${ws}` : 'All Workshops');
  const today = new Date().toISOString().slice(0, 10);
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="Request-Items-Delay-Report-${today}.xlsx"`);
  await wb.xlsx.write(res);
  res.end();
}));

router.get('/request-delays/print.html', requireAuth, asyncHandler(async (req, res) => {
  if (!mayReadDelayReport(req, res)) return;
  const data = await reportsExtrasPg.requestDelaysPg({ ...req, query: { ...(req.query || {}), limit: 2000 } });
  const ws = await scope.reportWsAsync(req.user, req.query && req.query.workshop_id);
  const html = delayReport.renderRequestDelayPrintHtml(data, ws ? `Workshop #${ws}` : 'All Workshops', req.query || {});
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}));

// ---- monthly overheads ----------------------------------------------------
router.get('/overheads/:yearMonth', requireAuth, asyncHandler(async (req, res) => {
  if (!req.user.roles?.includes('admin') && !permissions.meets(permissions.effectiveLevel(req.user, 'reports'), 'view')) {
    return res.status(403).json({ error: 'Your account has no view access to reports' });
  }
  const ym = String(req.params.yearMonth || '').slice(0, 7);
  res.json(await reportsExtrasPg.overheadsPg(req, ym));
}));

router.post('/overheads', requireAuth, asyncHandler(async (req, res) => {
  if (!req.user.roles?.includes('admin') && !permissions.meets(permissions.effectiveLevel(req.user, 'reports'), 'edit') && !hasCap(req.user, 'reports.monthly_cost.edit')) {
    return res.status(403).json({ error: 'Permission denied: reports edit required to modify overheads.' });
  }
  const updated = await reportsExtrasPg.saveOverheadsPg(req, req.body || {});
  await audit.recordAsync({
    userId: req.user.id,
    entity: 'workshop_monthly_overheads',
    action: 'upsert',
    after: { workshop_id: updated.workshop_id, year_month: updated.year_month },
  });
  res.json({ ok: true, overheads: updated });
}));

// ---- year-end costing report (14-sheet executive pack) --------------------
router.get('/year-end/summary', requireAuth, requireModule('reports'), asyncHandler(async (req, res) => {
  const year = toInt(req.query.year) || new Date().getFullYear();
  if (year < 2000 || year > 2100) return res.status(400).json({ error: 'Valid year (YYYY) is required' });
  res.json(await reportsExtrasPg.yearEndCostDataPg(req, year));
}));

router.get('/year-end/export.xlsx', requireAuth, requireModule('reports'), asyncHandler(async (req, res) => {
  const year = toInt(req.query.year) || new Date().getFullYear();
  if (year < 2000 || year > 2100) return res.status(400).json({ error: 'Valid year (YYYY) is required' });
  const { wb, data } = await reportsExtrasPg.yearEndCostWorkbookPg(req, year);
  const wsTag = data.meta.workshop_code && data.meta.workshop_code !== 'ALL' ? `-${data.meta.workshop_code}` : '-Consolidated';
  const fname = `Year-End-Cost-Report-${year}${wsTag}.xlsx`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
  await wb.xlsx.write(res);
  res.end();
}));

router.get('/year-end/print.html', requireAuth, requireModule('reports'), asyncHandler(async (req, res) => {
  const year = toInt(req.query.year) || new Date().getFullYear();
  if (year < 2000 || year > 2100) return res.status(400).json({ error: 'Valid year (YYYY) is required' });
  const { html } = await reportsExtrasPg.yearEndCostPrintHtmlPg(req, year);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}));

// ---- total workshop cost & next-year budget planner -----------------------
router.get('/budget/plan', requireAuth, requireModule('reports'), asyncHandler(async (req, res) => {
  const baseYear = toInt(req.query.base_year) || new Date().getFullYear();
  const targetYear = toInt(req.query.target_year) || (baseYear + 1);
  res.json(await reportsExtrasPg.workshopBudgetPlanPg(req, baseYear, targetYear));
}));

router.post('/budget/save', requireAuth, asyncHandler(async (req, res) => {
  if (!req.user.roles?.includes('admin') && !permissions.meets(permissions.effectiveLevel(req.user, 'reports'), 'edit')) {
    return res.status(403).json({ error: 'Permission denied: reports edit required to save budget.' });
  }
  const saved = await reportsExtrasPg.saveWorkshopBudgetPlanPg(req, req.body || {});
  await audit.recordAsync({ userId: req.user.id, entity: 'workshop_annual_budgets', action: 'upsert', after: saved });
  res.json(saved);
}));

router.get('/budget/export.xlsx', requireAuth, requireModule('reports'), asyncHandler(async (req, res) => {
  const baseYear = toInt(req.query.base_year) || new Date().getFullYear();
  const targetYear = toInt(req.query.target_year) || (baseYear + 1);
  const { wb, plan } = await reportsExtrasPg.workshopBudgetWorkbookPg(req, baseYear, targetYear);
  const wsTag = plan.meta.workshop_code && plan.meta.workshop_code !== 'ALL' ? `-${plan.meta.workshop_code}` : '-Consolidated';
  const fname = `Workshop-Budget-Plan-${targetYear}${wsTag}.xlsx`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
  await wb.xlsx.write(res);
  res.end();
}));

router.get('/budget/print.html', requireAuth, requireModule('reports'), asyncHandler(async (req, res) => {
  const baseYear = toInt(req.query.base_year) || new Date().getFullYear();
  const targetYear = toInt(req.query.target_year) || (baseYear + 1);
  const { html } = await reportsExtrasPg.workshopBudgetPrintHtmlPg(req, baseYear, targetYear);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}));

// ---- single-vehicle & fleet annual P&L, fuel & utilization reports --------
function vehicleAnnualOpts(q = {}) {
  return {
    gala_mode: q.gala_mode === 'final_only' ? 'final_only' : 'protected',
    rate_mode: q.rate_mode === 'wet' ? 'wet' : 'dry',
    include_direct_parts: q.include_direct_parts === '1' || q.include_direct_parts === 'true',
  };
}

router.get('/vehicle-annual/fleet', requireAuth, requireModule('reports'), asyncHandler(async (req, res) => {
  const year = toInt(req.query.year) || new Date().getFullYear();
  res.json(await reportsExtrasPg.fleetVehiclesAnnualPg(req, year, vehicleAnnualOpts(req.query)));
}));

router.get('/vehicle-annual/fleet.xlsx', requireAuth, requireModule('reports'), asyncHandler(async (req, res) => {
  const year = toInt(req.query.year) || new Date().getFullYear();
  const { wb } = await reportsExtrasPg.fleetVehiclesAnnualWorkbookPg(req, year, vehicleAnnualOpts(req.query));
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="Fleet-Vehicle-Annual-PL-${year}.xlsx"`);
  await wb.xlsx.write(res);
  res.end();
}));

router.get('/vehicle-annual/asset/:assetId', requireAuth, requireModule('reports'), asyncHandler(async (req, res) => {
  const year = toInt(req.query.year) || new Date().getFullYear();
  const assetId = toInt(req.params.assetId);
  if (!assetId) return res.status(400).json({ error: 'Valid assetId is required' });
  res.json(await reportsExtrasPg.singleVehicleAnnualPg(req, assetId, year, vehicleAnnualOpts(req.query)));
}));

router.get('/vehicle-annual/asset/:assetId/export.xlsx', requireAuth, requireModule('reports'), asyncHandler(async (req, res) => {
  const year = toInt(req.query.year) || new Date().getFullYear();
  const assetId = toInt(req.params.assetId);
  if (!assetId) return res.status(400).json({ error: 'Valid assetId is required' });
  const { wb, dossier } = await reportsExtrasPg.singleVehicleAnnualWorkbookPg(req, assetId, year, vehicleAnnualOpts(req.query));
  const slug = String(dossier.asset.vehicle || `Asset-${assetId}`).replace(/[^A-Za-z0-9_-]+/g, '_');
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename="Vehicle-Annual-Report-${slug}-${year}.xlsx"`);
  await wb.xlsx.write(res);
  res.end();
}));

router.get('/vehicle-annual/asset/:assetId/print.html', requireAuth, requireModule('reports'), asyncHandler(async (req, res) => {
  const year = toInt(req.query.year) || new Date().getFullYear();
  const assetId = toInt(req.params.assetId);
  if (!assetId) return res.status(400).json({ error: 'Valid assetId is required' });
  const { html } = await reportsExtrasPg.singleVehicleAnnualPrintHtmlPg(req, assetId, year, vehicleAnnualOpts(req.query));
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}));

module.exports = router;
