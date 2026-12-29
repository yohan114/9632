'use strict';

/**
 * Canonical Stock Count, Negative Reconciliation & Reorder-Point Service
 * (PostgreSQL 16+ — Phase 2B).
 *
 * Single authoritative write path unifying all 4 count/reconciliation endpoints
 * and both reorder-point endpoints:
 *  - POST /api/stores/stock/:section/count
 *  - POST /api/stores/counts/:id/approve
 *  - POST /api/store-locations/:id/quick-adjust
 *  - POST /api/stock-cockpit/reconcile-negative
 *  - PUT  /api/stores/stock/:section/level
 *  - POST /api/stores/rebalance/apply-rop
 *
 * Guarantees:
 *  - `SELECT ... FOR UPDATE` on `count_sessions` during approval (concurrent approvals serialize -> 409).
 *  - Independent approval (`noSelf()`) across quick counts, full count sessions, and quick-adjust.
 *  - Posts canonical `COUNT_ADJUSTMENT` deltas via `StockLedgerService.postMovement()` for every
 *    resolved catalogued item, and skips `postMovement()` cleanly when `delta === 0` while still
 *    persisting `store_counts` records.
 *  - Syncs reorder-point changes into `core.stock_item_balances.reorder_point` (and `core.stock_items`).
 *  - Maintains same-transaction legacy mirrors (`store_counts`, `stock_moves`, `store_reorder`,
 *    `general_item_txns`, `store_items`, `stock_ledger`, `products`) while `USE_CANONICAL_VALUATION=false`.
 */

const { hasCap } = require('../../lib/auth');
const { isAdmin } = require('../../lib/access_rules');
const authRepo = require('../../db/repos/authRepo');
const sa = () => require('../../lib/storesAsync');
const { fail, clean, day, idOf } = require('../../lib/storesAsync');
const ItemMasterService = require('./ItemMasterService');
const StockLedgerService = require('./StockLedgerService');

const SECTIONS = Object.freeze(['oil', 'filter', 'tyre', 'battery', 'general']);
const isPgRepo = (repo) => Boolean(repo && repo.client === 'postgres' && typeof repo.coreDb === 'function');
const n2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const n3 = (v) => Math.round((Number(v) || 0) * 1000) / 1000;

const mayApproveCounts = (user) => Boolean(user && (isAdmin(user) || hasCap(user, 'stores.count.approve')));

/**
 * Resolve a physical `core.store_locations.id` from explicit physical ID or legacy workshop store ID.
 */
async function resolvePhysicalStoreId(core, explicitPhysId, legacyStoreId, fallbackPrimaryId = null) {
  const phys = idOf(explicitPhysId);
  if (phys) {
    const row = await core.get('SELECT id FROM core.store_locations WHERE id = ? AND active = TRUE', [phys]);
    if (row) return Number(row.id);
  }
  const leg = idOf(legacyStoreId);
  if (leg) {
    const mapped = await core.get(
      `SELECT l.id FROM core.store_location_mappings m
         JOIN core.store_locations l ON l.id = m.store_location_id
        WHERE m.legacy_store_id = ? AND l.active = TRUE
        ORDER BY m.is_primary DESC, m.id LIMIT 1`,
      [leg]
    );
    if (mapped) return Number(mapped.id);
    const byWs = await core.get(
      `SELECT id FROM core.store_locations WHERE workshop_id = ? AND active = TRUE ORDER BY is_default DESC, id LIMIT 1`,
      [leg]
    );
    if (byWs) return Number(byWs.id);
    const direct = await core.get('SELECT id FROM core.store_locations WHERE id = ? AND active = TRUE', [leg]);
    if (direct) return Number(direct.id);
  }
  const prim = idOf(fallbackPrimaryId);
  if (prim) {
    const row = await core.get('SELECT id FROM core.store_locations WHERE id = ? AND active = TRUE', [prim]);
    if (row) return Number(row.id);
  }
  return null;
}

/**
 * Deterministically resolve an EXISTING canonical `core.stock_items.id` without fabricating
 * phantom catalog rows for uncatalogued legacy free-text keys.
 */
async function resolveExistingStockItemId(core, wsTx, schema, {
  stockItemId = null,
  storeItemId = null,
  productId = null,
  section = null,
  itemKey = null,
  itemName = null,
} = {}) {
  const isCwSchema = !schema || String(schema).toLowerCase() === 'cw';

  // 1. Direct stock_item_id
  const direct = idOf(stockItemId);
  if (direct) {
    const found = await ItemMasterService.getById(core, direct);
    if (found && found.active) return Number(found.id);
  }

  // 2. Store item ID (from explicit arg or latest stock_moves row)
  let resolvedStoreItemId = idOf(storeItemId);
  if (!resolvedStoreItemId && wsTx && section && itemKey) {
    const mv = await wsTx.get(
      `SELECT store_item_id FROM ${schema}.stock_moves
        WHERE section = ? AND item_key = ? AND store_item_id IS NOT NULL
        ORDER BY id DESC LIMIT 1`,
      [section, itemKey]
    ).catch(() => null);
    if (mv && mv.store_item_id) resolvedStoreItemId = Number(mv.store_item_id);
  }

  if (resolvedStoreItemId && wsTx) {
    const si = await wsTx.get(
      `SELECT id, stock_item_id, part_number, name FROM ${schema}.store_items WHERE id = ?`,
      [resolvedStoreItemId]
    ).catch(() => null);
    if (si && idOf(si.stock_item_id)) {
      const found = await ItemMasterService.getById(core, Number(si.stock_item_id));
      if (found && found.active) return Number(found.id);
    }
    if (isCwSchema) {
      const byLeg = await ItemMasterService.resolveItem(core, { storeItemId: resolvedStoreItemId });
      if (byLeg && byLeg.item) return Number(byLeg.item.id);
    } else {
      const bySrc = await core.get(
        `SELECT id FROM core.stock_items WHERE source_table = ? AND source_id = ? AND active IS TRUE LIMIT 1`,
        [`${schema}.store_items`, resolvedStoreItemId]
      );
      if (bySrc) return Number(bySrc.id);
    }
    if (si && clean(si.part_number)) {
      const byPn = await ItemMasterService.resolveItem(core, { partNumber: clean(si.part_number) });
      if (byPn && byPn.item) return Number(byPn.item.id);
    }
  }

  // 3. Oil product ID
  const prodId = idOf(productId);
  if (prodId) {
    const byProd = await ItemMasterService.resolveItem(core, { productId: prodId });
    if (byProd && byProd.item) return Number(byProd.item.id);
  }

  // 4. Exact unique name match (never guesses on ambiguous names)
  const nameClean = clean(itemName);
  if (nameClean) {
    const byName = await ItemMasterService.resolveItem(core, { name: nameClean });
    if (byName && !byName.ambiguous && byName.item) return Number(byName.item.id);
  }

  return null;
}

/**
 * Post canonical `COUNT_ADJUSTMENT` to bring `core.stock_item_balances` to physical `countedQty`.
 * Skips `StockLedgerService.postMovement()` cleanly whenever `Math.abs(delta) <= 0.0005`.
 */
async function postCanonicalCountAdjustment(core, {
  storeLocationId,
  stockItemId,
  countedQty,
  unitCost = null,
  workshopId = null,
  refType = 'store_count',
  refId = null,
  refNo = null,
  sourceTable = 'store_counts',
  sourceId = null,
  notes = 'Physical stock count adjustment',
  idempotencyKey,
  actor = null,
}) {
  const sid = idOf(stockItemId);
  const locId = idOf(storeLocationId);
  if (!sid || !locId) return { skipped: true, reason: 'unresolved' };

  const curRow = await core.get(
    `SELECT on_hand_qty::double precision AS on_hand_qty
       FROM core.stock_item_balances
      WHERE store_id = ? AND stock_item_id = ?`,
    [locId, sid]
  );
  const canonBefore = Number(curRow?.on_hand_qty || 0);
  const canonDelta = n3(Number(countedQty) - canonBefore);
  if (Math.abs(canonDelta) <= 0.0005) {
    return { skipped: true, reason: 'zero_delta', balance: canonBefore };
  }

  const res = await StockLedgerService.postMovement(core, {
    storeLocationId: locId,
    stockItemId: sid,
    txnType: 'COUNT_ADJUSTMENT',
    qtyDelta: canonDelta,
    unitCost: unitCost != null && Number(unitCost) > 0 ? Number(unitCost) : undefined,
    workshopId: idOf(workshopId),
    refType,
    refId: idOf(refId),
    refNo: clean(refNo),
    sourceTable,
    sourceId: idOf(sourceId != null ? sourceId : refId),
    notes,
    idempotencyKey,
    actor,
  });
  return { skipped: false, result: res };
}

/**
 * Sync reorder point (`reorder_point` / `min_stock`) to `core.stock_item_balances`
 * and optionally `core.stock_items`.
 */
async function syncCanonicalReorderPoint(core, { stockItemId, storeLocationId = null, reorderPoint }) {
  const sid = idOf(stockItemId);
  const rop = Number(reorderPoint);
  if (!sid || !Number.isFinite(rop) || rop < 0) return;

  const locId = idOf(storeLocationId);
  if (locId) {
    await core.run(
      `INSERT INTO core.stock_item_balances
         (stock_item_id, store_id, on_hand_qty, reserved_qty, wac_unit_cost, inventory_value_cents, min_stock, reorder_point, updated_at)
       VALUES (?, ?, 0, 0, 0, 0, ?, ?, CURRENT_TIMESTAMP)
       ON CONFLICT (stock_item_id, store_id) DO UPDATE SET
         reorder_point = EXCLUDED.reorder_point,
         min_stock = EXCLUDED.min_stock,
         updated_at = CURRENT_TIMESTAMP`,
      [sid, locId, rop, rop]
    );
  }
  await core.run(
    `UPDATE core.stock_items SET reorder_point = ?, min_stock = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [rop, rop, sid]
  );
}

// ===========================================================================
// 1. Quick Section Count (`POST /api/stores/stock/:section/count`)
// ===========================================================================
async function quickCount(repo, req, access, sectionRaw, deps) {
  const { workshopId, signer, noSelf } = sa();
  const { shelfBalanceAt, loadCountDetail, nextNo } = deps;
  const section = String(sectionRaw || '').toLowerCase();
  if (!SECTIONS.includes(section)) fail(400, 'Invalid inventory section');
  const b = req.body || {};
  const itemKey = clean(b.item_key);
  if (!itemKey) fail(400, 'item_key is required');

  const targetPhys = idOf(b.physical_store_id);
  if (targetPhys) access.assert(targetPhys, 'count');

  const containers = b.containers != null && b.containers !== '' ? Number(b.containers) : null;
  const containerSize = b.container_size != null && b.container_size !== '' ? Number(b.container_size) : null;
  const loose = b.loose_qty != null && b.loose_qty !== '' ? Number(b.loose_qty) : 0;
  const counted = b.counted != null && b.counted !== ''
    ? Number(b.counted)
    : (containers != null && containerSize != null ? containers * containerSize + loose : NaN);
  if (!Number.isFinite(counted) || counted < 0) fail(400, 'counted quantity must be >= 0');

  const storeId = idOf(b.store_id) || await workshopId(repo, req.user);
  const countDate = clean(b.count_date || b.date) || day();
  const note = clean(b.note) || 'Quick count';
  const book = await shelfBalanceAt(repo, storeId, section, itemKey);
  const delta = n3(counted - book);
  const mv = await repo.get(
    'SELECT item_name, unit_price, store_item_id FROM stock_moves WHERE section = ? AND item_key = ? ORDER BY id DESC LIMIT 1',
    section, itemKey
  );
  const itemName = clean(b.item_name) || mv?.item_name || itemKey;

  const countedByUserId = idOf(b.counted_by_user_id || b.counted_by);
  const canIndependentAutoApprove = isAdmin(req.user) || (
    mayApproveCounts(req.user) && countedByUserId && countedByUserId !== Number(req.user.id)
  );

  if (canIndependentAutoApprove) {
    if (!isAdmin(req.user)) {
      const actor = await signer(repo, req.user, 'stores.count.approve', b.stand_in_for);
      noSelf(req.user, countedByUserId, actor, 'approve');
    }

    let resolvedStockId = idOf(b.stock_item_id);
    let physStoreId = targetPhys;
    if (isPgRepo(repo)) {
      const core = repo.coreDb();
      physStoreId = await resolvePhysicalStoreId(core, targetPhys, storeId, access?.primary);
      resolvedStockId = await resolveExistingStockItemId(core, {
        get: (sql, args) => repo.get(sql.replace(new RegExp(`\\b${repo.schema}\\.`, 'g'), ''), ...(args || [])),
      }, repo.schema, {
        stockItemId: b.stock_item_id,
        storeItemId: b.store_item_id || mv?.store_item_id,
        section,
        itemKey,
        itemName,
      });
    }

    const scId = isPgRepo(repo)
      ? await repo.insert(
          `INSERT INTO store_counts (store_id, physical_store_id, stock_item_id, section, item_key, item_name, count_date, book_qty, counted_qty, delta, note, counted_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          storeId, physStoreId || null, resolvedStockId || null, section, itemKey, itemName, countDate, book, counted, delta, note, countedByUserId || req.user.id
        )
      : await repo.insert(
          `INSERT INTO store_counts (store_id, section, item_key, item_name, count_date, book_qty, counted_qty, delta, note, counted_by)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          storeId, section, itemKey, itemName, countDate, book, counted, delta, note, countedByUserId || req.user.id
        );

    if (Math.abs(delta) > 0.0005) {
      if (isPgRepo(repo)) {
        await repo.run(
          `INSERT INTO stock_moves (section, item_key, item_name, store_item_id, kind, qty, unit_price, txn_date, source_table, source_id, counts, store_id, physical_store_id, note)
           VALUES (?, ?, ?, ?, 'adjust', ?, ?, ?, 'store_counts', ?, 1, ?, ?, ?)`,
          section, itemKey, itemName, idOf(b.store_item_id || mv?.store_item_id) || null, delta, mv?.unit_price || null, countDate, scId, storeId, physStoreId || null, note
        );
      } else {
        await repo.run(
          `INSERT INTO stock_moves (section, item_key, item_name, kind, qty, unit_price, txn_date, source_table, source_id, counts, store_id, note)
           VALUES (?, ?, ?, 'adjust', ?, ?, ?, 'store_counts', ?, 1, ?, ?)`,
          section, itemKey, itemName, delta, mv?.unit_price || null, countDate, scId, storeId, note
        );
      }
    }

    if (isPgRepo(repo) && resolvedStockId && physStoreId && Math.abs(delta) > 0.0005) {
      const isCwSchema = !repo.schema || String(repo.schema).toLowerCase() === 'cw';
      await postCanonicalCountAdjustment(repo.coreDb(), {
        storeLocationId: physStoreId,
        stockItemId: resolvedStockId,
        countedQty: counted,
        unitCost: mv?.unit_price != null ? Number(mv.unit_price) : null,
        workshopId: storeId,
        refType: 'store_count',
        refId: scId,
        refNo: `QCNT-${scId}`,
        sourceTable: isCwSchema ? 'store_counts' : `${repo.schema}.store_counts`,
        sourceId: scId,
        notes: note,
        idempotencyKey: `store_count:${repo.schema}:${scId}`,
        actor: req.user,
      });
    }

    await repo.audit(req.user, 'store_count', scId, 'quick_count_approved', { store_id: storeId, section, item_key: itemKey, book, counted, delta });
    return { id: scId, status: 'approved', store_id: storeId, section, item_key: itemKey, book_qty: book, counted_qty: counted, delta };
  }

  const countNo = await nextNo(repo, 'count_sessions', 'count_no', 'CNT-');
  const sid = await repo.insert(
    `INSERT INTO count_sessions (count_no, store_id, kind, scope, status, count_date, note, started_by, submitted_by, submitted_at)
     VALUES (?, ?, ?, 'spot', 'submitted', ?, ?, ?, ?, ?)`,
    countNo, storeId, section, countDate, note, req.user.id, req.user.id, new Date().toISOString()
  );
  await repo.run(
    `INSERT INTO count_lines (session_id, section, item_key, item_name, unit_price, book_start, book_at_count, counted_qty, containers, container_size, loose_qty, note, counted_by, counted_on, counted_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    sid, section, itemKey, itemName, mv?.unit_price || null, book, book, counted, containers, containerSize, loose || null, note, req.user.id, countDate, new Date().toISOString()
  );
  await repo.audit(req.user, 'count_session', sid, 'quick_count_submitted', { count_no: countNo, section, item_key: itemKey, counted });
  return loadCountDetail(repo, sid, req.user);
}

// ===========================================================================
// 2. Full Count Session Approval (`POST /api/stores/counts/:id/approve`)
// ===========================================================================
async function approveCountSession(repo, req, sidRaw, deps) {
  const { signer, noSelf } = sa();
  const { loadCountDetail } = deps;
  const sid = idOf(sidRaw);
  const lockSql = isPgRepo(repo) ? ' FOR UPDATE' : '';

  const session = await repo.get(`SELECT * FROM count_sessions WHERE id = ?${lockSql}`, sid);
  if (!session) fail(404, 'Count session not found');
  if (session.status !== 'submitted') {
    fail(409, `Only submitted count sessions can be approved (current: ${session.status})`);
  }

  const lines = await repo.all('SELECT * FROM count_lines WHERE session_id = ? AND counted_qty IS NOT NULL ORDER BY id ASC', sid);
  const participants = new Set([
    idOf(session.submitted_by),
    idOf(session.started_by),
    ...lines.map((l) => idOf(l.counted_by)),
  ].filter(Boolean));
  for (const pid of participants) {
    noSelf(req.user, pid, { actingFor: null }, 'approve');
  }
  if (!isAdmin(req.user) && (req.body?.stand_in_for || typeof repo.coreDb === 'function')) {
    const actor = await signer(repo, req.user, 'stores.count.approve', req.body?.stand_in_for);
    for (const pid of participants) {
      noSelf(req.user, pid, actor, 'approve');
    }
  }

  const isPg = isPgRepo(repo);
  const core = isPg ? repo.coreDb() : null;
  const isCwSchema = !repo.schema || String(repo.schema).toLowerCase() === 'cw';
  const physStoreId = isPg
    ? await resolvePhysicalStoreId(core, req.body?.physical_store_id, session.store_id, null)
    : null;

  for (const l of lines) {
    const book = l.book_at_count != null ? Number(l.book_at_count) : Number(l.book_start || 0);
    const counted = Number(l.counted_qty);
    const delta = n3(counted - book);

    let resolvedStockId = idOf(l.stock_item_id);
    if (isPg && !resolvedStockId) {
      resolvedStockId = await resolveExistingStockItemId(core, {
        get: (sql, args) => repo.get(sql.replace(new RegExp(`\\b${repo.schema}\\.`, 'g'), ''), ...(args || [])),
      }, repo.schema, {
        stockItemId: l.stock_item_id,
        section: l.section,
        itemKey: l.item_key,
        itemName: l.item_name,
      });
    }

    const scId = isPg
      ? await repo.insert(
          `INSERT INTO store_counts (store_id, physical_store_id, stock_item_id, section, item_key, item_name, count_date, book_qty, counted_qty, delta, note, counted_by, session_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          session.store_id, physStoreId || null, resolvedStockId || null, l.section, l.item_key,
          l.item_name || l.item_key, session.count_date, book, counted, delta,
          l.note || session.note || session.count_no, l.counted_by || req.user.id, sid
        )
      : await repo.insert(
          `INSERT INTO store_counts (store_id, section, item_key, item_name, count_date, book_qty, counted_qty, delta, note, counted_by, session_id)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          session.store_id, l.section, l.item_key, l.item_name || l.item_key, session.count_date,
          book, counted, delta, l.note || session.note || session.count_no, l.counted_by || req.user.id, sid
        );

    if (Math.abs(delta) > 0.0005) {
      if (isPg) {
        await repo.run(
          `INSERT INTO stock_moves (section, item_key, item_name, kind, qty, unit_price, txn_date, source_table, source_id, counts, store_id, physical_store_id, note)
           VALUES (?, ?, ?, 'adjust', ?, ?, ?, 'store_counts', ?, 1, ?, ?, ?)`,
          l.section, l.item_key, l.item_name || l.item_key, delta, l.unit_price || null, session.count_date, scId, session.store_id, physStoreId || null, `Count ${session.count_no}`
        );
      } else {
        await repo.run(
          `INSERT INTO stock_moves (section, item_key, item_name, kind, qty, unit_price, txn_date, source_table, source_id, counts, store_id, note)
           VALUES (?, ?, ?, 'adjust', ?, ?, ?, 'store_counts', ?, 1, ?, ?)`,
          l.section, l.item_key, l.item_name || l.item_key, delta, l.unit_price || null, session.count_date, scId, session.store_id, `Count ${session.count_no}`
        );
      }
    }

    // Guardrail 2: skip StockLedgerService.postMovement() when delta === 0
    if (isPg && resolvedStockId && physStoreId && Math.abs(delta) > 0.0005) {
      await postCanonicalCountAdjustment(core, {
        storeLocationId: physStoreId,
        stockItemId: resolvedStockId,
        countedQty: counted,
        unitCost: l.unit_price != null ? Number(l.unit_price) : null,
        workshopId: session.store_id,
        refType: 'count_session',
        refId: sid,
        refNo: session.count_no,
        sourceTable: isCwSchema ? 'store_counts' : `${repo.schema}.store_counts`,
        sourceId: scId,
        notes: `Count ${session.count_no}: ${l.item_name || l.item_key}`,
        idempotencyKey: `store_count:${repo.schema}:${scId}`,
        actor: req.user,
      });
    }
  }

  await repo.run(
    "UPDATE count_sessions SET status = 'approved', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?",
    req.user.id, new Date().toISOString(), clean(req.body && req.body.note) || null, sid
  );
  await repo.audit(req.user, 'count_session', sid, 'approve', { count_no: session.count_no, posted_lines: lines.length });
  return loadCountDetail(repo, sid, req.user);
}

// ===========================================================================
// 3. Store Location Quick Adjust (`POST /api/store-locations/:id/quick-adjust`)
// ===========================================================================
async function quickAdjustStoreLocation(user, id, body = {}, deps = {}) {
  const { signer, noSelf } = sa();
  const { resolveAccess, getStoreLocationById, workshopDb, coreDb, quantitySql, ADJUST_SECTIONS } = deps;

  const access = await resolveAccess(user);
  access.assert(Number(id), 'count');
  const store = await getStoreLocationById(id);
  if (!store) return null;

  const db = await workshopDb(user);
  const section = String(body.section || 'general').trim();
  if (!ADJUST_SECTIONS.has(section)) {
    fail(400, `Invalid section '${section}'.`);
  }
  const itemName = String(body.item_name || '').trim();
  const itemKey = String(body.item_key || '').trim() || itemName.toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  if (!itemKey || itemKey === 'UNKNOWN') {
    fail(400, 'Valid item_key or item_name is required.');
  }

  const hasCountedQty = body.counted_qty !== undefined && body.counted_qty !== null && body.counted_qty !== '';
  const countedByUserId = idOf(body.counted_by_user_id || body.counted_by);
  if (hasCountedQty && !isAdmin(user)) {
    const actor = body.stand_in_for
      ? await signer(coreDb(), user, 'stores.count.approve', body.stand_in_for)
      : { actingFor: null, name: user?.fullName || user?.full_name || user?.username || null };
    if (countedByUserId) {
      noSelf(user, countedByUserId, actor, 'approve');
    } else {
      const counterLabel = String(body.counted_by || '').trim();
      const selfLabels = [
        user?.username,
        user?.fullName,
        user?.full_name,
        actor?.name,
        actor?.actingFor?.username,
        actor?.actingFor?.full_name,
      ]
        .filter(Boolean)
        .map((v) => String(v).trim().toLowerCase());
      if (!counterLabel || selfLabels.includes(counterLabel.toLowerCase())) {
        fail(403, 'Segregation of duties: someone other than the person who counted physical stock must approve the quick adjustment.', { own_request: true });
      }
    }
  }

  const legacyStoreId = Number(store.workshop_id || 1);
  const today = new Date().toISOString().slice(0, 10);
  const note = String(body.note || 'Site store quick stock adjustment').trim();
  let countResult = null;
  let reorderResult = null;

  const isPg = Boolean(db && db.client === 'postgres');
  const schema = db.schema || 'cw';
  const isCwSchema = String(schema).toLowerCase() === 'cw';

  await db.tx(async (txDb) => {
    await txDb.get("SELECT pg_advisory_xact_lock(hashtext('workshopone:stores'))");
    const coreTx = isPg && typeof txDb.withSchema === 'function' ? txDb.withSchema('core') : null;

    let resolvedStockId = null;
    if (isPg && coreTx) {
      resolvedStockId = await resolveExistingStockItemId(coreTx, {
        get: (sql, args) => txDb.get(sql.replace(new RegExp(`\\b${schema}\\.`, 'g'), ''), ...(args || [])),
      }, schema, {
        stockItemId: body.stock_item_id,
        storeItemId: body.store_item_id,
        section,
        itemKey,
        itemName,
      });
    }

    if (hasCountedQty) {
      const countedQty = Number(body.counted_qty);
      if (!Number.isFinite(countedQty) || countedQty < 0) {
        fail(400, 'Counted / opening balance quantity must be 0 or greater.');
      }
      const balRow = await txDb.get(
        `SELECT COALESCE(SUM(${quantitySql}), 0) AS bal FROM stock_moves WHERE physical_store_id = ? AND section = ? AND item_key = ?`,
        Number(id), section, itemKey
      );
      const bookQty = n2((balRow && balRow.bal) || 0);
      const delta = n2(countedQty - bookQty);

      const ins = isPg
        ? await txDb.get(
            `INSERT INTO store_counts (store_id, physical_store_id, stock_item_id, section, item_key, item_name, count_date, book_qty, counted_qty, delta, note, counted_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             RETURNING id`,
            legacyStoreId, Number(id), resolvedStockId || null, section, itemKey, itemName || itemKey,
            today, bookQty, countedQty, delta, note, countedByUserId || (user ? user.id : null)
          )
        : await txDb.get(
            `INSERT INTO store_counts (store_id, physical_store_id, section, item_key, item_name, count_date, book_qty, counted_qty, delta, note, counted_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             RETURNING id`,
            legacyStoreId, Number(id), section, itemKey, itemName || itemKey,
            today, bookQty, countedQty, delta, note, countedByUserId || (user ? user.id : null)
          );

      if (Math.abs(delta) > 0.0005) {
        await txDb.run(
          `INSERT INTO stock_moves (store_id, physical_store_id, section, kind, item_key, item_name, qty, txn_date, ref, note, source_table, source_id, counts)
           VALUES (?, ?, ?, 'adjust', ?, ?, ?, ?, ?, ?, 'store_counts', ?, 1)`,
          legacyStoreId, Number(id), section, itemKey, itemName || itemKey, delta, today, `COUNT-${ins.id}`, note, ins.id
        );
      }

      if (isPg && coreTx && resolvedStockId && Math.abs(delta) > 0.0005) {
        await postCanonicalCountAdjustment(coreTx, {
          storeLocationId: Number(id),
          stockItemId: resolvedStockId,
          countedQty,
          workshopId: legacyStoreId,
          refType: 'quick_adjust',
          refId: Number(ins.id),
          refNo: `COUNT-${ins.id}`,
          sourceTable: isCwSchema ? 'store_counts' : `${schema}.store_counts`,
          sourceId: Number(ins.id),
          notes: note,
          idempotencyKey: `store_count:${schema}:${ins.id}`,
          actor: user,
        });
      }
      countResult = { book_qty: bookQty, counted_qty: countedQty, delta };
    }

    if (body.reorder_level !== undefined && body.reorder_level !== null && body.reorder_level !== '') {
      const level = Math.max(0, Number(body.reorder_level) || 0);
      const existing = await txDb.get(
        'SELECT id FROM store_reorder WHERE physical_store_id = ? AND section = ? AND item_key = ?',
        Number(id), section, itemKey
      );
      if (existing) {
        await txDb.run(
          'UPDATE store_reorder SET level = ?, set_by = ?, set_at = CURRENT_TIMESTAMP WHERE id = ?',
          level, user ? user.id : null, existing.id
        );
      } else {
        await txDb.run(
          `INSERT INTO store_reorder (store_id, physical_store_id, section, item_key, level, set_by, set_at)
           VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
           ON CONFLICT (store_id, section, item_key) DO UPDATE SET
             physical_store_id = EXCLUDED.physical_store_id,
             level = EXCLUDED.level,
             set_by = EXCLUDED.set_by,
             set_at = CURRENT_TIMESTAMP`,
          legacyStoreId, Number(id), section, itemKey, level, user ? user.id : null
        );
      }
      if (isPg && coreTx && resolvedStockId) {
        await syncCanonicalReorderPoint(coreTx, {
          stockItemId: resolvedStockId,
          storeLocationId: Number(id),
          reorderPoint: level,
        });
      }
      reorderResult = { reorder_level: level };
    }
  });

  return { ok: true, store_id: Number(id), section, item_key: itemKey, count: countResult, reorder: reorderResult };
}

// ===========================================================================
// 4. Stock Cockpit Negative Reconciliation (`POST /api/stock-cockpit/reconcile-negative`)
// ===========================================================================
async function reconcileNegativeItems(items, actor, deps = {}) {
  const { workshopDb, coreDb, slToday, sectionOfCat, itemKeyOf } = deps;
  const list = Array.isArray(items) ? items : [];
  if (!list.length) fail(400, 'Select at least one negative-stock item to reconcile');

  for (const it of list) {
    const type = String((it && it.target_type) || '').trim();
    if (!['general_item', 'oil_product', 'shelf'].includes(type)) {
      fail(400, `Unsupported reconciliation target_type: ${type || '(empty)'}`);
    }
    const counted = Number(it.counted_qty);
    if (!Number.isFinite(counted) || counted < 0) {
      fail(400, 'Physical counted quantity must be a number >= 0');
    }
    const reason = String(it.reason || '').trim();
    if (reason.length < 3) {
      fail(400, 'Reconciliation reason (at least 3 characters) is required');
    }
  }

  const ws = await workshopDb(actor);
  const s = ws.schema;
  const isCwSchema = String(s).toLowerCase() === 'cw';
  const today = slToday();
  const defWs = await coreDb().get('SELECT id FROM core.workshops WHERE is_default = TRUE ORDER BY id LIMIT 1').catch(() => null);
  const defaultStore = Number(defWs?.id || actor?.activeWorkshopId || actor?.workshop_id || 1);
  const results = [];

  await ws.withTransaction(async (tx) => {
    const coreTx = tx.withSchema('core');

    const shelfBalance = async (section, itemKey, storeId) => {
      const r = await tx.get(
        `SELECT COALESCE(SUM(CASE WHEN kind IN ('in','opening','adjust') THEN COALESCE(qty, 0) ELSE -COALESCE(qty, 0) END), 0)::double precision AS bal
           FROM ${s}.stock_moves
          WHERE section = ? AND item_key = ? AND store_id = ? AND COALESCE(counts, 1) = 1`,
        [section, itemKey, storeId]
      );
      return n2(r?.bal || 0);
    };

    const recordShelfAdjustment = async (section, itemKey, itemName, storeId, physStoreId, stockItemId, bookQty, countedQty, note) => {
      const delta = n2(countedQty - bookQty);
      if (Math.abs(delta) <= 0.0005) return null;
      const scRes = await tx.run(
        `INSERT INTO ${s}.store_counts
           (store_id, physical_store_id, stock_item_id, section, item_key, item_name, count_date, book_qty, counted_qty, delta, note, counted_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [storeId, physStoreId || null, stockItemId || null, section, itemKey, itemName, today, bookQty, countedQty, delta, note.slice(0, 200), actor ? actor.id : null],
        { returning: 'id' }
      );
      const scId = Number(scRes.lastInsertRowid);
      await tx.run(
        `INSERT INTO ${s}.stock_moves
           (section, item_key, item_name, kind, qty, txn_date, source_table, source_id, counts, store_id, physical_store_id, note)
         VALUES (?, ?, ?, 'adjust', ?, ?, 'store_counts', ?, 1, ?, ?, ?)`,
        [section, itemKey, itemName, delta, today, scId, storeId, physStoreId || null, note.slice(0, 200)]
      );
      return scId;
    };

    for (let idx = 0; idx < list.length; idx++) {
      const it = list[idx];
      const type = String(it.target_type).trim();
      const counted = n2(it.counted_qty);
      const reason = String(it.reason).trim().slice(0, 180);
      const storeId = Number(it.store_id) || defaultStore;
      const physStoreId = await resolvePhysicalStoreId(coreTx, it.physical_store_id || it.store_location_id, storeId, actor?.store_location_id);
      const note = `NEG-RECON: ${reason}`;

      if (type === 'general_item') {
        const itemId = Number(it.id);
        const si = await tx.get(`SELECT * FROM ${s}.store_items WHERE id = ? FOR UPDATE`, [itemId]);
        if (!si) fail(404, `Store item #${itemId} not found`);

        const prevRow = await tx.get(`SELECT balance_after FROM ${s}.general_item_txns WHERE store_item_id = ? ORDER BY id DESC LIMIT 1`, [si.id]);
        const prev = prevRow ? Number(prevRow.balance_after) : Number(si.balance || 0);
        const delta = n2(counted - prev);
        const gitRes = await tx.run(
          `INSERT INTO ${s}.general_item_txns (store_item_id, txn_type, qty, balance_after, unit_price, ref, txn_date, store_id, physical_store_id)
           VALUES (?, 'adjustment', ?, ?, ?, ?, ?, ?, ?)`,
          [si.id, delta, counted, si.unit_cost || null, note, today, storeId, physStoreId || null],
          { returning: 'id' }
        );
        const gitId = Number(gitRes.lastInsertRowid);
        await tx.run(`UPDATE ${s}.store_items SET balance = ? WHERE id = ?`, [counted, si.id]);

        const sec = sectionOfCat(si.category);
        const itemKey = itemKeyOf(sec, si.name);
        const stockItemId = await resolveExistingStockItemId(coreTx, tx, s, {
          stockItemId: it.stock_item_id || si.stock_item_id,
          storeItemId: si.id,
          section: sec,
          itemKey,
          itemName: si.name,
        });
        const shelfBal = await shelfBalance(sec, itemKey, storeId);
        const scId = await recordShelfAdjustment(sec, itemKey, si.name, storeId, physStoreId, stockItemId, shelfBal, counted, note);

        if (stockItemId && physStoreId) {
          await postCanonicalCountAdjustment(coreTx, {
            storeLocationId: physStoreId,
            stockItemId,
            countedQty: counted,
            unitCost: si.unit_cost != null ? Number(si.unit_cost) : null,
            workshopId: storeId,
            refType: 'reconcile_negative',
            refId: scId || gitId,
            refNo: `NEGRECON-${scId || gitId}`,
            sourceTable: isCwSchema ? 'store_counts' : `${s}.store_counts`,
            sourceId: scId || gitId,
            notes: note,
            idempotencyKey: `neg_recon:${s}:general:${si.id}:${gitId}`,
            actor,
          });
        }
        results.push({ target_type: type, id: Number(si.id), name: si.name, before: prev, after: counted });
      } else if (type === 'oil_product') {
        const prodId = Number(it.id);
        const p = await tx.get('SELECT * FROM core.products WHERE id = ? FOR UPDATE', [prodId]);
        if (!p) fail(404, `Oil product #${prodId} not found`);

        const lastRow = await tx.get(
          `SELECT id, balance_after, CAST(txn_date AS TEXT) AS txn_date FROM ${s}.stock_ledger WHERE product_id = ? AND COALESCE(voided, FALSE) = FALSE ORDER BY id DESC LIMIT 1`,
          [p.id]
        );
        const prev = lastRow ? Number(lastRow.balance_after) : Number(p.stock_qty || 0);
        const delta = n2(counted - prev);
        const effDate = lastRow && lastRow.txn_date && lastRow.txn_date > today ? lastRow.txn_date.slice(0, 10) : today;

        const slRes = await tx.run(
          `INSERT INTO ${s}.stock_ledger (product_id, kind, qty, balance_after, unit_price, txn_date, note, store_id)
           VALUES (?, 'adjustment', ?, ?, ?, ?, ?, ?)`,
          [p.id, delta, counted, p.unit_price || null, effDate, note, storeId],
          { returning: 'id' }
        );
        const slId = Number(slRes.lastInsertRowid);
        await tx.run('UPDATE core.products SET stock_qty = ? WHERE id = ?', [counted, p.id]);

        const oilKey = itemKeyOf('oil', p.name, p.code || p.name);
        const stockItemId = await resolveExistingStockItemId(coreTx, tx, s, {
          stockItemId: it.stock_item_id,
          productId: p.id,
          section: 'oil',
          itemKey: oilKey,
          itemName: p.name,
        });
        const shelfBal = await shelfBalance('oil', oilKey, storeId);
        const scId = await recordShelfAdjustment('oil', oilKey, p.name, storeId, physStoreId, stockItemId, shelfBal, counted, note);

        if (stockItemId && physStoreId) {
          await postCanonicalCountAdjustment(coreTx, {
            storeLocationId: physStoreId,
            stockItemId,
            countedQty: counted,
            unitCost: p.unit_price != null ? Number(p.unit_price) : null,
            workshopId: storeId,
            refType: 'reconcile_negative',
            refId: scId || slId,
            refNo: `NEGRECON-OIL-${scId || slId}`,
            sourceTable: isCwSchema ? 'store_counts' : `${s}.store_counts`,
            sourceId: scId || slId,
            notes: note,
            idempotencyKey: `neg_recon:${s}:oil:${p.id}:${slId}`,
            actor,
          });
        }
        results.push({ target_type: type, id: Number(p.id), name: p.name, before: prev, after: counted });
      } else if (type === 'shelf') {
        const section = String(it.section || '').toLowerCase();
        const itemKey = String(it.item_key || '').trim();
        if (!SECTIONS.includes(section) || !itemKey) {
          fail(400, 'Shelf reconciliation requires valid section and item_key');
        }
        const mv = await tx.get(
          `SELECT item_name, store_item_id, unit_price FROM ${s}.stock_moves WHERE section = ? AND item_key = ? ORDER BY id DESC LIMIT 1`,
          [section, itemKey]
        );
        const itemName = String(it.item_name || mv?.item_name || itemKey);
        const stockItemId = await resolveExistingStockItemId(coreTx, tx, s, {
          stockItemId: it.stock_item_id,
          storeItemId: it.store_item_id || mv?.store_item_id,
          section,
          itemKey,
          itemName,
        });
        const book = await shelfBalance(section, itemKey, storeId);
        const scId = await recordShelfAdjustment(section, itemKey, itemName, storeId, physStoreId, stockItemId, book, counted, note);

        if (stockItemId && physStoreId) {
          await postCanonicalCountAdjustment(coreTx, {
            storeLocationId: physStoreId,
            stockItemId,
            countedQty: counted,
            unitCost: mv?.unit_price != null ? Number(mv.unit_price) : null,
            workshopId: storeId,
            refType: 'reconcile_negative',
            refId: scId || (idx + 1),
            refNo: `NEGRECON-SHF-${scId || (idx + 1)}`,
            sourceTable: isCwSchema ? 'store_counts' : `${s}.store_counts`,
            sourceId: scId || null,
            notes: note,
            idempotencyKey: `neg_recon:${s}:shelf:${section}:${itemKey}:${scId || Date.now()}`,
            actor,
          });
        }
        results.push({ target_type: type, section, item_key: itemKey, store_id: storeId, before: book, after: counted });
      }
    }
  });

  if (actor) {
    await authRepo.auditAsync({
      userId: actor.id,
      entity: 'stock_reconciliation',
      action: 'reconcile_negative',
      reason: String(list[0].reason || '').trim(),
      after: { reconciled: results.length, items: results.slice(0, 30) },
    }).catch(() => {});
  }

  return { ok: true, reconciled: results.length, results };
}

// ===========================================================================
// 5. Reorder Level Sync (`PUT /stock/:section/level` & `POST /rebalance/apply-rop`)
// ===========================================================================
async function setReorderLevel(repo, req, sectionRaw) {
  const { workshopId } = sa();
  const section = String(sectionRaw || '').toLowerCase();
  if (!SECTIONS.includes(section)) fail(400, 'Invalid inventory section');
  const b = req.body || {};
  const itemKey = clean(b.item_key);
  if (!itemKey) fail(400, 'item_key is required');
  const storeId = idOf(b.store_id) || await workshopId(repo, req.user);
  const level = b.level === '' || b.level == null ? 0 : Number(b.level);
  if (!Number.isFinite(level) || level < 0) fail(400, 'Reorder level must be >= 0');

  let physStoreId = idOf(b.physical_store_id || b.store_location_id);
  let resolvedStockId = idOf(b.stock_item_id);
  if (isPgRepo(repo)) {
    const core = repo.coreDb();
    physStoreId = await resolvePhysicalStoreId(core, physStoreId, storeId, null);
    resolvedStockId = await resolveExistingStockItemId(core, {
      get: (sql, args) => repo.get(sql.replace(new RegExp(`\\b${repo.schema}\\.`, 'g'), ''), ...(args || [])),
    }, repo.schema, {
      stockItemId: b.stock_item_id,
      storeItemId: b.store_item_id,
      section,
      itemKey,
      itemName: b.item_name,
    });
  }

  if (level === 0) {
    await repo.run('DELETE FROM store_reorder WHERE store_id = ? AND section = ? AND item_key = ?', storeId, section, itemKey);
    if (isPgRepo(repo) && resolvedStockId) {
      await syncCanonicalReorderPoint(repo.coreDb(), {
        stockItemId: resolvedStockId,
        storeLocationId: physStoreId,
        reorderPoint: 0,
      });
    }
    return { ok: true, store_id: storeId, section, item_key: itemKey, level: null, removed: true };
  }

  const existing = await repo.get('SELECT id FROM store_reorder WHERE store_id = ? AND section = ? AND item_key = ?', storeId, section, itemKey);
  if (existing) {
    await repo.run('UPDATE store_reorder SET level = ?, set_by = ?, set_at = ? WHERE id = ?', level, req.user.id, new Date().toISOString(), existing.id);
  } else if (isPgRepo(repo)) {
    await repo.run(
      'INSERT INTO store_reorder (store_id, physical_store_id, section, item_key, level, set_by, set_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      storeId, physStoreId || null, section, itemKey, level, req.user.id, new Date().toISOString()
    );
  } else {
    await repo.run(
      'INSERT INTO store_reorder (store_id, section, item_key, level, set_by, set_at) VALUES (?, ?, ?, ?, ?, ?)',
      storeId, section, itemKey, level, req.user.id, new Date().toISOString()
    );
  }

  if (isPgRepo(repo) && resolvedStockId) {
    await syncCanonicalReorderPoint(repo.coreDb(), {
      stockItemId: resolvedStockId,
      storeLocationId: physStoreId,
      reorderPoint: level,
    });
  }

  await repo.audit(req.user, 'store_reorder', existing?.id || null, 'set_level', { store_id: storeId, section, item_key: itemKey, level });
  return { ok: true, store_id: storeId, section, item_key: itemKey, level };
}

async function applyReorderPoints(repo, req) {
  const rows = Array.isArray(req.body?.items) ? req.body.items : (req.body?.store_item_id || req.body?.stock_item_id ? [req.body] : []);
  const isPg = isPgRepo(repo);
  const core = isPg ? repo.coreDb() : null;
  let updated = 0;

  for (const r of rows) {
    const storeItemId = idOf(r.store_item_id || r.id);
    const explicitStockId = idOf(r.stock_item_id);
    const rop = Number(r.min_stock ?? r.rop ?? r.reorder_point);
    if ((!storeItemId && !explicitStockId) || !Number.isFinite(rop) || rop < 0) continue;

    if (storeItemId) {
      await repo.run('UPDATE store_items SET min_stock = ? WHERE id = ?', rop, storeItemId);
    }
    if (isPg) {
      const stockId = await resolveExistingStockItemId(core, {
        get: (sql, args) => repo.get(sql.replace(new RegExp(`\\b${repo.schema}\\.`, 'g'), ''), ...(args || [])),
      }, repo.schema, {
        stockItemId: explicitStockId,
        storeItemId,
      });
      const physId = await resolvePhysicalStoreId(
        core,
        r.physical_store_id || r.store_location_id || req.body?.physical_store_id || req.body?.store_location_id,
        r.store_id || req.body?.store_id,
        req.user?.store_location_id
      );
      if (stockId) {
        await syncCanonicalReorderPoint(core, {
          stockItemId: stockId,
          storeLocationId: physId,
          reorderPoint: rop,
        });
      }
    }
    updated++;
  }
  return { ok: true, updated };
}

module.exports = {
  SECTIONS,
  resolvePhysicalStoreId,
  resolveExistingStockItemId,
  postCanonicalCountAdjustment,
  syncCanonicalReorderPoint,
  quickCount,
  approveCountSession,
  quickAdjustStoreLocation,
  reconcileNegativeItems,
  setReorderLevel,
  applyReorderPoints,
};
