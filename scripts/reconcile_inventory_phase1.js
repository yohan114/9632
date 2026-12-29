#!/usr/bin/env node
'use strict';

/**
 * Phase 1A Canonical Inventory Reconciliation Tool (PostgreSQL 16+).
 *
 * Default mode is STRICT READ-ONLY (`--dry-run`):
 *   node scripts/reconcile_inventory_phase1.js [--dry-run] [--out ./reconcile-out]
 *
 * Executes every dry-run query strictly inside `BEGIN TRANSACTION READ ONLY; ... ROLLBACK;`,
 * produces a deterministic plan + `plan_sha256`, and NEVER modifies any database row.
 *
 * Gated write mode requires BOTH a matching SHA-256 from an audited dry-run AND explicit
 * confirmation that a fresh verified backup was taken:
 *   node scripts/reconcile_inventory_phase1.js --apply --confirm-plan <64-hex-sha256> --backup-verified
 *
 * Guarantees:
 *   - Never deletes any rows.
 *   - Never auto-merges `identity()` collision groups (lists them for manual Stores Manager review).
 *   - Never silently zeroes negative balances (surfaces them for physical count sign-off).
 *   - Recomputes `plan_sha256` inside a SERIALIZABLE transaction and aborts with zero writes on drift.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const ItemMasterService = require('../src/services/inventory/ItemMasterService');

function r2(v) {
  return Math.round((Number(v) || 0) * 100) / 100;
}

function r4(v) {
  return Math.round((Number(v) || 0) * 10000) / 10000;
}

function toCents(qty, unitCost) {
  const q = Number(qty) || 0;
  const c = Number(unitCost) || 0;
  if (!(q > 0) || !(c > 0)) return 0;
  return Math.round(q * c * 100);
}

/**
 * Deterministic SHA-256 over the reconciliation plan actions (excludes volatile timestamps).
 */
function computePlanSha256(plan) {
  const canonicalPayload = {
    schema_version: plan.schema_version,
    divergent_store_item_costs: plan.divergent_store_item_costs,
    unlinked_cw_store_items: plan.unlinked_cw_store_items,
    unlinked_mtr_store_item_ids: plan.unlinked_mtr_store_item_ids,
    unregistered_workshop_tools_count: plan.unregistered_workshop_tools_count,
    ghost_rejected_grn_moves: plan.ghost_rejected_grn_moves,
    balance_wac_updates: plan.balance_wac_updates,
    store1_missing_linked_balances: plan.store1_missing_linked_balances,
    stock_item_vs_balance_drifts: plan.stock_item_vs_balance_drifts,
    negative_balances_for_signoff: plan.negative_balances_for_signoff,
  };
  return crypto.createHash('sha256').update(JSON.stringify(canonicalPayload)).digest('hex');
}

async function collectPlanFromTx(tx) {
  // 1. Divergent store_items unit costs (core / mtr vs authoritative cw.store_items)
  const divergentRows = await tx.all(`
    SELECT w.id::bigint AS store_item_id,
           w.item_no,
           w.name,
           c.unit_cost::double precision AS core_unit_cost,
           w.unit_cost::double precision AS cw_unit_cost,
           m.unit_cost::double precision AS mtr_unit_cost,
           COALESCE(
             (SELECT g.unit_price::double precision
                FROM cw.grn g
               WHERE g.store_item_id = w.id AND g.unit_price IS NOT NULL AND LOWER(COALESCE(g.status, '')) <> 'rejected'
               ORDER BY g.id DESC LIMIT 1),
             (SELECT g.unit_price::double precision
                FROM cw.grn g
               WHERE LOWER(TRIM(g.description)) = LOWER(TRIM(w.name)) AND g.unit_price IS NOT NULL AND LOWER(COALESCE(g.status, '')) <> 'rejected'
               ORDER BY g.id DESC LIMIT 1)
           ) AS latest_grn_price
      FROM cw.store_items w
      LEFT JOIN core.store_items c ON c.id = w.id
      LEFT JOIN mtr.store_items m ON m.id = w.id
     WHERE (c.id IS NOT NULL AND COALESCE(c.unit_cost, 0) IS DISTINCT FROM COALESCE(w.unit_cost, 0))
        OR (m.id IS NOT NULL AND COALESCE(m.unit_cost, 0) IS DISTINCT FROM COALESCE(w.unit_cost, 0))
     ORDER BY w.id ASC
  `);

  const divergentStoreItemCosts = divergentRows.map((r) => ({
    store_item_id: Number(r.store_item_id),
    item_no: r.item_no || null,
    name: r.name,
    core_unit_cost: r2(r.core_unit_cost),
    cw_unit_cost: r2(r.cw_unit_cost),
    mtr_unit_cost: r.mtr_unit_cost != null ? r2(r.mtr_unit_cost) : null,
    latest_grn_price: r.latest_grn_price != null ? r2(r.latest_grn_price) : null,
    authoritative_unit_cost: r2(r.cw_unit_cost),
  }));

  // 2. Unlinked cw.store_items (missing stock_item_id or missing core.stock_items)
  const unlinkedCwRows = await tx.all(`
    SELECT w.id::bigint AS store_item_id,
           w.item_no,
           w.name,
           w.part_number,
           w.category,
           w.category_id::bigint AS category_id,
           w.unit,
           w.rack,
           COALESCE(w.is_general, FALSE) AS is_general,
           COALESCE(w.min_stock, 0)::double precision AS min_stock,
           COALESCE(w.unit_cost, 0)::double precision AS unit_cost,
           w.stock_item_id::bigint AS existing_stock_item_id,
           (SELECT st.id::bigint FROM core.stock_items st WHERE st.source_table = 'store_items' AND st.source_id = w.id LIMIT 1) AS matched_stock_item_id
      FROM cw.store_items w
     WHERE w.stock_item_id IS NULL
        OR NOT EXISTS (SELECT 1 FROM core.stock_items st WHERE st.id = w.stock_item_id)
     ORDER BY w.id ASC
  `);

  const unlinkedCwStoreItems = unlinkedCwRows.map((r) => ({
    store_item_id: Number(r.store_item_id),
    item_no: r.item_no || null,
    name: r.name,
    part_number: r.part_number || null,
    category: r.category || null,
    category_id: r.category_id != null ? Number(r.category_id) : null,
    unit: r.unit || 'nos',
    rack: r.rack || null,
    is_general: Boolean(r.is_general),
    min_stock: r2(r.min_stock),
    unit_cost: r2(r.unit_cost),
    matched_stock_item_id: r.matched_stock_item_id != null ? Number(r.matched_stock_item_id) : null,
  }));

  // 2b. mtr.store_items missing or mismatched stock_item_id vs cw.store_items
  const unlinkedMtrRows = await tx.all(`
    SELECT m.id::bigint AS store_item_id
      FROM mtr.store_items m
      JOIN cw.store_items w ON w.id = m.id
     WHERE w.stock_item_id IS NOT NULL
       AND m.stock_item_id IS DISTINCT FROM w.stock_item_id
     ORDER BY m.id ASC
  `);
  const unlinkedMtrStoreItemIds = unlinkedMtrRows.map((r) => Number(r.store_item_id));

  // 2c. Unregistered cw.workshop_tools count (informational for Phase 1 / Phase 2 tool onboarding)
  let unregisteredWorkshopToolsCount = 0;
  try {
    const toolRow = await tx.get(`
      SELECT COUNT(*)::int AS cnt
        FROM cw.workshop_tools wt
       WHERE NOT EXISTS (
         SELECT 1 FROM core.stock_items st
          WHERE st.source_table = 'workshop_tools' AND st.source_id = wt.id
       )
    `);
    unregisteredWorkshopToolsCount = Number(toolRow?.cnt || 0);
  } catch (_) {
    unregisteredWorkshopToolsCount = 0;
  }

  // 3. Ghost rejected GRN moves (cw.grn status='rejected' or rejected voucher with live stock_moves counts=1
  //    not yet offset by a phase1_ghost_grn_reversal move)
  const ghostGrnRows = await tx.all(`
    SELECT g.id::bigint AS grn_id,
           g.grn_no,
           g.description,
           g.qty::double precision AS grn_qty,
           COALESCE(g.unit_price, 0)::double precision AS unit_price,
           sm.id::bigint AS move_id,
           sm.section,
           sm.item_key,
           sm.item_name,
           sm.store_item_id::bigint AS store_item_id,
           sm.store_id::bigint AS legacy_store_id,
           sm.physical_store_id::bigint AS physical_store_id,
           sm.qty::double precision AS move_qty
      FROM cw.grn g
      LEFT JOIN cw.grn_vouchers gv ON gv.id = g.voucher_id
      JOIN cw.stock_moves sm ON sm.source_table = 'grn' AND sm.source_id = g.id AND COALESCE(sm.counts, 1) = 1
     WHERE (LOWER(COALESCE(g.status, '')) = 'rejected' OR LOWER(COALESCE(gv.status, '')) = 'rejected')
       AND NOT EXISTS (
         SELECT 1 FROM cw.stock_moves rev
          WHERE rev.source_table = 'phase1_ghost_grn_reversal'
            AND rev.source_id = g.id
       )
     ORDER BY g.id ASC, sm.id ASC
  `);

  const ghostRejectedGrnMoves = ghostGrnRows.map((r) => ({
    grn_id: Number(r.grn_id),
    grn_no: r.grn_no || null,
    description: r.description || r.item_name || null,
    grn_qty: r4(r.grn_qty),
    unit_price: r2(r.unit_price),
    move_id: Number(r.move_id),
    section: r.section,
    item_key: r.item_key,
    item_name: r.item_name || r.description || null,
    store_item_id: r.store_item_id != null ? Number(r.store_item_id) : null,
    legacy_store_id: r.legacy_store_id != null ? Number(r.legacy_store_id) : null,
    physical_store_id: r.physical_store_id != null ? Number(r.physical_store_id) : null,
    move_qty: r4(r.move_qty),
  }));

  // 4a. Balance WAC & inventory_value_cents updates on core.stock_item_balances
  const balanceRows = await tx.all(`
    SELECT sb.stock_item_id::bigint AS stock_item_id,
           sb.store_id::bigint AS store_id,
           sb.on_hand_qty::double precision AS on_hand_qty,
           sb.wac_unit_cost::double precision AS current_wac,
           sb.inventory_value_cents::bigint AS current_value_cents,
           sb.min_stock::double precision AS current_min_stock,
           sb.reorder_point::double precision AS current_reorder_point,
           sb.last_txn_id::bigint AS last_txn_id,
           st.code,
           st.name,
           st.section,
           st.item_type,
           st.source_table,
           st.source_id::bigint AS source_id,
           COALESCE(st.min_stock, 0)::double precision AS item_min_stock,
           COALESCE(st.reorder_point, 0)::double precision AS item_reorder_point,
           COALESCE(
             NULLIF(w.unit_cost, 0),
             NULLIF(p.unit_price, 0),
             NULLIF(fs.unit_cost, 0),
             NULLIF(st.unit_price, 0),
             0
           )::double precision AS authoritative_cost
      FROM core.stock_item_balances sb
      JOIN core.stock_items st ON st.id = sb.stock_item_id
      LEFT JOIN cw.store_items w ON st.source_table = 'store_items' AND w.id = st.source_id
      LEFT JOIN core.products p ON st.source_table = 'products' AND p.id = st.source_id
      LEFT JOIN cw.filter_stock fs ON st.source_table = 'filter_stock' AND fs.id = st.source_id
     ORDER BY sb.store_id ASC, sb.stock_item_id ASC
  `);

  const balanceWacUpdates = [];
  const negativeBalancesForSignoff = [];
  let currentTotalPositiveCents = 0;
  let proposedTotalPositiveCents = 0;
  let totalNegativeExposureCents = 0;

  for (const r of balanceRows) {
    const qty = r4(r.on_hand_qty);
    const curWac = r4(r.current_wac);
    const curValCents = Number(r.current_value_cents || 0);
    const authCost = r4(r.authoritative_cost);
    const propValCents = toCents(qty, authCost);
    const propMin = r4(Math.max(Number(r.current_min_stock || 0), Number(r.item_min_stock || 0)));
    const propReorder = r4(Math.max(Number(r.current_reorder_point || 0), Number(r.item_reorder_point || 0), propMin));

    if (qty > 0) {
      currentTotalPositiveCents += curValCents;
      proposedTotalPositiveCents += propValCents;
    } else if (qty < 0) {
      const negCents = Math.round(qty * authCost * 100);
      totalNegativeExposureCents += negCents;
      negativeBalancesForSignoff.push({
        stock_item_id: Number(r.stock_item_id),
        store_id: Number(r.store_id),
        code: r.code,
        name: r.name,
        section: r.section,
        on_hand_qty: qty,
        authoritative_cost: authCost,
        exposure_lkr: r2(negCents / 100),
      });
    }

    const needsOpeningTxn = Math.abs(qty) > 0.0001 && r.last_txn_id == null;
    const wacDiffers = Math.abs(curWac - authCost) > 0.0001;
    const centsDiffers = curValCents !== propValCents;
    const levelsDiffer = Math.abs(Number(r.current_min_stock || 0) - propMin) > 0.0001
      || Math.abs(Number(r.current_reorder_point || 0) - propReorder) > 0.0001;

    if (needsOpeningTxn || wacDiffers || centsDiffers || levelsDiffer) {
      balanceWacUpdates.push({
        stock_item_id: Number(r.stock_item_id),
        store_id: Number(r.store_id),
        on_hand_qty: qty,
        current_wac: curWac,
        proposed_wac: authCost,
        current_value_cents: curValCents,
        proposed_value_cents: propValCents,
        proposed_min_stock: propMin,
        proposed_reorder_point: propReorder,
        needs_opening_txn: needsOpeningTxn,
      });
    }
  }

  // 4b. Main Store (store_type='MAIN_STORE', id=1 on production) unambiguous linked stock_moves
  //     missing a core.stock_item_balances row
  const mainStoreRow = await tx.get(
    `SELECT id::bigint AS id FROM core.store_locations WHERE store_type = 'MAIN_STORE' AND active IS TRUE ORDER BY id ASC LIMIT 1`
  );
  const mainStoreId = mainStoreRow ? Number(mainStoreRow.id) : 1;

  const store1Rows = await tx.all(`
    SELECT st.id::bigint AS stock_item_id,
           ?::bigint AS store_id,
           st.code,
           st.name,
           st.section,
           ROUND(SUM(CASE WHEN sm.kind IN ('in','opening','adjust') THEN sm.qty ELSE -sm.qty END)::numeric, 4)::double precision AS signed_qty,
           COALESCE(
             NULLIF(w.unit_cost, 0),
             (ARRAY_AGG(sm.unit_price ORDER BY sm.id DESC) FILTER (WHERE sm.unit_price IS NOT NULL AND sm.unit_price > 0))[1],
             NULLIF(st.unit_price, 0),
             0
           )::double precision AS authoritative_cost
      FROM cw.stock_moves sm
      JOIN cw.store_items w ON w.id = sm.store_item_id
      JOIN core.stock_items st ON st.id = w.stock_item_id
     WHERE sm.physical_store_id = ?
       AND COALESCE(sm.counts, 1) = 1
       AND sm.store_item_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM core.stock_item_balances sb
          WHERE sb.stock_item_id = st.id AND sb.store_id = ?
       )
     GROUP BY st.id, st.code, st.name, st.section, w.unit_cost, st.unit_price
    HAVING ABS(SUM(CASE WHEN sm.kind IN ('in','opening','adjust') THEN sm.qty ELSE -sm.qty END)) > 0.0001
     ORDER BY st.id ASC
  `, [mainStoreId, mainStoreId, mainStoreId]);

  const store1MissingLinkedBalances = store1Rows.map((r) => {
    const qty = r4(r.signed_qty);
    const cost = r4(r.authoritative_cost);
    const valCents = toCents(qty, cost);
    if (qty > 0) proposedTotalPositiveCents += valCents;
    return {
      stock_item_id: Number(r.stock_item_id),
      store_id: mainStoreId,
      code: r.code,
      name: r.name,
      section: r.section,
      on_hand_qty: qty,
      proposed_wac: cost,
      proposed_value_cents: valCents,
    };
  });

  // 4c. core.stock_items.on_hand_qty vs SUM(core.stock_item_balances.on_hand_qty) drift
  const driftRows = await tx.all(`
    SELECT st.id::bigint AS stock_item_id,
           st.code,
           st.name,
           st.section,
           COALESCE(st.on_hand_qty, 0)::double precision AS stock_item_qty,
           COALESCE(SUM(sb.on_hand_qty), 0)::double precision AS sum_balances_qty
      FROM core.stock_items st
      LEFT JOIN core.stock_item_balances sb ON sb.stock_item_id = st.id
     GROUP BY st.id, st.code, st.name, st.section, st.on_hand_qty
    HAVING ABS(COALESCE(st.on_hand_qty, 0) - COALESCE(SUM(sb.on_hand_qty), 0)) > 0.0001
     ORDER BY st.id ASC
  `);

  const stockItemVsBalanceDrifts = driftRows.map((r) => ({
    stock_item_id: Number(r.stock_item_id),
    code: r.code,
    name: r.name,
    section: r.section,
    stock_item_qty: r4(r.stock_item_qty),
    sum_balances_qty: r4(r.sum_balances_qty),
  }));

  // 5. Read-only identity() collision groups (NEVER auto-merged)
  const collisionRows = await tx.all(`
    SELECT LOWER(REGEXP_REPLACE(TRIM(COALESCE(NULLIF(TRIM(part_number), ''), name, '')), '[^a-zA-Z0-9]+', '', 'g')) AS ident_key,
           COUNT(*)::int AS cnt,
           ARRAY_AGG(id::bigint ORDER BY id ASC) AS store_item_ids,
           ARRAY_AGG(name ORDER BY id ASC) AS names
      FROM cw.store_items
     GROUP BY 1
    HAVING COUNT(*) > 1
     ORDER BY COUNT(*) DESC, 1 ASC
  `);

  const identityCollisionsForReview = collisionRows.map((r) => ({
    ident_key: r.ident_key,
    count: Number(r.cnt),
    store_item_ids: (r.store_item_ids || []).map(Number),
    names: r.names || [],
  }));

  const plan = {
    schema_version: 'phase1a-reconcile-v1',
    generated_at: new Date().toISOString(),
    summary: {
      divergent_store_item_costs: divergentStoreItemCosts.length,
      unlinked_cw_store_items: unlinkedCwStoreItems.length,
      unlinked_mtr_store_items: unlinkedMtrStoreItemIds.length,
      unregistered_workshop_tools: unregisteredWorkshopToolsCount,
      ghost_rejected_grn_moves: ghostRejectedGrnMoves.length,
      balance_wac_updates: balanceWacUpdates.length,
      store1_missing_linked_balances: store1MissingLinkedBalances.length,
      stock_item_vs_balance_drifts: stockItemVsBalanceDrifts.length,
      negative_balances_for_signoff: negativeBalancesForSignoff.length,
      identity_collisions_for_review: identityCollisionsForReview.length,
      current_positive_valuation_lkr: r2(currentTotalPositiveCents / 100),
      proposed_positive_valuation_lkr: r2(proposedTotalPositiveCents / 100),
      negative_exposure_lkr: r2(totalNegativeExposureCents / 100),
    },
    divergent_store_item_costs: divergentStoreItemCosts,
    unlinked_cw_store_items: unlinkedCwStoreItems,
    unlinked_mtr_store_item_ids: unlinkedMtrStoreItemIds,
    unregistered_workshop_tools_count: unregisteredWorkshopToolsCount,
    ghost_rejected_grn_moves: ghostRejectedGrnMoves,
    balance_wac_updates: balanceWacUpdates,
    store1_missing_linked_balances: store1MissingLinkedBalances,
    stock_item_vs_balance_drifts: stockItemVsBalanceDrifts,
    negative_balances_for_signoff: negativeBalancesForSignoff,
    identity_collisions_for_review: identityCollisionsForReview,
  };

  plan.plan_sha256 = computePlanSha256(plan);
  return plan;
}

/**
 * Strictly read-only dry-run plan builder.
 * Runs inside `BEGIN TRANSACTION READ ONLY; ... ROLLBACK;` unless `inExistingTx: true`.
 */
async function buildReconciliationPlan(db, { inExistingTx = false } = {}) {
  if (inExistingTx) {
    return collectPlanFromTx(db);
  }
  let plan;
  const sentinel = Symbol('READ_ONLY_ROLLBACK');
  try {
    await db.withTransaction(async (tx) => {
      await tx.query('SET TRANSACTION READ ONLY');
      plan = await collectPlanFromTx(tx);
      throw sentinel;
    });
  } catch (err) {
    if (err !== sentinel) throw err;
  }
  return plan;
}

/**
 * Gated atomic apply of an approved Phase 1 reconciliation plan.
 * Aborts with zero writes if `confirmPlanSha256` does not match the live DB state
 * inside a SERIALIZABLE transaction or if `backupVerified` is not explicitly true.
 */
async function applyReconciliationPlan(db, options = {}) {
  const {
    confirmPlanSha256,
    backupVerified = false,
    actorUserId = null,
    actorName = 'reconcile_inventory_phase1',
  } = options;

  if (!backupVerified) {
    const err = new Error('Refusing --apply without --backup-verified confirmation.');
    err.code = 'BACKUP_NOT_VERIFIED';
    throw err;
  }
  const expectedSha = String(confirmPlanSha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expectedSha)) {
    const err = new Error('Refusing --apply without a valid 64-character --confirm-plan <sha256>.');
    err.code = 'INVALID_CONFIRM_PLAN';
    throw err;
  }

  return db.withTransaction(async (tx) => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');
    const livePlan = await buildReconciliationPlan(tx, { inExistingTx: true });
    if (livePlan.plan_sha256 !== expectedSha) {
      const err = new Error(
        `Plan hash mismatch (live=${livePlan.plan_sha256}, confirmed=${expectedSha}). Re-run --dry-run to review live changes before applying.`
      );
      err.code = 'PLAN_HASH_MISMATCH';
      err.live_plan_sha256 = livePlan.plan_sha256;
      throw err;
    }

    const stats = {
      plan_sha256: livePlan.plan_sha256,
      synced_store_item_costs: 0,
      linked_cw_store_items: 0,
      linked_mtr_store_items: 0,
      ghost_grn_moves_reversed: 0,
      balances_updated: 0,
      store1_balances_seeded: 0,
      opening_txns_posted: 0,
      aliases_seeded: 0,
      drifts_resolved: 0,
    };

    const actor = { id: actorUserId, name: actorName };
    const today = new Date().toISOString().slice(0, 10);

    // 1. Sync authoritative cw.store_items.unit_cost -> core.store_items & mtr.store_items
    for (const row of livePlan.divergent_store_item_costs) {
      await tx.run(`UPDATE core.store_items SET unit_cost = ? WHERE id = ?`, [row.authoritative_unit_cost, row.store_item_id]);
      await tx.run(`UPDATE mtr.store_items SET unit_cost = ? WHERE id = ?`, [row.authoritative_unit_cost, row.store_item_id]);
      stats.synced_store_item_costs++;
    }

    const defStoreRow = await tx.get(
      `SELECT id FROM core.store_locations WHERE active IS TRUE ORDER BY CASE WHEN id = 2 THEN 0 ELSE 1 END, is_default DESC, id ASC LIMIT 1`
    );
    const defaultStoreId = defStoreRow ? Number(defStoreRow.id) : null;

    // 2. Link / register unlinked cw.store_items into core.stock_items + core.item_aliases
    for (const row of livePlan.unlinked_cw_store_items) {
      let stockItemId = row.matched_stock_item_id;
      if (!stockItemId) {
        const created = await ItemMasterService.createItem(tx, {
          name: row.name,
          item_type: ItemMasterService.inferItemType({ section: row.category, isGeneral: row.is_general }),
          part_number: row.part_number || undefined,
          category_id: row.category_id,
          unit: row.unit,
          rack: row.rack,
          min_stock: row.min_stock,
          reorder_point: row.min_stock,
          default_wac_unit_cost: row.unit_cost,
          source_table: 'store_items',
          source_id: row.store_item_id,
          legacy_store_item_id: row.store_item_id,
          store_location_id: defaultStoreId,
        }, actor);
        stockItemId = created.id;
      }
      await tx.run(`UPDATE cw.store_items SET stock_item_id = ? WHERE id = ?`, [stockItemId, row.store_item_id]);
      await tx.run(`UPDATE core.store_items SET stock_item_id = ? WHERE id = ?`, [stockItemId, row.store_item_id]);
      await tx.run(`UPDATE mtr.store_items SET stock_item_id = ? WHERE id = ?`, [stockItemId, row.store_item_id]);
      stats.linked_cw_store_items++;
    }

    // 2b. Sync mtr.store_items.stock_item_id from cw.store_items
    if (livePlan.unlinked_mtr_store_item_ids.length) {
      const mtrRes = await tx.run(`
        UPDATE mtr.store_items m
           SET stock_item_id = w.stock_item_id
          FROM cw.store_items w
         WHERE w.id = m.id
           AND w.stock_item_id IS NOT NULL
           AND m.stock_item_id IS DISTINCT FROM w.stock_item_id
      `);
      stats.linked_mtr_store_items = Number(mtrRes.changes || 0);
    }

    // 3. Seed baseline core.item_aliases idempotently for existing core.stock_items
    const pnAliasRes = await tx.run(`
      INSERT INTO core.item_aliases (stock_item_id, alias_type, alias_value, alias_norm, is_primary, created_by)
      SELECT id, 'part_number', part_number, part_number_norm, TRUE, ?
        FROM core.stock_items
       WHERE NULLIF(TRIM(part_number), '') IS NOT NULL
         AND NULLIF(TRIM(part_number_norm), '') IS NOT NULL
      ON CONFLICT DO NOTHING
    `, [actorUserId]);
    const nameAliasRes = await tx.run(`
      INSERT INTO core.item_aliases (stock_item_id, alias_type, alias_value, alias_norm, is_primary, created_by)
      SELECT id, 'legacy_name', TRIM(name), LOWER(REGEXP_REPLACE(TRIM(name), '\\s+', ' ', 'g')), TRUE, ?
        FROM core.stock_items
       WHERE NULLIF(TRIM(name), '') IS NOT NULL
      ON CONFLICT DO NOTHING
    `, [actorUserId]);
    const siAliasRes = await tx.run(`
      INSERT INTO core.item_aliases (stock_item_id, alias_type, alias_value, alias_norm, source_table, source_id, is_primary, created_by)
      SELECT id, 'legacy_store_item_id', source_id::text, source_id::text, 'store_items', source_id, FALSE, ?
        FROM core.stock_items
       WHERE source_table = 'store_items' AND source_id IS NOT NULL
      ON CONFLICT DO NOTHING
    `, [actorUserId]);
    const prodAliasRes = await tx.run(`
      INSERT INTO core.item_aliases (stock_item_id, alias_type, alias_value, alias_norm, source_table, source_id, is_primary, created_by)
      SELECT id, 'legacy_product_id', source_id::text, source_id::text, 'products', source_id, FALSE, ?
        FROM core.stock_items
       WHERE source_table = 'products' AND source_id IS NOT NULL
      ON CONFLICT DO NOTHING
    `, [actorUserId]);
    stats.aliases_seeded = Number(pnAliasRes.changes || 0)
      + Number(nameAliasRes.changes || 0)
      + Number(siAliasRes.changes || 0)
      + Number(prodAliasRes.changes || 0);

    // 4. Neutralize ghost rejected GRN moves with offsetting adjust rows (never deletes)
    for (const g of livePlan.ghost_rejected_grn_moves) {
      const negQty = -Math.abs(g.move_qty);
      await tx.run(`
        INSERT INTO cw.stock_moves
          (section, kind, item_key, item_name, qty, unit_price, txn_date,
           store_item_id, ref, note, source_table, source_id, counts, grn_id, store_id, physical_store_id)
        VALUES (?, 'adjust', ?, ?, ?, ?, ?,
                ?, ?, ?, 'phase1_ghost_grn_reversal', ?, 1, ?, ?, ?)
      `, [
        g.section,
        g.item_key,
        g.item_name,
        negQty,
        g.unit_price,
        today,
        g.store_item_id,
        `PHASE1-REV-${g.grn_no || g.grn_id}`,
        `Phase 1 audited reversal of ghost stock_move #${g.move_id} for rejected GRN #${g.grn_id}`,
        g.grn_id,
        g.grn_id,
        g.legacy_store_id,
        g.physical_store_id,
      ]);
      stats.ghost_grn_moves_reversed++;
    }

    // 5. Update core.stock_item_balances WAC/cents/levels & post idempotent OPENING_BALANCE txns
    const postOpeningIfNeeded = async ({ stock_item_id, store_id, on_hand_qty, proposed_wac, proposed_value_cents }) => {
      const idemKey = `phase1-opening:${store_id}:${stock_item_id}`;
      const existingTxn = await tx.get(
        `SELECT id FROM core.stock_transactions WHERE idempotency_key = ? LIMIT 1`,
        [idemKey]
      );
      if (existingTxn) return Number(existingTxn.id);

      const stRow = await tx.get(`SELECT part_number FROM core.stock_items WHERE id = ?`, [stock_item_id]);
      const locRow = await tx.get(`SELECT workshop_id FROM core.store_locations WHERE id = ?`, [store_id]);
      const txnNo = `P1OB-${today.replace(/-/g, '')}-S${store_id}-I${stock_item_id}`;
      const valDelta = r2(on_hand_qty * proposed_wac);
      const inserted = await tx.get(`
        INSERT INTO core.stock_transactions
          (txn_no, stock_item_id, part_number, store_id, workshop_id, txn_type,
           qty_delta, balance_before, balance_after, unit_cost, total_value,
           value_delta, wac_before, wac_after,
           ref_type, ref_id, ref_no, source_table, source_id, idempotency_key,
           notes, created_by, created_by_name)
        VALUES (?, ?, ?, ?, ?, 'OPENING_BALANCE',
                ?, 0, ?, ?, ?,
                ?, 0, ?,
                'phase1_reconcile', ?, ?, 'stock_item_balances', ?, ?,
                ?, ?, ?)
        RETURNING id
      `, [
        txnNo,
        stock_item_id,
        stRow?.part_number || null,
        store_id,
        locRow?.workshop_id || null,
        on_hand_qty,
        on_hand_qty,
        proposed_wac,
        r2(proposed_value_cents / 100),
        valDelta,
        proposed_wac,
        stock_item_id,
        txnNo,
        stock_item_id,
        idemKey,
        `Phase 1 audited opening balance seed (plan ${livePlan.plan_sha256.slice(0, 12)})`,
        actorUserId,
        actorName,
      ]);
      stats.opening_txns_posted++;
      return Number(inserted.id);
    };

    for (const row of livePlan.balance_wac_updates) {
      let txnId = null;
      if (row.needs_opening_txn) {
        txnId = await postOpeningIfNeeded(row);
      }
      await tx.run(`
        UPDATE core.stock_item_balances
           SET wac_unit_cost = ?,
               inventory_value_cents = ?,
               min_stock = ?,
               reorder_point = ?,
               baseline_date = COALESCE(baseline_date, ?::date),
               last_txn_id = COALESCE(?, last_txn_id),
               updated_at = CURRENT_TIMESTAMP
         WHERE stock_item_id = ? AND store_id = ?
      `, [
        row.proposed_wac,
        row.proposed_value_cents,
        row.proposed_min_stock,
        row.proposed_reorder_point,
        today,
        txnId,
        row.stock_item_id,
        row.store_id,
      ]);
      stats.balances_updated++;
    }

    // 5b. Seed Store 1 (MAIN-STORES) unambiguous linked balances
    for (const row of livePlan.store1_missing_linked_balances) {
      const txnId = await postOpeningIfNeeded(row);
      await tx.run(`
        INSERT INTO core.stock_item_balances
          (stock_item_id, store_id, on_hand_qty, reserved_qty, wac_unit_cost, inventory_value_cents,
           baseline_date, last_txn_id, updated_at)
        VALUES (?, ?, ?, 0, ?, ?, ?::date, ?, CURRENT_TIMESTAMP)
        ON CONFLICT (stock_item_id, store_id) DO NOTHING
      `, [row.stock_item_id, row.store_id, row.on_hand_qty, row.proposed_wac, row.proposed_value_cents, today, txnId]);
      stats.store1_balances_seeded++;
    }

    // 6. Synchronize core.stock_items.on_hand_qty & default_wac_unit_cost from core.stock_item_balances
    const syncItemsRes = await tx.run(`
      WITH agg AS (
        SELECT st.id AS stock_item_id,
               COALESCE(SUM(sb.on_hand_qty), 0) AS total_qty,
               COALESCE(MAX(sb.wac_unit_cost), 0) AS max_wac
          FROM core.stock_items st
          LEFT JOIN core.stock_item_balances sb ON sb.stock_item_id = st.id
         GROUP BY st.id
      )
      UPDATE core.stock_items st
         SET on_hand_qty = agg.total_qty,
             default_wac_unit_cost = CASE WHEN agg.max_wac > 0 THEN agg.max_wac ELSE st.default_wac_unit_cost END,
             updated_at = CURRENT_TIMESTAMP
        FROM agg
       WHERE st.id = agg.stock_item_id
         AND (
           ABS(COALESCE(st.on_hand_qty, 0) - agg.total_qty) > 0.0001
           OR (agg.max_wac > 0 AND ABS(COALESCE(st.default_wac_unit_cost, 0) - agg.max_wac) > 0.0001)
         )
    `);
    stats.drifts_resolved = Number(syncItemsRes.changes || 0);

    // 7. In-transaction parity check before COMMIT
    const remDrift = await tx.get(`
      SELECT COUNT(*)::int AS cnt FROM (
        SELECT st.id
          FROM core.stock_items st
          LEFT JOIN core.stock_item_balances sb ON sb.stock_item_id = st.id
         GROUP BY st.id, st.on_hand_qty
        HAVING ABS(COALESCE(st.on_hand_qty, 0) - COALESCE(SUM(sb.on_hand_qty), 0)) > 0.0001
      ) x
    `);
    if (Number(remDrift?.cnt || 0) > 0) {
      throw new Error(`Post-apply parity failure: ${remDrift.cnt} core.stock_items still drift from SUM(core.stock_item_balances)`);
    }

    return stats;
  });
}

function writePlanArtifacts(plan, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const jsonPath = path.join(outDir, `phase1_reconcile_plan_${plan.plan_sha256.slice(0, 12)}.json`);
  fs.writeFileSync(jsonPath, JSON.stringify(plan, null, 2), 'utf8');

  const csvLines = [
    'stock_item_id,store_id,on_hand_qty,current_wac,proposed_wac,current_value_lkr,proposed_value_lkr,needs_opening_txn',
    ...plan.balance_wac_updates.map((r) => [
      r.stock_item_id,
      r.store_id,
      r.on_hand_qty,
      r.current_wac,
      r.proposed_wac,
      r2(r.current_value_cents / 100),
      r2(r.proposed_value_cents / 100),
      r.needs_opening_txn,
    ].join(',')),
  ];
  const csvPath = path.join(outDir, `phase1_balance_diff_${plan.plan_sha256.slice(0, 12)}.csv`);
  fs.writeFileSync(csvPath, csvLines.join('\n') + '\n', 'utf8');

  return { jsonPath, csvPath };
}

function parseCliArgs(argv) {
  const args = { dryRun: true, apply: false, confirmPlan: null, backupVerified: false, outDir: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') { args.apply = true; args.dryRun = false; }
    else if (a === '--dry-run') { args.dryRun = true; args.apply = false; }
    else if (a === '--backup-verified') { args.backupVerified = true; }
    else if (a === '--confirm-plan' && argv[i + 1]) { args.confirmPlan = argv[++i]; }
    else if (a === '--out' && argv[i + 1]) { args.outDir = argv[++i]; }
  }
  return args;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const { runtimeDb, closeRuntimeDb } = require('../src/db/runtime');
  const db = runtimeDb();
  try {
    if (opts.apply) {
      const result = await applyReconciliationPlan(db, {
        confirmPlanSha256: opts.confirmPlan,
        backupVerified: opts.backupVerified,
      });
      console.log(JSON.stringify({ mode: 'apply', ok: true, result }, null, 2));
    } else {
      const plan = await buildReconciliationPlan(db);
      const artifacts = opts.outDir ? writePlanArtifacts(plan, opts.outDir) : null;
      console.log(JSON.stringify({
        mode: 'dry-run',
        plan_sha256: plan.plan_sha256,
        summary: plan.summary,
        artifacts,
      }, null, 2));
    }
  } finally {
    await closeRuntimeDb();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`[reconcile_inventory_phase1] ${err.message}`);
    process.exit(1);
  });
}

module.exports = {
  buildReconciliationPlan,
  computePlanSha256,
  applyReconciliationPlan,
  writePlanArtifacts,
  parseCliArgs,
};
