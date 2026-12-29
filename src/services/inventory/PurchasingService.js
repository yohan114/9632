'use strict';

/**
 * Canonical Purchasing Workflow Service (PostgreSQL 16+ — Phase 2A).
 *
 * Single authoritative write path for MRN-line purchasing mutations:
 *  - Powers POST /api/purchasing/lines/:id/{source,priority,delivery-location,purchase},
 *    DELETE /api/purchasing/lines/:id/purchase, and PATCH /api/stores/mrn/line/:id/route.
 *  - Acquires `FOR UPDATE` locks on `mrn_lines` inside a transaction before mutating
 *    channel, priority, delivery location, or purchased state.
 *  - Enforces canonical enum normalization (`local` -> `local_purchase`,
 *    `P1..P4` -> `P1_CRITICAL..P4_LOW`), buying-stage guards, and `qty_received === 0`
 *    + zero-active-GRN guards on purchase clear / channel switch.
 */

const { coreDb, workshopDb } = require('../../db/runtime');
const authRepo = require('../../db/repos/authRepo');
const flow = require('../../lib/purchasing_flow');
const { fail, clean, idOf } = require('../../lib/storesAsync');

const PURCHASE_SOURCES = Object.freeze(['head_office', 'local_purchase']);
const SUPPLY_ROUTES = Object.freeze(['main_store', 'head_office', 'local_purchase', 'direct_delivery']);

const PRIORITY_ALIASES = Object.freeze({
  P1: 'P1_CRITICAL',
  CRITICAL: 'P1_CRITICAL',
  P1_CRITICAL: 'P1_CRITICAL',
  P2: 'P2_URGENT',
  URGENT: 'P2_URGENT',
  P2_URGENT: 'P2_URGENT',
  P3: 'P3_ROUTINE',
  ROUTINE: 'P3_ROUTINE',
  P3_ROUTINE: 'P3_ROUTINE',
  P4: 'P4_LOW',
  LOW: 'P4_LOW',
  P4_LOW: 'P4_LOW',
});

const num = (v) => (v == null ? 0 : Number(v) || 0);

function normalizePurchaseSource(raw) {
  if (raw == null) return null;
  const s = String(raw).trim().toLowerCase().replace(/\s+/g, '_');
  if (!s) return null;
  if (s === 'local') return 'local_purchase';
  if (!PURCHASE_SOURCES.includes(s)) {
    fail(400, `Invalid purchase_source "${raw}". Allowed: ${PURCHASE_SOURCES.join(', ')}`);
  }
  return s;
}

function normalizePriority(raw) {
  const s = String(raw || 'P3_ROUTINE').trim().toUpperCase();
  return PRIORITY_ALIASES[s] || (flow.PRIORITIES.includes(s) ? s : 'P3_ROUTINE');
}

function actorName(user) {
  return (user && (user.fullName || user.full_name || user.username)) || 'User';
}

async function lockMrnLine(tx, schema, lineId) {
  const id = Number(lineId) || 0;
  const row = await tx.get(
    `SELECT l.*, m.mrn_no, m.approval_status, m.purchase_requested_at, m.status AS mrn_status
       FROM ${schema}.mrn_lines l
       JOIN ${schema}.mrn m ON m.id = l.mrn_id
      WHERE l.id = ?
      FOR UPDATE OF l`,
    [id]
  );
  if (!row) fail(404, 'MRN line not found');
  if (row.is_cancelled) fail(409, 'MRN line is cancelled and cannot be modified');
  return row;
}

async function hasActiveGrnForLine(tx, schema, lineId) {
  const row = await tx.get(
    `SELECT id FROM ${schema}.grn
      WHERE mrn_line_id = ? AND COALESCE(status, 'pending_approval') <> 'rejected'
      LIMIT 1`,
    [Number(lineId)]
  );
  return Boolean(row);
}

async function setLineSource(user, id, body = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const lineId = Number(id) || 0;
  const normalized = normalizePurchaseSource(body.purchase_source ?? body.source);
  const reason = clean(body.reason);
  const by = actorName(user);

  const out = await ws.withTransaction(async (tx) => {
    const line = await lockMrnLine(tx, s, lineId);
    if (normalized !== line.purchase_source && (num(line.qty_received) > 0 || await hasActiveGrnForLine(tx, s, lineId))) {
      fail(409, 'Cannot change purchase_source after goods have already been received against this MRN line.');
    }
    await tx.run(
      `UPDATE ${s}.mrn_lines
          SET purchase_source = ?,
              source_changed_at = CURRENT_TIMESTAMP,
              source_changed_by = ?,
              source_changed_reason = ?
        WHERE id = ?`,
      [normalized, by, reason, lineId]
    );
    return { ok: true, id: lineId, purchase_source: normalized, prev_source: line.purchase_source };
  });

  await authRepo.auditAsync({
    userId: user && user.id,
    entity: 'mrn_line',
    entityId: lineId,
    action: 'purchasing_set_source',
    before: { purchase_source: out.prev_source },
    after: { purchase_source: out.purchase_source },
    reason,
  }).catch(() => {});

  return { ok: true, id: out.id, purchase_source: out.purchase_source };
}

async function setLinePriority(user, id, body = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const lineId = Number(id) || 0;
  const priority = normalizePriority(body.buying_priority ?? body.priority);
  const note = clean(body.note);
  const by = actorName(user);

  const out = await ws.withTransaction(async (tx) => {
    const line = await lockMrnLine(tx, s, lineId);
    await tx.run(
      `UPDATE ${s}.mrn_lines
          SET buying_priority = ?,
              priority_note = ?,
              priority_updated_at = CURRENT_TIMESTAMP,
              priority_updated_by = ?
        WHERE id = ?`,
      [priority, note, by, lineId]
    );
    await tx.run(
      `INSERT INTO ${s}.mrn_line_priority_history
         (mrn_line_id, old_priority, new_priority, note, changed_by)
       VALUES (?, ?, ?, ?, ?)`,
      [lineId, line.buying_priority || null, priority, note, by]
    );
    return { ok: true, buying_priority: priority, prev_priority: line.buying_priority };
  });

  await authRepo.auditAsync({
    userId: user && user.id,
    entity: 'mrn_line',
    entityId: lineId,
    action: 'purchasing_set_priority',
    before: { buying_priority: out.prev_priority },
    after: { buying_priority: out.buying_priority },
    reason: note,
  }).catch(() => {});

  return { ok: true, buying_priority: out.buying_priority };
}

async function setLineDeliveryLocation(user, id, body = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const lineId = Number(id) || 0;
  const targetStoreId = body.target_store_location_id ? Number(body.target_store_location_id) : null;
  if (targetStoreId != null) {
    if (!Number.isSafeInteger(targetStoreId) || targetStoreId <= 0) {
      fail(400, 'Invalid target_store_location_id');
    }
    const loc = await coreDb().get(
      'SELECT id FROM core.store_locations WHERE id = ? AND COALESCE(active, TRUE) = TRUE',
      [targetStoreId]
    );
    if (!loc) fail(400, 'Unknown or inactive target store location');
  }

  await ws.withTransaction(async (tx) => {
    await lockMrnLine(tx, s, lineId);
    await tx.run(
      `UPDATE ${s}.mrn_lines SET target_store_location_id = ? WHERE id = ?`,
      [targetStoreId, lineId]
    );
  });

  await authRepo.auditAsync({
    userId: user && user.id,
    entity: 'mrn_line',
    entityId: lineId,
    action: 'purchasing_set_delivery_location',
    after: { target_store_location_id: targetStoreId },
  }).catch(() => {});

  return { ok: true, id: lineId, target_store_location_id: targetStoreId };
}

async function markLinePurchased(user, id, body = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const lineId = Number(id) || 0;
  const by = actorName(user);
  const purchaseAmt = body.purchase_amount != null && body.purchase_amount !== '' ? num(body.purchase_amount) : null;
  if (purchaseAmt != null && purchaseAmt < 0) fail(400, 'purchase_amount cannot be negative');

  await ws.withTransaction(async (tx) => {
    const line = await lockMrnLine(tx, s, lineId);
    const atBuyingStage = line.approval_status === 'approved' || line.purchase_requested_at != null;
    if (!atBuyingStage) {
      fail(409, `MRN ${line.mrn_no || line.mrn_id} must be approved before marking lines as purchased (current status: ${line.approval_status || 'requested'})`);
    }
    await tx.run(
      `UPDATE ${s}.mrn_lines
          SET purchased_at = CURRENT_TIMESTAMP,
              purchased_by = ?,
              supplier = ?,
              invoice_no = ?,
              invoice_date = ?,
              purchase_amount = ?
        WHERE id = ?`,
      [
        by,
        clean(body.supplier),
        clean(body.invoice_no),
        clean(body.invoice_date),
        purchaseAmt,
        lineId,
      ]
    );
  });

  await authRepo.auditAsync({
    userId: user && user.id,
    entity: 'mrn_line',
    entityId: lineId,
    action: 'purchasing_mark_purchased',
    after: { supplier: clean(body.supplier), invoice_no: clean(body.invoice_no), purchase_amount: purchaseAmt },
  }).catch(() => {});

  return { ok: true, id: lineId };
}

async function clearLinePurchase(user, id) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const lineId = Number(id) || 0;

  await ws.withTransaction(async (tx) => {
    const line = await lockMrnLine(tx, s, lineId);
    if (num(line.qty_received) > 0) {
      fail(409, `Cannot clear purchase details: ${num(line.qty_received)} unit(s) have already been received against this MRN line.`);
    }
    if (await hasActiveGrnForLine(tx, s, lineId)) {
      fail(409, 'Cannot clear purchase details while an active GRN exists for this MRN line.');
    }
    await tx.run(
      `UPDATE ${s}.mrn_lines
          SET purchased_at = NULL, purchased_by = NULL, supplier = NULL,
              invoice_no = NULL, invoice_date = NULL, purchase_amount = NULL
        WHERE id = ?`,
      [lineId]
    );
  });

  await authRepo.auditAsync({
    userId: user && user.id,
    entity: 'mrn_line',
    entityId: lineId,
    action: 'purchasing_clear_purchase',
  }).catch(() => {});

  return { ok: true, message: 'Purchase cleared' };
}

/**
 * Canonical handler for `PATCH /api/stores/mrn/line/:id/route` inside `storesPostgres` `write()` tx.
 */
async function routeLine(repo, req, lineIdRaw) {
  const lineId = idOf(lineIdRaw);
  const lockSql = repo.client === 'postgres' ? ' FOR UPDATE' : '';
  const line = await repo.get(`SELECT * FROM mrn_lines WHERE id = ?${lockSql}`, lineId);
  if (!line) fail(404, 'MRN line not found');
  if (line.is_cancelled) fail(409, 'MRN line is cancelled');

  const b = req.body || {};
  const routeVal = clean(b.supply_route) || 'main_store';
  if (!SUPPLY_ROUTES.includes(routeVal)) {
    fail(400, `Invalid supply_route "${routeVal}". Allowed: ${SUPPLY_ROUTES.join(', ')}`);
  }
  const purchaseSrc = b.purchase_source !== undefined
    ? normalizePurchaseSource(b.purchase_source)
    : (PURCHASE_SOURCES.includes(routeVal) ? routeVal : null);

  if (purchaseSrc !== null && purchaseSrc !== line.purchase_source && num(line.qty_received) > 0) {
    fail(409, 'Cannot change purchase_source after goods have already been received against this MRN line.');
  }

  const actor = actorName(req.user);
  await repo.run(
    `UPDATE mrn_lines
        SET supply_route = ?,
            source_store_location_id = ?,
            purchase_source = COALESCE(?, purchase_source),
            route_assigned_by = ?,
            route_assigned_at = ?,
            route_assigned_reason = ?
      WHERE id = ?`,
    routeVal,
    idOf(b.source_store_location_id) || null,
    purchaseSrc,
    actor,
    new Date().toISOString(),
    clean(b.reason || b.route_assigned_reason) || null,
    line.id
  );
  const updated = await repo.get('SELECT * FROM mrn_lines WHERE id = ?', line.id);
  await repo.audit(req.user, 'mrn_line', line.id, 'route', {
    supply_route: routeVal,
    purchase_source: updated.purchase_source,
    source_store_location_id: updated.source_store_location_id,
  }, clean(b.reason || b.route_assigned_reason));
  return updated;
}

module.exports = {
  PURCHASE_SOURCES,
  SUPPLY_ROUTES,
  PRIORITY_ALIASES,
  normalizePurchaseSource,
  normalizePriority,
  setLineSource,
  setLinePriority,
  setLineDeliveryLocation,
  markLinePurchased,
  clearLinePurchase,
  routeLine,
};
