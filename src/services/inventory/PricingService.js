'use strict';

/**
 * Canonical Pricing, Revaluation & Cost-Cascade Service (PostgreSQL 16+ — Phase 2A).
 *
 * Single authoritative write path for inventory unit-cost changes:
 *  - PATCH /api/stores/grn/:id
 *  - POST /api/stores/grn/bulk-price
 *  - POST /api/stores/job-parts/bulk-price
 *  - POST /api/general-stock/items/:id/price
 *  - PATCH /api/stores/items/:id (unit_cost sync)
 *
 * Guarantees:
 *  - Revalues canonical `core.stock_item_balances` via `StockLedgerService` (`COST_REVALUATION`)
 *    when positive balance exists, or updates `core.stock_items.default_wac_unit_cost` / `unit_price`
 *    via `ItemMasterService` when balance <= 0.
 *  - Cascades GRN prices to linked `issues`, `stock_moves`, `general_item_txns`, `store_items`,
 *    `job_parts` (BOTH positive issues AND linked negative `issue_returns`!), and refreshes
 *    affected `job_cards` & `vehicle_monthly_costs` atomically.
 *  - Preserves metadata-only edits on legacy `physical_store_id = NULL` GRNs cleanly.
 */

const sa = () => require('../../lib/storesAsync');
const { fail, clean, idOf, price, marks } = require('../../lib/storesAsync');
const { refreshJobTotalsAsync, recalcVehicleMonthAsync } = require('../../lib/costing');
const { formatDateOnly } = require('../../db/adapter');
const { readOne, readAll } = require('../../db/repos/assetsRepo');
const authRepo = require('../../db/repos/authRepo');
const ItemMasterService = require('./ItemMasterService');
const StockLedgerService = require('./StockLedgerService');

const PURCHASE_SOURCES = Object.freeze(['head_office', 'local_purchase']);
const isPgRepo = (repo) => Boolean(repo && repo.client === 'postgres');
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

/**
 * Resolve canonical `core.stock_items.id` for a receipt or store_item (PG only).
 */
async function resolveStockItemId(repo, { stockItemId, storeItemId, mrnLineId, partNumber } = {}) {
  if (!isPgRepo(repo) || typeof repo.coreDb !== 'function') return null;
  const core = repo.coreDb();
  const isCwSchema = !repo.schema || String(repo.schema).toLowerCase() === 'cw';

  let sid = idOf(stockItemId);
  if (!sid && idOf(mrnLineId)) {
    const ml = await repo.get('SELECT stock_item_id, store_item_id FROM mrn_lines WHERE id = ?', idOf(mrnLineId));
    sid = idOf(ml?.stock_item_id);
    if (!sid && idOf(ml?.store_item_id)) storeItemId = storeItemId || ml.store_item_id;
  }
  if (!sid && idOf(storeItemId)) {
    const si = await repo.get('SELECT stock_item_id, part_number FROM store_items WHERE id = ?', idOf(storeItemId));
    sid = idOf(si?.stock_item_id);
    if (!sid) {
      if (isCwSchema) {
        const byLeg = await ItemMasterService.resolveItem(core, { storeItemId: idOf(storeItemId) });
        if (byLeg && byLeg.item) sid = Number(byLeg.item.id);
      } else {
        const bySrc = await core.get(
          `SELECT id FROM core.stock_items WHERE source_table = ? AND source_id = ? AND active IS TRUE LIMIT 1`,
          [`${repo.schema}.store_items`, idOf(storeItemId)]
        );
        if (bySrc) sid = Number(bySrc.id);
      }
    }
    if (!sid && si?.part_number) partNumber = partNumber || si.part_number;
  }
  if (!sid && clean(partNumber)) {
    const byPn = await ItemMasterService.resolveItem(core, { partNumber: clean(partNumber) });
    if (byPn && byPn.item) sid = Number(byPn.item.id);
  }
  if (!sid) return null;
  const item = await ItemMasterService.getById(core, sid);
  return item && item.active ? Number(item.id) : null;
}

/**
 * Post canonical COST_REVALUATION on positive-balance store(s) or update item default WAC (PG only).
 */
async function revalueCanonicalStock(coreTx, req, {
  stockItemId,
  storeLocationId = null,
  unitCost,
  refType = null,
  refId = null,
  refNo = null,
  sourceTable = null,
  sourceId = null,
  notes = 'Unit cost revaluation',
}) {
  const sid = idOf(stockItemId);
  const costNum = Number(unitCost);
  if (!sid || !Number.isFinite(costNum) || costNum < 0) return { revaluedStores: 0 };

  const targetStoreId = idOf(storeLocationId);
  const balanceRows = targetStoreId
    ? await coreTx.all(
        `SELECT store_id::bigint AS store_id, on_hand_qty::double precision AS on_hand_qty
           FROM core.stock_item_balances
          WHERE stock_item_id = ? AND store_id = ?`,
        [sid, targetStoreId]
      )
    : await coreTx.all(
        `SELECT store_id::bigint AS store_id, on_hand_qty::double precision AS on_hand_qty
           FROM core.stock_item_balances
          WHERE stock_item_id = ? AND on_hand_qty > 0
          ORDER BY store_id ASC`,
        [sid]
      );

  const positiveStores = balanceRows.filter((b) => Number(b.on_hand_qty || 0) > 0);
  let revaluedStores = 0;

  for (const b of positiveStores) {
    await StockLedgerService.postMovement(coreTx, {
      storeLocationId: Number(b.store_id),
      stockItemId: sid,
      txnType: 'COST_REVALUATION',
      qtyDelta: 0,
      unitCost: costNum,
      refType,
      refId,
      refNo,
      sourceTable,
      sourceId,
      notes,
      actor: req && req.user,
    });
    revaluedStores++;
  }

  if (revaluedStores === 0) {
    await ItemMasterService.updateItem(coreTx, sid, {
      default_wac_unit_cost: costNum,
      unit_price: r2(costNum),
    }, req && req.user);
  }

  return { revaluedStores };
}

/**
 * Canonical GRN price cascade: updates downstream issues, job_parts (incl. returns),
 * job_cards, vehicle_monthly_costs, and posts canonical COST_REVALUATION when applicable.
 */
async function cascadeGrnPrice(repo, receipt, amount, { req = null, skipRevaluation = false } = {}) {
  const cascade = await sa().cascadePrice(repo, receipt, amount);
  let revaluedStores = 0;

  if (!skipRevaluation && isPgRepo(repo) && amount != null && Number(amount) >= 0) {
    const stockItemId = await resolveStockItemId(repo, {
      stockItemId: receipt.stock_item_id,
      storeItemId: receipt.store_item_id,
      mrnLineId: receipt.mrn_line_id,
      partNumber: receipt.part_number || receipt.received_part_no,
    });
    if (stockItemId) {
      const rv = await revalueCanonicalStock(repo.coreDb(), req, {
        stockItemId,
        storeLocationId: receipt.physical_store_id || null,
        unitCost: Number(amount),
        refType: 'grn',
        refId: Number(receipt.id),
        refNo: receipt.grn_no || `GRN-${receipt.id}`,
        sourceTable: 'grn',
        sourceId: Number(receipt.id),
        notes: `GRN price update (${receipt.grn_no || '#' + receipt.id})`,
      });
      revaluedStores = rv.revaluedStores;
    }
  }

  return { ...cascade, revaluedStores };
}

/**
 * Canonical single GRN edit/price handler (powers PATCH /grn/:id and POST /grn/bulk-price).
 */
async function priceGrn(repo, req, access, grnIdOrNo, body = {}, deps = {}) {
  const {
    document,
    storeFor,
    saveBatchGrnAttachmentsPg,
    enforceGrnDocOrOverride,
    listEvidencePhotos,
    enforceDocOnPrice = true,
    allowStoreChange = true,
    auditEntry = true,
  } = deps;

  const b = body || {};
  const receipt = await document(repo, 'grn', grnIdOrNo, access);
  if (receipt.physical_store_id && !access.global && !access.can(receipt.physical_store_id, 'receive') && !access.can(receipt.physical_store_id, 'view')) {
    access.assert(receipt.physical_store_id, 'receive');
  }

  if (b.purchase_source !== undefined && b.purchase_source) {
    const normSrc = String(b.purchase_source).trim().toLowerCase() === 'local'
      ? 'local_purchase'
      : String(b.purchase_source).trim();
    if (!PURCHASE_SOURCES.includes(normSrc)) {
      if (enforceDocOnPrice) fail(400, 'Invalid purchase_source');
    }
  }

  const sets = [];
  const params = [];
  let newAmount = null;
  const hasPriceNow = b.unit_price !== undefined && b.unit_price !== '' && b.unit_price !== null;
  if (b.unit_price !== undefined) {
    newAmount = price(b.unit_price);
    sets.push('unit_price = ?');
    params.push(newAmount);
    if (newAmount != null && receipt.unit_price == null && !receipt.priced_at) {
      sets.push('priced_at = ?');
      params.push(new Date().toISOString());
    }
  }

  for (const col of ['supplier', 'invoice_no', 'grn_no', 'received_part_no', 'po_no', 'delivery_note_no']) {
    if (b[col] !== undefined) {
      sets.push(`${col} = ?`);
      params.push(clean(b[col]));
    }
  }
  for (const col of ['invoice_date', 'delivery_date', 'grn_date']) {
    if (b[col] !== undefined) {
      const val = clean(b[col]);
      if (val && !/^\d{4}-\d{2}-\d{2}$/.test(val)) fail(400, `${col} must be YYYY-MM-DD`);
      sets.push(`${col} = ?`);
      params.push(val);
    }
  }
  if (b.purchase_source !== undefined) {
    const raw = clean(b.purchase_source);
    const src = raw === 'local' ? 'local_purchase' : raw;
    if (!src || PURCHASE_SOURCES.includes(src)) {
      sets.push('purchase_source = ?', 'purchase_source_norm = ?');
      params.push(src, src);
    }
  }
  if (allowStoreChange && b.physical_store_id !== undefined) {
    const pId = idOf(b.physical_store_id);
    if (pId) {
      const loc = await storeFor(repo, req, access, pId, 'receive');
      sets.push('physical_store_id = ?', 'store_id = ?');
      params.push(loc.id, await sa().legacyStore(repo, loc));
    } else if (access.global) {
      sets.push('physical_store_id = NULL');
    }
  }

  const hasAtts = Array.isArray(b.attachments) && b.attachments.length > 0;
  if (hasAtts && saveBatchGrnAttachmentsPg) {
    await saveBatchGrnAttachmentsPg(repo, req, [receipt.id], b.attachments, 'invoice');
  }

  if (hasPriceNow && enforceDocOnPrice && enforceGrnDocOrOverride) {
    await enforceGrnDocOrOverride(repo, req, [receipt.id], {
      entity: 'grn',
      entityId: receipt.id,
      action: 'override_missing_doc_pricing',
      verb: 'pricing',
      after: { grn_no: receipt.grn_no, unit_price: newAmount },
    });
  }

  if (!sets.length && !hasAtts) {
    const unchanged = await document(repo, 'grn', receipt.id, access);
    if (listEvidencePhotos) unchanged.attachments = await listEvidencePhotos(repo, 'grn', receipt.id);
    return { updated: false, grn: unchanged, cascade: { issuesUpdated: 0, jobPartsUpdated: 0, jobsRefreshed: 0, revaluedStores: 0 } };
  }

  if (sets.length) {
    await repo.run(`UPDATE grn SET ${sets.join(', ')} WHERE id = ?`, ...params, receipt.id);
  }
  if (b.delivery_date !== undefined && clean(b.delivery_date)) {
    await repo.run("UPDATE stock_moves SET txn_date = ? WHERE source_table = 'grn' AND source_id = ?", clean(b.delivery_date), receipt.id);
  }
  if (b.grn_no !== undefined) {
    await repo.run("UPDATE stock_moves SET ref = ? WHERE source_table = 'grn' AND source_id = ?", clean(b.grn_no), receipt.id);
  }

  let cascade = { issuesUpdated: 0, jobPartsUpdated: 0, jobsRefreshed: 0, revaluedStores: 0 };
  if (hasPriceNow && newAmount != null) {
    const refreshedReceipt = await document(repo, 'grn', receipt.id, access);
    cascade = await cascadeGrnPrice(repo, refreshedReceipt, newAmount, { req, skipRevaluation: false });
  }

  const after = await document(repo, 'grn', receipt.id, access);
  if (listEvidencePhotos) after.attachments = await listEvidencePhotos(repo, 'grn', receipt.id);

  if (auditEntry) {
    await repo.audit(req.user, 'grn', receipt.id, 'update', {
      unit_price: after.unit_price,
      supplier: after.supplier,
      invoice_no: after.invoice_no,
      invoice_date: after.invoice_date,
      purchase_source: after.purchase_source,
      revalued_stores: cascade.revaluedStores,
    });
  }

  return { updated: true, grn: after, cascade };
}

/**
 * Bulk GRN pricing (powers POST /api/stores/grn/bulk-price).
 */
async function bulkPriceGrns(repo, req, access, rows = [], deps = {}) {
  if (!Array.isArray(rows) || !rows.length) fail(400, 'Nothing to save');
  let saved = 0;
  let jobsRefreshed = 0;
  let jobPartsUpdated = 0;
  let revaluedStores = 0;

  for (const r of rows) {
    const id = idOf(r.id);
    if (!id) continue;
    const res = await priceGrn(repo, req, access, id, r, {
      ...deps,
      enforceDocOnPrice: false,
      allowStoreChange: false,
      auditEntry: false,
    });
    if (!res.updated) continue;
    jobsRefreshed += res.cascade?.jobsRefreshed || 0;
    jobPartsUpdated += res.cascade?.jobPartsUpdated || 0;
    revaluedStores += res.cascade?.revaluedStores || 0;
    saved++;
  }

  if (saved) {
    await repo.audit(req.user, 'grn', null, 'bulk_price', {
      saved,
      jobs_refreshed: jobsRefreshed,
      job_parts_updated: jobPartsUpdated,
      revalued_stores: revaluedStores,
    });
  }
  return { ok: true, saved, jobs_refreshed: jobsRefreshed, job_parts_updated: jobPartsUpdated };
}

/**
 * Bulk Job Parts pricing (powers POST /api/stores/job-parts/bulk-price).
 * Also updates linked issues (line_total) and linked negative issue_returns job_parts.
 */
async function bulkPriceJobParts(repo, req, rows = []) {
  if (!Array.isArray(rows) || !rows.length) fail(400, 'Nothing to save');
  let saved = 0;
  const touchedJobs = new Set();
  const touchedIssues = [];

  for (const r of rows) {
    const id = idOf(r.id);
    if (!id || r.unit_price === '' || r.unit_price == null) continue;
    const amt = price(r.unit_price);
    const jp = await repo.get('SELECT * FROM job_parts WHERE id = ?', id);
    if (!jp) continue;
    await repo.run('UPDATE job_parts SET unit_price = ? WHERE id = ?', amt, jp.id);
    if (jp.source_type === 'issue' && jp.source_id) {
      const iss = await repo.get(
        `UPDATE issues SET unit_price = ?, line_total = ROUND((qty * ?)::numeric, 2)
          WHERE id = ? RETURNING id, job_id, asset_id, issue_date`,
        amt, amt, jp.source_id
      );
      if (iss) touchedIssues.push(iss);
      const retParts = await repo.all(
        `UPDATE job_parts SET unit_price = ?
          WHERE source_type = 'return'
            AND source_id IN (SELECT id FROM issue_returns WHERE issue_id = ?)
          RETURNING job_id`,
        amt, jp.source_id
      );
      for (const rp of retParts) if (rp.job_id) touchedJobs.add(Number(rp.job_id));
    }
    if (jp.job_id) touchedJobs.add(Number(jp.job_id));
    saved++;
  }

  if (touchedJobs.size || touchedIssues.length) {
    await sa().refreshCosts(repo, [...touchedJobs], touchedIssues);
  }
  return { ok: true, saved, jobs_refreshed: touchedJobs.size };
}

/**
 * Canonical store-item price update (powers POST /api/general-stock/items/:id/price
 * and canonical WAC sync from PATCH /api/stores/items/:id).
 */
async function priceStoreItem(ws, core, req, itemIdRaw, rawUnitCost, { requireGeneral = false } = {}) {
  const s = ws.schema;
  const id = idOf(itemIdRaw);
  const whereGeneral = requireGeneral ? ' AND is_general = TRUE' : '';
  const item = await ws.get(
    `SELECT id, name, unit_cost, stock_item_id, part_number FROM ${s}.store_items WHERE id = ?${whereGeneral}`,
    [id]
  );
  if (!item) return null;

  let priceVal = null;
  if (rawUnitCost != null && String(rawUnitCost).trim() !== '') {
    const cleaned = String(rawUnitCost).replace(/,/g, '').trim();
    const num = Number(cleaned);
    if (!Number.isFinite(num)) fail(400, 'Price must be a number');
    if (num < 0) fail(400, 'Price cannot be negative');
    priceVal = r2(num);
  }

  const priceStr = priceVal != null ? priceVal.toFixed(2) : null;

  await ws.withTransaction(async (txDb) => {
    await txDb.run(`UPDATE ${s}.store_items SET unit_cost = ? WHERE id = ?`, [priceStr, id]);

    if (priceVal != null && priceVal > 0) {
      await txDb.run(
        `UPDATE ${s}.general_item_txns SET unit_price = ?
          WHERE store_item_id = ? AND (unit_price IS NULL OR unit_price <= 0)`,
        [priceStr, id]
      );

      const updatedIssues = await txDb.all(
        `UPDATE ${s}.issues
            SET unit_price = ?,
                line_total = ROUND((qty * ?)::numeric, 2),
                store_item_id = COALESCE(store_item_id, ?)
          WHERE (unit_price IS NULL OR unit_price <= 0)
            AND (
              store_item_id = ?
              OR (store_item_id IS NULL AND grn_id IS NULL AND mrn_line_id IS NULL AND LOWER(TRIM(description)) = LOWER(TRIM(?)))
            )
          RETURNING id, job_id, asset_id, issue_date`,
        [priceStr, priceStr, id, id, item.name]
      );

      const jobIds = new Set();
      if (updatedIssues.length) {
        const issIds = updatedIssues.map((r) => Number(r.id));
        const ph = marks(issIds);
        await txDb.run(
          `UPDATE ${s}.stock_moves SET unit_price = ?
            WHERE source_table = 'issues' AND source_id IN (${ph}) AND (unit_price IS NULL OR unit_price <= 0)`,
          [priceStr, ...issIds]
        );
        const jpRows = await txDb.all(
          `UPDATE ${s}.job_parts SET unit_price = ?
            WHERE source_type = 'issue' AND source_id IN (${ph}) AND (unit_price IS NULL OR unit_price <= 0)
            RETURNING job_id`,
          [priceStr, ...issIds]
        );
        const retJpRows = await txDb.all(
          `UPDATE ${s}.job_parts SET unit_price = ?
            WHERE source_type = 'return'
              AND source_id IN (SELECT id FROM ${s}.issue_returns WHERE issue_id IN (${ph}))
              AND (unit_price IS NULL OR unit_price <= 0)
            RETURNING job_id`,
          [priceStr, ...issIds]
        );
        for (const r of [...updatedIssues, ...jpRows, ...retJpRows]) {
          if (r.job_id) jobIds.add(Number(r.job_id));
        }
      }

      // Refresh affected job cards and vehicle monthly cost buckets inside the same transaction
      if (jobIds.size || updatedIssues.length) {
        const txRepo = {
          client: 'postgres',
          schema: s,
          now: () => (typeof txDb.now === 'function' ? txDb.now() : 'CURRENT_TIMESTAMP'),
          coreDb: () => txDb.withSchema('core'),
          get: (sql, ...args) => readOne(txDb, qualifySimple(sql, s), args),
          all: (sql, ...args) => readAll(txDb, qualifySimple(sql, s), args),
          run: (sql, ...args) => txDb.run(qualifySimple(sql, s), args),
          tx: (fn) => fn(txRepo),
        };
        for (const jid of [...jobIds].sort((a, b) => a - b)) {
          await refreshJobTotalsAsync(txRepo, jid);
        }
        const buckets = new Map();
        for (const iss of updatedIssues) {
          if (!iss.asset_id || !iss.issue_date) continue;
          const ds = formatDateOnly(iss.issue_date) || '';
          const [yr, mo] = ds.split('-').map(Number);
          if (yr && mo) buckets.set(`${iss.asset_id}:${yr}:${mo}`, [iss.asset_id, yr, mo]);
        }
        for (const args of buckets.values()) {
          await recalcVehicleMonthAsync(txRepo, ...args);
        }
      }

      // Canonical StockLedgerService COST_REVALUATION on PG
      const coreTx = txDb.withSchema('core');
      const isCwSchema = String(s).toLowerCase() === 'cw';
      let stockItemId = idOf(item.stock_item_id);
      if (!stockItemId) {
        if (isCwSchema) {
          const byLeg = await ItemMasterService.resolveItem(coreTx, { storeItemId: id });
          if (byLeg && byLeg.item) stockItemId = Number(byLeg.item.id);
        } else {
          const bySrc = await coreTx.get(
            `SELECT id FROM core.stock_items WHERE source_table = ? AND source_id = ? AND active IS TRUE LIMIT 1`,
            [`${s}.store_items`, id]
          );
          if (bySrc) stockItemId = Number(bySrc.id);
        }
      }
      if (!stockItemId && clean(item.part_number)) {
        const byPn = await ItemMasterService.resolveItem(coreTx, { partNumber: clean(item.part_number) });
        if (byPn && byPn.item) stockItemId = Number(byPn.item.id);
      }
      if (stockItemId) {
        await revalueCanonicalStock(coreTx, req, {
          stockItemId,
          storeLocationId: null,
          unitCost: priceVal,
          refType: 'store_item',
          refId: id,
          refNo: `ITEM-${id}`,
          sourceTable: 'store_items',
          sourceId: id,
          notes: `Item price update (${item.name})`,
        });
      }
    }
  });

  await authRepo.auditAsync({
    userId: req.user && req.user.id,
    entity: 'store_item',
    entityId: id,
    action: 'price_update',
    before: { unit_cost: item.unit_cost },
    after: { unit_cost: priceVal },
  }).catch(() => {});

  const updated = await ws.get(`SELECT * FROM ${s}.store_items WHERE id = ?`, [id]);
  return {
    ...updated,
    balance: Number(updated.balance || 0),
    unit_cost: updated.unit_cost == null ? null : Number(updated.unit_cost),
  };
}

/**
 * Minimal table qualifier for costing.js helpers running inside a raw workshop tx.
 */
const COSTING_CORE_TABLES = new Set([
  'assets', 'asset_aliases', 'asset_moves', 'workshops', 'projects', 'users', 'roles',
  'user_roles', 'role_capabilities', 'outsourcing_requests', 'outsourcing_vendors',
  'outsourcing_cost_links', 'products', 'product_prices', 'lubricant_aliases',
  'fuel_issues', 'fuel_tanks', 'fleet_bills', 'fleet_asset_assignments',
  'item_categories', 'settings', 'audit_log', 'vehicle_holds', 'store_locations',
  'store_location_access', 'store_location_mappings',
]);

function qualifySimple(sql, schema) {
  return sql.replace(
    /'(?:''|[^'])*'|\b(FROM|JOIN|INTO|UPDATE)\s+([a-z_][a-z_\d]*)(?![.\w])/gi,
    (match, clause, name) => {
      if (!name) return match;
      const low = name.toLowerCase();
      if (['set', 'of', 'excluded', 'select', 'lateral'].includes(low)) return match;
      return `${clause} ${COSTING_CORE_TABLES.has(low) ? 'core' : schema}.${name}`;
    }
  );
}

/**
 * Sync canonical default_wac_unit_cost / COST_REVALUATION when `PATCH /stores/items/:id` edits `unit_cost`.
 */
async function syncItemEditPrice(repo, req, item, newUnitCost) {
  if (!isPgRepo(repo) || newUnitCost == null) return;
  const stockItemId = await resolveStockItemId(repo, {
    stockItemId: item.stock_item_id,
    storeItemId: item.id,
    partNumber: item.part_number,
  });
  if (!stockItemId) return;
  await revalueCanonicalStock(repo.coreDb(), req, {
    stockItemId,
    storeLocationId: null,
    unitCost: Number(newUnitCost),
    refType: 'store_item',
    refId: Number(item.id),
    refNo: `ITEM-${item.id}`,
    sourceTable: 'store_items',
    sourceId: Number(item.id),
    notes: `Item master price update (${item.name})`,
  });
}

module.exports = {
  resolveStockItemId,
  revalueCanonicalStock,
  cascadeGrnPrice,
  priceGrn,
  bulkPriceGrns,
  bulkPriceJobParts,
  priceStoreItem,
  syncItemEditPrice,
};
