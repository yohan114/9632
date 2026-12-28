'use strict';

const express = require('express');
const oilRepo = require('../db/repos/oilRepo');
const { requireCap, hasCap } = require('../lib/auth');
const { isAdmin } = require('../lib/access_rules');
const { require_, toInt, toNum } = require('../lib/http');
const costing = require('../lib/costing');
const emitter = require('../lib/emitter');
const { sendXlsx } = require('../lib/export');

const lubricants = require('../lib/lubricants');

const router = express.Router();

// ---- Improvement plan, Step 2: one store's oil for someone kept to it ---------------------------
// The book below was written for one company store: its stock figure, reorder level and counts are
// the company's. With the workshops kept apart and more than one store, someone outside head office
// sees their own store — its shelf (src/lib/stock.js), its own reorder levels, its own movements —
// and counts it in the Stock panel. Products, prices and names stay the company's.

// ---- naming: which lubricant is this? -------------------------------------
// Every product now carries the code the unified catalogue minted for it (OIL-0001…), and a
// name written any other way is remembered until somebody says what it is. Nothing is guessed:
// "HD 68 Oil (Valvoline)" and "HD-68 Hy/Oil Caltex" are two real oils, so a bare "HD-68 Oil"
// on a receipt is an open question, not a match.

router.get('/',
  oilRepo.read(async (_req, res, repo) => res.json(await repo.catalogue())));

router.get('/lubricants',
  oilRepo.read(async (_req, res, repo) => res.json((await repo.catalogue()))));

/** Names seen on requests, receipts, issues and transfers that resolve to no product yet. */
router.get('/aliases/unresolved',
  oilRepo.read(async (req, res, repo) => {
  const rows = (await repo.unresolvedAliases(toInt(req.query.limit, 200)));
  // What each unidentified name is holding, counted through the SAME identity the alias uses.
  // Matching on the stored item_key or on a LIKE would not do: stock.js's key strips brackets,
  // so "HD 68 Oil (Valvoline)" and a bare "HD-68 Oil" share one key while being two different
  // questions — and a name's tally would swallow movements that belong to a product already
  // identified. Grouped in JS because the rule lives in one place, not in SQL as well.
  const tally = new Map();
  for (const m of (await repo.all(
    `SELECT item_name, kind, qty, counts, txn_date FROM stock_moves
      WHERE section = 'oil' AND item_name IS NOT NULL AND TRIM(item_name) <> ''`))) {
    const key = lubricants.normLube(m.item_name);
    const t = tally.get(key) || { moves: 0, net: 0, counting: 0, first: null, last: null };
    t.moves++;
    t.net += (m.kind === 'out' ? -1 : 1) * (Number(m.qty) || 0);
    if (m.counts) t.counting++;
    if (m.txn_date && (!t.first || m.txn_date < t.first)) t.first = m.txn_date;
    if (m.txn_date && (!t.last || m.txn_date > t.last)) t.last = m.txn_date;
    tally.set(key, t);
  }
  for (const r of rows) {
    const t = tally.get(r.raw_norm) || { moves: 0, net: 0, counting: 0, first: null, last: null };
    r.moves = t.moves;
    r.qty_outside_balance = Math.round(t.net * 10) / 10;
    r.counting = t.counting;      // how many of them are in the balance right now
    r.first_seen = t.first;
    r.last_seen = t.last;         // when it was used tells you which era's stock it was
  }
  // Ruled out, and kept visible: a name marked "not a lubricant" by mistake would otherwise be
  // unreachable from the screen that marked it.
  const ruledOut = (await repo.notLubricantAliases(toInt(req.query.limit, 200)));
  for (const r of ruledOut) {
    const t = tally.get(r.raw_norm);
    r.moves = t ? t.moves : 0;
  }
  res.json({ unresolved: rows, not_lubricant: ruledOut, catalogue: (await repo.catalogue()) });
}));

/** Say what a remembered name is — or clear it back to unknown (product_id null). */
router.patch('/aliases/:id', requireCap('oil.identity.resolve'),
  oilRepo.write('patch:/aliases/:id', async (req, res, repo) => {
  const id = toInt(req.params.id);
  const before = (await repo.get('SELECT * FROM lubricant_aliases WHERE id = ?', id));
  if (!before) return res.status(404).json({ error: 'Name not found' });
  const productId = toInt(req.body.product_id) || null;
  if (productId && !(await repo.get('SELECT id FROM products WHERE id = ?', productId))) {
    return res.status(400).json({ error: 'No such lubricant' });
  }
  // `reset` puts a name back to unidentified. Without it, no product means "decided: this is
  // not a lubricant" — which is a different answer from "nobody has looked yet".
  const reset = req.body.reset === true || req.body.reset === 'true';
  const row = (await repo.setAlias(id, productId, req.user.username, { reset }));
  (await repo.audit({ userId: req.user.id, entity: 'lubricant_alias', entityId: id,
    action: reset ? 'reopen' : (productId ? 'resolve' : 'not_a_lubricant'),
    before: { product_id: before.product_id, resolved: before.resolved },
    after: { product_id: productId, raw_text: before.raw_text } }));
  res.json(row);
}));


// ---- products -------------------------------------------------------------
router.get('/products',
  oilRepo.read(async (req, res, repo) => {
  const [rows, balMap, own] = await Promise.all([
    repo.all('SELECT * FROM products ORDER BY name'),
    repo.allBalances(),
    repo.ownStore(req.user),
  ]);
  for (const p of rows) p.current_balance = balMap.get(Number(p.id)) ?? 0;
  // Step 2c: kept to your own store, its quantity — not the company's one figure.
  if (own) for (const p of (await repo.onOwnShelf(req.user, rows))) p.current_balance = p.stock_qty;
  res.json(rows);
}));

router.post('/products', requireCap('oil.products.edit'),
  oilRepo.write('post:/products', async (req, res, repo) => {
  const b = req.body;
  require_(b, ['name']);
  const result = (await repo.tx(async () => {
    const info = (await repo.insert(
      `INSERT INTO products (code, name, sheet_name, unit, category, reorder_level, unit_price) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      b.code || null, b.name, b.sheet_name || null, b.unit || 'L', b.category || null, toNum(b.reorder_level, 0),
      b.unit_price === undefined || b.unit_price === '' ? null : toNum(b.unit_price)
    ));
    const pid = info.lastInsertRowid;
    if (b.unit_price !== undefined && b.unit_price !== '' && b.unit_price !== null) {
      (await repo.run('INSERT INTO product_prices (product_id, unit_price, effective_from) VALUES (?, ?, ?)',
        pid, toNum(b.unit_price), new Date().toISOString().slice(0, 10)));
    }
    return pid;
  }));
  (await repo.audit({ userId: req.user.id, entity: 'product', entityId: result, action: 'create' }));
  res.status(201).json((await repo.get('SELECT * FROM products WHERE id = ?', result)));
}));

router.patch('/products/:id', requireCap('oil.products.edit'),
  oilRepo.write('patch:/products/:id', async (req, res, repo) => {
  const id = toInt(req.params.id);
  const before = (await repo.get('SELECT * FROM products WHERE id = ?', id));
  if (!before) return res.status(404).json({ error: 'Product not found' });
  const b = req.body;
  (await repo.tx(async () => {
    const sets = [];
    const params = [];
    for (const c of ['code', 'name', 'sheet_name', 'unit', 'category', 'reorder_level', 'unit_price']) {
      if (b[c] !== undefined) { sets.push(`${c} = ?`); params.push(b[c]); }
    }
    if (sets.length) (await repo.run(`UPDATE products SET ${sets.join(', ')} WHERE id = ?`, ...params, id));
    if (b.unit_price !== undefined && b.unit_price !== '' && b.unit_price !== null && Number(b.unit_price) !== before.unit_price) {
      (await repo.run('INSERT INTO product_prices (product_id, unit_price, effective_from) VALUES (?, ?, ?)',
        id, toNum(b.unit_price), new Date().toISOString().slice(0, 10)));
    }
  }));
  const after = (await repo.get('SELECT * FROM products WHERE id = ?', id));
  (await repo.audit({ userId: req.user.id, entity: 'product', entityId: id, action: 'update', before, after }));
  res.json(after);
}));

router.get('/products/:id/prices',
  oilRepo.read(async (req, res, repo) =>
  res.json((await repo.all('SELECT * FROM product_prices WHERE product_id = ? ORDER BY effective_from DESC, id DESC', toInt(req.params.id))))));

router.post('/products/:id/prices', requireCap('oil.prices.edit'),
  oilRepo.write('post:/products/:id/prices', async (req, res, repo) => {
  const id = toInt(req.params.id);
  require_(req.body, ['unit_price']);
  const eff = req.body.effective_from || new Date().toISOString().slice(0, 10);
  (await repo.tx(async () => {
    (await repo.run('INSERT INTO product_prices (product_id, unit_price, effective_from) VALUES (?, ?, ?)', id, toNum(req.body.unit_price), eff));
    (await repo.run('UPDATE products SET unit_price = ? WHERE id = ?', toNum(req.body.unit_price), id));
  }));
  (await repo.audit({ userId: req.user.id, entity: 'product_price', entityId: id, action: 'create' }));
  res.status(201).json((await repo.get('SELECT * FROM products WHERE id = ?', id)));
}));

// ---- ledger ---------------------------------------------------------------
router.get('/ledger',
  oilRepo.read(async (req, res, repo) => {
  const clauses = [];
  const params = [];
  if (req.query.id) { clauses.push('sl.id = ?'); params.push(toInt(req.query.id)); }
  if (req.query.product_id) { clauses.push('sl.product_id = ?'); params.push(toInt(req.query.product_id)); }
  if (req.query.asset_id) { clauses.push('sl.asset_id = ?'); params.push(toInt(req.query.asset_id)); }
  if (req.query.from) { clauses.push('sl.txn_date >= ?'); params.push(req.query.from); }
  if (req.query.to) { clauses.push('sl.txn_date <= ?'); params.push(req.query.to); }
  { const own = (await repo.storeFilter(req.user, 'sl.store_id')); if (own.sql) { clauses.push(own.sql); params.push(...own.params); } }
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  res.json((await repo.all(
    `SELECT sl.*, pr.name AS product_name, pr.unit, a.code AS asset_code FROM stock_ledger sl
       JOIN products pr ON pr.id = sl.product_id LEFT JOIN assets a ON a.id = sl.asset_id
       ${where} ORDER BY sl.id DESC LIMIT ${toInt(req.query.limit, 300)}`, ...params)));
}));

router.post('/ledger', requireCap('oil.ledger.post'),
  oilRepo.write('post:/ledger', async (req, res, repo, notify) => {
  const b = req.body;
  require_(b, ['product_id', 'kind', 'qty']);
  // Single source of truth for service lubricants: they may ONLY be issued through the
  // Service form (which tags them consumer_type='service' and owns the cost). Blocking it
  // here removes the second entry point, so a service's oil can never be double-counted.
  if (b.consumer_type === 'service') {
    return res.status(400).json({ error: 'Service lubricants must be entered on the Service record, not as a manual oil issue — this keeps each service\'s oil cost in one place.' });
  }
  // RETIRED (owner, 2026-08-21): handing lubricants out has ONE door — Stores → Issue. The Oil
  // section kept a second one, so the same drum could be written down twice and its cost land in
  // two different places. Receipts, openings, counts and adjustments still belong here; only the
  // handover moved. Stores can find every lubricant by name now, which is what made this possible.
  if (b.kind === 'issue') {
    return res.status(400).json({ error: 'Lubricants are issued from Stores → Issue now, not here. That way one handover is recorded once, and its cost reaches the job and the vehicle.' });
  }
  const productId = toInt(b.product_id);
  if (!(await repo.get('SELECT id FROM products WHERE id = ?', productId))) return res.status(400).json({ error: 'Unknown product' });
  const qtyMag = Math.abs(toNum(b.qty, 0));
  const prev = (await repo.currentBalance(productId));
  let signed;
  let balanceAfter;
  switch (b.kind) {
    case 'receipt':
    case 'transfer': signed = qtyMag; balanceAfter = prev + qtyMag; break;
    case 'issue': signed = -qtyMag; balanceAfter = prev - qtyMag; break;
    case 'opening':
    case 'adjustment': balanceAfter = qtyMag; signed = qtyMag - prev; break;
    default: return res.status(400).json({ error: 'Invalid kind' });
  }
  // Stage 4: an opening or an adjustment sets the whole company's figure — not with several stores.
  if (['opening', 'adjustment'].includes(b.kind) && (await repo.wholeCountRefusal())) {
    return res.status(409).json({ error: (await repo.wholeCountRefusal()) });
  }
  const txnDate = b.txn_date || new Date().toISOString().slice(0, 10);
  let assetId = toInt(b.asset_id);
  let unresolved = null;
  if (!assetId && toInt(b.job_id)) { const j = (await repo.get('SELECT asset_id FROM job_cards WHERE id = ?', toInt(b.job_id))); assetId = j ? j.asset_id : null; }
  if (!assetId && b.asset) {
    const r = (await repo.resolveAsset(b.asset, { source: 'oil' }));
    assetId = r.assetId;
    if (!r.resolved) unresolved = { aliasId: r.aliasId, raw: b.asset };
  }
  const unitPrice = b.unit_price === undefined || b.unit_price === '' ? (await costing.productPriceOnAsync(repo, productId, txnDate)) : toNum(b.unit_price);
  // Rollup period + guards. Service-consumed oil is accounted under the service record's
  // cost, so it is NOT rolled into the vehicle's oil_cost bucket (avoids double count).
  const [yr, mo] = txnDate.split('-').map((n) => parseInt(n, 10));
  const validPeriod = /^\d{4}-\d{2}-\d{2}/.test(txnDate) && yr >= 1900 && mo >= 1 && mo <= 12;
  const isService = b.consumer_type === 'service';
  const lineCost = qtyMag * (unitPrice || 0);

  const oilSiteAttr = (await repo.siteAtDate(assetId, txnDate, {
    explicitProjectId: toInt(b.project_id),
    jobCardId: toInt(b.job_id),
  }));

  const ledgerId = (await repo.tx(async () => {
    const info = (await repo.insert(
      `INSERT INTO stock_ledger (product_id, kind, qty, balance_after, unit_price, asset_id, project_id, project_id_source, job_id, consumer, consumer_type, mr_no, mtn_no, txn_date, note, store_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      productId, b.kind, signed, balanceAfter, unitPrice == null ? null : unitPrice, assetId || null,
      oilSiteAttr.project_id, oilSiteAttr.project_id_source, toInt(b.job_id), b.consumer || null, b.consumer_type || null, b.mr_no || null, b.mtn_no || null, txnDate, b.note || null,
      (await repo.entryStore(req.user, toInt(b.job_id), txnDate))   // Stage 4: the job's store, else the writer's
    ));
    // Keep the denormalised balance in lock-step with the ledger (source of truth stays
    // balance_after; stock_qty simply mirrors the latest balance so lookups are cheap).
    (await repo.run('UPDATE products SET stock_qty = ? WHERE id = ?', balanceAfter, productId));
    // Stores plan, Part 3: the store's shelf now, not at the next rebuild.
    (await repo.syncLedger(info.lastInsertRowid));
    // Issue to a vehicle → roll the oil cost into that month's bucket (component += Δ,
    // total += Δ; single basis qty × unit_price — see lib vehicle_monthly_costs invariant).
    if (b.kind === 'issue' && assetId && validPeriod && !isService) {
      (await repo.run(
        `INSERT INTO vehicle_monthly_costs (asset_id, year, month, oil_cost, total_cost)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(asset_id, year, month) DO UPDATE SET
           oil_cost = oil_cost + excluded.oil_cost,
           total_cost = total_cost + excluded.oil_cost,
           updated_at = CURRENT_TIMESTAMP`,
        assetId, yr, mo, lineCost, lineCost
      ));
    }
    return info.lastInsertRowid;
  }));
  (await repo.audit({ userId: req.user.id, entity: 'stock_ledger', entityId: ledgerId, action: 'create', after: { kind: b.kind, balance: balanceAfter } }));
  notify(() => emitter.emit('oil_updated', { product_id: productId, kind: b.kind, balance: balanceAfter, asset_id: assetId || null }));
  notify(() => emitter.emit('dashboard_refresh', { reason: 'oil_' + b.kind, asset_id: assetId || null, year: yr, month: mo }));
  res.status(201).json({ ledger: (await repo.get('SELECT * FROM stock_ledger WHERE id = ?', ledgerId)), unresolved });
}));

router.get('/balances',
  oilRepo.read(async (req, res, repo) => {
  const [rows, balMap] = await Promise.all([
    repo.all('SELECT id, code, name, unit, reorder_level FROM products ORDER BY name'),
    repo.allBalances(),
  ]);
  for (const p of rows) p.stock_qty = balMap.get(Number(p.id)) ?? 0;
  res.json((await repo.onOwnShelf(req.user, rows)).map((p) => ({ product_id: p.id, name: p.name, unit: p.unit, balance: p.stock_qty, reorder_level: p.reorder_level })));
}));

// ---- stock summary / low stock / consumption (oil-stock page) --------------
// green OK / orange Low / red Critical, by stock_qty vs reorder_level.
const oilStatus = (qty, reorder) => (qty <= 0 ? 'critical' : (reorder > 0 && qty <= reorder ? 'low' : 'ok'));
const OIL_STOCK_COLS = `id, code, name, sheet_name, unit, category, COALESCE(reorder_level,0) AS reorder_level,
  COALESCE(unit_price,0) AS unit_price, COALESCE(stock_qty,0) AS stock_qty,
  ROUND(COALESCE(stock_qty,0) * COALESCE(unit_price,0), 2) AS total_value`;

// Products with current stock + valuation, grouped by category, plus headline totals.
router.get('/stock-summary',
  oilRepo.read(async (req, res, repo) => {
  const products = (await repo.onOwnShelf(req.user, (await repo.all(`SELECT ${OIL_STOCK_COLS} FROM products WHERE active = TRUE ORDER BY category, name`))));
  const groups = {};
  let totalLitres = 0, totalValue = 0, lowCount = 0;
  for (const p of products) {
    p.status = oilStatus(p.stock_qty, p.reorder_level);
    totalLitres += p.stock_qty; totalValue += p.total_value;
    if (p.status !== 'ok') lowCount++;
    const c = p.category || 'other';
    if (!groups[c]) groups[c] = { category: c, litres: 0, value: 0, count: 0, products: [] };
    groups[c].products.push(p); groups[c].litres += p.stock_qty; groups[c].value += p.total_value; groups[c].count++;
  }
  const round2 = (n) => Math.round(n * 100) / 100;
  res.json({
    summary: { total_products: products.length, total_litres: round2(totalLitres), total_value: round2(totalValue), low_stock_count: lowCount },
    groups: Object.values(groups).map((g) => ({ ...g, litres: round2(g.litres), value: round2(g.value) })),
  });
}));

// Products at or below their reorder level (or out of stock).
router.get('/low-stock',
  oilRepo.read(async (req, res, repo) => {
  const rows = (await repo.onOwnShelf(req.user, (await repo.all(`SELECT ${OIL_STOCK_COLS} FROM products WHERE active = TRUE`))))
    .filter((r) => r.stock_qty <= 0 || (r.reorder_level > 0 && r.stock_qty <= r.reorder_level))
    .sort((a, b) => (a.stock_qty - a.reorder_level) - (b.stock_qty - b.reorder_level) || String(a.name).localeCompare(String(b.name)));
  for (const r of rows) r.status = oilStatus(r.stock_qty, r.reorder_level);
  res.json(rows);
}));

// Oil consumption for one month: issued litres + cost by product, category and vehicle.
// Physical consumption, so ALL non-voided issues count (voided entries excluded).
router.get('/consumption/:year/:month',
  oilRepo.read(async (req, res, repo) => {
  const year = toInt(req.params.year), month = toInt(req.params.month);
  if (!(year >= 1900 && month >= 1 && month <= 12)) return res.status(400).json({ error: 'Invalid year/month' });
  const ym = String(year) + '-' + String(month).padStart(2, '0'); // 'YYYY-MM'
  const CONS = `SUM(ABS(sl.qty))`;
  const COST = `SUM(ABS(sl.qty) * COALESCE(sl.unit_price, p.unit_price, 0))`;
  const own = (await repo.storeFilter(req.user, 'sl.store_id'));
  const where = `sl.kind = 'issue' AND COALESCE(sl.voided,FALSE) = FALSE AND substr(CAST(sl.txn_date AS TEXT),1,7) = ?${own.sql ? ` AND ${own.sql}` : ''}`;
  const by_product = (await repo.all(
    `SELECT p.id AS product_id, p.name, p.category, p.unit, ROUND(${CONS},2) AS litres, ROUND(${COST},2) AS cost
       FROM stock_ledger sl JOIN products p ON p.id = sl.product_id
      WHERE ${where} GROUP BY p.id ORDER BY litres DESC`, ym, ...own.params));
  const by_category = (await repo.all(
    `SELECT COALESCE(p.category,'other') AS category, ROUND(${CONS},2) AS litres, ROUND(${COST},2) AS cost
       FROM stock_ledger sl JOIN products p ON p.id = sl.product_id
      WHERE ${where} GROUP BY 1 ORDER BY litres DESC`, ym, ...own.params));
  const by_vehicle = (await repo.all(
    `SELECT sl.asset_id, a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
            ROUND(${CONS},2) AS litres, ROUND(${COST},2) AS cost
       FROM stock_ledger sl JOIN products p ON p.id = sl.product_id LEFT JOIN assets a ON a.id = sl.asset_id
      WHERE ${where} AND sl.asset_id IS NOT NULL GROUP BY sl.asset_id, a.id ORDER BY litres DESC LIMIT 50`, ym, ...own.params));
  res.json({ year, month, by_product, by_category, by_vehicle });
}));

// ---- stock counts ---------------------------------------------------------
router.get('/counts',
  oilRepo.read(async (req, res, repo) => {
  { const no = (await repo.ownStore(req.user) ? await repo.wholeCountRefusal() : null); if (no) return res.status(409).json({ error: no }); }
  const clauses = [];
  const params = [];
  if (req.query.period) { clauses.push('sc.period = ?'); params.push(req.query.period); }
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  res.json((await repo.all(`SELECT sc.*, pr.name AS product_name FROM stock_counts sc JOIN products pr ON pr.id = sc.product_id ${where} ORDER BY sc.period DESC, pr.name`, ...params)));
}));

router.post('/counts', requireCap('oil.count'),
  oilRepo.write('post:/counts', async (req, res, repo, notify) => {
  const b = req.body;
  require_(b, ['product_id', 'period', 'counted_qty']);
  { const no = (await repo.companyCountsRefusal(req.user)); if (no) return res.status(409).json({ error: no }); }
  // Stage 4: posting the count sets the whole company's figure — not with several stores.
  if (b.post_adjustment && (await repo.wholeCountRefusal())) return res.status(409).json({ error: (await repo.wholeCountRefusal()) });
  const productId = toInt(b.product_id);
  if (b.post_adjustment) {
    if (!isAdmin(req.user) && !hasCap(req.user, 'stores.count.approve')) {
      return res.status(403).json({ error: 'Posting a stock count adjustment requires stores.count.approve.' });
    }
    if (!isAdmin(req.user)) {
      const existing = await repo.get('SELECT counted_by FROM stock_counts WHERE product_id = ? AND period = ?', productId, b.period);
      const countedByUserId = toInt(b.counted_by_user_id);
      const standInId = toInt(b.stand_in_for);
      const selfIds = [Number(req.user.id), standInId].filter(Boolean);
      const counterLabel = String(b.counted_by || existing?.counted_by || '').trim();
      const selfLabels = [req.user.username, req.user.fullName, req.user.full_name]
        .filter(Boolean)
        .map((v) => String(v).trim().toLowerCase());
      const isSelfById = Boolean(countedByUserId && selfIds.includes(countedByUserId));
      const isSelfByLabel = Boolean(counterLabel && selfLabels.includes(counterLabel.toLowerCase()));
      const missingIndependentCounter = !countedByUserId && !counterLabel;
      if (isSelfById || isSelfByLabel || missingIndependentCounter) {
        return res.status(403).json({
          error: 'Segregation of duties: someone other than the person who recorded the oil stock count must approve and post the adjustment.',
          own_request: true,
        });
      }
    }
  }
  const counted = toNum(b.counted_qty, 0);
  const book = (await repo.currentBalance(productId));
  const variance = counted - book;
  const result = (await repo.tx(async () => {
    (await repo.run(
      `INSERT INTO stock_counts (product_id, period, book_qty, counted_qty, variance, note, counted_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(product_id, period) DO UPDATE SET book_qty=excluded.book_qty, counted_qty=excluded.counted_qty,
         variance=excluded.variance, note=excluded.note, counted_by=excluded.counted_by`,
      productId, b.period, book, counted, variance, b.note || null, b.counted_by || null
    ));
    if (b.post_adjustment && variance !== 0) {
      (await repo.run(
        `INSERT INTO stock_ledger (product_id, kind, qty, balance_after, txn_date, note)
         VALUES (?, 'adjustment', ?, ?, ?, ?)`,
        productId, variance, counted, new Date().toISOString().slice(0, 10), `Stock count adjustment ${b.period}`
      ));
      // Keep the denormalised balance in step with the adjustment.
      (await repo.run('UPDATE products SET stock_qty = ? WHERE id = ?', counted, productId));
    }
    return (await repo.get('SELECT * FROM stock_counts WHERE product_id = ? AND period = ?', productId, b.period));
  }));
  (await repo.audit({ userId: req.user.id, entity: 'stock_count', entityId: result.id, action: 'create' }));
  if (b.post_adjustment && variance !== 0) notify(() => emitter.emit('oil_updated', { product_id: productId, kind: 'adjustment', balance: counted }));
  res.status(201).json(result);
}));

// ---- forecast -------------------------------------------------------------
router.get('/forecast',
  oilRepo.read(async (req, res, repo) => {
  res.json((await repo.forecast(req.user)));
}));

router.get('/export/ledger.xlsx',
  oilRepo.read(async (req, res, repo) => {
  const own = (await repo.storeFilter(req.user, 'sl.store_id'));
  const rows = (await repo.all(`SELECT sl.txn_date, pr.name AS product, sl.kind, sl.qty, sl.balance_after, sl.unit_price, a.code AS asset FROM stock_ledger sl JOIN products pr ON pr.id=sl.product_id LEFT JOIN assets a ON a.id=sl.asset_id
                     ${own.sql ? `WHERE ${own.sql}` : ''} ORDER BY sl.id DESC`, ...own.params));
  await sendXlsx(res, 'oil-ledger.xlsx', [{
    name: 'Ledger',
    columns: [
      { header: 'Date', key: 'txn_date' }, { header: 'Product', key: 'product' },
      { header: 'Kind', key: 'kind' }, { header: 'Qty', key: 'qty' },
      { header: 'Balance', key: 'balance_after' }, { header: 'Unit Price', key: 'unit_price' },
      { header: 'Asset', key: 'asset' },
    ], rows,
  }]);
}));

module.exports = router;
