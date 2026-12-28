'use strict';

/**
 * Remaining 43 PostgreSQL Stores Endpoints (PR 3 Full Parity with src/routes/stores.js)
 *
 * Registered directly onto src/routes/storesPostgres.js router so every endpoint
 * shares identical auth, store tenancy, idempotency, and route-stack visibility:
 *  - Categories usage & merge (2)
 *  - Global item-level search & Excel export (2)
 *  - Awaiting-price summary/print & pending print (3)
 *  - Printable HTML & PDF downloads for MRN, GRN, GRN-Vouchers, MIN, Issues, MTN (12)
 *  - Full Stock Count session lifecycle & Excel export (11)
 *  - Full Disposal note lifecycle (5)
 *  - Reorder levels, stock rebuild, pipeline summary, supply routes, discrepancies,
 *    stock-items sync, and per-vehicle costs (8)
 */

const { asyncHandler, toInt } = require('../lib/http');
const { requireCap, hasCap } = require('../lib/auth');
const { isAdmin } = require('../lib/access_rules');
const permissions = require('../lib/permissions');
const { sendXlsx } = require('../lib/export');
const { sendPdf } = require('../lib/pdf_generator');
const storesRepo = require('../db/repos/storesRepo');
const {
  renderMrnDocumentHtmlPg,
  renderGrnDocumentHtmlPg,
  renderMinDocumentHtmlPg,
  renderMtnDocumentHtmlPg,
  renderGroupedListHtml,
} = require('../lib/stores_documents_pg');

const SECTIONS = ['oil', 'filter', 'tyre', 'battery', 'general'];
const PURCHASE_SOURCES = ['head_office', 'local_purchase'];
const SUPPLY_ROUTES_META = Object.freeze({
  routes: ['main_store', 'head_office', 'local_purchase', 'direct_delivery'],
  labels: {
    main_store: 'Main Store Transfer (MTN)',
    head_office: 'Head Office Buy',
    local_purchase: 'Local Site Buy',
    direct_delivery: 'Direct Delivery to Site',
  },
  badges: {
    main_store: 'blue',
    head_office: 'purple',
    local_purchase: 'amber',
    direct_delivery: 'green',
  },
  ceiling: 25000,
});

const n2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const n3 = (v) => Math.round((Number(v) || 0) * 1000) / 1000;

function registerStoresPostgresExtras(router, helpers) {
  const { read, write, ok, created, limitOf, document, fail, clean, day, idOf, workshopId, nextNo, signer, noSelf } = helpers;

  const mayApproveCounts = (user) => Boolean(user && (isAdmin(user) || hasCap(user, 'stores.count.approve')));
  const mayApproveDisposals = (user) => Boolean(user && (isAdmin(user) || hasCap(user, 'stores.disposal.approve')));
  const countCancelGuard = (req, res, next) => (mayApproveCounts(req.user) ? next() : permissions.requireModule('stores', 'edit')(req, res, next));
  const disposalCancelGuard = (req, res, next) => (mayApproveDisposals(req.user) ? next() : permissions.requireModule('stores', 'edit')(req, res, next));

  // -------------------------------------------------------------------------
  // 1. CATEGORIES: USAGE & MERGE
  // -------------------------------------------------------------------------
  router.get('/categories/:id/usage', read(async (repo, req) => {
    const id = idOf(req.params.id);
    const cat = await repo.get('SELECT * FROM core.item_categories WHERE id = ?', id);
    if (!cat) fail(404, 'Category not found');

    const [children, mrnLines, issues, mtnLines, storeItems] = await Promise.all([
      repo.get('SELECT COUNT(*)::int AS c FROM core.item_categories WHERE parent_id = ?', id),
      repo.get('SELECT COUNT(*)::int AS c FROM mrn_lines WHERE category_id = ? OR LOWER(TRIM(COALESCE(category, \'\'))) = LOWER(TRIM(?))', id, cat.name),
      repo.get('SELECT COUNT(*)::int AS c FROM issues WHERE category_id = ? OR LOWER(TRIM(COALESCE(category, \'\'))) = LOWER(TRIM(?))', id, cat.name),
      repo.get('SELECT COUNT(*)::int AS c FROM mtn_lines WHERE category_id = ? OR LOWER(TRIM(COALESCE(category, \'\'))) = LOWER(TRIM(?))', id, cat.name),
      repo.get('SELECT COUNT(*)::int AS c FROM store_items WHERE category_id = ? OR LOWER(TRIM(COALESCE(category, \'\'))) = LOWER(TRIM(?))', id, cat.name),
    ]);
    const counts = {
      children: Number(children?.c || 0),
      mrn_lines: Number(mrnLines?.c || 0),
      issues: Number(issues?.c || 0),
      mtn_lines: Number(mtnLines?.c || 0),
      store_items: Number(storeItems?.c || 0),
    };
    return {
      category: cat,
      ...counts,
      total: counts.mrn_lines + counts.issues + counts.mtn_lines + counts.store_items,
    };
  }));

  router.post('/categories/:id/merge', requireCap('stores.categories.edit'), write('category_merge', async (repo, req) => {
    const fromId = idOf(req.params.id);
    const intoId = idOf(req.body && req.body.into_id);
    if (!intoId) fail(400, 'into_id is required');
    if (fromId === intoId) fail(400, 'Cannot merge a category into itself');

    const src = await repo.get('SELECT * FROM core.item_categories WHERE id = ?', fromId);
    const tgt = await repo.get('SELECT * FROM core.item_categories WHERE id = ?', intoId);
    if (!src) fail(404, 'Source category not found');
    if (!tgt) fail(404, 'Target category not found');

    const moved = { children: 0, mrn_lines: 0, issues: 0, mtn_lines: 0, store_items: 0 };
    moved.children = (await repo.run('UPDATE core.item_categories SET parent_id = ? WHERE parent_id = ?', tgt.id, src.id)).changes || 0;
    moved.mrn_lines = (await repo.run(
      'UPDATE mrn_lines SET category_id = ?, category = ? WHERE category_id = ? OR LOWER(TRIM(COALESCE(category, \'\'))) = LOWER(TRIM(?))',
      tgt.id, tgt.name, src.id, src.name
    )).changes || 0;
    moved.issues = (await repo.run(
      'UPDATE issues SET category_id = ?, category = ? WHERE category_id = ? OR LOWER(TRIM(COALESCE(category, \'\'))) = LOWER(TRIM(?))',
      tgt.id, tgt.name, src.id, src.name
    )).changes || 0;
    moved.mtn_lines = (await repo.run(
      'UPDATE mtn_lines SET category_id = ?, category = ? WHERE category_id = ? OR LOWER(TRIM(COALESCE(category, \'\'))) = LOWER(TRIM(?))',
      tgt.id, tgt.name, src.id, src.name
    )).changes || 0;
    moved.store_items = (await repo.run(
      'UPDATE store_items SET category_id = ?, category = ? WHERE category_id = ? OR LOWER(TRIM(COALESCE(category, \'\'))) = LOWER(TRIM(?))',
      tgt.id, tgt.name, src.id, src.name
    )).changes || 0;
    await repo.run('DELETE FROM core.item_categories WHERE id = ?', src.id);
    await repo.audit(req.user, 'item_category', src.id, 'merge', { into_id: tgt.id, ...moved });
    return ok({ ok: true, from_id: src.id, into_id: tgt.id, ...moved });
  }));

  // -------------------------------------------------------------------------
  // 2. GLOBAL ITEM-LEVEL SEARCH & EXCEL EXPORT
  // -------------------------------------------------------------------------
  const LINE_SORTS = {
    date_desc: 'm.req_date DESC NULLS LAST, m.id DESC',
    date_asc: 'm.req_date ASC NULLS LAST, m.id ASC',
    mrn_desc: 'm.mrn_no DESC NULLS LAST, m.id DESC',
    mrn_asc: 'm.mrn_no ASC NULLS LAST, m.id ASC',
    vehicle_asc: "COALESCE(a.registration, a.code, '') ASC, m.req_date DESC NULLS LAST",
    vehicle_desc: "COALESCE(a.registration, a.code, '') DESC, m.req_date DESC NULLS LAST",
    item_asc: 'ml.description ASC NULLS LAST',
    item_desc: 'ml.description DESC NULLS LAST',
    qty_desc: 'ml.qty DESC NULLS LAST',
    qty_asc: 'ml.qty ASC NULLS LAST',
    pending_desc: 'pending DESC, m.req_date DESC NULLS LAST',
    pending_asc: 'pending ASC, m.req_date DESC NULLS LAST',
    value_desc: 'value DESC',
    value_asc: 'value ASC',
    status_asc: 'status ASC, m.req_date DESC NULLS LAST',
    status_desc: 'status DESC, m.req_date DESC NULLS LAST',
    received_desc: 'last_received DESC NULLS LAST, m.req_date DESC NULLS LAST',
    received_asc: 'last_received ASC NULLS LAST, m.req_date DESC NULLS LAST',
  };

  async function lineSearchRowsPg(repo, query = {}) {
    const clauses = [];
    const params = [];
    const q = clean(query.q);
    if (q) {
      const like = `%${q}%`;
      clauses.push(`(COALESCE(m.mrn_no,'') ILIKE ? OR COALESCE(a.code,'') ILIKE ? OR COALESCE(a.registration,'') ILIKE ?
                     OR COALESCE(a.ec_code,'') ILIKE ? OR COALESCE(ml.description,'') ILIKE ? OR COALESCE(ml.category,'') ILIKE ?
                     OR COALESCE(j.job_no,'') ILIKE ?
                     OR EXISTS (SELECT 1 FROM grn g WHERE g.mrn_line_id = ml.id
                                  AND (COALESCE(g.supplier,'') ILIKE ? OR COALESCE(g.invoice_no,'') ILIKE ? OR COALESCE(g.grn_no,'') ILIKE ?)))`);
      for (let i = 0; i < 10; i++) params.push(like);
    }
    if (query.source && PURCHASE_SOURCES.includes(String(query.source))) {
      clauses.push('COALESCE(ml.purchase_source, m.purchase_source) = ?');
      params.push(String(query.source));
    }
    if (query.status === 'pending') clauses.push('COALESCE(ml.qty_received, 0) < COALESCE(ml.qty, 0)');
    else if (query.status === 'received') clauses.push('COALESCE(ml.qty_received, 0) >= COALESCE(ml.qty, 0)');
    else if (query.status === 'unpriced') clauses.push('EXISTS (SELECT 1 FROM grn g WHERE g.mrn_line_id = ml.id AND (g.unit_price IS NULL OR g.unit_price <= 0))');

    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const order = LINE_SORTS[query.sort] || LINE_SORTS.date_desc;
    const limit = Math.max(1, Math.min(toInt(query.limit, 500), 10000));

    return repo.all(`
      SELECT ml.id, m.id AS mrn_id, m.mrn_no, CAST(m.req_date AS TEXT) AS req_date,
             ml.description, ml.category, ml.qty, COALESCE(ml.qty_received, 0) AS qty_received,
             GREATEST(0, COALESCE(ml.qty, 0) - COALESCE(ml.qty_received, 0)) AS pending,
             CASE WHEN COALESCE(ml.qty_received, 0) >= COALESCE(ml.qty, 0) THEN 'received'
                  WHEN COALESCE(ml.qty_received, 0) > 0 THEN 'partial'
                  ELSE 'not received' END AS status,
             COALESCE(ml.purchase_source, m.purchase_source) AS source,
             a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
             j.job_no,
             (SELECT CAST(MIN(COALESCE(g.delivery_date, g.grn_date)) AS TEXT) FROM grn g WHERE g.mrn_line_id = ml.id AND COALESCE(g.qty, 0) > 0) AS first_received,
             (SELECT CAST(MAX(COALESCE(g.delivery_date, g.grn_date)) AS TEXT) FROM grn g WHERE g.mrn_line_id = ml.id AND COALESCE(g.qty, 0) > 0) AS last_received,
             (SELECT COUNT(*)::int FROM grn g WHERE g.mrn_line_id = ml.id) AS receipts,
             (SELECT COUNT(*)::int FROM grn g WHERE g.mrn_line_id = ml.id AND (g.unit_price IS NULL OR g.unit_price <= 0)) AS unpriced,
             (SELECT ROUND(COALESCE(SUM(g.qty * COALESCE(g.unit_price, 0)), 0)::numeric, 2)::double precision FROM grn g WHERE g.mrn_line_id = ml.id) AS value,
             (SELECT g.supplier FROM grn g WHERE g.mrn_line_id = ml.id AND g.supplier IS NOT NULL LIMIT 1) AS supplier
        FROM mrn_lines ml
        JOIN mrn m ON m.id = ml.mrn_id
        LEFT JOIN core.assets a ON a.id = m.asset_id
        LEFT JOIN job_cards j ON j.id = m.job_id
        ${where}
       ORDER BY ${order}
       LIMIT ?
    `, ...params, limit);
  }

  router.get('/search', read((repo, req) => lineSearchRowsPg(repo, req.query)));

  router.get('/search/export.xlsx', asyncHandler(async (req, res) => {
    const repo = await storesRepo.forUser(req.user);
    const rows = await lineSearchRowsPg(repo, { ...req.query, limit: 10000 });
    await sendXlsx(res, 'stores-search.xlsx', [{
      name: 'Stores items',
      columns: [
        { header: 'MRN No', key: 'mrn_no', width: 14 },
        { header: 'Req Date', key: 'req_date', width: 12 },
        { header: 'Vehicle', key: 'vehicle', width: 16 },
        { header: 'Job No', key: 'job_no', width: 16 },
        { header: 'Item', key: 'description', width: 40 },
        { header: 'Category', key: 'category', width: 18 },
        { header: 'Qty', key: 'qty', width: 9 },
        { header: 'Received', key: 'qty_received', width: 10 },
        { header: 'Received date', key: 'received_date', width: 22 },
        { header: 'Pending', key: 'pending', width: 9 },
        { header: 'Status', key: 'status', width: 13 },
        { header: 'Source', key: 'source', width: 15 },
        { header: 'Supplier', key: 'supplier', width: 20 },
        { header: 'Value (Rs)', key: 'value', width: 13 },
        { header: 'Awaiting price', key: 'unpriced', width: 13 },
      ],
      rows: rows.map((r) => ({
        ...r,
        vehicle: r.asset_reg || r.asset_code || '',
        req_date: String(r.req_date || '').slice(0, 10),
        received_date: r.last_received ? String(r.last_received).slice(0, 10) : '',
        source: r.source === 'head_office' ? 'Head Office' : (r.source === 'local_purchase' ? 'Local Purchase' : ''),
      })),
    }]);
  }));

  // -------------------------------------------------------------------------
  // 3. AWAITING PRICE SUMMARY/PRINT & PENDING PRINT
  // -------------------------------------------------------------------------
  router.get('/awaiting-price/summary', read(async (repo) => {
    return repo.all(`
      SELECT COALESCE(g.purchase_source_norm, ml.purchase_source, m.purchase_source) AS source,
             COUNT(*)::int AS count,
             ROUND(COALESCE(SUM(g.qty), 0)::numeric, 2)::double precision AS qty
        FROM grn g
        LEFT JOIN mrn m ON m.id = g.mrn_id
        LEFT JOIN mrn_lines ml ON ml.id = g.mrn_line_id
       WHERE g.unit_price IS NULL OR g.unit_price <= 0
       GROUP BY 1
    `);
  }));

  router.get('/awaiting-price/print.html', asyncHandler(async (req, res) => {
    const repo = await storesRepo.forUser(req.user);
    const rows = await repo.all(`
      SELECT g.id, g.grn_no, CAST(g.grn_date AS TEXT) AS grn_date,
             CAST(COALESCE(g.delivery_date, g.grn_date) AS TEXT) AS delivery_date,
             m.mrn_no, a.code AS asset_code, g.description,
             COALESCE(si.category, ml.category, g.purchase_source_norm, '') AS category,
             g.qty, g.supplier, g.invoice_no,
             COALESCE(g.purchase_source_norm, ml.purchase_source, m.purchase_source) AS source
        FROM grn g
        LEFT JOIN mrn m ON m.id = g.mrn_id
        LEFT JOIN mrn_lines ml ON ml.id = g.mrn_line_id
        LEFT JOIN store_items si ON si.id = g.store_item_id
        LEFT JOIN core.assets a ON a.id = m.asset_id
       WHERE g.unit_price IS NULL OR g.unit_price <= 0
       ORDER BY g.id DESC
       LIMIT 5000
    `);
    const src = req.query.source || '';
    const html = renderGroupedListHtml({
      title: `Items Awaiting Price — ${src === 'head_office' ? 'Head Office' : (src === 'local_purchase' ? 'Local Purchase' : 'All Sources')}`,
      subtitle: 'received into stores without a unit price — missing from job & vehicle costs until priced',
      rows,
      source: src,
      columns: [
        { header: 'Ref', num: true, get: (r) => r.id },
        { header: 'GRN No', get: (r) => r.grn_no || '' },
        { header: 'GRN Date', get: (r) => String(r.grn_date || '').slice(0, 10) },
        { header: 'Received', get: (r) => String(r.delivery_date || '').slice(0, 10) },
        { header: 'MRN No', get: (r) => r.mrn_no || '' },
        { header: 'Vehicle', get: (r) => r.asset_code || '' },
        { header: 'Item', get: (r) => r.description || '' },
        { header: 'Category', get: (r) => r.category || '' },
        { header: 'Qty', num: true, get: (r) => r.qty },
        { header: 'Supplier', get: (r) => r.supplier || '' },
        { header: 'Invoice No', get: (r) => r.invoice_no || '' },
        { header: 'Unit Price (Rs)', num: true, get: () => '' },
      ],
    });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  }));

  router.get('/pending/print.html', asyncHandler(async (req, res) => {
    const repo = await storesRepo.forUser(req.user);
    const rows = await repo.all(`
      SELECT m.mrn_no, CAST(m.req_date AS TEXT) AS req_date, a.code AS asset_code,
             ml.description, ml.category, ml.qty AS ordered, COALESCE(ml.qty_received, 0) AS received,
             GREATEST(0, COALESCE(ml.qty, 0) - COALESCE(ml.qty_received, 0)) AS pending,
             CASE WHEN COALESCE(ml.qty_received, 0) > 0 THEN 'partial' ELSE 'not_received' END AS status,
             COALESCE((SELECT COALESCE(g.purchase_source_norm, g.purchase_source) FROM grn g WHERE g.mrn_line_id = ml.id AND COALESCE(g.purchase_source_norm, g.purchase_source) IS NOT NULL LIMIT 1), ml.purchase_source, m.purchase_source) AS source,
             (SELECT g.supplier FROM grn g WHERE g.mrn_line_id = ml.id AND g.supplier IS NOT NULL LIMIT 1) AS supplier,
             (SELECT CAST(MAX(COALESCE(g.delivery_date, g.grn_date)) AS TEXT) FROM grn g WHERE g.mrn_line_id = ml.id AND COALESCE(g.qty, 0) > 0) AS last_received
        FROM mrn_lines ml
        JOIN mrn m ON m.id = ml.mrn_id
        LEFT JOIN core.assets a ON a.id = m.asset_id
       WHERE COALESCE(ml.is_cancelled, FALSE) IS NOT TRUE
         AND COALESCE(m.approval_status, '') <> 'rejected'
         AND COALESCE(m.status, '') NOT IN ('closed', 'cancelled')
         AND COALESCE(ml.qty_received, 0) < COALESCE(ml.qty, 0) - 0.001
       ORDER BY m.req_date DESC, ml.id DESC
       LIMIT 5000
    `);
    const src = req.query.source || '';
    const html = renderGroupedListHtml({
      title: `Pending Purchases — ${src === 'head_office' ? 'Head Office' : (src === 'local_purchase' ? 'Local Purchase' : 'All Sources')}`,
      subtitle: 'items requested but not fully received (partial + not received)',
      rows,
      source: src,
      columns: [
        { header: 'MRN', get: (r) => r.mrn_no || '' },
        { header: 'Req Date', get: (r) => String(r.req_date || '').slice(0, 10) },
        { header: 'Vehicle', get: (r) => r.asset_code || '' },
        { header: 'Item', get: (r) => r.description || '' },
        { header: 'Ordered', num: true, get: (r) => r.ordered },
        { header: 'Received', num: true, get: (r) => r.received },
        { header: 'Received date', get: (r) => String(r.last_received || '').slice(0, 10) },
        { header: 'Pending', num: true, get: (r) => r.pending },
        { header: 'Status', get: (r) => (r.status === 'partial' ? 'Partial' : 'Not received') },
        { header: 'Supplier', get: (r) => r.supplier || '' },
      ],
    });
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  }));

  // -------------------------------------------------------------------------
  // 4. DOCUMENT PRINT HTML & PDF DOWNLOADS (12 ROUTES)
  // -------------------------------------------------------------------------
  router.get('/mrn/:id/print.html', asyncHandler(async (req, res) => {
    const repo = await storesRepo.forUser(req.user);
    const out = await renderMrnDocumentHtmlPg(repo, req.params.id, { forPdf: false });
    if (!out) return res.status(404).send('MRN not found');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(out.html);
  }));

  router.get('/mrn/:id/download.pdf', asyncHandler(async (req, res) => {
    const repo = await storesRepo.forUser(req.user);
    const out = await renderMrnDocumentHtmlPg(repo, req.params.id, { forPdf: true });
    if (!out) return res.status(404).send('MRN not found');
    await sendPdf(res, `MRN-${out.mrn.mrn_no || out.mrn.id}.pdf`, out.html);
  }));

  router.get('/grn/:id/print.html', asyncHandler(async (req, res) => {
    const repo = await storesRepo.forUser(req.user);
    const out = await renderGrnDocumentHtmlPg(repo, req.params.id, { forPdf: false, isVoucher: false });
    if (!out) return res.status(404).send('GRN not found');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(out.html);
  }));

  router.get('/grn/:id/download.pdf', asyncHandler(async (req, res) => {
    const repo = await storesRepo.forUser(req.user);
    const out = await renderGrnDocumentHtmlPg(repo, req.params.id, { forPdf: true, isVoucher: false });
    if (!out) return res.status(404).send('GRN not found');
    await sendPdf(res, `GRN-${out.voucher.grn_no || req.params.id}.pdf`, out.html);
  }));

  router.get('/grn-vouchers/:id/print.html', asyncHandler(async (req, res) => {
    const repo = await storesRepo.forUser(req.user);
    const out = await renderGrnDocumentHtmlPg(repo, req.params.id, { forPdf: false, isVoucher: true });
    if (!out) return res.status(404).send('GRN Voucher not found');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(out.html);
  }));

  router.get('/grn-vouchers/:id/download.pdf', asyncHandler(async (req, res) => {
    const repo = await storesRepo.forUser(req.user);
    const out = await renderGrnDocumentHtmlPg(repo, req.params.id, { forPdf: true, isVoucher: true });
    if (!out) return res.status(404).send('GRN Voucher not found');
    await sendPdf(res, `GRN-Voucher-${out.voucher.grn_no || req.params.id}.pdf`, out.html);
  }));

  router.get('/min/:id/print.html', asyncHandler(async (req, res) => {
    const repo = await storesRepo.forUser(req.user);
    const out = await renderMinDocumentHtmlPg(repo, req.params.id, { forPdf: false, isIssue: false });
    if (!out) return res.status(404).send('Material Issue Note not found');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(out.html);
  }));

  router.get('/min/:id/download.pdf', asyncHandler(async (req, res) => {
    const repo = await storesRepo.forUser(req.user);
    const out = await renderMinDocumentHtmlPg(repo, req.params.id, { forPdf: true, isIssue: false });
    if (!out) return res.status(404).send('Material Issue Note not found');
    await sendPdf(res, `MIN-${out.note.min_no || req.params.id}.pdf`, out.html);
  }));

  router.get('/issues/:id/print.html', asyncHandler(async (req, res) => {
    const repo = await storesRepo.forUser(req.user);
    const out = await renderMinDocumentHtmlPg(repo, req.params.id, { forPdf: false, isIssue: true });
    if (!out) return res.status(404).send('Material Issue Note not found');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(out.html);
  }));

  router.get('/issues/:id/download.pdf', asyncHandler(async (req, res) => {
    const repo = await storesRepo.forUser(req.user);
    const out = await renderMinDocumentHtmlPg(repo, req.params.id, { forPdf: true, isIssue: true });
    if (!out) return res.status(404).send('Material Issue Note not found');
    await sendPdf(res, `MIN-${out.note.min_no || req.params.id}.pdf`, out.html);
  }));

  router.get('/mtn/:id/print.html', asyncHandler(async (req, res) => {
    const repo = await storesRepo.forUser(req.user);
    const out = await renderMtnDocumentHtmlPg(repo, req.params.id, { forPdf: false });
    if (!out) return res.status(404).send('Materials Transfer Note not found');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(out.html);
  }));

  router.get('/mtn/:id/download.pdf', asyncHandler(async (req, res) => {
    const repo = await storesRepo.forUser(req.user);
    const out = await renderMtnDocumentHtmlPg(repo, req.params.id, { forPdf: true });
    if (!out) return res.status(404).send('Materials Transfer Note not found');
    await sendPdf(res, `MTN-${out.mtn.mtn_no || req.params.id}.pdf`, out.html);
  }));

  // -------------------------------------------------------------------------
  // 5. STOCK COUNTS WORKFLOW (11 ROUTES)
  // -------------------------------------------------------------------------
  async function shelfBalanceAt(repo, storeId, section, itemKey) {
    const r = await repo.get(`
      SELECT COALESCE(SUM(CASE WHEN kind IN ('in','opening','adjust') THEN COALESCE(qty, 0) ELSE -COALESCE(qty, 0) END), 0)::double precision AS bal
        FROM stock_moves
       WHERE store_id = ? AND section = ? AND item_key = ? AND COALESCE(counts, 1) = 1
    `, storeId, section, itemKey);
    return n3(r?.bal || 0);
  }

  async function loadCountDetail(repo, id, user = null) {
    const session = await repo.get(`
      SELECT cs.*, w.name AS store_name, w.code AS store_code,
             COALESCE(u1.full_name, u1.username) AS started_by_name,
             COALESCE(u2.full_name, u2.username) AS submitted_by_name,
             COALESCE(u3.full_name, u3.username) AS decided_by_name
        FROM count_sessions cs
        LEFT JOIN core.workshops w ON w.id = cs.store_id
        LEFT JOIN core.users u1 ON u1.id = cs.started_by
        LEFT JOIN core.users u2 ON u2.id = cs.submitted_by
        LEFT JOIN core.users u3 ON u3.id = cs.decided_by
       WHERE cs.id = ?
    `, id);
    if (!session) fail(404, 'Count session not found');

    const rawLines = await repo.all(`
      SELECT cl.*, COALESCE(uc.full_name, uc.username) AS counted_by_name
        FROM count_lines cl
        LEFT JOIN core.users uc ON uc.id = cl.counted_by
       WHERE cl.session_id = ?
       ORDER BY cl.section ASC, cl.item_name ASC, cl.id ASC
    `, session.id);

    let counted = 0, differ = 0, unpriced = 0, overVal = 0, shortVal = 0;
    const lines = rawLines.map((l) => {
      const bookStart = Number(l.book_start || 0);
      const bookAt = l.book_at_count != null ? Number(l.book_at_count) : bookStart;
      const countedQty = l.counted_qty != null ? Number(l.counted_qty) : null;
      const isCounted = countedQty != null;
      const diff = isCounted ? n3(countedQty - bookAt) : null;
      const hasPrice = l.unit_price != null && l.unit_price !== '';
      const unitPrice = hasPrice ? Number(l.unit_price) : null;
      const diffValue = diff != null && unitPrice != null ? n2(diff * unitPrice) : null;
      if (isCounted) {
        counted++;
        if (Math.abs(diff) > 0.0005) {
          differ++;
          if (unitPrice == null) unpriced++;
          else if (diffValue > 0) overVal += diffValue;
          else shortVal += diffValue;
        }
      }
      return {
        ...l,
        book_start: bookStart,
        book_at_count: bookAt,
        moved_during: n3(bookAt - bookStart),
        counted: isCounted,
        counted_qty: countedQty,
        diff,
        diff_value: diffValue != null ? diffValue : 0,
      };
    });
    const totals = {
      lines: lines.length,
      counted,
      differ,
      unpriced,
      over_value: n2(overVal),
      short_value: n2(shortVal),
      net_value: n2(overVal + shortVal),
    };
    const canCountCap = Boolean(user && (isAdmin(user) || hasCap(user, 'stores.stock.count')));
    const canApproveCap = mayApproveCounts(user);
    const uid = user ? idOf(user.id) : null;
    const participants = new Set([
      idOf(session.started_by),
      idOf(session.submitted_by),
      ...rawLines.map((l) => idOf(l.counted_by)),
    ].filter(Boolean));
    const isParticipant = Boolean(uid && !isAdmin(user) && participants.has(uid));
    const can = {
      count: session.status === 'counting' && canCountCap,
      submit: session.status === 'counting' && canCountCap && totals.counted > 0,
      approve: session.status === 'submitted' && canApproveCap && !isParticipant,
      send_back: session.status === 'submitted' && canApproveCap,
      cancel: ['counting', 'submitted'].includes(session.status) && (canCountCap || canApproveCap),
    };
    return { ...session, lines, totals, can };
  }

  router.post('/stock/:section/count', requireCap('stores.stock.count'), write('stock_quick_count', async (repo, req, access) => {
    const section = String(req.params.section || '').toLowerCase();
    if (!SECTIONS.includes(section)) fail(400, 'Invalid inventory section');
    const b = req.body || {};
    const itemKey = clean(b.item_key);
    if (!itemKey) fail(400, 'item_key is required');

    const targetPhys = idOf(b.physical_store_id);
    if (targetPhys) access.assert(targetPhys, 'count');

    const containers = b.containers != null && b.containers !== '' ? Number(b.containers) : null;
    const containerSize = b.container_size != null && b.container_size !== '' ? Number(b.container_size) : null;
    const loose = b.loose_qty != null && b.loose_qty !== '' ? Number(b.loose_qty) : 0;
    const counted = b.counted != null && b.counted !== ''
      ? Number(b.counted)
      : (containers != null && containerSize != null ? containers * containerSize + loose : NaN);
    if (!Number.isFinite(counted) || counted < 0) fail(400, 'counted quantity must be >= 0');

    const storeId = idOf(b.store_id) || await workshopId(repo, req.user);
    const countDate = clean(b.count_date || b.date) || day();
    const note = clean(b.note) || 'Quick count';
    const book = await shelfBalanceAt(repo, storeId, section, itemKey);
    const delta = n3(counted - book);
    const mv = await repo.get('SELECT item_name, unit_price FROM stock_moves WHERE section = ? AND item_key = ? ORDER BY id DESC LIMIT 1', section, itemKey);
    const itemName = clean(b.item_name) || mv?.item_name || itemKey;

    const countedByUserId = idOf(b.counted_by_user_id || b.counted_by);
    const canIndependentAutoApprove = isAdmin(req.user) || (
      mayApproveCounts(req.user) && countedByUserId && countedByUserId !== Number(req.user.id)
    );
    if (canIndependentAutoApprove) {
      if (!isAdmin(req.user)) {
        const actor = await signer(repo, req.user, 'stores.count.approve', b.stand_in_for);
        noSelf(req.user, countedByUserId, actor, 'approve');
      }
      const scId = await repo.insert(`
        INSERT INTO store_counts (store_id, section, item_key, item_name, count_date, book_qty, counted_qty, delta, note, counted_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, storeId, section, itemKey, itemName, countDate, book, counted, delta, note, countedByUserId || req.user.id);
      if (Math.abs(delta) > 0.0005) {
        await repo.run(`
          INSERT INTO stock_moves (section, item_key, item_name, kind, qty, unit_price, txn_date, source_table, source_id, counts, store_id, note)
          VALUES (?, ?, ?, 'adjust', ?, ?, ?, 'store_counts', ?, 1, ?, ?)
        `, section, itemKey, itemName, delta, mv?.unit_price || null, countDate, scId, storeId, note);
      }
      await repo.audit(req.user, 'store_count', scId, 'quick_count_approved', { store_id: storeId, section, item_key: itemKey, book, counted, delta });
      return created({ id: scId, status: 'approved', store_id: storeId, section, item_key: itemKey, book_qty: book, counted_qty: counted, delta });
    }

    const countNo = await nextNo(repo, 'count_sessions', 'count_no', 'CNT-');
    const sid = await repo.insert(`
      INSERT INTO count_sessions (count_no, store_id, kind, scope, status, count_date, note, started_by, submitted_by, submitted_at)
      VALUES (?, ?, ?, 'spot', 'submitted', ?, ?, ?, ?, ?)
    `, countNo, storeId, section, countDate, note, req.user.id, req.user.id, new Date().toISOString());
    await repo.run(`
      INSERT INTO count_lines (session_id, section, item_key, item_name, unit_price, book_start, book_at_count, counted_qty, containers, container_size, loose_qty, note, counted_by, counted_on, counted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `, sid, section, itemKey, itemName, mv?.unit_price || null, book, book, counted, containers, containerSize, loose || null, note, req.user.id, countDate, new Date().toISOString());
    await repo.audit(req.user, 'count_session', sid, 'quick_count_submitted', { count_no: countNo, section, item_key: itemKey, counted });
    return created(await loadCountDetail(repo, sid, req.user));
  }));

  router.post('/counts', requireCap('stores.stock.count'), write('count_start', async (repo, req, access) => {
    const b = req.body || {};
    const targetPhys = idOf(b.physical_store_id);
    if (targetPhys) access.assert(targetPhys, 'count');
    const storeId = idOf(b.store_id) || await workshopId(repo, req.user);
    const kind = String(b.kind || 'all').toLowerCase();
    if (kind !== 'all' && !SECTIONS.includes(kind)) fail(400, 'Invalid count kind');
    const countDate = clean(b.count_date || b.date) || day();
    const note = clean(b.note) || null;
    const countNo = await nextNo(repo, 'count_sessions', 'count_no', 'CNT-');

    const sid = await repo.insert(`
      INSERT INTO count_sessions (count_no, store_id, kind, scope, status, count_date, note, started_by)
      VALUES (?, ?, ?, 'full', 'counting', ?, ?, ?)
    `, countNo, storeId, kind, countDate, note, req.user.id);

    const secFilter = kind === 'all' ? '' : 'AND section = ?';
    const secArgs = kind === 'all' ? [] : [kind];
    const shelfRows = await repo.all(`
      SELECT section, item_key, MAX(item_name) AS item_name, MAX(unit_price) AS unit_price,
             SUM(CASE WHEN kind IN ('in','opening','adjust') THEN COALESCE(qty, 0) ELSE -COALESCE(qty, 0) END)::double precision AS bal
        FROM stock_moves
       WHERE store_id = ? AND COALESCE(counts, 1) = 1 ${secFilter}
       GROUP BY section, item_key
       ORDER BY section ASC, item_name ASC
    `, storeId, ...secArgs);

    for (const r of shelfRows) {
      await repo.run(`
        INSERT INTO count_lines (session_id, section, item_key, item_name, unit, unit_price, book_start)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `, sid, r.section, r.item_key, r.item_name || r.item_key, r.section === 'oil' ? 'L' : 'nos', r.unit_price || null, n3(r.bal || 0));
    }
    await repo.audit(req.user, 'count_session', sid, 'start', { count_no: countNo, store_id: storeId, kind, lines: shelfRows.length });
    return created(await loadCountDetail(repo, sid, req.user));
  }));

  router.get('/counts/:id', read((repo, req) => loadCountDetail(repo, idOf(req.params.id), req.user)));

  router.put('/counts/:id/lines/:line', requireCap('stores.stock.count'), write('count_line_update', async (repo, req) => {
    const sid = idOf(req.params.id);
    const lineId = idOf(req.params.line);
    const session = await repo.get('SELECT * FROM count_sessions WHERE id = ?', sid);
    if (!session) fail(404, 'Count session not found');
    if (session.status !== 'counting') fail(409, `Count session is ${session.status} and cannot be edited`);
    const line = await repo.get('SELECT * FROM count_lines WHERE id = ? AND session_id = ?', lineId, sid);
    if (!line) fail(404, 'Count line not found');

    const b = req.body || {};
    const containers = b.containers != null && b.containers !== '' ? Number(b.containers) : null;
    const containerSize = b.container_size != null && b.container_size !== '' ? Number(b.container_size) : null;
    const loose = b.loose_qty != null && b.loose_qty !== '' ? Number(b.loose_qty) : 0;
    const counted = b.counted_qty != null && b.counted_qty !== ''
      ? Number(b.counted_qty)
      : (b.counted != null && b.counted !== '' ? Number(b.counted)
        : (containers != null && containerSize != null ? containers * containerSize + loose : null));
    if (counted != null && (!Number.isFinite(counted) || counted < 0)) fail(400, 'counted_qty must be >= 0');

    const bookAt = await shelfBalanceAt(repo, session.store_id, line.section, line.item_key);
    await repo.run(`
      UPDATE count_lines
         SET book_at_count = ?, counted_qty = ?, containers = ?, container_size = ?, loose_qty = ?,
             note = ?, counted_by = ?, counted_on = ?, counted_at = ?
       WHERE id = ?
    `, bookAt, counted, containers, containerSize, loose || null, clean(b.note) || null, req.user.id, day(), new Date().toISOString(), line.id);
    const detail = await loadCountDetail(repo, sid, req.user);
    const updatedLine = detail.lines.find((l) => Number(l.id) === Number(line.id));
    return ok(updatedLine ? { ...updatedLine, totals: detail.totals, can: detail.can } : detail);
  }));

  router.post('/counts/:id/lines', requireCap('stores.stock.count'), write('count_line_add', async (repo, req) => {
    const sid = idOf(req.params.id);
    const session = await repo.get('SELECT * FROM count_sessions WHERE id = ?', sid);
    if (!session) fail(404, 'Count session not found');
    if (session.status !== 'counting') fail(409, `Count session is ${session.status} and cannot add lines`);
    const b = req.body || {};
    const section = String(b.section || '').toLowerCase();
    const itemKey = clean(b.item_key);
    if (!SECTIONS.includes(section) || !itemKey) fail(400, 'Valid section and item_key are required');
    const existing = await repo.get('SELECT id FROM count_lines WHERE session_id = ? AND section = ? AND item_key = ?', sid, section, itemKey);
    if (existing) fail(409, 'Item is already on this count sheet');

    const book = await shelfBalanceAt(repo, session.store_id, section, itemKey);
    const mv = await repo.get('SELECT item_name, unit_price FROM stock_moves WHERE section = ? AND item_key = ? ORDER BY id DESC LIMIT 1', section, itemKey);
    const itemName = clean(b.item_name) || mv?.item_name || itemKey;
    const lineId = await repo.insert(`
      INSERT INTO count_lines (session_id, section, item_key, item_name, unit, unit_price, book_start, added)
      VALUES (?, ?, ?, ?, ?, ?, ?, 1)
    `, sid, section, itemKey, itemName, section === 'oil' ? 'L' : 'nos', mv?.unit_price || null, book);
    return created({ id: lineId, session: await loadCountDetail(repo, sid, req.user) });
  }));

  router.get('/counts/:id/find', read(async (repo, req) => {
    const s = await loadCountDetail(repo, idOf(req.params.id));
    const q = clean(req.query.q);
    if (!q || q.length < 2) return [];
    const on = new Set(s.lines.map((l) => `${l.section}:${l.item_key}`));
    const sections = s.kind === 'all' ? SECTIONS : [s.kind];
    const like = `%${q}%`;
    const rows = await repo.all(`
      SELECT section, item_key, MAX(item_name) AS name,
             SUM(CASE WHEN kind IN ('in','opening','adjust') THEN COALESCE(qty, 0) ELSE -COALESCE(qty, 0) END)::double precision AS balance
        FROM stock_moves
       WHERE store_id = ? AND section IN (${sections.map(() => '?').join(',')})
         AND (COALESCE(item_name,'') ILIKE ? OR COALESCE(item_key,'') ILIKE ?)
       GROUP BY section, item_key
       ORDER BY name ASC
       LIMIT 30
    `, s.store_id, ...sections, like, like);
    return rows.map((i) => ({
      section: i.section,
      item_key: i.item_key,
      code: i.item_key,
      name: i.name || i.item_key,
      unit: i.section === 'oil' ? 'L' : 'nos',
      balance: n3(i.balance || 0),
      on_list: on.has(`${i.section}:${i.item_key}`),
    }));
  }));

  router.post('/counts/:id/submit', requireCap('stores.stock.count'), write('count_submit', async (repo, req) => {
    const sid = idOf(req.params.id);
    const session = await repo.get('SELECT * FROM count_sessions WHERE id = ?', sid);
    if (!session) fail(404, 'Count session not found');
    if (session.status !== 'counting') fail(409, `Count session is already ${session.status}`);
    await repo.run(
      "UPDATE count_sessions SET status = 'submitted', submitted_by = ?, submitted_at = ? WHERE id = ?",
      req.user.id, new Date().toISOString(), sid
    );
    await repo.audit(req.user, 'count_session', sid, 'submit', { count_no: session.count_no });
    return ok(await loadCountDetail(repo, sid, req.user));
  }));

  router.post('/counts/:id/approve', requireCap('stores.count.approve'), write('count_approve', async (repo, req) => {
    const sid = idOf(req.params.id);
    const session = await repo.get('SELECT * FROM count_sessions WHERE id = ?', sid);
    if (!session) fail(404, 'Count session not found');
    if (session.status !== 'submitted') fail(409, `Only submitted count sessions can be approved (current: ${session.status})`);
    const lines = await repo.all('SELECT * FROM count_lines WHERE session_id = ? AND counted_qty IS NOT NULL', sid);
    const participants = new Set([
      idOf(session.submitted_by),
      idOf(session.started_by),
      ...lines.map((l) => idOf(l.counted_by)),
    ].filter(Boolean));
    for (const pid of participants) {
      noSelf(req.user, pid, { actingFor: null }, 'approve');
    }
    if (!isAdmin(req.user) && (req.body?.stand_in_for || typeof repo.coreDb === 'function')) {
      const actor = await signer(repo, req.user, 'stores.count.approve', req.body?.stand_in_for);
      for (const pid of participants) {
        noSelf(req.user, pid, actor, 'approve');
      }
    }
    for (const l of lines) {
      const book = l.book_at_count != null ? Number(l.book_at_count) : Number(l.book_start || 0);
      const counted = Number(l.counted_qty);
      const delta = n3(counted - book);
      const scId = await repo.insert(`
        INSERT INTO store_counts (store_id, section, item_key, item_name, count_date, book_qty, counted_qty, delta, note, counted_by, session_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, session.store_id, l.section, l.item_key, l.item_name || l.item_key, session.count_date, book, counted, delta, l.note || session.note || session.count_no, l.counted_by || req.user.id, sid);
      if (Math.abs(delta) > 0.0005) {
        await repo.run(`
          INSERT INTO stock_moves (section, item_key, item_name, kind, qty, unit_price, txn_date, source_table, source_id, counts, store_id, note)
          VALUES (?, ?, ?, 'adjust', ?, ?, ?, 'store_counts', ?, 1, ?, ?)
        `, l.section, l.item_key, l.item_name || l.item_key, delta, l.unit_price || null, session.count_date, scId, session.store_id, `Count ${session.count_no}`);
      }
    }

    await repo.run(
      "UPDATE count_sessions SET status = 'approved', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?",
      req.user.id, new Date().toISOString(), clean(req.body && req.body.note) || null, sid
    );
    await repo.audit(req.user, 'count_session', sid, 'approve', { count_no: session.count_no, posted_lines: lines.length });
    return ok(await loadCountDetail(repo, sid, req.user));
  }));

  router.post('/counts/:id/send-back', requireCap('stores.count.approve'), write('count_send_back', async (repo, req) => {
    const sid = idOf(req.params.id);
    const session = await repo.get('SELECT * FROM count_sessions WHERE id = ?', sid);
    if (!session) fail(404, 'Count session not found');
    if (session.status !== 'submitted') fail(409, `Only submitted count sessions can be sent back (current: ${session.status})`);
    const reason = clean(req.body && req.body.reason) || 'Returned for recount';
    await repo.run(
      "UPDATE count_sessions SET status = 'counting', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?",
      req.user.id, new Date().toISOString(), reason, sid
    );
    await repo.audit(req.user, 'count_session', sid, 'send_back', { count_no: session.count_no }, reason);
    return ok(await loadCountDetail(repo, sid, req.user));
  }));

  router.post('/counts/:id/cancel', countCancelGuard, write('count_cancel', async (repo, req) => {
    const sid = idOf(req.params.id);
    const session = await repo.get('SELECT * FROM count_sessions WHERE id = ?', sid);
    if (!session) fail(404, 'Count session not found');
    if (session.status === 'approved') fail(409, 'Approved stock counts cannot be cancelled');
    const reason = clean(req.body && req.body.reason) || 'Cancelled';
    await repo.run(
      "UPDATE count_sessions SET status = 'cancelled', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?",
      req.user.id, new Date().toISOString(), reason, sid
    );
    await repo.audit(req.user, 'count_session', sid, 'cancel', { count_no: session.count_no }, reason);
    return ok(await loadCountDetail(repo, sid, req.user));
  }));

  router.get('/counts/:id/export.xlsx', asyncHandler(async (req, res) => {
    const repo = await storesRepo.forUser(req.user);
    const s = await loadCountDetail(repo, idOf(req.params.id));
    const KIND = { general: 'Parts & general', oil: 'Lubricants', filter: 'Filters', tyre: 'Tyres', battery: 'Batteries' };
    const cols = [
      { header: 'Kind', key: 'kind', width: 16 },
      { header: 'Item', key: 'item_name', width: 40 },
      { header: 'Unit', key: 'unit', width: 7 },
      { header: 'Book at start', key: 'book_start', width: 13 },
      { header: 'Moved during count', key: 'moved_during', width: 17 },
      { header: 'Book when counted', key: 'book_at_count', width: 17 },
      { header: 'Counted', key: 'counted_qty', width: 10 },
      { header: 'Difference', key: 'diff', width: 11 },
      { header: 'Unit price (Rs)', key: 'unit_price', width: 14 },
      { header: 'Difference value (Rs)', key: 'diff_value', width: 19 },
      { header: 'Counted on', key: 'counted_on', width: 12 },
      { header: 'Note', key: 'note', width: 30 },
    ];
    const rows = s.lines.map((l) => ({ ...l, kind: KIND[l.section] || l.section }));
    await sendXlsx(res, `stock-take-${s.count_no || s.id}.xlsx`, [
      { name: 'Differences', columns: cols, rows: rows.filter((l) => l.diff) },
      { name: 'All items', columns: cols, rows },
    ]);
  }));

  // -------------------------------------------------------------------------
  // 6. DISPOSALS WORKFLOW (5 ROUTES)
  // -------------------------------------------------------------------------
  async function loadDisposalDetail(repo, id, user = null) {
    const note = await repo.get(`
      SELECT d.*, w.name AS store_name,
             COALESCE(u1.full_name, u1.username) AS created_by_name,
             COALESCE(u2.full_name, u2.username) AS decided_by_name
        FROM disposals d
        LEFT JOIN core.workshops w ON w.id = d.store_id
        LEFT JOIN core.users u1 ON u1.id = d.created_by
        LEFT JOIN core.users u2 ON u2.id = d.decided_by
       WHERE d.id = ?
    `, id);
    if (!note) fail(404, 'Disposal note not found');
    const lines = await repo.all('SELECT * FROM disposal_lines WHERE disposal_id = ? ORDER BY id ASC', note.id);
    const canEditCap = Boolean(user && (isAdmin(user) || hasCap(user, 'stores.disposal.edit')));
    const canApproveCap = mayApproveDisposals(user);
    const uid = user ? idOf(user.id) : null;
    const isCreator = Boolean(uid && !isAdmin(user) && note.created_by != null && Number(note.created_by) === uid);
    const can = {
      edit: note.status === 'open' && canEditCap,
      approve: note.status === 'open' && canApproveCap && !isCreator,
      cancel: note.status === 'open' && (canEditCap || canApproveCap),
    };
    return { ...note, lines, can };
  }

  const VALID_DISP_KINDS = new Set(['tyre', 'battery', 'part', 'waste_oil']);

  router.post('/disposals', requireCap('stores.disposal.edit'), write('disposal_create', async (repo, req) => {
    const b = req.body || {};
    const lines = Array.isArray(b.lines) ? b.lines : [];
    if (!lines.length) fail(400, 'At least one disposal line is required');
    for (const l of lines) {
      if (!VALID_DISP_KINDS.has(String(l.kind || ''))) fail(400, `Invalid disposal line kind: ${l.kind}`);
    }
    const storeId = idOf(b.store_id) || await workshopId(repo, req.user);
    const dispNo = await nextNo(repo, 'disposals', 'disposal_no', 'DSP-');
    const id = await repo.insert(`
      INSERT INTO disposals (disposal_no, store_id, status, buyer, amount, sale_date, note, created_by)
      VALUES (?, ?, 'open', ?, ?, ?, ?, ?)
    `, dispNo, storeId, clean(b.buyer) || null, b.amount != null && b.amount !== '' ? Number(b.amount) : null, clean(b.sale_date) || null, clean(b.note) || null, req.user.id);

    for (const l of lines) {
      await repo.run(`
        INSERT INTO disposal_lines (disposal_id, kind, tyre_id, battery_id, description, qty, unit)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `, id, l.kind, idOf(l.tyre_id) || null, idOf(l.battery_id) || null, clean(l.description) || null, Number(l.qty) || 1, clean(l.unit) || (l.kind === 'waste_oil' ? 'L' : 'nos'));
    }
    await repo.audit(req.user, 'disposal', id, 'create', { disposal_no: dispNo, lines: lines.length });
    return created(await loadDisposalDetail(repo, id, req.user));
  }));

  router.get('/disposals/:id', read((repo, req) => loadDisposalDetail(repo, idOf(req.params.id), req.user)));

  router.put('/disposals/:id', requireCap('stores.disposal.edit'), write('disposal_update', async (repo, req) => {
    const id = idOf(req.params.id);
    const note = await repo.get('SELECT * FROM disposals WHERE id = ?', id);
    if (!note) fail(404, 'Disposal note not found');
    if (note.status !== 'open') fail(409, `Disposal note is ${note.status} and cannot be modified`);
    const b = req.body || {};
    await repo.run(`
      UPDATE disposals SET buyer = ?, amount = ?, sale_date = ?, note = ? WHERE id = ?
    `, clean(b.buyer) ?? note.buyer, b.amount !== undefined ? (b.amount === '' || b.amount === null ? null : Number(b.amount)) : note.amount, clean(b.sale_date) ?? note.sale_date, clean(b.note) ?? note.note, id);

    if (Array.isArray(b.lines)) {
      if (!b.lines.length) fail(400, 'At least one disposal line is required');
      await repo.run('DELETE FROM disposal_lines WHERE disposal_id = ?', id);
      for (const l of b.lines) {
        if (!VALID_DISP_KINDS.has(String(l.kind || ''))) fail(400, `Invalid disposal line kind: ${l.kind}`);
        await repo.run(`
          INSERT INTO disposal_lines (disposal_id, kind, tyre_id, battery_id, description, qty, unit)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `, id, l.kind, idOf(l.tyre_id) || null, idOf(l.battery_id) || null, clean(l.description) || null, Number(l.qty) || 1, clean(l.unit) || (l.kind === 'waste_oil' ? 'L' : 'nos'));
      }
    }
    await repo.audit(req.user, 'disposal', id, 'update', { buyer: b.buyer, amount: b.amount });
    return ok(await loadDisposalDetail(repo, id, req.user));
  }));

  router.post('/disposals/:id/approve', requireCap('stores.disposal.approve'), write('disposal_approve', async (repo, req, access) => {
    const id = idOf(req.params.id);
    const note = await repo.get('SELECT * FROM disposals WHERE id = ?', id);
    if (!note) fail(404, 'Disposal note not found');
    if (note.status !== 'open') fail(409, `Disposal note is already ${note.status}`);
    if (note.store_id && !access.global) {
      const userWs = idOf(req.user.activeWorkshopId || req.user.workshop_id);
      const canStore = access.can(Number(note.store_id), 'view') || (userWs && Number(note.store_id) === userWs);
      if (!canStore) fail(403, 'Tenancy boundary violation: disposal note belongs to another store');
    }
    const createdBy = idOf(note.created_by);
    noSelf(req.user, createdBy, { actingFor: null }, 'approve');
    if (!isAdmin(req.user) && (req.body?.stand_in_for || typeof repo.coreDb === 'function')) {
      const actor = await signer(repo, req.user, 'stores.disposal.approve', req.body?.stand_in_for);
      noSelf(req.user, createdBy, actor, 'approve');
    }
    const b = req.body || {};
    const lines = await repo.all('SELECT * FROM disposal_lines WHERE disposal_id = ?', id);
    for (const l of lines) {
      if (l.kind === 'tyre' && l.tyre_id) {
        await repo.run("UPDATE tyres SET state = 'disposed' WHERE id = ?", l.tyre_id);
      } else if (l.kind === 'battery' && l.battery_id) {
        await repo.run("UPDATE batteries SET state = 'disposed' WHERE id = ?", l.battery_id);
      }
    }
    await repo.run(`
      UPDATE disposals
         SET status = 'approved',
             buyer = COALESCE(?, buyer),
             amount = COALESCE(?, amount),
             sale_date = COALESCE(?, sale_date),
             decided_by = ?,
             decided_at = ?,
             decision_note = ?
       WHERE id = ?
    `, clean(b.buyer) || null, b.amount != null && b.amount !== '' ? Number(b.amount) : null, clean(b.sale_date) || null, req.user.id, new Date().toISOString(), clean(b.note || b.decision_note) || null, id);
    await repo.audit(req.user, 'disposal', id, 'approve', { disposal_no: note.disposal_no, lines: lines.length });
    return ok(await loadDisposalDetail(repo, id, req.user));
  }));

  router.post('/disposals/:id/cancel', disposalCancelGuard, write('disposal_cancel', async (repo, req) => {
    const id = idOf(req.params.id);
    const note = await repo.get('SELECT * FROM disposals WHERE id = ?', id);
    if (!note) fail(404, 'Disposal note not found');
    if (note.status === 'approved') fail(409, 'Approved disposals cannot be cancelled');
    const reason = clean(req.body && req.body.reason) || 'Cancelled';
    await repo.run(
      "UPDATE disposals SET status = 'cancelled', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?",
      req.user.id, new Date().toISOString(), reason, id
    );
    await repo.audit(req.user, 'disposal', id, 'cancel', { disposal_no: note.disposal_no }, reason);
    return ok(await loadDisposalDetail(repo, id, req.user));
  }));

  // -------------------------------------------------------------------------
  // 7. REORDER LEVELS, REBUILD, PIPELINE, SUPPLY ROUTES, DISCREPANCIES, SYNC & VEHICLE COSTS
  // -------------------------------------------------------------------------
  router.put('/stock/:section/level', requireCap('stores.stock.levels'), write('stock_reorder_level', async (repo, req) => {
    const section = String(req.params.section || '').toLowerCase();
    if (!SECTIONS.includes(section)) fail(400, 'Invalid inventory section');
    const b = req.body || {};
    const itemKey = clean(b.item_key);
    if (!itemKey) fail(400, 'item_key is required');
    const storeId = idOf(b.store_id) || await workshopId(repo, req.user);
    const level = b.level === '' || b.level == null ? 0 : Number(b.level);
    if (!Number.isFinite(level) || level < 0) fail(400, 'Reorder level must be >= 0');

    if (level === 0) {
      await repo.run('DELETE FROM store_reorder WHERE store_id = ? AND section = ? AND item_key = ?', storeId, section, itemKey);
      return ok({ ok: true, store_id: storeId, section, item_key: itemKey, level: null, removed: true });
    }
    const existing = await repo.get('SELECT id FROM store_reorder WHERE store_id = ? AND section = ? AND item_key = ?', storeId, section, itemKey);
    if (existing) {
      await repo.run('UPDATE store_reorder SET level = ?, set_by = ?, set_at = ? WHERE id = ?', level, req.user.id, new Date().toISOString(), existing.id);
    } else {
      await repo.run(
        'INSERT INTO store_reorder (store_id, section, item_key, level, set_by, set_at) VALUES (?, ?, ?, ?, ?, ?)',
        storeId, section, itemKey, level, req.user.id, new Date().toISOString()
      );
    }
    await repo.audit(req.user, 'store_reorder', existing?.id || null, 'set_level', { store_id: storeId, section, item_key: itemKey, level });
    return ok({ ok: true, store_id: storeId, section, item_key: itemKey, level });
  }));

  router.post('/stock/rebuild', requireCap('stores.stock.rebuild'), write('stock_rebuild', async (repo, req) => {
    const [movesRow, itemsUpdated] = await Promise.all([
      repo.get('SELECT COUNT(*)::int AS moves FROM stock_moves'),
      repo.run(`
        UPDATE store_items
           SET balance = COALESCE((
             SELECT SUM(CASE WHEN sm.kind IN ('in','opening','adjust') THEN COALESCE(sm.qty, 0) ELSE -COALESCE(sm.qty, 0) END)
               FROM stock_moves sm
              WHERE sm.store_item_id = store_items.id AND COALESCE(sm.counts, 1) = 1
           ), balance)
         WHERE EXISTS (SELECT 1 FROM stock_moves sm WHERE sm.store_item_id = store_items.id AND COALESCE(sm.counts, 1) = 1)
      `),
    ]);
    const rep = { ok: true, moves: Number(movesRow?.moves || 0), items_synced: Number(itemsUpdated?.changes || 0) };
    await repo.audit(req.user, 'stock_moves', null, 'rebuild', rep);
    return ok(rep);
  }));

  router.get('/pipeline/summary', read(async (repo) => {
    const today = day();
    const [reqPending, awaitingDel, readyInStore, issuedToday] = await Promise.all([
      repo.get("SELECT COUNT(*)::int AS c FROM mrn m WHERE m.approval_status IN ('requested', 'certified') AND TRIM(COALESCE(m.requested_by, '')) <> ''"),
      repo.get(`
        SELECT COUNT(*)::int AS c
          FROM mrn_lines ml
          JOIN mrn m ON m.id = ml.mrn_id
         WHERE COALESCE(ml.is_cancelled, FALSE) IS NOT TRUE
           AND (m.approval_status = 'approved' OR (m.approval_status = 'requested' AND TRIM(COALESCE(m.requested_by, '')) = ''))
           AND COALESCE(ml.qty_received, 0) < COALESCE(ml.qty, 0)
      `),
      repo.get(`
        SELECT COUNT(*)::int AS c
          FROM grn g
         WHERE COALESCE(g.qty, 0) > 0
           AND (COALESCE(g.qty, 0) - (
             COALESCE((SELECT SUM(i.qty) FROM issues i WHERE i.grn_id = g.id AND COALESCE(i.voided, FALSE) IS NOT TRUE), 0)
             - COALESCE((SELECT SUM(r.qty) FROM issue_returns r JOIN issues ir ON ir.id = r.issue_id WHERE ir.grn_id = g.id), 0)
           )) > 0.001
      `),
      repo.get('SELECT COUNT(*)::int AS c FROM issues i WHERE COALESCE(i.voided, FALSE) IS NOT TRUE AND LEFT(CAST(i.issue_date AS TEXT), 10) = ?', today),
    ]);
    return {
      requests_pending: Number(reqPending?.c || 0),
      awaiting_delivery: Number(awaitingDel?.c || 0),
      ready_in_store: Number(readyInStore?.c || 0),
      issued_today: Number(issuedToday?.c || 0),
    };
  }));

  router.get('/supply-routes', asyncHandler((_req, res) => {
    res.json(SUPPLY_ROUTES_META);
  }));

  router.get('/discrepancies/:id', read(async (repo, req) => {
    const d = await repo.get(`
      SELECT d.*, m.mrn_no, CAST(m.req_date AS TEXT) AS req_date, t.mtn_no
        FROM delivery_discrepancies d
        LEFT JOIN mrn m ON m.id = d.mrn_id
        LEFT JOIN mtn t ON t.id = d.mtn_id
       WHERE d.id = ?
    `, idOf(req.params.id));
    if (!d) fail(404, 'Delivery discrepancy not found');
    return d;
  }));

  router.patch('/discrepancies/:id', requireCap('stores.grn.receive'), write('discrepancy_resolve', async (repo, req) => {
    const id = idOf(req.params.id);
    const existing = await repo.get('SELECT * FROM delivery_discrepancies WHERE id = ?', id);
    if (!existing) fail(404, 'Delivery discrepancy not found');
    const b = req.body || {};
    const status = clean(b.status) || 'resolved';
    const notes = clean(b.resolution_notes || b.notes) || existing.resolution_notes || null;
    const actorName = req.user.fullName || req.user.username || `User #${req.user.id}`;
    await repo.run(`
      UPDATE delivery_discrepancies
         SET status = ?, resolution_notes = ?, resolved_by = ?, resolved_at = ?, updated_at = NOW()
       WHERE id = ?
    `, status, notes, actorName, new Date().toISOString(), id);
    await repo.audit(req.user, 'delivery_discrepancy', id, 'resolve', { status, resolution_notes: notes });
    return ok(await repo.get('SELECT * FROM delivery_discrepancies WHERE id = ?', id));
  }));

  router.post('/stock-items/sync', requireCap('stores.stock.rebuild'), write('stock_items_sync', async (repo, req) => {
    const storeItems = await repo.all('SELECT id, name, part_number, category, unit, unit_cost FROM store_items ORDER BY id ASC LIMIT 5000');
    let synced = 0;
    for (const si of storeItems) {
      if (!si.name) continue;
      const existing = await repo.get('SELECT id FROM core.stock_items WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) LIMIT 1', si.name);
      if (existing) continue;
      const code = `GEN-${String(si.id).padStart(5, '0')}`;
      const slug = String(si.name).trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || String(si.id);
      const itemKey = `general:${slug}`;
      await repo.run(`
        INSERT INTO core.stock_items (code, name, part_number, section, item_key, unit, unit_price, source_table, source_id, active)
        VALUES (?, ?, ?, 'general', ?, ?, ?, 'store_items', ?, TRUE)
        ON CONFLICT DO NOTHING
      `, code, si.name, si.part_number || null, itemKey, si.unit || 'nos', Number(si.unit_cost || 0), si.id);
      synced++;
    }
    const rep = { ok: true, checked: storeItems.length, synced };
    await repo.audit(req.user, 'stock_items', null, 'sync', rep);
    return ok(rep);
  }));

  router.get('/vehicle-costs', read(async (repo, req) => {
    const assetId = idOf(req.query.asset_id);
    if (!assetId) fail(400, 'asset_id is required');
    const months = Math.min(Math.max(toInt(req.query.months, 6) || 6, 1), 24);
    const [asset, monthlyDesc, categories] = await Promise.all([
      repo.get('SELECT id, code, registration, ec_code FROM core.assets WHERE id = ?', assetId),
      repo.all(`
        SELECT year, month, parts_cost, fuel_cost, oil_cost, filter_cost, battery_cost, labour_cost, total_cost
          FROM vehicle_monthly_costs
         WHERE asset_id = ?
         ORDER BY year DESC, month DESC
         LIMIT ?
      `, assetId, months),
      repo.all(`
        SELECT COALESCE(NULLIF(TRIM(i.category), ''), 'Uncategorised') AS category,
               ROUND(COALESCE(SUM(i.qty * COALESCE(i.unit_price, 0)), 0)::numeric, 2)::double precision AS total,
               COUNT(*)::int AS n
          FROM issues i
         WHERE i.asset_id = ? AND COALESCE(i.voided, FALSE) IS NOT TRUE
         GROUP BY 1
        HAVING SUM(i.qty * COALESCE(i.unit_price, 0)) > 0
         ORDER BY total DESC
      `, assetId),
    ]);
    return { asset: asset || null, monthly: monthlyDesc.reverse(), categories };
  }));
}

module.exports = { registerStoresPostgresExtras, SUPPLY_ROUTES_META };
