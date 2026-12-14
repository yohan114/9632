'use strict';

// Tyre & Battery issue ledger + category price book. Issues are imported from the workshop's
// issue-details workbook (src/import/tyre_battery.js); prices are set here — by category (the
// common case) or per individual issue (override). The Monthly Cost Report's Tyre & Battery
// sheets read cost = qty × COALESCE(per-issue price, category price, 0).

const express = require('express');
const { get, all, run, tx } = require('../db');
const { clientName } = require('../db/adapter');
const tbPg = require('../db/repos/tyreBatteryPostgres');
const { requireAuth } = require('../lib/auth');
const { requireModule } = require('../lib/permissions');
const { asyncHandler, toInt, toNum } = require('../lib/http');
const audit = require('../lib/audit');

const router = express.Router();
const scope = require('../lib/scope');
// Improvement plan, Step 2: an issue is its store's. Someone kept to their own workshop reads the
// ledger of their own store; the price book is the company's and stays shared.
const ownIssues = (user) => { const f = scope.storeFilter(user, 'i.store_id'); return { sql: f.sql ? ` AND ${f.sql}` : '', params: f.params }; };
const KINDS = ['tyre', 'battery'];
const MONTH_RE = /^\d{4}-\d{2}$/;
const reqKind = (v) => (KINDS.includes(String(v)) ? String(v) : null);

// Landing summary: totals + how much of the ledger is priced (by category or per-issue).
router.get('/summary', requireAuth, asyncHandler(async (req, res) => {
  if (clientName === 'postgres') return res.json(await tbPg.summary(req.user));
  const own = ownIssues(req.user);
  const out = {};
  for (const kind of KINDS) {
    const base = get(`SELECT COUNT(*) issues, COALESCE(SUM(qty),0) qty, COUNT(DISTINCT category_norm) categories FROM tyre_battery_issues i WHERE kind = ?${own.sql}`, kind, ...own.params);
    const priced = get(
      `SELECT COUNT(*) n FROM tyre_battery_issues i
         LEFT JOIN tyre_battery_prices p ON p.kind = i.kind AND p.category_norm = i.category_norm
        WHERE i.kind = ? AND COALESCE(i.unit_price, p.unit_price, 0) > 0${own.sql}`, kind, ...own.params);
    const pricedCats = get('SELECT COUNT(*) n FROM tyre_battery_prices WHERE kind = ? AND COALESCE(unit_price,0) > 0', kind);
    out[kind] = { issues: base.issues, qty: base.qty, categories: base.categories, priced_issues: priced.n, priced_categories: pricedCats.n };
  }
  res.json(out);
}));

// Distinct categories for the price editor — frequency-sorted, with the current price.
router.get('/categories', requireAuth, asyncHandler(async (req, res) => {
  const kind = reqKind(req.query.kind);
  if (!kind) return res.status(400).json({ error: 'kind must be tyre or battery' });
  if (clientName === 'postgres') return res.json(await tbPg.categories(req.user, kind));
  const own = ownIssues(req.user);
  const rows = all(
    `SELECT i.category_norm, MAX(i.category) category, COUNT(*) issues, ROUND(COALESCE(SUM(i.qty),0),2) qty,
            MAX(p.unit_price) unit_price
       FROM tyre_battery_issues i
       LEFT JOIN tyre_battery_prices p ON p.kind = i.kind AND p.category_norm = i.category_norm
      WHERE i.kind = ? AND COALESCE(i.category_norm,'') <> ''${own.sql}
      GROUP BY i.category_norm ORDER BY issues DESC, i.category_norm`, kind, ...own.params);
  res.json({ kind, categories: rows });
}));

// Printable category price list (review / fill in on paper). Frequency-sorted, with totals.
router.get('/categories/print.html', requireAuth, asyncHandler(async (req, res) => {
  const kind = reqKind(req.query.kind);
  if (!kind) return res.status(400).send('kind must be tyre or battery');
  if (clientName === 'postgres') {
    const data = await tbPg.categories(req.user, kind);
    const rows = data.categories || [];
    const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const body = rows.map((r, i) => `<tr><td>${i + 1}</td><td>${esc(r.category || r.category_norm)}</td><td>${r.issues}</td><td>${r.qty}</td><td>${r.unit_price ?? ''}</td></tr>`).join('');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.send(`<!doctype html><html><body><h2>${esc(kind)} categories</h2><table><tbody>${body}</tbody></table></body></html>`);
  }
  const own = ownIssues(req.user);
  const rows = all(
    `SELECT i.category_norm, MAX(i.category) category, COUNT(*) issues, ROUND(COALESCE(SUM(i.qty),0),2) qty,
            MAX(p.unit_price) unit_price
       FROM tyre_battery_issues i
       LEFT JOIN tyre_battery_prices p ON p.kind = i.kind AND p.category_norm = i.category_norm
      WHERE i.kind = ? AND COALESCE(i.category_norm,'') <> ''${own.sql}
      GROUP BY i.category_norm ORDER BY issues DESC, i.category_norm`, kind, ...own.params);
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const money = (n) => (Number(n) || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const title = kind === 'tyre' ? 'Tyre Category Prices' : 'Battery Category Prices';
  const totQty = rows.reduce((s, r) => s + (Number(r.qty) || 0), 0);
  const totVal = rows.reduce((s, r) => s + (Number(r.qty) || 0) * (Number(r.unit_price) || 0), 0);
  const priced = rows.filter((r) => Number(r.unit_price) > 0).length;
  const printed = new Date().toISOString().slice(0, 10);
  const body = rows.map((r, i) => `<tr>
      <td class="num">${i + 1}</td><td>${esc(r.category)}</td>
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

// Issue list — filter by kind (required), optional month (YYYY-MM) and free-text query.
router.get('/issues', requireAuth, asyncHandler(async (req, res) => {
  const kind = reqKind(req.query.kind);
  if (!kind) return res.status(400).json({ error: 'kind must be tyre or battery' });
  if (clientName === 'postgres') {
    const data = await tbPg.issues(req.user, { ...req.query, kind });
    const qty = data.issues.reduce((s, r) => s + (Number(r.qty) || 0), 0);
    const cost = data.issues.reduce((s, r) => s + (Number(r.qty) || 0) * (Number(r.effective_price) || 0), 0);
    return res.json({ kind, summary: { count: data.issues.length, qty: Math.round(qty * 100) / 100, cost: Math.round(cost * 100) / 100 }, issues: data.issues });
  }
  const clauses = ['i.kind = ?'];
  const params = [kind];
  { const f = scope.storeFilter(req.user, 'i.store_id'); if (f.sql) { clauses.push(f.sql); params.push(...f.params); } }
  if (req.query.month) {
    if (!MONTH_RE.test(String(req.query.month))) return res.status(400).json({ error: 'month must be YYYY-MM' });
    clauses.push("substr(i.issue_date,1,7) = ?"); params.push(req.query.month);
  }
  if (req.query.q) {
    clauses.push('(i.vehicle LIKE ? OR i.category LIKE ? OR i.site LIKE ?)');
    const like = '%' + String(req.query.q) + '%'; params.push(like, like, like);
  }
  const limit = Math.max(1, Math.min(toInt(req.query.limit) || 500, 2000)); // clamp low too — a negative LIMIT is unbounded in SQLite
  const where = 'WHERE ' + clauses.join(' AND ');
  const summary = get(
    `SELECT COUNT(*) count, ROUND(COALESCE(SUM(i.qty),0),2) qty,
            ROUND(COALESCE(SUM(i.qty * COALESCE(i.unit_price, p.unit_price, 0)),0),2) cost
       FROM tyre_battery_issues i LEFT JOIN tyre_battery_prices p ON p.kind = i.kind AND p.category_norm = i.category_norm ${where}`, ...params);
  const issues = all(
    `SELECT i.id, i.issue_date, i.vehicle, i.site, i.qty, i.qty_raw, i.category, i.category_norm,
            i.unit_price, ROUND(COALESCE(i.unit_price, p.unit_price, 0),2) effective_price,
            ROUND(i.qty * COALESCE(i.unit_price, p.unit_price, 0),2) cost, a.code asset_code
       FROM tyre_battery_issues i
       LEFT JOIN tyre_battery_prices p ON p.kind = i.kind AND p.category_norm = i.category_norm
       LEFT JOIN assets a ON a.id = i.asset_id
       ${where} ORDER BY i.issue_date DESC, i.id DESC LIMIT ?`, ...params, limit);
  res.json({ kind, summary, issues });
}));

// Save category prices (bulk upsert). Body: { kind, prices: [{ category_norm, category?, unit_price }] }.
// Changes the prices: needs edit on the ledger (a POST alone asks add).
router.post('/prices', requireAuth, requireModule('tb_reports', 'edit'), asyncHandler(async (req, res) => {
  if (clientName === 'postgres') {
    const kind = reqKind(req.body && req.body.kind);
    if (!kind) return res.status(400).json({ error: 'kind must be tyre or battery' });
    return res.json(await tbPg.savePrices(req.user, kind, Array.isArray(req.body.prices) ? req.body.prices : []));
  }
  const b = req.body || {};
  const kind = reqKind(b.kind);
  if (!kind) return res.status(400).json({ error: 'kind must be tyre or battery' });
  const prices = Array.isArray(b.prices) ? b.prices.filter((p) => p && typeof p === 'object' && p.category_norm) : [];
  const by = req.user ? (req.user.fullName || req.user.username) : null;
  let saved = 0;
  tx(() => {
    for (const p of prices) {
      const cat = String(p.category_norm);
      const n = toNum(p.unit_price);
      const price = (p.unit_price == null || p.unit_price === '' || !(n >= 0)) ? null : n; // negatives are invalid → unset
      run(
        `INSERT INTO tyre_battery_prices (kind, category_norm, category, unit_price, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(kind, category_norm) DO UPDATE SET
           unit_price = excluded.unit_price,
           category = COALESCE(excluded.category, tyre_battery_prices.category),
           updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
        kind, cat, p.category == null ? null : String(p.category), price, by);
      saved++;
    }
  });
  audit.record({
    userId: req.user ? req.user.id : null,
    entity: 'tyre_battery_prices',
    action: 'update',
    after: { kind, saved },
  });
  res.json({ ok: true, kind, saved });
}));

// Per-issue price override. Body: { unit_price } — null/'' clears it (falls back to category price).
router.patch('/issues/:id', requireAuth, requireModule('tb_reports', 'edit'), asyncHandler(async (req, res) => {
  if (clientName === 'postgres') {
    const updated = await tbPg.patchIssuePrice(req.user, toInt(req.params.id), req.body || {});
    if (!updated) return res.status(404).json({ error: 'Issue not found' });
    return res.json(updated);
  }
  const id = toInt(req.params.id);
  const row = get('SELECT id, store_id, kind, unit_price FROM tyre_battery_issues WHERE id = ?', id);
  if (!row) return res.status(404).json({ error: 'Issue not found' });
  { const no = scope.storeRefusal(req.user, 'issue', row.store_id); if (no) return res.status(403).json(no); }
  const raw = (req.body || {}).unit_price;
  const n = toNum(raw);
  const price = (raw == null || raw === '' || !(n >= 0)) ? null : n; // negatives are invalid → clear the override
  run('UPDATE tyre_battery_issues SET unit_price = ? WHERE id = ?', price, id);
  audit.record({
    userId: req.user ? req.user.id : null,
    entity: 'tyre_battery_issues',
    entityId: id,
    action: 'price_override',
    before: { unit_price: row.unit_price },
    after: { unit_price: price },
  });
  res.json({ ok: true, id, unit_price: price });
}));

module.exports = router;
