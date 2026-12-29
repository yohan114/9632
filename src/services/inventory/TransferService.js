'use strict';

/**
 * Canonical Material Transfer Note (MTN) Service (PostgreSQL 16+ — Phase 2B).
 *
 * Single authoritative write path for all inter-store & cross-workshop transfers:
 *  - POST /api/stores/mtn, POST /api/stores/rebalance/create-mtn
 *  - PATCH /api/stores/mtn/:id, POST /mtn/:id/lines, PATCH/DELETE /mtn/line/:id
 *  - POST /api/stores/mtn/:id/{approve,reject,dispatch,receive,accept,sign}
 *
 * Guarantees:
 *  - Strict state machine enforced under `SELECT ... FOR UPDATE` row locks on PG:
 *      draft / pending_approval -> approved -> dispatched -> received -> accepted
 *      (reject allowed only before dispatch: draft / pending_approval / approved)
 *  - `dispatch` posts canonical `TRANSFER_OUT` via `StockLedgerService` (recording exact
 *    dispatched `wac_before` into `mtn_lines.value` and mirroring legacy `stock_moves`).
 *  - `receive` / `accept` supports short-delivery quantities (`0 <= received_qty <= dispatched`),
 *    crediting ONLY `received_qty` via `StockLedgerService` (`TRANSFER_IN`) at the paired
 *    `TRANSFER_OUT`'s exact `stock_item_id` and `wac_before` (including cross-workshop `cw` <-> `mtr`),
 *    skipping `postMovement()` cleanly when `received_qty === 0`, recording `qty_received`/`qty_short`
 *    on `mtn_lines`, and inserting `delivery_discrepancies` whenever `qty_short > 0`.
 *  - Full-receipt transfers preserve `Rs 0.00` net valuation across origin + destination stores.
 */

const sa = () => require('../../lib/storesAsync');
const { fail, clean, day, idOf, identity } = require('../../lib/storesAsync');
const StockLedgerService = require('./StockLedgerService');
const GrnService = require('./GrnService');
const IssueService = require('./IssueService');

const isPgRepo = (repo) => Boolean(repo && repo.client === 'postgres' && typeof repo.coreDb === 'function');
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const r3 = (v) => Math.round((Number(v) || 0) * 1000) / 1000;

function positiveQty(value) {
  const qty = Number(value);
  if (!Number.isFinite(qty) || qty <= 0 || qty < 0.000001) fail(400, 'Quantity must be more than zero');
  return qty;
}

/**
 * Lock an MTN header row `FOR UPDATE` on PG after access-checked resolution via `document()`.
 */
async function lockMtnHeader(repo, idOrNo, access, document) {
  const found = await document(repo, 'mtn', idOrNo, access);
  if (!isPgRepo(repo)) return found;
  const locked = await repo.get('SELECT * FROM mtn WHERE id = ? FOR UPDATE', found.id);
  if (!locked) fail(404, 'MTN not found');
  return locked;
}

/**
 * Build map of per-line receipt overrides (`received_qty`, `discrepancy_reason`) from request body.
 */
function buildLineReceiptMap(body) {
  const byId = new Map();
  const byLineNo = new Map();
  const arr = Array.isArray(body?.lines) ? body.lines : (Array.isArray(body?.items) ? body.items : []);
  for (const row of arr) {
    if (!row || typeof row !== 'object') continue;
    const lid = idOf(row.mtn_line_id || row.line_id || row.id);
    const lno = idOf(row.line_no);
    if (lid) byId.set(lid, row);
    if (lno) byLineNo.set(lno, row);
  }
  return { byId, byLineNo };
}

/**
 * Look up paired `TRANSFER_OUT` transactions from `core.stock_transactions` for an MTN
 * (handles both same-workshop `MTN-0001` and cross-workshop mirrored `MTN-0001/CW`).
 */
async function loadPairedTransferOuts(core, mtn, lines) {
  const rawNo = clean(mtn.mtn_no) || '';
  const baseNo = rawNo.replace(/\/(CW|MTR)$/i, '');
  if (!baseNo) return { bySourceId: new Map(), ordered: [] };

  const fromStoreId = idOf(mtn.from_store_location_id) || idOf(lines[0]?.from_store_location_id);
  const rows = fromStoreId
    ? await core.all(
        `SELECT id, stock_item_id, store_id, source_id,
                ABS(qty_delta)::double precision AS qty,
                wac_before::double precision AS wac_before,
                unit_cost::double precision AS unit_cost
           FROM core.stock_transactions
          WHERE txn_type = 'TRANSFER_OUT'
            AND ref_type = 'mtn'
            AND ref_no = ?
            AND store_id = ?
          ORDER BY id ASC`,
        [baseNo, fromStoreId]
      )
    : await core.all(
        `SELECT id, stock_item_id, store_id, source_id,
                ABS(qty_delta)::double precision AS qty,
                wac_before::double precision AS wac_before,
                unit_cost::double precision AS unit_cost
           FROM core.stock_transactions
          WHERE txn_type = 'TRANSFER_OUT'
            AND ref_type = 'mtn'
            AND ref_no = ?
          ORDER BY id ASC`,
        [baseNo]
      );

  const bySourceId = new Map();
  for (const r of rows) {
    if (r.source_id != null) bySourceId.set(Number(r.source_id), r);
  }
  return { bySourceId, ordered: rows };
}

// ===========================================================================
// CREATE / EDIT / LINES / SIGN
// ===========================================================================
async function createMtn(repo, req, access, deps) {
  const { workshopId, assetId, legacyStore, itemById, category } = sa();
  const { endpoint, requestLink, nextNo, mtnLines, document } = deps;
  const b = req.body || {};
  const lines = b.lines || b.items || (b.description != null || b.qty != null ? [b] : []);
  if (!Array.isArray(lines) || !lines.length) fail(400, 'A transfer needs at least one item');

  const from = await endpoint(repo, b, 'from');
  const to = await endpoint(repo, b, 'to');
  if (from && from.id === to?.id) fail(400, 'Origin and destination store locations cannot be the same');
  if (!access.global && !(from && access.can(from.id, 'dispatch')) && !(to && access.can(to.id, 'receive'))) {
    fail(403, 'Tenancy boundary violation: You must be assigned to either the origin or destination store location');
  }

  const ws = await workshopId(repo, req.user);
  const { mrn } = await requestLink(repo, access, b.mrn_id);
  const no = clean(b.mtn_no) || await nextNo(repo, 'mtn', 'mtn_no', 'MTN-');
  const id = await repo.insert(
    `INSERT INTO mtn (mtn_no, txn_date, from_location, to_location, from_asset_id, to_asset_id,
      from_place, to_place, transferred_by, received_by, reason, workshop_id, raised_by_user, mrn_id, chain_no,
      from_store_location_id, to_store_location_id, from_store_id, to_store_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    no, b.txn_date || day(), clean(b.from_location) || from?.name || null,
    clean(b.to_location) || to?.name || null, await assetId(repo, b, 'from'), await assetId(repo, b, 'to'),
    clean(b.from_place), clean(b.to_place), clean(b.transferred_by), clean(b.received_by), clean(b.reason),
    ws, req.user.id, mrn?.id || null, clean(b.chain_no) || mrn?.chain_no || null,
    from?.id || null, to?.id || null, from && await legacyStore(repo, from), to && await legacyStore(repo, to)
  );

  for (const [index, line] of lines.entries()) {
    const origin = await endpoint(repo, line, 'from') || from;
    const dest = await endpoint(repo, line, 'to') || to;
    if (origin && origin.id === dest?.id) fail(400, 'Origin and destination store locations cannot be the same');
    if (!access.global && !(origin && access.can(origin.id, 'dispatch')) && !(dest && access.can(dest.id, 'receive'))) {
      fail(403, 'Tenancy boundary violation: transfer line belongs to another store');
    }
    const item = await itemById(repo, line.store_item_id);
    const cat = await category(repo, line, item);
    const description = clean(line.description) || item?.name;
    if (!description) fail(400, 'A transfer line needs a description');
    const link = await requestLink(repo, access, mrn?.id, line.mrn_line_id);
    await repo.run(
      `INSERT INTO mtn_lines (mtn_id, line_no, store_item_id, description, qty, unit, category, category_id,
        from_store_location_id, to_store_location_id, from_store_id, to_store_id, from_location, to_location, reason, mrn_id, mrn_line_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, index + 1, item?.id || null, description, positiveQty(line.qty),
      clean(line.unit) || item?.unit || 'nos', cat.category, cat.category_id, origin?.id || null, dest?.id || null,
      origin && await legacyStore(repo, origin), dest && await legacyStore(repo, dest),
      clean(line.from_location), clean(line.to_location), clean(line.reason), link.mrn?.id || null, link.line?.id || null
    );
  }

  const saved = await mtnLines(repo, id);
  const first = saved[0];
  const categories = new Set(saved.map((line) => line.category).filter(Boolean));
  await repo.run(
    'UPDATE mtn SET description = ?, qty = ?, store_item_id = ?, category = ?, category_id = ? WHERE id = ?',
    saved.length === 1 ? first.description : `${first.description} + ${saved.length - 1} more`,
    saved.reduce((total, line) => total + Number(line.qty || 0), 0),
    saved.length === 1 ? first.store_item_id : null,
    categories.size > 1 ? 'Mixed' : [...categories][0] || null,
    saved.length === 1 ? first.category_id : null,
    id
  );
  await repo.audit(req.user, 'mtn', id, 'create', { mtn_no: no, items: saved.length });
  return { ...await document(repo, 'mtn', id, access), lines: saved };
}

async function createRebalanceMtn(repo, req, access, deps) {
  const { workshopId, legacyStore, itemById, category } = sa();
  const { endpoint, nextNo, refreshMtnHeader, document } = deps;
  const b = req.body || {};
  const lines = Array.isArray(b.lines) ? b.lines : (Array.isArray(b.items) ? b.items : []);
  if (!lines.length) fail(400, 'Select at least one rebalance item');
  const from = await endpoint(repo, b, 'from');
  const to = await endpoint(repo, b, 'to');
  if (from && to && from.id === to.id) fail(400, 'Origin and destination store locations cannot be the same');
  if (!access.global && !(from && access.can(from.id, 'dispatch')) && !(to && access.can(to.id, 'receive'))) {
    fail(403, 'Tenancy boundary violation: You must be assigned to either the origin or destination store location');
  }

  const ws = await workshopId(repo, req.user);
  const no = await nextNo(repo, 'mtn', 'mtn_no', 'MTN-');
  const id = await repo.insert(
    `INSERT INTO mtn (mtn_no, txn_date, from_location, to_location, reason, workshop_id, raised_by_user,
                      from_store_location_id, to_store_location_id, from_store_id, to_store_id, auto_generated)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, TRUE)`,
    no, day(), from?.name || clean(b.from_location) || null, to?.name || clean(b.to_location) || null,
    clean(b.reason) || 'Stock rebalance transfer', ws, req.user.id,
    from?.id || null, to?.id || null, from && await legacyStore(repo, from), to && await legacyStore(repo, to)
  );
  for (const [idx, ln] of lines.entries()) {
    const item = await itemById(repo, ln.store_item_id || ln.id);
    const desc = clean(ln.description || ln.name) || item?.name;
    if (!desc) continue;
    const cat = await category(repo, ln, item);
    await repo.run(
      `INSERT INTO mtn_lines (mtn_id, line_no, store_item_id, description, qty, unit, category, category_id,
                              from_store_location_id, to_store_location_id, from_store_id, to_store_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, idx + 1, item?.id || null, desc, positiveQty(ln.qty || ln.transfer_qty || 1), clean(ln.unit) || item?.unit || 'nos',
      cat.category, cat.category_id, from?.id || null, to?.id || null,
      from && await legacyStore(repo, from), to && await legacyStore(repo, to)
    );
  }
  const saved = await refreshMtnHeader(repo, id);
  await repo.audit(req.user, 'mtn', id, 'rebalance_create', { mtn_no: no, lines: saved.length });
  return { ...await document(repo, 'mtn', id, access), lines: saved };
}

async function editMtn(repo, req, access, idOrNo, deps) {
  const { legacyStore } = sa();
  const { endpoint, mtnLines, document } = deps;
  const mtn = await lockMtnHeader(repo, idOrNo, access, document);
  if (['dispatched', 'in_transit', 'received', 'accepted', 'rejected'].includes(mtn.status)) {
    fail(409, 'Cannot edit a transfer after dispatch or rejection');
  }
  const b = req.body || {};
  const from = (b.from_store_location_id !== undefined || b.from_store_id !== undefined) ? await endpoint(repo, b, 'from') : null;
  const to = (b.to_store_location_id !== undefined || b.to_store_id !== undefined) ? await endpoint(repo, b, 'to') : null;
  const sets = [];
  const params = [];
  if (b.txn_date !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(String(b.txn_date))) { sets.push('txn_date = ?'); params.push(b.txn_date); }
  if (b.from_location !== undefined) { sets.push('from_location = ?'); params.push(clean(b.from_location)); }
  if (b.to_location !== undefined) { sets.push('to_location = ?'); params.push(clean(b.to_location)); }
  if (b.from_place !== undefined) { sets.push('from_place = ?'); params.push(clean(b.from_place)); }
  if (b.to_place !== undefined) { sets.push('to_place = ?'); params.push(clean(b.to_place)); }
  if (b.transferred_by !== undefined) { sets.push('transferred_by = ?'); params.push(clean(b.transferred_by)); }
  if (b.received_by !== undefined) { sets.push('received_by = ?'); params.push(clean(b.received_by)); }
  if (b.reason !== undefined) { sets.push('reason = ?'); params.push(clean(b.reason)); }
  if (from) { sets.push('from_store_location_id = ?', 'from_store_id = ?'); params.push(from.id, await legacyStore(repo, from)); }
  if (to) { sets.push('to_store_location_id = ?', 'to_store_id = ?'); params.push(to.id, await legacyStore(repo, to)); }
  if (sets.length) {
    params.push(mtn.id);
    await repo.run(`UPDATE mtn SET ${sets.join(', ')} WHERE id = ?`, ...params);
  }
  await repo.audit(req.user, 'mtn', mtn.id, 'update', b);
  return { ...await document(repo, 'mtn', mtn.id, access), lines: await mtnLines(repo, mtn.id) };
}

async function addLine(repo, req, access, idOrNo, deps) {
  const { itemById, category } = sa();
  const { mtnLines, refreshMtnHeader, document } = deps;
  const mtn = await lockMtnHeader(repo, idOrNo, access, document);
  if (['dispatched', 'in_transit', 'received', 'accepted', 'rejected'].includes(mtn.status)) {
    fail(409, 'Cannot add lines after dispatch or rejection');
  }
  const b = req.body || {};
  const item = await itemById(repo, b.store_item_id || b.stock_item_id);
  const desc = clean(b.description) || item?.name;
  if (!desc) fail(400, 'A transfer line needs a description');
  const cat = await category(repo, b, item);
  const existing = await mtnLines(repo, mtn.id);
  const lineNo = existing.length + 1;
  await repo.run(
    `INSERT INTO mtn_lines (mtn_id, line_no, store_item_id, description, qty, unit, category, category_id,
                            from_store_location_id, to_store_location_id, from_store_id, to_store_id,
                            from_location, to_location, reason, remarks)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    mtn.id, lineNo, item?.id || null, desc, positiveQty(b.qty ?? 1), clean(b.unit) || item?.unit || 'nos',
    cat.category, cat.category_id, mtn.from_store_location_id || null, mtn.to_store_location_id || null,
    mtn.from_store_id || null, mtn.to_store_id || null, mtn.from_location || null, mtn.to_location || null,
    clean(b.reason) || mtn.reason || null, clean(b.remarks) || null
  );
  const saved = await refreshMtnHeader(repo, mtn.id);
  await repo.audit(req.user, 'mtn', mtn.id, 'add_line', { description: desc, qty: b.qty });
  return { ...await document(repo, 'mtn', mtn.id, access), lines: saved };
}

async function editLine(repo, req, access, lineIdRaw, deps) {
  const { refreshMtnHeader, document } = deps;
  const lineId = idOf(lineIdRaw);
  const line = await repo.get('SELECT * FROM mtn_lines WHERE id = ?', lineId);
  if (!line) fail(404, 'Transfer line not found');
  const mtn = await lockMtnHeader(repo, line.mtn_id, access, document);
  if (['dispatched', 'in_transit', 'received', 'accepted', 'rejected'].includes(mtn.status)) {
    fail(409, 'Cannot edit lines after dispatch or rejection');
  }
  const b = req.body || {};
  const sets = [];
  const params = [];
  if (b.description !== undefined) { sets.push('description = ?'); params.push(clean(b.description)); }
  if (b.qty !== undefined) { sets.push('qty = ?'); params.push(positiveQty(b.qty)); }
  if (b.unit !== undefined) { sets.push('unit = ?'); params.push(clean(b.unit) || 'nos'); }
  if (b.reason !== undefined) { sets.push('reason = ?'); params.push(clean(b.reason)); }
  if (b.remarks !== undefined) { sets.push('remarks = ?'); params.push(clean(b.remarks)); }
  if (sets.length) {
    params.push(line.id);
    await repo.run(`UPDATE mtn_lines SET ${sets.join(', ')} WHERE id = ?`, ...params);
  }
  const saved = await refreshMtnHeader(repo, mtn.id);
  return { ...await document(repo, 'mtn', mtn.id, access), lines: saved };
}

async function deleteLine(repo, req, access, lineIdRaw, deps) {
  const { refreshMtnHeader, document } = deps;
  const lineId = idOf(lineIdRaw);
  const line = await repo.get('SELECT * FROM mtn_lines WHERE id = ?', lineId);
  if (!line) fail(404, 'Transfer line not found');
  const mtn = await lockMtnHeader(repo, line.mtn_id, access, document);
  if (['dispatched', 'in_transit', 'received', 'accepted', 'rejected'].includes(mtn.status)) {
    fail(409, 'Cannot delete lines after dispatch or rejection');
  }
  await repo.run('DELETE FROM mtn_lines WHERE id = ?', line.id);
  const saved = await refreshMtnHeader(repo, mtn.id);
  return { ok: true, lines: saved };
}

async function signMtn(repo, req, access, idOrNo, deps) {
  const { document } = deps;
  const mtn = await document(repo, 'mtn', idOrNo, access);
  const b = req.body || {};
  if (b.approved_by !== undefined || b.approved_sig !== undefined || b.accepted_by !== undefined || b.accepted_sig !== undefined) {
    fail(403, 'Approval and acceptance signatures cannot be overwritten via /sign — use the MTN approve/accept workflow.');
  }
  const sets = [];
  const params = [];
  if (b.prepared_by !== undefined) { sets.push('prepared_by = ?'); params.push(clean(b.prepared_by)); }
  if (b.prepared_sig !== undefined) { sets.push('prepared_sig = ?', 'prepared_at = ?'); params.push(clean(b.prepared_sig), new Date().toISOString()); }
  if (b.received_by !== undefined) { sets.push('received_by = ?'); params.push(clean(b.received_by)); }
  if (b.received_sig !== undefined) { sets.push('received_sig = ?', 'received_at = NOW()'); params.push(clean(b.received_sig)); }
  if (sets.length) {
    params.push(mtn.id);
    await repo.run(`UPDATE mtn SET ${sets.join(', ')} WHERE id = ?`, ...params);
  }
  return document(repo, 'mtn', mtn.id, access);
}

// ===========================================================================
// STRICT STATE MACHINE TRANSITIONS (all locked FOR UPDATE on PG)
// ===========================================================================
async function approveMtn(repo, req, access, idOrNo, deps) {
  const { signer, noSelf } = sa();
  const { document } = deps;
  const mtn = await lockMtnHeader(repo, idOrNo, access, document);
  const actor = await signer(repo, req.user, 'stores.mtn.approve', req.body?.stand_in_for);
  noSelf(req.user, mtn.raised_by_user, actor, 'approve');
  if (!['draft', 'pending_approval'].includes(mtn.status)) {
    fail(409, `Transfer is not awaiting approval (current status: ${mtn.status})`);
  }
  const signature = clean(req.body?.signature) || actor.signature;
  await repo.run(
    `UPDATE mtn
        SET status = 'approved', approved_by = ?, approved_sig = ?, approved_at = NOW(), approved_designation = ?
      WHERE id = ?`,
    actor.name, signature, clean(req.body?.approved_designation) || 'Store In-Charge', mtn.id
  );
  await repo.run(
    `INSERT INTO mtn_approvals (mtn_id, stage, role, approver_id, signed_name, signature, decision, reason)
     VALUES (?, 'approve', ?, ?, ?, ?, 'approved', ?)`,
    mtn.id, actor.actingFor ? 'stand_in' : 'workshop', req.user.id, actor.name, signature, clean(req.body?.reason)
  );
  await repo.audit(req.user, 'mtn', mtn.id, 'approve', { stand_in_for: actor.actingFor?.id });
  return document(repo, 'mtn', mtn.id, access);
}

async function rejectMtn(repo, req, access, idOrNo, deps) {
  const { signer } = sa();
  const { document } = deps;
  const mtn = await lockMtnHeader(repo, idOrNo, access, document);
  if (!['draft', 'pending_approval', 'approved'].includes(mtn.status)) {
    fail(409, `Transfer cannot be rejected once ${mtn.status}`);
  }
  const reason = clean(req.body?.reason);
  if (!reason) fail(400, 'A reason is required to reject');
  const actor = await signer(repo, req.user);
  const signature = clean(req.body?.signature) || actor.signature;
  await repo.run(`UPDATE mtn SET status = 'rejected', rejection_reason = ? WHERE id = ?`, reason, mtn.id);
  await repo.run(
    `INSERT INTO mtn_approvals (mtn_id, stage, role, approver_id, signed_name, signature, decision, reason)
     VALUES (?, 'approve', 'workshop', ?, ?, ?, 'rejected', ?)`,
    mtn.id, req.user.id, actor.name, signature, reason
  );
  await repo.audit(req.user, 'mtn', mtn.id, 'reject', { status: 'rejected' }, reason);
  return document(repo, 'mtn', mtn.id, access);
}

async function dispatchMtn(repo, req, access, idOrNo, deps) {
  const { signer, itemById, balance, checkStock, move, location } = sa();
  const { document, mtnLines, storeFor } = deps;
  const mtn = await lockMtnHeader(repo, idOrNo, access, document);

  // Strict state-machine check: ONLY approved MTNs may be dispatched
  if (mtn.status !== 'approved') {
    if (['draft', 'pending_approval'].includes(mtn.status)) {
      fail(409, 'Transfer must be approved before dispatch');
    }
    fail(409, `Transfer has already left the origin or cannot be dispatched (status: ${mtn.status})`);
  }

  const lines = await mtnLines(repo, mtn.id);
  if (!lines.length) fail(400, 'A transfer needs at least one item');
  if (!access.global && access.primary && mtn.from_store_location_id && Number(access.primary) !== Number(mtn.from_store_location_id)) {
    fail(403, 'Only the origin store may dispatch this transfer');
  }

  const actor = await signer(repo, req.user);
  const isPg = isPgRepo(repo);
  const isCwSchema = !repo.schema || String(repo.schema).toLowerCase() === 'cw';
  const dispatchedCosts = new Map();

  for (const line of lines) {
    const loc = await storeFor(repo, req, access, line.from_store_location_id || mtn.from_store_location_id, 'dispatch');
    if (!access.global && Number(access.primary) !== Number(loc.id)) {
      fail(403, 'Only the origin store may dispatch this transfer');
    }
    const item = await itemById(repo, line.store_item_id);
    const shelf = identity(item, line.description, line.category);
    const qty = positiveQty(line.qty);
    const legacyBalBefore = Number(await balance(repo, shelf, loc.id) || 0);

    let lineCost = Number(line.value || 0);
    if (isPg) {
      const core = repo.coreDb();
      const stockItem = await GrnService.resolveOrProvisionStockItem(repo, req, {
        storeItem: item,
        description: line.description || item?.name,
        partNumber: item?.part_number,
        category: line.category || item?.category,
        unit: line.unit || item?.unit || 'nos',
        unitPrice: lineCost > 0 ? lineCost : Number(item?.unit_cost || 0),
      });
      if (stockItem) {
        await IssueService.ensureLegacyOpeningSeed(
          core,
          repo.schema || 'cw',
          loc.id,
          stockItem,
          legacyBalBefore,
          lineCost > 0 ? lineCost : Number(item?.unit_cost || stockItem.default_wac_unit_cost || 0),
          req.user
        );
        const outRes = await StockLedgerService.postMovement(core, {
          storeLocationId: Number(loc.id),
          stockItemId: Number(stockItem.id),
          txnType: 'TRANSFER_OUT',
          qtyDelta: -qty,
          workshopId: loc.workshop_id || null,
          refType: 'mtn',
          refId: mtn.id,
          refNo: mtn.mtn_no,
          sourceTable: isCwSchema ? 'mtn_lines' : `${repo.schema}.mtn_lines`,
          sourceId: Number(line.id),
          notes: `MTN ${mtn.mtn_no} dispatched from ${loc.name || loc.id}`,
          idempotencyKey: `mtn_out:${repo.schema}:${mtn.id}:${line.id}`,
          actor: req.user,
        });
        const wacOut = Number(outRes?.transaction?.wac_before || outRes?.transaction?.unit_cost || 0);
        if (wacOut > 0) {
          lineCost = r2(wacOut);
          await repo.run('UPDATE mtn_lines SET value = ? WHERE id = ?', lineCost, line.id);
        }
      }
    } else {
      await checkStock(repo, req, shelf, loc, qty, { always: true });
    }

    dispatchedCosts.set(Number(line.id), lineCost);
    await move(repo, shelf, loc, {
      kind: 'out', qty, price: lineCost || line.value, date: day(),
      source: 'mtn_lines', id: line.id, ref: mtn.mtn_no, line: line.mrn_line_id,
    });
    if (line.mrn_line_id) {
      await repo.run('UPDATE mrn_lines SET qty_sent = COALESCE(qty_sent, 0) + ? WHERE id = ?', qty, line.mrn_line_id);
    }
  }

  const now = new Date().toISOString();
  const driver = clean(req.body?.received_by || req.body?.driver_name) || actor.name;
  const signature = clean(req.body?.received_sig);
  await repo.run(
    `UPDATE mtn
        SET status = 'dispatched', stock_synced_at = ?, received_by = ?, received_sig = ?, received_at = ?,
            received_designation = ?
      WHERE id = ?`,
    now, driver, signature, now, clean(req.body?.received_designation) || 'Transport Driver', mtn.id
  );
  await repo.run(
    `INSERT INTO mtn_approvals (mtn_id, stage, role, approver_id, signed_name, signature, decision, reason)
     VALUES (?, 'dispatch', 'driver', ?, ?, ?, 'approved', ?)`,
    mtn.id, req.user.id, driver, signature, clean(req.body?.reason) || 'Handed over for transit'
  );

  // Cross-workshop destination tracking mirror (cw <-> mtr); local catalogue IDs never cross schemas
  const destinations = new Map();
  for (const line of lines) {
    const loc = await location(repo, line.to_store_location_id || mtn.to_store_location_id);
    if (!loc?.workshop_id) continue;
    const ws = await repo.get('SELECT LOWER(code) AS schema FROM workshops WHERE id = ?', loc.workshop_id);
    if (!ws || ws.schema === repo.schema || !['cw', 'mtr'].includes(ws.schema)) continue;
    if (!destinations.has(ws.schema)) destinations.set(ws.schema, []);
    destinations.get(ws.schema).push({ loc, line });
  }
  for (const [schema, entries] of destinations) {
    const dest = repo.forWorkshop(schema);
    const receiveNo = `${mtn.mtn_no}/${repo.schema.toUpperCase()}`;
    const destination = entries[0].loc;
    const transferId = await dest.insert(
      `INSERT INTO mtn (mtn_no, txn_date, description, qty, status, chain_no,
        from_store_location_id, to_store_location_id, from_store_id, to_store_id, from_location, to_location,
        workshop_id, transferred_by, approved_by, approved_sig, approved_at, received_by, received_sig, received_at)
       VALUES (?, ?, ?, ?, 'dispatched', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      receiveNo, mtn.txn_date, mtn.description,
      entries.reduce((sum, entry) => sum + Number(entry.line.qty || 0), 0), mtn.chain_no,
      mtn.from_store_location_id, destination.id, mtn.from_store_id, destination.workshop_id, mtn.from_location,
      destination.name, destination.workshop_id, mtn.transferred_by, mtn.approved_by, mtn.approved_sig, mtn.approved_at,
      driver, signature, now
    );
    for (const [index, { loc, line }] of entries.entries()) {
      const sourceItem = await itemById(repo, line.store_item_id);
      const destItem = sourceItem && await dest.get(
        `SELECT id FROM store_items WHERE
          (item_no IS NOT NULL AND item_no = ?) OR (LOWER(name) = LOWER(?) AND part_number IS NOT DISTINCT FROM ?)
          ORDER BY id LIMIT 1`,
        sourceItem.item_no, sourceItem.name, sourceItem.part_number
      );
      const val = dispatchedCosts.has(Number(line.id)) ? dispatchedCosts.get(Number(line.id)) : line.value;
      await dest.run(
        `INSERT INTO mtn_lines (mtn_id, line_no, store_item_id, description, qty, unit, category, category_id,
          from_store_location_id, to_store_location_id, from_store_id, to_store_id, value)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        transferId, index + 1, destItem?.id || null, line.description,
        line.qty, line.unit, line.category, line.category_id,
        line.from_store_location_id || mtn.from_store_location_id,
        loc.id, line.from_store_id || mtn.from_store_id, loc.workshop_id, val
      );
    }
  }

  await repo.audit(req.user, 'mtn', mtn.id, 'dispatch', { status: 'dispatched', received_by: driver, lines_count: lines.length });
  return { ok: true, status: 'dispatched', received_by: driver, received_at: now };
}

/**
 * Shared destination receipt posting for `receiveMtn` and `acceptMtn` (runs once, guarded by `receive_stock_synced_at`).
 * Honors short deliveries (`0 <= received_qty <= dispatched_qty`), credits ONLY `received_qty` at the
 * paired `TRANSFER_OUT`'s `stock_item_id` and `wac_before`, skips `postMovement()` cleanly when
 * `received_qty === 0`, and records `delivery_discrepancies` whenever `qty_short > 0`.
 */
async function syncDestinationReceipt(repo, req, access, mtn, lines, actorName, deps) {
  const { itemById, move } = sa();
  const { storeFor } = deps;
  const { byId, byLineNo } = buildLineReceiptMap(req.body || {});
  const isPg = isPgRepo(repo);
  const isCwSchema = !repo.schema || String(repo.schema).toLowerCase() === 'cw';
  const core = isPg ? repo.coreDb() : null;
  const paired = isPg ? await loadPairedTransferOuts(core, mtn, lines) : { bySourceId: new Map(), ordered: [] };

  const loggedDiscrepancies = [];
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const destLoc = await storeFor(repo, req, access, line.to_store_location_id || mtn.to_store_location_id, 'receive');
    const dispatchedQty = Number(line.qty || 0);
    const ov = byId.get(Number(line.id)) || byLineNo.get(Number(line.line_no || (idx + 1))) || null;

    let receivedQty = dispatchedQty;
    if (ov && (ov.received_qty !== undefined || ov.qty_received !== undefined)) {
      const parsed = Number(ov.received_qty !== undefined ? ov.received_qty : ov.qty_received);
      if (!Number.isFinite(parsed) || parsed < 0) {
        fail(400, `Invalid received_qty for line #${line.line_no || line.id}: must be >= 0`);
      }
      if (parsed > dispatchedQty + 0.0001) {
        fail(400, `Received quantity (${parsed}) cannot exceed dispatched quantity (${dispatchedQty}) on line #${line.line_no || line.id}`);
      }
      receivedQty = r3(parsed);
    }

    const shortQty = r3(Math.max(0, dispatchedQty - receivedQty));
    const discReason = shortQty > 0.0005
      ? (clean(ov?.discrepancy_reason || ov?.reason || req.body?.discrepancy_reason || req.body?.reason) || 'Short delivery on transfer receipt')
      : null;

    await repo.run(
      `UPDATE mtn_lines
          SET qty_received = ?, qty_short = ?, discrepancy_reason = ?
        WHERE id = ?`,
      receivedQty, shortQty, discReason, line.id
    );

    if (shortQty > 0.0005) {
      const discId = await repo.insert(
        `INSERT INTO delivery_discrepancies
           (chain_no, mrn_id, mrn_line_id, mtn_id, mtn_line_id, item_description,
            qty_expected, qty_received, qty_short, reason, status, reported_by, reported_by_user)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
        mtn.chain_no || null, line.mrn_id || mtn.mrn_id || null, line.mrn_line_id || null,
        mtn.id, line.id, line.description || null,
        dispatchedQty, receivedQty, shortQty, discReason,
        actorName, req.user?.id || null
      );
      loggedDiscrepancies.push({ id: discId, mtn_line_id: Number(line.id), qty_expected: dispatchedQty, qty_received: receivedQty, qty_short: shortQty, reason: discReason });
    }

    // Guardrail 2: skip StockLedgerService & stock_moves credit cleanly when received_qty === 0
    if (receivedQty <= 0.00001) continue;

    const item = await itemById(repo, line.store_item_id);
    const shelf = identity(item, line.description, line.category);

    // Guardrail 3: credit destination store_id using paired TRANSFER_OUT stock_item_id & dispatched wac_before
    let transferWac = Number(line.value || 0);
    if (isPg) {
      const pairedOut = paired.bySourceId.get(Number(line.id)) || paired.ordered[idx] || null;
      let stockItemId = idOf(pairedOut?.stock_item_id);
      if (pairedOut) {
        const outWac = Number(pairedOut.wac_before || pairedOut.unit_cost || 0);
        if (outWac > 0) transferWac = outWac;
      }
      if (!stockItemId) {
        const resolved = await GrnService.resolveOrProvisionStockItem(repo, req, {
          storeItem: item,
          description: line.description || item?.name,
          partNumber: item?.part_number,
          category: line.category || item?.category,
          unit: line.unit || item?.unit || 'nos',
          unitPrice: transferWac > 0 ? transferWac : Number(item?.unit_cost || 0),
        });
        if (resolved) stockItemId = Number(resolved.id);
      }

      if (stockItemId) {
        await StockLedgerService.postMovement(core, {
          storeLocationId: Number(destLoc.id),
          stockItemId,
          txnType: 'TRANSFER_IN',
          qtyDelta: receivedQty,
          unitCost: transferWac,
          workshopId: destLoc.workshop_id || null,
          refType: 'mtn',
          refId: mtn.id,
          refNo: mtn.mtn_no,
          sourceTable: isCwSchema ? 'mtn_lines' : `${repo.schema}.mtn_lines`,
          sourceId: Number(line.id),
          notes: shortQty > 0.0005
            ? `MTN ${mtn.mtn_no} partial receipt (${receivedQty}/${dispatchedQty})`
            : `MTN ${mtn.mtn_no} received into ${destLoc.name || destLoc.id}`,
          idempotencyKey: `mtn_in:${repo.schema}:${mtn.id}:${line.id}`,
          actor: req.user,
        });
      }
    }

    await move(repo, shelf, destLoc, {
      kind: 'in',
      qty: receivedQty,
      price: transferWac || line.value,
      date: day(),
      source: 'mtn_lines',
      id: line.id,
      ref: mtn.mtn_no,
      line: line.mrn_line_id,
    });
  }

  return loggedDiscrepancies;
}

async function receiveMtn(repo, req, access, idOrNo, deps) {
  const { signer } = sa();
  const { document, mtnLines } = deps;
  const mtn = await lockMtnHeader(repo, idOrNo, access, document);

  if (!['dispatched', 'in_transit'].includes(mtn.status)) {
    fail(409, `Transfer must be dispatched before it can be received (current status: ${mtn.status})`);
  }

  const lines = await mtnLines(repo, mtn.id);
  const actor = await signer(repo, req.user);
  const recBy = clean(req.body?.received_by) || actor.name;
  const recSig = clean(req.body?.received_sig) || actor.signature;
  const desig = clean(req.body?.received_designation) || 'Transport Driver';
  const now = new Date().toISOString();

  let newDiscrepancies = [];
  if (!mtn.receive_stock_synced_at) {
    newDiscrepancies = await syncDestinationReceipt(repo, req, access, mtn, lines, recBy, deps);
    await repo.run('UPDATE mtn SET receive_stock_synced_at = ? WHERE id = ?', now, mtn.id);
  }

  await repo.run(
    `UPDATE mtn SET status = 'received', received_by = ?, received_sig = ?, received_at = ?, received_designation = ? WHERE id = ?`,
    recBy, recSig, now, desig, mtn.id
  );
  await repo.run(
    `INSERT INTO mtn_approvals (mtn_id, stage, role, approver_id, signed_name, signature, decision, reason)
     VALUES (?, 'receive', 'driver', ?, ?, ?, 'approved', ?)`,
    mtn.id, req.user.id, recBy, recSig, clean(req.body?.reason) || 'Transit confirmed'
  );
  await repo.audit(req.user, 'mtn', mtn.id, 'receive', { status: 'received', received_by: recBy, discrepancies: newDiscrepancies.length });
  return { ok: true, status: 'received', received_by: recBy, received_at: now, discrepancies: newDiscrepancies };
}

async function acceptMtn(repo, req, access, idOrNo, deps) {
  const { signer } = sa();
  const { document, mtnLines } = deps;
  const mtn = await lockMtnHeader(repo, idOrNo, access, document);

  if (!['dispatched', 'in_transit', 'received'].includes(mtn.status)) {
    fail(409, `Transfer must be dispatched or received before acceptance (current status: ${mtn.status})`);
  }

  const lines = await mtnLines(repo, mtn.id);
  const actor = await signer(repo, req.user);
  const accBy = clean(req.body?.accepted_by) || actor.name;
  const accSig = clean(req.body?.accepted_sig) || actor.signature;
  const desig = clean(req.body?.accepted_designation) || 'Receiving Storekeeper';
  const now = new Date().toISOString();

  if (!mtn.receive_stock_synced_at) {
    await syncDestinationReceipt(repo, req, access, mtn, lines, accBy, deps);
    await repo.run('UPDATE mtn SET receive_stock_synced_at = ? WHERE id = ?', now, mtn.id);
  }

  await repo.run(
    `UPDATE mtn SET status = 'accepted', accepted_by = ?, accepted_sig = ?, accepted_at = ?, accepted_designation = ? WHERE id = ?`,
    accBy, accSig, now, desig, mtn.id
  );
  await repo.run(
    `INSERT INTO mtn_approvals (mtn_id, stage, role, approver_id, signed_name, signature, decision, reason)
     VALUES (?, 'accept', 'storekeeper', ?, ?, ?, 'approved', ?)`,
    mtn.id, req.user.id, accBy, accSig, clean(req.body?.reason) || 'Goods received, inspected and accepted into destination stock'
  );

  const discrepancies = await repo.all('SELECT * FROM delivery_discrepancies WHERE mtn_id = ? ORDER BY id DESC', mtn.id);
  await repo.audit(req.user, 'mtn', mtn.id, 'accept', { status: 'accepted', accepted_by: accBy, discrepancies: discrepancies.length });
  return { ok: true, status: 'accepted', accepted_by: accBy, accepted_at: now, discrepancies };
}

module.exports = {
  createMtn,
  createRebalanceMtn,
  editMtn,
  addLine,
  editLine,
  deleteLine,
  signMtn,
  approveMtn,
  rejectMtn,
  dispatchMtn,
  receiveMtn,
  acceptMtn,
};
