'use strict';

/**
 * Canonical Outbound Issue, MIN Lifecycle & General Stock Adjustment Service
 * (PostgreSQL 16+ — Phase 2B).
 *
 * Single authoritative write engine unifying all 5 split outbound stock paths:
 *  1. POST /api/stores/issues
 *  2. POST /api/stores/stock-issue
 *  3. POST /api/stores/min (+ /min/:id/{approve,receive,reject})
 *  4. POST /api/stores/items/:id/txn
 *  5. POST /api/general-stock/items/:id/adjust
 *
 * Guarantees:
 *  - Every stocked movement flows exclusively through `StockLedgerService.postMovement()`
 *    with deterministic `(store_id, stock_item_id)` `FOR UPDATE` locking and schema-scoped
 *    idempotency keys (`cw` vs `mtr`).
 *  - Zero raw `UPDATE core.stock_items SET on_hand_qty = ...` mutations anywhere.
 *  - Uniform negative-stock gate across all 5 paths: HTTP 409 unless `allow_negative_override`
 *    is explicitly requested by an actor with `stores.stock.override_negative` (or admin),
 *    with `override_reason.length >= 5`, forbidden (`403`) on fabrication jobs, and audited.
 *  - `rejectMin()` locks `min_notes FOR UPDATE`, enforces zero existing `issue_returns` (`409`),
 *    and reverses every active issue via single-use `StockLedgerService.reverseTransaction()`.
 *  - Maintains same-transaction legacy shadow mirrors (`issues`, `job_parts`, `general_item_txns`,
 *    `stock_moves`, `store_items.balance`) while `USE_CANONICAL_VALUATION=false`.
 */

const { hasCap } = require('../../lib/auth');
const { isAdmin } = require('../../lib/access_rules');
const { require_, toNum } = require('../../lib/http');
const { formatDateOnly } = require('../../db/adapter');
const { readOne, readAll } = require('../../db/repos/assetsRepo');
const authRepo = require('../../db/repos/authRepo');
const jobstate = require('../../lib/jobstate');
const { refreshJobTotalsAsync, recalcVehicleMonthAsync } = require('../../lib/costing');
const sa = () => require('../../lib/storesAsync');
const { fail, clean, day, idOf, identity, price } = require('../../lib/storesAsync');
const StockLedgerService = require('./StockLedgerService');
const GrnService = require('./GrnService');

const isPgRepo = (repo) => Boolean(repo && repo.client === 'postgres' && typeof repo.coreDb === 'function');
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const r3 = (v) => Math.round((Number(v) || 0) * 1000) / 1000;

function positiveQty(value) {
  const qty = Number(value);
  if (!Number.isFinite(qty) || qty <= 0 || qty < 0.000001) fail(400, 'Quantity must be more than zero');
  return qty;
}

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
 * Validates `allow_negative_override` request parameters uniformly across all 5 outbound paths.
 */
function parseNegativeOverride(req, { isFab = false } = {}) {
  const b = (req && req.body) || {};
  if (!b.allow_negative_override) {
    return { allowNegativeOverride: false, overrideReason: null };
  }
  if (isFab) {
    fail(403, 'Negative stock override is not permitted on fabrication jobs.');
  }
  const user = req && req.user;
  if (!isAdmin(user) && !hasCap(user, 'stores.stock.override_negative')) {
    fail(403, 'Negative stock override requires stores.stock.override_negative capability.');
  }
  const overrideReason = clean(b.override_reason || b.reason);
  if (!overrideReason || overrideReason.length < 5) {
    fail(400, 'Override reason (at least 5 characters) is required.');
  }
  if (req && req.body) req.body.override_reason = overrideReason;
  return { allowNegativeOverride: true, overrideReason };
}

/**
 * Ensure pre-Phase-1 legacy stock (present in `stock_moves` / `store_items.balance` before
 * reconciliation backfill) is seeded once into `core.stock_item_balances` when no canonical
 * balance row exists yet for `(storeLocationId, stockItemId)`. Never alters existing balance rows.
 */
async function ensureLegacyOpeningSeed(coreTx, schema, storeLocationId, stockItem, legacyBalance, unitCost, actor) {
  const sid = idOf(stockItem && stockItem.id);
  const locId = idOf(storeLocationId);
  if (!sid || !locId) return;
  const existing = await coreTx.get(
    `SELECT 1 AS x FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?`,
    [locId, sid]
  );
  if (existing) return;
  const bal = Number(legacyBalance || 0);
  if (!(bal > 0.00001)) return;
  await StockLedgerService.postMovement(coreTx, {
    storeLocationId: locId,
    stockItemId: sid,
    txnType: 'OPENING_BALANCE',
    qtyDelta: bal,
    unitCost: Number(unitCost || stockItem.default_wac_unit_cost || stockItem.unit_price || 0),
    refType: 'legacy_seed',
    refNo: `SEED-${schema}-${locId}-${sid}`,
    sourceTable: schema === 'cw' ? 'store_items' : `${schema}.store_items`,
    notes: 'Auto-seeded legacy opening balance prior to canonical movement',
    idempotencyKey: `legacy_seed:${schema}:${locId}:${sid}`,
    actor,
  });
}

/**
 * Provision canonical `core.stock_items` row (+ `OPENING_BALANCE` if `openingQty > 0`)
 * when creating a new `store_items` row via `POST /stores/items` or `POST /general-stock/items`.
 */
async function provisionStoreItemOpening(repo, req, loc, item, openingQty = 0) {
  if (!isPgRepo(repo) || !item) return null;
  const stockItem = await GrnService.resolveOrProvisionStockItem(repo, req, {
    stockItemId: item.stock_item_id,
    storeItem: item,
    description: item.name,
    partNumber: item.part_number,
    category: item.category,
    unit: item.unit,
    unitPrice: item.unit_cost != null ? Number(item.unit_cost) : 0,
  });
  const qty = Number(openingQty || 0);
  if (stockItem && loc && loc.id && qty > 0.00001) {
    const isCwSchema = !repo.schema || String(repo.schema).toLowerCase() === 'cw';
    await StockLedgerService.postMovement(repo.coreDb(), {
      storeLocationId: Number(loc.id),
      stockItemId: Number(stockItem.id),
      txnType: 'OPENING_BALANCE',
      qtyDelta: qty,
      unitCost: item.unit_cost != null ? Number(item.unit_cost) : 0,
      workshopId: loc.workshop_id || null,
      refType: 'store_item',
      refId: Number(item.id),
      refNo: `OPEN-${item.id}`,
      sourceTable: isCwSchema ? 'store_items' : `${repo.schema}.store_items`,
      sourceId: Number(item.id),
      notes: `Opening balance for ${item.name}`,
      idempotencyKey: `item_open:${repo.schema}:${item.id}:${loc.id}`,
      actor: req && req.user,
    });
  }
  return stockItem;
}

/**
 * Post canonical `ISSUE_OUT` movement via `StockLedgerService` inside caller transaction (PG only),
 * auditing `stock_guard / negative_override` whenever negative override is exercised.
 */
async function postCanonicalIssueOut(repo, req, {
  loc,
  legStore = null,
  stockItem,
  qty,
  unitPrice = null,
  legacyBalanceBefore = 0,
  refType = 'issue',
  refId,
  refNo = null,
  sourceTable = null,
  sourceId = null,
  jobId = null,
  assetId = null,
  recipientName = null,
  notes = null,
  idempotencyKey,
  override = { allowNegativeOverride: false, overrideReason: null },
  auditOverride = true,
}) {
  if (!isPgRepo(repo) || !stockItem) return null;
  const core = repo.coreDb();
  const isCwSchema = !repo.schema || String(repo.schema).toLowerCase() === 'cw';
  const srcTbl = sourceTable || (isCwSchema ? 'issues' : `${repo.schema}.issues`);

  await ensureLegacyOpeningSeed(
    core,
    repo.schema || 'cw',
    loc.id,
    stockItem,
    legacyBalanceBefore,
    unitPrice != null ? Number(unitPrice) : Number(stockItem.default_wac_unit_cost || 0),
    req && req.user
  );

  const res = await StockLedgerService.postMovement(core, {
    storeLocationId: Number(loc.id),
    stockItemId: Number(stockItem.id),
    txnType: 'ISSUE_OUT',
    qtyDelta: -Math.abs(Number(qty)),
    unitCost: unitPrice != null && Number(unitPrice) > 0 ? Number(unitPrice) : undefined,
    workshopId: legStore || loc.workshop_id || null,
    refType,
    refId: idOf(refId),
    refNo: clean(refNo),
    sourceTable: srcTbl,
    sourceId: idOf(sourceId != null ? sourceId : refId),
    jobId: idOf(jobId),
    assetId: idOf(assetId),
    recipientName: clean(recipientName),
    notes: clean(notes) || 'Material issued from store',
    idempotencyKey,
    allowNegativeOverride: override.allowNegativeOverride,
    overrideReason: override.overrideReason,
    actor: req && req.user,
  });

  if (auditOverride && res && !res.replayed && res.transaction && res.transaction.allow_negative_override) {
    await repo.audit(
      req.user,
      'stock_guard',
      idOf(refId),
      'negative_override',
      {
        stock_item_id: Number(stockItem.id),
        store_location_id: Number(loc.id),
        qty: Number(qty),
        balance_before: res.transaction.balance_before,
        balance_after: res.transaction.balance_after,
      },
      override.overrideReason
    );
  }
  return res;
}

/**
 * Resolve a physical `store_locations` row for raw-workshop callers (e.g. `general_stock.js`).
 */
async function resolveStoreLocationForUser(core, user, askedId = null) {
  const explicit = idOf(askedId);
  if (explicit) {
    const loc = await core.get('SELECT * FROM core.store_locations WHERE id = ? AND active = TRUE', [explicit]);
    if (!loc) fail(400, 'Unknown or inactive store location');
    return loc;
  }
  const userStoreId = idOf(user && (user.activeStoreId || user.store_location_id));
  if (userStoreId) {
    const loc = await core.get('SELECT * FROM core.store_locations WHERE id = ? AND active = TRUE', [userStoreId]);
    if (loc) return loc;
  }
  const wsId = idOf(user && (user.activeWorkshopId || user.workshop_id));
  if (wsId) {
    const mapped = await core.get(
      `SELECT l.* FROM core.store_location_mappings m
         JOIN core.store_locations l ON l.id = m.store_location_id
        WHERE m.legacy_store_id = ? AND l.active = TRUE
        ORDER BY m.is_primary DESC, m.id LIMIT 1`,
      [wsId]
    );
    if (mapped) return mapped;
    const byWs = await core.get(
      `SELECT * FROM core.store_locations WHERE workshop_id = ? AND active = TRUE ORDER BY is_default DESC, id LIMIT 1`,
      [wsId]
    );
    if (byWs) return byWs;
  }
  const def = await core.get('SELECT * FROM core.store_locations WHERE active = TRUE ORDER BY is_default DESC, id LIMIT 1');
  if (!def) fail(403, 'No store location configured');
  return def;
}

// ===========================================================================
// PATH 1: Direct Job Issue (`POST /api/stores/issues`)
// ===========================================================================
async function createDirectIssue(repo, req, access, deps) {
  const { workshopStore, itemById, category, balance, checkStock, legacyStore, move, refreshCosts } = sa();
  const { jobFor, document, requestLink, storeFor, askedStore } = deps;
  const b = req.body || {};
  require_(b, 'description');

  const jobId = idOf(b.job_id);
  if (!jobId) fail(400, 'Select the job card this issue belongs to');
  const job = await jobFor(repo, req, jobId, 'issue');
  const fabrication = job.type === 'fabrication';
  const override = parseNegativeOverride(req, { isFab: fabrication });

  const grn = idOf(b.grn_id) && await document(repo, 'grn', b.grn_id, access);
  const { mrn, line } = await requestLink(repo, access, grn?.mrn_id, b.mrn_line_id || grn?.mrn_line_id);
  const loc = await storeFor(repo, req, access, fabrication ? job.issue_store_location_id || 1
    : idOf(b.physical_store_id || b.store_location_id)
      || (idOf(b.store_id) && (await workshopStore(repo, idOf(b.store_id)))?.id)
      || grn?.physical_store_id
      || askedStore(req), 'issue');
  if (grn && grn.physical_store_id && Number(grn.physical_store_id) !== Number(loc.id)) {
    fail(403, 'The receipt belongs to another store');
  }

  const item = await itemById(repo, b.store_item_id || grn?.store_item_id || line?.store_item_id);
  if (grn?.store_item_id && item?.id !== grn.store_item_id) {
    fail(400, 'The selected item does not match the receipt');
  }
  const cat = await category(repo, b, item);
  const qty = positiveQty(b.qty ?? 1);
  const amount = price(b.unit_price ?? (item?.unit_cost > 0 ? item.unit_cost : grn?.unit_price));
  const date = b.issue_date || day();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail(400, 'issue_date must be YYYY-MM-DD');

  const shelf = identity(item, b.description, cat.category || line?.category);
  const isNonStock = String(b.mapping_status || grn?.mapping_status || line?.mapping_status || '').toUpperCase() === 'NON_STOCK';
  const legacyBalBefore = isNonStock ? 0 : Number(await balance(repo, shelf, loc.id) || 0);

  const stockItem = isNonStock ? null : await GrnService.resolveOrProvisionStockItem(repo, req, {
    stockItemId: b.stock_item_id || grn?.stock_item_id || line?.stock_item_id,
    storeItem: item,
    mrnLine: line,
    description: clean(b.description),
    partNumber: clean(b.part_number) || grn?.part_number || line?.part_number || item?.part_number,
    category: cat.category || line?.category,
    unit: clean(b.unit) || item?.unit || line?.unit || 'nos',
    unitPrice: amount != null ? Number(amount) : null,
    mappingStatus: b.mapping_status || grn?.mapping_status || line?.mapping_status,
  });

  // On non-PG mock repos or NON_STOCK, run legacy checkStock guard; on PG, StockLedgerService enforces strictly
  if (!isPgRepo(repo) || !stockItem) {
    const rule = await repo.get('SELECT mode, cutover FROM stock_opening WHERE section = ?', shelf.section);
    await checkStock(repo, req, shelf, loc, qty, {
      always: fabrication,
      counted: !(rule?.mode === 'cutover' && date < rule.cutover),
    });
  }

  const legStore = await legacyStore(repo, loc);
  const project = idOf(b.project_id) || job.project_id || loc.project_id || null;
  const projectSource = idOf(b.project_id) ? 'explicit' : job.project_id ? 'job_card' : loc.project_id ? 'store_location' : null;
  const resolvedStockId = stockItem ? Number(stockItem.id) : (idOf(b.stock_item_id) || idOf(grn?.stock_item_id) || idOf(line?.stock_item_id) || null);

  const id = isPgRepo(repo)
    ? await repo.insert(
        `INSERT INTO issues (asset_id, project_id, project_id_source, job_id, service_id, store_item_id,
          stock_item_id, part_number,
          description, qty, unit_price, issue_date, issued_by, category, category_id, grn_id, mrn_line_id,
          chain_no, physical_store_id, store_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        job.asset_id, project, projectSource, jobId, idOf(b.service_id), item?.id || null,
        resolvedStockId, stockItem?.part_number || clean(b.part_number) || item?.part_number || null,
        clean(b.description), qty, amount, date, clean(b.issued_by), cat.category, cat.category_id,
        grn?.id || null, line?.id || null,
        clean(b.chain_no) || mrn?.chain_no || grn?.chain_no || null, loc.id, legStore
      )
    : await repo.insert(
        `INSERT INTO issues (asset_id, project_id, project_id_source, job_id, service_id, store_item_id,
          description, qty, unit_price, issue_date, issued_by, category, category_id, grn_id, mrn_line_id,
          chain_no, physical_store_id, store_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        job.asset_id, project, projectSource, jobId, idOf(b.service_id), item?.id || null,
        clean(b.description), qty, amount, date, clean(b.issued_by), cat.category, cat.category_id,
        grn?.id || null, line?.id || null,
        clean(b.chain_no) || mrn?.chain_no || grn?.chain_no || null, loc.id, legStore
      );

  if (stockItem && !isNonStock) {
    await postCanonicalIssueOut(repo, req, {
      loc,
      legStore,
      stockItem,
      qty,
      unitPrice: amount,
      legacyBalanceBefore: legacyBalBefore,
      refType: 'issue',
      refId: id,
      refNo: mrn?.mrn_no || grn?.grn_no || `ISS-${id}`,
      sourceId: id,
      jobId,
      assetId: job.asset_id,
      recipientName: clean(b.received_by) || clean(b.issued_by),
      notes: `Direct issue to job #${job.job_no || jobId}`,
      idempotencyKey: `issue:${repo.schema}:${id}`,
      override,
    });
  }

  if (line) await repo.run('UPDATE mrn_lines SET qty_issued = COALESCE(qty_issued, 0) + ? WHERE id = ?', qty, line.id);
  await repo.run(
    `INSERT INTO job_parts (job_id, source_type, source_id, description, qty, unit_price, mrn_line_id)
     VALUES (?, 'issue', ?, ?, ?, ?, ?)`,
    jobId, id, clean(b.description), qty, amount, line?.id || null
  );
  await move(repo, shelf, loc, {
    kind: 'out', qty, price: amount, date, source: 'issues', id,
    asset: job.asset_id, job: jobId, line: line?.id, grn: grn?.id,
  });

  const issue = await repo.get('SELECT * FROM issues WHERE id = ?', id);
  await refreshCosts(repo, [jobId], [issue]);
  await repo.audit(
    req.user, 'issue', id, 'create',
    { job_id: jobId, total_cost: issue.total_cost },
    jobstate.isFinal(job.status) ? 'Late issue' : null
  );
  return { issue };
}

// ===========================================================================
// PATH 2: Multi-Line Shelf Stock Issue (`POST /api/stores/stock-issue`)
// ===========================================================================
async function createStockIssue(repo, req, access, deps) {
  const { itemById, category, balance, checkStock, legacyStore, workshopId, move, refreshCosts } = sa();
  const { jobFor, storeFor, askedStore, nextNo } = deps;
  const b = req.body || {};
  const lines = Array.isArray(b.lines) ? b.lines : (Array.isArray(b.items) ? b.items : []);
  if (!lines.length) fail(400, 'Add at least one item to issue');

  let jobId = idOf(b.job_id);
  let assetId = idOf(b.asset_id);
  let job = null;
  let landedOn = null;
  if (jobId) {
    job = await jobFor(repo, req, jobId, 'issue');
    if (!assetId && job.asset_id) assetId = Number(job.asset_id);
  } else if (assetId) {
    const open = await repo.get(
      `SELECT id, job_no, asset_id, project_id, type, issue_store_location_id
         FROM job_cards
        WHERE asset_id = ? AND status NOT IN ('closed', 'cancelled')
        ORDER BY id DESC LIMIT 1`,
      assetId
    );
    if (open) {
      job = open;
      jobId = Number(open.id);
      landedOn = open.job_no;
    } else {
      const gw = await repo.get(
        `SELECT id, job_no, asset_id, project_id, type, issue_store_location_id
           FROM job_cards
          WHERE LOWER(COALESCE(job_no, '')) LIKE '%general%' OR LOWER(COALESCE(description, '')) LIKE '%general workshop%'
          ORDER BY id LIMIT 1`
      );
      if (gw) { job = gw; jobId = Number(gw.id); landedOn = gw.job_no || 'General Workshop'; }
    }
  } else if (!idOf(b.project_id) && !clean(b.purpose)) {
    fail(400, 'Choose the job card, vehicle, or project this issue is for');
  }

  const isFab = Boolean(job && job.type === 'fabrication');
  const override = parseNegativeOverride(req, { isFab });

  const issueDate = /^\d{4}-\d{2}-\d{2}$/.test(String(b.issue_date || '')) ? String(b.issue_date) : day();
  const issuedBy = clean(b.issued_by) || req.user?.fullName || req.user?.username || 'Storekeeper';
  const receivedBy = clean(b.received_by) || clean(b.recipient_name) || issuedBy;
  const minNo = clean(b.min_no) || await nextNo(repo, 'min_notes', 'min_no', 'MIN-');
  const purposeText = clean(b.purpose) || landedOn || (job ? `Job Card ${job.job_no}` : 'Store Issue');
  const firstGrnId = lines.map((ln) => idOf(ln.grn_id)).find(Boolean);
  const firstGrn = firstGrnId ? await repo.get('SELECT physical_store_id FROM grn WHERE id = ?', firstGrnId) : null;
  const loc = await storeFor(repo, req, access, isFab
    ? (job.issue_store_location_id || 1)
    : (idOf(b.physical_store_id || b.store_location_id) || firstGrn?.physical_store_id || askedStore(req)), 'issue');
  const legStore = await legacyStore(repo, loc);
  const wsId = await workshopId(repo, req.user);
  const projectId = idOf(b.project_id) || (job && job.project_id ? Number(job.project_id) : null) || loc.project_id || null;
  const projectSource = idOf(b.project_id) ? 'explicit' : (job && job.project_id ? 'job_card' : (loc.project_id ? 'store_location' : null));

  const minId = await repo.insert(
    `INSERT INTO min_notes (min_no, issue_date, project_id, asset_id, job_id, workshop_id, purpose,
                            requested_by, approved_by, received_by, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'issued')`,
    minNo, issueDate, projectId, assetId || null, jobId || null, wsId, purposeText, issuedBy, 'Store Supervisor', receivedBy
  );

  const done = [];
  const warnings = [];
  const skipped = [];
  const createdIssues = [];

  for (const ln of lines) {
    const qty = Number(ln.qty || 0);
    if (!(qty > 0)) continue;
    const grnId = idOf(ln.grn_id);
    const grn = grnId ? await repo.get('SELECT * FROM grn WHERE id = ?', grnId) : null;
    if (grnId && !grn) { skipped.push(`Receipt #${grnId} not found`); continue; }
    if (grn && grn.physical_store_id && !access.global && !access.can(grn.physical_store_id, 'issue')) {
      fail(403, 'The receipt belongs to another store');
    }

    const mrnLineId = idOf(ln.mrn_line_id) || (grn && grn.mrn_line_id ? Number(grn.mrn_line_id) : null);
    const mrnLine = mrnLineId
      ? await repo.get('SELECT id, mrn_id, stock_item_id, part_number, mapping_status, non_stock_reason, store_item_id, description, unit, category FROM mrn_lines WHERE id = ?', mrnLineId)
      : null;
    const mrnNoRow = (grn && grn.mrn_id) || (mrnLine && mrnLine.mrn_id)
      ? await repo.get('SELECT mrn_no FROM mrn WHERE id = ?', Number(grn?.mrn_id || mrnLine?.mrn_id))
      : null;

    const reqMappingStatus = clean(ln.mapping_status) || clean(grn?.mapping_status) || clean(mrnLine?.mapping_status) || null;
    const isNonStock = reqMappingStatus === 'NON_STOCK';
    const item = await itemById(repo, ln.store_item_id || grn?.store_item_id || mrnLine?.store_item_id);
    const rawStockId = isNonStock ? null : (idOf(ln.stock_item_id) || idOf(grn?.stock_item_id) || idOf(mrnLine?.stock_item_id) || idOf(item?.stock_item_id) || null);
    const preStock = rawStockId && !isPgRepo(repo)
      ? await repo.get('SELECT id, name, part_number, section, unit, unit_price, on_hand_qty, baseline_at FROM core.stock_items WHERE id = ?', rawStockId)
      : null;

    const prelimDesc = clean(ln.description) || clean(ln.name) || grn?.description || preStock?.name || item?.name || mrnLine?.description;
    if (!prelimDesc && !rawStockId) continue;

    const cat = await category(repo, { category: ln.category || grn?.category || mrnLine?.category, category_id: ln.category_id }, item);
    const unit = clean(ln.unit) || grn?.unit || preStock?.unit || item?.unit || mrnLine?.unit || 'nos';
    const stockItem = isNonStock ? null : (isPgRepo(repo)
      ? await GrnService.resolveOrProvisionStockItem(repo, req, {
          stockItemId: rawStockId,
          storeItem: item,
          mrnLine,
          description: prelimDesc || `Stock Item #${rawStockId}`,
          partNumber: clean(ln.part_number) || clean(grn?.part_number) || clean(mrnLine?.part_number) || item?.part_number,
          category: cat.category,
          unit,
          unitPrice: ln.unit_price !== '' && ln.unit_price != null ? Number(ln.unit_price) : (grn?.unit_price != null ? Number(grn.unit_price) : (item?.unit_cost != null ? Number(item.unit_cost) : null)),
          mappingStatus: reqMappingStatus,
        })
      : preStock);

    const description = prelimDesc || stockItem?.name;
    if (!description) continue;

    const unitPrice = price(
      ln.unit_price !== '' && ln.unit_price != null
        ? ln.unit_price
        : (grn?.unit_price != null
          ? grn.unit_price
          : (stockItem?.unit_price != null
            ? stockItem.unit_price
            : (stockItem?.default_wac_unit_cost > 0 ? stockItem.default_wac_unit_cost : item?.unit_cost)))
    );
    const lineTotal = unitPrice != null ? r2(qty * Number(unitPrice)) : null;
    const partNumber = isNonStock ? null : (stockItem?.part_number || clean(ln.part_number) || clean(grn?.part_number) || clean(mrnLine?.part_number) || item?.part_number || null);
    const mappingStatus = isNonStock ? 'NON_STOCK' : (stockItem || partNumber ? 'MAPPED' : (reqMappingStatus || 'PENDING_MAPPING'));
    const nonStockReason = isNonStock ? (clean(ln.non_stock_reason) || clean(mrnLine?.non_stock_reason) || 'Direct / Non-Stock') : null;
    const shelf = identity(item || (stockItem ? { id: null, name: stockItem.name, part_number: stockItem.part_number, category: cat.category } : null), description, cat.category);

    const legacyBalBefore = isNonStock ? 0 : Number(await balance(repo, shelf, loc.id) || 0);
    if (!isNonStock && (!isPgRepo(repo) || !stockItem)) {
      const rule = await repo.get('SELECT mode, cutover FROM stock_opening WHERE section = ?', shelf.section);
      await checkStock(repo, req, shelf, loc, qty, {
        always: isFab,
        counted: !(rule?.mode === 'cutover' && issueDate < rule.cutover),
      });
    }

    const issueId = await repo.insert(
      `INSERT INTO issues (asset_id, project_id, project_id_source, job_id, grn_id, mrn_line_id, mrn_no,
                           store_item_id, stock_item_id, part_number, mapping_status, non_stock_reason,
                           description, unit, qty, unit_price, line_total,
                           issue_date, issued_by, received_by, category, category_id, min_id, min_no,
                           purpose, chain_no, physical_store_id, store_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      assetId || null, idOf(ln.project_id) || projectId, projectSource, jobId || null, grn?.id || null, mrnLineId,
      mrnNoRow?.mrn_no || clean(ln.mrn_no) || null,
      item?.id || null, stockItem?.id || null, partNumber, mappingStatus, nonStockReason,
      description, unit, qty, unitPrice, lineTotal,
      issueDate, issuedBy, receivedBy, cat.category, cat.category_id, minId, minNo,
      clean(ln.note) || purposeText, grn?.chain_no || clean(b.chain_no) || null, loc.id, legStore
    );

    // Canonical StockLedgerService ISSUE_OUT (retires raw UPDATE core.stock_items SET on_hand_qty = ...)
    if (stockItem && !isNonStock && isPgRepo(repo)) {
      await postCanonicalIssueOut(repo, req, {
        loc,
        legStore,
        stockItem,
        qty,
        unitPrice,
        legacyBalanceBefore: legacyBalBefore,
        refType: 'min',
        refId: minId,
        refNo: minNo,
        sourceId: issueId,
        jobId,
        assetId,
        recipientName: receivedBy,
        notes: clean(ln.note) || purposeText,
        idempotencyKey: `issue:${repo.schema}:${issueId}`,
        override,
      });
    }

    if (mrnLineId) {
      await repo.run('UPDATE mrn_lines SET qty_issued = COALESCE(qty_issued, 0) + ? WHERE id = ?', qty, mrnLineId);
    }
    if (jobId) {
      const already = mrnLineId
        ? await repo.get("SELECT 1 AS v FROM job_parts WHERE mrn_line_id = ? AND source_type = 'grn' LIMIT 1", mrnLineId)
        : null;
      if (!already) {
        await repo.run(
          `INSERT INTO job_parts (job_id, source_type, source_id, mrn_line_id, description, qty, unit_price, is_external_repair)
           VALUES (?, 'issue', ?, ?, ?, ?, ?, FALSE)`,
          jobId, issueId, mrnLineId, description, qty, unitPrice
        );
      }
    }

    await move(repo, shelf, loc, {
      kind: 'out', qty, price: unitPrice, date: issueDate, source: 'issues', id: issueId,
      ref: minNo, asset: assetId || null, job: jobId || null, line: mrnLineId, grn: grn?.id || null,
    });
    const savedIss = await repo.get('SELECT * FROM issues WHERE id = ?', issueId);
    if (savedIss) createdIssues.push(savedIss);
    done.push({
      issue_id: issueId,
      stock_item_id: stockItem?.id || null,
      part_number: partNumber,
      mapping_status: mappingStatus,
      code: partNumber || minNo,
      name: description,
      section: stockItem?.section || shelf.section,
      qty,
      unit_price: unitPrice,
      line_total: lineTotal,
      received_by: receivedBy,
      from_receipt: Boolean(grn),
    });
  }

  if (createdIssues.length) await refreshCosts(repo, jobId ? [jobId] : [], createdIssues);
  await repo.audit(req.user, 'stock_issue', minId, 'create', { min_no: minNo, job_id: jobId, count: done.length });
  return { ok: true, id: minId, min_id: minId, min_no: minNo, issued: done, count: done.length, warnings, skipped };
}

// ===========================================================================
// PATH 3: Material Issue Note (`POST /api/stores/min` + approve/receive/reject)
// ===========================================================================
async function createMin(repo, req, access, deps) {
  const { itemById, category, balance, checkStock, legacyStore, workshopId, signer, move, refreshCosts } = sa();
  const { jobFor, storeFor, askedStore, nextNo } = deps;
  const b = req.body || {};
  const itemsList = Array.isArray(b.items) ? b.items : (Array.isArray(b.lines) ? b.lines : []);
  if (!itemsList.length) fail(400, 'A Material Issue Note requires at least one item');

  let jobId = idOf(b.job_id);
  let assetId = idOf(b.asset_id);
  let job = null;
  if (jobId) {
    job = await jobFor(repo, req, jobId, 'issue');
    if (!assetId && job.asset_id) assetId = Number(job.asset_id);
  }
  const isFab = Boolean(job && job.type === 'fabrication');
  const override = parseNegativeOverride(req, { isFab });

  const firstGrnId = itemsList.map((ln) => idOf(ln.grn_id)).find(Boolean);
  const firstGrn = firstGrnId ? await repo.get('SELECT physical_store_id FROM grn WHERE id = ?', firstGrnId) : null;
  const loc = await storeFor(repo, req, access, isFab
    ? (job.issue_store_location_id || 1)
    : (idOf(b.physical_store_id || b.store_location_id) || firstGrn?.physical_store_id || askedStore(req)), 'issue');
  const legStore = await legacyStore(repo, loc);
  const wsId = (job && job.workshop_id) || await workshopId(repo, req.user);
  const projectId = idOf(b.project_id) || (job && job.project_id) || loc.project_id || null;
  const issueDate = /^\d{4}-\d{2}-\d{2}$/.test(String(b.issue_date || '')) ? String(b.issue_date) : day();
  const minNo = clean(b.min_no) || await nextNo(repo, 'min_notes', 'min_no', 'MIN-');
  const purpose = clean(b.purpose) || (job ? `Job Card ${job.job_no}` : 'General Issue');
  const actor = await signer(repo, req.user);
  const reqBy = clean(b.requested_by) || actor.name;
  const reqSig = clean(b.requested_sig) || actor.signature;
  const reqDesig = clean(b.requested_designation) || 'Store Clerk / Requester';
  const initialStatus = clean(b.status) || 'requested';
  const chainNo = clean(b.chain_no) || null;

  const minId = await repo.insert(
    `INSERT INTO min_notes (min_no, issue_date, project_id, asset_id, job_id, workshop_id, purpose,
                            requested_by, requested_sig, requested_at, requested_designation, status, chain_no)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(), ?, ?, ?)`,
    minNo, issueDate, projectId, assetId || null, jobId || null, wsId, purpose, reqBy, reqSig, reqDesig, initialStatus, chainNo
  );

  await repo.run(
    `INSERT INTO min_approvals (min_id, stage, role, approver_id, signed_name, signature, decision, reason)
     VALUES (?, 'request', 'storekeeper', ?, ?, ?, 'approved', 'Material Issue requested for vehicle / job')`,
    minId, req.user.id, reqBy, reqSig
  );

  const createdIssues = [];
  let sumCost = 0;
  for (const it of itemsList) {
    const qty = positiveQty(it.qty ?? 1);
    const item = await itemById(repo, it.store_item_id);
    const rawStockId = idOf(it.stock_item_id) || idOf(item?.stock_item_id);
    const preStock = rawStockId && !isPgRepo(repo)
      ? await repo.get('SELECT id, name, part_number, section, unit, unit_price FROM core.stock_items WHERE id = ?', rawStockId)
      : null;
    const isNonStock = String(it.mapping_status || '').toUpperCase() === 'NON_STOCK';

    const cat = await category(repo, it, item);
    const prelimDesc = clean(it.description) || item?.name || preStock?.name;
    if (!prelimDesc && !rawStockId) fail(400, 'Every item needs a description');
    const unit = clean(it.unit) || item?.unit || preStock?.unit || 'nos';

    const stockItem = isNonStock ? null : (isPgRepo(repo)
      ? await GrnService.resolveOrProvisionStockItem(repo, req, {
          stockItemId: rawStockId,
          storeItem: item,
          description: prelimDesc || `Stock Item #${rawStockId}`,
          partNumber: clean(it.part_number) || item?.part_number,
          category: cat.category,
          unit,
          unitPrice: it.unit_price !== '' && it.unit_price != null ? Number(it.unit_price) : (item?.unit_cost != null ? Number(item.unit_cost) : null),
          mappingStatus: it.mapping_status,
        })
      : preStock);

    const desc = prelimDesc || stockItem?.name;
    if (!desc) fail(400, 'Every item needs a description');

    const unitPrice = price(
      it.unit_price !== '' && it.unit_price != null
        ? it.unit_price
        : (item?.unit_cost ?? stockItem?.unit_price ?? (stockItem?.default_wac_unit_cost > 0 ? stockItem.default_wac_unit_cost : null))
    );
    const shelf = identity(item || (stockItem ? { id: null, name: stockItem.name, part_number: stockItem.part_number, category: cat.category || stockItem.section } : null), desc, cat.category);
    const legacyBalBefore = isNonStock ? 0 : Number(await balance(repo, shelf, loc.id) || 0);

    if (!isNonStock && (!isPgRepo(repo) || !stockItem)) {
      const rule = await repo.get('SELECT mode, cutover FROM stock_opening WHERE section = ?', shelf.section);
      await checkStock(repo, req, shelf, loc, qty, {
        always: isFab,
        counted: !(rule?.mode === 'cutover' && issueDate < rule.cutover),
      });
    }

    const lineTotal = unitPrice != null ? r2(qty * Number(unitPrice)) : null;
    sumCost += lineTotal || 0;

    const issueId = await repo.insert(
      `INSERT INTO issues (asset_id, project_id, job_id, store_item_id, stock_item_id, part_number, description, qty, unit, unit_price, line_total,
                           issue_date, issued_by, category, category_id, min_id, min_no, purpose, chain_no, physical_store_id, store_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      assetId || null, idOf(it.project_id) || projectId, jobId || null, item?.id || null, stockItem?.id || null,
      stockItem?.part_number || item?.part_number || null, desc, qty, unit, unitPrice, lineTotal,
      issueDate, reqBy, cat.category, cat.category_id, minId, minNo, clean(it.purpose) || purpose, chainNo, loc.id, legStore
    );

    if (stockItem && !isNonStock && isPgRepo(repo)) {
      await postCanonicalIssueOut(repo, req, {
        loc,
        legStore,
        stockItem,
        qty,
        unitPrice,
        legacyBalanceBefore: legacyBalBefore,
        refType: 'min',
        refId: minId,
        refNo: minNo,
        sourceId: issueId,
        jobId,
        assetId,
        recipientName: clean(b.received_by) || reqBy,
        notes: clean(it.purpose) || purpose,
        idempotencyKey: `issue:${repo.schema}:${issueId}`,
        override,
      });
    }

    if (jobId) {
      await repo.run(
        `INSERT INTO job_parts (job_id, source_type, source_id, description, qty, unit_price, is_external_repair)
         VALUES (?, 'issue', ?, ?, ?, ?, FALSE)`,
        jobId, issueId, desc, qty, unitPrice
      );
    }
    await move(repo, shelf, loc, {
      kind: 'out', qty, price: unitPrice, date: issueDate, source: 'issues', id: issueId,
      ref: minNo, asset: assetId || null, job: jobId || null,
    });
    const savedIss = await repo.get('SELECT * FROM issues WHERE id = ?', issueId);
    if (savedIss) createdIssues.push(savedIss);
  }

  if (createdIssues.length) await refreshCosts(repo, jobId ? [jobId] : [], createdIssues);
  await repo.audit(req.user, 'min_notes', minId, 'create', { min_no: minNo, items: itemsList.length, total: sumCost, status: initialStatus });
  return {
    ok: true,
    id: minId,
    min_no: minNo,
    chain_no: chainNo,
    items_count: itemsList.length,
    total_cost: r2(sumCost),
    status: initialStatus,
  };
}

async function approveMin(repo, req, access, minIdOrNo, deps) {
  const { signer, noSelf } = sa();
  const { assertMinStoreAccess, assertNotSelfLabel } = deps;
  const raw = String(minIdOrNo || '');
  const lockSql = isPgRepo(repo) ? ' FOR UPDATE' : '';
  const n = await repo.get(`SELECT * FROM min_notes WHERE id = ? OR min_no = ? LIMIT 1${lockSql}`, idOf(raw) || -1, raw);
  if (!n) fail(404, 'Material Issue Note not found');
  await assertMinStoreAccess(repo, access, n);
  const actor = await signer(repo, req.user, 'stores.min.approve', req.body?.stand_in_for);
  let creatorId = null;
  try {
    const reqApproval = await repo.get("SELECT approver_id FROM min_approvals WHERE min_id = ? AND stage = 'request' ORDER BY id ASC LIMIT 1", n.id);
    if (reqApproval?.approver_id) creatorId = Number(reqApproval.approver_id);
  } catch (err) {
    if (repo.client === 'postgres' || !/no such table/i.test(String(err?.message))) throw err;
  }
  if (!creatorId) {
    const auditRow = await repo.get(
      "SELECT user_id FROM audit_log WHERE entity IN ('min_notes', 'stock_issue') AND entity_id = ? AND action = 'create' ORDER BY id ASC LIMIT 1",
      n.id
    );
    if (auditRow?.user_id) creatorId = Number(auditRow.user_id);
  }
  if (creatorId) noSelf(req.user, creatorId, actor, 'approve');
  else assertNotSelfLabel(req.user, actor, n.requested_by, 'approve');
  const sig = clean(req.body?.signature) || actor.signature;
  const desig = clean(req.body?.approved_designation) || 'Workshop Foreman';
  await repo.run(
    `UPDATE min_notes SET status = 'approved', approved_by = ?, approved_sig = ?, approved_at = NOW(), approved_designation = ? WHERE id = ?`,
    actor.name, sig, desig, n.id
  );
  await repo.run(
    `INSERT INTO min_approvals (min_id, stage, role, approver_id, signed_name, signature, decision, reason)
     VALUES (?, 'approve', ?, ?, ?, ?, 'approved', ?)`,
    n.id, isAdmin(req.user) ? 'admin' : 'manager', req.user.id, actor.name, sig, clean(req.body?.reason)
  );
  await repo.audit(req.user, 'min_notes', n.id, 'approve', { approved_by: actor.name, status: 'approved' }, clean(req.body?.reason));
  return repo.get('SELECT * FROM min_notes WHERE id = ?', n.id);
}

async function receiveMin(repo, req, access, minIdOrNo, deps) {
  const { signer } = sa();
  const { assertMinStoreAccess } = deps;
  const raw = String(minIdOrNo || '');
  const lockSql = isPgRepo(repo) ? ' FOR UPDATE' : '';
  const n = await repo.get(`SELECT * FROM min_notes WHERE id = ? OR min_no = ? LIMIT 1${lockSql}`, idOf(raw) || -1, raw);
  if (!n) fail(404, 'Material Issue Note not found');
  await assertMinStoreAccess(repo, access, n);
  const actor = await signer(repo, req.user);
  const recName = clean(req.body?.received_by) || actor.name || 'Recipient Mechanic';
  const sig = clean(req.body?.signature) || actor.signature;
  const desig = clean(req.body?.received_designation) || 'Mechanic / Fitter';
  await repo.run(
    `UPDATE min_notes SET status = 'issued', received_by = ?, received_sig = ?, received_at = NOW(), received_designation = ? WHERE id = ?`,
    recName, sig, desig, n.id
  );
  await repo.run('UPDATE issues SET received_by = ? WHERE min_id = ? OR min_no = ?', recName, n.id, n.min_no);
  await repo.run(
    `INSERT INTO min_approvals (min_id, stage, role, approver_id, signed_name, signature, decision, reason)
     VALUES (?, 'receive', 'mechanic', ?, ?, ?, 'approved', ?)`,
    n.id, req.user?.id || null, recName, sig, clean(req.body?.reason)
  );
  await repo.audit(req.user, 'min_notes', n.id, 'receive', { received_by: recName, status: 'issued' });
  return repo.get('SELECT * FROM min_notes WHERE id = ?', n.id);
}

async function rejectMin(repo, req, access, minIdOrNo, deps) {
  const { signer, refreshCosts } = sa();
  const { assertMinStoreAccess } = deps;
  const raw = String(minIdOrNo || '');
  const lockSql = isPgRepo(repo) ? ' FOR UPDATE' : '';
  const n = await repo.get(`SELECT * FROM min_notes WHERE id = ? OR min_no = ? LIMIT 1${lockSql}`, idOf(raw) || -1, raw);
  if (!n) fail(404, 'Material Issue Note not found');
  await assertMinStoreAccess(repo, access, n);
  if (n.status === 'rejected') fail(409, 'Material Issue Note is already rejected');
  const reason = clean(req.body?.reason);
  if (!reason) fail(400, 'A reason is required to reject');
  const actor = await signer(repo, req.user);

  const activeIssues = await repo.all(
    `SELECT * FROM issues
      WHERE (min_id = ? OR (min_no IS NOT NULL AND min_no <> '' AND min_no = ?))
        AND NOT COALESCE(voided, FALSE)
      ORDER BY id${lockSql}`,
    n.id, n.min_no || ''
  );
  for (const iss of activeIssues) {
    const retRow = await repo.get('SELECT COALESCE(SUM(qty), 0)::double precision AS v FROM issue_returns WHERE issue_id = ?', iss.id);
    if (Number(retRow?.v || 0) > 0.0001) {
      fail(409, 'Cannot reject a Material Issue Note that already has recorded issue returns; return the remaining quantity instead.');
    }
  }

  const todayStr = day();
  const isCwSchema = !repo.schema || String(repo.schema).toLowerCase() === 'cw';
  const issSrcTable = isCwSchema ? 'issues' : `${repo.schema}.issues`;
  const affectedJobIds = new Set();

  for (const iss of activeIssues) {
    await repo.run('UPDATE issues SET voided = TRUE, voided_reason = ? WHERE id = ?', reason, iss.id);

    // Canonical single-use ledger reversal on PG (retires raw UPDATE core.stock_items SET on_hand_qty = ...)
    if (isPgRepo(repo)) {
      const core = repo.coreDb();
      const origTxn = await core.get(
        `SELECT id FROM core.stock_transactions
          WHERE idempotency_key = ?
             OR (source_table = ? AND source_id = ? AND txn_type = 'ISSUE_OUT')
          ORDER BY id ASC LIMIT 1`,
        [`issue:${repo.schema}:${iss.id}`, issSrcTable, Number(iss.id)]
      );
      if (origTxn) {
        await StockLedgerService.reverseTransaction(core, Number(origTxn.id), {
          reason,
          actor: req && req.user,
          idempotencyKey: `min_reject:${repo.schema}:${iss.id}`,
        });
      }
    }

    // Legacy shadow reversal in stock_moves
    const origMoves = await repo.all(
      "SELECT * FROM stock_moves WHERE source_table = 'issues' AND source_id = ? AND kind = 'out' ORDER BY id",
      iss.id
    );
    for (const m of origMoves) {
      const revQty = Math.abs(Number(m.qty || 0));
      if (!(revQty > 0)) continue;
      await repo.run(
        `INSERT INTO stock_moves (section, item_key, item_name, store_item_id, kind, qty, unit_price,
                                  txn_date, source_table, source_id, counts, store_id, physical_store_id,
                                  ref, note, asset_id, job_id, mrn_line_id, grn_id)
         VALUES (?, ?, ?, ?, 'adjust', ?, ?, ?, 'min_reject', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        m.section, m.item_key, m.item_name, m.store_item_id || null, revQty, m.unit_price ?? null,
        todayStr, iss.id, m.counts != null ? m.counts : 1, m.store_id || null, m.physical_store_id || null,
        `REJECT ${n.min_no || n.id}`, reason, m.asset_id || null, m.job_id || null, m.mrn_line_id || null, m.grn_id || null
      );
    }
    if (iss.mrn_line_id) {
      await repo.run(
        'UPDATE mrn_lines SET qty_issued = GREATEST(0, COALESCE(qty_issued, 0) - ?) WHERE id = ?',
        Number(iss.qty || 0), iss.mrn_line_id
      );
    }
    const delParts = await repo.all(
      "DELETE FROM job_parts WHERE source_type = 'issue' AND source_id = ? RETURNING job_id",
      iss.id
    );
    for (const dp of delParts) if (dp.job_id) affectedJobIds.add(Number(dp.job_id));
    if (iss.job_id) affectedJobIds.add(Number(iss.job_id));
  }

  await repo.run(`UPDATE min_notes SET status = 'rejected', rejection_reason = ? WHERE id = ?`, reason, n.id);
  await repo.run(
    `INSERT INTO min_approvals (min_id, stage, role, approver_id, signed_name, signature, decision, reason)
     VALUES (?, 'approve', 'manager', ?, ?, ?, 'rejected', ?)`,
    n.id, req.user.id, actor.name, clean(req.body?.signature) || actor.signature, reason
  );
  if (affectedJobIds.size || activeIssues.some((i) => i.asset_id)) {
    await refreshCosts(repo, [...affectedJobIds], activeIssues);
  }
  await repo.audit(req.user, 'min_notes', n.id, 'reject', { status: 'rejected', reversed_issues: activeIssues.length }, reason);
  return repo.get('SELECT * FROM min_notes WHERE id = ?', n.id);
}

// ===========================================================================
// PATH 4: Manual Store Item Transaction (`POST /api/stores/items/:id/txn`)
// ===========================================================================
async function recordItemTxn(repo, req, access, itemIdRaw, deps) {
  const { itemById, balance, checkStock, legacyStore, move } = sa();
  const { storeFor } = deps;
  const itemId = idOf(itemIdRaw);
  const item = await itemById(repo, itemId);
  if (!item) fail(404, 'Item not found');
  const b = req.body || {};
  require_(b, ['txn_type', 'qty']);

  const txnType = String(b.txn_type).trim().toLowerCase();
  const kindMap = {
    receipt: 'in',
    in: 'in',
    issue: 'out',
    out: 'out',
    opening: 'opening',
    adjust: 'adjust',
    adjustment: 'adjust',
  };
  const kind = kindMap[txnType];
  if (!kind) fail(400, 'txn_type must be receipt, issue, opening, or adjust');
  const gitTypeMap = { in: 'receipt', out: 'issue', opening: 'opening', adjust: 'adjustment' };
  const canonTxnTypeMap = { in: 'GRN_IN', out: 'ISSUE_OUT', opening: 'OPENING_BALANCE', adjust: 'ADJUSTMENT' };

  const rawQty = Number(b.qty);
  if (!Number.isFinite(rawQty)) fail(400, 'Invalid qty');
  let moveQty;
  if (kind === 'in' || kind === 'out') {
    moveQty = positiveQty(rawQty);
  } else if (kind === 'opening') {
    if (rawQty < 0) fail(400, 'Opening quantity cannot be negative');
    moveQty = rawQty;
  } else {
    if (Math.abs(rawQty) < 0.000001) fail(400, 'Adjustment quantity cannot be zero');
    moveQty = rawQty;
  }

  const loc = await storeFor(repo, req, access, idOf(b.physical_store_id || b.store_location_id), kind === 'out' ? 'issue' : 'receive');
  const signedDelta = kind === 'out' ? -moveQty : moveQty;
  const override = signedDelta < 0 ? parseNegativeOverride(req, { isFab: false }) : { allowNegativeOverride: false, overrideReason: null };

  const shelf = identity(item);
  const unitPrice = price(b.unit_price != null && b.unit_price !== '' ? b.unit_price : item.unit_cost);
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.txn_date || '')) ? String(b.txn_date) : day();
  const prevBal = Number(await balance(repo, shelf, loc.id) || 0);
  const balanceAfter = r3(prevBal + signedDelta);
  const legStore = await legacyStore(repo, loc);
  const ref = clean(b.ref) || clean(b.reference) || txnType.toUpperCase();
  const note = clean(b.note) || clean(b.reason) || null;

  const stockItem = isPgRepo(repo)
    ? await GrnService.resolveOrProvisionStockItem(repo, req, {
        stockItemId: item.stock_item_id,
        storeItem: item,
        description: item.name,
        partNumber: item.part_number,
        category: item.category,
        unit: item.unit,
        unitPrice: unitPrice != null ? Number(unitPrice) : null,
      })
    : null;

  if ((!isPgRepo(repo) || !stockItem) && signedDelta < 0) {
    const rule = await repo.get('SELECT mode, cutover FROM stock_opening WHERE section = ?', shelf.section);
    await checkStock(repo, req, shelf, loc, Math.abs(signedDelta), {
      always: false,
      counted: !(rule?.mode === 'cutover' && date < rule.cutover),
    });
  }

  const txnId = await repo.insert(
    `INSERT INTO general_item_txns (store_item_id, txn_type, qty, balance_after, unit_price, ref, txn_date, source, store_id, physical_store_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'item_txn', ?, ?)`,
    item.id, gitTypeMap[kind], signedDelta, balanceAfter, unitPrice, ref, date, legStore, loc.id
  );

  if (stockItem && isPgRepo(repo) && Math.abs(signedDelta) > 0.00001) {
    const core = repo.coreDb();
    const isCwSchema = !repo.schema || String(repo.schema).toLowerCase() === 'cw';
    await ensureLegacyOpeningSeed(
      core,
      repo.schema || 'cw',
      loc.id,
      stockItem,
      prevBal,
      unitPrice != null ? Number(unitPrice) : Number(item.unit_cost || 0),
      req.user
    );
    const ledgerRes = await StockLedgerService.postMovement(core, {
      storeLocationId: Number(loc.id),
      stockItemId: Number(stockItem.id),
      txnType: canonTxnTypeMap[kind],
      qtyDelta: signedDelta,
      unitCost: (kind === 'in' || kind === 'opening' || (unitPrice != null && Number(unitPrice) > 0)) ? Number(unitPrice || 0) : undefined,
      workshopId: legStore || loc.workshop_id || null,
      refType: 'item_txn',
      refId: txnId,
      refNo: ref,
      sourceTable: isCwSchema ? 'general_item_txns' : `${repo.schema}.general_item_txns`,
      sourceId: txnId,
      notes: note || `${txnType.toUpperCase()} (${item.name})`,
      idempotencyKey: `item_txn:${repo.schema}:${txnId}`,
      allowNegativeOverride: override.allowNegativeOverride,
      overrideReason: override.overrideReason,
      actor: req.user,
    });
    if (ledgerRes && !ledgerRes.replayed && ledgerRes.transaction && ledgerRes.transaction.allow_negative_override) {
      await repo.audit(
        req.user, 'stock_guard', txnId, 'negative_override',
        { stock_item_id: Number(stockItem.id), store_location_id: Number(loc.id), qty_delta: signedDelta },
        override.overrideReason
      );
    }
  }

  await move(repo, shelf, loc, {
    kind, qty: moveQty, price: unitPrice, date, source: 'general_item_txns', id: txnId, ref, note,
  });
  await repo.run(
    `UPDATE store_items
        SET balance = COALESCE((
          SELECT SUM(CASE WHEN sm.kind IN ('in','opening','adjust') THEN COALESCE(sm.qty, 0) ELSE -COALESCE(sm.qty, 0) END)
            FROM stock_moves sm
           WHERE sm.store_item_id = store_items.id AND COALESCE(sm.counts, 1) = 1
        ), ?)
      WHERE id = ?`,
    balanceAfter, item.id
  );

  await repo.audit(
    req.user, 'store_item', item.id, `txn_${txnType}`,
    { txn_id: txnId, qty: moveQty, signed_delta: signedDelta, balance_after: balanceAfter, physical_store_id: loc.id }
  );
  return { ok: true, id: txnId, txn_id: txnId, item_id: item.id, txn_type: txnType, kind, qty: moveQty, balance_after: balanceAfter };
}

// ===========================================================================
// PATH 5: General Rack Stock Adjustment (`POST /api/general-stock/items/:id/adjust`)
// ===========================================================================
async function adjustGeneralItem(ws, core, req, itemIdRaw) {
  const s = ws.schema;
  const id = idOf(itemIdRaw);
  const item = await ws.get(`SELECT * FROM ${s}.store_items WHERE id = ? AND is_general = TRUE`, [id]);
  if (!item) return null;

  const b = req.body || {};
  const rawKind = String(b.txn_type || b.kind || '').trim().toLowerCase();
  const kind = rawKind === 'in'
    ? 'receipt'
    : (rawKind === 'out' ? 'issue' : (['receipt', 'issue', 'adjustment'].includes(rawKind) ? rawKind : null));
  if (!kind) fail(400, 'txn_type must be receipt, issue or adjustment');

  const qtyMag = Math.abs(toNum(b.qty, 0));
  if (kind !== 'adjustment' && !(qtyMag > 0)) fail(400, 'Enter a quantity greater than 0');

  const jobId = b.job_id != null && b.job_id !== '' ? idOf(b.job_id) : null;
  let job = null;
  if (jobId) {
    job = await ws.get(`SELECT id, job_no, status, type, asset_id, project_id, issue_store_location_id FROM ${s}.job_cards WHERE id = ?`, [jobId]);
    if (!job) fail(400, 'Unknown job_id');
  }
  const isFab = Boolean(job && job.type === 'fabrication');
  const loc = await resolveStoreLocationForUser(core, req.user, b.physical_store_id || b.store_location_id || (isFab ? job.issue_store_location_id : null));
  const legStore = Number(loc.workshop_id || (req.user && (req.user.activeWorkshopId || req.user.workshop_id)) || 1);

  const explicitPrice = b.unit_price === '' || b.unit_price == null ? null : toNum(b.unit_price);
  const txnPrice = explicitPrice != null ? explicitPrice : ((kind === 'issue' || jobId) && item.unit_cost != null ? Number(item.unit_cost) : null);
  const assetId = idOf(b.asset_id) || (job ? idOf(job.asset_id) : null);
  const projectId = idOf(b.project_id) || (job ? idOf(job.project_id) : null);
  const txnDate = /^\d{4}-\d{2}-\d{2}$/.test(String(b.txn_date || '')) ? String(b.txn_date) : day();
  const refText = clean(b.reason || b.ref || b.note) || null;
  const isCwSchema = String(s).toLowerCase() === 'cw';

  let outMeta = null;
  await ws.withTransaction(async (txDb) => {
    const lockedItem = await txDb.get(`SELECT * FROM ${s}.store_items WHERE id = ? FOR UPDATE`, [id]);
    const prev = Number(lockedItem.balance) || 0;
    let signed;
    let balanceAfter;
    if (kind === 'receipt') {
      signed = qtyMag;
      balanceAfter = r3(prev + qtyMag);
    } else if (kind === 'issue') {
      signed = -qtyMag;
      balanceAfter = r3(prev - qtyMag);
    } else {
      balanceAfter = r3(qtyMag);
      signed = r3(qtyMag - prev);
    }

    const override = signed < 0 ? parseNegativeOverride(req, { isFab }) : { allowNegativeOverride: false, overrideReason: null };
    const txRepo = {
      client: 'postgres',
      schema: s,
      now: () => (typeof txDb.now === 'function' ? txDb.now() : 'CURRENT_TIMESTAMP'),
      coreDb: () => txDb.withSchema('core'),
      get: (sql, ...args) => readOne(txDb, qualifySimple(sql, s), args),
      all: (sql, ...args) => readAll(txDb, qualifySimple(sql, s), args),
      run: (sql, ...args) => txDb.run(qualifySimple(sql, s), args),
      tx: (fn) => fn(txRepo),
      audit: (u, entity, entityId, action, after, reason = null) => txDb.run(
        `INSERT INTO core.audit_log (user_id, entity, entity_id, action, after_json, reason) VALUES (?, ?, ?, ?, ?, ?)`,
        [u && u.id, entity, entityId, action, after == null ? null : JSON.stringify(after), reason]
      ),
    };

    const stockItem = await GrnService.resolveOrProvisionStockItem(txRepo, req, {
      stockItemId: lockedItem.stock_item_id,
      storeItem: lockedItem,
      description: lockedItem.name,
      partNumber: lockedItem.part_number,
      category: lockedItem.category,
      unit: lockedItem.unit,
      unitPrice: txnPrice != null ? txnPrice : Number(lockedItem.unit_cost || 0),
    });

    const coreTx = txDb.withSchema('core');
    const txnRow = await txDb.get(
      `INSERT INTO ${s}.general_item_txns
         (store_item_id, txn_type, qty, balance_after, unit_price, asset_id, project_id, job_id, ref, txn_date, store_id, physical_store_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING id`,
      [id, kind, signed, balanceAfter, txnPrice, assetId || null, projectId || null, jobId || null, refText, txnDate, legStore, Number(loc.id)]
    );
    const txnId = Number(txnRow.id);

    if (stockItem && Math.abs(signed) > 0.00001) {
      await ensureLegacyOpeningSeed(
        coreTx,
        s,
        loc.id,
        stockItem,
        prev,
        txnPrice != null ? txnPrice : Number(lockedItem.unit_cost || 0),
        req.user
      );
      const canonType = kind === 'receipt' ? 'GRN_IN' : (kind === 'issue' ? 'ISSUE_OUT' : 'COUNT_ADJUSTMENT');
      const ledgerRes = await StockLedgerService.postMovement(coreTx, {
        storeLocationId: Number(loc.id),
        stockItemId: Number(stockItem.id),
        txnType: canonType,
        qtyDelta: signed,
        unitCost: (kind === 'receipt' || (txnPrice != null && txnPrice > 0)) ? Number(txnPrice || 0) : undefined,
        workshopId: legStore,
        refType: 'general_stock_adjust',
        refId: txnId,
        refNo: refText || `GADJ-${txnId}`,
        sourceTable: isCwSchema ? 'general_item_txns' : `${s}.general_item_txns`,
        sourceId: txnId,
        jobId,
        assetId,
        notes: refText || `General stock ${kind} (${lockedItem.name})`,
        idempotencyKey: `gen_adj:${s}:${txnId}`,
        allowNegativeOverride: override.allowNegativeOverride,
        overrideReason: override.overrideReason,
        actor: req.user,
      });
      if (ledgerRes && !ledgerRes.replayed && ledgerRes.transaction && ledgerRes.transaction.allow_negative_override) {
        await txRepo.audit(
          req.user, 'stock_guard', txnId, 'negative_override',
          { stock_item_id: Number(stockItem.id), store_location_id: Number(loc.id), qty_delta: signed },
          override.overrideReason
        );
      }
    }

    // Legacy shadow mirror in stock_moves + store_items.balance
    const shelf = identity(lockedItem);
    const moveKind = kind === 'receipt' ? 'in' : (kind === 'issue' ? 'out' : 'adjust');
    const moveQty = kind === 'adjustment' ? signed : qtyMag;
    if (Math.abs(moveQty) > 0.00001) {
      await txDb.run(
        `INSERT INTO ${s}.stock_moves
           (section, item_key, item_name, store_item_id, kind, qty, unit_price, txn_date,
            source_table, source_id, counts, store_id, physical_store_id, ref, note, asset_id, job_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'general_item_txns', ?, 1, ?, ?, ?, ?, ?, ?)`,
        [
          shelf.section, shelf.key, shelf.name, id, moveKind, moveQty, txnPrice, txnDate,
          txnId, legStore, Number(loc.id), refText || kind.toUpperCase(), refText, assetId || null, jobId || null,
        ]
      );
    }
    await txDb.run(`UPDATE ${s}.store_items SET balance = ? WHERE id = ?`, [balanceAfter, id]);

    if (jobId) {
      await refreshJobTotalsAsync(txRepo, jobId);
    }
    if (assetId && txnDate) {
      const ds = formatDateOnly(txnDate) || '';
      const [yr, mo] = ds.split('-').map(Number);
      if (yr && mo) await recalcVehicleMonthAsync(txRepo, assetId, yr, mo);
    }

    outMeta = { kind, signed, balanceAfter, jobId, txnId };
  });

  await authRepo.auditAsync({
    userId: req.user && req.user.id,
    entity: 'store_item',
    entityId: id,
    action: 'stock_adjust',
    after: { kind: outMeta.kind, qty: outMeta.signed, balance: outMeta.balanceAfter, job_id: outMeta.jobId },
    reason: clean(b.reason || b.note),
  }).catch(() => {});

  const updated = await ws.get(`SELECT * FROM ${s}.store_items WHERE id = ?`, [id]);
  return {
    item: {
      ...updated,
      balance: Number(updated.balance || 0),
      unit_cost: updated.unit_cost == null ? null : Number(updated.unit_cost),
    },
    meta: outMeta,
  };
}

module.exports = {
  parseNegativeOverride,
  ensureLegacyOpeningSeed,
  provisionStoreItemOpening,
  postCanonicalIssueOut,
  createDirectIssue,
  createStockIssue,
  createMin,
  approveMin,
  receiveMin,
  rejectMin,
  recordItemTxn,
  adjustGeneralItem,
};
