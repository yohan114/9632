'use strict';

// Tyre & Battery issue ledger + category price book (PostgreSQL 16+).

const express = require('express');
const tbPg = require('../db/repos/tyreBatteryPostgres');
const { requireAuth } = require('../lib/auth');
const { requireModule } = require('../lib/permissions');
const { asyncHandler, toInt } = require('../lib/http');

const router = express.Router();
const KINDS = ['tyre', 'battery'];
const reqKind = (v) => (KINDS.includes(String(v)) ? String(v) : null);

router.get('/summary', requireAuth, asyncHandler(async (req, res) => {
  res.json(await tbPg.summary(req.user));
}));

router.get('/categories', requireAuth, asyncHandler(async (req, res) => {
  const kind = reqKind(req.query.kind);
  if (!kind) return res.status(400).json({ error: 'kind must be tyre or battery' });
  res.json(await tbPg.categories(req.user, kind));
}));

router.get('/categories/print.html', requireAuth, asyncHandler(async (req, res) => {
  const kind = reqKind(req.query.kind);
  if (!kind) return res.status(400).send('kind must be tyre or battery');
  const data = await tbPg.categories(req.user, kind);
  const rows = (data && data.categories) || [];
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const money = (n) => (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const title = kind === 'tyre' ? 'Tyre Category Prices' : 'Battery Category Prices';
  const totQty = rows.reduce((s, r) => s + (Number(r.qty) || 0), 0);
  const totVal = rows.reduce((s, r) => s + (Number(r.qty) || 0) * (Number(r.unit_price) || 0), 0);
  const priced = rows.filter((r) => Number(r.unit_price) > 0).length;
  const printed = new Date().toISOString().slice(0, 10);
  const body = rows.map((r, i) => `<tr>
      <td class="num">${i + 1}</td><td>${esc(r.category || r.category_norm)}</td>
      <td class="num">${r.issues}</td><td class="num">${money(r.qty)}</td>
      <td class="num">${r.unit_price == null ? '' : money(r.unit_price)}</td>
      <td class="num">${r.unit_price == null ? '' : money((Number(r.qty) || 0) * (Number(r.unit_price) || 0))}</td></tr>`).join('') ||
    '<tr><td colspan="6" style="text-align:center;color:#666">No categories.</td></tr>';
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>
  @page { size: A4; margin: 12mm; }
  body { font-family: Arial, sans-serif; color:#000; font-size:12px; margin:0; }
  h1 { font-size:17px; margin:0 0 2px; } h2 { font-size:14px; margin:0 0 2px; } .sub { color:#444; margin-bottom:10px; }
  table { width:100%; border-collapse:collapse; } th,td { border:1px solid #000; padding:4px 6px; } th { background:#f0f0f0; text-align:left; }
  td.num, th.num { text-align:right; } tr.tot td { font-weight:bold; background:#f7f7f7; }
  button { padding:8px 14px; font-size:14px; margin:10px 0; cursor:pointer; }
  @media print { .noprint { display:none; } }
</style></head><body>
<button class="noprint" data-print>🖨 Print / Save as PDF</button><script src="/js/dom-actions.js"></script>
<h1>Edward &amp; Christie (Pvt) Ltd — Badalgama W/S</h1>
<h2>${esc(title)}</h2>
<div class="sub">${rows.length} categories · ${priced} priced · printed ${esc(printed)}</div>
<table>
  <thead><tr><th class="num">Se</th><th>Category</th><th class="num">Issues</th><th class="num">Total Qty</th><th class="num">Unit Price (Rs)</th><th class="num">Value (Rs)</th></tr></thead>
  <tbody>${body}</tbody>
  <tfoot><tr class="tot"><td></td><td>Grand total</td><td class="num">${rows.length}</td><td class="num">${money(totQty)}</td><td></td><td class="num">${money(totVal)}</td></tr></tfoot>
</table>
</body></html>`;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}));

router.get('/issues', requireAuth, asyncHandler(async (req, res) => {
  const kind = reqKind(req.query.kind);
  if (!kind) return res.status(400).json({ error: 'kind must be tyre or battery' });
  const data = await tbPg.issues(req.user, { ...req.query, kind });
  const qty = data.issues.reduce((s, r) => s + (Number(r.qty) || 0), 0);
  const cost = data.issues.reduce((s, r) => s + (Number(r.qty) || 0) * (Number(r.effective_price) || 0), 0);
  res.json({
    kind,
    summary: { count: data.issues.length, qty: Math.round(qty * 100) / 100, cost: Math.round(cost * 100) / 100 },
    issues: data.issues,
  });
}));

router.post('/prices', requireAuth, requireModule('tb_reports', 'edit'), asyncHandler(async (req, res) => {
  const kind = reqKind(req.body && req.body.kind);
  if (!kind) return res.status(400).json({ error: 'kind must be tyre or battery' });
  res.json(await tbPg.savePrices(req.user, kind, Array.isArray(req.body.prices) ? req.body.prices : []));
}));

router.patch('/issues/:id', requireAuth, requireModule('tb_reports', 'edit'), asyncHandler(async (req, res) => {
  const updated = await tbPg.patchIssuePrice(req.user, toInt(req.params.id), req.body || {});
  if (!updated) return res.status(404).json({ error: 'Issue not found' });
  res.json(updated);
}));

module.exports = router;
