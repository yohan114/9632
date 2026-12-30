'use strict';

/**
 * Canonical Oil & Lubricant Inventory Service (PostgreSQL 16+ — Phase 2C).
 *
 * Single authoritative write path for `/api/oil/*` stock mutations:
 *  - POST /api/oil/ledger   (receipt, transfer, opening, adjustment; issue/service remain retired)
 *  - POST /api/oil/counts   (SoD-enforced count & optional COUNT_ADJUSTMENT)
 *  - POST /api/oil/products, PATCH /api/oil/products/:id, POST /api/oil/products/:id/prices
 *
 * Guarantees:
 *  - Locks `core.products FOR UPDATE` inside the active PG transaction before balance reads.
 *  - Routes every non-zero stocked movement through `StockLedgerService.postMovement()` with
 *    schema-scoped idempotency keys (`cw` vs `mtr`) while keeping same-tx legacy shadow mirrors
 *    (`stock_ledger`, `core.products.stock_qty`, `stock_moves`).
 *  - Enforces uniform negative-stock HTTP 409 gate (override requires `allow_negative_override`
 *    + `stores.stock.override_negative` + `override_reason.length >= 5`).
 *  - Gracefully preserves unit-mock compatibility when `repo` is not a live PG adapter.
 */

const { hasCap } = require('../../lib/auth');
const { isAdmin } = require('../../lib/access_rules');
const { require_, toInt, toNum } = require('../../lib/http');
const costing = require('../../lib/costing');
const emitter = require('../../lib/emitter');
const ItemMasterService = require('./ItemMasterService');
const StockLedgerService = require('./StockLedgerService');
const StockCountService = require('./StockCountService');
const CanonicalCostingService = require('../costing/CanonicalCostingService');

const isPgRepo = (repo) => Boolean(repo && repo.client === 'postgres' && typeof repo.coreDb === 'function');
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const clean = (v) => (v == null ? null : String(v).trim() || null);

function httpError(status, message, data = null) {
  const err = new Error(message);
  err.status = status;
  if (data != null) Object.assign(err, data);
  return err;
}

function parseNegativeOverride(req) {
  const b = (req && req.body) || {};
  if (!b.allow_negative_override) {
    return { allowNegativeOverride: false, overrideReason: null };
  }
  const user = req && req.user;
  if (!isAdmin(user) && !hasCap(user, 'stores.stock.override_negative')) {
    throw httpError(403, 'Negative stock override requires stores.stock.override_negative capability.');
  }
  const overrideReason = clean(b.override_reason || b.reason);
  if (!overrideReason || overrideReason.length < 5) {
    throw httpError(400, 'Override reason (at least 5 characters) is required for negative stock override.');
  }
  return { allowNegativeOverride: true, overrideReason };
}

/**
 * Resolve a physical `core.store_locations.id` for an Oil/Service/Auxiliary movement
 * given an optional explicit store location ID, legacy workshop/store ID, or workshop schema.
 */
async function resolveStoreLocationId(coreTx, { explicitStoreId = null, legacyStoreId = null, schema = 'cw' } = {}) {
  const resolved = await StockCountService.resolvePhysicalStoreId(coreTx, explicitStoreId, legacyStoreId, null);
  if (resolved) return resolved;

  const code = String(schema || 'cw').trim().toUpperCase();
  const byWsCode = await coreTx.get(
    `SELECT l.id
       FROM core.store_locations l
       JOIN core.workshops w ON w.id = l.workshop_id
      WHERE UPPER(w.code) = ? AND COALESCE(l.active, TRUE) = TRUE
      ORDER BY l.is_default DESC, l.id ASC
      LIMIT 1`,
    [code]
  );
  if (byWsCode) return Number(byWsCode.id);

  const fallback = await coreTx.get(
    `SELECT id FROM core.store_locations WHERE COALESCE(active, TRUE) = TRUE ORDER BY is_default DESC, id ASC LIMIT 1`
  );
  return fallback ? Number(fallback.id) : null;
}

/**
 * Deterministically resolve or provision a canonical `core.stock_items` row for a `core.products` lubricant.
 * Stamps `core.products.stock_item_id` and attaches `legacy_product_id` alias inside the same transaction.
 */
async function resolveOrProvisionOilStockItem(coreTx, product, actor = null) {
  if (!coreTx || !product || !product.id) return null;
  const pid = Number(product.id);

  // 1. Direct stock_item_id
  if (product.stock_item_id) {
    const found = await ItemMasterService.getById(coreTx, Number(product.stock_item_id));
    if (found && found.active) {
      await ensureProductAlias(coreTx, found.id, pid, actor);
      return found;
    }
  }

  // 2. Alias lookup by legacy_product_id
  const byAlias = await ItemMasterService.resolveItem(coreTx, { productId: pid });
  if (byAlias && byAlias.item) {
    await coreTx.run('UPDATE core.products SET stock_item_id = ? WHERE id = ? AND stock_item_id IS NULL', [byAlias.item.id, pid]);
    return byAlias.item;
  }

  // 3. Direct source_table/source_id lookup
  const bySource = await coreTx.get(
    `SELECT id FROM core.stock_items WHERE source_table = 'products' AND source_id = ? AND active IS TRUE LIMIT 1`,
    [pid]
  );
  if (bySource) {
    const found = await ItemMasterService.getById(coreTx, Number(bySource.id));
    if (found) {
      await coreTx.run('UPDATE core.products SET stock_item_id = ? WHERE id = ? AND stock_item_id IS NULL', [found.id, pid]);
      await ensureProductAlias(coreTx, found.id, pid, actor);
      return found;
    }
  }

  // 4. Part number / code lookup (only if matching an oil item)
  const code = clean(product.code);
  if (code) {
    const byPn = await ItemMasterService.resolveItem(coreTx, { partNumber: code });
    if (byPn && byPn.item && byPn.item.item_type === 'oil') {
      await coreTx.run('UPDATE core.products SET stock_item_id = ? WHERE id = ? AND stock_item_id IS NULL', [byPn.item.id, pid]);
      await ensureProductAlias(coreTx, byPn.item.id, pid, actor);
      return byPn.item;
    }
  }

  // 5. Auto-provision canonical oil stock item
  const payload = {
    name: clean(product.name) || `Oil #${pid}`,
    item_type: 'oil',
    part_number: code || null,
    unit: clean(product.unit) || 'L',
    default_wac_unit_cost: product.unit_price != null ? Math.max(0, Number(product.unit_price) || 0) : 0,
    min_stock: Math.max(0, Number(product.reorder_level || 0)),
    reorder_point: Math.max(0, Number(product.reorder_level || 0)),
    source_table: 'products',
    source_id: pid,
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
  await coreTx.run('UPDATE core.products SET stock_item_id = ? WHERE id = ?', [created.id, pid]);
  await ensureProductAlias(coreTx, created.id, pid, actor);
  return created;
}

async function ensureProductAlias(coreTx, stockItemId, productId, actor) {
  try {
    await ItemMasterService.addAlias(coreTx, Number(stockItemId), {
      aliasType: 'legacy_product_id',
      aliasValue: String(productId),
      sourceTable: 'products',
      sourceId: Number(productId),
    }, actor);
  } catch (err) {
    if (!err || err.status !== 409) throw err;
  }
}

/**
 * Auto-seed legacy oil balance once into `core.stock_item_balances` when no canonical balance row
 * exists yet for `(storeLocationId, stockItemId)`, preventing false negative-stock blocks on
 * pre-backfill production stock.
 */
async function ensureOilLegacyOpeningSeed(coreTx, schema, storeLocationId, stockItem, prevBalance, unitCost, actor) {
  if (!coreTx || !storeLocationId || !stockItem || !stockItem.id) return;
  const existing = await coreTx.get(
    `SELECT 1 AS x FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?`,
    [Number(storeLocationId), Number(stockItem.id)]
  );
  if (existing) return;
  const bal = Number(prevBalance || 0);
  if (!(bal > 0.00001)) return;
  await StockLedgerService.postMovement(coreTx, {
    storeLocationId: Number(storeLocationId),
    stockItemId: Number(stockItem.id),
    txnType: 'OPENING_BALANCE',
    qtyDelta: bal,
    unitCost: Math.max(0, Number(unitCost ?? stockItem.default_wac_unit_cost ?? stockItem.unit_price ?? 0)),
    refType: 'legacy_oil_seed',
    refNo: `OILSEED-${schema}-${storeLocationId}-${stockItem.id}`,
    sourceTable: `${schema}.stock_ledger`,
    notes: 'Auto-seeded legacy oil balance prior to canonical movement',
    idempotencyKey: `legacy_oil_seed:${schema}:${storeLocationId}:${stockItem.id}`,
    actor,
  });
}

/**
 * Sync `core.products` create/edit/price changes to canonical `core.stock_items`
 * and optionally post `COST_REVALUATION` when unit price changes on an active balance.
 */
async function syncOilProductMaster(repo, req, productId, { priceChanged = false, newUnitPrice = null } = {}) {
  if (!isPgRepo(repo)) return null;
  const coreTx = repo.coreDb();
  const product = await coreTx.get('SELECT * FROM core.products WHERE id = ? FOR UPDATE', [Number(productId)]);
  if (!product) return null;

  const stockItem = await resolveOrProvisionOilStockItem(coreTx, product, req.user);
  if (!stockItem) return null;

  const unitCost = newUnitPrice != null ? Math.max(0, Number(newUnitPrice) || 0)
    : (product.unit_price != null ? Math.max(0, Number(product.unit_price) || 0) : null);

  // Keep master attributes aligned (name, unit, reorder_point, default_wac_unit_cost)
  const patch = {
    name: clean(product.name) || stockItem.name,
    unit: clean(product.unit) || stockItem.unit,
    reorder_point: Math.max(0, Number(product.reorder_level || 0)),
  };
  if (unitCost != null) patch.default_wac_unit_cost = unitCost;
  await ItemMasterService.updateItem(coreTx, stockItem.id, patch, req.user).catch(() => {});

  // If price changed explicitly and a balance exists in this store, record COST_REVALUATION
  if (priceChanged && unitCost != null) {
    const schema = repo.schema || 'cw';
    const legacyStore = typeof repo.entryStore === 'function'
      ? await repo.entryStore(req.user, null, new Date().toISOString().slice(0, 10))
      : null;
    const storeLocationId = await resolveStoreLocationId(coreTx, {
      explicitStoreId: toInt(req.body?.physical_store_id || req.body?.store_location_id),
      legacyStoreId: legacyStore,
      schema,
    });
    if (storeLocationId) {
      const bal = await coreTx.get(
        `SELECT on_hand_qty::double precision AS on_hand_qty, wac_unit_cost::double precision AS wac_unit_cost
           FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?`,
        [storeLocationId, stockItem.id]
      );
      if (bal && Math.abs(Number(bal.wac_unit_cost || 0) - unitCost) > 0.0001) {
        await StockLedgerService.postMovement(coreTx, {
          storeLocationId,
          stockItemId: stockItem.id,
          txnType: 'COST_REVALUATION',
          qtyDelta: 0,
          unitCost,
          refType: 'oil_price',
          refId: Number(product.id),
          refNo: `OIL-PRICE-${product.id}`,
          sourceTable: 'core.product_prices',
          sourceId: Number(product.id),
          notes: `Oil product price updated to ${unitCost}`,
          actor: req.user,
        });
      }
    }
  }
  return stockItem;
}

/**
 * Canonical handler for `POST /api/oil/ledger`.
 */
async function postOilLedgerEntry(req, res, repo, notify) {
  const b = req.body || {};
  require_(b, ['product_id', 'kind', 'qty']);

  // Single source of truth for service lubricants & manual handover retirement preserved verbatim
  if (b.consumer_type === 'service') {
    return res.status(400).json({ error: 'Service lubricants must be entered on the Service record, not as a manual oil issue — this keeps each service\'s oil cost in one place.' });
  }
  if (b.kind === 'issue') {
    return res.status(400).json({ error: 'Lubricants are issued from Stores → Issue now, not here. That way one handover is recorded once, and its cost reaches the job and the vehicle.' });
  }
  if (!['receipt', 'transfer', 'opening', 'adjustment'].includes(b.kind)) {
    return res.status(400).json({ error: 'Invalid kind' });
  }

  const productId = toInt(b.product_id);
  const rawQty = toNum(b.qty, NaN);
  if (!Number.isFinite(rawQty)) return res.status(400).json({ error: 'Invalid quantity' });

  // Stage 4: an opening or an adjustment sets the whole company's figure — not with several stores.
  if (['opening', 'adjustment'].includes(b.kind) && typeof repo.wholeCountRefusal === 'function') {
    const refusal = await repo.wholeCountRefusal();
    if (refusal) return res.status(409).json({ error: refusal });
  }

  const txnDate = b.txn_date || new Date().toISOString().slice(0, 10);
  let assetId = toInt(b.asset_id);
  let unresolved = null;
  if (!assetId && toInt(b.job_id)) {
    const j = await repo.get('SELECT asset_id FROM job_cards WHERE id = ?', toInt(b.job_id));
    assetId = j ? j.asset_id : null;
  }
  if (!assetId && b.asset) {
    const r = await repo.resolveAsset(b.asset, { source: 'oil' });
    assetId = r.assetId;
    if (!r.resolved) unresolved = { aliasId: r.aliasId, raw: b.asset };
  }
  const [yr, mo] = txnDate.split('-').map((n) => parseInt(n, 10));

  const oilSiteAttr = await repo.siteAtDate(assetId, txnDate, {
    explicitProjectId: toInt(b.project_id),
    jobCardId: toInt(b.job_id),
  });
  const override = parseNegativeOverride(req);

  const out = await repo.tx(async () => {
    // Lock `core.products FOR UPDATE` on PG so concurrent receipts/adjustments serialize cleanly
    const product = isPgRepo(repo)
      ? await repo.coreDb().get('SELECT * FROM core.products WHERE id = ? FOR UPDATE', [productId])
      : await repo.get('SELECT * FROM products WHERE id = ?', productId);
    if (!product) throw httpError(400, 'Unknown product');

    const prev = Number(await repo.currentBalance(productId)) || 0;
    let signed;
    let balanceAfter;

    if (b.kind === 'receipt' || b.kind === 'transfer') {
      const qtyMag = Math.abs(rawQty);
      if (!(qtyMag > 0)) throw httpError(400, 'Quantity must be greater than zero');
      signed = qtyMag;
      balanceAfter = r2(prev + qtyMag);
    } else if (b.kind === 'opening') {
      if (rawQty < 0) throw httpError(400, 'Opening balance cannot be negative');
      balanceAfter = r2(rawQty);
      signed = r2(balanceAfter - prev);
    } else {
      // adjustment: negative qty or explicit delta flag applies signed delta; non-negative sets target balance
      if (b.delta === true || b.mode === 'delta' || rawQty < 0) {
        signed = r2(rawQty);
        balanceAfter = r2(prev + signed);
      } else {
        balanceAfter = r2(rawQty);
        signed = r2(balanceAfter - prev);
      }
    }

    // Uniform negative-stock gate before any write
    if (signed < 0 && balanceAfter < -0.0001 && !override.allowNegativeOverride) {
      throw httpError(409, `Insufficient oil stock for ${product.name || `product #${productId}`}: available ${prev}, resulting balance ${balanceAfter}`, {
        available: prev,
        requested: Math.abs(signed),
        can_override: isAdmin(req.user) || hasCap(req.user, 'stores.stock.override_negative'),
      });
    }

    const unitPrice = (b.unit_price === undefined || b.unit_price === '')
      ? await costing.productPriceOnAsync(repo, productId, txnDate)
      : toNum(b.unit_price);
    const legacyStore = await repo.entryStore(req.user, toInt(b.job_id), txnDate);
    const schema = repo.schema || 'cw';
    const coreTx = isPgRepo(repo) ? repo.coreDb() : null;
    const storeLocationId = coreTx
      ? await resolveStoreLocationId(coreTx, {
          explicitStoreId: toInt(b.physical_store_id || b.store_location_id),
          legacyStoreId: legacyStore,
          schema,
        })
      : null;

    // Legacy shadow mirror: stock_ledger + products.stock_qty + stock_moves
    const info = await repo.insert(
      `INSERT INTO stock_ledger (product_id, kind, qty, balance_after, unit_price, asset_id, project_id, project_id_source, job_id, consumer, consumer_type, mr_no, mtn_no, txn_date, note, store_id, physical_store_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      productId, b.kind, signed, balanceAfter, unitPrice == null ? null : unitPrice, assetId || null,
      oilSiteAttr.project_id, oilSiteAttr.project_id_source, toInt(b.job_id), b.consumer || null,
      b.consumer_type || null, b.mr_no || null, b.mtn_no || null, txnDate, b.note || null,
      legacyStore, storeLocationId
    );
    const ledgerId = Number(info.lastInsertRowid);
    await repo.run('UPDATE products SET stock_qty = ? WHERE id = ?', balanceAfter, productId);
    if (typeof repo.syncLedger === 'function') await repo.syncLedger(ledgerId);

    // Canonical StockLedgerService posting (skip cleanly when signed === 0)
    let canonicalTxn = null;
    if (coreTx && storeLocationId && Math.abs(signed) > 0.00001) {
      const stockItem = await resolveOrProvisionOilStockItem(coreTx, product, req.user);
      if (stockItem) {
        if (b.kind !== 'opening') {
          await ensureOilLegacyOpeningSeed(coreTx, schema, storeLocationId, stockItem, prev, unitPrice ?? product.unit_price, req.user);
        }
        const txnTypeMap = {
          receipt: 'GRN_IN',
          transfer: 'TRANSFER_IN',
          opening: 'OPENING_BALANCE',
          adjustment: 'ADJUSTMENT',
        };
        const posted = await StockLedgerService.postMovement(coreTx, {
          storeLocationId,
          stockItemId: stockItem.id,
          txnType: txnTypeMap[b.kind] || 'ADJUSTMENT',
          qtyDelta: signed,
          unitCost: unitPrice != null ? Math.max(0, Number(unitPrice)) : undefined,
          refType: 'oil_ledger',
          refId: ledgerId,
          refNo: clean(b.mr_no || b.mtn_no) || `OIL-${ledgerId}`,
          sourceTable: `${schema}.stock_ledger`,
          sourceId: ledgerId,
          jobId: toInt(b.job_id) || null,
          assetId: assetId || null,
          notes: clean(b.note) || `Oil ${b.kind}`,
          idempotencyKey: `oil_ledger:${schema}:${ledgerId}`,
          allowNegativeOverride: override.allowNegativeOverride,
          overrideReason: override.overrideReason,
          actor: req.user,
        });
        canonicalTxn = posted && posted.transaction ? posted.transaction : null;
      }
    }

    if (coreTx) {
      const targetJobId = toInt(b.job_id);
      if (targetJobId) {
        await CanonicalCostingService.syncJobCost(coreTx, schema, targetJobId, { inExistingTx: true }).catch(() => {});
      } else if (assetId && yr && mo) {
        await CanonicalCostingService.recalcVehicleMonth(coreTx, schema, assetId, yr, mo).catch(() => {});
      }
    }

    return { ledgerId, balanceAfter, canonicalTxn };
  });

  await repo.audit({
    userId: req.user.id,
    entity: 'stock_ledger',
    entityId: out.ledgerId,
    action: 'create',
    after: {
      kind: b.kind,
      balance: out.balanceAfter,
      canonical_txn_id: out.canonicalTxn ? out.canonicalTxn.id : null,
      allow_negative_override: override.allowNegativeOverride || undefined,
    },
    reason: override.overrideReason || null,
  });
  notify(() => emitter.emit('oil_updated', { product_id: productId, kind: b.kind, balance: out.balanceAfter, asset_id: assetId || null }));
  notify(() => emitter.emit('dashboard_refresh', { reason: 'oil_' + b.kind, asset_id: assetId || null, year: yr, month: mo }));
  return res.status(201).json({
    ledger: await repo.get('SELECT * FROM stock_ledger WHERE id = ?', out.ledgerId),
    unresolved,
    canonical_txn_id: out.canonicalTxn ? out.canonicalTxn.id : null,
  });
}

/**
 * Canonical handler for `POST /api/oil/counts`.
 */
async function postOilCount(req, res, repo, notify) {
  const b = req.body || {};
  require_(b, ['product_id', 'period', 'counted_qty']);

  if (typeof repo.companyCountsRefusal === 'function') {
    const no = await repo.companyCountsRefusal(req.user);
    if (no) return res.status(409).json({ error: no });
  }
  if (b.post_adjustment && typeof repo.wholeCountRefusal === 'function') {
    const no = await repo.wholeCountRefusal();
    if (no) return res.status(409).json({ error: no });
  }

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
  const override = parseNegativeOverride(req);
  if (b.post_adjustment && counted < -0.0001 && !override.allowNegativeOverride) {
    return res.status(409).json({
      error: `Counted quantity (${counted}) cannot be negative without stores.stock.override_negative.`,
      can_override: isAdmin(req.user) || hasCap(req.user, 'stores.stock.override_negative'),
    });
  }

  const out = await repo.tx(async () => {
    const coreTx = isPgRepo(repo) ? repo.coreDb() : null;
    const product = coreTx
      ? await coreTx.get('SELECT * FROM core.products WHERE id = ? FOR UPDATE', [productId])
      : null;

    const book = Number(await repo.currentBalance(productId)) || 0;
    const variance = r2(counted - book);

    await repo.run(
      `INSERT INTO stock_counts (product_id, period, book_qty, counted_qty, variance, note, counted_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(product_id, period) DO UPDATE SET book_qty=excluded.book_qty, counted_qty=excluded.counted_qty,
         variance=excluded.variance, note=excluded.note, counted_by=excluded.counted_by`,
      productId, b.period, book, counted, variance, b.note || null, b.counted_by || null
    );
    const savedCount = await repo.get('SELECT * FROM stock_counts WHERE product_id = ? AND period = ?', productId, b.period);

    let canonicalTxn = null;
    if (b.post_adjustment && Math.abs(variance) > 0.00001) {
      const txnDate = new Date().toISOString().slice(0, 10);
      const schema = repo.schema || 'cw';
      const legacyStore = typeof repo.entryStore === 'function' ? await repo.entryStore(req.user, null, txnDate) : null;
      const storeLocationId = coreTx
        ? await resolveStoreLocationId(coreTx, {
            explicitStoreId: toInt(b.physical_store_id || b.store_location_id),
            legacyStoreId: legacyStore,
            schema,
          })
        : null;

      let ledgerId = null;
      if (typeof repo.insert === 'function' && coreTx) {
        const ins = await repo.insert(
          `INSERT INTO stock_ledger (product_id, kind, qty, balance_after, txn_date, note, store_id, physical_store_id)
           VALUES (?, 'adjustment', ?, ?, ?, ?, ?, ?)`,
          productId, variance, counted, txnDate, `Stock count adjustment ${b.period}`, legacyStore, storeLocationId
        );
        ledgerId = Number(ins.lastInsertRowid);
      } else {
        await repo.run(
          `INSERT INTO stock_ledger (product_id, kind, qty, balance_after, txn_date, note)
           VALUES (?, 'adjustment', ?, ?, ?, ?)`,
          productId, variance, counted, txnDate, `Stock count adjustment ${b.period}`
        );
      }
      await repo.run('UPDATE products SET stock_qty = ? WHERE id = ?', counted, productId);
      if (ledgerId && typeof repo.syncLedger === 'function') {
        await repo.syncLedger(ledgerId);
      }

      if (coreTx && product && storeLocationId) {
        const stockItem = await resolveOrProvisionOilStockItem(coreTx, product, req.user);
        if (stockItem) {
          await ensureOilLegacyOpeningSeed(coreTx, schema, storeLocationId, stockItem, book, product.unit_price, req.user);
          const posted = await StockLedgerService.postMovement(coreTx, {
            storeLocationId,
            stockItemId: stockItem.id,
            txnType: 'COUNT_ADJUSTMENT',
            qtyDelta: variance,
            unitCost: product.unit_price != null ? Math.max(0, Number(product.unit_price)) : undefined,
            refType: 'oil_count',
            refId: Number(savedCount?.id || productId),
            refNo: `OIL-CNT-${b.period}-${productId}`,
            sourceTable: `${schema}.stock_counts`,
            sourceId: Number(savedCount?.id || productId),
            notes: clean(b.note) || `Oil stock count adjustment ${b.period}`,
            idempotencyKey: `oil_count:${schema}:${savedCount?.id || productId}:${ledgerId || b.period}`,
            allowNegativeOverride: override.allowNegativeOverride,
            overrideReason: override.overrideReason,
            actor: req.user,
          });
          canonicalTxn = posted && posted.transaction ? posted.transaction : null;
        }
      }
    }

    return { savedCount, variance, canonicalTxn };
  });

  await repo.audit({
    userId: req.user.id,
    entity: 'stock_count',
    entityId: out.savedCount?.id,
    action: 'create',
    after: {
      period: b.period,
      counted_qty: counted,
      variance: out.variance,
      canonical_txn_id: out.canonicalTxn ? out.canonicalTxn.id : null,
    },
  });
  if (b.post_adjustment && Math.abs(out.variance) > 0.00001) {
    notify(() => emitter.emit('oil_updated', { product_id: productId, kind: 'adjustment', balance: counted }));
  }
  return res.status(201).json(out.savedCount);
}

module.exports = {
  resolveStoreLocationId,
  resolveOrProvisionOilStockItem,
  ensureOilLegacyOpeningSeed,
  syncOilProductMaster,
  postOilLedgerEntry,
  postOilCount,
};
