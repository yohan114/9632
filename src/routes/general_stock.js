'use strict';

// General Stock — items in store_items with is_general = 1 (stationery, tools,
// safety gear, cleaning supplies, general consumables). Stock movements are
// recorded in general_item_txns; every change emits 'stock_updated' so live
// clients can refresh. Mounted under requireModule('stores') in server.js.

const express = require('express');
const { get, all, run, tx } = require('../db');
const { requireCap } = require('../lib/auth');
const { asyncHandler, require_, toInt, toNum } = require('../lib/http');
const audit = require('../lib/audit');
const emitter = require('../lib/emitter');
const categories = require('../lib/categories');
const stores = require('../lib/stores');
const scope = require('../lib/scope');
const stock = require('../lib/stock');
const siteAttribution = require('../lib/site_attribution');

const router = express.Router();

// green OK / orange Low / red Critical
const statusOf = (balance, min) => (balance <= 0 ? 'critical' : (balance <= (Number(min) || 0) ? 'low' : 'ok'));

// Improvement plan, Step 2: the balance and minimum on store_items are the company's. Someone kept
// to their own store (src/lib/scope.js) is shown that store's shelf (src/lib/stock.js) and the
// level it reorders at; the catalogue itself — names, numbers, prices — stays the company's.
function onOwnShelf(user, rows) {
  const store = scope.ownStore(user);
  if (!store) return rows;
  const shelves = {};
  const shelf = (sec) => shelves[sec] || (shelves[sec] = { bal: stock.storeBalances(sec, store), lvl: stock.storeLevels(sec, store) });
  for (const r of rows) {
    const sec = stock.sectionOf(r.category);
    const key = stock.itemKey(sec, r.name);
    r.balance = shelf(sec).bal.get(key) || 0;
    r.min_stock = shelf(sec).lvl.get(key) || 0;
    r.total_value = Math.round(r.balance * (Number(r.unit_cost) || 0) * 100) / 100;
    r.status = statusOf(r.balance, r.min_stock);
  }
  return rows;
}
const isLow = (r) => r.balance <= (Number(r.min_stock) || 0);

// total_value is a generated column (absent from PRAGMA table_info) — compute it
// explicitly so the SELECT is unambiguous regardless of the SQLite build.
const ITEM_COLS = `id, item_no, name, category, category_id, unit, balance, min_stock,
  COALESCE(unit_cost, 0) AS unit_cost, ROUND(balance * COALESCE(unit_cost, 0), 2) AS total_value,
  rack AS location, part_number, description,
  (SELECT sub.name FROM item_categories sub WHERE sub.id = store_items.category_id) AS sub_category`;

// One item with its computed status attached.
const oneItem = (id, user) => {
  const r = get(`SELECT ${ITEM_COLS} FROM store_items WHERE id = ?`, id);
  if (r) { r.status = statusOf(r.balance, r.min_stock); onOwnShelf(user, [r]); }
  return r;
};

// ---- list -----------------------------------------------------------------
router.get('/items', asyncHandler(async (req, res) => {
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (b2Pg.isPg()) return res.json(await b2Pg.generalStockItems(req.user, req.query || {}));
  const clauses = ['is_general = 1'];
  const params = [];
  if (req.query.q) {
    const like = '%' + String(req.query.q).trim() + '%';
    clauses.push('(name LIKE ? OR item_no LIKE ? OR category LIKE ? OR part_number LIKE ?)');
    params.push(like, like, like, like);
  }
  if (req.query.category) { clauses.push('category = ?'); params.push(req.query.category); }
  const own = !!scope.ownStore(req.user);
  if (req.query.low_stock === '1' && !own) clauses.push('balance <= COALESCE(min_stock, 0)');
  const rows = all(
    `SELECT ${ITEM_COLS} FROM store_items WHERE ${clauses.join(' AND ')} ORDER BY name LIMIT ${toInt(req.query.limit, 1000)}`,
    ...params
  );
  for (const r of rows) r.status = statusOf(r.balance, r.min_stock);
  onOwnShelf(req.user, rows);
  res.json(own && req.query.low_stock === '1' ? rows.filter(isLow) : rows);
}));

// Distinct categories (for the filter dropdown).
router.get('/categories', asyncHandler(async (req, res) => {
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (b2Pg.isPg()) return res.json(await b2Pg.generalStockCategories(req.user));
  res.json(all(`SELECT category, COUNT(*) n FROM store_items WHERE is_general = 1 AND category IS NOT NULL AND TRIM(category) <> '' GROUP BY category ORDER BY category`).map((r) => r.category));
}));

// ---- single item + full ledger --------------------------------------------
router.get('/items/:id', asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (b2Pg.isPg()) {
    const item = await b2Pg.generalStockItem(req.user, id);
    if (!item) return res.status(404).json({ error: 'Item not found' });
    return res.json(item);
  }
  const item = get(`SELECT ${ITEM_COLS} FROM store_items WHERE id = ? AND is_general = 1`, id);
  if (!item) return res.status(404).json({ error: 'Item not found' });
  item.status = statusOf(item.balance, item.min_stock);
  onOwnShelf(req.user, [item]);
  const own = scope.storeFilter(req.user, 't.store_id');
  // Newest movement first, BY DATE. Ordering on the row id instead put imported history in
  // whatever order it happened to be loaded, so the running balance beside it read as though
  // it jumped about — an item's ledger has rows from several imports interleaved.
  // The machine comes with it: on an issue, who it went to is the point of the line.
  const ledger = all(
    `SELECT t.id, t.txn_type, t.qty, t.balance_after, t.unit_price, t.ref, t.txn_date, t.created_at, t.source,
            a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec, j.job_no
       FROM general_item_txns t
       LEFT JOIN assets a ON a.id = t.asset_id
       LEFT JOIN job_cards j ON j.id = t.job_id
      WHERE t.store_item_id = ?${own.sql ? ` AND ${own.sql}` : ''}
      ORDER BY date(t.txn_date) DESC, t.id DESC LIMIT 500`, id, ...own.params);
  res.json({ item, ledger });
}));

// ---- create ---------------------------------------------------------------
router.post('/items', requireCap('general.items.edit'), asyncHandler(async (req, res) => {
  const b = req.body;
  require_(b, ['name']);
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (b2Pg.isPg()) return res.status(201).json(await b2Pg.createGeneralStockItem(req.user, b));
  const givenNo = b.item_no && String(b.item_no).trim();
  const opening = toNum(b.balance, 0);
  const unitCost = toNum(b.unit_cost, 0);
  const result = tx(() => {
    const cat = categories.resolve(b);
    const info = run(
      `INSERT INTO store_items (name, category, category_id, unit, min_stock, balance, unit_cost, rack, part_number, description, is_general, item_no, catalogue_kind)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 'general')`,
      b.name, cat.category, cat.category_id, b.unit || 'nos', toNum(b.min_stock, 0), opening, unitCost,
      b.location || b.rack || null, b.part_number || null, b.description || null, givenNo || null
    );
    const id = info.lastInsertRowid;
    // Auto item number: GS-0001 …
    if (!givenNo) run(`UPDATE store_items SET item_no = ? WHERE id = ?`, 'GS-' + String(id).padStart(4, '0'), id);
    // Record the opening balance as a ledger row so history is complete.
    // Stage 4: in the store of whoever added it.
    if (opening > 0) {
      const t = run(
        `INSERT INTO general_item_txns (store_item_id, txn_type, qty, balance_after, unit_price, ref, txn_date, store_id)
         VALUES (?, 'opening', ?, ?, ?, 'opening', date('now'), ?)`, id, opening, opening, unitCost || null, stores.homeStore(req.user)).lastInsertRowid;
      require('../lib/stock').sync({ general_item_txns: [t] });      // stores plan, Part 3: on the shelf now
    }
    return id;
  });
  audit.record({ userId: req.user.id, entity: 'store_item', entityId: result, action: 'create', after: { name: b.name, is_general: 1 } });
  emitter.emit('stock_updated', { item_id: result, action: 'create' });
  res.status(201).json(oneItem(result, req.user));
}));

// ---- adjust stock ---------------------------------------------------------
router.post('/items/:id/adjust', requireCap('general.stock.adjust'), asyncHandler(async (req, res) => {
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (b2Pg.isPg()) {
    const { workshopDb } = require('../db/runtime');
    const authRepo = require('../db/repos/authRepo');
    const ws = await workshopDb(req.user);
    const s = ws.schema;
    const id = toInt(req.params.id);
    const item = await ws.get(`SELECT id, name, balance, min_stock, unit_cost FROM ${s}.store_items WHERE id = ? AND is_general = TRUE`, [id]);
    if (!item) return res.status(404).json({ error: 'Item not found' });
    const b = req.body || {};
    const rawKind = String(b.txn_type || b.kind || '').toLowerCase();
    const kind = rawKind === 'in' ? 'receipt' : rawKind === 'out' ? 'issue' : (['receipt', 'issue', 'adjustment'].includes(rawKind) ? rawKind : null);
    if (!kind) return res.status(400).json({ error: 'txn_type must be receipt, issue or adjustment' });
    const qtyMag = Math.abs(toNum(b.qty, 0));
    if (kind !== 'adjustment' && !(qtyMag > 0)) return res.status(400).json({ error: 'Enter a quantity greater than 0' });
    const jobId = b.job_id != null && b.job_id !== '' ? toInt(b.job_id) : null;
    let job = null;
    if (jobId) {
      job = await ws.get(`SELECT id, job_no, status, asset_id, project_id FROM ${s}.job_cards WHERE id = ?`, [jobId]);
      if (!job) return res.status(400).json({ error: 'Unknown job_id' });
    }
    const prev = Number(item.balance) || 0;
    let signed;
    let balanceAfter;
    if (kind === 'receipt') { signed = qtyMag; balanceAfter = prev + qtyMag; }
    else if (kind === 'issue') { signed = -qtyMag; balanceAfter = prev - qtyMag; }
    else { balanceAfter = qtyMag; signed = qtyMag - prev; }
    const explicitPrice = b.unit_price === '' || b.unit_price == null ? null : toNum(b.unit_price);
    const txnPrice = explicitPrice != null ? explicitPrice : ((kind === 'issue' || jobId) && item.unit_cost != null ? Number(item.unit_cost) : null);
    const assetId = toInt(b.asset_id) || (job ? job.asset_id : null);
    const projectId = toInt(b.project_id) || (job ? job.project_id : null);
    const txnDate = b.txn_date || new Date().toISOString().slice(0, 10);
    await ws.withTransaction(async (txDb) => {
      await txDb.run(
        `INSERT INTO ${s}.general_item_txns (store_item_id, txn_type, qty, balance_after, unit_price, asset_id, project_id, job_id, ref, txn_date)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [id, kind, signed, balanceAfter, txnPrice, assetId || null, projectId || null, jobId || null, b.reason || b.ref || b.note || null, txnDate]
      );
      await txDb.run(`UPDATE ${s}.store_items SET balance = ? WHERE id = ?`, [balanceAfter, id]);
    });
    await authRepo.auditAsync({
      userId: req.user.id, entity: 'store_item', entityId: id, action: 'stock_adjust',
      after: { kind, qty: signed, balance: balanceAfter, job_id: jobId }, reason: b.reason || b.note || null,
    }).catch(() => {});
    emitter.emit('stock_updated', { item_id: id, action: 'adjust', kind, balance: balanceAfter });
    const updated = await ws.get(`SELECT * FROM ${s}.store_items WHERE id = ?`, [id]);
    return res.status(201).json({ ...updated, balance: Number(updated.balance || 0), unit_cost: updated.unit_cost == null ? null : Number(updated.unit_cost) });
  }
  const id = toInt(req.params.id);
  const item = get('SELECT id, name, balance, min_stock, unit_cost FROM store_items WHERE id = ? AND is_general = 1', id);
  if (!item) return res.status(404).json({ error: 'Item not found' });
  const b = req.body;
  const kind = ['receipt', 'issue', 'adjustment'].includes(b.txn_type) ? b.txn_type : null;
  if (!kind) return res.status(400).json({ error: 'txn_type must be receipt, issue or adjustment' });
  const qtyMag = Math.abs(toNum(b.qty, 0));
  if (kind !== 'adjustment' && !(qtyMag > 0)) return res.status(400).json({ error: 'Enter a quantity greater than 0' });

  const jobId = b.job_id != null && b.job_id !== '' ? toInt(b.job_id) : null;
  let job = null;
  if (jobId) {
    const refuse = scope.jobRefusal(req.user, jobId);
    if (refuse) return res.status(refuse.status || 403).json({ error: refuse.error });
    job = get('SELECT id, job_no, status, asset_id, partial_closed_at FROM job_cards WHERE id = ?', jobId);
    if (!job) return res.status(400).json({ error: 'Unknown job_id' });
    const addOk = require('../lib/jobstate').checkAdd(job, 'general', { user: req.user, allowClosed: !!b.allow_closed });
    if (!addOk.ok) return res.status(addOk.status).json(addOk.body);
  }

  // Stage 4: an adjustment sets the whole company's figure — not with several stores.
  if (kind === 'adjustment' && stores.wholeCountRefusal()) return res.status(409).json({ error: stores.wholeCountRefusal() });

  const prev = Number(item.balance) || 0;
  let signed;
  let balanceAfter;
  if (kind === 'receipt') { signed = qtyMag; balanceAfter = prev + qtyMag; }
  else if (kind === 'issue') { signed = -qtyMag; balanceAfter = prev - qtyMag; }
  else { balanceAfter = qtyMag; signed = qtyMag - prev; } // adjustment sets the absolute count

  const explicitPrice = b.unit_price === '' || b.unit_price == null ? null : toNum(b.unit_price);
  const txnPrice = explicitPrice != null ? explicitPrice : ((kind === 'issue' || jobId) && item.unit_cost != null ? item.unit_cost : null);
  const assetId = toInt(b.asset_id) || (job ? job.asset_id : null);

  const txnDate = b.txn_date || new Date().toISOString().slice(0, 10);
  const genSiteAttr = siteAttribution.resolveSiteAtDate(assetId, txnDate, {
    explicitProjectId: toInt(b.project_id),
    jobCardId: jobId,
  });

  const out = tx(() => {
    const storeId = stores.forEntry(req.user, jobId, b.txn_date);   // Stage 4: the store of whoever wrote it down
    const t = run(
      `INSERT INTO general_item_txns (store_item_id, txn_type, qty, balance_after, unit_price, asset_id, project_id, project_id_source, job_id, ref, txn_date, store_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, kind, signed, balanceAfter,
      txnPrice,
      assetId || null,
      genSiteAttr.project_id,
      genSiteAttr.project_id_source,
      jobId || null,
      b.reason || b.ref || null, txnDate,
      storeId
    ).lastInsertRowid;
    run(`UPDATE store_items SET balance = ? WHERE id = ?`, balanceAfter, id);
    const guardOpts = {
      actor: req.user,
      allowNegativeOverride: !!b.allow_negative_override,
      overrideReason: b.override_reason,
    };
    const stockRule = require('../lib/stock_rule');
    if (kind === 'issue') {
      stockRule.checkLedgerBalance({
        name: item.name,
        balanceAfter,
        wanted: qtyMag,
        storeLabel: stores.label(storeId),
      }, guardOpts);
    }
    // Stores plan, Part 3: on the shelf now — and an issue, once the store's rule has started, not past zero.
    stockRule.check(require('../lib/stock').sync({ general_item_txns: [t] }), guardOpts);
    if (jobId) {
      try { require('../lib/costing').refreshJobTotals(jobId); } catch (_) {}
    }
    return balanceAfter;
  });
  audit.record({ userId: req.user.id, entity: 'store_item', entityId: id, action: 'stock_adjust', after: { kind, qty: signed, balance: out, job_id: jobId }, reason: b.reason });
  emitter.emit('stock_updated', { item_id: id, action: 'adjust', kind, balance: out });
  res.status(201).json(oneItem(id, req.user));
}));

// ---- summary (KPI cards) --------------------------------------------------
router.get('/summary', asyncHandler(async (req, res) => {
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (b2Pg.isPg()) return res.json(await b2Pg.generalStockSummary(req.user));
  if (scope.ownStore(req.user)) {
    const rows = onOwnShelf(req.user, all(`SELECT ${ITEM_COLS} FROM store_items WHERE is_general = 1`));
    return res.json({
      total_items: rows.length,
      total_value: Math.round(rows.reduce((t, r) => t + r.total_value, 0) * 100) / 100,
      low_stock_count: rows.filter(isLow).length,
      categories: new Set(rows.map((r) => r.category).filter((c) => c && String(c).trim())).size,
    });
  }
  const s = get(`SELECT
      COUNT(*) AS total_items,
      ROUND(COALESCE(SUM(balance * COALESCE(unit_cost, 0)), 0), 2) AS total_value,
      COALESCE(SUM(CASE WHEN balance <= COALESCE(min_stock, 0) THEN 1 ELSE 0 END), 0) AS low_stock_count,
      COUNT(DISTINCT CASE WHEN category IS NOT NULL AND TRIM(category) <> '' THEN category END) AS categories
    FROM store_items WHERE is_general = 1`);
  res.json(s);
}));

// ---- low stock ------------------------------------------------------------
router.get('/low-stock', asyncHandler(async (req, res) => {
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (b2Pg.isPg()) return res.json(await b2Pg.generalStockLowStock(req.user));
  if (scope.ownStore(req.user)) {
    return res.json(onOwnShelf(req.user, all(`SELECT ${ITEM_COLS} FROM store_items WHERE is_general = 1`)).filter(isLow)
      .sort((a, b) => (a.balance - a.min_stock) - (b.balance - b.min_stock) || String(a.name).localeCompare(String(b.name))));
  }
  const rows = all(`SELECT ${ITEM_COLS} FROM store_items
     WHERE is_general = 1 AND balance <= COALESCE(min_stock, 0)
     ORDER BY (balance - COALESCE(min_stock, 0)) ASC, name`);
  for (const r of rows) r.status = statusOf(r.balance, r.min_stock);
  res.json(rows);
}));

// ---- pricing ---------------------------------------------------------------
// Set an item's unit_cost (the price used for valuation + the Monthly Cost Report's
// General Items section). Storekeeper only.
router.post('/items/:id/price', requireCap('general.items.price'), asyncHandler(async (req, res) => {
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (b2Pg.isPg()) {
    const { workshopDb } = require('../db/runtime');
    const authRepo = require('../db/repos/authRepo');
    const ws = await workshopDb(req.user);
    const s = ws.schema;
    const id = toInt(req.params.id);
    const item = await ws.get(`SELECT id, name, unit_cost FROM ${s}.store_items WHERE id = ? AND is_general = TRUE`, [id]);
    if (!item) return res.status(404).json({ error: 'Item not found' });
    const raw = (req.body || {}).unit_cost;
    let priceVal = null;
    if (raw != null && String(raw).trim() !== '') {
      priceVal = toNum(String(raw).replace(/,/g, '').trim());
      if (priceVal == null || !Number.isFinite(priceVal)) return res.status(400).json({ error: 'Price must be a number' });
      if (priceVal < 0) return res.status(400).json({ error: 'Price cannot be negative' });
    }
    await ws.withTransaction(async (txDb) => {
      await txDb.run(`UPDATE ${s}.store_items SET unit_cost = ? WHERE id = ?`, [priceVal, id]);
      if (priceVal != null && priceVal > 0) {
        await txDb.run(`UPDATE ${s}.general_item_txns SET unit_price = ? WHERE store_item_id = ? AND (unit_price IS NULL OR unit_price <= 0)`, [priceVal, id]);
        await txDb.run(
          `UPDATE ${s}.issues SET unit_price = ?, store_item_id = COALESCE(store_item_id, ?)
            WHERE (unit_price IS NULL OR unit_price <= 0)
              AND (store_item_id = ? OR (store_item_id IS NULL AND grn_id IS NULL AND mrn_line_id IS NULL AND LOWER(TRIM(description)) = LOWER(TRIM(?))))`,
          [priceVal, id, id, item.name]
        );
      }
    });
    await authRepo.auditAsync({
      userId: req.user.id, entity: 'store_item', entityId: id, action: 'price_update',
      before: { unit_cost: item.unit_cost }, after: { unit_cost: priceVal },
    }).catch(() => {});
    const updated = await ws.get(`SELECT * FROM ${s}.store_items WHERE id = ?`, [id]);
    return res.json({ ...updated, balance: Number(updated.balance || 0), unit_cost: updated.unit_cost == null ? null : Number(updated.unit_cost) });
  }
  const id = toInt(req.params.id);
  const item = get('SELECT id, name, unit_cost FROM store_items WHERE id = ? AND is_general = 1', id);
  if (!item) return res.status(404).json({ error: 'Item not found' });
  const raw = (req.body || {}).unit_cost;
  let price = null;
  if (raw != null && String(raw).trim() !== '') { // empty = clear the price; anything non-numeric is an error, not a silent clear
    price = toNum(String(raw).replace(/,/g, '').trim()); // tolerate thousands separators (Rs 1,200.00)
    if (price == null || !Number.isFinite(price)) return res.status(400).json({ error: 'Price must be a number' });
    if (price < 0) return res.status(400).json({ error: 'Price cannot be negative' });
  }
  tx(() => {
    run('UPDATE store_items SET unit_cost = ? WHERE id = ?', price, id);
    if (price != null && price > 0) {
      const affectedJobIds = new Set();

      const gitJobs = all(
        'SELECT DISTINCT job_id FROM general_item_txns WHERE store_item_id = ? AND (unit_price IS NULL OR unit_price <= 0) AND job_id IS NOT NULL',
        id
      );
      for (const row of gitJobs) affectedJobIds.add(row.job_id);
      run('UPDATE general_item_txns SET unit_price = ? WHERE store_item_id = ? AND (unit_price IS NULL OR unit_price <= 0)', price, id);

      const unpricedIssues = all(`
        SELECT id, job_id
          FROM issues
         WHERE (unit_price IS NULL OR unit_price <= 0)
           AND (
             store_item_id = ?
             OR (store_item_id IS NULL AND grn_id IS NULL AND mrn_line_id IS NULL AND LOWER(TRIM(description)) = LOWER(TRIM(?)))
           )
      `, id, item.name);
      for (const iss of unpricedIssues) {
        run('UPDATE issues SET unit_price = ?, store_item_id = COALESCE(store_item_id, ?) WHERE id = ?', price, id, iss.id);
        if (iss.job_id) affectedJobIds.add(iss.job_id);
        run("UPDATE job_parts SET unit_price = ? WHERE source_type = 'issue' AND source_id = ? AND (unit_price IS NULL OR unit_price <= 0)", price, iss.id);
        run('UPDATE general_item_txns SET unit_price = ? WHERE source_issue_id = ? AND (unit_price IS NULL OR unit_price <= 0)', price, iss.id);
      }

      const orphanPartJobs = all(`
        SELECT DISTINCT job_id
          FROM job_parts
         WHERE mrn_line_id IS NULL
           AND source_type IN ('issue', 'general')
           AND (unit_price IS NULL OR unit_price <= 0)
           AND LOWER(TRIM(description)) = LOWER(TRIM(?))
           AND job_id IS NOT NULL
      `, item.name);
      for (const row of orphanPartJobs) affectedJobIds.add(row.job_id);
      run(`
        UPDATE job_parts
           SET unit_price = ?
         WHERE mrn_line_id IS NULL
           AND source_type IN ('issue', 'general')
           AND (unit_price IS NULL OR unit_price <= 0)
           AND LOWER(TRIM(description)) = LOWER(TRIM(?))
      `, price, item.name);

      if (affectedJobIds.size) {
        const costing = require('../lib/costing');
        for (const jid of affectedJobIds) {
          try { costing.refreshJobTotals(jid); } catch (_) {}
        }
      }
    }
  });
  audit.record({ userId: req.user.id, entity: 'store_item', entityId: id, action: 'update', before: { unit_cost: item.unit_cost }, after: { unit_cost: price } });
  try { emitter.notify('store_item', 'update', { id }); } catch (e) { /* live push best-effort */ }
  res.json({ ok: true, id, unit_cost: price });
}));

// Suggested prices from GRN purchase records (highest, matched by item name — exact, size-variant,
// word-order or tight typo). Returns { itemId: suggestedPrice } for items that match a purchase.
const _norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const _tok = (s) => [...new Set(String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean))].sort().join('|');
function _lev(a, b) { const m = a.length, n = b.length; if (!m) return n; if (!n) return m; const d = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]); for (let j = 1; j <= n; j++) d[0][j] = j; for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); return d[m][n]; }
function _match(k, gk, tA, tB) { if (!k || !gk) return false; if (gk === k) return true; if (tA && tA === tB && tA.includes('|')) return true; if (k.length >= 6 && gk.startsWith(k)) { const r = gk.slice(k.length); if (/^\d/.test(r) || r.length <= 2) return true; } if (gk.length >= 6 && k.startsWith(gk)) { const r = k.slice(gk.length); if (/^\d/.test(r) || r.length <= 2) return true; } if (k[0] !== gk[0] || Math.abs(k.length - gk.length) > 2) return false; /* cheap prefilter — a typo within d/mx<=0.12 keeps the first char & length; skips the O(n^2) Levenshtein for the vast majority of pairs */ const d = _lev(k, gk), mx = Math.max(k.length, gk.length); return mx >= 6 && d / mx <= 0.12; }
router.get('/suggestions', asyncHandler(async (req, res) => {
  const b2Pg = require('../db/repos/batchB2Postgres');
  if (b2Pg.isPg()) return res.json(await b2Pg.generalStockSuggestions(req.user, req.query && req.query.q));
  const gmap = new Map();
  for (const r of all("SELECT description, unit_price FROM grn WHERE unit_price > 0 AND TRIM(COALESCE(description,'')) <> ''")) {
    const k = _norm(r.description); if (!k) continue;
    const e = gmap.get(k) || { max: 0, tk: _tok(r.description) }; e.max = Math.max(e.max, r.unit_price); gmap.set(k, e);
  }
  const gkeys = [...gmap.entries()];
  const out = {};
  for (const it of all('SELECT id, name FROM store_items WHERE is_general = 1')) {
    const k = _norm(it.name), tk = _tok(it.name); let p = 0;
    for (const [gk, e] of gkeys) if (_match(k, gk, tk, e.tk) && e.max > p) p = e.max;
    if (p > 0) out[it.id] = Math.round(p * 100) / 100;
  }
  res.json(out);
}));

module.exports = router;
