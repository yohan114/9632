'use strict';

/**
 * Canonical MRN Lifecycle Service (PostgreSQL 16+ — Phase 2A).
 *
 * Single authoritative write path for Material Requisition Notes:
 *  - Powers POST /api/stores/mrn, PATCH /api/stores/mrn/:id, /mrn/:id/lines,
 *    /mrn/line/:id (edit/delete/cancel/map-stock), /mrn/:id/{certify,approve,reject},
 *    /mrn/:id/site-authority-review, /mrn/:id/{close,reopen}, AND
 *    POST /api/stock-cockpit/create-reorder-mrn.
 *  - Auto-links canonical core.stock_items.id on PostgreSQL whenever resolvable
 *    without blocking unmapped lines (which remain PENDING_MAPPING until mapped/received).
 *  - Preserves all Phase 0A governance controls (noSelf, independent certifier/approver
 *    SoD, mrnSeal tamper detection, approvalLimit, site_authority_status isolation).
 */

const { isAdmin } = require('../../lib/access_rules');
const sa = () => require('../../lib/storesAsync');
const { fail, clean, day, idOf } = require('../../lib/storesAsync');
const ItemMasterService = require('./ItemMasterService');

const PURCHASE_SOURCES = Object.freeze(['head_office', 'local_purchase']);
const SUPPLY_ROUTES = Object.freeze(['main_store', 'head_office', 'local_purchase', 'direct_delivery']);

const isPgRepo = (repo) => Boolean(repo && repo.client === 'postgres');

function positiveQty(value) {
  const qty = Number(value);
  if (!Number.isFinite(qty) || qty <= 0 || qty < 0.000001) fail(400, 'Quantity must be more than zero');
  return qty;
}

async function defaultNextNo(repo, table, column, prefix) {
  const row = await repo.get(
    `SELECT COALESCE(MAX(CAST(SUBSTRING(${column}, CAST(? AS integer)) AS bigint)), 0) + 1 AS number
       FROM ${table} WHERE ${column} ~ ?`,
    prefix.length + 1,
    `^${prefix}[0-9]{1,12}$`
  );
  const number = Number(row?.number || 1);
  return prefix + String(number).padStart(prefix.startsWith('CHN') ? 5 : 4, '0');
}

const loadMrnLines = (repo, id) => repo.all('SELECT * FROM mrn_lines WHERE mrn_id = ? ORDER BY id', id);

/**
 * Best-effort deterministic resolution of canonical core.stock_items.id for an MRN line.
 * Never throws on unmapped items and never guesses via ambiguous name matching.
 */
async function resolveOptionalStockLink(repo, { stockItemId, storeItem, partNumber } = {}) {
  if (!isPgRepo(repo) || typeof repo.coreDb !== 'function') return null;
  const core = repo.coreDb();
  const isCwSchema = !repo.schema || String(repo.schema).toLowerCase() === 'cw';

  const directId = idOf(stockItemId) || idOf(storeItem?.stock_item_id);
  if (directId) {
    const found = await ItemMasterService.getById(core, directId);
    if (found && found.active) return found;
  }
  if (storeItem?.id) {
    if (isCwSchema) {
      const byLegacy = await ItemMasterService.resolveItem(core, { storeItemId: Number(storeItem.id) });
      if (byLegacy && byLegacy.item) return byLegacy.item;
    } else {
      const bySource = await core.get(
        `SELECT id FROM core.stock_items WHERE source_table = ? AND source_id = ? AND active IS TRUE LIMIT 1`,
        [`${repo.schema}.store_items`, Number(storeItem.id)]
      );
      if (bySource) {
        const found = await ItemMasterService.getById(core, Number(bySource.id));
        if (found) return found;
      }
    }
  }
  const pn = clean(partNumber) || clean(storeItem?.part_number);
  if (pn) {
    const byPn = await ItemMasterService.resolveItem(core, { partNumber: pn });
    if (byPn && byPn.item) return byPn.item;
  }
  return null;
}

/**
 * Creates a new MRN and its lines atomically inside the caller's transaction (`repo`).
 * Used by both `POST /api/stores/mrn` and `POST /api/stock-cockpit/create-reorder-mrn`.
 */
async function createMrn(repo, req, access, body = {}, deps = {}) {
  const { workshopId, category, itemById, assetId, signer } = sa();
  const { storeFor, document, jobFor, nextNo = defaultNextNo, autoCreateStoreItem = false } = deps;
  const b = body || {};
  const requestType = b.request_type === 'general' ? 'general' : 'vehicle';
  const job = requestType === 'vehicle' && idOf(b.job_id) ? await jobFor(repo, req, idOf(b.job_id), 'mrn') : null;
  const asset = requestType === 'vehicle' ? (await assetId(repo, b) || job?.asset_id) : null;
  if (requestType === 'vehicle' && !asset) fail(400, 'Pick the vehicle / machine this request is for');
  if (job?.asset_id && job.asset_id !== asset) fail(409, 'That job card belongs to a different vehicle');

  const askedStoreId = idOf(b.target_store_location_id || b.physical_store_id || b.store_location_id)
    || job?.issue_store_location_id
    || (deps.askedStore ? deps.askedStore(req) : null);
  const loc = await storeFor(repo, req, access, askedStoreId, 'request');
  const ws = await workshopId(repo, req.user);
  const actor = await signer(repo, req.user);

  const rawSource = clean(b.purchase_source);
  const source = rawSource === 'local' ? 'local_purchase' : rawSource;
  if (source && !PURCHASE_SOURCES.includes(source)) fail(400, 'Invalid purchase_source');

  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.req_date || '')) ? String(b.req_date) : day();
  const no = clean(b.mrn_no) || await nextNo(repo, 'mrn', 'mrn_no', 'MRN-');
  const chain = clean(b.chain_no) || await nextNo(repo, 'mrn', 'chain_no', `CHN-${date.slice(0, 4)}-`);
  const siteAuthStatus = loc.store_type === 'SITE_STORE' || repo.schema !== 'cw' ? 'pending' : 'approved';

  const id = await repo.insert(
    `INSERT INTO mrn (mrn_no, req_date, required_date, request_type, asset_id, job_id, project_id,
      purpose, requested_by, requested_sig, raised_by_user, workshop_id, target_store_location_id,
      purchase_source, chain_no, site_authority_status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    no, date, b.required_date || null, requestType, asset || null, job?.id || null,
    idOf(b.project_id), clean(b.purpose), clean(b.requested_by) || actor.name, actor.signature,
    req.user.id, ws, loc.id, source, chain, siteAuthStatus
  );

  const sources = new Set();
  const inputLines = Array.isArray(b.lines) ? b.lines : [];
  for (const line of inputLines) {
    const target = await storeFor(repo, req, access, idOf(line.target_store_location_id) || loc.id, 'request');
    let item = await itemById(repo, line.store_item_id);
    const cat = await category(repo, line, item);
    const description = clean(line.description || line.name) || item?.name;
    if (!description) fail(400, 'A request line needs a description');
    const unit = clean(line.unit) || item?.unit || 'nos';

    if (!item && autoCreateStoreItem) {
      const existing = await repo.get('SELECT * FROM store_items WHERE LOWER(name) = LOWER(?) LIMIT 1', description);
      if (existing) {
        item = existing;
      } else {
        const siId = await repo.insert(
          `INSERT INTO store_items (name, category, category_id, unit, min_stock, is_general, balance)
           VALUES (?, ?, ?, ?, ?, TRUE, 0)`,
          description, cat.category || 'General Items', cat.category_id, unit, Number(line.reorder_level || 0)
        );
        item = await repo.get('SELECT * FROM store_items WHERE id = ?', siId);
      }
    }

    const rawLineSrc = clean(line.purchase_source);
    const normLineSrc = rawLineSrc === 'local' ? 'local_purchase' : rawLineSrc;
    const route = SUPPLY_ROUTES.includes(line.supply_route)
      ? line.supply_route
      : (PURCHASE_SOURCES.includes(normLineSrc) ? normLineSrc : 'main_store');
    const lineSource = PURCHASE_SOURCES.includes(route) ? route : source;
    if (lineSource) sources.add(lineSource);

    const stockLink = await resolveOptionalStockLink(repo, {
      stockItemId: line.stock_item_id,
      storeItem: item,
      partNumber: line.part_number,
    });

    if (stockLink && isPgRepo(repo)) {
      await repo.run(
        `INSERT INTO mrn_lines (mrn_id, store_item_id, stock_item_id, part_number, mapping_status,
          description, qty, unit, category, category_id, purchase_source, supply_route, target_store_location_id)
         VALUES (?, ?, ?, ?, 'MAPPED', ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, item?.id || null, Number(stockLink.id), stockLink.part_number || null,
        description, positiveQty(line.qty), unit, cat.category, cat.category_id,
        lineSource, route, target.id
      );
    } else {
      await repo.run(
        `INSERT INTO mrn_lines (mrn_id, store_item_id, description, qty, unit, category, category_id,
          purchase_source, supply_route, target_store_location_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, item?.id || null, description, positiveQty(line.qty), unit, cat.category, cat.category_id,
        lineSource, route, target.id
      );
    }
  }

  if (sources.size === 1) {
    await repo.run('UPDATE mrn SET purchase_source = ? WHERE id = ?', [...sources][0], id);
  }

  const savedLines = await loadMrnLines(repo, id);
  const mrn = await document(repo, 'mrn', id, access);
  await repo.audit(req.user, 'mrn', id, 'create', {
    mrn_no: no,
    chain_no: chain,
    lines_count: savedLines.length,
    ...(deps.auditMeta || {}),
  });

  return { mrn, lines: savedLines, chain_no: chain, unresolved: null };
}

async function advanceStage(repo, req, access, mrnIdOrNo, stage, deps = {}) {
  const { signer, noSelf, mrnSeal, approvalLimit } = sa();
  const { document } = deps;
  const capability = `stores.mrn.${stage}`;
  const mrn = await document(repo, 'mrn', mrnIdOrNo, access);
  const actor = await signer(repo, req.user, capability, req.body?.stand_in_for);
  noSelf(req.user, mrn.raised_by_user, actor, stage);
  const seal = await mrnSeal(repo, mrn.id);

  if (stage === 'certify' && mrn.approval_status === 'approved') {
    fail(409, 'Already approved — cannot re-certify');
  }
  if (stage === 'approve') {
    if (mrn.approval_status !== 'certified') fail(409, 'MRN must be certified before approval');
    const certifier = await repo.get(
      `SELECT approver_id FROM mrn_approvals
        WHERE mrn_id = ? AND stage = 'certify' AND decision = 'approved'
        ORDER BY id DESC LIMIT 1`,
      mrn.id
    );
    if (!isAdmin(req.user) && certifier && [req.user.id, actor.actingFor?.id].includes(certifier.approver_id)) {
      fail(403, 'Approver cannot be the same person who certified the requisition');
    }
    await approvalLimit(repo, req.user, actor, mrn.id);
    if (mrn.certified_seal && seal !== mrn.certified_seal) {
      await repo.run(
        `UPDATE mrn
            SET approval_status = 'requested', certified_by = NULL, certified_at = NULL,
                certified_sig = NULL, certified_seal = NULL
          WHERE id = ?`,
        mrn.id
      );
      return {
        status: 409,
        body: { error: 'This request was changed after it was certified. It must be certified again.', recertification_required: true },
      };
    }
  }

  const signature = clean(req.body?.signature) || actor.signature;
  const approvalStatus = { certify: 'certified', approve: 'approved', reject: 'rejected' }[stage];

  if (stage === 'certify') {
    await repo.run(
      `UPDATE mrn
          SET approval_status = 'certified', certified_by = ?, certified_sig = ?, certified_at = ?, certified_seal = ?
        WHERE id = ?`,
      actor.name, signature, new Date().toISOString(), seal, mrn.id
    );
  } else if (stage === 'approve') {
    await repo.run(
      `UPDATE mrn SET approval_status = 'approved', approved_by = ?, approved_sig = ?, approved_at = NOW() WHERE id = ?`,
      actor.name, signature, mrn.id
    );
    for (const line of Array.isArray(req.body?.lines) ? req.body.lines : []) {
      if (line.qty_approved == null) continue;
      const qty = Number(line.qty_approved);
      if (!Number.isFinite(qty) || qty < 0) fail(400, 'Invalid approved quantity');
      await repo.run(
        'UPDATE mrn_lines SET qty_approved = ?, qty_outstanding = GREATEST(0, qty - ?) WHERE id = ? AND mrn_id = ?',
        qty, qty, idOf(line.id || line.line_id), mrn.id
      );
    }
  } else {
    await repo.run("UPDATE mrn SET approval_status = 'rejected' WHERE id = ?", mrn.id);
  }

  await repo.run(
    `INSERT INTO mrn_approvals (mrn_id, stage, role, approver_id, signed_name, signature, decision, reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    mrn.id,
    stage === 'reject' ? 'approve' : stage,
    actor.actingFor ? 'stand_in' : (stage === 'certify' ? 'workshop' : 'operational_manager'),
    req.user.id,
    actor.name,
    signature,
    stage === 'reject' ? 'rejected' : 'approved',
    clean(req.body?.reason)
  );

  await repo.audit(
    req.user, 'mrn', mrn.id, stage,
    { approval_status: approvalStatus, stand_in_for: actor.actingFor?.id },
    clean(req.body?.reason)
  );

  return {
    status: 200,
    body: await document(repo, 'mrn', mrn.id, access),
    event: 'request_updated',
    eventData: { mrn_id: mrn.id, action: stage, approval_status: approvalStatus },
  };
}

async function editMrn(repo, req, access, mrnIdOrNo, deps = {}) {
  const { document } = deps;
  const mrn = await document(repo, 'mrn', mrnIdOrNo, access);
  if (mrn.approval_status === 'approved') fail(409, 'Approved MRN cannot be edited');
  const editable = ['purpose', 'requested_by', 'required_date', 'req_date', 'asset_id', 'project_id', 'job_id'];
  const sets = [];
  const params = [];
  if (req.body.purchase_source !== undefined) {
    const raw = clean(req.body.purchase_source);
    const s = raw === 'local' ? 'local_purchase' : raw;
    if (s && !PURCHASE_SOURCES.includes(s)) fail(400, 'Invalid purchase_source');
    sets.push('purchase_source = ?');
    params.push(s);
  }
  for (const c of editable) {
    if (req.body[c] === undefined) continue;
    const v = ['asset_id', 'project_id', 'job_id'].includes(c) ? (idOf(req.body[c]) || null) : clean(req.body[c]);
    sets.push(`${c} = ?`);
    params.push(v);
  }
  if (sets.length) await repo.run(`UPDATE mrn SET ${sets.join(', ')} WHERE id = ?`, ...params, mrn.id);
  const updated = await document(repo, 'mrn', mrn.id, access);
  await repo.audit(req.user, 'mrn', mrn.id, 'update', { purpose: updated.purpose });
  return { ...updated, recertification_required: false };
}

async function addLine(repo, req, access, mrnIdOrNo, deps = {}) {
  const { category, itemById } = sa();
  const { document } = deps;
  const mrn = await document(repo, 'mrn', mrnIdOrNo, access);
  const b = req.body || {};
  const item = await itemById(repo, b.store_item_id);
  const cat = await category(repo, b, item);
  const description = clean(b.description) || item?.name;
  if (!description) fail(400, 'A request line needs a description');
  const qty = positiveQty(b.qty);
  const rawSrc = clean(b.purchase_source);
  const normSrc = rawSrc === 'local' ? 'local_purchase' : rawSrc;
  const route = SUPPLY_ROUTES.includes(b.supply_route)
    ? b.supply_route
    : (PURCHASE_SOURCES.includes(normSrc) ? normSrc : 'main_store');
  const lineSource = PURCHASE_SOURCES.includes(route) ? route : (mrn.purchase_source || null);

  const stockLink = await resolveOptionalStockLink(repo, {
    stockItemId: b.stock_item_id,
    storeItem: item,
    partNumber: b.part_number,
  });

  let lineId;
  if (stockLink && isPgRepo(repo)) {
    lineId = await repo.insert(
      `INSERT INTO mrn_lines (mrn_id, store_item_id, stock_item_id, part_number, mapping_status,
        description, qty, unit, category, category_id, purchase_source, supply_route, target_store_location_id)
       VALUES (?, ?, ?, ?, 'MAPPED', ?, ?, ?, ?, ?, ?, ?, ?)`,
      mrn.id, item?.id || null, Number(stockLink.id), stockLink.part_number || null,
      description, qty, clean(b.unit) || item?.unit || 'nos', cat.category, cat.category_id,
      lineSource, route, idOf(b.target_store_location_id) || mrn.target_store_location_id || null
    );
  } else {
    lineId = await repo.insert(
      `INSERT INTO mrn_lines (mrn_id, store_item_id, description, qty, unit, category, category_id,
        purchase_source, supply_route, target_store_location_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      mrn.id, item?.id || null, description, qty, clean(b.unit) || item?.unit || 'nos', cat.category, cat.category_id,
      lineSource, route, idOf(b.target_store_location_id) || mrn.target_store_location_id || null
    );
  }
  const line = await repo.get('SELECT * FROM mrn_lines WHERE id = ?', lineId);
  await repo.audit(req.user, 'mrn_line', lineId, 'create', { mrn_id: mrn.id, description, qty });
  return line;
}

async function editLine(repo, req, access, lineIdRaw, deps = {}) {
  const { document } = deps;
  const lineId = idOf(lineIdRaw);
  const lockSql = isPgRepo(repo) ? ' FOR UPDATE' : '';
  const line = await repo.get(`SELECT * FROM mrn_lines WHERE id = ?${lockSql}`, lineId);
  if (!line) fail(404, 'MRN line not found');
  await document(repo, 'mrn', line.mrn_id, access);

  const sets = [];
  const params = [];
  if (req.body.qty !== undefined) {
    const q = positiveQty(req.body.qty);
    if (q < Number(line.qty_received || 0)) fail(409, `${line.qty_received} already received — quantity cannot go below that`);
    sets.push('qty = ?');
    params.push(q);
  }
  for (const c of ['description', 'unit', 'category']) {
    if (req.body[c] !== undefined) { sets.push(`${c} = ?`); params.push(clean(req.body[c])); }
  }
  if (req.body.purchase_source !== undefined) {
    const raw = clean(req.body.purchase_source);
    const s = raw === 'local' ? 'local_purchase' : raw;
    if (s && !PURCHASE_SOURCES.includes(s)) fail(400, 'Invalid purchase_source');
    sets.push('purchase_source = ?');
    params.push(s);
  }
  if (req.body.supply_route !== undefined) {
    const sr = clean(req.body.supply_route);
    if (sr && !SUPPLY_ROUTES.includes(sr)) fail(400, 'Invalid supply_route');
    sets.push('supply_route = ?');
    params.push(sr);
  }
  if (sets.length) await repo.run(`UPDATE mrn_lines SET ${sets.join(', ')} WHERE id = ?`, ...params, lineId);
  const updated = await repo.get('SELECT * FROM mrn_lines WHERE id = ?', lineId);
  await repo.audit(req.user, 'mrn_line', lineId, 'update', { qty: updated.qty, description: updated.description });
  return { ...updated, recertification_required: false };
}

async function deleteLine(repo, req, access, lineIdRaw, deps = {}) {
  const { document } = deps;
  const lineId = idOf(lineIdRaw);
  const lockSql = isPgRepo(repo) ? ' FOR UPDATE' : '';
  const line = await repo.get(`SELECT * FROM mrn_lines WHERE id = ?${lockSql}`, lineId);
  if (!line) fail(404, 'MRN line not found');
  await document(repo, 'mrn', line.mrn_id, access);
  if (Number(line.qty_received || 0) > 0) fail(409, `${line.qty_received} already received against this item — cannot remove`);
  const cnt = await repo.get('SELECT COUNT(*)::int AS c FROM mrn_lines WHERE mrn_id = ?', line.mrn_id);
  if (cnt && cnt.c <= 1) fail(409, 'A request needs at least one item — reject the request instead');
  await repo.run('DELETE FROM mrn_lines WHERE id = ?', lineId);
  await repo.audit(req.user, 'mrn_line', lineId, 'delete', { mrn_id: line.mrn_id, description: line.description });
  return { ok: true, recertification_required: false };
}

async function cancelLine(repo, req, access, lineIdRaw, deps = {}) {
  const { document } = deps;
  const lineId = idOf(lineIdRaw);
  const lockSql = isPgRepo(repo) ? ' FOR UPDATE' : '';
  const line = await repo.get(`SELECT * FROM mrn_lines WHERE id = ?${lockSql}`, lineId);
  if (!line) fail(404, 'MRN line not found');
  await document(repo, 'mrn', line.mrn_id, access);
  const reason = clean(req.body?.reason || req.body?.cancellation_reason) || 'Cancelled';
  const actor = req.user?.fullName || req.user?.username || 'User';
  await repo.run(
    `UPDATE mrn_lines
        SET is_cancelled = TRUE, cancellation_reason = ?, cancelled_by = ?, cancelled_at = NOW()
      WHERE id = ?`,
    reason, actor, line.id
  );
  const updated = await repo.get('SELECT * FROM mrn_lines WHERE id = ?', line.id);
  await repo.audit(req.user, 'mrn_line', line.id, 'cancel', { is_cancelled: true, reason }, reason);
  return { ...updated, ok: true, line: updated, mrn_id: line.mrn_id };
}

async function closeMrn(repo, req, access, mrnIdOrNo, deps = {}) {
  const { document } = deps;
  const mrn = await document(repo, 'mrn', mrnIdOrNo, access);
  const notes = clean(req.body?.notes) || 'Closed';
  await repo.run(
    `UPDATE mrn SET status = 'closed', closed_at = NOW(), closed_by = ?, closure_notes = ? WHERE id = ?`,
    req.user.id, notes, mrn.id
  );
  const updated = await document(repo, 'mrn', mrn.id, access);
  await repo.audit(req.user, 'mrn', mrn.id, 'close', { status: 'closed' }, notes);
  return { ok: true, mrn: updated };
}

async function reopenMrn(repo, req, access, mrnIdOrNo, deps = {}) {
  const { document } = deps;
  const mrn = await document(repo, 'mrn', mrnIdOrNo, access);
  const reason = clean(req.body?.reason) || 'Reopened';
  await repo.run(
    `UPDATE mrn SET status = 'open', closed_at = NULL, closed_by = NULL, closure_notes = NULL WHERE id = ?`,
    mrn.id
  );
  const updated = await document(repo, 'mrn', mrn.id, access);
  await repo.audit(req.user, 'mrn', mrn.id, 'reopen', { status: 'open' }, reason);
  return { ok: true, mrn: updated };
}

async function siteAuthorityReview(repo, req, access, mrnIdOrNo, deps = {}) {
  const { signer, noSelf } = sa();
  const { document } = deps;
  const mrn = await document(repo, 'mrn', mrnIdOrNo, access);
  if (mrn.approval_status === 'approved' || mrn.approval_status === 'rejected') {
    fail(409, `MRN approval workflow is already finalized (${mrn.approval_status})`);
  }
  const decisionRaw = String(req.body?.decision || '').trim().toLowerCase();
  const decision = decisionRaw || 'approved';
  if (!['approved', 'rejected'].includes(decision)) {
    fail(400, "Decision must be 'approved' or 'rejected'");
  }
  const actor = await signer(repo, req.user, 'stores.mrn.site_authority', req.body?.stand_in_for);
  noSelf(req.user, mrn.raised_by_user, actor, 'review');
  const reason = clean(req.body?.reason || req.body?.note);
  const signature = clean(req.body?.signature) || actor.signature;

  await repo.run(
    `UPDATE mrn
        SET site_authority_status = ?,
            site_authority_user_id = ?,
            site_authority_at = ?,
            site_authority_notes = ?
      WHERE id = ?`,
    decision, req.user.id, new Date().toISOString(), reason, mrn.id
  );
  await repo.run(
    `INSERT INTO mrn_approvals (mrn_id, stage, role, approver_id, signed_name, signature, decision, reason)
     VALUES (?, 'site_authority', ?, ?, ?, ?, ?, ?)`,
    mrn.id, actor.actingFor ? 'stand_in' : 'site_authority', req.user.id, actor.name, signature, decision, reason
  );
  await repo.audit(req.user, 'mrn', mrn.id, 'site_authority_review', {
    site_authority_status: decision,
    stand_in_for: actor.actingFor?.id || null,
  }, reason);
  return {
    mrn: await document(repo, 'mrn', mrn.id, access),
    decision,
  };
}

async function mapLineToStockItem(repo, req, lineIdRaw) {
  const lineId = idOf(lineIdRaw);
  const lockSql = isPgRepo(repo) ? ' FOR UPDATE' : '';
  const line = await repo.get(`SELECT * FROM mrn_lines WHERE id = ?${lockSql}`, lineId);
  if (!line) fail(404, 'MRN line not found');
  const b = req.body || {};
  const stockId = idOf(b.stock_item_id || b.store_item_id);
  const status = clean(b.mapping_status) || (stockId ? 'MAPPED' : 'NON_STOCK');

  let stockItem = null;
  if (status === 'MAPPED') {
    if (!stockId) fail(400, 'Select a Stock Master item to map');
    stockItem = isPgRepo(repo)
      ? await ItemMasterService.getById(repo.coreDb(), stockId)
      : await repo.get('SELECT * FROM core.stock_items WHERE id = ?', stockId);
    if (!stockItem) fail(404, 'Stock Master item not found');
  }
  const partNo = status === 'NON_STOCK' ? null : (stockItem?.part_number || clean(b.part_number) || null);
  const nonStockReason = status === 'NON_STOCK' ? (clean(b.non_stock_reason) || 'Direct / Non-Stock') : null;
  const nowIso = new Date().toISOString();

  await repo.run(
    `UPDATE mrn_lines
        SET stock_item_id = ?,
            part_number = ?,
            mapping_status = ?,
            non_stock_reason = ?,
            mapped_by = ?,
            mapped_at = ?
      WHERE id = ?`,
    stockItem ? Number(stockItem.id) : null, partNo, status, nonStockReason, req.user.id, nowIso, line.id
  );

  // Propagate mapping to all linked GRNs for this MRN line so Direct Issue and MRN detail stay in sync
  await repo.run(
    `UPDATE grn
        SET stock_item_id = ?,
            part_number = ?,
            mapping_status = ?
      WHERE mrn_line_id = ?`,
    stockItem ? Number(stockItem.id) : null, partNo, status, line.id
  );

  const updatedLine = await repo.get('SELECT * FROM mrn_lines WHERE id = ?', line.id);
  const normalizedStock = stockItem ? {
    ...stockItem,
    id: Number(stockItem.id),
    stock_item_id: Number(stockItem.id),
    on_hand_qty: Number(stockItem.on_hand_qty || 0),
  } : null;

  return {
    ok: true,
    mode: status,
    line: updatedLine,
    stock_item: normalizedStock,
    non_stock_reason: nonStockReason,
  };
}

module.exports = {
  PURCHASE_SOURCES,
  SUPPLY_ROUTES,
  createMrn,
  advanceStage,
  editMrn,
  addLine,
  editLine,
  deleteLine,
  cancelLine,
  closeMrn,
  reopenMrn,
  siteAuthorityReview,
  mapLineToStockItem,
  resolveOptionalStockLink,
};
