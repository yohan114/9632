'use strict';

/**
 * Canonical Disposal Approval Service (PostgreSQL 16+ — Phase 2B).
 *
 * Single authoritative write path for `POST /api/stores/disposals/:id/approve`:
 *  - Acquires `SELECT ... FOR UPDATE` on `disposals` so concurrent approvals serialize (`409`).
 *  - Enforces store tenancy boundary and `noSelf()` independent approver governance.
 *  - Marks serialized `tyres` and `batteries` rows `'disposed'`.
 *  - Posts canonical `DISPOSAL_OUT` via `StockLedgerService.postMovement()` + legacy
 *    `stock_moves` mirror for stocked disposal lines that resolve to positive balance
 *    in `core.stock_item_balances` (leaving scrap / already-issued tyre/battery/waste-oil
 *    lines with zero shelf stock unaffected).
 */

const { isAdmin } = require('../../lib/access_rules');
const sa = () => require('../../lib/storesAsync');
const { fail, clean, day, idOf, identity } = require('../../lib/storesAsync');
const ItemMasterService = require('./ItemMasterService');
const StockLedgerService = require('./StockLedgerService');
const StockCountService = require('./StockCountService');

const isPgRepo = (repo) => Boolean(repo && repo.client === 'postgres' && typeof repo.coreDb === 'function');

async function resolveDisposalStockLine(repo, core, line, lineOverride = null) {
  const explicitStockId = idOf(lineOverride?.stock_item_id);
  if (explicitStockId) {
    const item = await ItemMasterService.getById(core, explicitStockId);
    if (item && item.active) return { stockItem: item, storeItem: null, explicit: true };
  }

  const explicitStoreItemId = idOf(lineOverride?.store_item_id);
  if (explicitStoreItemId) {
    const si = await repo.get('SELECT * FROM store_items WHERE id = ?', explicitStoreItemId);
    const sid = await StockCountService.resolveExistingStockItemId(core, {
      get: (sql, args) => repo.get(sql.replace(new RegExp(`\\b${repo.schema}\\.`, 'g'), ''), ...(args || [])),
    }, repo.schema, { storeItemId: explicitStoreItemId });
    if (sid) {
      const item = await ItemMasterService.getById(core, sid);
      if (item && item.active) return { stockItem: item, storeItem: si || null, explicit: true };
    }
  }

  // Only attempt automatic catalog lookup for stocked 'part' lines or lines with unambiguous description
  const desc = clean(line.description);
  if (!desc) return null;

  if (line.kind === 'part') {
    const matches = await repo.all('SELECT * FROM store_items WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) LIMIT 2', desc);
    if (matches.length === 1) {
      const si = matches[0];
      const sid = await StockCountService.resolveExistingStockItemId(core, {
        get: (sql, args) => repo.get(sql.replace(new RegExp(`\\b${repo.schema}\\.`, 'g'), ''), ...(args || [])),
      }, repo.schema, { storeItemId: si.id, stockItemId: si.stock_item_id, itemName: si.name });
      if (sid) {
        const item = await ItemMasterService.getById(core, sid);
        if (item && item.active) return { stockItem: item, storeItem: si, explicit: false };
      }
    }
    const byName = await ItemMasterService.resolveItem(core, { name: desc });
    if (byName && !byName.ambiguous && byName.item) {
      return { stockItem: byName.item, storeItem: null, explicit: false };
    }
  }

  return null;
}

async function approveDisposal(repo, req, access, disposalIdRaw, deps = {}) {
  const { signer, noSelf, move, location } = sa();
  const { loadDisposalDetail } = deps;
  const id = idOf(disposalIdRaw);
  const lockSql = isPgRepo(repo) ? ' FOR UPDATE' : '';

  const note = await repo.get(`SELECT * FROM disposals WHERE id = ?${lockSql}`, id);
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
  const lines = await repo.all('SELECT * FROM disposal_lines WHERE disposal_id = ? ORDER BY id ASC', id);

  // Optional per-line explicit stock_item_id / store_item_id map from approval payload
  const lineOverrides = new Map();
  if (Array.isArray(b.lines)) {
    for (const ov of b.lines) {
      const lid = idOf(ov && (ov.id || ov.line_id || ov.disposal_line_id));
      if (lid) lineOverrides.set(lid, ov);
    }
  }

  const isPg = isPgRepo(repo);
  const core = isPg ? repo.coreDb() : null;
  const isCwSchema = !repo.schema || String(repo.schema).toLowerCase() === 'cw';
  const physStoreId = isPg
    ? await StockCountService.resolvePhysicalStoreId(core, b.physical_store_id || b.store_location_id, note.store_id, access?.primary)
    : null;
  const loc = physStoreId ? await location(repo, physStoreId) : null;
  const saleDate = clean(b.sale_date) || note.sale_date || day();

  let stockedPosted = 0;
  for (const l of lines) {
    if (l.kind === 'tyre' && l.tyre_id) {
      await repo.run("UPDATE tyres SET state = 'disposed' WHERE id = ?", l.tyre_id);
    } else if (l.kind === 'battery' && l.battery_id) {
      await repo.run("UPDATE batteries SET state = 'disposed' WHERE id = ?", l.battery_id);
    }

    if (isPg && physStoreId && Number(l.qty || 0) > 0) {
      const resolved = await resolveDisposalStockLine(repo, core, l, lineOverrides.get(Number(l.id)) || null);
      if (resolved && resolved.stockItem) {
        const qty = Number(l.qty);
        const balRow = await core.get(
          `SELECT on_hand_qty::double precision AS on_hand_qty, wac_unit_cost::double precision AS wac_unit_cost
             FROM core.stock_item_balances
            WHERE store_id = ? AND stock_item_id = ?`,
          [physStoreId, Number(resolved.stockItem.id)]
        );
        const avail = Number(balRow?.on_hand_qty || 0);
        // Only deduct via DISPOSAL_OUT when explicitly targeted or store holds positive stock
        if (resolved.explicit || avail > 0.0005) {
          await StockLedgerService.postMovement(core, {
            storeLocationId: physStoreId,
            stockItemId: Number(resolved.stockItem.id),
            txnType: 'DISPOSAL_OUT',
            qtyDelta: -qty,
            workshopId: note.store_id || loc?.workshop_id || null,
            refType: 'disposal',
            refId: id,
            refNo: note.disposal_no || `DSP-${id}`,
            sourceTable: isCwSchema ? 'disposals' : `${repo.schema}.disposals`,
            sourceId: Number(l.id),
            notes: clean(b.note || b.decision_note) || `Disposal ${note.disposal_no || id}: ${l.description || l.kind}`,
            idempotencyKey: `disposal:${repo.schema}:${id}:${l.id}`,
            actor: req.user,
          });
          if (loc) {
            const shelf = identity(resolved.storeItem, l.description || resolved.stockItem.name, resolved.storeItem?.category || 'General');
            await move(repo, shelf, loc, {
              kind: 'out',
              qty,
              price: balRow?.wac_unit_cost != null ? Number(balRow.wac_unit_cost) : (resolved.storeItem?.unit_cost ?? null),
              date: typeof saleDate === 'string' ? saleDate.slice(0, 10) : day(),
              source: 'disposals',
              id: Number(l.id),
              ref: note.disposal_no || `DSP-${id}`,
            });
          }
          stockedPosted++;
        }
      }
    }
  }

  await repo.run(
    `UPDATE disposals
        SET status = 'approved',
            buyer = COALESCE(?, buyer),
            amount = COALESCE(?, amount),
            sale_date = COALESCE(?, sale_date),
            decided_by = ?,
            decided_at = ?,
            decision_note = ?
      WHERE id = ?`,
    clean(b.buyer) || null,
    b.amount != null && b.amount !== '' ? Number(b.amount) : null,
    clean(b.sale_date) || null,
    req.user.id,
    new Date().toISOString(),
    clean(b.note || b.decision_note) || null,
    id
  );

  await repo.audit(req.user, 'disposal', id, 'approve', {
    disposal_no: note.disposal_no,
    lines: lines.length,
    stocked_ledger_lines: stockedPosted,
  });

  return loadDisposalDetail(repo, id, req.user);
}

module.exports = {
  approveDisposal,
};
