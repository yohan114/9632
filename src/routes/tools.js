'use strict';

const express = require('express');
const { workshopDb } = require('../db/runtime');
const authRepo = require('../db/repos/authRepo');
const b2Pg = require('../db/repos/batchB2Postgres');
const ToolCustodyService = require('../services/inventory/ToolCustodyService');
const { requireAuth, requireCap } = require('../lib/auth');
const { isAdmin } = require('../lib/access_rules');
const { asyncHandler, require_, toInt } = require('../lib/http');
const { scopedIdempotencyGuard } = require('../lib/idempotency');

const router = express.Router();
router.use(requireAuth);
router.use(scopedIdempotencyGuard('tools'));

const clean = (v, max = 255) => (v == null ? '' : String(v).trim().slice(0, max));
const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const safePngSignature = (sig) => {
  const s = String(sig || '').trim();
  return /^data:image\/png;base64,[A-Za-z0-9+/=\s]+$/.test(s) ? esc(s) : null;
};
const money = (v) => (v == null || v === '' ? '0.00' : Number(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));

// ---- TOOLS INVENTORY & CATALOGUE ------------------------------------------

router.get('/', requireCap('tools.view', 'stores.view'), asyncHandler(async (req, res) => {
  res.json(await b2Pg.listTools(req.user, req.query || {}));
}));

router.get('/stats', requireCap('tools.view', 'stores.view'), asyncHandler(async (req, res) => {
  res.json(await b2Pg.toolsStats(req.user));
}));

router.get('/mechanic-boxes', requireCap('tools.view', 'stores.view'), asyncHandler(async (req, res) => {
  res.json(await b2Pg.mechanicBoxes(req.user));
}));

router.get('/:id(\\d+)', requireCap('tools.view', 'stores.view'), asyncHandler(async (req, res) => {
  const out = await b2Pg.getTool(req.user, toInt(req.params.id));
  if (!out) return res.status(404).json({ error: 'Tool not found' });
  res.json(out);
}));

router.post('/', requireCap('tools.manage', 'stores.items.edit'), asyncHandler(async (req, res) => {
  const b = req.body || {};
  require_(b, ['name']);
  res.status(201).json(await b2Pg.createTool(req.user, b));
}));

router.patch('/:id', requireCap('tools.manage', 'stores.items.edit'), asyncHandler(async (req, res) => {
  const out = await b2Pg.updateTool(req.user, toInt(req.params.id), req.body || {});
  if (!out) return res.status(404).json({ error: 'Tool not found' });
  res.json(out);
}));

router.delete('/:id', requireCap('tools.delete', 'tools.manage'), asyncHandler(async (req, res) => {
  const out = await b2Pg.deleteTool(req.user, toInt(req.params.id));
  if (!out) return res.status(404).json({ error: 'Tool not found' });
  res.json(out);
}));

// ---- DAILY STORE ISSUE & RETURN LOG ---------------------------------------

router.get('/logs', requireCap('tools.view', 'tools.issue'), asyncHandler(async (req, res) => {
  res.json(await b2Pg.listToolLogs(req.user, req.query || {}));
}));

router.post('/logs/issue', requireCap('tools.issue', 'stores.issue', 'tools.manage'), asyncHandler(async (req, res) => {
  const ws = await workshopDb(req.user);
  const row = await ToolCustodyService.issueTool(ws, req, req.body || {});
  res.status(201).json(row);
}));

router.post('/logs/:id/return', requireCap('tools.issue', 'stores.issue', 'tools.manage'), asyncHandler(async (req, res) => {
  const ws = await workshopDb(req.user);
  const row = await ToolCustodyService.returnTool(ws, req, toInt(req.params.id), req.body || {});
  res.json(row);
}));

// ---- BROKEN / DAMAGED TOOLS & ENGINEER SCRAP APPROVAL --------------------

router.get('/scrap-requests', requireCap('tools.view', 'tools.scrap.approve', 'tools.damage.report'), asyncHandler(async (req, res) => {
  res.json(await b2Pg.listToolScrapRequests(req.user, req.query || {}));
}));

router.get('/scrap-requests/:id', requireCap('tools.view', 'tools.scrap.approve', 'tools.damage.report'), asyncHandler(async (req, res) => {
  const sr = await b2Pg.getToolScrapRequest(req.user, toInt(req.params.id));
  if (!sr) return res.status(404).json({ error: 'Scrap request not found' });
  res.json(sr);
}));

router.post('/scrap-requests', requireCap('tools.damage.report', 'stores.items.edit', 'dailywork.edit'), asyncHandler(async (req, res) => {
  const ws = await workshopDb(req.user);
  const row = await ToolCustodyService.createScrapRequest(ws, req, req.body || {});
  res.status(201).json(row);
}));

router.post('/scrap-requests/:id/approve', requireCap('tools.scrap.approve'), asyncHandler(async (req, res) => {
  const ws = await workshopDb(req.user);
  try {
    const row = await ToolCustodyService.approveScrapRequest(ws, req, toInt(req.params.id), req.body || {});
    res.json(row);
  } catch (err) {
    if (err && err.own_request) {
      return res.status(err.status || 403).json({ error: err.message, own_request: true });
    }
    throw err;
  }
}));

router.post('/scrap-requests/:id/reject', requireCap('tools.scrap.approve'), asyncHandler(async (req, res) => {
  const ws = await workshopDb(req.user);
  const row = await ToolCustodyService.rejectScrapRequest(ws, req, toInt(req.params.id), req.body || {});
  res.json(row);
}));

// ---- OFFICIAL TOOL SCRAP CERTIFICATE (EC1.ST.FO.06) -----------------------

router.get('/scrap-requests/:id/print.html', requireCap('tools.view', 'tools.scrap.approve', 'tools.export'), asyncHandler(async (req, res) => {
  const sr = await b2Pg.getToolScrapRequest(req.user, toInt(req.params.id));
  if (!sr) return res.status(404).send('Scrap request not found');
  const html = renderScrapCertificateHtml(sr, false);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}));

router.get('/scrap-requests/:id/download.pdf', requireCap('tools.view', 'tools.scrap.approve', 'tools.export'), asyncHandler(async (req, res) => {
  const sr = await b2Pg.getToolScrapRequest(req.user, toInt(req.params.id));
  if (!sr) return res.status(404).json({ error: 'Scrap request not found' });
  try {
    const { sendPdf } = require('../lib/pdf_generator');
    const html = renderScrapCertificateHtml(sr, true);
    const safeReqNo = String(sr.request_no || `SCRAP-${sr.id}`).replace(/[^a-zA-Z0-9_-]/g, '_');
    return await sendPdf(res, `${safeReqNo}_Scrap_Certificate.pdf`, html);
  } catch (err) {
    res.status(500).json({ error: 'PDF generation failed: ' + err.message });
  }
}));

function renderScrapCertificateHtml(sr, forPdf = false) {
  const isApproved = sr.status === 'approved';
  const statusBadge = isApproved
    ? '<span style="color:#16a34a;font-weight:bold;border:1.5px solid #16a34a;padding:2px 8px;border-radius:3px">APPROVED FOR SCRAP</span>'
    : `<span style="color:#d97706;font-weight:bold;border:1.5px solid #d97706;padding:2px 8px;border-radius:3px">${esc(sr.status.toUpperCase())}</span>`;

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Tool Condemnation &amp; Scrap Note — ${esc(sr.request_no)}</title>
  <style>
    @page { size: A4 portrait; margin: 10mm; }
    * { box-sizing: border-box; }
    body { font-family: Arial, "Helvetica Neue", Helvetica, sans-serif; color: #000; margin: 0; padding: 0; font-size: 11px; background: #fff; }
    .sheet { border: 1.5px solid #000; width: 100%; margin: 0 auto; background: #fff; }
    .hd { display: flex; align-items: stretch; border-bottom: 1.5px solid #000; min-height: 40px; }
    .hd .co { flex: 1.3; padding: 8px 12px; font-weight: bold; font-size: 16px; border-right: 1.5px solid #000; display:flex; align-items:center; }
    .hd .ti { flex: 1.2; padding: 8px 12px; font-weight: bold; font-size: 15px; display:flex; align-items:center; justify-content:center; text-align: center; }
    .addr-sub { border-bottom: 1.5px solid #000; padding: 3px 12px; font-size: 10px; text-align: center; font-weight: 500; }
    .meta-grid { display: grid; grid-template-columns: 1.2fr 1fr; border-bottom: 1.5px solid #000; font-size: 11.5px; }
    .meta-cell { padding: 5px 10px; border-bottom: 1px solid #ccc; display: flex; align-items: center; }
    .meta-cell:last-child { border-bottom: none; }
    .meta-cell .k { font-weight: bold; min-width: 140px; }
    .meta-cell .v { flex: 1; border-bottom: 1px dotted #888; min-height: 16px; padding-left: 4px; }
    .meta-cell .stamp-no { font-family: "Courier New", Courier, monospace; font-size: 16px; font-weight: 900; color: #b30000; }
    table.data-table { width: 100%; border-collapse: collapse; margin-top: 0; }
    table.data-table th, table.data-table td { border: 1px solid #000; padding: 5px 8px; vertical-align: top; }
    table.data-table th { background: #f2f2f2; font-size: 11px; text-align: left; font-weight: bold; }
    .sig-table { width: 100%; border-collapse: collapse; border-top: 1.5px solid #000; }
    .sig-table th, .sig-table td { border: 1px solid #000; padding: 5px 8px; font-size: 11px; }
    .sig-table th { background: #fafafa; font-weight: bold; text-align: center; padding: 6px; }
    .sig-img { max-height: 36px; max-width: 140px; display: block; margin: 4px auto 0; }
    .foot { display: flex; justify-content: space-between; padding: 4px 10px; border-top: 1.5px solid #000; font-size: 9.5px; color: #333; font-weight: bold; }
    .toolbar { display: flex; gap: 8px; justify-content: flex-end; margin-bottom: 10px; }
    .toolbar button, .toolbar a { padding: 6px 14px; font-size: 13px; font-weight: bold; cursor: pointer; text-decoration: none; border: 1px solid #000; background: #f0f0f0; color: #000; border-radius: 4px; }
    .toolbar button.primary, .toolbar a.primary { background: #0056b3; color: #fff; border-color: #004085; }
    @media print {
      .noprint { display: none !important; }
      body { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    }
  </style>
</head>
<body>
  ${forPdf ? '' : `
  <div class="toolbar noprint">
    <button data-print>🖨 Print Certificate</button><script src="/js/dom-actions.js"></script>
    <a class="primary" href="/api/tools/scrap-requests/${sr.id}/download.pdf" download>⬇ Download PDF</a>
  </div>`}
  <div class="sheet">
    <div class="hd">
      <div class="co">EDWARD &amp; CHRISTIE (PVT) LTD.</div>
      <div class="ti">TOOL CONDEMNATION &amp; SCRAP NOTE</div>
    </div>
    <div class="addr-sub">Central Workshop · Badalgama &amp; Sites · Heavy Machinery &amp; Vehicle Division</div>

    <div class="meta-grid">
      <div>
        <div class="meta-cell"><span class="k">Note No.:</span><span class="v"><b class="stamp-no">${esc(sr.request_no)}</b></span></div>
        <div class="meta-cell"><span class="k">Tool Ownership:</span><span class="v"><b>${sr.type === 'mechanic' ? 'Mechanic Personal Tool Box' : 'Common Workshop Store Tool'}</b></span></div>
        <div class="meta-cell"><span class="k">Assigned Mechanic / User:</span><span class="v"><b>${esc(sr.mechanic_name || 'Workshop Shared')}</b></span></div>
        <div class="meta-cell"><span class="k">Location / Tool Crib:</span><span class="v">${esc(sr.location || 'Central Workshop')}</span></div>
      </div>
      <div>
        <div class="meta-cell"><span class="k">Reported Date:</span><span class="v"><b>${esc(sr.damage_date)}</b></span></div>
        <div class="meta-cell"><span class="k">Authorization Status:</span><span class="v">${statusBadge}</span></div>
        <div class="meta-cell"><span class="k">Disposal Bin Ref:</span><span class="v"><b>${esc(sr.scrap_bin_ref || 'Scrap Yard Yard Bin A')}</b></span></div>
        <div class="meta-cell"><span class="k">Doc. Reference:</span><span class="v"><b>EC1.ST.FO.06</b></span></div>
      </div>
    </div>

    <div style="padding:8px 12px;background:#fafafa;border-bottom:1.5px solid #000">
      <h4 style="margin:0 0 6px">1. Equipment &amp; Tool Identification</h4>
      <table class="data-table">
        <thead>
          <tr>
            <th style="width:110px">Tool Code</th>
            <th>Description &amp; Specifications</th>
            <th style="width:120px">Brand / Model</th>
            <th style="width:100px">Serial No.</th>
            <th style="width:110px;text-align:right">Estimated Value</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td><b>${esc(sr.tool_code)}</b></td>
            <td><b>${esc(sr.tool_name)}</b><br><span style="color:#555;font-size:10px">${esc(sr.tool_specs || 'Standard workshop specification')}</span></td>
            <td>${esc(sr.tool_brand || '—')} ${esc(sr.tool_model ? '· ' + sr.tool_model : '')}</td>
            <td>${esc(sr.tool_serial || '—')}</td>
            <td style="text-align:right"><b>Rs ${money(sr.replacement_cost || sr.purchase_cost || 0)}</b></td>
          </tr>
        </tbody>
      </table>
    </div>

    <div style="padding:8px 12px;border-bottom:1.5px solid #000">
      <h4 style="margin:0 0 4px">2. Damage Description &amp; Technical Failure Root Cause</h4>
      <p style="margin:4px 0;font-size:12px"><b>Failure Reason:</b> ${esc(sr.damage_reason)}</p>
      ${sr.incident_description ? `<p style="margin:4px 0;font-size:11.5px;color:#444"><b>Incident / Operation Context:</b> ${esc(sr.incident_description)}</p>` : ''}
      <div style="margin-top:6px;font-size:11px;color:#666">Reported by: <b>${esc(sr.reported_by_name || 'Storekeeper')}</b> on ${esc(String(sr.reported_at || '').slice(0, 16))}</div>
    </div>

    <div style="padding:8px 12px;background:#f9fafb;border-bottom:1.5px solid #000">
      <h4 style="margin:0 0 4px">3. Engineering Inspection &amp; Condemnation Assessment</h4>
      <p style="margin:4px 0;font-size:12px"><b>Assessment / Remarks:</b> ${esc(sr.engineer_remarks || 'Inspected by engineering division. Found beyond economical repair. Tool authorized for metal scrap disposal.')}</p>
      <p style="margin:4px 0;font-size:11px"><b>Replacement Recommendation:</b> ${sr.replacement_requested ? '✓ Replacement tool to be requisitioned through Stores (MRN)' : 'No immediate replacement requisition required'}</p>
    </div>

    <table class="sig-table">
      <thead>
        <tr>
          <th style="width:33%">1 · Reported By (Store / Workshop)</th>
          <th style="width:34%">2 · Inspected &amp; Approved By (Engineer)</th>
          <th style="width:33%">3 · Decommissioned &amp; Binned (Stores)</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td style="height:70px;vertical-align:bottom">
            <div style="border-top:1px dotted #888;padding-top:4px">
              <b>${esc(sr.reported_by_name || 'Storekeeper')}</b><br>
              <span style="font-size:10px;color:#555">Workshop Storekeeper / Supervisor</span><br>
              <span style="font-size:10px;color:#555">Date: ${esc(sr.damage_date)}</span>
            </div>
          </td>
          <td style="height:70px;vertical-align:bottom">
            ${safePngSignature(sr.engineer_signature) ? `<img class="sig-img" src="${safePngSignature(sr.engineer_signature)}">` : ''}
            <div style="border-top:1px dotted #888;padding-top:4px">
              <b>${esc(sr.engineer_name || 'Pending Approval')}</b><br>
              <span style="font-size:10px;color:#555"><b>${esc(sr.engineer_role || 'Mechanical Engineer / Asst. Engineer')}</b></span><br>
              <span style="font-size:10px;color:#555">Date: ${esc(String(sr.decided_at || '').slice(0, 10) || 'Pending')}</span>
            </div>
          </td>
          <td style="height:70px;vertical-align:bottom">
            <div style="border-top:1px dotted #888;padding-top:4px">
              <b>${esc(sr.status === 'approved' ? 'Stores Custodian' : 'Pending')}</b><br>
              <span style="font-size:10px;color:#555">Scrap Disposal Confirmation</span><br>
              <span style="font-size:10px;color:#555">Bin: ${esc(sr.scrap_bin_ref || 'Scrap Yard')}</span>
            </div>
          </td>
        </tr>
      </tbody>
    </table>

    <div class="foot">
      <span>EC1.ST.FO.06 — Tool Condemnation &amp; Scrap Certificate</span>
      <span>Original: Stores File · Copy 1: Mechanical Engineering · Copy 2: Accounts / Audit</span>
      <span>Page 1 of 1</span>
    </div>
  </div>
</body>
</html>`;
}

module.exports = router;
