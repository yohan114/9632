'use strict';

/**
 * Canonical Filter Stock & Vehicle Service Consumption Service (PostgreSQL 16+ — Phase 2C).
 *
 * Owns:
 *  1. `filter_stock` create & receive (`createFilterStockWithLedger`, `receiveFilterStockWithLedger`)
 *     with `SELECT ... FOR UPDATE`, canonical `core.stock_items` (`item_type = 'filter'`),
 *     `StockLedgerService.postMovement()` (`OPENING_BALANCE` / `GRN_IN`), and same-tx legacy
 *     mirrors (`filter_stock`, `filter_stock_ledger`, `stock_moves`).
 *  2. Vehicle service (`service_jobs`) filter & oil consumption (`applyServiceConsumption`) and
 *     atomic edit/void reversal (`reverseServiceConsumption`):
 *       - `EXTERNAL_VENDOR`: explicitly skips all workshop stock deductions.
 *       - `INTERNAL_WORKSHOP`: deducts catalogued `filter_stock` / `core.stock_items` (`filter`)
 *         and `core.products` (`oil`) lines via `StockLedgerService.postMovement()` (`ISSUE_OUT`)
 *         + same-tx legacy shadow mirrors (`filter_stock`, `filter_stock_ledger`, `stock_ledger`,
 *         `core.products.stock_qty`, `stock_moves`).
 *       - Unmatched free-text filter or oil lines (no catalogued `filter_stock`, `core.stock_items`,
 *         or `core.products` match) are saved cleanly on the service record and skipped for stock
 *         deduction without failing the request.
 *       - Skips inspection/non-consumptive filter actions (`E`, `CLEAN`, `INSPECT`, `SKIP`, `OK`)
 *         and check-only oil actions (`V`, `CHECK`, `OK`, `SKIP`).
 *       - Edit & void lock `service_jobs FOR UPDATE` and reverse every active canonical movement
 *         via single-use `StockLedgerService.reverseTransaction()` alongside legacy mirrors.
 */

const { hasCap } = require('../../lib/auth');
const { isAdmin } = require('../../lib/access_rules');
const { normF } = require('../../lib/filter_no');
const lubricants = require('../../lib/lubricants');
const ItemMasterService = require('./ItemMasterService');
const StockLedgerService = require('./StockLedgerService');
const OilService = require('./OilService');

const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const num = (v, fb = 0) => { const n = Number(v); return Number.isFinite(n) ? n : fb; };
const clean = (v) => (v == null ? null : String(v).trim() || null);
const normKey = (v) => String(v || '').trim().toUpperCase().replace(/[^A-Z0-9]+/g, '');
const SQL_PART_NO_NORM_F = `UPPER(REGEXP_REPLACE(REGEXP_REPLACE(COALESCE(part_no, ''), '\\([^)]*\\)', '', 'g'), '[^A-Za-z0-9]+', '', 'g'))`;
const SQL_PART_NO_NORM_K = `UPPER(REGEXP_REPLACE(COALESCE(part_no, ''), '[^A-Za-z0-9]+', '', 'g'))`;

const SKIP_FILTER_ACTIONS = new Set(['E', 'CLEAN', 'INSPECT', 'SKIP', 'OK']);
const SKIP_OIL_ACTIONS = new Set(['V', 'CHECK', 'OK', 'SKIP']);

/**
 * Single authoritative store_location_id resolver shared across service stock lookup,
 * stock context, service creation/edit, and service stock consumption.
 */
async function resolveServiceStoreLocationId(coreTx, { service = null, body = null, query = null, user = null, schema = 'cw' } = {}) {
  const explicitFromInput =
    (body && (body.physical_store_id || body.store_location_id)) ||
    (query && (query.physical_store_id || query.store_location_id)) ||
    (service && service.physical_store_id) ||
    (user && !user.isAllSitesMode && user.activeStoreId ? user.activeStoreId : null);
  const legacyStoreId =
    (service && (service.store_id || service.workshop_id)) ||
    (body && body.workshop_id) ||
    (user && (user.activeWorkshopId || user.workshop_id)) ||
    null;
  return OilService.resolveStoreLocationId(coreTx, {
    explicitStoreId: explicitFromInput,
    legacyStoreId,
    schema,
  });
}

async function findFilterStockRow(wsTx, schema, filterNo, { explicitFilterStockId = null, forUpdate = false } = {}) {
  const lock = forUpdate ? ' FOR UPDATE' : '';
  const fid = Number(explicitFilterStockId || 0);
  if (Number.isSafeInteger(fid) && fid > 0) {
    return wsTx.get(`SELECT * FROM ${schema}.filter_stock WHERE id = ?${lock}`, [fid]);
  }
  const nF = normF(filterNo);
  const nK = normKey(filterNo);
  if (!nF && !nK) return null;
  return wsTx.get(
    `SELECT * FROM ${schema}.filter_stock
      WHERE (${SQL_PART_NO_NORM_F} = ? OR ${SQL_PART_NO_NORM_K} = ?)
      ORDER BY (stock_item_id IS NOT NULL) DESC, COALESCE(qty_in_stock, 0) DESC, id ASC
      LIMIT 1${lock}`,
    [nF || nK, nK || nF]
  );
}

function httpError(status, message, data = null) {
  const err = new Error(message);
  err.status = status;
  if (data != null) Object.assign(err, data);
  return err;
}

function parseNegativeOverride(body = {}, user = null) {
  if (!body || !body.allow_negative_override) {
    return { allowNegativeOverride: false, overrideReason: null };
  }
  if (!isAdmin(user) && !hasCap(user, 'stores.stock.override_negative')) {
    throw httpError(403, 'Negative stock override requires stores.stock.override_negative capability.');
  }
  const overrideReason = clean(body.override_reason || body.reason);
  if (!overrideReason || overrideReason.length < 5) {
    throw httpError(400, 'Override reason (at least 5 characters) is required for negative stock override.');
  }
  return { allowNegativeOverride: true, overrideReason };
}

function filterItemKey(partNo, filterType) {
  return normKey(partNo || filterType) || 'UNKNOWN';
}

function oilItemKey(code, name) {
  return String(code || name || '').toUpperCase().replace(/\([^)]*\)/g, ' ').replace(/[^A-Z0-9]/g, '') || 'UNKNOWN';
}

/**
 * Resolve or provision a canonical `core.stock_items` row (`item_type = 'filter'`) for a
 * `${schema}.filter_stock` row and stamp `filter_stock.stock_item_id`.
 */
async function resolveOrProvisionFilterStockItem(coreTx, wsTx, schema, filterRow, actor = null) {
  if (!coreTx || !filterRow || !filterRow.id) return null;
  const fid = Number(filterRow.id);
  const srcTable = `${schema}.filter_stock`;

  // 1. Direct stock_item_id
  if (filterRow.stock_item_id) {
    const found = await ItemMasterService.getById(coreTx, Number(filterRow.stock_item_id));
    if (found && found.active) return found;
  }

  // 2. Source table/id match
  const bySource = await coreTx.get(
    `SELECT id FROM core.stock_items WHERE source_table = ? AND source_id = ? AND active IS TRUE LIMIT 1`,
    [srcTable, fid]
  );
  if (bySource) {
    const found = await ItemMasterService.getById(coreTx, Number(bySource.id));
    if (found) {
      await wsTx.run(`UPDATE ${schema}.filter_stock SET stock_item_id = ? WHERE id = ? AND stock_item_id IS NULL`, [found.id, fid]);
      return found;
    }
  }

  // 3. Part number match
  const pn = clean(filterRow.part_no);
  if (pn) {
    const byPn = await ItemMasterService.resolveItem(coreTx, { partNumber: pn });
    if (byPn && byPn.item) {
      await wsTx.run(`UPDATE ${schema}.filter_stock SET stock_item_id = ? WHERE id = ? AND stock_item_id IS NULL`, [byPn.item.id, fid]);
      return byPn.item;
    }
  }

  // 4. Provision canonical filter item
  const label = [clean(filterRow.filter_type), clean(filterRow.brand), pn].filter(Boolean).join(' ') || `Filter #${fid}`;
  const payload = {
    name: label,
    item_type: 'filter',
    part_number: pn || null,
    unit: clean(filterRow.unit) || 'nos',
    default_wac_unit_cost: Math.max(0, num(filterRow.unit_cost, 0)),
    min_stock: Math.max(0, num(filterRow.reorder_level, 0)),
    reorder_point: Math.max(0, num(filterRow.reorder_level, 0)),
    source_table: srcTable,
    source_id: fid,
  };
  let created;
  try {
    created = await ItemMasterService.createItem(coreTx, payload, actor);
  } catch (err) {
    if (err && err.status === 409 && payload.part_number) {
      created = await ItemMasterService.createItem(coreTx, { ...payload, part_number: null }, actor);
    } else {
      throw err;
    }
  }
  await wsTx.run(`UPDATE ${schema}.filter_stock SET stock_item_id = ? WHERE id = ?`, [created.id, fid]);
  return created;
}

/**
 * Auto-seed legacy filter stock quantity once into `core.stock_item_balances` when no canonical
 * balance row exists yet for `(storeLocationId, stockItemId)`.
 */
async function ensureFilterLegacyOpeningSeed(coreTx, schema, storeLocationId, stockItem, legacyQty, unitCost, actor) {
  if (!coreTx || !storeLocationId || !stockItem || !stockItem.id) return;
  const existing = await coreTx.get(
    `SELECT 1 AS x FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?`,
    [Number(storeLocationId), Number(stockItem.id)]
  );
  if (existing) return;
  const bal = num(legacyQty, 0);
  if (!(bal > 0.00001)) return;
  await StockLedgerService.postMovement(coreTx, {
    storeLocationId: Number(storeLocationId),
    stockItemId: Number(stockItem.id),
    txnType: 'OPENING_BALANCE',
    qtyDelta: bal,
    unitCost: Math.max(0, num(unitCost ?? stockItem.default_wac_unit_cost, 0)),
    refType: 'legacy_filter_seed',
    refNo: `FLTSEED-${schema}-${storeLocationId}-${stockItem.id}`,
    sourceTable: `${schema}.filter_stock`,
    notes: 'Auto-seeded legacy filter stock prior to canonical movement',
    idempotencyKey: `legacy_filter_seed:${schema}:${storeLocationId}:${stockItem.id}`,
    actor,
  });
}

/**
 * Create a `${schema}.filter_stock` item with canonical `core.stock_items`, `OPENING_BALANCE`
 * posting (when opening qty > 0), and legacy `filter_stock_ledger` + `stock_moves` mirrors.
 */
async function createFilterStockWithLedger(ws, user, body = {}) {
  const s = ws.schema;
  const opening = Math.max(0, num(body.qty_in_stock, 0));
  const unitCost = Math.max(0, num(body.unit_cost, 0));
  const reorder = body.reorder_level != null ? Math.max(0, num(body.reorder_level, 5)) : 5;
  const txnDate = clean(body.date) || new Date().toISOString().slice(0, 10);

  return ws.withTransaction(async (tx) => {
    const coreTx = tx.withSchema('core');
    const res = await tx.run(
      `INSERT INTO ${s}.filter_stock (filter_type, brand, part_no, unit, qty_in_stock, reorder_level, unit_cost, supplier, compatible_assets)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [body.filter_type, body.brand || null, body.part_no || null, body.unit || 'nos', opening, reorder, unitCost, body.supplier || null, body.compatible_assets || null],
      { returning: 'id' }
    );
    const newId = Number(res.lastInsertRowid);
    const createdRow = await tx.get(`SELECT * FROM ${s}.filter_stock WHERE id = ?`, [newId]);
    const stockItem = await resolveOrProvisionFilterStockItem(coreTx, tx, s, createdRow, user);

    if (opening > 0) {
      const ledIns = await tx.run(
        `INSERT INTO ${s}.filter_stock_ledger (filter_id, kind, qty, balance_after, unit_price, note, txn_date)
         VALUES (?, 'receipt', ?, ?, ?, 'opening balance', ?)`,
        [newId, opening, opening, unitCost || null, txnDate],
        { returning: 'id' }
      );
      const ledgerId = Number(ledIns.lastInsertRowid);
      const storeLocationId = await OilService.resolveStoreLocationId(coreTx, {
        explicitStoreId: body.physical_store_id || body.store_location_id,
        legacyStoreId: user && (user.activeWorkshopId || user.workshop_id),
        schema: s,
      });

      await tx.run(
        `INSERT INTO ${s}.stock_moves (section, kind, item_key, item_name, qty, unit_price, txn_date, ref, note, source_table, source_id, physical_store_id, counts)
         VALUES ('filter', 'opening', ?, ?, ?, ?, ?, ?, 'opening balance', 'filter_stock_ledger', ?, ?, 1)`,
        [
          filterItemKey(body.part_no, body.filter_type),
          clean(body.part_no) || clean(body.filter_type) || `Filter #${newId}`,
          opening,
          unitCost || null,
          txnDate,
          `FLT-OPEN-${newId}`,
          ledgerId,
          storeLocationId,
        ]
      );

      if (stockItem && storeLocationId) {
        await StockLedgerService.postMovement(coreTx, {
          storeLocationId,
          stockItemId: stockItem.id,
          txnType: 'OPENING_BALANCE',
          qtyDelta: opening,
          unitCost,
          refType: 'filter_stock',
          refId: newId,
          refNo: `FLT-OPEN-${newId}`,
          sourceTable: `${s}.filter_stock_ledger`,
          sourceId: ledgerId,
          notes: 'Filter stock opening balance',
          idempotencyKey: `filter_stock_open:${s}:${newId}`,
          actor: user,
        });
      }
    }
    return newId;
  });
}

/**
 * Receive additional quantity into `${schema}.filter_stock` with `SELECT ... FOR UPDATE`,
 * `StockLedgerService.postMovement()` (`GRN_IN`), and legacy `filter_stock_ledger` + `stock_moves` mirrors.
 */
async function receiveFilterStockWithLedger(ws, user, id, body = {}) {
  const s = ws.schema;
  const filterId = Number(id) || 0;
  const qty = Math.abs(num(body.qty, 0));
  if (!(qty > 0)) throw httpError(400, 'Enter a quantity greater than 0');
  const priceGiven = !(body.unit_cost === '' || body.unit_cost == null);
  const txnDate = clean(body.date) || new Date().toISOString().slice(0, 10);
  const note = [body.supplier ? `Supplier: ${body.supplier}` : '', body.invoice_no ? `Inv: ${body.invoice_no}` : ''].filter(Boolean).join(' · ') || null;

  return ws.withTransaction(async (tx) => {
    const coreTx = tx.withSchema('core');
    const f = await tx.get(`SELECT * FROM ${s}.filter_stock WHERE id = ? FOR UPDATE`, [filterId]);
    if (!f) return null;

    const prevQty = num(f.qty_in_stock, 0);
    const balanceAfter = r2(prevQty + qty);
    const unitPrice = priceGiven ? Math.max(0, num(body.unit_cost, 0)) : Math.max(0, num(f.unit_cost, 0));

    const ledIns = await tx.run(
      `INSERT INTO ${s}.filter_stock_ledger (filter_id, kind, qty, balance_after, unit_price, note, txn_date)
       VALUES (?, 'receipt', ?, ?, ?, ?, ?)`,
      [filterId, qty, balanceAfter, unitPrice || null, note, txnDate],
      { returning: 'id' }
    );
    const ledgerId = Number(ledIns.lastInsertRowid);

    await tx.run(
      `UPDATE ${s}.filter_stock
          SET qty_in_stock = ?, unit_cost = COALESCE(?, unit_cost), supplier = COALESCE(?, supplier), updated_at = CURRENT_TIMESTAMP
        WHERE id = ?`,
      [balanceAfter, priceGiven ? unitPrice : null, body.supplier || null, filterId]
    );

    const storeLocationId = await OilService.resolveStoreLocationId(coreTx, {
      explicitStoreId: body.physical_store_id || body.store_location_id,
      legacyStoreId: user && (user.activeWorkshopId || user.workshop_id),
      schema: s,
    });

    await tx.run(
      `INSERT INTO ${s}.stock_moves (section, kind, item_key, item_name, qty, unit_price, txn_date, ref, note, source_table, source_id, physical_store_id, counts)
       VALUES ('filter', 'in', ?, ?, ?, ?, ?, ?, ?, 'filter_stock_ledger', ?, ?, 1)`,
      [
        filterItemKey(f.part_no, f.filter_type),
        clean(f.part_no) || clean(f.filter_type) || `Filter #${filterId}`,
        qty,
        unitPrice || null,
        txnDate,
        clean(body.invoice_no) || `FLT-RECV-${ledgerId}`,
        note,
        ledgerId,
        storeLocationId,
      ]
    );

    const stockItem = await resolveOrProvisionFilterStockItem(coreTx, tx, s, f, user);
    if (stockItem && storeLocationId) {
      await ensureFilterLegacyOpeningSeed(coreTx, s, storeLocationId, stockItem, prevQty, f.unit_cost, user);
      await StockLedgerService.postMovement(coreTx, {
        storeLocationId,
        stockItemId: stockItem.id,
        txnType: 'GRN_IN',
        qtyDelta: qty,
        unitCost: unitPrice,
        refType: 'filter_stock',
        refId: filterId,
        refNo: clean(body.invoice_no) || `FLT-RECV-${ledgerId}`,
        sourceTable: `${s}.filter_stock_ledger`,
        sourceId: ledgerId,
        notes: note || 'Filter stock receipt',
        idempotencyKey: `filter_stock_recv:${s}:${ledgerId}`,
        actor: user,
      });
    }

    return { filterId, balanceAfter, qty };
  });
}

/**
 * Find matching catalogued `core.products` lubricant for a `service_oils` line.
 * Returns null if free-text/unmatched (never fabricates phantom products).
 */
async function matchCataloguedOilProduct(coreTx, line, { forUpdate = true } = {}) {
  const lock = forUpdate ? ' FOR UPDATE' : '';
  const explicitPid = Number(line.product_id || 0);
  if (Number.isSafeInteger(explicitPid) && explicitPid > 0) {
    const p = await coreTx.get(
      `SELECT * FROM core.products WHERE id = ? AND COALESCE(category, '') <> 'fuel'${lock}`,
      [explicitPid]
    );
    if (p) return p;
  }

  const candidates = [clean(line.oil_type), clean(line.oil_name)].filter(Boolean);
  for (const label of candidates) {
    // 1. Resolved lubricant alias
    const norm = lubricants.normLube(label);
    if (norm) {
      const alias = await coreTx.get(
        `SELECT product_id FROM core.lubricant_aliases WHERE raw_norm = ? AND resolved = 1 AND product_id IS NOT NULL LIMIT 1`,
        [norm]
      );
      if (alias && alias.product_id) {
        const p = await coreTx.get(
          `SELECT * FROM core.products WHERE id = ? AND COALESCE(category, '') <> 'fuel'${lock}`,
          [Number(alias.product_id)]
        );
        if (p) return p;
      }
    }

    // 2. Exact code or name match (case-insensitive)
    const exact = await coreTx.get(
      `SELECT * FROM core.products
        WHERE COALESCE(category, '') <> 'fuel'
          AND (LOWER(TRIM(COALESCE(code, ''))) = LOWER(TRIM(?)) OR LOWER(TRIM(name)) = LOWER(TRIM(?)))
        ORDER BY id ASC LIMIT 1${lock}`,
      [label, label]
    );
    if (exact) return exact;
  }

  return null;
}

/**
 * Read-only resolution of canonical `stock_item_id` for a persisted `service_filters` row
 * (never provisions new master items or acquires locks).
 */
async function resolveFilterStockItemReadOnly(coreTx, wsTx, schema, line) {
  if (!line) return null;
  const explicitSi = Number(line.stock_item_id || 0);
  if (Number.isSafeInteger(explicitSi) && explicitSi > 0) {
    const found = await ItemMasterService.getById(coreTx, explicitSi);
    if (found && found.active) return Number(found.id);
  }
  const fsRow = await findFilterStockRow(wsTx, schema, line.filter_no, {
    explicitFilterStockId: line.filter_stock_id,
    forUpdate: false,
  });
  if (fsRow) {
    if (fsRow.stock_item_id) return Number(fsRow.stock_item_id);
    const bySrc = await coreTx.get(
      `SELECT id FROM core.stock_items WHERE source_table = ? AND source_id = ? AND active IS TRUE LIMIT 1`,
      [`${schema}.filter_stock`, Number(fsRow.id)]
    );
    if (bySrc) return Number(bySrc.id);
  }
  const pn = clean(line.filter_no);
  if (pn) {
    const byPn = await ItemMasterService.resolveItem(coreTx, { partNumber: pn });
    if (byPn && byPn.item && byPn.item.item_type === 'filter') return Number(byPn.item.id);
  }
  return null;
}

/**
 * Read-only resolution of canonical `stock_item_id` for a persisted `service_oils` row.
 */
async function resolveOilStockItemReadOnly(coreTx, line) {
  const product = await matchCataloguedOilProduct(coreTx, line, { forUpdate: false });
  if (!product) return null;
  if (product.stock_item_id) return Number(product.stock_item_id);
  const byAlias = await ItemMasterService.resolveItem(coreTx, { productId: Number(product.id) });
  if (byAlias && byAlias.item) return Number(byAlias.item.id);
  const bySrc = await coreTx.get(
    `SELECT id FROM core.stock_items WHERE source_table = 'products' AND source_id = ? AND active IS TRUE LIMIT 1`,
    [Number(product.id)]
  );
  return bySrc ? Number(bySrc.id) : null;
}

/**
 * Snapshot BOTH persisted line quantities AND currently active (unreversed) canonical
 * `ISSUE_OUT` posted quantities per `stock_item_id` BEFORE calling `reverseServiceConsumption()`.
 *
 * For pre-cutover historical services (created before the store's canonical `OPENING_BALANCE`
 * cutover), lines already accounted for in the opening balance have:
 *   legacyConsumedQty = max(0, prevLineQty - prevCanonicalPostedQty)
 * Calling this BEFORE reversal ensures post-cutover lines added during an earlier edit still
 * show `prevCanonicalPostedQty > 0` and are NEVER misclassified as legacy on subsequent edits.
 */
async function snapshotServiceConsumptionBaseline(wsTx, coreTx, schema, existingService, user = null, opts = {}) {
  const empty = {
    storeLocationId: null,
    isPreCutoverService: false,
    prevFilterLineQty: new Map(),
    prevOilLineQty: new Map(),
    prevCanonicalFilterQty: new Map(),
    prevCanonicalOilQty: new Map(),
    legacyConsumedFilterQty: new Map(),
    legacyConsumedOilQty: new Map(),
  };
  if (!existingService || !existingService.id) return empty;
  const prevPbt = String(existingService.performed_by_type || 'INTERNAL_WORKSHOP').trim().toUpperCase();
  if (prevPbt === 'EXTERNAL_VENDOR') return empty;

  const sid = Number(existingService.id);
  const storeLocationId = await resolveServiceStoreLocationId(coreTx, {
    service: existingService,
    body: opts.body || null,
    query: opts.query || null,
    user,
    schema,
  });

  // 1. Active unreversed canonical ISSUE_OUT totals (MUST be read BEFORE reverseServiceConsumption)
  const activeTxns = await coreTx.all(
    `SELECT t.stock_item_id, t.source_table,
            COALESCE(SUM(ABS(t.qty_delta)), 0)::double precision AS posted_qty
       FROM core.stock_transactions t
      WHERE t.ref_type = 'service_job'
        AND t.ref_id = ?
        AND t.source_table IN (?, ?)
        AND t.txn_type = 'ISSUE_OUT'
        AND NOT EXISTS (
          SELECT 1 FROM core.stock_transactions r WHERE r.reversal_of_txn_id = t.id
        )
      GROUP BY t.stock_item_id, t.source_table`,
    [sid, `${schema}.service_filters`, `${schema}.service_oils`]
  );
  const prevCanonicalFilterQty = new Map();
  const prevCanonicalOilQty = new Map();
  for (const row of activeTxns || []) {
    const itemId = Number(row.stock_item_id);
    const q = r2(num(row.posted_qty, 0));
    if (!(itemId > 0) || !(q > 0)) continue;
    if (row.source_table === `${schema}.service_filters`) {
      prevCanonicalFilterQty.set(itemId, r2((prevCanonicalFilterQty.get(itemId) || 0) + q));
    } else if (row.source_table === `${schema}.service_oils`) {
      prevCanonicalOilQty.set(itemId, r2((prevCanonicalOilQty.get(itemId) || 0) + q));
    }
  }

  // 2. Currently persisted child lines (MUST be read BEFORE DELETE FROM service_filters/service_oils)
  const [existingFilters, existingOils] = await Promise.all([
    wsTx.all(`SELECT * FROM ${schema}.service_filters WHERE service_id = ? ORDER BY id ASC`, [sid]),
    wsTx.all(`SELECT * FROM ${schema}.service_oils WHERE service_id = ? ORDER BY id ASC`, [sid]),
  ]);

  const prevFilterLineQty = new Map();
  for (const f of existingFilters || []) {
    const qty = num(f.qty, 0);
    if (!(qty > 0)) continue;
    const action = String(f.action_type || '').trim().toUpperCase();
    if (action && SKIP_FILTER_ACTIONS.has(action)) continue;
    const itemId = await resolveFilterStockItemReadOnly(coreTx, wsTx, schema, f);
    if (itemId) {
      prevFilterLineQty.set(itemId, r2((prevFilterLineQty.get(itemId) || 0) + qty));
    }
  }

  const prevOilLineQty = new Map();
  for (const o of existingOils || []) {
    const qty = num(o.qty, 0);
    if (!(qty > 0)) continue;
    const action = String(o.action_type || '').trim().toUpperCase();
    if (action && SKIP_OIL_ACTIONS.has(action)) continue;
    const itemId = await resolveOilStockItemReadOnly(coreTx, o);
    if (itemId) {
      prevOilLineQty.set(itemId, r2((prevOilLineQty.get(itemId) || 0) + qty));
    }
  }

  // 3. Determine whether this service predates canonical OPENING_BALANCE cutover.
  let isPreCutoverService = false;
  if (existingService.created_at) {
    const svcCreatedMs = new Date(existingService.created_at).getTime();
    if (Number.isFinite(svcCreatedMs)) {
      const cutoverRow = await coreTx.get(
        `SELECT MIN(CASE WHEN ref_type = 'phase1_reconcile' THEN created_at END) AS phase1_at,
                MIN(created_at) AS any_ob_at
           FROM core.stock_transactions
          WHERE txn_type = 'OPENING_BALANCE'
            AND (?::bigint IS NULL OR store_id = ?::bigint OR ref_type = 'phase1_reconcile')`,
        [storeLocationId || null, storeLocationId || null]
      );
      const cutoverTs = (cutoverRow && (cutoverRow.phase1_at || cutoverRow.any_ob_at)) || null;
      if (cutoverTs) {
        const cutoverMs = new Date(cutoverTs).getTime();
        if (Number.isFinite(cutoverMs) && svcCreatedMs < cutoverMs) {
          isPreCutoverService = true;
        }
      }
    }
  }

  if (
    !isPreCutoverService
    && (prevFilterLineQty.size > 0 || prevOilLineQty.size > 0)
    && prevCanonicalFilterQty.size === 0
    && prevCanonicalOilQty.size === 0
  ) {
    const legacyMove = await wsTx.get(
      `SELECT 1 AS x
         FROM ${schema}.stock_moves
        WHERE COALESCE(counts, 1) = 1
          AND ((source_table = 'service_filters' AND source_id IN (SELECT id FROM ${schema}.service_filters WHERE service_id = ?))
            OR (source_table = 'service_oils' AND source_id IN (SELECT id FROM ${schema}.service_oils WHERE service_id = ?)))
        LIMIT 1`,
      [sid, sid]
    );
    if (legacyMove) isPreCutoverService = true;
  }

  // 4. Compute pre-cutover baseline already folded into OPENING_BALANCE per stock_item_id
  const legacyConsumedFilterQty = new Map();
  const legacyConsumedOilQty = new Map();
  if (isPreCutoverService) {
    for (const [itemId, lineQty] of prevFilterLineQty.entries()) {
      const canonQty = prevCanonicalFilterQty.get(itemId) || 0;
      const legacy = r2(Math.max(0, lineQty - canonQty));
      if (legacy > 0.0001) legacyConsumedFilterQty.set(itemId, legacy);
    }
    for (const [itemId, lineQty] of prevOilLineQty.entries()) {
      const canonQty = prevCanonicalOilQty.get(itemId) || 0;
      const legacy = r2(Math.max(0, lineQty - canonQty));
      if (legacy > 0.0001) legacyConsumedOilQty.set(itemId, legacy);
    }
  }

  return {
    storeLocationId,
    isPreCutoverService,
    prevFilterLineQty,
    prevOilLineQty,
    prevCanonicalFilterQty,
    prevCanonicalOilQty,
    legacyConsumedFilterQty,
    legacyConsumedOilQty,
  };
}

/**
 * Apply canonical + legacy stock deductions for a `service_jobs` record inside an active transaction.
 *
 * - `EXTERNAL_VENDOR`: skips ALL stock deductions explicitly.
 * - `INTERNAL_WORKSHOP`: deducts catalogued `filter_stock` / `core.stock_items` (`item_type = 'filter'`)
 *   and `core.products` (`oil`) items; unmatched free-text lines are cleanly skipped (Guardrail #2).
 * - When `opts.baseline` carries `legacyConsumedFilterQty` / `legacyConsumedOilQty` from a
 *   pre-cutover historical service edit, only positive incremental deltas above the pre-cutover
 *   baseline are deducted (preventing false 409s and silent double-deduction).
 */
async function applyServiceConsumption(wsTx, coreTx, schema, service, { filters = [], oils = [] } = {}, user = null, opts = {}) {
  const performedByType = String(service.performed_by_type || 'INTERNAL_WORKSHOP').trim().toUpperCase();
  if (performedByType === 'EXTERNAL_VENDOR') {
    return {
      stock_deducted: false,
      skipped_reason: 'EXTERNAL_VENDOR',
      deductions: [],
      skipped_unmatched: [],
    };
  }

  const serviceId = Number(service.id);
  const storeLocationId = await resolveServiceStoreLocationId(coreTx, {
    service,
    body: {
      ...(opts.body || {}),
      ...(opts.physical_store_id ? { physical_store_id: opts.physical_store_id } : {}),
    },
    user,
    schema,
  });
  if (!storeLocationId) {
    return {
      stock_deducted: false,
      skipped_reason: 'NO_STORE_LOCATION',
      deductions: [],
      skipped_unmatched: [],
    };
  }

  const override = parseNegativeOverride(opts.body || {}, user);
  const revTag = opts.revTag ? `:r${opts.revTag}` : '';
  const txnDate = clean(service.service_date) || new Date().toISOString().slice(0, 10);
  const baseline = opts.baseline || null;
  const remainingLegacyFilter = new Map(
    baseline && baseline.legacyConsumedFilterQty instanceof Map ? baseline.legacyConsumedFilterQty : []
  );
  const remainingLegacyOil = new Map(
    baseline && baseline.legacyConsumedOilQty instanceof Map ? baseline.legacyConsumedOilQty : []
  );
  const deductions = [];
  const skippedUnmatched = [];

  // 1. Filters (`service_filters`)
  for (const f of filters) {
    const qty = num(f.qty, 0);
    if (!(qty > 0)) continue;
    const action = String(f.action_type || f.xe || '').trim().toUpperCase();
    if (action && SKIP_FILTER_ACTIONS.has(action)) continue;

    const filterNo = clean(f.filter_no);
    const norm = normF(filterNo) || normKey(filterNo);
    const explicitFilterStockId = Number(f.filter_stock_id || 0);
    const explicitStockItemId = Number(f.stock_item_id || 0);

    const fsRow = await findFilterStockRow(wsTx, schema, filterNo, {
      explicitFilterStockId,
      forUpdate: true,
    });

    let stockItem = null;
    if (fsRow) {
      stockItem = await resolveOrProvisionFilterStockItem(coreTx, wsTx, schema, fsRow, user);
    } else if (Number.isSafeInteger(explicitStockItemId) && explicitStockItemId > 0) {
      const candidate = await ItemMasterService.getById(coreTx, explicitStockItemId);
      if (candidate && candidate.active) stockItem = candidate;
    } else if (norm) {
      const resolved = await ItemMasterService.resolveItem(coreTx, { partNumber: filterNo });
      if (resolved && resolved.item && resolved.item.item_type === 'filter') {
        stockItem = resolved.item;
      }
    }

    // Guardrail #2: Unmatched free-text filter -> save cleanly & skip stock deduction
    if (!fsRow && !stockItem) {
      skippedUnmatched.push({ kind: 'filter', line_id: Number(f.id), label: filterNo || '' });
      continue;
    }

    const lineId = Number(f.id);
    const prevLegacyQty = fsRow ? num(fsRow.qty_in_stock, 0) : 0;
    const unitCost = Math.max(0, num(f.price, 0) || num(fsRow && fsRow.unit_cost, 0) || num(stockItem && stockItem.default_wac_unit_cost, 0));

    if (stockItem) {
      const legacyAvail = remainingLegacyFilter.get(stockItem.id) || 0;
      const creditUsed = legacyAvail > 0 ? Math.min(qty, legacyAvail) : 0;
      if (creditUsed > 0) {
        remainingLegacyFilter.set(stockItem.id, r2(legacyAvail - creditUsed));
      }
      const deductQty = r2(qty - creditUsed);
      if (!(deductQty > 0.0001)) {
        if (lineId > 0) {
          await wsTx.run(
            `UPDATE ${schema}.service_filters SET physical_store_id = ? WHERE id = ?`,
            [storeLocationId, lineId]
          );
        }
        continue;
      }

      if (fsRow) {
        await ensureFilterLegacyOpeningSeed(coreTx, schema, storeLocationId, stockItem, prevLegacyQty, unitCost, user);
      }
      const posted = await StockLedgerService.postMovement(coreTx, {
        storeLocationId,
        stockItemId: stockItem.id,
        txnType: 'ISSUE_OUT',
        qtyDelta: -deductQty,
        unitCost,
        refType: 'service_job',
        refId: serviceId,
        refNo: clean(service.job_no) || `SVC-${serviceId}`,
        sourceTable: `${schema}.service_filters`,
        sourceId: lineId,
        jobId: service.job_card_id ? Number(service.job_card_id) : null,
        assetId: service.asset_id ? Number(service.asset_id) : null,
        notes: `[SVC#${serviceId}] Service filter ${filterNo || stockItem.name}`,
        idempotencyKey: `svc_filter:${schema}:${serviceId}:${lineId}${revTag}`,
        allowNegativeOverride: override.allowNegativeOverride,
        overrideReason: override.overrideReason,
        actor: user,
      });

      // Same-tx legacy shadow mirrors
      if (fsRow) {
        const nextFsQty = r2(prevLegacyQty - deductQty);
        await wsTx.run(
          `UPDATE ${schema}.filter_stock SET qty_in_stock = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
          [nextFsQty, Number(fsRow.id)]
        );
        await wsTx.run(
          `INSERT INTO ${schema}.filter_stock_ledger (filter_id, kind, qty, balance_after, asset_id, job_id, unit_price, note, txn_date)
           VALUES (?, 'issue', ?, ?, ?, ?, ?, ?, ?)`,
          [
            Number(fsRow.id),
            -deductQty,
            nextFsQty,
            service.asset_id ? Number(service.asset_id) : null,
            service.job_card_id ? Number(service.job_card_id) : null,
            unitCost || null,
            `[SVC#${serviceId}] ${service.job_no || `Service #${serviceId}`}`,
            txnDate,
          ]
        );
      }

      await wsTx.run(
        `INSERT INTO ${schema}.stock_moves (section, kind, item_key, item_name, qty, unit_price, txn_date, asset_id, job_id, ref, note, source_table, source_id, store_id, physical_store_id, counts)
         VALUES ('filter', 'out', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'service_filters', ?, ?, ?, 1)`,
        [
          filterItemKey(filterNo, f.category),
          filterNo || stockItem.name,
          deductQty,
          unitCost || null,
          txnDate,
          service.asset_id ? Number(service.asset_id) : null,
          service.job_card_id ? Number(service.job_card_id) : null,
          clean(service.job_no) || `SVC-${serviceId}`,
          `[SVC#${serviceId}] Service filter`,
          lineId,
          service.store_id ? Number(service.store_id) : null,
          storeLocationId,
        ]
      );

      if (lineId > 0) {
        await wsTx.run(
          `UPDATE ${schema}.service_filters SET physical_store_id = ? WHERE id = ?`,
          [storeLocationId, lineId]
        );
      }

      deductions.push({
        kind: 'filter',
        line_id: lineId,
        stock_item_id: stockItem.id,
        filter_stock_id: fsRow ? Number(fsRow.id) : null,
        qty: deductQty,
        txn_id: posted && posted.transaction ? posted.transaction.id : null,
      });
    }
  }

  // 2. Oils (`service_oils`)
  for (const o of oils) {
    const qty = num(o.qty, 0);
    if (!(qty > 0)) continue;
    const action = String(o.action_type || o.cv || '').trim().toUpperCase();
    if (action && SKIP_OIL_ACTIONS.has(action)) continue;

    const product = await matchCataloguedOilProduct(coreTx, o);
    // Guardrail #2: Unmatched free-text oil -> save cleanly & skip stock deduction
    if (!product) {
      skippedUnmatched.push({ kind: 'oil', line_id: Number(o.id), label: clean(o.oil_type || o.oil_name) || '' });
      continue;
    }

    const lineId = Number(o.id);
    const productId = Number(product.id);
    const stockItem = await OilService.resolveOrProvisionOilStockItem(coreTx, product, user);
    if (!stockItem) continue;

    const legacyAvail = remainingLegacyOil.get(stockItem.id) || 0;
    const creditUsed = legacyAvail > 0 ? Math.min(qty, legacyAvail) : 0;
    if (creditUsed > 0) {
      remainingLegacyOil.set(stockItem.id, r2(legacyAvail - creditUsed));
    }
    const deductQty = r2(qty - creditUsed);
    if (!(deductQty > 0.0001)) {
      continue;
    }

    const latestLeg = await wsTx.get(
      `SELECT balance_after::double precision AS balance_after FROM ${schema}.stock_ledger WHERE product_id = ? ORDER BY id DESC LIMIT 1`,
      [productId]
    );
    const prevOilBal = latestLeg != null ? num(latestLeg.balance_after, 0) : num(product.stock_qty, 0);
    const unitCost = qty > 0 && num(o.price, 0) > 0
      ? r2(num(o.price, 0) / qty)
      : Math.max(0, num(product.unit_price, 0));

    await OilService.ensureOilLegacyOpeningSeed(coreTx, schema, storeLocationId, stockItem, prevOilBal, unitCost, user);

    const posted = await StockLedgerService.postMovement(coreTx, {
      storeLocationId,
      stockItemId: stockItem.id,
      txnType: 'ISSUE_OUT',
      qtyDelta: -deductQty,
      unitCost,
      refType: 'service_job',
      refId: serviceId,
      refNo: clean(service.job_no) || `SVC-${serviceId}`,
      sourceTable: `${schema}.service_oils`,
      sourceId: lineId,
      jobId: service.job_card_id ? Number(service.job_card_id) : null,
      assetId: service.asset_id ? Number(service.asset_id) : null,
      notes: `[SVC#${serviceId}] Service lubricant ${product.name}`,
      idempotencyKey: `svc_oil:${schema}:${serviceId}:${lineId}${revTag}`,
      allowNegativeOverride: override.allowNegativeOverride,
      overrideReason: override.overrideReason,
      actor: user,
    });

    // Same-tx legacy shadow mirrors: stock_ledger + core.products.stock_qty + stock_moves
    const nextOilBal = r2(prevOilBal - deductQty);
    await wsTx.run(
      `INSERT INTO ${schema}.stock_ledger
         (product_id, kind, qty, balance_after, unit_price, asset_id, project_id, job_id, consumer, consumer_type, txn_date, note, store_id, physical_store_id, service_id)
       VALUES (?, 'issue', ?, ?, ?, ?, ?, ?, ?, 'service', ?, ?, ?, ?, ?)`,
      [
        productId,
        -deductQty,
        nextOilBal,
        unitCost || null,
        service.asset_id ? Number(service.asset_id) : null,
        service.project_id ? Number(service.project_id) : null,
        service.job_card_id ? Number(service.job_card_id) : null,
        clean(service.vehicle_label) || `Service ${service.job_no || serviceId}`,
        txnDate,
        `[SVC#${serviceId}] ${service.job_no || `Service #${serviceId}`}`,
        service.store_id ? Number(service.store_id) : null,
        storeLocationId,
        serviceId,
      ]
    );
    await coreTx.run('UPDATE core.products SET stock_qty = ? WHERE id = ?', [nextOilBal, productId]);
    await wsTx.run(
      `INSERT INTO ${schema}.stock_moves (section, kind, item_key, item_name, qty, unit_price, txn_date, asset_id, job_id, ref, note, source_table, source_id, store_id, physical_store_id, counts)
       VALUES ('oil', 'out', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'service_oils', ?, ?, ?, 1)`,
      [
        oilItemKey(product.code, product.name),
        product.name,
        deductQty,
        unitCost || null,
        txnDate,
        service.asset_id ? Number(service.asset_id) : null,
        service.job_card_id ? Number(service.job_card_id) : null,
        clean(service.job_no) || `SVC-${serviceId}`,
        `[SVC#${serviceId}] Service oil`,
        lineId,
        service.store_id ? Number(service.store_id) : null,
        storeLocationId,
      ]
    );

    deductions.push({
      kind: 'oil',
      line_id: lineId,
      stock_item_id: stockItem.id,
      product_id: productId,
      qty: deductQty,
      txn_id: posted && posted.transaction ? posted.transaction.id : null,
    });
  }

  return {
    stock_deducted: deductions.length > 0,
    skipped_reason: null,
    deductions,
    skipped_unmatched: skippedUnmatched,
  };
}

/**
 * Atomically reverse all active canonical & legacy stock deductions for a `service_jobs` record
 * (called inside `updateService` before re-posting and inside `deleteService` on void).
 */
async function reverseServiceConsumption(wsTx, coreTx, schema, serviceId, user = null, reason = 'Service reversed') {
  const sid = Number(serviceId);
  const revReason = clean(reason) || `Service #${sid} reversed`;
  const txnDate = new Date().toISOString().slice(0, 10);

  // 1. Reverse all active canonical ISSUE_OUT transactions for this service via single-use reversal
  const activeTxns = await coreTx.all(
    `SELECT t.id, t.source_table, t.source_id, t.stock_item_id, t.qty_delta
       FROM core.stock_transactions t
      WHERE t.ref_type = 'service_job'
        AND t.ref_id = ?
        AND t.source_table IN (?, ?)
        AND t.txn_type = 'ISSUE_OUT'
        AND NOT EXISTS (
          SELECT 1 FROM core.stock_transactions r WHERE r.reversal_of_txn_id = t.id
        )
      ORDER BY t.id ASC`,
    [sid, `${schema}.service_filters`, `${schema}.service_oils`]
  );

  const reversedTxnIds = [];
  for (const t of activeTxns) {
    const rev = await StockLedgerService.reverseTransaction(coreTx, Number(t.id), {
      reason: revReason,
      actor: user,
      idempotencyKey: `svc_rev:${schema}:${sid}:${t.id}`,
    });
    if (rev && rev.transaction) reversedTxnIds.push(rev.transaction.id);
  }

  // 2. Restore legacy `${schema}.filter_stock` for un-reversed `[SVC#<id>]` issue ledger entries
  const svcMarker = `[SVC#${sid}]`;
  const fsIssueRows = await wsTx.all(
    `SELECT id, filter_id, qty, unit_price, asset_id, job_id
       FROM ${schema}.filter_stock_ledger
      WHERE kind = 'issue'
        AND note LIKE ?
        AND note NOT LIKE '%[REVERSED]'
      ORDER BY id ASC`,
    [`${svcMarker}%`]
  );
  for (const r of fsIssueRows) {
    const restoreQty = Math.abs(num(r.qty, 0));
    if (!(restoreQty > 0)) continue;
    const fsRow = await wsTx.get(`SELECT id, qty_in_stock FROM ${schema}.filter_stock WHERE id = ? FOR UPDATE`, [Number(r.filter_id)]);
    if (fsRow) {
      const nextQty = r2(num(fsRow.qty_in_stock, 0) + restoreQty);
      await wsTx.run(
        `UPDATE ${schema}.filter_stock SET qty_in_stock = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [nextQty, Number(fsRow.id)]
      );
      await wsTx.run(
        `INSERT INTO ${schema}.filter_stock_ledger (filter_id, kind, qty, balance_after, asset_id, job_id, unit_price, note, txn_date)
         VALUES (?, 'adjustment', ?, ?, ?, ?, ?, ?, ?)`,
        [
          Number(fsRow.id),
          restoreQty,
          nextQty,
          r.asset_id || null,
          r.job_id || null,
          r.unit_price || null,
          `[SVC_REV#${sid}] ${revReason}`,
          txnDate,
        ]
      );
    }
    await wsTx.run(
      `UPDATE ${schema}.filter_stock_ledger SET note = note || ' [REVERSED]' WHERE id = ?`,
      [Number(r.id)]
    );
  }

  // 3. Restore legacy `${schema}.stock_ledger` & `core.products.stock_qty` for active service oil issues
  const oilIssues = await wsTx.all(
    `SELECT id, product_id, qty, unit_price, asset_id, project_id, job_id, store_id, physical_store_id
       FROM ${schema}.stock_ledger
      WHERE service_id = ? AND kind = 'issue' AND COALESCE(voided, FALSE) = FALSE
      ORDER BY id ASC`,
    [sid]
  );
  if (oilIssues.length) {
    const byProduct = new Map();
    for (const row of oilIssues) {
      const pid = Number(row.product_id);
      await wsTx.run(`UPDATE ${schema}.stock_ledger SET voided = TRUE WHERE id = ?`, [Number(row.id)]);
      const cur = byProduct.get(pid) || { qty: 0, meta: row };
      cur.qty = r2(cur.qty + Math.abs(num(row.qty, 0)));
      byProduct.set(pid, cur);
    }
    const sortedPids = [...byProduct.keys()].sort((a, b) => a - b);
    for (const pid of sortedPids) {
      const entry = byProduct.get(pid);
      if (!(entry.qty > 0)) continue;
      const product = await coreTx.get('SELECT id, stock_qty FROM core.products WHERE id = ? FOR UPDATE', [pid]);
      const latest = await wsTx.get(
        `SELECT balance_after::double precision AS balance_after FROM ${schema}.stock_ledger WHERE product_id = ? ORDER BY id DESC LIMIT 1`,
        [pid]
      );
      const prevBal = latest != null ? num(latest.balance_after, 0) : num(product && product.stock_qty, 0);
      const nextBal = r2(prevBal + entry.qty);
      await wsTx.run(
        `INSERT INTO ${schema}.stock_ledger
           (product_id, kind, qty, balance_after, unit_price, asset_id, project_id, job_id, consumer, consumer_type, txn_date, note, store_id, physical_store_id, service_id)
         VALUES (?, 'adjustment', ?, ?, ?, ?, ?, ?, 'Service Reversal', 'service', ?, ?, ?, ?, ?)`,
        [
          pid,
          entry.qty,
          nextBal,
          entry.meta.unit_price || null,
          entry.meta.asset_id || null,
          entry.meta.project_id || null,
          entry.meta.job_id || null,
          txnDate,
          `[SVC_REV#${sid}] ${revReason}`,
          entry.meta.store_id || null,
          entry.meta.physical_store_id || null,
          sid,
        ]
      );
      if (product) {
        await coreTx.run('UPDATE core.products SET stock_qty = ? WHERE id = ?', [nextBal, pid]);
      }
    }
  }

  // 4. Remove mirrored `stock_moves` rows belonging to this service's lines
  await wsTx.run(
    `DELETE FROM ${schema}.stock_moves
      WHERE (source_table = 'service_filters' AND source_id IN (SELECT id FROM ${schema}.service_filters WHERE service_id = ?))
         OR (source_table = 'service_oils' AND source_id IN (SELECT id FROM ${schema}.service_oils WHERE service_id = ?))
         OR (source_table IN ('service_filters', 'service_oils') AND note LIKE ?)`,
    [sid, sid, `${svcMarker}%`]
  );

  return { reversed_count: reversedTxnIds.length, reversed_txn_ids: reversedTxnIds };
}

module.exports = {
  resolveServiceStoreLocationId,
  findFilterStockRow,
  resolveOrProvisionFilterStockItem,
  snapshotServiceConsumptionBaseline,
  createFilterStockWithLedger,
  receiveFilterStockWithLedger,
  applyServiceConsumption,
  reverseServiceConsumption,
};
