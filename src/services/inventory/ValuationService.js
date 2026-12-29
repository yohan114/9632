'use strict';

/**
 * Canonical Inventory Valuation Service (PostgreSQL 16+ — Phase 1C).
 *
 * Strictly read-only valuation & stock-position query layer backed exclusively by:
 *   core.stock_item_balances JOIN core.stock_items JOIN core.store_locations
 * (with read-only LEFT JOINs to core.item_categories for category labels and
 *  core.stock_transactions for display-only movement counters / timestamps).
 *
 * Canonical Valuation Formula (shared identically across all 7 endpoints):
 *   - Evaluated per (store_id, stock_item_id) row FIRST so a negative balance in
 *     Store B can NEVER silently offset positive stock in Store A.
 *   - Headline valuation  = SUM(positive_value_cents) / 100
 *   - Negative exposure   = SUM(negative_exposure_cents) / 100 (<= 0, reported
 *     separately alongside negative_item_count as warning metadata).
 *   - Integer-cent summation guarantees Rs 0.00 spread across all 7 valuation
 *     endpoints globally, per-store, per-section, and per-SKU.
 *
 * Feature flag: USE_CANONICAL_VALUATION (default false).
 */

const PRIMARY_SECTIONS = Object.freeze(['general', 'oil', 'filter', 'tyre', 'battery']);
const ALL_SECTIONS = Object.freeze(['general', 'oil', 'filter', 'tyre', 'battery', 'tool']);
const SECTION_SET = new Set(ALL_SECTIONS);

function isCanonicalValuationEnabled(env = process.env) {
  const raw = env && env.USE_CANONICAL_VALUATION;
  if (raw === true || raw === 1) return true;
  if (raw == null) return false;
  const s = String(raw).trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'on';
}

function normalizeSection(itemType, section) {
  const mapVal = (v) => {
    const s = String(v || '').trim().toLowerCase();
    if (!s) return null;
    if (s === 'oil' || s === 'lubricants' || s === 'lubricant') return 'oil';
    if (s === 'filter' || s === 'filters') return 'filter';
    if (s === 'tyre' || s === 'tyres' || s === 'tire' || s === 'tires') return 'tyre';
    if (s === 'battery' || s === 'batteries') return 'battery';
    if (s === 'tool' || s === 'tools') return 'tool';
    if (s === 'part' || s === 'parts' || s === 'spare' || s === 'spares' || s === 'general') return 'general';
    return null;
  };
  const fromType = mapVal(itemType);
  const fromSec = mapVal(section);
  // If item_type is the column default ('general') while section explicitly names a specialty
  // section (e.g. 'oil' / 'filter'), honor the specialty section.
  if (fromType && fromType !== 'general') return fromType;
  if (fromSec && fromSec !== 'general') return fromSec;
  return fromType || fromSec || 'general';
}

function posInt(value) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function r2(v) {
  return Math.round((Number(v) || 0) * 100) / 100;
}

function r4(v) {
  return Math.round((Number(v) || 0) * 10000) / 10000;
}

function centsToLkr(cents) {
  const n = Number(cents || 0);
  if (!Number.isFinite(n) || n === 0) return 0;
  return Math.round(n) / 100;
}

function normalizeStoreIds(storeIds) {
  if (storeIds === undefined || storeIds === null) return null;
  const arr = Array.isArray(storeIds) ? storeIds : [storeIds];
  const out = [];
  const seen = new Set();
  for (const raw of arr) {
    const id = posInt(raw);
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function dateOnly(val) {
  if (val == null) return null;
  if (val instanceof Date) return Number.isNaN(val.getTime()) ? null : val.toISOString().slice(0, 10);
  const s = String(val).trim();
  return s ? s.slice(0, 10) : null;
}

const CANONICAL_SECTION_SQL = `
  CASE
    WHEN LOWER(COALESCE(NULLIF(TRIM(si.item_type), ''), NULLIF(TRIM(si.section), ''), 'general')) IN ('oil', 'lubricants') THEN 'oil'
    WHEN LOWER(COALESCE(NULLIF(TRIM(si.item_type), ''), NULLIF(TRIM(si.section), ''), 'general')) IN ('filter', 'filters') THEN 'filter'
    WHEN LOWER(COALESCE(NULLIF(TRIM(si.item_type), ''), NULLIF(TRIM(si.section), ''), 'general')) IN ('tyre', 'tyres') THEN 'tyre'
    WHEN LOWER(COALESCE(NULLIF(TRIM(si.item_type), ''), NULLIF(TRIM(si.section), ''), 'general')) IN ('battery', 'batteries') THEN 'battery'
    WHEN LOWER(COALESCE(NULLIF(TRIM(si.item_type), ''), NULLIF(TRIM(si.section), ''), 'general')) IN ('tool', 'tools') THEN 'tool'
    WHEN LOWER(COALESCE(NULLIF(TRIM(si.item_type), ''), 'general')) = 'general'
         AND LOWER(COALESCE(si.section, '')) IN ('oil', 'lubricants') THEN 'oil'
    WHEN LOWER(COALESCE(NULLIF(TRIM(si.item_type), ''), 'general')) = 'general'
         AND LOWER(COALESCE(si.section, '')) IN ('filter', 'filters') THEN 'filter'
    WHEN LOWER(COALESCE(NULLIF(TRIM(si.item_type), ''), 'general')) = 'general'
         AND LOWER(COALESCE(si.section, '')) IN ('tyre', 'tyres') THEN 'tyre'
    WHEN LOWER(COALESCE(NULLIF(TRIM(si.item_type), ''), 'general')) = 'general'
         AND LOWER(COALESCE(si.section, '')) IN ('battery', 'batteries') THEN 'battery'
    WHEN LOWER(COALESCE(NULLIF(TRIM(si.item_type), ''), 'general')) = 'general'
         AND LOWER(COALESCE(si.section, '')) IN ('tool', 'tools') THEN 'tool'
    ELSE 'general'
  END
`;

/**
 * Builds the canonical per-(store_id, stock_item_id) CTE.
 * All valuation queries share this exact SQL grain and integer-cent formula.
 */
function buildPositionsCte(storeIds) {
  const params = [];
  const storeClause = storeIds
    ? ` AND sb.store_id IN (${storeIds.map(() => '?').join(', ')})`
    : '';
  if (storeIds) params.push(...storeIds);

  const cte = `
    WITH raw_positions AS (
      SELECT sb.store_id::bigint AS store_id,
             sl.code AS store_code,
             sl.name AS store_name,
             sb.stock_item_id::bigint AS stock_item_id,
             si.code AS item_code,
             si.part_number,
             si.item_key,
             si.name AS item_name,
             COALESCE(NULLIF(TRIM(si.unit), ''), 'nos') AS unit,
             si.rack,
             si.item_type,
             si.section AS raw_section,
             (${CANONICAL_SECTION_SQL}) AS section,
             COALESCE(NULLIF(TRIM(ic.name), ''), INITCAP(${CANONICAL_SECTION_SQL}), 'Uncategorised') AS category_name,
             COALESCE(sb.on_hand_qty, 0)::numeric AS on_hand_qty,
             COALESCE(sb.reserved_qty, 0)::numeric AS reserved_qty,
             sb.last_txn_id,
             sb.inventory_value_cents,
             CASE
               WHEN sb.last_txn_id IS NOT NULL THEN GREATEST(0, COALESCE(sb.wac_unit_cost, 0))::numeric
               ELSE GREATEST(
                 0,
                 COALESCE(
                   NULLIF(sb.wac_unit_cost, 0),
                   NULLIF(si.default_wac_unit_cost, 0),
                   NULLIF(si.unit_price, 0),
                   0
                 )
               )::numeric
             END AS effective_wac,
             GREATEST(
               COALESCE(sb.reorder_point, 0),
               COALESCE(sb.min_stock, 0),
               COALESCE(si.reorder_point, 0),
               COALESCE(si.min_stock, 0)
             )::numeric AS effective_reorder_level,
             GREATEST(COALESCE(sb.min_stock, 0), COALESCE(si.min_stock, 0))::numeric AS effective_min_stock
        FROM core.stock_item_balances sb
        JOIN core.stock_items si ON si.id = sb.stock_item_id
        JOIN core.store_locations sl ON sl.id = sb.store_id
        LEFT JOIN core.item_categories ic ON ic.id = si.category_id
       WHERE si.active IS TRUE
         AND COALESCE(sl.active, TRUE) = TRUE${storeClause}
    ),
    positions AS (
      SELECT rp.*,
             CASE
               WHEN rp.on_hand_qty > 0 THEN
                 CASE
                   WHEN rp.last_txn_id IS NOT NULL THEN GREATEST(0, COALESCE(rp.inventory_value_cents, 0))::bigint
                   WHEN COALESCE(rp.inventory_value_cents, 0) > 0 THEN rp.inventory_value_cents::bigint
                   ELSE ROUND(rp.on_hand_qty * rp.effective_wac * 100)::bigint
                 END
               ELSE 0::bigint
             END AS positive_value_cents,
             CASE
               WHEN rp.on_hand_qty < 0 THEN ROUND(rp.on_hand_qty * rp.effective_wac * 100)::bigint
               ELSE 0::bigint
             END AS negative_exposure_cents
        FROM raw_positions rp
    )
  `;
  return { cte, params };
}

function emptySectionBucket(sec) {
  return {
    section: sec,
    items: 0,
    positive_items: 0,
    total_qty: 0,
    positive_qty: 0,
    value_cents: 0,
    value: 0,
    negative_exposure_cents: 0,
    negative_exposure_value: 0,
    negative_item_count: 0,
    low_stock_count: 0,
    unpriced_count: 0,
  };
}

function emptyValuationSummary() {
  const by_section = {};
  for (const sec of ALL_SECTIONS) by_section[sec] = emptySectionBucket(sec);
  return {
    valuation_source: 'canonical',
    total_value_cents: 0,
    total_value: 0,
    negative_exposure_cents: 0,
    negative_exposure_value: 0,
    negative_item_count: 0,
    total_items: 0,
    positive_items: 0,
    total_qty: 0,
    by_section,
    sections: PRIMARY_SECTIONS.map((s) => by_section[s]),
    by_category: [],
    rows: [],
    low_stock: [],
  };
}

/**
 * Canonical valuation summary across all active stores or a filtered list of storeIds.
 * Powers:
 *  - GET /api/stores/stock/overview
 *  - GET /api/stores/stock/summary
 *  - GET /api/reports/stock-valuation
 *  - GET /api/stock-cockpit/overview
 */
async function getValuationSummary(db, opts = {}) {
  const storeIds = normalizeStoreIds(opts.storeIds);
  if (storeIds !== null && storeIds.length === 0) {
    return emptyValuationSummary();
  }

  const includeByCategory = Boolean(opts.includeByCategory);
  const includeRows = Boolean(opts.includeRows);
  const includeLowStock = Boolean(opts.includeLowStock);
  const rowsLimit = Math.min(Math.max(Number(opts.rowsLimit) || 500, 1), 5000);
  const lowLimit = Math.min(Math.max(Number(opts.lowLimit) || 50, 1), 500);

  const { cte, params } = buildPositionsCte(storeIds);

  const secSql = `
    ${cte}
    SELECT section,
           COUNT(DISTINCT stock_item_id)::int AS items,
           COUNT(DISTINCT stock_item_id) FILTER (WHERE on_hand_qty > 0)::int AS positive_items,
           COALESCE(SUM(on_hand_qty), 0)::double precision AS total_qty,
           COALESCE(SUM(CASE WHEN on_hand_qty > 0 THEN on_hand_qty ELSE 0 END), 0)::double precision AS positive_qty,
           COALESCE(SUM(positive_value_cents), 0)::bigint AS value_cents,
           COALESCE(SUM(negative_exposure_cents), 0)::bigint AS negative_exposure_cents,
           COUNT(*) FILTER (WHERE on_hand_qty < 0)::int AS negative_item_count,
           COUNT(*) FILTER (WHERE effective_reorder_level > 0 AND on_hand_qty <= effective_reorder_level)::int AS low_stock_count,
           COUNT(*) FILTER (WHERE on_hand_qty > 0 AND effective_wac <= 0)::int AS unpriced_count
      FROM positions
     GROUP BY section
  `;

  const queries = [db.all(secSql, params)];

  if (includeByCategory) {
    queries.push(db.all(`
      ${cte}
      SELECT category_name AS category,
             COUNT(DISTINCT stock_item_id)::int AS items,
             COALESCE(SUM(positive_value_cents), 0)::bigint AS value_cents
        FROM positions
       WHERE on_hand_qty > 0
       GROUP BY category_name
       ORDER BY value_cents DESC, category_name ASC
       LIMIT 100
    `, params));
  } else {
    queries.push(Promise.resolve([]));
  }

  if (includeRows) {
    queries.push(db.all(`
      ${cte}
      SELECT stock_item_id::bigint AS id,
             stock_item_id::bigint AS stock_item_id,
             MAX(part_number) AS part_number,
             MAX(item_code) AS code,
             MAX(item_name) AS name,
             MAX(section) AS section,
             MAX(item_type) AS item_type,
             MAX(unit) AS unit,
             COALESCE(SUM(on_hand_qty), 0)::double precision AS qty,
             COALESCE(SUM(CASE WHEN on_hand_qty > 0 THEN on_hand_qty ELSE 0 END), 0)::double precision AS positive_qty,
             COALESCE(SUM(positive_value_cents), 0)::bigint AS positive_value_cents,
             COALESCE(SUM(negative_exposure_cents), 0)::bigint AS negative_exposure_cents,
             MAX(effective_wac)::double precision AS max_wac,
             BOOL_OR(on_hand_qty < 0) AS has_negative_balance
        FROM positions
       GROUP BY stock_item_id
       ORDER BY positive_value_cents DESC, MAX(item_name) ASC
       LIMIT ?
    `, [...params, rowsLimit]));
  } else {
    queries.push(Promise.resolve([]));
  }

  if (includeLowStock) {
    queries.push(db.all(`
      ${cte}
      SELECT stock_item_id::bigint AS id,
             stock_item_id::bigint AS stock_item_id,
             store_id::bigint AS store_id,
             store_code,
             store_name,
             item_name AS name,
             category_name AS category,
             unit,
             section,
             on_hand_qty::double precision AS current_stock,
             effective_reorder_level::double precision AS reorder_level,
             effective_wac::double precision AS unit_price
        FROM positions
       WHERE effective_reorder_level > 0
         AND on_hand_qty <= effective_reorder_level
       ORDER BY on_hand_qty ASC, item_name ASC
       LIMIT ?
    `, [...params, lowLimit]));
  } else {
    queries.push(Promise.resolve([]));
  }

  const [secRows, catRows, itemRows, lowRows] = await Promise.all(queries);

  const by_section = {};
  for (const sec of ALL_SECTIONS) by_section[sec] = emptySectionBucket(sec);

  let totalValueCents = 0;
  let totalNegativeCents = 0;
  let totalNegativeCount = 0;
  let totalItems = 0;
  let positiveItems = 0;
  let totalQty = 0;

  for (const r of (secRows || [])) {
    const sec = SECTION_SET.has(r.section) ? r.section : 'general';
    const valCents = Number(r.value_cents || 0);
    const negCents = Number(r.negative_exposure_cents || 0);
    const negCnt = Number(r.negative_item_count || 0);
    const items = Number(r.items || 0);
    const posIt = Number(r.positive_items || 0);
    const qty = r4(r.total_qty);

    const b = by_section[sec];
    b.items += items;
    b.positive_items += posIt;
    b.total_qty = r4(b.total_qty + qty);
    b.positive_qty = r4(b.positive_qty + r4(r.positive_qty));
    b.value_cents += valCents;
    b.value = centsToLkr(b.value_cents);
    b.negative_exposure_cents += negCents;
    b.negative_exposure_value = centsToLkr(b.negative_exposure_cents);
    b.negative_item_count += negCnt;
    b.low_stock_count += Number(r.low_stock_count || 0);
    b.unpriced_count += Number(r.unpriced_count || 0);

    totalValueCents += valCents;
    totalNegativeCents += negCents;
    totalNegativeCount += negCnt;
    totalItems += items;
    positiveItems += posIt;
    totalQty = r4(totalQty + qty);
  }

  const visibleSections = [...PRIMARY_SECTIONS];
  if (by_section.tool.items > 0 || by_section.tool.value_cents > 0 || by_section.tool.negative_item_count > 0) {
    visibleSections.push('tool');
  }

  const by_category = (catRows || []).map((c) => ({
    category: c.category,
    items: Number(c.items || 0),
    value: centsToLkr(c.value_cents),
  }));

  const rows = (itemRows || []).map((r) => {
    const posQty = r4(r.positive_qty);
    const posCents = Number(r.positive_value_cents || 0);
    const negCents = Number(r.negative_exposure_cents || 0);
    const weightedWac = posQty > 0 ? r4((posCents / 100) / posQty) : r4(r.max_wac);
    return {
      id: Number(r.id),
      stock_item_id: Number(r.stock_item_id),
      part_number: r.part_number || r.code || null,
      code: r.code || null,
      name: r.name,
      section: r.section,
      item_type: r.item_type,
      unit: r.unit,
      qty: r4(r.qty),
      positive_qty: posQty,
      unit_price: r2(weightedWac),
      wac_unit_cost: weightedWac,
      value: centsToLkr(posCents),
      negative_exposure_value: centsToLkr(negCents),
      has_negative_balance: Boolean(r.has_negative_balance),
    };
  });

  const low_stock = (lowRows || []).map((r) => ({
    id: Number(r.id),
    stock_item_id: Number(r.stock_item_id),
    store_id: Number(r.store_id),
    store_code: r.store_code,
    store_name: r.store_name,
    name: r.name,
    category: r.category,
    unit: r.unit,
    section: r.section,
    current_stock: r4(r.current_stock),
    reorder_level: r4(r.reorder_level),
    unit_price: r2(r.unit_price),
    status: Number(r.current_stock || 0) <= 0 ? 'critical' : 'low',
  }));

  return {
    valuation_source: 'canonical',
    total_value_cents: totalValueCents,
    total_value: centsToLkr(totalValueCents),
    negative_exposure_cents: totalNegativeCents,
    negative_exposure_value: centsToLkr(totalNegativeCents),
    negative_item_count: totalNegativeCount,
    total_items: totalItems,
    positive_items: positiveItems,
    total_qty: totalQty,
    by_section,
    sections: visibleSections.map((s) => by_section[s]),
    by_category,
    rows,
    low_stock,
  };
}

/**
 * Canonical section stock listing & summary.
 * Powers GET /api/stores/stock/:section.
 */
async function getSectionStock(db, opts = {}) {
  const section = normalizeSection(opts.section, opts.section);
  const storeIds = normalizeStoreIds(opts.storeIds);
  const q = opts.q ? String(opts.q).trim() : '';
  const lowOnly = Boolean(opts.lowOnly);
  const limit = Math.min(Math.max(Number(opts.limit) || 500, 1), 2000);

  if (storeIds !== null && storeIds.length === 0) {
    return {
      valuation_source: 'canonical',
      summary: {
        section,
        items: 0,
        balance: 0,
        total_qty: 0,
        received: 0,
        issued: 0,
        value: 0,
        unpriced: 0,
        low: 0,
        negative_exposure_value: 0,
        negative_item_count: 0,
        mode: 'canonical',
        cutover: null,
        opening: { mode: 'canonical', cutover: null },
      },
      items: [],
    };
  }

  const { cte, params } = buildPositionsCte(storeIds);
  const filterConds = ['p.section = ?'];
  const filterParams = [section];
  if (q) {
    const like = `%${q}%`;
    filterConds.push('(p.item_name ILIKE ? OR p.item_key ILIKE ? OR COALESCE(p.part_number, \'\') ILIKE ? OR COALESCE(p.item_code, \'\') ILIKE ?)');
    filterParams.push(like, like, like, like);
  }
  const havingLow = lowOnly ? ' HAVING MAX(p.effective_reorder_level) > 0 AND SUM(p.on_hand_qty) <= MAX(p.effective_reorder_level)' : '';

  const txnStoreClause = storeIds
    ? ` WHERE st.store_id IN (${storeIds.map(() => '?').join(', ')})`
    : '';
  const txnStoreParams = storeIds ? [...storeIds] : [];

  const fullCte = `
    ${cte},
    filtered_positions AS (
      SELECT p.*
        FROM positions p
       WHERE ${filterConds.join(' AND ')}
    ),
    txn_stats AS (
      SELECT st.stock_item_id,
             COALESCE(SUM(CASE WHEN st.qty_delta > 0 THEN st.qty_delta ELSE 0 END), 0)::double precision AS total_in,
             COALESCE(SUM(CASE WHEN st.qty_delta < 0 THEN ABS(st.qty_delta) ELSE 0 END), 0)::double precision AS total_out,
             MAX(st.created_at) AS last_move_at,
             MAX(CASE WHEN st.txn_type IN ('COUNT_ADJUSTMENT', 'OPENING_BALANCE') THEN st.created_at END) AS last_count_at,
             COUNT(*)::int AS moves
        FROM core.stock_transactions st${txnStoreClause}
       GROUP BY st.stock_item_id
    ),
    grouped AS (
      SELECT p.stock_item_id,
             MAX(p.item_key) AS item_key,
             MAX(p.part_number) AS part_number,
             MAX(p.item_code) AS code,
             MAX(p.item_name) AS name,
             MAX(p.unit) AS unit,
             MAX(p.section) AS section,
             MAX(p.item_type) AS item_type,
             COALESCE(SUM(p.on_hand_qty), 0)::double precision AS balance,
             COALESCE(SUM(CASE WHEN p.on_hand_qty > 0 THEN p.on_hand_qty ELSE 0 END), 0)::double precision AS positive_qty,
             COALESCE(SUM(p.positive_value_cents), 0)::bigint AS positive_value_cents,
             COALESCE(SUM(p.negative_exposure_cents), 0)::bigint AS negative_exposure_cents,
             COUNT(*) FILTER (WHERE p.on_hand_qty < 0)::int AS negative_store_count,
             MAX(p.effective_wac)::double precision AS max_wac,
             MAX(p.effective_reorder_level)::double precision AS reorder_level,
             MAX(p.effective_min_stock)::double precision AS min_stock,
             COALESCE(MAX(ts.total_in), 0)::double precision AS total_in,
             COALESCE(MAX(ts.total_out), 0)::double precision AS total_out,
             MAX(ts.last_move_at) AS last_move_at,
             MAX(ts.last_count_at) AS last_count_at,
             COALESCE(MAX(ts.moves), 0)::int AS moves,
             JSON_AGG(
               JSON_BUILD_OBJECT(
                 'store_id', p.store_id,
                 'store_code', p.store_code,
                 'store_name', p.store_name,
                 'balance', ROUND(p.on_hand_qty::numeric, 4),
                 'wac_unit_cost', ROUND(p.effective_wac::numeric, 4),
                 'value', ROUND((p.positive_value_cents::numeric / 100.0), 2),
                 'negative_exposure_value', ROUND((p.negative_exposure_cents::numeric / 100.0), 2)
               )
               ORDER BY p.store_id ASC
             ) AS by_store
        FROM filtered_positions p
        LEFT JOIN txn_stats ts ON ts.stock_item_id = p.stock_item_id
       GROUP BY p.stock_item_id${havingLow}
    )
  `;

  const allParams = [...params, ...filterParams, ...txnStoreParams];

  const [sumRow, itemRows] = await Promise.all([
    db.get(`
      ${fullCte}
      SELECT COUNT(*)::int AS items,
             COALESCE(SUM(balance), 0)::double precision AS total_qty,
             COALESCE(SUM(total_in), 0)::double precision AS received,
             COALESCE(SUM(total_out), 0)::double precision AS issued,
             COALESCE(SUM(positive_value_cents), 0)::bigint AS value_cents,
             COALESCE(SUM(negative_exposure_cents), 0)::bigint AS negative_exposure_cents,
             COALESCE(SUM(negative_store_count), 0)::int AS negative_item_count,
             COUNT(*) FILTER (WHERE positive_qty > 0 AND positive_value_cents = 0)::int AS unpriced,
             COUNT(*) FILTER (WHERE reorder_level > 0 AND balance <= reorder_level)::int AS low
        FROM grouped
    `, allParams),
    db.all(`
      ${fullCte}
      SELECT *
        FROM grouped
       ORDER BY name ASC, stock_item_id ASC
       LIMIT ?
    `, [...allParams, limit]),
  ]);

  const items = (itemRows || []).map((r) => {
    const bal = r4(r.balance);
    const posQty = r4(r.positive_qty);
    const posCents = Number(r.positive_value_cents || 0);
    const negCents = Number(r.negative_exposure_cents || 0);
    const wac = posQty > 0 ? r4((posCents / 100) / posQty) : r4(r.max_wac);
    const reorderLevel = r4(r.reorder_level);
    const totalIn = r4(r.total_in);
    const totalOut = r4(r.total_out);
    const lastDate = dateOnly(r.last_move_at);
    const lastCount = dateOnly(r.last_count_at);
    const byStoreRaw = Array.isArray(r.by_store) ? r.by_store : [];
    const byStore = byStoreRaw.map((b) => ({
      store_id: Number(b.store_id),
      store_code: b.store_code,
      store_name: b.store_name,
      balance: r4(b.balance),
      wac_unit_cost: r4(b.wac_unit_cost),
      value: r2(b.value),
      negative_exposure_value: r2(b.negative_exposure_value),
    }));

    return {
      stock_item_id: Number(r.stock_item_id),
      item_key: r.item_key,
      part_number: r.part_number || r.code || null,
      code: r.code || null,
      name: r.name,
      item_name: r.name,
      unit: r.unit,
      section: r.section,
      item_type: r.item_type,
      balance: bal,
      total_in: totalIn,
      received: totalIn,
      total_out: totalOut,
      issued: totalOut,
      issued_all_time: totalOut,
      unit_price: r2(wac),
      wac_unit_cost: wac,
      value: centsToLkr(posCents),
      negative_exposure_value: centsToLkr(negCents),
      moves: Number(r.moves || 0),
      reorder_level: reorderLevel,
      min_stock: r4(r.min_stock),
      low: reorderLevel > 0 && bal <= reorderLevel,
      by_store: byStore,
      last_date: lastDate,
      last_move: lastDate,
      last_count: lastCount,
    };
  });

  const totalQty = r4(sumRow && sumRow.total_qty);
  return {
    valuation_source: 'canonical',
    summary: {
      section,
      items: Number((sumRow && sumRow.items) || 0),
      balance: totalQty,
      total_qty: totalQty,
      received: r4(sumRow && sumRow.received),
      issued: r4(sumRow && sumRow.issued),
      value: centsToLkr(sumRow && sumRow.value_cents),
      unpriced: Number((sumRow && sumRow.unpriced) || 0),
      low: Number((sumRow && sumRow.low) || 0),
      negative_exposure_value: centsToLkr(sumRow && sumRow.negative_exposure_cents),
      negative_item_count: Number((sumRow && sumRow.negative_item_count) || 0),
      mode: 'canonical',
      cutover: null,
      opening: { mode: 'canonical', cutover: null },
    },
    items,
  };
}

/**
 * Canonical single-store stock & valuation view.
 * Powers GET /api/store-locations/:id/stock.
 */
async function getStoreLocationStock(db, storeId, query = {}) {
  const sid = posInt(storeId);
  if (!sid) return null;

  const valSummary = await getValuationSummary(db, { storeIds: [sid] });

  // Section-level received / issued display counters from canonical ledger
  const txnBySec = await db.all(`
    SELECT (${CANONICAL_SECTION_SQL}) AS section,
           COALESCE(SUM(CASE WHEN st.qty_delta > 0 THEN st.qty_delta ELSE 0 END), 0)::double precision AS received,
           COALESCE(SUM(CASE WHEN st.qty_delta < 0 THEN ABS(st.qty_delta) ELSE 0 END), 0)::double precision AS issued
      FROM core.stock_transactions st
      JOIN core.stock_items si ON si.id = st.stock_item_id
     WHERE st.store_id = ?
       AND si.active IS TRUE
     GROUP BY 1
  `, [sid]);
  const txnSecMap = new Map((txnBySec || []).map((r) => [r.section, r]));

  const summaries = {};
  const secList = [...PRIMARY_SECTIONS];
  if (valSummary.by_section.tool.items > 0 || valSummary.by_section.tool.value_cents > 0 || valSummary.by_section.tool.negative_item_count > 0) {
    secList.push('tool');
  }
  for (const sec of secList) {
    const b = valSummary.by_section[sec];
    const ts = txnSecMap.get(sec);
    summaries[sec] = {
      section: sec,
      items: b.items,
      balance: b.total_qty,
      total_qty: b.total_qty,
      value: b.value,
      total_value: b.value,
      received: r4(ts && ts.received),
      issued: r4(ts && ts.issued),
      low_stock: b.low_stock_count,
      negative_item_count: b.negative_item_count,
      negative_exposure_value: b.negative_exposure_value,
    };
  }

  const reqSecRaw = String(query.section || '').trim().toLowerCase();
  const reqSecNorm = reqSecRaw && reqSecRaw !== 'all' ? normalizeSection(reqSecRaw, reqSecRaw) : null;
  const includeItems = reqSecRaw === 'all'
    || query.include_items === '1'
    || query.include_items === 'true'
    || Boolean(reqSecRaw && (SECTION_SET.has(reqSecRaw) || ['spare', 'tools', 'tyre_battery'].includes(reqSecRaw)));

  let items = null;
  if (includeItems) {
    const { cte, params } = buildPositionsCte([sid]);
    const conds = [];
    const extra = [];
    if (reqSecRaw && reqSecRaw !== 'all') {
      if (reqSecRaw === 'tyre_battery') {
        conds.push("p.section IN ('tyre', 'battery')");
      } else if (reqSecNorm) {
        conds.push('p.section = ?');
        extra.push(reqSecNorm);
      }
    }
    if (query.q && String(query.q).trim()) {
      const like = `%${String(query.q).trim()}%`;
      conds.push("(p.item_key ILIKE ? OR p.item_name ILIKE ? OR COALESCE(p.part_number, '') ILIKE ? OR COALESCE(p.item_code, '') ILIKE ?)");
      extra.push(like, like, like, like);
    }
    const whereSql = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const lim = Math.min(Math.max(Number(query.limit) || 500, 1), 2000);

    const rows = await db.all(`
      ${cte},
      txn_stats AS (
        SELECT st.stock_item_id,
               COALESCE(SUM(CASE WHEN st.qty_delta > 0 THEN st.qty_delta ELSE 0 END), 0)::double precision AS received,
               COALESCE(SUM(CASE WHEN st.qty_delta < 0 THEN ABS(st.qty_delta) ELSE 0 END), 0)::double precision AS issued,
               MAX(st.created_at) AS last_move_at
          FROM core.stock_transactions st
         WHERE st.store_id = ?
         GROUP BY st.stock_item_id
      )
      SELECT p.stock_item_id,
             p.section,
             p.item_type,
             p.item_key,
             p.part_number,
             p.item_code AS code,
             p.item_name,
             p.unit,
             p.on_hand_qty::double precision AS balance,
             p.effective_wac::double precision AS wac_unit_cost,
             p.positive_value_cents,
             p.negative_exposure_cents,
             p.effective_reorder_level::double precision AS reorder_level,
             p.effective_min_stock::double precision AS min_stock,
             COALESCE(ts.received, 0)::double precision AS received,
             COALESCE(ts.issued, 0)::double precision AS issued,
             ts.last_move_at
        FROM positions p
        LEFT JOIN txn_stats ts ON ts.stock_item_id = p.stock_item_id
        ${whereSql}
       ORDER BY p.section ASC, p.item_name ASC, p.stock_item_id ASC
       LIMIT ?
    `, [...params, sid, ...extra, lim]);

    items = (rows || []).map((r) => {
      const bal = r4(r.balance);
      const wac = r4(r.wac_unit_cost);
      const reorderLevel = r4(r.reorder_level);
      const lastMove = dateOnly(r.last_move_at);
      return {
        stock_item_id: Number(r.stock_item_id),
        section: r.section,
        item_type: r.item_type,
        item_key: r.item_key,
        part_number: r.part_number || r.code || null,
        code: r.code || null,
        item_name: r.item_name,
        name: r.item_name,
        unit: r.unit,
        balance: bal,
        qty: bal,
        received: r4(r.received),
        issued: r4(r.issued),
        unit_price: r2(wac),
        wac_unit_cost: wac,
        value: centsToLkr(r.positive_value_cents),
        negative_exposure_value: centsToLkr(r.negative_exposure_cents),
        reorder_level: reorderLevel,
        min_stock: r4(r.min_stock),
        low: reorderLevel > 0 && bal <= reorderLevel,
        last_move: lastMove,
        last_txn_date: lastMove,
      };
    });
  }

  const recentRows = await db.all(`
    SELECT st.id::bigint AS id,
           (${CANONICAL_SECTION_SQL}) AS section,
           st.txn_type AS kind,
           si.item_key,
           si.name AS item_name,
           st.qty_delta::double precision AS qty,
           COALESCE(st.unit_cost, 0)::double precision AS unit_price,
           st.created_at AS txn_date,
           st.ref_no AS ref,
           st.notes AS note,
           a.code AS asset_code,
           st.job_id
      FROM core.stock_transactions st
      JOIN core.stock_items si ON si.id = st.stock_item_id
      LEFT JOIN core.assets a ON a.id = st.asset_id
     WHERE st.store_id = ?
     ORDER BY st.created_at DESC, st.id DESC
     LIMIT 40
  `, [sid]);

  const recent_moves = (recentRows || []).map((m) => ({
    id: Number(m.id),
    section: m.section,
    kind: m.kind,
    item_key: m.item_key,
    item_name: m.item_name,
    qty: r4(m.qty),
    unit_price: r2(m.unit_price),
    txn_date: dateOnly(m.txn_date),
    ref: m.ref || null,
    note: m.note || null,
    asset_code: m.asset_code || null,
    job_no: m.job_id != null ? String(m.job_id) : null,
  }));

  return {
    valuation_source: 'canonical',
    total_value: valSummary.total_value,
    total_value_cents: valSummary.total_value_cents,
    negative_exposure_value: valSummary.negative_exposure_value,
    negative_item_count: valSummary.negative_item_count,
    summaries,
    items,
    recent_moves,
  };
}

/**
 * Canonical SAP OData v4 MaterialMaster query.
 * Powers GET /api/sap/v1/odata/MaterialMaster.
 */
async function getODataMaterialMaster(db, opts = {}) {
  const top = Math.min(Math.max(Number(opts.top) || 50, 1), 500);
  const skip = Math.max(Number(opts.skip) || 0, 0);
  const wantCount = Boolean(opts.count);
  const storeIds = normalizeStoreIds(opts.storeIds);

  if (storeIds !== null && storeIds.length === 0) {
    return {
      total: wantCount ? 0 : undefined,
      value: [],
      valuation: {
        total_value: 0,
        negative_exposure_value: 0,
        negative_item_count: 0,
        valuation_source: 'canonical',
      },
    };
  }

  const { cte, params } = buildPositionsCte(storeIds);

  const [valSummary, totalRow, rows] = await Promise.all([
    getValuationSummary(db, { storeIds }),
    wantCount
      ? db.get('SELECT COUNT(*)::int AS cnt FROM core.stock_items WHERE active IS TRUE')
      : Promise.resolve(null),
    db.all(`
      ${cte},
      by_item AS (
        SELECT stock_item_id,
               COALESCE(SUM(on_hand_qty), 0)::double precision AS net_qty,
               COALESCE(SUM(CASE WHEN on_hand_qty > 0 THEN on_hand_qty ELSE 0 END), 0)::double precision AS pos_qty,
               COALESCE(SUM(positive_value_cents), 0)::bigint AS positive_value_cents,
               COALESCE(SUM(negative_exposure_cents), 0)::bigint AS negative_exposure_cents,
               MAX(effective_wac)::double precision AS max_wac
          FROM positions
         GROUP BY stock_item_id
      )
      SELECT si.id::int AS "MaterialId",
             COALESCE(NULLIF(TRIM(si.part_number), ''), NULLIF(TRIM(si.code), ''), 'MAT-' || CAST(si.id AS TEXT)) AS "MaterialNumber",
             COALESCE(si.name, '') AS "Description",
             COALESCE(NULLIF(TRIM(ic.name), ''), INITCAP(${CANONICAL_SECTION_SQL}), 'General') AS "Category",
             COALESCE(NULLIF(TRIM(si.unit), ''), 'EA') AS "StockUoM",
             COALESCE(bi.net_qty, 0)::double precision AS "CurrentStock",
             COALESCE(NULLIF(TRIM(si.rack), ''), 'CENTRAL') AS "BinLocation",
             COALESCE(bi.pos_qty, 0)::double precision AS pos_qty,
             COALESCE(bi.positive_value_cents, 0)::bigint AS positive_value_cents,
             COALESCE(bi.negative_exposure_cents, 0)::bigint AS negative_exposure_cents,
             COALESCE(bi.max_wac, si.default_wac_unit_cost, si.unit_price, 0)::double precision AS fallback_wac,
             (${CANONICAL_SECTION_SQL}) AS "Section",
             COALESCE(si.item_type, 'general') AS "ItemType"
        FROM core.stock_items si
        LEFT JOIN by_item bi ON bi.stock_item_id = si.id
        LEFT JOIN core.item_categories ic ON ic.id = si.category_id
       WHERE si.active IS TRUE
       ORDER BY si.id ASC
       LIMIT ? OFFSET ?
    `, [...params, top, skip]),
  ]);

  const value = (rows || []).map((r) => {
    const posQty = r4(r.pos_qty);
    const posCents = Number(r.positive_value_cents || 0);
    const negCents = Number(r.negative_exposure_cents || 0);
    const wac = posQty > 0 ? r4((posCents / 100) / posQty) : r4(r.fallback_wac);
    return {
      MaterialId: Number(r.MaterialId),
      MaterialNumber: r.MaterialNumber,
      Description: r.Description,
      Category: r.Category,
      StockUoM: r.StockUoM,
      CurrentStock: r4(r.CurrentStock),
      BinLocation: r.BinLocation,
      MovingAverageCost: wac,
      StockValue: centsToLkr(posCents),
      NegativeExposureValue: centsToLkr(negCents),
      Section: r.Section,
      ItemType: r.ItemType,
    };
  });

  return {
    total: wantCount ? Number((totalRow && totalRow.cnt) || 0) : undefined,
    value,
    valuation: {
      total_value: valSummary.total_value,
      negative_exposure_value: valSummary.negative_exposure_value,
      negative_item_count: valSummary.negative_item_count,
      valuation_source: 'canonical',
    },
  };
}

module.exports = {
  PRIMARY_SECTIONS,
  ALL_SECTIONS,
  isCanonicalValuationEnabled,
  normalizeSection,
  getValuationSummary,
  getSectionStock,
  getStoreLocationStock,
  getODataMaterialMaster,
};
