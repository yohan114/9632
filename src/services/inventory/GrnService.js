'use strict';

/**
 * Canonical Goods Receipt Note (GRN) Service (PostgreSQL 16+ — Phase 2A).
 *
 * Single authoritative inbound receipt, approval, and rejection engine unifying:
 *  - POST /api/stores/grn
 *  - POST /api/stores/grn-vouchers
 *  - POST /api/stores/grn/bulk-receive
 *  - POST /api/stores/grn/:id/{approve,reject}
 *  - POST /api/stores/grn-vouchers/:id/{approve,reject}
 *
 * Guarantees:
 *  - All MRN-linked GRNs lock `mrn_lines FOR UPDATE`, strictly require
 *    `mrn.approval_status === 'approved'`, reject cancelled lines, and enforce the
 *    over-receipt cap (`qty_received + qty <= line.qty`).
 *  - Standalone GRNs (`mrn_id IS NULL && mrn_line_id IS NULL`) continue to work cleanly
 *    for direct vendor deliveries and standalone vouchers.
 *  - Every stocked receipt resolves/provisions a canonical `core.stock_items.id` via
 *    `ItemMasterService` and posts `GRN_IN` atomically via `StockLedgerService` inside
 *    the exact same PG transaction as the GRN row and legacy `stock_moves` shadow mirror.
 *  - Rejecting a GRN or voucher enforces `netIssued === 0` (409), calls single-use
 *    `StockLedgerService.reverseTransaction()`, mirrors `grn_reject` to `stock_moves`,
 *    decrements `mrn_lines.qty_received`, recomputes `mrn.status`, and refreshes job costs.
 */

const { isAdmin } = require('../../lib/access_rules');
const sa = () => require('../../lib/storesAsync');
const { fail, clean, day, idOf, identity, price } = require('../../lib/storesAsync');
const ItemMasterService = require('./ItemMasterService');
const StockLedgerService = require('./StockLedgerService');
const PricingService = require('./PricingService');

const PURCHASE_SOURCES = Object.freeze(['head_office', 'local_purchase']);
const isPgRepo = (repo) => Boolean(repo && repo.client === 'postgres');

function positiveQty(value) {
  const qty = Number(value);
  if (!Number.isFinite(qty) || qty <= 0 || qty < 0.000001) fail(400, 'Quantity must be more than zero');
  return qty;
}

function sectionFromCategory(category, name) {
  const text = String(category || name || '').toLowerCase();
  if (text.includes('filter')) return 'filter';
  if (text.includes('batter')) return 'battery';
  if (/tyre|tire/.test(text)) return 'tyre';
  if (/lubric|oil|grease/.test(text)) return 'oil';
  if (/\btool/.test(text)) return 'tool';
  return 'general';
}

/**
 * Deterministic canonical item resolution/provisioning for a GRN line (PG only).
 * Never runs on NON_STOCK lines.
 */
async function resolveOrProvisionStockItem(repo, req, {
  stockItemId,
  storeItem,
  mrnLine,
  description,
  partNumber,
  category,
  unit,
  unitPrice,
  mappingStatus,
}) {
  if (!isPgRepo(repo) || typeof repo.coreDb !== 'function') return null;
  if (String(mappingStatus || mrnLine?.mapping_status || '').toUpperCase() === 'NON_STOCK') return null;

  const core = repo.coreDb();
  const isCwSchema = !repo.schema || String(repo.schema).toLowerCase() === 'cw';

  // 1. Direct stock_item_id (explicit > mrn_line > store_item)
  const directId = idOf(stockItemId) || idOf(mrnLine?.stock_item_id) || idOf(storeItem?.stock_item_id);
  if (directId) {
    const found = await ItemMasterService.getById(core, directId);
    if (found && found.active) {
      await ensureLegacyLink(repo, core, found.id, storeItem, req.user);
      return found;
    }
  }

  // 2. Deterministic legacy store_item lookup (schema-isolated so cw.store_items.id=1 never collides with mtr.store_items.id=1)
  if (storeItem?.id) {
    if (isCwSchema) {
      const byLeg = await ItemMasterService.resolveItem(core, { storeItemId: Number(storeItem.id) });
      if (byLeg && byLeg.item) {
        await ensureLegacyLink(repo, core, byLeg.item.id, storeItem, req.user);
        return byLeg.item;
      }
    } else {
      const bySource = await core.get(
        `SELECT id FROM core.stock_items WHERE source_table = ? AND source_id = ? AND active IS TRUE LIMIT 1`,
        [`${repo.schema}.store_items`, Number(storeItem.id)]
      );
      if (bySource) {
        const found = await ItemMasterService.getById(core, Number(bySource.id));
        if (found) {
          await ensureLegacyLink(repo, core, found.id, storeItem, req.user);
          return found;
        }
      }
    }
  }

  // 3. Deterministic part_number lookup
  const pn = clean(partNumber) || clean(mrnLine?.part_number) || clean(storeItem?.part_number);
  if (pn) {
    const byPn = await ItemMasterService.resolveItem(core, { partNumber: pn });
    if (byPn && byPn.item) {
      await ensureLegacyLink(repo, core, byPn.item.id, storeItem, req.user);
      return byPn.item;
    }
  }

  // 4. Auto-provision a canonical core.stock_items row inside the same transaction
  const sec = sectionFromCategory(category || mrnLine?.category || storeItem?.category, description);
  const itemType = ItemMasterService.inferItemType({
    section: sec,
    isGeneral: storeItem ? Boolean(storeItem.is_general) : (sec === 'general'),
  });
  const sourceTableName = storeItem
    ? (isCwSchema ? 'store_items' : `${repo.schema}.store_items`)
    : (isCwSchema ? 'grn' : `${repo.schema}.grn`);
  const basePayload = {
    name: description,
    item_type: itemType,
    part_number: pn || null,
    unit: clean(unit) || storeItem?.unit || 'nos',
    default_wac_unit_cost: unitPrice != null ? Number(unitPrice) : Number(storeItem?.unit_cost || 0),
    min_stock: Number(storeItem?.min_stock || 0),
    reorder_point: Number(storeItem?.min_stock || 0),
    rack: clean(storeItem?.rack) || null,
    source_table: sourceTableName,
    source_id: storeItem ? Number(storeItem.id) : null,
  };

  let created;
  try {
    created = await ItemMasterService.createItem(core, basePayload, req.user);
  } catch (err) {
    // If an inactive item holds the same part_number, provision without duplicate part_number
    if (err && err.status === 409 && basePayload.part_number) {
      created = await ItemMasterService.createItem(core, { ...basePayload, part_number: null }, req.user);
    } else {
      throw err;
    }
  }
  await ensureLegacyLink(repo, core, created.id, storeItem, req.user);
  return created;
}

async function ensureLegacyLink(repo, core, stockItemId, storeItem, actor) {
  if (!storeItem || !storeItem.id) return;
  const isCwSchema = !repo.schema || String(repo.schema).toLowerCase() === 'cw';
  await repo.run(
    'UPDATE store_items SET stock_item_id = ? WHERE id = ? AND stock_item_id IS NULL',
    Number(stockItemId), Number(storeItem.id)
  );
  try {
    if (isCwSchema) {
      await ItemMasterService.addAlias(core, Number(stockItemId), {
        aliasType: 'legacy_store_item_id',
        aliasValue: String(storeItem.id),
        sourceTable: 'store_items',
        sourceId: Number(storeItem.id),
      }, actor);
    } else {
      await ItemMasterService.addAlias(core, Number(stockItemId), {
        aliasType: 'legacy_item_key',
        aliasValue: `${repo.schema}:store_items:${storeItem.id}`,
        sourceTable: `${repo.schema}.store_items`,
        sourceId: Number(storeItem.id),
      }, actor);
    }
  } catch (err) {
    // Idempotent ignore if alias is already attached to another item
    if (!err || err.status !== 409) throw err;
  }
}

/**
 * Validates MRN approval status, cancellation, TB role permission, and over-receipt cap
 * with `FOR UPDATE` locking on `mrn_lines` (when linked to an MRN).
 * Standalone GRNs (`!mrn && !line`) pass cleanly without MRN checks.
 */
async function validateMrnLinkForReceipt(repo, req, mrn, line, qty) {
  if (!mrn && !line) return { ok: true, line: null };

  // Re-read & lock MRN header/line on PG so concurrent receipts cannot race past qty cap
  let lockedMrn = mrn;
  let lockedLine = line;
  if (isPgRepo(repo)) {
    if (line?.id) {
      lockedLine = await repo.get('SELECT * FROM mrn_lines WHERE id = ? FOR UPDATE', line.id);
    }
    if (mrn?.id) {
      lockedMrn = await repo.get('SELECT * FROM mrn WHERE id = ? FOR UPDATE', mrn.id);
    }
  }

  if (lockedMrn && lockedMrn.approval_status !== 'approved') {
    return {
      ok: false,
      status: 409,
      reason: `MRN ${lockedMrn.mrn_no || lockedMrn.id} must be approved before receiving goods (current status: ${lockedMrn.approval_status || 'requested'})`,
    };
  }

  if (lockedLine && lockedLine.is_cancelled) {
    return {
      ok: false,
      status: 409,
      reason: `MRN line #${lockedLine.id} is cancelled and cannot receive goods`,
    };
  }

  if (/tyre|batter/i.test(lockedLine?.category || '') && !isAdmin(req.user) && !['edit', 'full'].includes(req.user.permissions?.tb_grn)) {
    return {
      ok: false,
      status: 403,
      reason: 'Your role may not take tyres or batteries into stores',
    };
  }

  if (lockedLine) {
    const orderedQty = Number(lockedLine.qty || 0);
    const alreadyRec = Number(lockedLine.qty_received || 0);
    if (orderedQty > 0 && alreadyRec + qty > orderedQty + 0.0001) {
      return {
        ok: false,
        status: 409,
        reason: `Over-receipt blocked: would exceed the requested ${orderedQty} (already ${alreadyRec})`,
      };
    }
  }

  return { ok: true, mrn: lockedMrn, line: lockedLine };
}

/**
 * Shared atomic receipt primitive for a single GRN line.
 * Invoked by `receiveSingleGrn`, `createGrnVoucher`, and `bulkReceiveGrn`.
 */
async function persistGrnLine(repo, req, access, spec, deps) {
  const {
    voucherId = null,
    grnNo = null,
    grnDate = null,
    deliveryDate,
    mrn = null,
    line = null,
    loc,
    item = null,
    stockItemId = null,
    description,
    receivedPartNo = null,
    qty,
    unit = 'nos',
    unitPrice = null,
    supplier = null,
    poNo = null,
    invoiceNo = null,
    invoiceDate = null,
    deliveryNoteNo = null,
    binCardPage = null,
    source = null,
    projectSite = null,
    preparedBy = null,
    preparedSig = null,
    preparedAt = null,
    chainNo = null,
    category = null,
    qtyExpected = 0,
    qtyShort = null,
    discrepancyReason = null,
    attachments = null,
    mappingStatus = null,
  } = spec;

  const { legacyStore, move } = sa();
  const { document, saveBatchGrnAttachmentsPg } = deps;
  const legStore = await legacyStore(repo, loc);

  const stockItem = await resolveOrProvisionStockItem(repo, req, {
    stockItemId,
    storeItem: item,
    mrnLine: line,
    description,
    partNumber: receivedPartNo || line?.part_number || item?.part_number,
    category: category || line?.category || item?.category,
    unit,
    unitPrice,
    mappingStatus,
  });

  const resolvedStockId = stockItem ? Number(stockItem.id) : (idOf(stockItemId) || idOf(line?.stock_item_id) || null);
  const resolvedPartNo = stockItem?.part_number || clean(receivedPartNo) || clean(line?.part_number) || clean(item?.part_number) || null;
  const resolvedMappingStatus = mappingStatus
    || (resolvedStockId ? 'MAPPED' : (line?.mapping_status || null));

  const id = await repo.insert(
    `INSERT INTO grn (
       status, voucher_id, grn_no, grn_date, mrn_id, mrn_line_id, store_item_id,
       stock_item_id, part_number, mapping_status,
       description, received_part_no, qty, unit, unit_price, supplier, po_no,
       invoice_no, invoice_date, delivery_note_no, delivery_date, bin_card_page,
       purchase_source, purchase_source_norm, project_site,
       prepared_by, prepared_sig, prepared_at, chain_no, store_id, physical_store_id
     )
     VALUES (
       'pending_approval', ?, ?, ?, ?, ?, ?,
       ?, ?, ?,
       ?, ?, ?, ?, ?, ?, ?,
       ?, ?, ?, ?, ?,
       ?, ?, ?,
       ?, ?, ?, ?, ?, ?
     )`,
    voucherId, grnNo, grnDate, mrn?.id || null, line?.id || null, item?.id || null,
    resolvedStockId, resolvedPartNo, resolvedMappingStatus,
    description, receivedPartNo, qty, unit, unitPrice, supplier, poNo,
    invoiceNo, invoiceDate, deliveryNoteNo, deliveryDate, binCardPage,
    source, source, projectSite,
    preparedBy, preparedSig, preparedAt, chainNo || mrn?.chain_no || null, legStore, loc.id
  );

  if (line) {
    await repo.run(
      `UPDATE mrn_lines
          SET qty_received = COALESCE(qty_received, 0) + ?,
              stock_item_id = COALESCE(stock_item_id, ?)
        WHERE id = ?`,
      qty, resolvedStockId, line.id
    );
    await repo.run(
      `UPDATE mrn
          SET status = CASE WHEN EXISTS (
            SELECT 1 FROM mrn_lines WHERE mrn_id = ? AND COALESCE(qty_received, 0) < qty AND NOT COALESCE(is_cancelled, FALSE)
          ) THEN 'partially_received' ELSE 'received' END
        WHERE id = ? AND status <> 'closed'`,
      mrn.id, mrn.id
    );
    const expected = Number(qtyExpected || 0);
    const shortVal = qtyShort != null ? Number(qtyShort) : Math.max(0, expected - qty);
    if (shortVal > 0) {
      await repo.run(
        `INSERT INTO delivery_discrepancies
           (chain_no, mrn_id, mrn_line_id, grn_id, item_description, qty_expected, qty_received, qty_short, reason, reported_by_user)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        mrn.chain_no, mrn.id, line.id, id, description,
        expected || qty + shortVal, qty, shortVal,
        clean(discrepancyReason) || 'Short delivery on receipt',
        req.user.id
      );
    }
  }

  if (Array.isArray(attachments) && attachments.length && saveBatchGrnAttachmentsPg) {
    await saveBatchGrnAttachmentsPg(repo, req, [id], attachments, 'invoice');
  }

  // Canonical Ledger Write (PostgreSQL — atomic inside caller transaction)
  if (isPgRepo(repo) && stockItem) {
    const isCwSchema = !repo.schema || String(repo.schema).toLowerCase() === 'cw';
    await StockLedgerService.postMovement(repo.coreDb(), {
      storeLocationId: loc.id,
      stockItemId: Number(stockItem.id),
      txnType: 'GRN_IN',
      qtyDelta: qty,
      unitCost: unitPrice != null ? Number(unitPrice) : 0,
      workshopId: legStore || null,
      refType: 'grn',
      refId: id,
      refNo: grnNo || mrn?.mrn_no || `GRN-${id}`,
      sourceTable: isCwSchema ? 'grn' : `${repo.schema}.grn`,
      sourceId: id,
      jobId: mrn?.job_id || null,
      assetId: mrn?.asset_id || null,
      notes: supplier ? `GRN from ${supplier}` : 'Goods received into store',
      idempotencyKey: `grn:${repo.schema}:${id}`,
      actor: req.user,
    });
  }

  // Legacy Shadow Mirror (same transaction — keeps legacy reads 100% in sync while USE_CANONICAL_VALUATION=false)
  await move(repo, identity(item, description, line?.category || category), loc, {
    kind: 'in',
    qty,
    price: unitPrice,
    date: deliveryDate,
    source: 'grn',
    id,
    ref: grnNo || mrn?.mrn_no,
    asset: mrn?.asset_id || null,
    job: mrn?.job_id || null,
    line: line?.id || null,
  });

  const receipt = await document(repo, 'grn', id, access);
  if (unitPrice != null) {
    // GRN_IN already blended incoming unitPrice into Moving WAC; skip redundant COST_REVALUATION on initial receipt
    await PricingService.cascadeGrnPrice(repo, receipt, unitPrice, { req, skipRevaluation: true });
  }

  return receipt;
}

/**
 * Path 1: Single GRN receipt (`POST /api/stores/grn`).
 */
async function receiveSingleGrn(repo, req, access, deps) {
  const { itemById } = sa();
  const { requestLink, storeFor } = deps;
  const b = req.body || {};
  const qty = positiveQty(b.qty);
  const amount = price(b.unit_price);
  const rawSource = clean(b.purchase_source);
  const source = rawSource === 'local' ? 'local_purchase' : rawSource;
  if (source && !PURCHASE_SOURCES.includes(source)) fail(400, 'Invalid purchase_source');

  const link = await requestLink(repo, access, b.mrn_id, b.mrn_line_id);
  const check = await validateMrnLinkForReceipt(repo, req, link.mrn, link.line, qty);
  if (!check.ok) fail(check.status, check.reason);
  const mrn = check.mrn || link.mrn;
  const line = check.line || link.line;

  const loc = await storeFor(
    repo, req, access,
    idOf(b.physical_store_id || b.store_location_id) || line?.target_store_location_id || mrn?.target_store_location_id,
    'receive'
  );
  const item = await itemById(repo, b.store_item_id || line?.store_item_id);
  const description = clean(b.description) || line?.description || item?.name;
  if (!description) fail(400, 'A receipt needs a description');
  const date = b.delivery_date || b.received_date || day();
  const preparedBy = clean(b.prepared_by) || req.user?.fullName || req.user?.username || null;

  const receipt = await persistGrnLine(repo, req, access, {
    grnNo: clean(b.grn_no),
    grnDate: b.grn_date || null,
    deliveryDate: date,
    mrn,
    line,
    loc,
    item,
    stockItemId: b.stock_item_id,
    description,
    receivedPartNo: clean(b.received_part_no),
    qty,
    unit: clean(b.unit) || line?.unit || item?.unit || 'nos',
    unitPrice: amount,
    supplier: clean(b.supplier),
    poNo: clean(b.po_no),
    invoiceNo: clean(b.invoice_no),
    invoiceDate: b.invoice_date || null,
    deliveryNoteNo: clean(b.delivery_note_no),
    source,
    preparedBy,
    chainNo: clean(b.chain_no) || mrn?.chain_no || null,
    category: clean(b.category),
    qtyExpected: b.qty_expected,
    qtyShort: b.qty_short !== undefined ? b.qty_short : null,
    discrepancyReason: b.discrepancy_reason || b.reason,
    attachments: b.attachments,
    mappingStatus: clean(b.mapping_status),
  }, deps);

  await repo.audit(req.user, 'grn', receipt.id, 'create', {
    physical_store_id: loc.id,
    stock_item_id: receipt.stock_item_id || null,
    attachments_count: Array.isArray(b.attachments) ? b.attachments.length : 0,
  });
  return receipt;
}

/**
 * Path 2: Multi-line GRN Voucher (`POST /api/stores/grn-vouchers`).
 */
async function createGrnVoucher(repo, req, access, deps) {
  const { itemById, signer } = sa();
  const { requestLink, storeFor, nextNo, saveBatchGrnAttachmentsPg } = deps;
  const b = req.body || {};
  const grnNo = clean(b.grn_no) || await nextNo(repo, 'grn_vouchers', 'grn_no', 'GRN-');
  const receivedDate = /^\d{4}-\d{2}-\d{2}$/.test(String(b.received_date || '')) ? String(b.received_date) : day();
  const supplier = clean(b.supplier);
  const projectSite = clean(b.project_site) || 'Central Workshop';
  const poNo = clean(b.po_no);
  const invoiceNo = clean(b.invoice_no);
  const deliveryNoteNo = clean(b.delivery_note_no);
  const binCardPage = clean(b.bin_card_page);
  const actor = await signer(repo, req.user);
  const preparedBy = clean(b.prepared_by) || actor.name;
  const preparedSig = clean(b.prepared_sig) || actor.signature;
  const preparedDesig = clean(b.prepared_designation) || 'Receiving Storekeeper';
  const grnIds = Array.isArray(b.grn_ids) ? b.grn_ids.map(idOf).filter(Boolean) : [];
  const lines = Array.isArray(b.lines) ? b.lines : [];
  const loc = await storeFor(repo, req, access, idOf(b.physical_store_id || b.store_location_id), 'receive');

  let chainNo = clean(b.chain_no);
  if (!chainNo) {
    for (const l of lines) {
      if (idOf(l.mrn_id)) {
        const m = await repo.get('SELECT chain_no FROM mrn WHERE id = ?', idOf(l.mrn_id));
        if (m && m.chain_no) { chainNo = m.chain_no; break; }
      }
      if (idOf(l.mrn_line_id)) {
        const ml = await repo.get('SELECT m.chain_no FROM mrn_lines ml JOIN mrn m ON m.id = ml.mrn_id WHERE ml.id = ?', idOf(l.mrn_line_id));
        if (ml && ml.chain_no) { chainNo = ml.chain_no; break; }
      }
    }
  }

  const nowIso = new Date().toISOString();
  const voucherId = await repo.insert(
    `INSERT INTO grn_vouchers
       (grn_no, received_date, supplier, project_site, po_no, invoice_no, delivery_note_no, bin_card_page,
        prepared_by, prepared_sig, prepared_at, prepared_designation, status, chain_no, physical_store_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_approval', ?, ?)`,
    grnNo, receivedDate, supplier, projectSite, poNo, invoiceNo, deliveryNoteNo, binCardPage,
    preparedBy, preparedSig, nowIso, preparedDesig, chainNo, loc.id
  );

  await repo.run(
    `INSERT INTO grn_approvals (voucher_id, stage, role, approver_id, signed_name, signature, decision, reason)
     VALUES (?, 'prepare', 'storekeeper', ?, ?, ?, 'approved', 'Goods received, counted and inspected')`,
    voucherId, req.user.id, preparedBy, preparedSig
  );

  const createdIds = [];
  for (const ln of lines) {
    const qty = Number(ln.qty || 0);
    if (!(qty > 0)) continue;
    const link = await requestLink(repo, access, ln.mrn_id, ln.mrn_line_id);
    const check = await validateMrnLinkForReceipt(repo, req, link.mrn, link.line, qty);
    if (!check.ok) fail(check.status, check.reason);
    const mrn = check.mrn || link.mrn;
    const line = check.line || link.line;

    const item = await itemById(repo, ln.store_item_id || line?.store_item_id);
    const desc = clean(ln.description) || line?.description || item?.name;
    if (!desc) continue;
    const unitPrice = price(ln.unit_price !== '' && ln.unit_price != null ? ln.unit_price : null);
    const rawSource = clean(ln.purchase_source || b.purchase_source);
    const source = rawSource === 'local' ? 'local_purchase' : rawSource;
    if (source && !PURCHASE_SOURCES.includes(source)) fail(400, 'Invalid purchase_source');

    const lineLoc = idOf(ln.physical_store_id || ln.store_location_id)
      ? await storeFor(repo, req, access, idOf(ln.physical_store_id || ln.store_location_id), 'receive')
      : loc;

    const saved = await persistGrnLine(repo, req, access, {
      voucherId,
      grnNo,
      grnDate: receivedDate,
      deliveryDate: receivedDate,
      mrn,
      line,
      loc: lineLoc,
      item,
      stockItemId: ln.stock_item_id,
      description: desc,
      receivedPartNo: clean(ln.received_part_no),
      qty,
      unit: clean(ln.unit) || line?.unit || item?.unit || 'nos',
      unitPrice,
      supplier: clean(ln.supplier) || supplier,
      poNo,
      invoiceNo: clean(ln.invoice_no) || invoiceNo,
      invoiceDate: ln.invoice_date || b.invoice_date || null,
      deliveryNoteNo,
      binCardPage,
      source,
      projectSite,
      preparedBy,
      preparedSig,
      preparedAt: nowIso,
      chainNo: chainNo || mrn?.chain_no || null,
      category: clean(ln.category),
      mappingStatus: clean(ln.mapping_status),
    }, deps);
    createdIds.push(saved.id);
  }

  for (const gid of grnIds) {
    await repo.run('UPDATE grn SET voucher_id = ?, grn_no = COALESCE(grn_no, ?) WHERE id = ?', voucherId, grnNo, gid);
  }

  const allAffected = createdIds.concat(grnIds);
  if (allAffected.length && Array.isArray(b.attachments) && b.attachments.length && saveBatchGrnAttachmentsPg) {
    await saveBatchGrnAttachmentsPg(repo, req, allAffected, b.attachments, 'invoice');
  }

  await repo.audit(req.user, 'grn_voucher', voucherId, 'create', {
    grn_no: grnNo,
    lines: allAffected.length,
    attachments_count: Array.isArray(b.attachments) ? b.attachments.length : 0,
  });
  const voucher = await repo.get('SELECT * FROM grn_vouchers WHERE id = ?', voucherId);
  return { ...voucher, id: voucherId, grn_no: grnNo, created_grn_ids: createdIds };
}

/**
 * Path 3: Bulk MRN Receive (`POST /api/stores/grn/bulk-receive`).
 * Preserves `{ ok, received, count, mrns, created, skipped }` partial-skip response contract.
 */
async function bulkReceiveGrn(repo, req, access, deps) {
  const { itemById } = sa();
  const { requestLink, storeFor, nextNo } = deps;
  const b = req.body || {};
  const rows = Array.isArray(b.rows) ? b.rows : [];
  if (!rows.length) fail(400, 'Nothing to receive');

  const bulkLocId = idOf(b.physical_store_id || b.store_location_id);
  const createdIds = [];
  const mrnIds = new Set();
  const skipped = [];

  for (const r of rows) {
    const lineId = idOf(r.mrn_line_id);
    const qty = Number(r.qty || 0);
    if (!lineId || !(qty > 0)) continue;

    const link = await requestLink(repo, access, r.mrn_id, lineId);
    if (!link.line) {
      skipped.push({ mrn_line_id: lineId, reason: `Line #${lineId} not found` });
      continue;
    }

    const check = await validateMrnLinkForReceipt(repo, req, link.mrn, link.line, qty);
    if (!check.ok) {
      skipped.push({ mrn_line_id: lineId, reason: check.reason });
      continue;
    }
    const mrn = check.mrn || link.mrn;
    const line = check.line || link.line;

    const rawSource = clean(r.purchase_source || b.purchase_source || line.purchase_source);
    const source = rawSource === 'local' ? 'local_purchase' : rawSource;
    if (source && !PURCHASE_SOURCES.includes(source)) {
      skipped.push({ mrn_line_id: lineId, reason: 'Invalid purchase_source' });
      continue;
    }

    const rowLoc = await storeFor(
      repo, req, access,
      idOf(r.physical_store_id || r.store_location_id) || bulkLocId || line.target_store_location_id || mrn.target_store_location_id,
      'receive'
    );
    const item = await itemById(repo, r.store_item_id || line.store_item_id);
    const desc = clean(r.description) || line.description || item?.name;
    const unitPrice = price(r.unit_price !== '' && r.unit_price != null ? r.unit_price : null);
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(r.delivery_date || b.delivery_date || ''))
      ? String(r.delivery_date || b.delivery_date)
      : day();
    const grnDate = /^\d{4}-\d{2}-\d{2}$/.test(String(r.grn_date || b.grn_date || ''))
      ? String(r.grn_date || b.grn_date)
      : date;
    const grnNo = clean(r.grn_no || b.grn_no) || await nextNo(repo, 'grn', 'grn_no', 'GRN-');
    const preparedBy = clean(r.prepared_by || b.prepared_by) || req.user?.fullName || req.user?.username || null;

    const saved = await persistGrnLine(repo, req, access, {
      grnNo,
      grnDate,
      deliveryDate: date,
      mrn,
      line,
      loc: rowLoc,
      item,
      stockItemId: r.stock_item_id,
      description: desc,
      receivedPartNo: clean(r.received_part_no),
      qty,
      unit: clean(r.unit) || line.unit || item?.unit || 'nos',
      unitPrice,
      supplier: clean(r.supplier || b.supplier),
      invoiceNo: clean(r.invoice_no || b.invoice_no),
      invoiceDate: r.invoice_date || b.invoice_date || null,
      source,
      preparedBy,
      chainNo: mrn.chain_no || null,
      category: line.category,
      attachments: r.attachments,
      mappingStatus: clean(r.mapping_status),
    }, deps);

    createdIds.push(saved.id);
    mrnIds.add(Number(mrn.id));
  }

  if (createdIds.length) {
    await repo.audit(req.user, 'grn', null, 'bulk_receive', { count: createdIds.length, mrns: [...mrnIds] });
  }
  return {
    ok: true,
    received: createdIds.length,
    count: createdIds.length,
    mrns: mrnIds.size,
    created: createdIds,
    skipped,
  };
}

/**
 * Shared atomic GRN-line reversal on reject (canonical StockLedgerService + legacy mirror).
 */
async function reverseGrnLinesOnReject(repo, req, grnRows, reason) {
  const active = grnRows.filter((g) => g && g.status !== 'rejected');
  if (!active.length) fail(409, 'GRN is already rejected');

  for (const g of active) {
    const issRow = await repo.get(
      `SELECT COALESCE(SUM(i.qty), 0)::double precision AS issued_qty,
              COALESCE((
                SELECT SUM(r.qty) FROM issue_returns r
                  JOIN issues ir ON ir.id = r.issue_id
                 WHERE ir.grn_id = ? AND NOT COALESCE(ir.voided, FALSE)
              ), 0)::double precision AS returned_qty
         FROM issues i
        WHERE i.grn_id = ? AND NOT COALESCE(i.voided, FALSE)`,
      g.id, g.id
    );
    const netIssued = Number(issRow?.issued_qty || 0) - Number(issRow?.returned_qty || 0);
    if (netIssued > 0.0001) {
      fail(409, `Cannot reject GRN #${g.grn_no || g.id}: ${netIssued} unit(s) have already been issued; return or reject the MIN first.`);
    }
  }

  const todayStr = day();
  const touchedMrnIds = new Set();
  const affectedJobIds = new Set();

  for (const g of active) {
    await repo.run("UPDATE grn SET status = 'rejected', rejection_reason = ? WHERE id = ?", reason, g.id);

    // Canonical single-use ledger reversal on PG (when original GRN_IN transaction exists)
    if (isPgRepo(repo) && typeof repo.coreDb === 'function') {
      const core = repo.coreDb();
      const isCwSchema = !repo.schema || String(repo.schema).toLowerCase() === 'cw';
      const grnSrcTable = isCwSchema ? 'grn' : `${repo.schema}.grn`;
      const origTxn = await core.get(
        `SELECT id FROM core.stock_transactions
          WHERE idempotency_key = ?
             OR (source_table = ? AND source_id = ? AND txn_type = 'GRN_IN')
          ORDER BY id ASC LIMIT 1`,
        [`grn:${repo.schema}:${g.id}`, grnSrcTable, Number(g.id)]
      );
      if (origTxn) {
        await StockLedgerService.reverseTransaction(core, Number(origTxn.id), {
          reason,
          actor: req && req.user,
          idempotencyKey: `grn_reject:${repo.schema}:${g.id}`,
        });
      }
    }

    // Legacy shadow reversal in stock_moves
    const origMoves = await repo.all(
      "SELECT * FROM stock_moves WHERE source_table = 'grn' AND source_id = ? AND kind = 'in' ORDER BY id",
      g.id
    );
    for (const m of origMoves) {
      const revQty = Math.abs(Number(m.qty || 0));
      if (!(revQty > 0)) continue;
      await repo.run(
        `INSERT INTO stock_moves
           (section, item_key, item_name, store_item_id, kind, qty, unit_price,
            txn_date, source_table, source_id, counts, store_id, physical_store_id,
            ref, note, asset_id, job_id, mrn_line_id, grn_id)
         VALUES (?, ?, ?, ?, 'adjust', ?, ?, ?, 'grn_reject', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        m.section, m.item_key, m.item_name, m.store_item_id || null, -revQty, m.unit_price ?? null,
        todayStr, g.id, m.counts != null ? m.counts : 1, m.store_id || null, m.physical_store_id || null,
        `REJECT ${g.grn_no || g.id}`, reason, m.asset_id || null, m.job_id || null, m.mrn_line_id || null, g.id
      );
    }

    if (g.mrn_line_id) {
      await repo.run(
        'UPDATE mrn_lines SET qty_received = GREATEST(0, COALESCE(qty_received, 0) - ?) WHERE id = ?',
        Number(g.qty || 0), g.mrn_line_id
      );
    }
    if (g.mrn_id) touchedMrnIds.add(Number(g.mrn_id));

    const delParts = await repo.all(
      "DELETE FROM job_parts WHERE source_type = 'grn' AND source_id = ? RETURNING job_id",
      g.id
    );
    for (const dp of delParts) if (dp.job_id) affectedJobIds.add(Number(dp.job_id));
  }

  for (const mrnId of touchedMrnIds) {
    await repo.run(
      `UPDATE mrn
          SET status = CASE
            WHEN NOT EXISTS (
              SELECT 1 FROM mrn_lines WHERE mrn_id = ? AND COALESCE(qty_received, 0) > 0 AND NOT COALESCE(is_cancelled, FALSE)
            ) THEN 'open'
            WHEN EXISTS (
              SELECT 1 FROM mrn_lines WHERE mrn_id = ? AND COALESCE(qty_received, 0) < qty AND NOT COALESCE(is_cancelled, FALSE)
            ) THEN 'partially_received'
            ELSE 'received'
          END
        WHERE id = ? AND status <> 'closed'`,
      mrnId, mrnId, mrnId
    );
  }
  if (affectedJobIds.size) await sa().refreshCosts(repo, [...affectedJobIds], []);
  return active.length;
}

async function approveGrnVoucher(repo, req, access, voucherIdOrNo, deps) {
  const { signer, noSelf } = sa();
  const { assertNotSelfLabel, saveBatchGrnAttachmentsPg, enforceGrnDocOrOverride } = deps;
  const raw = String(voucherIdOrNo || '');
  const id = idOf(raw) || -1;
  const v = await repo.get('SELECT * FROM grn_vouchers WHERE id = ? OR grn_no = ? LIMIT 1', id, raw);
  if (!v) fail(404, 'GRN voucher not found');
  if (v.physical_store_id && !access.global && !access.can(Number(v.physical_store_id), 'view')) {
    fail(403, 'Tenancy boundary violation: document belongs to another store');
  }
  if (v.status === 'approved') fail(409, 'Already approved');
  const actor = await signer(repo, req.user, 'stores.grn.approve', req.body?.stand_in_for);
  const prepRow = await repo.get("SELECT approver_id FROM grn_approvals WHERE voucher_id = ? AND stage = 'prepare' ORDER BY id ASC LIMIT 1", v.id);
  let preparerId = prepRow?.approver_id ? Number(prepRow.approver_id) : null;
  if (!preparerId) {
    const auditRow = await repo.get("SELECT user_id FROM audit_log WHERE entity = 'grn_voucher' AND entity_id = ? AND action = 'create' ORDER BY id ASC LIMIT 1", v.id);
    if (auditRow?.user_id) preparerId = Number(auditRow.user_id);
  }
  if (preparerId) noSelf(req.user, preparerId, actor, 'approve');
  else assertNotSelfLabel(req.user, actor, v.prepared_by, 'approve');

  const vLines = await repo.all("SELECT id FROM grn WHERE voucher_id = ? OR (grn_no IS NOT NULL AND grn_no <> '' AND grn_no = ?)", v.id, v.grn_no || '');
  const vGrnIds = vLines.map((l) => Number(l.id)).filter(Boolean);
  if (Array.isArray(req.body?.attachments) && req.body.attachments.length && vGrnIds.length && saveBatchGrnAttachmentsPg) {
    await saveBatchGrnAttachmentsPg(repo, req, vGrnIds, req.body.attachments, 'invoice');
  }
  if (vGrnIds.length && enforceGrnDocOrOverride) {
    await enforceGrnDocOrOverride(repo, req, vGrnIds, {
      entity: 'grn_voucher',
      entityId: v.id,
      action: 'override_missing_doc',
      verb: 'approving',
      after: { grn_no: v.grn_no, voucher_id: v.id },
    });
  }
  const sig = clean(req.body?.signature) || actor.signature;
  const desig = clean(req.body?.approved_designation) || 'Store In-Charge';
  await repo.run(
    `UPDATE grn_vouchers SET status = 'approved', approved_by = ?, approved_sig = ?, approved_at = NOW(), approved_designation = ? WHERE id = ?`,
    actor.name, sig, desig, v.id
  );
  await repo.run(
    `UPDATE grn SET status = 'approved', approved_by = ?, approved_sig = ?, approved_at = NOW()
      WHERE voucher_id = ? OR (grn_no IS NOT NULL AND grn_no <> '' AND grn_no = ?)`,
    actor.name, sig, v.id, v.grn_no || ''
  );
  await repo.run(
    `INSERT INTO grn_approvals (voucher_id, stage, role, approver_id, signed_name, signature, decision, reason)
     VALUES (?, 'approve', 'manager', ?, ?, ?, 'approved', ?)`,
    v.id, req.user.id, actor.name, sig, clean(req.body?.reason)
  );
  await repo.audit(req.user, 'grn_voucher', v.id, 'approve', { approved_by: actor.name });
  return repo.get('SELECT * FROM grn_vouchers WHERE id = ?', v.id);
}

async function rejectGrnVoucher(repo, req, access, voucherIdOrNo) {
  const { signer } = sa();
  const raw = String(voucherIdOrNo || '');
  const id = idOf(raw) || -1;
  const v = await repo.get('SELECT * FROM grn_vouchers WHERE id = ? OR grn_no = ? LIMIT 1', id, raw);
  if (!v) fail(404, 'GRN voucher not found');
  if (v.physical_store_id && !access.global && !access.can(Number(v.physical_store_id), 'view')) {
    fail(403, 'Tenancy boundary violation: document belongs to another store');
  }
  if (v.status === 'rejected') fail(409, 'GRN voucher is already rejected');
  const reason = clean(req.body?.reason);
  if (!reason) fail(400, 'A reason is required to reject');
  const actor = await signer(repo, req.user);
  const vLines = await repo.all(
    "SELECT * FROM grn WHERE voucher_id = ? OR (grn_no IS NOT NULL AND grn_no <> '' AND grn_no = ?) ORDER BY id",
    v.id, v.grn_no || ''
  );
  const reversedCount = vLines.length ? await reverseGrnLinesOnReject(repo, req, vLines, reason) : 0;
  await repo.run(`UPDATE grn_vouchers SET status = 'rejected', rejection_reason = ? WHERE id = ?`, reason, v.id);
  await repo.run(
    `INSERT INTO grn_approvals (voucher_id, stage, role, approver_id, signed_name, signature, decision, reason)
     VALUES (?, 'approve', 'manager', ?, ?, ?, 'rejected', ?)`,
    v.id, req.user.id, actor.name, clean(req.body?.signature) || actor.signature, reason
  );
  await repo.audit(req.user, 'grn_voucher', v.id, 'reject', { reason, reversed_lines: reversedCount });
  return repo.get('SELECT * FROM grn_vouchers WHERE id = ?', v.id);
}

async function approveGrn(repo, req, access, grnIdOrNo, deps) {
  const { signer, noSelf } = sa();
  const { document, assertNotSelfLabel, saveBatchGrnAttachmentsPg, enforceGrnDocOrOverride } = deps;
  const g = await document(repo, 'grn', grnIdOrNo, access);
  const actor = await signer(repo, req.user, 'stores.grn.approve', req.body?.stand_in_for);
  let preparerId = null;
  if (g.voucher_id) {
    const prepRow = await repo.get("SELECT approver_id FROM grn_approvals WHERE voucher_id = ? AND stage = 'prepare' ORDER BY id ASC LIMIT 1", g.voucher_id);
    if (prepRow?.approver_id) preparerId = Number(prepRow.approver_id);
  }
  if (!preparerId) {
    const auditRow = await repo.get("SELECT user_id FROM audit_log WHERE entity = 'grn' AND entity_id = ? AND action = 'create' ORDER BY id ASC LIMIT 1", g.id);
    if (auditRow?.user_id) preparerId = Number(auditRow.user_id);
  }
  if (preparerId) noSelf(req.user, preparerId, actor, 'approve');
  else assertNotSelfLabel(req.user, actor, g.prepared_by, 'approve');

  if (Array.isArray(req.body?.attachments) && req.body.attachments.length && saveBatchGrnAttachmentsPg) {
    await saveBatchGrnAttachmentsPg(repo, req, [g.id], req.body.attachments, 'invoice');
  }
  if (enforceGrnDocOrOverride) {
    await enforceGrnDocOrOverride(repo, req, [g.id], {
      entity: 'grn',
      entityId: g.id,
      action: 'override_missing_doc',
      verb: 'approving',
      after: { grn_no: g.grn_no, id: g.id },
    });
  }
  const sig = clean(req.body?.signature) || actor.signature;
  await repo.run(`UPDATE grn SET status = 'approved', approved_by = ?, approved_sig = ?, approved_at = NOW() WHERE id = ?`, actor.name, sig, g.id);
  if (g.voucher_id) {
    await repo.run(`UPDATE grn_vouchers SET status = 'approved', approved_by = ?, approved_sig = ?, approved_at = NOW() WHERE id = ?`, actor.name, sig, g.voucher_id);
    await repo.run(
      `INSERT INTO grn_approvals (voucher_id, stage, role, approver_id, signed_name, signature, decision, reason)
       VALUES (?, 'approve', 'manager', ?, ?, ?, 'approved', ?)`,
      g.voucher_id, req.user.id, actor.name, sig, clean(req.body?.reason)
    );
  }
  await repo.audit(req.user, 'grn', g.id, 'approve', { approved_by: actor.name });
  return document(repo, 'grn', g.id, access);
}

async function rejectGrn(repo, req, access, grnIdOrNo, deps) {
  const { signer } = sa();
  const { document } = deps;
  const g = await document(repo, 'grn', grnIdOrNo, access);
  if (g.status === 'rejected') fail(409, 'GRN is already rejected');
  const reason = clean(req.body?.reason);
  if (!reason) fail(400, 'A reason is required to reject');
  const actor = await signer(repo, req.user);
  await reverseGrnLinesOnReject(repo, req, [g], reason);
  if (g.voucher_id) {
    const remaining = await repo.get(
      "SELECT COUNT(*)::int AS c FROM grn WHERE voucher_id = ? AND COALESCE(status, 'pending_approval') <> 'rejected'",
      g.voucher_id
    );
    if (Number(remaining?.c || 0) === 0) {
      await repo.run(`UPDATE grn_vouchers SET status = 'rejected', rejection_reason = ? WHERE id = ?`, reason, g.voucher_id);
      await repo.run(
        `INSERT INTO grn_approvals (voucher_id, stage, role, approver_id, signed_name, signature, decision, reason)
         VALUES (?, 'approve', 'manager', ?, ?, ?, 'rejected', ?)`,
        g.voucher_id, req.user.id, actor.name, clean(req.body?.signature) || actor.signature, reason
      );
    }
  }
  await repo.audit(req.user, 'grn', g.id, 'reject', { reason, qty_reversed: Number(g.qty || 0) });
  return document(repo, 'grn', g.id, access);
}

module.exports = {
  PURCHASE_SOURCES,
  resolveOrProvisionStockItem,
  validateMrnLinkForReceipt,
  receiveSingleGrn,
  createGrnVoucher,
  bulkReceiveGrn,
  approveGrnVoucher,
  rejectGrnVoucher,
  approveGrn,
  rejectGrn,
  reverseGrnLinesOnReject,
};
