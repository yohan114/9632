'use strict';

// Job Request (Transport) — 3-stage e-signed request workflow (PostgreSQL 16+).

const express = require('express');
const { requireCap } = require('../lib/auth');
const { asyncHandler, require_, toInt } = require('../lib/http');
const jobstate = require('../lib/jobstate');
const jobCardsRepo = require('../db/repos/jobCardsRepo');
const batchAPg = require('../db/repos/batchAPostgres');

const router = express.Router();

router.get('/numbers', asyncHandler(async (req, res) => {
  res.json({ next_jr: await batchAPg.nextJrNo(req.user) });
}));

router.get('/', asyncHandler(async (req, res) => {
  res.json(await batchAPg.listJobRequests(req.user, req.query || {}));
}));

router.get('/:id', asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const detail = await batchAPg.getJobRequest(req.user, id);
  if (!detail) return res.status(404).json({ error: 'Job request not found' });
  res.json(detail);
}));

router.post('/', requireCap('jobrequests.create', 'jobrequests.create_fabrication'), asyncHandler(async (req, res) => {
  const b = req.body;
  require_(b, ['description']);
  const created = await batchAPg.createJobRequest(req.user, b);
  res.status(201).json(created);
}));

router.patch('/:id', requireCap('jobrequests.edit'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const updated = await batchAPg.updateJobRequest(req.user, id, req.body || {});
  if (!updated) return res.status(404).json({ error: 'Job request not found' });
  res.json(updated);
}));

router.delete('/:id', asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const out = await batchAPg.deleteJobRequest(req.user, id);
  if (!out) return res.status(404).json({ error: 'Job request not found' });
  res.json(out);
}));

router.post('/:id/certify', requireCap('jobrequests.certify'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const out = await batchAPg.transitionJobRequest(req.user, id, 'certify', {
    reason: req.body && req.body.reason,
    signature: req.body && req.body.signature,
    stand_in_for: req.body && req.body.stand_in_for,
  });
  if (!out) return res.status(404).json({ error: 'Job request not found' });
  res.json(out);
}));

router.post('/:id/approve', requireCap('jobrequests.approve'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const out = await batchAPg.transitionJobRequest(req.user, id, 'approve', {
    reason: req.body && req.body.reason,
    signature: req.body && req.body.signature,
    stand_in_for: req.body && req.body.stand_in_for,
  });
  if (!out) return res.status(404).json({ error: 'Job request not found' });
  let openJob = null;
  if (out.asset_id) {
    const repo = await jobCardsRepo.forUser(req.user);
    openJob = await jobstate.openJobForAsync(repo, out.asset_id);
  }
  res.json({ request: out, open_job: openJob });
}));

router.post('/:id/reject', requireCap('jobrequests.reject'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  if (!String((req.body && req.body.reason) || '').trim()) return res.status(400).json({ error: 'A reason is required to reject' });
  const out = await batchAPg.transitionJobRequest(req.user, id, 'reject', {
    reason: req.body.reason,
    signature: req.body && req.body.signature,
    stand_in_for: req.body && req.body.stand_in_for,
  });
  if (!out) return res.status(404).json({ error: 'Job request not found' });
  res.json(out);
}));

router.get('/:id/print.html', asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const jr = ((await batchAPg.getJobRequest(req.user, id)) || {}).request;
  if (!jr) return res.status(404).send('Job request not found');
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const d = (v) => (v ? String(v).slice(0, 10) : '');
  const veh = [jr.asset_reg, (jr.asset_ec && jr.asset_ec !== jr.asset_reg) ? jr.asset_ec : ''].filter(Boolean).join(' · ') || jr.asset_code || '';
  const sigSrc = (v) => (/^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(String(v || '')) ? String(v) : '');
  const sigBlock = (title, name, dateVal, designation, sigImg, isLast) => {
    const safe = sigSrc(sigImg);
    return `
    <div class="${isLast ? '' : 'l'}"><b>${title}</b>
      ${safe ? `<div style="height:36px;margin:2px 0"><img src="${safe}" style="max-height:36px;max-width:160px"></div>`
        : '<div class="sig-line" style="margin-top:22px">Signature</div>'}
      <div class="rowline"><span class="k">Name:</span> ${name ? esc(name) + (safe ? '' : ' <span style="color:#0a7a0a;font-size:9px">&#10003; e-signed</span>') : ''}</div>
      <div class="rowline"><span class="k">Designation:</span> ${esc(designation)}</div>
      <div class="rowline"><span class="k">Date:</span> ${dateVal ? esc(d(dateVal)) : ''}</div></div>`;
  };
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Job Request ${esc(jr.jr_no)}</title>
<style>
  @page { size: A4; margin: 12mm; }
  body { font-family: Arial, sans-serif; color: #000; margin: 0; font-size: 12px; }
  .sheet { border: 1.5px solid #000; }
  .hd { display: flex; align-items: stretch; border-bottom: 1.5px solid #000; }
  .hd .co { flex: 1; padding: 6px 10px; font-weight: bold; font-size: 15px; border-right: 1.5px solid #000; display:flex; align-items:center; }
  .hd .ti { width: 210px; padding: 6px 10px; font-weight: bold; font-size: 15px; display:flex; align-items:center; justify-content:center; }
  .meta { display: grid; grid-template-columns: 1fr 1fr 1fr; border-bottom: 1.5px solid #000; }
  .meta div { padding: 4px 10px; border-right: 1px solid #000; }
  .meta div:last-child { border-right: none; }
  .meta b { display:inline-block; min-width: 74px; }
  .desc { padding: 8px 10px; border-bottom: 1.5px solid #000; min-height: 90px; }
  .desc .k { font-weight: bold; display:block; margin-bottom: 4px; }
  .sign { display: grid; grid-template-columns: 1fr 1fr 1fr; }
  .sign > div { padding: 8px 10px; }
  .sign .l { border-right: 1.5px solid #000; }
  .sig-line { margin-top: 26px; border-top: 1px solid #000; padding-top: 2px; font-size: 11px; }
  .foot { display:flex; justify-content: space-between; padding: 4px 10px; border-top: 1.5px solid #000; font-size: 10px; color:#222; }
  .rowline { display:flex; gap:6px; margin: 6px 0; font-size: 11px; } .rowline .k { min-width: 78px; }
  button { padding: 8px 14px; font-size: 14px; margin: 10px; cursor: pointer; }
  @media print { .noprint { display: none; } }
</style></head>
<body>
<button class="noprint" data-print>🖨 Print / Save as PDF</button><script src="/js/dom-actions.js"></script>
<div class="sheet">
  <div class="hd"><div class="co">Edward and Christie (Pvt) Ltd</div><div class="ti">Job Request</div></div>
  <div class="meta">
    <div><b>JR No.:</b> ${esc(jr.jr_no)}</div>
    <div><b>Date:</b> ${esc(d(jr.req_date))}</div>
    <div><b>Type:</b> ${esc((jr.type || '').toUpperCase())}${jr.severity ? ' / ' + esc(jr.severity) : ''}</div>
    <div><b>Vehicle:</b> ${esc(veh)}</div>
    <div><b>Project:</b> ${esc(jr.project_name || '')}</div>
    <div><b>Required Date:</b> ${esc(d(jr.required_date))}</div>
    <div><b>Priority:</b> ${esc(jr.priority || 'normal')}</div>
    <div><b>Job Card:</b> ${esc(jr.job_no || '(opened by the workshop)')}</div>
    <div><b>Requested by:</b> ${esc(jr.requested_by || '')}</div>
  </div>
  <div class="desc"><span class="k">Work requested</span>${esc(jr.description || '')}</div>
  <div class="sign">
    ${sigBlock('Requested By', jr.requested_by, jr.req_date, 'Transport Assistant Manager', jr.requested_sig, false)}
    ${sigBlock('Certified By', jr.certified_by, jr.certified_at, 'Transport Manager', jr.certified_sig, false)}
    ${sigBlock('Approved By', jr.approved_by, jr.approved_at, 'Operational Manager', jr.approved_sig, true)}
  </div>
  <div class="foot"><span>Doc. No.: EC1.TR.FO.01</span><span>WorkshopOne — Job Request</span></div>
</div>
</body></html>`;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}));

module.exports = router;
