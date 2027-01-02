'use strict';

const { coreDb: rawCoreDb, workshopDb: rawWorkshopDb } = require('../runtime');
const scope = require('../../lib/scope');
const { normF } = require('../../lib/filter_no');
const { rethrowIfPgSqlError } = require('./pgErrorGuard');
const ServiceConsumptionService = require('../../services/inventory/ServiceConsumptionService');
const CanonicalCostingService = require('../../services/costing/CanonicalCostingService');

async function refreshServiceCostingPg(txRaw, schema, entries = [], jobCardId = null) {
  if (!txRaw || !schema) return;
  const seen = new Set();
  for (const { assetId, serviceDate } of entries) {
    const aid = Number(assetId);
    const ym = CanonicalCostingService.extractYearMonth(serviceDate);
    if (!aid || !ym || !ym.valid) continue;
    const key = `${aid}:${ym.year}:${ym.month}`;
    if (seen.has(key)) continue;
    seen.add(key);
    await CanonicalCostingService.recalcVehicleMonth(txRaw, schema, aid, ym.year, ym.month);
  }
  const jid = Number(jobCardId);
  if (jid > 0) {
    await CanonicalCostingService.syncJobCost(txRaw, schema, jid, { inExistingTx: true }).catch(() => {});
  }
}

function isPg() {
  return true;
}

function wrapDb(raw, inTx = false) {
  const sp = raw.schema === 'core' ? 'core, public' : `${raw.schema}, core, public`;
  const runScoped = (method, sql, params) => {
    if (inTx) return raw[method](sql, params);
    return raw.withTransaction(async (txRaw) => {
      await txRaw.query(`SET LOCAL search_path TO ${sp}`);
      return txRaw[method](sql, params);
    });
  };
  return {
    schema: raw.schema,
    raw,
    coreDb: () => raw.withSchema('core'),
    get: (sql, ...params) => runScoped('get', sql, params),
    all: (sql, ...params) => runScoped('all', sql, params),
    run: (sql, ...params) => runScoped('run', sql, params),
    tx: (fn) => raw.withTransaction(async (txRaw) => {
      await txRaw.query(`SET LOCAL search_path TO ${sp}`);
      return fn(wrapDb(txRaw, true));
    }),
  };
}

const workshopDb = async (user) => wrapDb(await rawWorkshopDb(user));
const safeAll = async (db, sql, ...params) => { try { return (await db.all(sql, ...params)) || []; } catch (err) { rethrowIfPgSqlError(err); return []; } };
const safeGet = async (db, sql, ...params) => { try { return (await db.get(sql, ...params)) || null; } catch (err) { rethrowIfPgSqlError(err); return null; } };

const normKey = (v) => String(v || '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '');
const filterNorm = (v) => normF(v) || normKey(v);
const cleanTxt = (v) => (v == null ? null : String(v).trim() || null);
const toNum = (v, fb = 0) => { const n = Number(v); return Number.isFinite(n) ? n : fb; };
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function extractDisplayFilterNo(siName, fsPartNo, fpFilterNo, itemKey) {
  const fromFs = cleanTxt(fsPartNo);
  if (fromFs) return fromFs;
  const fromFp = cleanTxt(fpFilterNo);
  if (fromFp) return fromFp;
  const rawName = cleanTxt(siName);
  if (rawName) {
    const parenMatch = rawName.match(/\(([^()]{2,36})\)\s*$/);
    if (parenMatch && /\d/.test(parenMatch[1])) {
      return parenMatch[1].trim();
    }
    return rawName;
  }
  return cleanTxt(itemKey) || '';
}

function extractDisplayCategory(fsFilterType, fpCategory, siName, icCategoryName) {
  const fp = cleanTxt(fpCategory);
  if (fp) return fp;
  const fs = cleanTxt(fsFilterType);
  if (fs) return fs;
  const rawName = cleanTxt(siName);
  if (rawName) {
    const parenMatch = rawName.match(/^([^(]+?)\s*\(([^()]{2,36})\)\s*$/);
    if (parenMatch && /\d/.test(parenMatch[2]) && parenMatch[1].trim()) {
      return parenMatch[1].trim();
    }
  }
  const ic = cleanTxt(icCategoryName);
  return ic && ic.toLowerCase() !== 'filter' && ic.toLowerCase() !== 'filters' ? ic : null;
}

function categoryMatchScore(itemCategory, wantedCategory) {
  const wanted = String(wantedCategory || '').trim().toLowerCase().replace(/hydrolic/g, 'hydraulic');
  const actual = String(itemCategory || '').trim().toLowerCase().replace(/hydrolic/g, 'hydraulic');
  if (!wanted || !actual) return 0;
  if (actual === wanted) return 3;
  if (actual.includes(wanted) || wanted.includes(actual)) return 2;
  const stop = new Set(['filter', 'filters', 'element', 'elements', 'the', 'of', 'and', 'no', 'nos']);
  const tok = (s) => s.split(/[^a-z0-9]+/).filter((w) => w.length >= 2 && !stop.has(w));
  const wToks = tok(wanted);
  const aToks = new Set(tok(actual));
  if (wToks.some((w) => aToks.has(w))) return 2;
  if (wToks.some((w) => [...aToks].some((a) => a.includes(w) || w.includes(a)))) return 1;
  return 0;
}

const FILTERS_COST_SQL = `(SELECT COALESCE(SUM(COALESCE(NULLIF(f.price, 0), p.unit_price, 0) * COALESCE(f.qty, 1)), 0)
  FROM service_filters f LEFT JOIN core.filter_prices p ON p.filter_no_norm = f.filter_no_norm WHERE f.service_id = s.id)`;
const OILS_COST_SQL = `(SELECT COALESCE(SUM(COALESCE(o.price, 0)), 0) FROM service_oils o WHERE o.service_id = s.id)`;
const PARTS_COST_SQL = `(SELECT COALESCE(SUM(COALESCE(sp.amount, COALESCE(sp.qty, 1) * COALESCE(sp.rate, 0))), 0) FROM service_parts sp WHERE sp.service_id = s.id)`;
const COST_SQL = `(${FILTERS_COST_SQL} + ${OILS_COST_SQL} + ${PARTS_COST_SQL} + COALESCE(s.labour_charge, 0) + COALESCE(s.sundry_amount, 0) + COALESCE(s.external_service_charge, 0))`;

const SERVICE_TYPE_PRESETS = [
  'Full Service', 'Oil & Filter', 'Hydraulic Service', 'Greasing & Wash',
  '250 Hr PM', '500 Hr PM', '1000 Hr PM', '2000 Hr PM',
  '5,000 km', '10,000 km', '15,000 km', '20,000 km', 'Other',
];

async function reference(user) {
  const db = await workshopDb(user);
  const [oils, filterCatRows, oilTypes, brands, projects, sections, stores] = await Promise.all([
    safeAll(db, 'SELECT name, unit FROM core.oil_list ORDER BY sort_order, id'),
    safeAll(db, 'SELECT name FROM core.filter_category_list ORDER BY sort_order, id'),
    safeAll(db, 'SELECT code, unit_price::double precision AS unit_price FROM core.oil_type_prices ORDER BY code'),
    safeAll(db, 'SELECT DISTINCT brand FROM core.filter_xrefs WHERE brand IS NOT NULL ORDER BY brand'),
    safeAll(db, 'SELECT id, code, name FROM core.projects ORDER BY name'),
    safeAll(db, 'SELECT id, code, name, sort_order FROM core.fleet_sections WHERE COALESCE(active, TRUE) = TRUE ORDER BY sort_order ASC, name ASC'),
    safeAll(db, 'SELECT id, code, name, store_type FROM core.store_locations WHERE COALESCE(active, TRUE) = TRUE ORDER BY name'),
  ]);
  const catList = filterCatRows.map((r) => r.name);
  return {
    oils,
    filterCategories: catList,
    categories: catList,
    oilTypes: oilTypes.map((o) => ({ code: o.code, unit_price: Number(o.unit_price || 0) })),
    brands: brands.map((r) => r.brand),
    projects,
    sections,
    serviceTypes: SERVICE_TYPE_PRESETS,
    labourRate: 20,
    sundryRate: 5,
    stores,
  };
}

async function resolveSite(user, assetId) {
  const db = await workshopDb(user);
  const row = await safeGet(db, `
    SELECT a.id AS asset_id, a.current_project_id AS project_id, p.name AS project_name
      FROM assets a
      LEFT JOIN projects p ON p.id = a.current_project_id
     WHERE a.id = ?
  `, Number(assetId));
  return row || { asset_id: Number(assetId), project_id: null, project_name: null };
}

async function stats(user) {
  const db = await workshopDb(user);
  const [svc, pr, xr, pend] = await Promise.all([
    safeGet(db, "SELECT COUNT(*) AS total, COALESCE(SUM(grand_total), 0) AS total_cost FROM service_jobs WHERE COALESCE(status, 'ACTIVE') <> 'VOIDED'"),
    safeGet(db, 'SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN unit_price IS NOT NULL AND unit_price > 0 THEN 1 ELSE 0 END), 0) AS priced FROM core.filter_prices'),
    safeGet(db, 'SELECT COUNT(*) AS total FROM core.filter_xrefs'),
    safeGet(db, "SELECT COUNT(*) AS total FROM job_requests WHERE type = 'service' AND approval_status = 'approved' AND service_id IS NULL"),
  ]);
  const totalPrices = Number((pr && pr.total) || 0);
  const priced = Number((pr && pr.priced) || 0);
  return {
    total: totalPrices,
    priced,
    missing: Math.max(0, totalPrices - priced),
    services: Number((svc && svc.total) || 0),
    total_cost: Math.round(Number((svc && svc.total_cost) || 0) * 100) / 100,
    prices: totalPrices,
    xrefs: Number((xr && xr.total) || 0),
    pending_requests: Number((pend && pend.total) || 0),
  };
}

async function listPrices(user, query = {}) {
  const db = await workshopDb(user);
  const where = [];
  const params = [];
  if (query.q && String(query.q).trim()) {
    const like = `%${String(query.q).trim()}%`;
    where.push('(filter_no ILIKE ? OR filter_no_norm ILIKE ? OR notes ILIKE ? OR category ILIKE ?)');
    params.push(like, like, like, like);
  }
  if (query.category && String(query.category).trim()) {
    where.push('category = ?');
    params.push(String(query.category).trim());
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return safeAll(db, `SELECT * FROM core.filter_prices ${w} ORDER BY filter_no ASC LIMIT 1000`, ...params);
}

async function listCategories(user) {
  const db = await workshopDb(user);
  const rows = await safeAll(db, 'SELECT DISTINCT category FROM filter_prices WHERE category IS NOT NULL AND TRIM(category) <> \'\' ORDER BY category');
  return rows.map((r) => r.category);
}

async function lookupPrice(user, filterNo) {
  const db = await workshopDb(user);
  const raw = String(filterNo || '').trim();
  const nF = filterNorm(raw);
  const nK = normKey(raw);
  if (!nF && !nK) return null;
  const fp = await safeGet(
    db,
    'SELECT * FROM core.filter_prices WHERE filter_no_norm = ? OR filter_no_norm = ? OR UPPER(filter_no) = UPPER(?) ORDER BY (COALESCE(unit_price, 0) > 0) DESC, id ASC LIMIT 1',
    nF || nK, nK || nF, raw
  );
  if (fp && Number(fp.unit_price) > 0) {
    return { ...fp, unit_price: r2(fp.unit_price) };
  }
  const core = db.coreDb();
  const storeLocationId = await ServiceConsumptionService.resolveServiceStoreLocationId(core, { user, schema: db.schema });
  const fsRow = await ServiceConsumptionService.findFilterStockRow(db.raw, db.schema, raw, { forUpdate: false });
  if (fsRow) {
    let bestPrice = Number(fsRow.unit_cost || 0) > 0 ? r2(fsRow.unit_cost) : null;
    if (fsRow.stock_item_id && storeLocationId) {
      const sb = await safeGet(
        db,
        'SELECT wac_unit_cost::double precision AS wac_unit_cost FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?',
        storeLocationId, Number(fsRow.stock_item_id)
      );
      if (sb && Number(sb.wac_unit_cost) > 0) bestPrice = r2(sb.wac_unit_cost);
    }
    if (bestPrice != null && bestPrice > 0) {
      return {
        ...(fp || {}),
        filter_no: (fp && fp.filter_no) || fsRow.part_no || raw,
        filter_no_norm: nF || nK,
        category: (fp && fp.category) || fsRow.filter_type || null,
        unit_price: bestPrice,
      };
    }
  }
  return fp ? { ...fp, unit_price: fp.unit_price != null ? r2(fp.unit_price) : null } : null;
}

async function searchFilters(user, query = {}) {
  const db = await workshopDb(user);
  const q = String(query.q || '').trim();
  const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 200);
  if (!q) return safeAll(db, 'SELECT * FROM filter_prices ORDER BY filter_no ASC LIMIT ?', limit);
  const like = `%${q}%`;
  const qn = filterNorm(q);
  return safeAll(db, `
    SELECT * FROM core.filter_prices
     WHERE filter_no ILIKE ? OR filter_no_norm ILIKE ? OR notes ILIKE ? OR category ILIKE ?
     ORDER BY filter_no ASC
     LIMIT ?
  `, like, `%${qn}%`, like, like, limit);
}

async function stockContext(user, query = {}) {
  const db = await workshopDb(user);
  const core = db.coreDb();
  const serviceId = Number(query.service_id || 0);
  const serviceRow = Number.isSafeInteger(serviceId) && serviceId > 0
    ? await safeGet(db, 'SELECT * FROM service_jobs WHERE id = ?', serviceId)
    : null;
  const storeLocationId = await ServiceConsumptionService.resolveServiceStoreLocationId(core, {
    service: serviceRow,
    query,
    user,
    schema: db.schema,
  });

  const [stores, openingRows, canonicalFilterAgg, oilProducts, canonicalOilBals, legacyOilBals, oilTypes, oilList] = await Promise.all([
    safeAll(db, 'SELECT id, code, name, store_type, workshop_id FROM core.store_locations WHERE COALESCE(active, TRUE) = TRUE ORDER BY is_default DESC, name ASC'),
    safeAll(db, "SELECT section, mode, CAST(cutover AS TEXT) AS cutover FROM stock_opening WHERE section IN ('oil', 'filter')"),
    storeLocationId
      ? safeGet(
        db,
        `SELECT COUNT(*) FILTER (WHERE COALESCE(sb.on_hand_qty, 0) > 0)::int AS items,
                ROUND(COALESCE(SUM(CASE WHEN sb.on_hand_qty > 0 THEN sb.on_hand_qty ELSE 0 END), 0)::numeric, 2)::double precision AS total_qty
           FROM core.stock_item_balances sb
           JOIN core.stock_items si ON si.id = sb.stock_item_id
          WHERE sb.store_id = ?
            AND si.active IS TRUE
            AND (si.item_type = 'filter' OR LOWER(COALESCE(si.section, '')) IN ('filter', 'filters'))`,
        storeLocationId
      )
      : Promise.resolve(null),
    safeAll(db, "SELECT id, code, name, unit, stock_item_id, stock_qty::double precision AS stock_qty FROM core.products WHERE COALESCE(category, '') <> 'fuel'"),
    storeLocationId
      ? safeAll(
        db,
        `SELECT stock_item_id, COALESCE(on_hand_qty, 0)::double precision AS bal
           FROM core.stock_item_balances
          WHERE store_id = ?`,
        storeLocationId
      )
      : Promise.resolve([]),
    safeAll(db, `
      SELECT DISTINCT ON (product_id) product_id, COALESCE(balance_after, 0)::double precision AS bal
        FROM stock_ledger
       WHERE COALESCE(voided, FALSE) = FALSE
       ORDER BY product_id, id DESC
    `),
    safeAll(db, 'SELECT code FROM core.oil_type_prices'),
    safeAll(db, 'SELECT name FROM core.oil_list'),
  ]);

  let takenOilByItem = new Map();
  if (serviceRow) {
    const baseline = await ServiceConsumptionService.snapshotServiceConsumptionBaseline(
      db.raw, core, db.schema, serviceRow, user, { query }
    );
    for (const [itemId, q] of baseline.prevCanonicalOilQty.entries()) {
      takenOilByItem.set(itemId, r2((takenOilByItem.get(itemId) || 0) + q));
    }
    for (const [itemId, q] of baseline.legacyConsumedOilQty.entries()) {
      takenOilByItem.set(itemId, r2((takenOilByItem.get(itemId) || 0) + q));
    }
  }

  const canonBalByItem = new Map((canonicalOilBals || []).map((b) => [Number(b.stock_item_id), r2(b.bal)]));
  const legBalByProd = new Map((legacyOilBals || []).map((b) => [Number(b.product_id), r2(b.bal)]));
  const matchProduct = (text) => {
    const q = String(text || '').trim().toLowerCase();
    if (!q) return null;
    const p = oilProducts.find((x) => String(x.name || '').toLowerCase().includes(q) || String(x.code || '').toLowerCase() === q);
    if (!p) return null;
    const siId = p.stock_item_id ? Number(p.stock_item_id) : null;
    const baseBal = siId && canonBalByItem.has(siId)
      ? canonBalByItem.get(siId)
      : (legBalByProd.has(Number(p.id)) ? legBalByProd.get(Number(p.id)) : r2(p.stock_qty || 0));
    const taken = siId ? (takenOilByItem.get(siId) || 0) : 0;
    return { id: Number(p.id), name: p.name, unit: p.unit || 'L', in_stock: r2(baseBal + taken) };
  };
  const types = {};
  for (const t of oilTypes) if (t.code) types[t.code] = matchProduct(t.code);
  const names = {};
  for (const o of oilList) if (o.name) names[o.name] = matchProduct(o.name);

  const openingBySec = new Map((openingRows || []).map((r) => [String(r.section || '').toLowerCase(), r]));
  const ruleOf = (sec) => {
    const row = openingBySec.get(sec);
    return row && row.mode === 'cutover' && row.cutover ? String(row.cutover).slice(0, 10) : null;
  };
  const matchedStore = (stores || []).find((s) => Number(s.id) === Number(storeLocationId)) || (stores && stores[0]) || null;
  const primaryStore = matchedStore ? { id: Number(matchedStore.id), name: matchedStore.name, code: matchedStore.code } : null;
  return {
    store: primaryStore,
    rule: { oil: ruleOf('oil'), filter: ruleOf('filter') },
    types,
    names,
    stores,
    filter_items: Number((canonicalFilterAgg && canonicalFilterAgg.items) || 0),
    total_qty: Number((canonicalFilterAgg && canonicalFilterAgg.total_qty) || 0),
  };
}

async function stockSearch(user, query = {}) {
  const db = await workshopDb(user);
  const core = db.coreDb();
  const qRaw = String(query.q || '').trim();
  const qNorm = filterNorm(qRaw);
  const qLower = qRaw.toLowerCase();
  const rowCat = String(query.category || '').trim();
  const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100);

  const serviceId = Number(query.service_id || 0);
  const serviceRow = Number.isSafeInteger(serviceId) && serviceId > 0
    ? await safeGet(db, 'SELECT * FROM service_jobs WHERE id = ?', serviceId)
    : null;

  const storeLocationId = await ServiceConsumptionService.resolveServiceStoreLocationId(core, {
    service: serviceRow,
    query,
    user,
    schema: db.schema,
  });

  const [storeRow, openingRow, baseline] = await Promise.all([
    storeLocationId
      ? safeGet(db, 'SELECT id, code, name, store_type, workshop_id FROM core.store_locations WHERE id = ?', storeLocationId)
      : Promise.resolve(null),
    safeGet(db, "SELECT mode, CAST(cutover AS TEXT) AS cutover FROM stock_opening WHERE section = 'filter' LIMIT 1"),
    serviceRow
      ? ServiceConsumptionService.snapshotServiceConsumptionBaseline(db.raw, core, db.schema, serviceRow, user, { query })
      : Promise.resolve(null),
  ]);

  const takenByItemId = new Map();
  if (baseline) {
    for (const [itemId, qty] of baseline.prevCanonicalFilterQty.entries()) {
      takenByItemId.set(itemId, r2((takenByItemId.get(itemId) || 0) + qty));
    }
    for (const [itemId, qty] of baseline.legacyConsumedFilterQty.entries()) {
      takenByItemId.set(itemId, r2((takenByItemId.get(itemId) || 0) + qty));
    }
  }
  const takenIds = [...takenByItemId.keys()].filter((n) => Number.isSafeInteger(n) && n > 0);
  const filterRule = openingRow && openingRow.mode === 'cutover' && openingRow.cutover
    ? String(openingRow.cutover).slice(0, 10)
    : null;

  // Build parallel queries against canonical stock_item_balances + stock_items, workshop filter_stock,
  // and filter price book / catalogue / cross-references.
  const qLike = `%${qRaw}%`;
  const qNormLike = `%${qNorm}%`;

  const canonConds = ['COALESCE(sb.on_hand_qty, 0) > 0'];
  const canonParams = [storeLocationId || 0];
  if (takenIds.length) {
    canonConds.push(`si.id IN (${takenIds.map(() => '?').join(', ')})`);
    canonParams.push(...takenIds);
  }
  if (qRaw) {
    canonConds.push(`si.name ILIKE ? OR COALESCE(si.part_number, '') ILIKE ? OR COALESCE(si.item_key, '') ILIKE ?`);
    canonParams.push(qLike, qLike, qLike);
    if (qNorm) {
      canonConds.push(`UPPER(REGEXP_REPLACE(REGEXP_REPLACE(COALESCE(si.name, ''), '\\([^)]*\\)', '', 'g'), '[^A-Za-z0-9]+', '', 'g')) LIKE ? OR UPPER(REGEXP_REPLACE(COALESCE(si.item_key, ''), '[^A-Za-z0-9]+', '', 'g')) LIKE ?`);
      canonParams.push(qNormLike, qNormLike);
    }
  }

  const priceQuery = qRaw
    ? safeAll(
      db,
      `SELECT filter_no, filter_no_norm, category, unit_price::double precision AS unit_price, COALESCE(uses, 0)::int AS uses, notes
         FROM core.filter_prices
        WHERE filter_no ILIKE ? OR filter_no_norm LIKE ? OR COALESCE(category, '') ILIKE ? OR COALESCE(notes, '') ILIKE ?
        ORDER BY COALESCE(uses, 0) DESC, filter_no ASC
        LIMIT 120`,
      qLike, qNorm ? qNormLike : qLike.toUpperCase(), qLike, qLike
    )
    : safeAll(
      db,
      `SELECT filter_no, filter_no_norm, category, unit_price::double precision AS unit_price, COALESCE(uses, 0)::int AS uses, notes
         FROM core.filter_prices
        ORDER BY (CASE WHEN ? <> '' AND LOWER(COALESCE(category, '')) = LOWER(?) THEN 0 ELSE 1 END),
                 (CASE WHEN COALESCE(unit_price, 0) > 0 THEN 0 ELSE 1 END),
                 COALESCE(uses, 0) DESC, filter_no ASC
        LIMIT 80`,
      rowCat, rowCat
    );

  const [canonicalRows, fsRows, matchedPriceRows, catRows, xrefRows] = await Promise.all([
    storeLocationId
      ? safeAll(
        db,
        `SELECT si.id AS stock_item_id,
                si.code AS item_code,
                si.part_number,
                si.item_key,
                si.name AS item_name,
                COALESCE(si.unit_price, 0)::double precision AS item_unit_price,
                COALESCE(si.default_wac_unit_cost, 0)::double precision AS default_wac,
                si.source_table,
                si.source_id,
                COALESCE(sb.on_hand_qty, 0)::double precision AS on_hand_qty,
                COALESCE(sb.wac_unit_cost, 0)::double precision AS wac_unit_cost,
                (sb.stock_item_id IS NOT NULL) AS has_balance_row,
                ic.name AS category_name
           FROM core.stock_items si
           LEFT JOIN core.stock_item_balances sb
             ON sb.stock_item_id = si.id AND sb.store_id = ?
           LEFT JOIN core.item_categories ic ON ic.id = si.category_id
          WHERE si.active IS TRUE
            AND (si.item_type = 'filter' OR LOWER(COALESCE(si.section, '')) IN ('filter', 'filters'))
            AND (${canonConds.join(' OR ')})
          LIMIT 2000`,
        ...canonParams
      )
      : Promise.resolve([]),
    safeAll(
      db,
      `SELECT fs.id AS filter_stock_id,
              fs.filter_type,
              fs.brand,
              fs.part_no,
              COALESCE(fs.qty_in_stock, 0)::double precision AS fs_qty_in_stock,
              COALESCE(fs.unit_cost, 0)::double precision AS fs_unit_cost,
              fs.stock_item_id,
              COALESCE(sb.on_hand_qty, 0)::double precision AS sib_on_hand_qty,
              COALESCE(sb.wac_unit_cost, 0)::double precision AS sib_wac_unit_cost,
              (sb.stock_item_id IS NOT NULL) AS has_balance_row,
              si.part_number AS si_part_number,
              si.item_key AS si_item_key,
              si.name AS si_name,
              COALESCE(si.default_wac_unit_cost, 0)::double precision AS si_default_wac,
              COALESCE(si.unit_price, 0)::double precision AS si_unit_price
         FROM filter_stock fs
         LEFT JOIN core.stock_items si ON si.id = fs.stock_item_id
         LEFT JOIN core.stock_item_balances sb
           ON sb.stock_item_id = fs.stock_item_id AND sb.store_id = ?
        ORDER BY fs.id ASC
        LIMIT 2000`,
      storeLocationId || 0
    ),
    priceQuery,
    qNorm
      ? safeAll(
        db,
        `SELECT id, category, oem_pn, oem_pn_norm, hifi_pn, hifi_pn_norm, COALESCE(uses, 0)::int AS uses
           FROM core.filter_catalogue
          WHERE oem_pn_norm LIKE ? OR hifi_pn_norm LIKE ?
          LIMIT 60`,
        qNormLike, qNormLike
      )
      : Promise.resolve([]),
    qNorm
      ? safeAll(
        db,
        `SELECT x.catalogue_id, x.brand, x.part_number, x.part_number_norm, c.category
           FROM core.filter_xrefs x
           LEFT JOIN core.filter_catalogue c ON c.id = x.catalogue_id
          WHERE x.part_number_norm LIKE ? OR x.part_number ILIKE ?
          LIMIT 80`,
        qNormLike, qLike
      )
      : Promise.resolve([]),
  ]);

  // Batch-load price-book records for all stocked filter numbers + catalogue/xref hits
  const enrichNormSet = new Set();
  for (const r of fsRows || []) {
    const n = filterNorm(r.part_no || r.si_name || r.filter_type);
    if (n) enrichNormSet.add(n);
  }
  for (const r of canonicalRows || []) {
    const disp = extractDisplayFilterNo(r.item_name, null, null, r.item_key);
    const n = filterNorm(disp);
    if (n) enrichNormSet.add(n);
    const nk = filterNorm(r.item_key);
    if (nk) enrichNormSet.add(nk);
  }
  for (const r of catRows || []) {
    if (r.oem_pn_norm) enrichNormSet.add(r.oem_pn_norm);
    if (r.hifi_pn_norm) enrichNormSet.add(r.hifi_pn_norm);
  }
  for (const r of xrefRows || []) {
    if (r.part_number_norm) enrichNormSet.add(r.part_number_norm);
  }

  const priceByNorm = new Map();
  for (const p of matchedPriceRows || []) {
    const n = p.filter_no_norm || filterNorm(p.filter_no);
    if (n && !priceByNorm.has(n)) priceByNorm.set(n, p);
  }
  const missingPriceNorms = [...enrichNormSet].filter((n) => !priceByNorm.has(n));
  if (missingPriceNorms.length) {
    const extraPrices = await safeAll(
      db,
      `SELECT filter_no, filter_no_norm, category, unit_price::double precision AS unit_price, COALESCE(uses, 0)::int AS uses, notes
         FROM core.filter_prices
        WHERE filter_no_norm = ANY(?::text[])`,
      missingPriceNorms
    );
    for (const p of extraPrices || []) {
      const n = p.filter_no_norm || filterNorm(p.filter_no);
      if (n && !priceByNorm.has(n)) priceByNorm.set(n, p);
    }
  }

  const firstPositivePrice = (...vals) => {
    for (const v of vals) {
      const n = Number(v);
      if (Number.isFinite(n) && n > 0) return r2(n);
    }
    return null;
  };

  // Build authoritative store stock map keyed by stock_item_id and by normalized filter number
  const stockEntries = [];
  const stockByItemId = new Map();
  const stockByNorm = new Map();

  const registerStockEntry = (entry) => {
    if (entry.stock_item_id) {
      const prev = stockByItemId.get(entry.stock_item_id);
      if (prev) {
        // Merge metadata from duplicate filter_stock / canonical rows sharing one stock_item_id
        if (!prev.filter_stock_id && entry.filter_stock_id) prev.filter_stock_id = entry.filter_stock_id;
        if (!prev.brand && entry.brand) prev.brand = entry.brand;
        if (!prev.category && entry.category) prev.category = entry.category;
        if (prev.unit_price == null && entry.unit_price != null) prev.unit_price = entry.unit_price;
        if (entry.uses > prev.uses) prev.uses = entry.uses;
        for (const sn of entry.searchNorms) prev.searchNorms.add(sn);
        prev.searchText += ' ' + entry.searchText;
        return prev;
      }
      stockByItemId.set(entry.stock_item_id, entry);
    }
    stockEntries.push(entry);
    if (entry.norm) {
      const cur = stockByNorm.get(entry.norm);
      if (!cur || entry.in_stock > cur.in_stock || (entry.in_stock === cur.in_stock && entry.filter_stock_id && !cur.filter_stock_id)) {
        stockByNorm.set(entry.norm, entry);
      }
    }
    for (const sn of entry.searchNorms) {
      if (!sn || sn === entry.norm) continue;
      if (!stockByNorm.has(sn) || entry.in_stock > stockByNorm.get(sn).in_stock) {
        stockByNorm.set(sn, entry);
      }
    }
    return entry;
  };

  // 1. Workshop filter_stock rows (preferred display part_no, brand, filter_type; authoritative balance from canonical stock_item_balances when present)
  const sortedFsRows = [...(fsRows || [])].sort((a, b) =>
    (Number(b.fs_qty_in_stock || 0) - Number(a.fs_qty_in_stock || 0)) || (Number(a.filter_stock_id) - Number(b.filter_stock_id))
  );
  for (const r of sortedFsRows) {
    const stockItemId = r.stock_item_id ? Number(r.stock_item_id) : null;
    const rawDisp = extractDisplayFilterNo(r.si_name, r.part_no, null, r.si_item_key);
    const n = filterNorm(rawDisp);
    if (!rawDisp || !n) continue;
    const fp = priceByNorm.get(n) || null;
    const hasBal = Boolean(r.has_balance_row);
    const baseBal = hasBal ? r2(r.sib_on_hand_qty) : r2(r.fs_qty_in_stock);
    const taken = stockItemId ? (takenByItemId.get(stockItemId) || 0) : 0;
    const inStock = r2(baseBal + taken);
    const unitPrice = firstPositivePrice(r.sib_wac_unit_cost, fp && fp.unit_price, r.fs_unit_cost, r.si_default_wac, r.si_unit_price);
    const category = extractDisplayCategory(r.filter_type, fp && fp.category, r.si_name, null);
    const searchNorms = new Set([n, normKey(rawDisp), filterNorm(r.si_item_key), normKey(r.si_part_number)].filter(Boolean));
    const searchText = [rawDisp, r.part_no, r.filter_type, r.brand, r.si_name, r.si_part_number, r.si_item_key, fp && fp.category, fp && fp.notes]
      .filter(Boolean).join(' ').toLowerCase();
    registerStockEntry({
      filter_no: rawDisp,
      norm: n,
      category,
      unit_price: unitPrice,
      uses: Number((fp && fp.uses) || 0),
      src: inStock > 0 ? (fp ? 'in stock · price book' : 'in stock') : (fp ? 'price book' : 'filter stock'),
      in_stock: inStock,
      stock_item_id: stockItemId,
      filter_stock_id: Number(r.filter_stock_id),
      brand: cleanTxt(r.brand),
      store_name: storeRow ? storeRow.name : null,
      searchNorms,
      searchText,
    });
  }

  // 2. Canonical stock_item_balances rows (captures store_items & filter_prices stocked items not in filter_stock)
  for (const r of canonicalRows || []) {
    const stockItemId = Number(r.stock_item_id);
    const fpByKey = priceByNorm.get(filterNorm(r.item_key)) || null;
    const rawDisp = extractDisplayFilterNo(r.item_name, null, fpByKey && fpByKey.filter_no, r.item_key);
    const n = filterNorm(rawDisp) || filterNorm(r.item_key);
    if (!rawDisp || !n) continue;
    const fp = priceByNorm.get(n) || fpByKey || null;
    const baseBal = r2(r.on_hand_qty);
    const taken = takenByItemId.get(stockItemId) || 0;
    const inStock = r2(baseBal + taken);
    const unitPrice = firstPositivePrice(r.wac_unit_cost, fp && fp.unit_price, r.default_wac, r.item_unit_price);
    const category = extractDisplayCategory(null, fp && fp.category, r.item_name, r.category_name);
    const searchNorms = new Set([n, normKey(rawDisp), filterNorm(r.item_key), normKey(r.item_key), normKey(r.part_number)].filter(Boolean));
    const searchText = [rawDisp, r.item_name, r.part_number, r.item_code, r.item_key, category, fp && fp.notes]
      .filter(Boolean).join(' ').toLowerCase();
    registerStockEntry({
      filter_no: rawDisp,
      norm: n,
      category,
      unit_price: unitPrice,
      uses: Number((fp && fp.uses) || 0),
      src: inStock > 0 ? (fp ? 'in stock · price book' : 'in stock') : (fp ? 'price book' : 'stock master'),
      in_stock: inStock,
      stock_item_id: stockItemId,
      filter_stock_id: null,
      brand: null,
      store_name: storeRow ? storeRow.name : null,
      searchNorms,
      searchText,
    });
  }

  const matchesQuery = (entry) => {
    if (!qRaw) return true;
    if (qNorm && (entry.norm.includes(qNorm) || [...entry.searchNorms].some((sn) => sn.includes(qNorm)))) return true;
    return entry.searchText.includes(qLower);
  };

  // Deduplicate final candidates by norm (preserving best in-stock & price info)
  const mergedByNorm = new Map();
  const upsertCandidate = (cand) => {
    if (!cand || !cand.norm) return;
    const prev = mergedByNorm.get(cand.norm);
    if (!prev) {
      mergedByNorm.set(cand.norm, { ...cand });
      return;
    }
    if ((cand.in_stock || 0) > (prev.in_stock || 0)) {
      prev.in_stock = cand.in_stock;
      if (cand.stock_item_id) prev.stock_item_id = cand.stock_item_id;
      if (cand.filter_stock_id) prev.filter_stock_id = cand.filter_stock_id;
      if (cand.src && cand.in_stock > 0) prev.src = cand.src;
    }
    if (prev.unit_price == null && cand.unit_price != null) prev.unit_price = cand.unit_price;
    if (!prev.category && cand.category) prev.category = cand.category;
    if (!prev.brand && cand.brand) prev.brand = cand.brand;
    if ((cand.uses || 0) > (prev.uses || 0)) prev.uses = cand.uses;
    if (!prev.stock_item_id && cand.stock_item_id) prev.stock_item_id = cand.stock_item_id;
    if (!prev.filter_stock_id && cand.filter_stock_id) prev.filter_stock_id = cand.filter_stock_id;
  };

  // Add matching stocked items (when q is empty, include in-stock items first so 0-stock rows never flood focus list)
  for (const entry of stockEntries) {
    if (!qRaw && !(entry.in_stock > 0)) continue;
    if (!matchesQuery(entry)) continue;
    upsertCandidate({
      filter_no: entry.filter_no,
      norm: entry.norm,
      category: entry.category,
      unit_price: entry.unit_price,
      uses: entry.uses,
      src: entry.src,
      in_stock: entry.in_stock,
      stock_item_id: entry.stock_item_id,
      filter_stock_id: entry.filter_stock_id,
      brand: entry.brand,
      store_name: entry.store_name,
    });
  }

  // Add matching price-book entries
  for (const p of matchedPriceRows || []) {
    const n = p.filter_no_norm || filterNorm(p.filter_no);
    if (!n) continue;
    const st = stockByNorm.get(n) || null;
    const inStock = st ? st.in_stock : 0;
    upsertCandidate({
      filter_no: cleanTxt(p.filter_no) || (st && st.filter_no) || n,
      norm: n,
      category: cleanTxt(p.category) || (st && st.category) || null,
      unit_price: firstPositivePrice(p.unit_price, st && st.unit_price),
      uses: Number(p.uses || 0),
      src: inStock > 0 ? 'in stock · price book' : 'price book',
      in_stock: inStock,
      stock_item_id: st ? st.stock_item_id : null,
      filter_stock_id: st ? st.filter_stock_id : null,
      brand: st ? st.brand : null,
      store_name: storeRow ? storeRow.name : null,
    });
  }

  // Add matching catalogue OEM / HIFI & cross-ref entries when user typed a query
  for (const c of catRows || []) {
    for (const [pn, pnNorm, srcLabel] of [
      [c.oem_pn, c.oem_pn_norm, 'catalogue (OEM)'],
      [c.hifi_pn, c.hifi_pn_norm, 'catalogue (HIFI)'],
    ]) {
      if (!pn || !pnNorm || (qNorm && !pnNorm.includes(qNorm))) continue;
      const st = stockByNorm.get(pnNorm) || null;
      const fp = priceByNorm.get(pnNorm) || null;
      const inStock = st ? st.in_stock : 0;
      upsertCandidate({
        filter_no: cleanTxt(pn),
        norm: pnNorm,
        category: cleanTxt(c.category) || (fp && cleanTxt(fp.category)) || (st && st.category) || null,
        unit_price: firstPositivePrice(fp && fp.unit_price, st && st.unit_price),
        uses: Number((fp && fp.uses) || c.uses || 0),
        src: inStock > 0 ? `in stock · ${srcLabel}` : srcLabel,
        in_stock: inStock,
        stock_item_id: st ? st.stock_item_id : null,
        filter_stock_id: st ? st.filter_stock_id : null,
        brand: st ? st.brand : null,
        store_name: storeRow ? storeRow.name : null,
      });
    }
  }
  for (const x of xrefRows || []) {
    const n = x.part_number_norm || filterNorm(x.part_number);
    if (!n || !x.part_number) continue;
    const st = stockByNorm.get(n) || null;
    const fp = priceByNorm.get(n) || null;
    const inStock = st ? st.in_stock : 0;
    const srcLabel = x.brand ? `cross-ref ${x.brand}` : 'cross-ref';
    upsertCandidate({
      filter_no: cleanTxt(x.part_number),
      norm: n,
      category: cleanTxt(x.category) || (fp && cleanTxt(fp.category)) || (st && st.category) || null,
      unit_price: firstPositivePrice(fp && fp.unit_price, st && st.unit_price),
      uses: Number((fp && fp.uses) || 0),
      src: inStock > 0 ? `in stock · ${srcLabel}` : srcLabel,
      in_stock: inStock,
      stock_item_id: st ? st.stock_item_id : null,
      filter_stock_id: st ? st.filter_stock_id : null,
      brand: cleanTxt(x.brand) || (st ? st.brand : null),
      store_name: storeRow ? storeRow.name : null,
    });
  }

  const rankedItems = [...mergedByNorm.values()]
    .sort((a, b) => {
      // 1. In-stock items always surface ahead of 0-stock entries
      const stockDiff = (b.in_stock > 0 ? 1 : 0) - (a.in_stock > 0 ? 1 : 0);
      if (stockDiff !== 0) return stockDiff;
      // 2. Exact / prefix match on normalized query when typing
      if (qNorm) {
        const exactDiff = (b.norm === qNorm ? 1 : 0) - (a.norm === qNorm ? 1 : 0);
        if (exactDiff !== 0) return exactDiff;
        const preDiff = (b.norm.startsWith(qNorm) ? 1 : 0) - (a.norm.startsWith(qNorm) ? 1 : 0);
        if (preDiff !== 0) return preDiff;
      }
      // 3. Row category affinity (e.g. Fuel Sedimentary -> Fuel Filter / Primary Fuel Filter)
      if (rowCat) {
        const catDiff = categoryMatchScore(b.category, rowCat) - categoryMatchScore(a.category, rowCat);
        if (catDiff !== 0) return catDiff;
      }
      // 4. Higher available qty, priced items, higher usage, shorter/alphabetical code
      const qtyDiff = Number(b.in_stock || 0) - Number(a.in_stock || 0);
      if (qtyDiff !== 0) return qtyDiff;
      const pricedDiff = (b.unit_price != null && b.unit_price > 0 ? 1 : 0) - (a.unit_price != null && a.unit_price > 0 ? 1 : 0);
      if (pricedDiff !== 0) return pricedDiff;
      const usesDiff = Number(b.uses || 0) - Number(a.uses || 0);
      if (usesDiff !== 0) return usesDiff;
      const lenDiff = String(a.norm || '').length - String(b.norm || '').length;
      if (lenDiff !== 0) return lenDiff;
      return String(a.filter_no || '').localeCompare(String(b.filter_no || ''));
    })
    .slice(0, limit);

  // Compute in-stock cross-reference equivalents when queried filter is not in stock
  let equivalents = [];
  const exactItem = qNorm ? rankedItems.find((it) => it.norm === qNorm) : null;
  if (qNorm && !(exactItem && exactItem.in_stock > 0)) {
    const [xCats, cCats] = await Promise.all([
      safeAll(db, 'SELECT DISTINCT catalogue_id FROM core.filter_xrefs WHERE part_number_norm = ? AND catalogue_id IS NOT NULL', qNorm),
      safeAll(db, 'SELECT id AS catalogue_id FROM core.filter_catalogue WHERE oem_pn_norm = ? OR hifi_pn_norm = ?', qNorm, qNorm),
    ]);
    const catIds = [...new Set([...(xCats || []), ...(cCats || [])].map((r) => Number(r.catalogue_id)).filter((n) => n > 0))];
    if (catIds.length) {
      const [sibXrefs, sibCats] = await Promise.all([
        safeAll(
          db,
          `SELECT x.part_number, x.part_number_norm, x.brand, c.category
             FROM core.filter_xrefs x
             LEFT JOIN core.filter_catalogue c ON c.id = x.catalogue_id
            WHERE x.catalogue_id = ANY(?::bigint[])`,
          catIds
        ),
        safeAll(
          db,
          `SELECT id, category, oem_pn, oem_pn_norm, hifi_pn, hifi_pn_norm
             FROM core.filter_catalogue
            WHERE id = ANY(?::bigint[])`,
          catIds
        ),
      ]);
      const eqByNorm = new Map();
      const tryAddEq = (partNo, partNorm, category, brand) => {
        if (!partNorm || partNorm === qNorm || eqByNorm.has(partNorm)) return;
        const st = stockByNorm.get(partNorm);
        if (!st || !(st.in_stock > 0)) return;
        const fp = priceByNorm.get(partNorm) || null;
        eqByNorm.set(partNorm, {
          filter_no: st.filter_no || cleanTxt(partNo),
          norm: partNorm,
          category: st.category || cleanTxt(category) || (fp && cleanTxt(fp.category)) || null,
          unit_price: firstPositivePrice(st.unit_price, fp && fp.unit_price),
          uses: Number((fp && fp.uses) || st.uses || 0),
          src: brand ? `equivalent · ${brand}` : 'equivalent',
          in_stock: st.in_stock,
          stock_item_id: st.stock_item_id,
          filter_stock_id: st.filter_stock_id,
          brand: cleanTxt(brand) || st.brand || null,
          store_name: storeRow ? storeRow.name : null,
        });
      };
      for (const sx of sibXrefs || []) {
        tryAddEq(sx.part_number, sx.part_number_norm || filterNorm(sx.part_number), sx.category, sx.brand);
      }
      for (const sc of sibCats || []) {
        if (sc.oem_pn_norm) tryAddEq(sc.oem_pn, sc.oem_pn_norm, sc.category, 'OEM');
        if (sc.hifi_pn_norm) tryAddEq(sc.hifi_pn, sc.hifi_pn_norm, sc.category, 'HIFI');
      }
      equivalents = [...eqByNorm.values()].sort((a, b) => Number(b.in_stock || 0) - Number(a.in_stock || 0));
    }
  }

  return {
    store: storeRow ? { id: Number(storeRow.id), code: storeRow.code, name: storeRow.name } : null,
    rule: filterRule,
    items: rankedItems,
    equivalents,
  };
}

async function savePrice(user, body = {}) {
  const db = await workshopDb(user);
  const filterNo = String(body.filter_no || '').trim();
  const norm = filterNorm(filterNo);
  if (!filterNo || !norm) throw Object.assign(new Error('filter_no is required'), { status: 400 });
  const existing = await safeGet(db, 'SELECT id FROM core.filter_prices WHERE filter_no_norm = ?', norm);
  if (existing) {
    await db.run(
      'UPDATE core.filter_prices SET filter_no = ?, category = ?, unit_price = ?, notes = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
      filterNo, body.category || null, Number(body.unit_price || 0), body.notes || body.description || null, existing.id
    );
    return safeGet(db, 'SELECT * FROM core.filter_prices WHERE id = ?', existing.id);
  }
  return db.get(
    'INSERT INTO core.filter_prices (filter_no, filter_no_norm, category, unit_price, notes) VALUES (?, ?, ?, ?, ?) RETURNING *',
    filterNo, norm, body.category || null, Number(body.unit_price || 0), body.notes || body.description || null
  );
}

async function xrefBrands(user) {
  const db = await workshopDb(user);
  const rows = await safeAll(db, 'SELECT brand, COUNT(*)::int AS n FROM core.filter_xrefs WHERE brand IS NOT NULL AND TRIM(brand) <> \'\' GROUP BY brand ORDER BY n DESC, brand ASC');
  return rows;
}

async function xrefLookup(user, q) {
  const db = await workshopDb(user);
  const norm = normKey(q);
  if (!norm) return [];
  return safeAll(db, 'SELECT * FROM core.filter_xrefs WHERE part_number_norm = ? ORDER BY id DESC LIMIT 100', norm);
}

async function xrefVehicle(user, assetId) {
  const db = await workshopDb(user);
  const asset = await safeGet(db, 'SELECT id, code, registration, ec_code, type, brand, model_no AS model FROM core.assets WHERE id = ?', Number(assetId));
  if (!asset) return null;
  const filters = await safeAll(db, `
    SELECT sf.filter_no, sf.category AS filter_type, sf.category,
           MAX(fx.brand) AS brand, COUNT(*)::int AS usage_count, MAX(s.service_date) AS last_used
      FROM service_filters sf
      JOIN service_jobs s ON s.id = sf.service_id
      LEFT JOIN core.filter_xrefs fx ON fx.part_number_norm = sf.filter_no_norm
     WHERE s.asset_id = ?
     GROUP BY sf.filter_no, sf.category
     ORDER BY usage_count DESC, sf.filter_no ASC
  `, Number(assetId));
  return { asset, filters };
}

async function xrefCatalogue(user, id) {
  const db = await workshopDb(user);
  const item = await safeGet(db, 'SELECT * FROM core.filter_catalogue WHERE id = ?', Number(id));
  if (!item) return null;
  const xrefs = await safeAll(db, 'SELECT * FROM core.filter_xrefs WHERE catalogue_id = ? ORDER BY id DESC', Number(id));
  return { item, xrefs };
}

async function saveXref(user, body = {}) {
  const db = await workshopDb(user);
  const partNumber = String(body.part_number || body.part_no || '').trim();
  if (!partNumber) throw Object.assign(new Error('part_number is required'), { status: 400 });
  return db.get(
    'INSERT INTO core.filter_xrefs (catalogue_id, brand, part_number, part_number_norm, ref_type, source, note) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *',
    body.catalogue_id ? Number(body.catalogue_id) : null,
    body.brand || null,
    partNumber,
    normKey(partNumber),
    body.ref_type || 'cross',
    body.source || 'manual',
    body.note || body.notes || null
  );
}

async function pendingRequests(user) {
  const db = await workshopDb(user);
  const own = await scope.filterAsync(user, 'r.workshop_id', { store: false });
  const conds = ["r.type = 'service'", "r.approval_status = 'approved'", 'r.service_id IS NULL'];
  const params = [];
  if (own.sql) { conds.push(own.sql); params.push(...own.params); }
  return safeAll(db, `
    SELECT r.*, a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec, p.name AS project_name
      FROM job_requests r
      LEFT JOIN assets a ON a.id = r.asset_id
      LEFT JOIN projects p ON p.id = r.project_id
     WHERE ${conds.join(' AND ')}
     ORDER BY r.id DESC
     LIMIT 200
  `, ...params);
}

async function listServices(user, query = {}) {
  const db = await workshopDb(user);
  const where = [];
  const params = [];
  if (query.include_voided !== '1' && query.include_voided !== true) {
    where.push("COALESCE(s.status, 'ACTIVE') <> 'VOIDED'");
  }
  if (query.asset_id) { where.push('s.asset_id = ?'); params.push(Number(query.asset_id)); }
  if (query.section_id) { where.push('a.section_id = ?'); params.push(Number(query.section_id)); }
  const projId = Number(query.project_id || query.projectId || query.site_id || 0);
  if (projId) { where.push('s.project_id = ?'); params.push(projId); }
  if (query.performed_by_type) {
    const pbt = String(query.performed_by_type).trim().toUpperCase();
    const normPbt = (pbt === 'EXTERNAL_VENDOR' || pbt === 'EXTERNAL' || pbt === 'VENDOR') ? 'EXTERNAL_VENDOR' : 'INTERNAL_WORKSHOP';
    where.push("COALESCE(s.performed_by_type, 'INTERNAL_WORKSHOP') = ?");
    params.push(normPbt);
  }
  if (query.service_type && String(query.service_type).trim()) {
    where.push("LOWER(TRIM(COALESCE(s.service_type, ''))) LIKE ?");
    params.push(`%${String(query.service_type).trim().toLowerCase()}%`);
  }
  if (query.missing_outside === '1' || query.missing_outside === 'true') {
    where.push('COALESCE(s.outside_estimate, 0) <= 0');
  }
  if (query.year && /^\d{4}$/.test(String(query.year).trim())) {
    const yr = String(query.year).trim();
    if (query.month && /^\d{1,2}$/.test(String(query.month).trim())) {
      const mo = String(Number(query.month)).padStart(2, '0');
      where.push('LEFT(CAST(s.service_date AS TEXT), 7) = ?');
      params.push(`${yr}-${mo}`);
    } else {
      where.push('LEFT(CAST(s.service_date AS TEXT), 4) = ?');
      params.push(yr);
    }
  } else {
    if (query.month && /^\d{4}-\d{2}$/.test(String(query.month))) {
      where.push('LEFT(CAST(s.service_date AS TEXT), 7) = ?');
      params.push(String(query.month));
    }
    if (query.from && /^\d{4}-\d{2}-\d{2}$/.test(String(query.from).trim())) {
      where.push('LEFT(CAST(s.service_date AS TEXT), 10) >= ?');
      params.push(String(query.from).trim());
    }
    if (query.to && /^\d{4}-\d{2}-\d{2}$/.test(String(query.to).trim())) {
      where.push('LEFT(CAST(s.service_date AS TEXT), 10) <= ?');
      params.push(String(query.to).trim());
    }
  }
  if (query.q && String(query.q).trim()) {
    const raw = String(query.q).trim();
    const like = `%${raw}%`;
    where.push(`(COALESCE(s.vehicle_label,'') ILIKE ? OR COALESCE(a.code,'') ILIKE ? OR COALESCE(a.registration,'') ILIKE ? OR COALESCE(a.ec_code,'') ILIKE ? OR COALESCE(s.site_location,'') ILIKE ? OR COALESCE(s.service_type,'') ILIKE ? OR COALESCE(s.job_no,'') ILIKE ? OR COALESCE(s.invoice_no,'') ILIKE ? OR COALESCE(s.vendor_name,'') ILIKE ?)`);
    params.push(like, like, like, like, like, like, like, like, like);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = Math.min(Math.max(Number(query.limit) || 300, 1), 2000);
  const rows = await safeAll(db, `
    SELECT s.id, s.asset_id, s.vehicle_label, CAST(s.service_date AS TEXT) AS service_date, s.service_type, s.site_location,
           s.project_id, s.project_id_source, p.name AS project_name, p.code AS project_code,
           s.parts_subtotal::double precision AS parts_subtotal,
           s.labour_charge::double precision AS labour_charge,
           s.sundry_amount::double precision AS sundry_amount,
           s.grand_total::double precision AS grand_total,
           s.outside_estimate::double precision AS outside_estimate,
           s.meter_reading, s.meter_unit, s.next_service_meter, CAST(s.next_service_date AS TEXT) AS next_service_date,
           s.job_no, s.invoice_no, s.performed_by_type, s.vendor_name, s.labour_mode,
           COALESCE(s.external_service_charge, 0)::double precision AS external_service_charge,
           s.repair_details, s.notes, s.upkeeping, s.workshop_id, s.job_request_id, s.job_card_id,
           COALESCE(s.status, 'ACTIVE') AS status, s.voided_at, s.void_reason,
           (SELECT jr_no FROM job_requests WHERE id = s.job_request_id) AS jr_no,
           (SELECT jc.job_no FROM job_cards jc WHERE jc.id = s.job_card_id) AS linked_job_no,
           (SELECT w.code FROM core.workshops w WHERE w.id = s.workshop_id) AS workshop_code,
           a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
           a.section_id, fs.code AS section_code, fs.name AS section_name,
           (SELECT COUNT(*)::int FROM service_filters f WHERE f.service_id = s.id) AS filter_count,
           (SELECT COUNT(*)::int FROM service_oils o WHERE o.service_id = s.id) AS oil_count,
           (SELECT COUNT(*)::int FROM service_filters f LEFT JOIN core.filter_prices fp ON fp.filter_no_norm = f.filter_no_norm
              WHERE f.service_id = s.id AND COALESCE(NULLIF(f.price, 0), fp.unit_price, 0) = 0
                AND f.filter_no IS NOT NULL AND TRIM(f.filter_no) <> '') AS missing_count,
           ${OILS_COST_SQL}::double precision AS oils_cost,
           ${FILTERS_COST_SQL}::double precision AS filters_cost,
           ${PARTS_COST_SQL}::double precision AS parts_cost,
           ${COST_SQL}::double precision AS computed_cost
      FROM service_jobs s
      LEFT JOIN core.assets a ON a.id = s.asset_id
      LEFT JOIN core.projects p ON p.id = s.project_id
      LEFT JOIN core.fleet_sections fs ON fs.id = a.section_id
      ${w}
     ORDER BY s.service_date DESC, s.id DESC
     LIMIT ?
  `, ...params, limit);

  for (const r of rows) {
    r.read_only = false;
    r.oils_cost = r2(r.oils_cost);
    r.filters_cost = r2(r.filters_cost);
    r.parts_cost = r2(r.parts_cost);
    const comp = r2(r.computed_cost);
    const gt = r2(r.grand_total);
    r.computed_cost = comp;
    r.total_service_cost = comp > 0 ? comp : gt;
  }

  if (query.with_summary === '1') {
    const [agg, yearRows] = await Promise.all([
      safeGet(db, `
        SELECT COUNT(*)::int AS total_count,
               SUM(CASE WHEN COALESCE(s.performed_by_type, 'INTERNAL_WORKSHOP') = 'EXTERNAL_VENDOR' THEN 1 ELSE 0 END)::int AS external_count,
               SUM(CASE WHEN COALESCE(s.performed_by_type, 'INTERNAL_WORKSHOP') <> 'EXTERNAL_VENDOR' THEN 1 ELSE 0 END)::int AS internal_count,
               ROUND(COALESCE(SUM(${OILS_COST_SQL}), 0)::numeric, 2)::double precision AS oils_cost,
               ROUND(COALESCE(SUM(${FILTERS_COST_SQL}), 0)::numeric, 2)::double precision AS filters_cost,
               ROUND(COALESCE(SUM(${PARTS_COST_SQL}), 0)::numeric, 2)::double precision AS parts_cost,
               ROUND(COALESCE(SUM(COALESCE(s.labour_charge, 0)), 0)::numeric, 2)::double precision AS labour_cost,
               ROUND(COALESCE(SUM(COALESCE(s.sundry_amount, 0)), 0)::numeric, 2)::double precision AS sundry_cost,
               ROUND(COALESCE(SUM(COALESCE(s.external_service_charge, 0)), 0)::numeric, 2)::double precision AS external_cost,
               ROUND(COALESCE(SUM(COALESCE(s.outside_estimate, 0)), 0)::numeric, 2)::double precision AS outside_estimate_total,
               SUM(CASE WHEN COALESCE(s.outside_estimate, 0) <= 0 AND COALESCE(s.status, 'ACTIVE') <> 'VOIDED' THEN 1 ELSE 0 END)::int AS missing_outside_count,
               ROUND(COALESCE(SUM(CASE WHEN (${COST_SQL}) > 0 THEN (${COST_SQL}) ELSE COALESCE(s.grand_total, 0) END), 0)::numeric, 2)::double precision AS total_service_cost
          FROM service_jobs s
          LEFT JOIN core.assets a ON a.id = s.asset_id
          LEFT JOIN core.fleet_sections fs ON fs.id = a.section_id
          ${w}
      `, ...params),
      safeAll(db, `
        SELECT DISTINCT CAST(LEFT(CAST(service_date AS TEXT), 4) AS INTEGER) AS y
          FROM service_jobs
         WHERE service_date IS NOT NULL
           AND LEFT(CAST(service_date AS TEXT), 4) ~ '^[0-9]{4}$'
           AND CAST(LEFT(CAST(service_date AS TEXT), 4) AS INTEGER) BETWEEN 2020 AND 2035
         ORDER BY y DESC
      `),
    ]);
    return {
      items: rows,
      summary: {
        total_count: Number(agg?.total_count || 0),
        internal_count: Number(agg?.internal_count || 0),
        external_count: Number(agg?.external_count || 0),
        oils_cost: r2(agg?.oils_cost),
        filters_cost: r2(agg?.filters_cost),
        parts_cost: r2(agg?.parts_cost),
        labour_cost: r2(agg?.labour_cost),
        sundry_cost: r2(agg?.sundry_cost),
        external_cost: r2(agg?.external_cost),
        outside_estimate_total: r2(agg?.outside_estimate_total),
        missing_outside_count: Number(agg?.missing_outside_count || 0),
        total_service_cost: r2(agg?.total_service_cost),
      },
      years: yearRows.map((r) => Number(r.y)),
    };
  }
  return rows;
}

async function getService(user, id) {
  const db = await workshopDb(user);
  const sid = Number(id);
  const job = await safeGet(db, `
    SELECT s.*, CAST(s.service_date AS TEXT) AS service_date, CAST(s.next_service_date AS TEXT) AS next_service_date,
           a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
           p.name AS project_name, p.code AS project_code,
           a.section_id, fs.code AS section_code, fs.name AS section_name,
           (SELECT jr_no FROM job_requests WHERE id = s.job_request_id) AS jr_no,
           (SELECT jc.job_no FROM job_cards jc WHERE jc.id = s.job_card_id) AS linked_job_no,
           ${OILS_COST_SQL}::double precision AS oils_cost,
           ${FILTERS_COST_SQL}::double precision AS filters_cost,
           ${PARTS_COST_SQL}::double precision AS parts_cost,
           ${COST_SQL}::double precision AS computed_cost
      FROM service_jobs s
      LEFT JOIN core.assets a ON a.id = s.asset_id
      LEFT JOIN core.projects p ON p.id = s.project_id
      LEFT JOIN core.fleet_sections fs ON fs.id = a.section_id
     WHERE s.id = ?
  `, sid);
  if (!job) return null;
  job.read_only = false;
  job.oils_cost = r2(job.oils_cost);
  job.filters_cost = r2(job.filters_cost);
  job.parts_cost = r2(job.parts_cost);
  const comp = r2(job.computed_cost);
  const gt = r2(job.grand_total);
  job.computed_cost = comp;
  job.total_service_cost = comp > 0 ? comp : gt;
  const [filters, oils, parts, attachments, outsourcingRequests] = await Promise.all([
    safeAll(db, `
      SELECT f.id, f.filter_no, f.filter_no_norm, f.category, f.action_type, f.qty,
             f.price::double precision AS price, f.required_no,
             fp.unit_price::double precision AS book_price
        FROM service_filters f
        LEFT JOIN core.filter_prices fp ON fp.filter_no_norm = f.filter_no_norm
       WHERE f.service_id = ?
       ORDER BY f.id
    `, sid),
    safeAll(db, 'SELECT id, oil_name, oil_type, action_type, qty::double precision AS qty, price::double precision AS price FROM service_oils WHERE service_id = ? ORDER BY id', sid),
    safeAll(db, 'SELECT id, description, unit, rate::double precision AS rate, qty::double precision AS qty, amount::double precision AS amount FROM service_parts WHERE service_id = ? ORDER BY id', sid),
    safeAll(db, `
      SELECT a.id, a.service_id, a.filename, a.mime, a.size_bytes, a.note, a.uploaded_at, u.username AS uploaded_by_name
        FROM service_attachments a
        LEFT JOIN core.users u ON u.id = a.uploaded_by
       WHERE a.service_id = ?
       ORDER BY a.id DESC
    `, sid),
    safeAll(db, `
      SELECT r.*, v.name AS vendor_name, u.full_name AS assigned_engineer_name, cr.full_name AS created_by_name
        FROM core.outsourcing_requests r
        LEFT JOIN core.outsourcing_vendors v ON v.id = r.vendor_id
        LEFT JOIN core.users u ON u.id = r.assigned_engineer_id
        LEFT JOIN core.users cr ON cr.id = r.created_by
       WHERE r.service_record_id = ?
       ORDER BY r.id DESC
    `, sid),
  ]);
  return { ...job, service: job, filters, oils, parts, attachments, outsourcingRequests };
}

async function overlapCheck(user, query = {}) {
  const db = await workshopDb(user);
  const assetId = Number(query.asset_id || 0);
  const serviceDate = cleanTxt(query.service_date);
  const excludeId = Number(query.exclude_service_id || 0);
  if (!assetId || !serviceDate || !/^\d{4}-\d{2}-\d{2}$/.test(serviceDate)) {
    return { has_warnings: false, duplicate_services: [], direct_oil_issues: [], direct_filter_issues: [], service_job_cards: [] };
  }
  const [duplicateServices, directOilIssues, directFilterIssues, serviceJobCards] = await Promise.all([
    safeAll(db, `
      SELECT id, CAST(service_date AS TEXT) AS service_date, service_type, job_no, invoice_no, performed_by_type, grand_total
        FROM service_jobs
       WHERE asset_id = ? AND id <> ? AND COALESCE(status, 'ACTIVE') <> 'VOIDED'
         AND ABS(CAST(service_date AS DATE) - CAST(? AS DATE)) <= 2
       ORDER BY service_date DESC
    `, assetId, excludeId, serviceDate),
    safeAll(db, `
      SELECT sl.id, CAST(sl.txn_date AS TEXT) AS txn_date, pr.name AS product_name,
             ABS(COALESCE(sl.qty, 0))::double precision AS qty,
             COALESCE(sl.unit_price, pr.unit_price, 0)::double precision AS unit_price,
             ROUND((ABS(COALESCE(sl.qty, 0)) * COALESCE(sl.unit_price, pr.unit_price, 0))::numeric, 2)::double precision AS total_cost,
             sl.note
        FROM stock_ledger sl
        JOIN core.products pr ON pr.id = sl.product_id
       WHERE sl.asset_id = ? AND sl.kind = 'issue' AND sl.job_id IS NULL
         AND COALESCE(sl.voided, FALSE) = FALSE
         AND COALESCE(sl.consumer_type, '') <> 'service'
         AND COALESCE(sl.note, '') NOT LIKE 'Service record #%'
         AND sl.service_id IS NULL
         AND ABS(CAST(sl.txn_date AS DATE) - CAST(? AS DATE)) <= 2
       ORDER BY sl.txn_date DESC
    `, assetId, serviceDate),
    safeAll(db, `
      SELECT id, CAST(issue_date AS TEXT) AS issue_date, min_no, category, description, qty, unit_price,
             ROUND((COALESCE(qty, 0) * COALESCE(unit_price, 0))::numeric, 2)::double precision AS total_cost
        FROM issues
       WHERE asset_id = ? AND job_id IS NULL AND service_id IS NULL AND COALESCE(voided, FALSE) = FALSE
         AND (source_table IS NULL OR source_table NOT IN ('stock_ledger', 'general_item_txns'))
         AND (LOWER(COALESCE(category, '')) LIKE '%filter%' OR LOWER(COALESCE(category, '')) LIKE '%lubric%' OR LOWER(COALESCE(category, '')) LIKE '%oil%')
         AND ABS(CAST(issue_date AS DATE) - CAST(? AS DATE)) <= 2
       ORDER BY issue_date DESC
    `, assetId, serviceDate),
    safeAll(db, `
      SELECT id, job_no, type, status, description,
             LEFT(CAST(COALESCE(completed_at, requested_at, created_at) AS TEXT), 10) AS eff_date,
             COALESCE(total_cost, 0)::double precision AS total_cost
        FROM job_cards
       WHERE asset_id = ? AND type = 'service' AND COALESCE(status, '') <> 'REJECTED'
         AND ABS(CAST(COALESCE(completed_at, requested_at, created_at) AS DATE) - CAST(? AS DATE)) <= 5
       ORDER BY id DESC
    `, assetId, serviceDate),
  ]);
  return {
    has_warnings: Boolean(duplicateServices.length || directOilIssues.length || directFilterIssues.length || serviceJobCards.length),
    duplicate_services: duplicateServices,
    direct_oil_issues: directOilIssues,
    direct_filter_issues: directFilterIssues,
    service_job_cards: serviceJobCards,
  };
}

async function getServiceAttachments(user, id) {
  const db = await workshopDb(user);
  return safeAll(db, 'SELECT id, service_id, filename, mime, size_bytes, note, uploaded_by, uploaded_at FROM service_attachments WHERE service_id = ? ORDER BY id DESC', Number(id));
}

async function getAttachment(user, aid) {
  const db = await workshopDb(user);
  return safeGet(db, 'SELECT * FROM service_attachments WHERE id = ?', Number(aid));
}

async function uploadServiceAttachment(user, serviceId, { filename, note, data }) {
  const db = await workshopDb(user);
  const sid = Number(serviceId);
  const exists = await safeGet(db, 'SELECT id FROM service_jobs WHERE id = ?', sid);
  if (!exists) return null;
  const row = await db.get(
    `INSERT INTO service_attachments (service_id, filename, mime, size_bytes, note, data, uploaded_by)
     VALUES (?, ?, 'application/pdf', ?, ?, ?, ?)
     RETURNING id, service_id, filename, mime, size_bytes, note, uploaded_at`,
    sid, filename, data.length, note || null, data, user ? user.id : null
  );
  return row;
}

async function deleteServiceAttachment(user, aid) {
  const db = await workshopDb(user);
  const existing = await safeGet(db, 'SELECT id, service_id, filename, size_bytes FROM service_attachments WHERE id = ?', Number(aid));
  if (!existing) return null;
  await db.run('DELETE FROM service_attachments WHERE id = ?', Number(aid));
  return { ok: true, id: Number(aid) };
}

async function loadServicePlanPgSnapshot(db, { month, assetId = null } = {}) {
  const spEngine = require('../../lib/service_plan_engine');
  const win = spEngine.monthWindow(month);
  const { monthStart, asOf } = win;
  const activeStart = (() => {
    const d = new Date(asOf + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() - 180);
    return d.toISOString().slice(0, 10);
  })();
  const aidNum = assetId ? Number(assetId) : null;
  const [
    assets, assetAliases, identityMappings, rateCards,
    serviceIntervals, serviceIntervalOverrides, serviceSpecs, assignments,
    fuelIssues, meterReadings, fuelMeterReadings,
    breakdowns, repairFilterIssues, activeWork, activeIss, activeMrn,
    serviceJobs, serviceFilters, filterCategoryRules, vehicleFilterSchedules,
    pmTasks, filterPrices, filterStock, filterCatalogue, filterXrefs,
  ] = await Promise.all([
    safeAll(db, `
      SELECT a.id, a.code, a.code_norm, a.registration, a.ec_code, a.type, a.model_no,
             a.asset_class, a.status, a.in_register, a.current_project_id, a.home_project_id,
             a.running_hours, a.category, a.meter_type, a.current_hours,
             p.name AS current_project_name, p.code AS current_project_code
        FROM core.assets a
        LEFT JOIN core.projects p ON p.id = COALESCE(a.current_project_id, a.home_project_id)
       WHERE LOWER(COALESCE(a.status, 'active')) NOT IN ('decommissioned', 'disposed', 'retired')
         ${aidNum ? 'AND a.id = ?' : ''}
       ORDER BY a.code
    `, ...(aidNum ? [aidNum] : [])),
    safeAll(db, 'SELECT raw_norm, asset_id FROM core.asset_aliases WHERE resolved = 1 AND asset_id IS NOT NULL'),
    safeAll(db, "SELECT source_id, source_code, target_id FROM core.fleet_identity_mappings WHERE entity_type = 'ASSET'"),
    safeAll(db, 'SELECT * FROM core.fleet_rental_rates WHERE asset_id IS NOT NULL'),
    safeAll(db, 'SELECT * FROM core.service_intervals'),
    safeAll(db, 'SELECT * FROM service_interval_overrides'),
    safeAll(db, 'SELECT * FROM core.service_specs WHERE asset_id IS NOT NULL'),
    safeAll(db, `
      SELECT fa.asset_id, fa.project_id, p.name AS project_name, p.code AS project_code,
             CAST(fa.start_date AS TEXT) AS start_date, CAST(fa.end_date AS TEXT) AS end_date
        FROM core.fleet_asset_assignments fa
        LEFT JOIN core.projects p ON p.id = fa.project_id
       ORDER BY CASE WHEN fa.end_date IS NULL THEN 0 ELSE 1 END, fa.start_date DESC
    `),
    safeAll(db, `
      SELECT fi.id, fi.issue_no, fi.asset_id, fi.asset_code, fi.vehicle_ref,
             fi.litres::double precision AS litres, fi.meter_reading::double precision AS meter_reading,
             fi.meter_type, CAST(fi.issue_date AS TEXT) AS issue_date,
             fi.station_name, fi.pump_location, fi.driver_name,
             COALESCE(tp.name, ip.name, sp.name, tkp.name, fi.station_name, fi.pump_location, t.name, 'Unallocated Pump') AS site_name,
             t.name AS tank_name
        FROM core.fuel_issues fi
        LEFT JOIN core.fuel_tanks t ON t.id = COALESCE(fi.source_tank_id, fi.bulk_tank_id)
        LEFT JOIN core.projects tkp ON tkp.id = t.project_id
        LEFT JOIN core.projects tp ON tp.id = fi.target_project_id
        LEFT JOIN core.projects ip ON ip.id = fi.project_id
        LEFT JOIN core.projects sp ON sp.id = fi.source_project_id
       WHERE COALESCE(fi.is_voided, FALSE) = FALSE AND COALESCE(fi.voided, FALSE) = FALSE
         AND COALESCE(fi.litres, 0) > 0
       ORDER BY fi.issue_date ASC, fi.created_at ASC
    `),
    safeAll(db, 'SELECT asset_id, reading::double precision AS reading, meter_type, CAST(reading_date AS TEXT) AS reading_date, source FROM core.meter_readings WHERE reading > 0 ORDER BY reading_date ASC'),
    safeAll(db, 'SELECT asset_id, asset_code, meter_reading::double precision AS meter_reading, meter_type, CAST(reading_date AS TEXT) AS reading_date, source FROM core.fuel_meter_readings WHERE meter_reading > 0 ORDER BY reading_date ASC'),
    safeAll(db, `
      SELECT j.id, j.job_no, j.asset_id, j.status, j.description, j.severity, j.breakdown,
             CAST(COALESCE(j.reported_at, j.requested_at, j.created_at) AS TEXT) AS reported_at,
             CAST(j.working_at AS TEXT) AS working_at,
             CAST(j.closed_at AS TEXT) AS closed_at,
             a.code AS vehicle_code, a.registration
        FROM job_cards j
        LEFT JOIN core.assets a ON a.id = j.asset_id
       WHERE j.asset_id IS NOT NULL
         AND (COALESCE(j.breakdown, FALSE) = TRUE OR j.status NOT IN ('CLOSED', 'REJECTED', 'CANCELLED'))
         ${aidNum ? 'AND j.asset_id = ?' : ''}
       ORDER BY j.id DESC LIMIT 1500
    `, ...(aidNum ? [aidNum] : [])),
    safeAll(db, `
      SELECT COALESCE(i.asset_id, j.asset_id) AS asset_id, i.category, i.description,
             CAST(i.issue_date AS TEXT) AS issue_date, j.job_no
        FROM issues i
        JOIN job_cards j ON j.id = i.job_id
       WHERE COALESCE(i.voided, FALSE) = FALSE AND j.type = 'repair'
         AND LEFT(CAST(i.issue_date AS TEXT), 10) >= ? AND LEFT(CAST(i.issue_date AS TEXT), 10) <= ?
    `, monthStart, asOf),
    safeAll(db, `SELECT DISTINCT j.asset_id FROM job_daily_work w JOIN job_cards j ON j.id = w.job_id WHERE j.asset_id IS NOT NULL AND LEFT(CAST(w.work_date AS TEXT), 10) >= ? AND LEFT(CAST(w.work_date AS TEXT), 10) <= ?`, activeStart, asOf),
    safeAll(db, `SELECT DISTINCT asset_id FROM issues WHERE asset_id IS NOT NULL AND COALESCE(voided, FALSE) = FALSE AND LEFT(CAST(issue_date AS TEXT), 10) >= ? AND LEFT(CAST(issue_date AS TEXT), 10) <= ?`, activeStart, asOf),
    safeAll(db, `SELECT DISTINCT asset_id FROM mrn WHERE asset_id IS NOT NULL AND LEFT(CAST(req_date AS TEXT), 10) >= ? AND LEFT(CAST(req_date AS TEXT), 10) <= ?`, activeStart, asOf),
    safeAll(db, `
      SELECT s.id, s.asset_id, LEFT(CAST(s.service_date AS TEXT), 10) AS d,
             s.meter_reading, s.next_service_meter, s.site_location, s.service_type
        FROM service_jobs s
       WHERE s.asset_id IS NOT NULL AND s.service_date IS NOT NULL
         AND COALESCE(s.status, 'ACTIVE') <> 'VOIDED'
         AND LEFT(CAST(s.service_date AS TEXT), 10) <= ?
         ${aidNum ? 'AND s.asset_id = ?' : ''}
       ORDER BY s.asset_id, s.service_date, s.id
    `, asOf, ...(aidNum ? [aidNum] : [])),
    safeAll(db, 'SELECT service_id, filter_no, filter_no_norm, category, action_type, qty FROM service_filters ORDER BY id'),
    safeAll(db, 'SELECT * FROM filter_category_rules'),
    safeAll(db, 'SELECT * FROM vehicle_filter_schedules WHERE COALESCE(active, TRUE) = TRUE ORDER BY id'),
    safeAll(db, `
      SELECT category, interval_hours, component, description, parts
        FROM core.pm_tasks
       WHERE interval_hours >= 250
         AND LOWER(COALESCE(component,'') || ' ' || COALESCE(description,'') || ' ' || COALESCE(parts,'')) LIKE '%filter%'
       ORDER BY category, interval_hours, sort_order
    `),
    safeAll(db, 'SELECT filter_no_norm, unit_price::double precision AS unit_price FROM core.filter_prices WHERE unit_price > 0'),
    safeAll(db, 'SELECT part_no, qty_in_stock::double precision AS qty_in_stock FROM filter_stock WHERE part_no IS NOT NULL'),
    safeAll(db, 'SELECT id, oem_pn, hifi_pn FROM core.filter_catalogue'),
    safeAll(db, 'SELECT catalogue_id, brand, part_number, part_number_norm FROM core.filter_xrefs'),
  ]);
  const mappedBreakdowns = breakdowns.map((b) => {
    const startDay = b.reported_at ? String(b.reported_at).slice(0, 10) : null;
    const endDay = b.working_at ? String(b.working_at).slice(0, 10) : (b.closed_at ? String(b.closed_at).slice(0, 10) : null);
    return {
      ...b,
      status: (b.status === 'CLOSED' || b.working_at) ? 'RESOLVED' : 'OPEN',
      is_open: !(b.status === 'CLOSED' || b.working_at),
      start_date: startDay,
      end_date: endDay,
      breakdown_start: startDay,
      breakdown_end: endDay,
    };
  });
  return {
    assets, assetAliases, identityMappings, rateCards,
    serviceIntervals, serviceIntervalOverrides, serviceSpecs, assignments,
    fuelIssues, meterReadings, fuelMeterReadings,
    breakdowns: mappedBreakdowns,
    repairFilterIssues,
    activeAssetRows: [...activeWork, ...activeIss, ...activeMrn],
    serviceJobs, serviceFilters, filterCategoryRules, vehicleFilterSchedules,
    pmTasks, filterPrices, filterStock, filterCatalogue, filterXrefs,
  };
}

async function servicePlan(user, query = {}) {
  const db = await workshopDb(user);
  const spEngine = require('../../lib/service_plan_engine');
  const month = /^\d{4}-\d{2}$/.test(String(query.month || '')) ? String(query.month) : undefined;
  const includeLongOverdue = query.include_long_overdue === '1' || query.include_long_overdue === 'true' || query.include_parked === '1';
  const includeOk = query.include_ok === '1' || query.include_ok === 'true';
  const site = String(query.site || '').trim();
  const search = String(query.search || query.q || '').trim();
  const assetId = query.asset_id ? Number(query.asset_id) : null;
  const snap = await loadServicePlanPgSnapshot(db, { month, assetId });
  return spEngine.buildAdvancedServicePlan({ month, includeLongOverdue, includeOk, site, search, assetId }, snap);
}

async function servicePlanVehicle(user, assetIdOrCode, query = {}) {
  const db = await workshopDb(user);
  const spEngine = require('../../lib/service_plan_engine');
  let aid = Number(assetIdOrCode);
  if (!Number.isFinite(aid) || aid <= 0) {
    const norm = normKey(assetIdOrCode);
    const match = await safeGet(
      db,
      `SELECT id FROM core.assets WHERE UPPER(COALESCE(code_norm,'')) = ? OR UPPER(REGEXP_REPLACE(COALESCE(ec_code,''),'[^A-Za-z0-9]','','g')) = ? OR UPPER(REGEXP_REPLACE(COALESCE(registration,''),'[^A-Za-z0-9]','','g')) = ? LIMIT 1`,
      norm, norm, norm
    );
    aid = match ? Number(match.id) : 0;
  }
  if (!aid) return null;
  const month = /^\d{4}-\d{2}$/.test(String((query && query.month) || '')) ? String(query.month) : undefined;
  const snap = await loadServicePlanPgSnapshot(db, { month, assetId: aid });
  const plan = spEngine.buildAdvancedServicePlan({ month, assetId: aid, includeLongOverdue: true, includeOk: true }, snap);
  const vehicle = [
    ...(plan.breakdown_opportunities || []),
    ...(plan.carry || []),
    ...(plan.due || []),
    ...(plan.on_breakdown || []),
    ...(plan.ok || []),
    ...(plan.parked || []),
  ][0] || null;
  if (!vehicle) return null;
  return {
    month: plan.month,
    month_start: plan.month_start,
    month_end: plan.month_end,
    as_of: plan.as_of,
    rule_version: plan.rule_version,
    vehicle,
  };
}

async function servicePlanCategoryRules(user) {
  const db = await workshopDb(user);
  const rules = await safeAll(db, 'SELECT * FROM filter_category_rules ORDER BY category ASC');
  return { rules };
}

function parseServiceBody(b, user) {
  const rawPbt = String(b.performed_by_type || '').trim().toUpperCase();
  const performedByType = (rawPbt === 'EXTERNAL_VENDOR' || rawPbt === 'EXTERNAL' || rawPbt === 'VENDOR')
    ? 'EXTERNAL_VENDOR' : 'INTERNAL_WORKSHOP';
  const rawLm = String(b.labour_mode || '').trim().toUpperCase();
  const labourMode = (rawLm === 'FIXED' || rawLm === 'FLAT') ? 'FIXED' : 'PERCENT';
  const rawMu = String(b.meter_unit || '').trim().toUpperCase();
  const meterUnit = (rawMu === 'KM' || rawMu === 'KMS') ? 'KM' : ((rawMu === 'HRS' || rawMu === 'HR' || rawMu === 'HOURS') ? 'HRS' : null);

  const filters = (Array.isArray(b.filters) ? b.filters : []).filter((f) => f && cleanTxt(f.filter_no));
  const oils = (Array.isArray(b.oils) ? b.oils : []).filter((o) => o && cleanTxt(o.oil_name) && (toNum(o.qty, 0) > 0 || toNum(o.price, 0) > 0));
  const parts = (Array.isArray(b.parts) ? b.parts : []).filter((p) => p && cleanTxt(p.description));

  const labourRate = b.labour_rate !== undefined && b.labour_rate !== '' ? toNum(b.labour_rate, 0) : (performedByType === 'EXTERNAL_VENDOR' ? 0 : 20);
  const sundryRate = b.sundry_rate !== undefined && b.sundry_rate !== '' ? toNum(b.sundry_rate, 0) : (performedByType === 'EXTERNAL_VENDOR' ? 0 : 5);
  const externalServiceCharge = Math.max(0, r2(toNum(b.external_service_charge, 0)));
  const rawOutEst = b.outside_estimate !== undefined ? b.outside_estimate : b.outside_labour;
  const outsideEstimate = (rawOutEst === undefined || rawOutEst === null || rawOutEst === '')
    ? null
    : Math.max(0, r2(toNum(rawOutEst, 0)));

  const filterSub = filters.reduce((s, f) => s + toNum(f.price, 0) * toNum(f.qty, 1), 0);
  const oilSub = oils.reduce((s, o) => s + toNum(o.price, 0), 0);
  const partSub = parts.reduce((s, p) => s + (toNum(p.amount, 0) || toNum(p.rate, 0) * toNum(p.qty, 0)), 0);
  const partsSubtotal = r2(filterSub + oilSub + partSub);

  let labourCharge;
  let sundryAmount;
  if (labourMode === 'FIXED') {
    labourCharge = Math.max(0, r2(toNum(b.labour_charge, 0)));
    sundryAmount = Math.max(0, r2(toNum(b.sundry_amount, 0)));
  } else {
    labourCharge = r2((partsSubtotal * labourRate) / 100);
    sundryAmount = r2((partsSubtotal * sundryRate) / 100);
  }
  const grandTotal = (partsSubtotal > 0 || labourCharge > 0 || sundryAmount > 0 || externalServiceCharge > 0)
    ? r2(partsSubtotal + labourCharge + sundryAmount + externalServiceCharge)
    : r2(toNum(b.grand_total, 0));

  return {
    assetId: b.asset_id ? Number(b.asset_id) : null,
    vehicleLabel: cleanTxt(b.vehicle_label) || cleanTxt(b.asset),
    projectId: b.project_id ? Number(b.project_id) : (b.projectId ? Number(b.projectId) : null),
    date: cleanTxt(b.service_date) || new Date().toISOString().slice(0, 10),
    jobNo: cleanTxt(b.job_no),
    invoiceNo: cleanTxt(b.invoice_no),
    regId: cleanTxt(b.reg_id),
    modelNo: cleanTxt(b.model_no),
    meterReading: cleanTxt(b.meter_reading),
    meterUnit,
    nextServiceMeter: cleanTxt(b.next_service_meter),
    nextServiceDate: cleanTxt(b.next_service_date),
    serviceType: cleanTxt(b.service_type) || 'Full Service',
    siteLocation: cleanTxt(b.site_location),
    performedByType,
    vendorName: cleanTxt(b.vendor_name),
    repairDetails: cleanTxt(b.repair_details),
    notes: cleanTxt(b.notes),
    upkeeping: cleanTxt(b.upkeeping),
    labourMode,
    labourRate,
    sundryRate,
    partsSubtotal,
    labourCharge,
    sundryAmount,
    externalServiceCharge,
    outsideEstimate,
    grandTotal,
    jobRequestId: b.job_request_id ? Number(b.job_request_id) : null,
    jobCardId: b.job_card_id ? Number(b.job_card_id) : null,
    workshopId: b.workshop_id ? Number(b.workshop_id) : Number((user && (user.activeWorkshopId || user.workshop_id)) || 1),
    filters,
    oils,
    parts,
    by: user ? (user.fullName || user.full_name || user.username) : null,
  };
}

async function writeServiceChildLinesPg(tx, sid, p) {
  const insertedFilters = [];
  const insertedOils = [];
  for (const f of p.filters) {
    const fn = cleanTxt(f.filter_no);
    const norm = filterNorm(fn);
    let price = f.price === '' || f.price == null ? null : toNum(f.price, 0);
    if ((price == null || price === 0) && norm) {
      const bp = await tx.get('SELECT unit_price FROM core.filter_prices WHERE filter_no_norm = ? LIMIT 1', norm);
      if (bp && Number(bp.unit_price) > 0) price = Number(bp.unit_price);
    }
    const reqNo = cleanTxt(f.required_no) && filterNorm(f.required_no) !== norm ? cleanTxt(f.required_no) : null;
    const actionType = cleanTxt(f.xe) || cleanTxt(f.action_type);
    const qty = toNum(f.qty, 1);
    const fRow = await tx.get(
      `INSERT INTO service_filters (service_id, filter_no, filter_no_norm, category, action_type, qty, price, required_no, required_no_norm)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING id`,
      sid, fn, norm, cleanTxt(f.category), actionType, qty, price || 0, reqNo, reqNo ? filterNorm(reqNo) : null
    );
    insertedFilters.push({
      id: Number(fRow.id),
      filter_no: fn,
      category: cleanTxt(f.category),
      action_type: actionType,
      qty,
      price: price || 0,
      filter_stock_id: f.filter_stock_id ? Number(f.filter_stock_id) : null,
      stock_item_id: f.stock_item_id ? Number(f.stock_item_id) : null,
    });
    if (norm && price && price > 0) {
      const ex = await tx.get('SELECT id FROM core.filter_prices WHERE filter_no_norm = ? LIMIT 1', norm);
      if (ex) {
        await tx.run(
          `UPDATE core.filter_prices SET uses = COALESCE(uses, 0) + 1, category = COALESCE(category, ?), unit_price = ?, updated_by = COALESCE(?, updated_by), updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
          cleanTxt(f.category), price, p.by, ex.id
        );
      } else {
        await tx.run(
          `INSERT INTO core.filter_prices (filter_no, filter_no_norm, category, unit_price, uses, source, updated_by) VALUES (?, ?, ?, ?, 1, 'service', ?)`,
          fn, norm, cleanTxt(f.category), price, p.by
        );
      }
    }
  }
  for (const o of p.oils) {
    const actionType = cleanTxt(o.cv) || cleanTxt(o.action_type);
    const qty = toNum(o.qty, 0);
    const linePrice = toNum(o.price, 0);
    const oRow = await tx.get(
      `INSERT INTO service_oils (service_id, oil_name, oil_type, action_type, qty, price)
       VALUES (?, ?, ?, ?, ?, ?)
       RETURNING id`,
      sid, cleanTxt(o.oil_name), cleanTxt(o.oil_type), actionType, qty, linePrice
    );
    insertedOils.push({
      id: Number(oRow.id),
      oil_name: cleanTxt(o.oil_name),
      oil_type: cleanTxt(o.oil_type),
      action_type: actionType,
      qty,
      price: linePrice,
      product_id: o.product_id ? Number(o.product_id) : null,
    });
  }
  for (const pt of p.parts) {
    const amt = r2(toNum(pt.amount, 0) || toNum(pt.rate, 0) * toNum(pt.qty, 0));
    await tx.run(
      `INSERT INTO service_parts (service_id, description, unit, rate, qty, amount) VALUES (?, ?, ?, ?, ?, ?)`,
      sid, cleanTxt(pt.description), cleanTxt(pt.unit), toNum(pt.rate, 0), toNum(pt.qty, 0), amt
    );
  }
  return { filters: insertedFilters, oils: insertedOils };
}

async function createService(user, body = {}) {
  const db = await workshopDb(user);
  const p = parseServiceBody(body, user);
  if (!p.assetId && !p.vehicleLabel) {
    throw Object.assign(new Error('Vehicle / machine is required'), { status: 400 });
  }
  if (p.performedByType === 'EXTERNAL_VENDOR' && !p.vendorName) {
    throw Object.assign(new Error('Vendor name is required when Performed By is External Vendor'), { status: 400 });
  }
  const { sid, stockResult } = await db.tx(async (tx) => {
    if (p.jobRequestId) {
      const jr = await tx.get(
        'SELECT id, jr_no, approval_status, service_id FROM job_requests WHERE id = ? FOR UPDATE',
        p.jobRequestId
      );
      if (!jr) throw Object.assign(new Error('Job request not found'), { status: 404 });
      if (jr.approval_status && jr.approval_status !== 'approved') {
        throw Object.assign(new Error(`Job request ${jr.jr_no} is not approved (${jr.approval_status})`), { status: 409 });
      }
      if (jr.service_id) {
        const existingSvc = await tx.get('SELECT id, job_no, status FROM service_jobs WHERE id = ?', jr.service_id);
        if (existingSvc && String(existingSvc.status || 'ACTIVE') !== 'VOIDED') {
          throw Object.assign(
            new Error(`Job request ${jr.jr_no} already has service record ${existingSvc.job_no || '#' + existingSvc.id}`),
            { status: 409, data: { service: existingSvc } }
          );
        }
      }
    }
    const jobNo = p.jobNo || `SVC-${Date.now()}`;
    const physStoreId = await ServiceConsumptionService.resolveServiceStoreLocationId(tx.coreDb(), {
      body,
      user,
      schema: tx.schema,
    });
    const row = await tx.get(`
      INSERT INTO service_jobs (
        vehicle_label, asset_id, project_id, service_date, job_no, invoice_no, reg_id, model_no,
        meter_reading, meter_unit, next_service_meter, next_service_date,
        service_type, site_location, performed_by_type, vendor_name,
        repair_details, notes, upkeeping, labour_mode, labour_rate, sundry_rate,
        parts_subtotal, labour_charge, sundry_amount, external_service_charge, outside_estimate, grand_total,
        workshop_id, physical_store_id, job_request_id, job_card_id, status, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', CURRENT_TIMESTAMP)
      RETURNING *
    `,
      p.vehicleLabel, p.assetId, p.projectId, p.date, jobNo, p.invoiceNo, p.regId, p.modelNo,
      p.meterReading, p.meterUnit, p.nextServiceMeter, p.nextServiceDate,
      p.serviceType, p.siteLocation, p.performedByType, p.vendorName,
      p.repairDetails, p.notes, p.upkeeping, p.labourMode, p.labourRate, p.sundryRate,
      p.partsSubtotal, p.labourCharge, p.sundryAmount, p.externalServiceCharge, p.outsideEstimate, p.grandTotal,
      p.workshopId, physStoreId, p.jobRequestId, p.jobCardId
    );
    const id = Number(row.id);
    if (p.jobRequestId) {
      await tx.run('UPDATE job_requests SET service_id = ? WHERE id = ?', id, p.jobRequestId);
    }
    const insertedLines = await writeServiceChildLinesPg(tx, id, p);
    const stockRes = await ServiceConsumptionService.applyServiceConsumption(
      tx.raw,
      tx.coreDb(),
      tx.schema,
      row,
      insertedLines,
      user,
      { body, physical_store_id: physStoreId }
    );
    await refreshServiceCostingPg(tx.raw, tx.schema, [{ assetId: row.asset_id, serviceDate: row.service_date }], row.job_card_id);
    return { sid: id, stockResult: stockRes };
  });
  const full = await getService(user, sid);
  return {
    ...full,
    id: sid,
    service: full.service,
    oil_issues: p.oils.length,
    stock_deducted: stockResult.stock_deducted,
    stock_deductions: stockResult.deductions,
    skipped_unmatched: stockResult.skipped_unmatched,
  };
}

async function updateService(user, id, body = {}) {
  const db = await workshopDb(user);
  const sid = Number(id);
  const hasLines = Array.isArray(body.filters) || Array.isArray(body.oils) || Array.isArray(body.parts);
  const updated = await db.tx(async (tx) => {
    const existing = await tx.get('SELECT * FROM service_jobs WHERE id = ? FOR UPDATE', sid);
    if (!existing) return null;
    if (existing.status === 'VOIDED') {
      throw Object.assign(new Error('Cannot edit a voided service record'), { status: 409 });
    }
    const prevPbt = String(existing.performed_by_type || 'INTERNAL_WORKSHOP').trim().toUpperCase();

    if (hasLines) {
      const p = parseServiceBody(body, user);
      if (p.performedByType === 'EXTERNAL_VENDOR' && !p.vendorName && !existing.vendor_name) {
        throw Object.assign(new Error('Vendor name is required when Performed By is External Vendor'), { status: 400 });
      }
      // CRITICAL: Snapshot BOTH persisted line quantities AND active canonical ISSUE_OUT posted
      // quantities per stock_item_id BEFORE calling reverseServiceConsumption() or deleting lines.
      const baseline = await ServiceConsumptionService.snapshotServiceConsumptionBaseline(
        tx.raw, tx.coreDb(), tx.schema, existing, user, { body }
      );
      // Reverse previous canonical stock deductions before replacing lines
      await ServiceConsumptionService.reverseServiceConsumption(
        tx.raw, tx.coreDb(), tx.schema, sid, user, `Service #${sid} edited`
      );
      const savedRow = await tx.get(`
        UPDATE service_jobs SET
          vehicle_label = COALESCE(?, vehicle_label),
          asset_id = COALESCE(?, asset_id),
          project_id = COALESCE(?, project_id),
          service_date = ?,
          job_no = COALESCE(?, job_no),
          invoice_no = ?,
          reg_id = COALESCE(?, reg_id),
          model_no = COALESCE(?, model_no),
          meter_reading = ?,
          meter_unit = ?,
          next_service_meter = ?,
          next_service_date = ?,
          service_type = ?,
          site_location = ?,
          performed_by_type = ?,
          vendor_name = ?,
          repair_details = ?,
          notes = ?,
          upkeeping = ?,
          labour_mode = ?,
          labour_rate = ?,
          sundry_rate = ?,
          parts_subtotal = ?,
          labour_charge = ?,
          sundry_amount = ?,
          external_service_charge = ?,
          outside_estimate = ?,
          grand_total = ?,
          job_card_id = COALESCE(?, job_card_id),
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
        RETURNING *
      `,
        p.vehicleLabel, p.assetId, p.projectId, p.date, p.jobNo, p.invoiceNo, p.regId, p.modelNo,
        p.meterReading, p.meterUnit, p.nextServiceMeter, p.nextServiceDate,
        p.serviceType, p.siteLocation, p.performedByType, p.vendorName || existing.vendor_name,
        p.repairDetails, p.notes, p.upkeeping, p.labourMode, p.labourRate, p.sundryRate,
        p.partsSubtotal, p.labourCharge, p.sundryAmount, p.externalServiceCharge,
        (body.outside_estimate !== undefined || body.outside_labour !== undefined) ? p.outsideEstimate : existing.outside_estimate,
        p.grandTotal,
        p.jobCardId, sid
      );
      await tx.run('DELETE FROM service_filters WHERE service_id = ?', sid);
      await tx.run('DELETE FROM service_oils WHERE service_id = ?', sid);
      await tx.run('DELETE FROM service_parts WHERE service_id = ?', sid);
      const insertedLines = await writeServiceChildLinesPg(tx, sid, p);
      await ServiceConsumptionService.applyServiceConsumption(
        tx.raw, tx.coreDb(), tx.schema, savedRow, insertedLines, user, { body, baseline }
      );
      await refreshServiceCostingPg(
        tx.raw,
        tx.schema,
        [
          { assetId: existing.asset_id, serviceDate: existing.service_date },
          { assetId: savedRow.asset_id, serviceDate: savedRow.service_date },
        ],
        savedRow.job_card_id || existing.job_card_id
      );
      return true;
    }

    const rawNextPbt = body.performed_by_type !== undefined ? String(body.performed_by_type || '').trim().toUpperCase() : null;
    const nextPbt = rawNextPbt
      ? ((rawNextPbt === 'EXTERNAL_VENDOR' || rawNextPbt === 'EXTERNAL' || rawNextPbt === 'VENDOR') ? 'EXTERNAL_VENDOR' : 'INTERNAL_WORKSHOP')
      : prevPbt;
    const labour = body.labour_charge != null ? Number(body.labour_charge) : Number(existing.labour_charge || 0);
    const sundry = body.sundry_amount != null ? Number(body.sundry_amount) : Number(existing.sundry_amount || 0);
    const ext = body.external_service_charge != null ? Number(body.external_service_charge) : Number(existing.external_service_charge || 0);
    const rawOut = body.outside_estimate !== undefined ? body.outside_estimate : body.outside_labour;
    const outEst = rawOut === undefined
      ? existing.outside_estimate
      : ((rawOut === null || rawOut === '') ? null : Math.max(0, r2(Number(rawOut) || 0)));
    const grand = body.grand_total != null ? Number(body.grand_total) : r2(Number(existing.parts_subtotal || 0) + labour + sundry + ext);
    const savedRow = await tx.get(
      `UPDATE service_jobs
          SET asset_id = COALESCE(?, asset_id),
              service_date = COALESCE(?, service_date),
              service_type = COALESCE(?, service_type),
              meter_reading = COALESCE(?, meter_reading),
              performed_by_type = ?,
              vendor_name = COALESCE(?, vendor_name),
              labour_charge = ?,
              sundry_amount = ?,
              external_service_charge = ?,
              outside_estimate = ?,
              grand_total = ?,
              notes = COALESCE(?, notes),
              updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
        RETURNING *`,
      body.asset_id != null ? Number(body.asset_id) : null,
      body.service_date || null,
      body.service_type || null,
      body.meter_reading != null ? String(body.meter_reading) : null,
      nextPbt,
      body.vendor_name !== undefined ? cleanTxt(body.vendor_name) : null,
      labour, sundry, ext, outEst, grand,
      body.notes !== undefined ? (body.notes || null) : null,
      sid
    );
    if (prevPbt !== nextPbt) {
      await ServiceConsumptionService.reverseServiceConsumption(
        tx.raw, tx.coreDb(), tx.schema, sid, user, `Service #${sid} switched to ${nextPbt}`
      );
      if (nextPbt === 'INTERNAL_WORKSHOP') {
        const curFilters = await tx.all('SELECT * FROM service_filters WHERE service_id = ? ORDER BY id ASC', sid);
        const curOils = await tx.all('SELECT * FROM service_oils WHERE service_id = ? ORDER BY id ASC', sid);
        await ServiceConsumptionService.applyServiceConsumption(
          tx.raw, tx.coreDb(), tx.schema, savedRow, { filters: curFilters, oils: curOils }, user,
          { body, revTag: Date.now() }
        );
      }
    }
    await refreshServiceCostingPg(
      tx.raw,
      tx.schema,
      [
        { assetId: existing.asset_id, serviceDate: existing.service_date },
        { assetId: savedRow.asset_id, serviceDate: savedRow.service_date },
      ],
      savedRow.job_card_id || existing.job_card_id
    );
    return true;
  });
  if (!updated) return null;
  return getService(user, sid);
}

async function saveCategoryRules(user, body = {}) {
  const db = await workshopDb(user);
  const items = Array.isArray(body.rules) ? body.rules : [body];
  if (!items.length) throw Object.assign(new Error('No category rules supplied'), { status: 400 });
  const actor = (user && (user.username || user.full_name)) || 'system';
  for (const item of items) {
    const category = String(item.category || '').trim();
    if (!category) throw Object.assign(new Error('category is required'), { status: 400 });
    const everyN = Number(item.every_n_services || 1);
    if (!Number.isInteger(everyN) || everyN < 1 || everyN > 20) {
      throw Object.assign(new Error(`Invalid every_n_services for ${category} (must be 1..20)`), { status: 400 });
    }
    const between = String(item.between_action || 'SKIP').toUpperCase() === 'E' ? 'E' : 'SKIP';
    const defH = item.default_hours != null && item.default_hours !== '' ? Number(item.default_hours) : (item.interval_hours != null ? Number(item.interval_hours) : null);
    const defK = item.default_km != null && item.default_km !== '' ? Number(item.default_km) : null;
    await db.run(
      `INSERT INTO filter_category_rules
         (category, every_n_services, default_hours, default_km, between_action, notes, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT (category) DO UPDATE SET
         every_n_services = EXCLUDED.every_n_services,
         default_hours = EXCLUDED.default_hours,
         default_km = EXCLUDED.default_km,
         between_action = EXCLUDED.between_action,
         notes = EXCLUDED.notes,
         updated_by = EXCLUDED.updated_by,
         updated_at = CURRENT_TIMESTAMP`,
      category, everyN, defH, defK, between, item.notes || null, actor
    );
  }
  const rules = await safeAll(db, 'SELECT * FROM filter_category_rules ORDER BY every_n_services ASC, category ASC');
  return { ok: true, rules };
}

async function saveVehicleFilterSchedule(user, assetId, body = {}) {
  const db = await workshopDb(user);
  const aid = Number(assetId);
  const asset = await safeGet(db, 'SELECT id, code FROM assets WHERE id = ?', aid);
  if (!asset) return null;
  const actor = (user && (user.username || user.full_name)) || 'system';
  if (body.interval_override) {
    const ov = body.interval_override;
    if (ov.clear) {
      await db.run('DELETE FROM service_interval_overrides WHERE asset_id = ?', aid);
    } else if (ov.interval_value != null && ov.interval_value !== '') {
      const invVal = Number(ov.interval_value);
      if (!(invVal > 0)) throw Object.assign(new Error('interval_value must be greater than 0'), { status: 400 });
      const basis = ov.basis && ['HOURS', 'KM'].includes(String(ov.basis).toUpperCase()) ? String(ov.basis).toUpperCase() : null;
      await db.run(
        `INSERT INTO service_interval_overrides (asset_id, basis, interval_value, warn_threshold, combine_pct, notes, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
         ON CONFLICT (asset_id) DO UPDATE SET
           basis = EXCLUDED.basis, interval_value = EXCLUDED.interval_value,
           warn_threshold = EXCLUDED.warn_threshold, combine_pct = EXCLUDED.combine_pct,
           notes = EXCLUDED.notes, updated_by = EXCLUDED.updated_by, updated_at = CURRENT_TIMESTAMP`,
        aid, basis, invVal,
        ov.warn_threshold != null && ov.warn_threshold !== '' ? Number(ov.warn_threshold) : null,
        ov.combine_pct != null && ov.combine_pct !== '' ? Math.max(0, Math.min(0.9, Number(ov.combine_pct))) : 0.2,
        ov.notes || null, actor
      );
    }
  }
  const list = Array.isArray(body.schedules) ? body.schedules : (body.category ? [body] : []);
  for (const s of list) {
    const category = String(s.category || '').trim();
    if (!category) continue;
    const partNo = String(s.part_no || s.filter_no || '').trim() || null;
    const partNorm = partNo ? partNo.toUpperCase().replace(/[^A-Z0-9]/g, '') : null;
    const everyN = Math.max(1, Number(s.every_n_services || 1));
    const intervalUnits = s.interval_units != null ? Number(s.interval_units) : (s.interval_hours != null ? Number(s.interval_hours) : null);
    const existing = await safeGet(db, 'SELECT id FROM vehicle_filter_schedules WHERE asset_id = ? AND category = ? LIMIT 1', aid, category);
    if (existing) {
      await db.run(
        `UPDATE vehicle_filter_schedules
            SET part_no = COALESCE(?, part_no), part_no_norm = COALESCE(?, part_no_norm),
                qty = COALESCE(?, qty), every_n_services = ?, interval_units = COALESCE(?, interval_units),
                between_action = COALESCE(?, between_action), active = COALESCE(?, active),
                notes = COALESCE(?, notes), updated_by = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ?`,
        partNo, partNorm, s.qty != null ? Number(s.qty) : null, everyN, intervalUnits,
        s.between_action || null, s.active !== undefined ? Boolean(s.active) : true, s.notes || null, actor, existing.id
      );
    } else {
      await db.run(
        `INSERT INTO vehicle_filter_schedules
           (asset_id, category, part_no, part_no_norm, qty, every_n_services, interval_units, between_action, active, source, notes, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, TRUE, 'manual', ?, ?, CURRENT_TIMESTAMP)`,
        aid, category, partNo, partNorm, Number(s.qty || 1), everyN, intervalUnits, s.between_action || 'SKIP', s.notes || null, actor
      );
    }
  }
  const detail = await servicePlanVehicle(user, aid);
  return { ok: true, detail };
}

async function createServiceRequest(user, assetId, body = {}) {
  const db = await workshopDb(user);
  const aid = Number(assetId);
  const asset = await safeGet(db, 'SELECT id, code, current_project_id, home_project_id FROM assets WHERE id = ?', aid);
  if (!asset) return null;
  const maxRow = await safeGet(db, 'SELECT COALESCE(MAX(id), 0)::int AS m FROM job_requests', []);
  const jrNo = `JR-SVC-${Number(maxRow?.m || 0) + 1}`;
  const today = new Date().toISOString().slice(0, 10);
  const row = await db.get(
    `INSERT INTO job_requests
       (jr_no, req_date, asset_id, project_id, type, severity, description, approval_status, requested_by, requested_by_user, workshop_id, service_type)
     VALUES (?, ?, ?, ?, 'service', 'normal', ?, 'requested', ?, ?, ?, ?)
     RETURNING *`,
    jrNo, today, aid,
    body.project_id ? Number(body.project_id) : (asset.current_project_id || asset.home_project_id || null),
    body.description || body.notes || `Planned service for ${asset.code}`,
    (user && (user.fullName || user.full_name || user.username)) || 'user',
    user ? user.id : null,
    Number(body.workshop_id || (user && (user.activeWorkshopId || user.workshop_id)) || 1),
    body.service_type || 'Planned Service'
  );
  return { ok: true, request: row, id: row.id };
}

async function getOutsideSuggestions(user, query = {}) {
  const db = await workshopDb(user);
  const normType = (t) => String(t || '').trim().toUpperCase().replace(/\s+/g, ' ');
  const medianOf = (arr) => {
    const nums = arr.map(Number).filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
    if (!nums.length) return 0;
    const mid = Math.floor(nums.length / 2);
    return r2(nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2);
  };

  // Load historical populated outside_estimate records once for deterministic tier-1 (same vehicle) & tier-2 (asset type median) matching
  const histRows = await safeAll(db, `
    SELECT s.id, s.asset_id, CAST(s.service_date AS TEXT) AS service_date,
           s.outside_estimate::double precision AS outside_estimate,
           a.type AS asset_type
      FROM service_jobs s
      LEFT JOIN core.assets a ON a.id = s.asset_id
     WHERE COALESCE(s.outside_estimate, 0) > 0
       AND COALESCE(s.status, 'ACTIVE') <> 'VOIDED'
     ORDER BY s.service_date DESC, s.id DESC
  `);

  const byAssetAll = new Map();
  const byAssetFull = new Map();
  const byTypeVals = new Map();
  for (const h of histRows) {
    const val = r2(h.outside_estimate);
    if (val <= 0) continue;
    if (h.asset_id) {
      const aid = Number(h.asset_id);
      if (!byAssetAll.has(aid)) byAssetAll.set(aid, { val, date: h.service_date, count: 0 });
      byAssetAll.get(aid).count++;
      // Prefer full-service rates (>= 2500) over tiny partial top-up outliers when suggesting for full services
      if (val >= 2500) {
        if (!byAssetFull.has(aid)) byAssetFull.set(aid, { val, date: h.service_date, count: 0 });
        byAssetFull.get(aid).count++;
      }
    }
    const nt = normType(h.asset_type);
    if (nt && val >= 2500) {
      if (!byTypeVals.has(nt)) byTypeVals.set(nt, []);
      byTypeVals.get(nt).push(val);
    }
  }

  const byTypeMedian = new Map();
  for (const [nt, vals] of byTypeVals.entries()) {
    byTypeMedian.set(nt, { val: medianOf(vals), count: vals.length });
  }

  const resolveForAsset = (assetId, assetTypeRaw, isMinor = false) => {
    const aid = Number(assetId || 0);
    const nt = normType(assetTypeRaw);
    const hit = (!isMinor && byAssetFull.get(aid)) || byAssetAll.get(aid);
    if (hit) {
      return {
        suggested_outside: hit.val,
        suggestion_source: 'SAME_VEHICLE',
        reference_date: hit.date || null,
        sample_count: hit.count,
      };
    }
    const th = nt ? byTypeMedian.get(nt) : null;
    if (th && th.val > 0) {
      return {
        suggested_outside: th.val,
        suggestion_source: 'ASSET_TYPE',
        reference_date: null,
        sample_count: th.count,
      };
    }
    return { suggested_outside: null, suggestion_source: 'NONE', reference_date: null, sample_count: 0 };
  };

  // Single-vehicle mode (used by New/Edit Service form)
  if (query.asset_id && !query.service_ids && query.batch !== '1') {
    const aid = Number(query.asset_id);
    const asset = await safeGet(db, 'SELECT id, type, registration, code FROM core.assets WHERE id = ?', aid);
    const sug = resolveForAsset(aid, asset && asset.type, false);
    return {
      asset_id: aid,
      asset_type: (asset && asset.type) || null,
      ...sug,
    };
  }

  // Batch mode (used by Service Records "Fill Missing Outside Values" review modal)
  const where = ["COALESCE(s.status, 'ACTIVE') <> 'VOIDED'", 'COALESCE(s.outside_estimate, 0) <= 0'];
  const params = [];
  if (query.service_ids) {
    const ids = String(query.service_ids).split(',').map((x) => Number(x.trim())).filter((n) => Number.isFinite(n) && n > 0).slice(0, 500);
    if (!ids.length) return { items: [], stats: { total: 0, same_vehicle: 0, asset_type: 0, manual: 0 } };
    where.push(`s.id IN (${ids.map(() => '?').join(',')})`);
    params.push(...ids);
  } else {
    if (query.asset_id) { where.push('s.asset_id = ?'); params.push(Number(query.asset_id)); }
    if (query.section_id) { where.push('a.section_id = ?'); params.push(Number(query.section_id)); }
    if (query.year && /^\d{4}$/.test(String(query.year).trim())) {
      const yr = String(query.year).trim();
      if (query.month && /^\d{1,2}$/.test(String(query.month).trim())) {
        const mo = String(Number(query.month)).padStart(2, '0');
        where.push('LEFT(CAST(s.service_date AS TEXT), 7) = ?');
        params.push(`${yr}-${mo}`);
      } else {
        where.push('LEFT(CAST(s.service_date AS TEXT), 4) = ?');
        params.push(yr);
      }
    }
    if (query.from && /^\d{4}-\d{2}-\d{2}$/.test(String(query.from).trim())) {
      where.push('LEFT(CAST(s.service_date AS TEXT), 10) >= ?');
      params.push(String(query.from).trim());
    }
    if (query.to && /^\d{4}-\d{2}-\d{2}$/.test(String(query.to).trim())) {
      where.push('LEFT(CAST(s.service_date AS TEXT), 10) <= ?');
      params.push(String(query.to).trim());
    }
  }
  const lim = Math.min(Math.max(Number(query.limit) || 300, 1), 1000);
  const missingRows = await safeAll(db, `
    SELECT s.id, s.asset_id, s.vehicle_label, CAST(s.service_date AS TEXT) AS service_date,
           s.service_type, s.performed_by_type, s.job_no,
           s.labour_charge::double precision AS labour_charge,
           s.grand_total::double precision AS grand_total,
           a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec, a.type AS asset_type,
           (SELECT COUNT(*)::int FROM service_oils o WHERE o.service_id = s.id) AS oil_count,
           (SELECT COUNT(*)::int FROM service_filters f WHERE f.service_id = s.id) AS filter_count,
           ${OILS_COST_SQL}::double precision AS oils_cost,
           ${FILTERS_COST_SQL}::double precision AS filters_cost,
           ${COST_SQL}::double precision AS computed_cost
      FROM service_jobs s
      LEFT JOIN core.assets a ON a.id = s.asset_id
     WHERE ${where.join(' AND ')}
     ORDER BY s.service_date DESC, s.id DESC
     LIMIT ?
  `, ...params, lim);

  const stats = { total: missingRows.length, same_vehicle: 0, asset_type: 0, manual: 0, minor_flagged: 0 };
  const items = missingRows.map((r) => {
    const oilsCost = r2(r.oils_cost);
    const filtersCost = r2(r.filters_cost);
    const totalCost = r2(r.computed_cost) > 0 ? r2(r.computed_cost) : r2(r.grand_total);
    const stLower = String(r.service_type || '').toLowerCase();
    const isMinor = (oilsCost <= 0 && Number(r.oil_count || 0) === 0) ||
      /filter\s*only|top\s*up|grease|wash/i.test(stLower);
    const sug = resolveForAsset(r.asset_id, r.asset_type, isMinor);
    if (sug.suggestion_source === 'SAME_VEHICLE') stats.same_vehicle++;
    else if (sug.suggestion_source === 'ASSET_TYPE') stats.asset_type++;
    else stats.manual++;
    if (isMinor) stats.minor_flagged++;
    return {
      id: r.id,
      service_date: r.service_date,
      asset_id: r.asset_id,
      vehicle_label: r.asset_reg || r.asset_code || r.vehicle_label || '',
      asset_type: r.asset_type || '',
      service_type: r.service_type || '',
      performed_by_type: r.performed_by_type || 'INTERNAL_WORKSHOP',
      job_no: r.job_no || '',
      labour_charge: r2(r.labour_charge),
      oils_cost: oilsCost,
      filters_cost: filtersCost,
      total_service_cost: totalCost,
      is_minor_service: isMinor,
      ...sug,
    };
  });

  return { items, stats };
}

async function deleteService(user, id, reason = '') {
  const db = await workshopDb(user);
  const sid = Number(id);
  const result = await db.tx(async (tx) => {
    const existing = await tx.get('SELECT id, status, asset_id, service_date, job_card_id FROM service_jobs WHERE id = ? FOR UPDATE', sid);
    if (!existing) return null;
    if (existing.status === 'VOIDED') {
      return { ok: true, id: sid, already_voided: true, reversed_count: 0 };
    }
    const rev = await ServiceConsumptionService.reverseServiceConsumption(
      tx.raw, tx.coreDb(), tx.schema, sid, user, reason || 'Voided'
    );
    await tx.run(
      "UPDATE service_jobs SET status = 'VOIDED', voided_at = CURRENT_TIMESTAMP, voided_by = ?, void_reason = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      user ? user.id : null, reason || 'Voided', sid
    );
    await refreshServiceCostingPg(tx.raw, tx.schema, [{ assetId: existing.asset_id, serviceDate: existing.service_date }], existing.job_card_id);
    return { ok: true, id: sid, reversed_count: rev.reversed_count };
  });
  return result;
}

module.exports = {
  isPg,
  reference,
  resolveSite,
  stats,
  listPrices,
  listCategories,
  lookupPrice,
  searchFilters,
  stockContext,
  stockSearch,
  savePrice,
  xrefBrands,
  xrefLookup,
  xrefVehicle,
  xrefCatalogue,
  saveXref,
  pendingRequests,
  listServices,
  getOutsideSuggestions,
  getService,
  overlapCheck,
  getServiceAttachments,
  getAttachment,
  uploadServiceAttachment,
  deleteServiceAttachment,
  servicePlan,
  servicePlanVehicle,
  servicePlanCategoryRules,
  createService,
  updateService,
  saveCategoryRules,
  saveVehicleFilterSchedule,
  createServiceRequest,
  deleteService,
};
