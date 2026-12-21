'use strict';

const express = require('express');
const storesRepo = require('../db/repos/storesRepo');
// The fixture app can mount Stores without initializing the full SQLite server.
if (storesRepo.clientName === 'postgres') {
  module.exports = require('./storesPostgres');
} else {
module.exports = sqliteRouter();
}

function sqliteRouter() {
const { get, all, run, tx } = require('../db');
const { requireCap, hasCap, requireAuth } = require('../lib/auth');
// The segregation-of-duties checks below exempt the admin. isAdmin() is the one admin test: routes
// no longer check role names (Stage 1).
const { isAdmin } = require('../lib/access_rules');
const { asyncHandler, require_, toInt, toNum } = require('../lib/http');
const audit = require('../lib/audit');
const aliases = require('../lib/aliases');
const categories = require('../lib/categories');
const costing = require('../lib/costing');
const { sendXlsx } = require('../lib/export');
const emitter = require('../lib/emitter');
const stock = require('../lib/stock');
const jobstate = require('../lib/jobstate');
const permissions = require('../lib/permissions');
const places = require('../lib/places');
const scope = require('../lib/scope');
const stores = require('../lib/stores');
const stockCount = require('../lib/stock_count');
const stockRule = require('../lib/stock_rule');
const disposal = require('../lib/disposal');
const { lineReceiptSql, mrnReceiptSql, receivedLabel, d10 } = require('../lib/received_date');
const lubricants = require('../lib/lubricants');
const approvalLimits = require('../lib/approval_limits');
const requestRules = require('../lib/request_rules');   // Step 3a: no self sign-off; what was certified is approved
const {
  renderMinDocumentHtml,
  renderGrnDocumentHtml,
  renderMtnDocumentHtml,
  renderMrnDocumentHtml,
} = require('../lib/stores_documents');
const { sendPdf } = require('../lib/pdf_generator');
const supplyRoutes = require('../lib/supply_routes');
const chainPipeline = require('../lib/chain_pipeline');
const fs = require('fs');
const evidencePhotos = require('../lib/evidence_photos');
const reorderRebalance = require('../lib/reorder_rebalance');
const storeLocations = require('../lib/store_locations');
const pricingQueue = require('../lib/pricing_queue');
const siteAttribution = require('../lib/site_attribution');
const partLedger = require('../lib/part_number_ledger');

// The store a list is narrowed to: the one asked for (the screens send X-Store-Location-Id), else
// the person's own store. Someone in all-sites mode (head office, the Central Main Stores) who asks
// for no store sees every store, as everywhere else that reads isAllSitesMode (scope.js, assets,
// dashboard) - their default context is not a request to see the main store's shelf alone.
function listStoreId(req, { physical = false } = {}) {
  const asked = req.headers['x-store-location-id'] || req.query.store_location_id || (physical ? req.query.physical_store_id : null);
  if (asked) return toInt(asked);
  return req.user && !req.user.isAllSitesMode ? toInt(req.user.activeStoreId) : null;
}

// GRN list & count endpoints: when a Main Store / Admin user is operating in Central Main Stores
// All-Sites mode (`req.user.isAllSitesMode === true`), the automatic `X-Store-Location-Id: 1`
// context header must NOT hide Main Workshop (id=2), site-store, or legacy (NULL) GRNs.
// An explicit query parameter (?store_location_id= or ?physical_store_id=) still narrows to one store.
function grnListStoreId(req) {
  const explicitQuery = req.query.store_location_id || req.query.physical_store_id;
  if (explicitQuery) return toInt(explicitQuery);
  if (req.user && req.user.isAllSitesMode) return null;
  return listStoreId(req, { physical: true });
}

/**
 * Resolve optional store location filter for GRN / Issue list & count endpoints.
 * Head-office users in All-Sites mode (`isAllSitesMode`) see across all stores unless
 * they explicitly specify `x-store-location-id`, `store_location_id`, or `physical_store_id`.
 */
function resolveListStoreFilter(req) {
  const explicit = toInt(
    req.headers['x-store-location-id'] || req.query.store_location_id || req.query.physical_store_id
  );
  if (explicit) return explicit;
  return req.user?.isAllSitesMode ? null : toInt(req.user?.activeStoreId);
}

/**
 * Resolve the receiving physical store ID for any GRN receipt (Step 3: Purchasing & GRN Routing).
 * Rules:
 * 1. Explicit physical_store_id or store_location_id provided -> validate and use.
 * 2. mrn_line or mrn target_store_location_id -> validate and use.
 * 3. purchase_source:
 *    - 'head_office' without direct_delivery -> Central Main Store (MAIN-STORES, id = 1).
 *    - 'local_purchase' or direct_delivery -> Requesting workshop store (MAIN-WORKSHOP, id = 2, or site workshop store).
 * 4. Fallback -> Central Main Workshop Store (MAIN-WORKSHOP, id = 2).
 */
function resolveGrnPhysicalStoreId(opts = {}) {
  const { physicalStoreId, storeLocationId, mrnId, mrnLineId, purchaseSource, directDelivery } = opts;
  let pId = physicalStoreId != null && physicalStoreId !== '' ? toInt(physicalStoreId) : null;
  if (!pId && storeLocationId != null && storeLocationId !== '') {
    pId = toInt(storeLocationId);
  }

  // If explicit ID was provided, verify it exists and is active
  if (pId) {
    try {
      const loc = storeLocations.getStoreLocationById(pId);
      if (loc && loc.active) return pId;
    } catch {}
  }

  // 1. Check mrn_line target destination
  if (mrnLineId) {
    try {
      const ml = get('SELECT target_store_location_id FROM mrn_lines WHERE id = ?', toInt(mrnLineId));
      if (ml && ml.target_store_location_id) {
        const loc = storeLocations.getStoreLocationById(ml.target_store_location_id);
        if (loc && loc.active) return loc.id;
      }
    } catch {}
  }

  // 2. Check mrn target destination
  if (mrnId) {
    try {
      const m = get('SELECT target_store_location_id, workshop_id FROM mrn WHERE id = ?', toInt(mrnId));
      if (m && m.target_store_location_id) {
        const loc = storeLocations.getStoreLocationById(m.target_store_location_id);
        if (loc && loc.active) return loc.id;
      }
    } catch {}
  }

  // 3. Purchase source / supply route routing:
  const isDirect = Boolean(directDelivery);
  const src = purchaseSource || null;

  if (src === 'head_office' && !isDirect) {
    // If the request is for a specific workshop MRN, route to that workshop's physical store
    let wsId = null;
    try {
      if (mrnId) {
        const m = get('SELECT workshop_id, target_store_location_id FROM mrn WHERE id = ?', toInt(mrnId));
        if (m && m.target_store_location_id) {
          const loc = storeLocations.getStoreLocationById(m.target_store_location_id);
          if (loc && loc.active) return loc.id;
        }
        if (m) wsId = m.workshop_id;
      } else if (mrnLineId) {
        const ml = get('SELECT m.workshop_id, l.target_store_location_id FROM mrn_lines l JOIN mrn m ON m.id = l.mrn_id WHERE l.id = ?', toInt(mrnLineId));
        if (ml && ml.target_store_location_id) {
          const loc = storeLocations.getStoreLocationById(ml.target_store_location_id);
          if (loc && loc.active) return loc.id;
        }
        if (ml) wsId = ml.workshop_id;
      }
      if (wsId) {
        const wsStore = storeLocations.resolvePhysicalStore(wsId);
        if (wsStore && wsStore.active) return wsStore.id;
      }
    } catch {}
    // Otherwise central purchases go to Central Main Store (1 / MAIN-STORES)
    try {
      const ms = storeLocations.getStoreLocationByCode('MAIN-STORES');
      if (ms && ms.active) return ms.id;
    } catch {}
    return 1;
  }

  if (src === 'local_purchase' || isDirect) {
    // Local workshop purchases or direct deliveries route to requesting workshop store
    let wsId = null;
    try {
      if (mrnId) {
        const m = get('SELECT workshop_id FROM mrn WHERE id = ?', toInt(mrnId));
        if (m) wsId = m.workshop_id;
      } else if (mrnLineId) {
        const ml = get('SELECT m.workshop_id FROM mrn_lines l JOIN mrn m ON m.id = l.mrn_id WHERE l.id = ?', toInt(mrnLineId));
        if (ml) wsId = ml.workshop_id;
      }
      if (wsId) {
        const wsStore = storeLocations.resolvePhysicalStore(wsId);
        if (wsStore && wsStore.active) return wsStore.id;
      }
    } catch {}
    try {
      const mws = storeLocations.getStoreLocationByCode('MAIN-WORKSHOP');
      if (mws && mws.active) return mws.id;
    } catch {}
    return 2;
  }

  // 4. Fallback default: Main Workshop Stores (2 / MAIN-WORKSHOP) for legacy compatibility
  try {
    const mws = storeLocations.getStoreLocationByCode('MAIN-WORKSHOP');
    if (mws && mws.active) return mws.id;
  } catch {}
  return 2;
}

// One cell's worth of "when did this arrive", for a sheet or a printout. A spreadsheet has no
// tooltip, so whatever the hover would have said has to be in the cell itself.
const exportReceived = (r) => {
  const l = receivedLabel(r);
  if (!l.text || !l.split) return l.text;
  return `${l.text} (+${l.split} from ${d10(r.first_received)})`;
};

// Stock section -> the category label an issue is tagged with, so lines raised from the
// unified issue form land in the same buckets as the rest of the catalogue.
const SECTION_CATEGORY = {
  oil: 'Lubricants & Fluids',
  filter: 'Filters',
  battery: 'Battery',
  tyre: 'Tyres & Wheels',
  general: 'General Items',
};

// money rounding for issue lines
const n2price = (v) => Math.round((Number(v) || 0) * 100) / 100;
// trim to a string or null (blank fields must not become empty strings in the DB)
const clean = (v) => (v == null ? null : (String(v).trim() || null));

const { validate, z } = require('../middleware/validate');
const storeIdValidation = validate({ params: z.object({ id: z.coerce.number().int().positive() }) });
const positiveId = z.coerce.number().int().positive();
const mrnCreateValidation = validate({ body: z.object({ req_date: z.string().nullable().optional(), asset_id: positiveId.nullable().optional(), job_id: positiveId.nullable().optional() }).passthrough() });
const grnCreateValidation = validate({ body: z.object({ mrn_id: positiveId.nullable().optional(), mrn_line_id: positiveId.nullable().optional(), qty: z.coerce.number().positive().nullable().optional(), received_date: z.string().nullable().optional(), purchase_date: z.string().nullable().optional() }).passthrough() });
const issueCreateValidation = validate({ body: z.object({ asset_id: positiveId.nullable().optional(), job_id: positiveId.nullable().optional() }).passthrough() });
const mtnCreateValidation = validate({ body: z.object({ from_store_location_id: positiveId.nullable().optional(), to_store_location_id: positiveId.nullable().optional(), items: z.array(z.object({ qty: z.any().optional() }).passthrough()).nullable().optional(), lines: z.array(z.object({ qty: z.any().optional() }).passthrough()).nullable().optional() }).passthrough() });

const router = express.Router();

function atomic(action, handler) {
  return asyncHandler((req, res) => storesRepo.sendResult(res, storesRepo.sqliteMutation(req, action, () => {
    const result = { status: 200 };
    const response = {
      status(code) { result.status = code; return response; },
      json(body) { result.body = body; return response; },
    };
    handler(req, response);
    return result;
  })));
}

// ---- Improvement plan, Step 2c: the Stores lists are your own workshops' ----------------------
// With the workshops kept apart, someone outside head office sees the receipts, issues, transfers
// and pending request lines of the workshops they reach (scope.reach — a store keeper: every
// workshop their store serves). A receipt is its request's workshop's, else the store it came into;
// an issue its job card's, else the store it left; a request line its request's. Head office, and
// everyone while the workshops are not kept apart, sees everything, as before.
const GRN_WS = 'COALESCE(m.workshop_id, g.store_id)';     // over grn g LEFT JOIN mrn m
const ISSUE_WS = 'COALESCE(j.workshop_id, i.store_id)';   // over issues i LEFT JOIN job_cards j
/** ' AND …' keeping rows to the person's workshops ('' when they see them all). */
const ownWs = (user, expr) => scope.wsSql(expr, scope.reach(user));
/** The same condition on its own, for a clauses array (null when there is none). */
const ownWsCond = (user, expr) => { const s = ownWs(user, expr); return s ? s.slice(' AND '.length) : null; };
/** Guard a record whose workshop `sql` finds by id: null when the person may reach it, else the 403 body. */
function reachRefusal(user, what, sql, id) {
  if (!user) return null;
  let skipWorkshopScope = false;
  try {
    const context = require('../lib/context');
    const ss = context.storeScopeFor(user);
    if (!ss.isGlobal) {
      if (what === 'receipt') {
        const g = get(`
          SELECT g.physical_store_id, g.store_id, g.purchase_source, g.purchase_source_norm, m.workshop_id
            FROM grn g
            LEFT JOIN mrn m ON m.id = g.mrn_id
           WHERE g.id = ?`, id);
        const sid = (g && g.physical_store_id) || (g && g.store_id);
        const isOwnWorkshop = g && g.workshop_id && user.workshop_id && g.workshop_id === user.workshop_id;
        const isHeadOfficeGrn = g && (g.purchase_source === 'head_office' || g.purchase_source_norm === 'head_office');
        const isCwStoreUser = user.workshop_id === 1 && (ss.canAccess(1, 'view') || ss.canAccess(2, 'view'));
        if (isHeadOfficeGrn && isCwStoreUser) skipWorkshopScope = true;
        if (sid && !ss.canAccess(sid, 'view') && !isOwnWorkshop && !(isHeadOfficeGrn && isCwStoreUser)) {
          return { error: `Tenancy boundary violation: ${what} #${id} belongs to a different store location.`, status: 403 };
        }
      } else if (what === 'issue') {
        const i = get(`
          SELECT i.issue_store_location_id, i.physical_store_id, i.store_id, j.workshop_id
            FROM issues i
            LEFT JOIN job_cards j ON j.id = i.job_id
           WHERE i.id = ?`, id);
        const sid = (i && i.issue_store_location_id) || (i && i.physical_store_id) || (i && i.store_id);
        const isOwnWorkshop = i && i.workshop_id && user.workshop_id && i.workshop_id === user.workshop_id;
        if (sid && !ss.canAccess(sid, 'view') && !isOwnWorkshop) {
          return { error: `Tenancy boundary violation: ${what} #${id} belongs to a different store location.`, status: 403 };
        }
      }
    }
  } catch (_) {}

  if (skipWorkshopScope || !scope.enabled()) return null;
  const r = get(sql, id);
  if (!r) return null;
  const ws = r.ws || require('../lib/workshops').defaultId();
  return scope.mayReach(user, ws) ? null : scope.refusal(what, ws);
}
const receiptRefusal = (user, id) => reachRefusal(user, 'receipt',
  `SELECT ${GRN_WS} AS ws FROM grn g LEFT JOIN mrn m ON m.id = g.mrn_id WHERE g.id = ?`, id);
const issueRefusal = (user, id) => reachRefusal(user, 'issue',
  `SELECT ${ISSUE_WS} AS ws FROM issues i LEFT JOIN job_cards j ON j.id = i.job_id WHERE i.id = ?`, id);
const lineRefusal = (user, id) => reachRefusal(user, 'request',
  'SELECT m.workshop_id AS ws FROM mrn_lines ml JOIN mrn m ON m.id = ml.mrn_id WHERE ml.id = ?', id);

/**
 * Cascade a GRN's unit price across all linked issues, job parts, general items,
 * and refresh affected Job Cards so costs update immediately.
 */
function cascadeGrnPrice(grnId, unitPrice) {
  if (unitPrice === undefined || unitPrice === '' || unitPrice === null || isNaN(Number(unitPrice))) {
    return { issuesUpdated: 0, jobPartsUpdated: 0, jobsRefreshed: 0 };
  }
  const price = toNum(unitPrice);
  const grn = get('SELECT id, mrn_id, mrn_line_id, store_item_id, description, qty, delivery_date, grn_date FROM grn WHERE id = ?', grnId);
  if (!grn) return { issuesUpdated: 0, jobPartsUpdated: 0, jobsRefreshed: 0 };

  const affectedJobIds = new Set();
  const buckets = new Map();
  let issuesUpdated = 0;
  let jobPartsUpdated = 0;
  const trackBucket = (assetId, dateStr) => {
    if (!assetId || !dateStr) return;
    const ym = String(dateStr).slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(ym)) return;
    const [year, month] = ym.split('-').map(Number);
    if (year && month) buckets.set(`${assetId}:${ym}`, { assetId, year, month });
  };

  run("UPDATE stock_moves SET unit_price = ? WHERE source_table = 'grn' AND source_id = ?", price, grnId);

  // 1. Update all issues linked to this GRN (by grn_id or mrn_line_id)
  const linkedIssues = all(`
    SELECT id, job_id, asset_id, issue_date, qty, description FROM issues
     WHERE grn_id = ?
        OR (? IS NOT NULL AND mrn_line_id = ?)
  `, grnId, grn.mrn_line_id, grn.mrn_line_id);
  for (const iss of linkedIssues) {
    run(
      'UPDATE issues SET unit_price = ?, grn_id = COALESCE(grn_id, ?) WHERE id = ?',
      price, grnId, iss.id
    );
    issuesUpdated++;
    run("UPDATE stock_moves SET unit_price = ? WHERE source_table = 'issues' AND source_id = ?", price, iss.id);
    trackBucket(iss.asset_id, iss.issue_date);
    if (iss.job_id) {
      affectedJobIds.add(iss.job_id);
      const hasJp = get(`
        SELECT id FROM job_parts
         WHERE job_id = ?
           AND (
             (source_type = 'issue' AND source_id = ?)
             OR (source_type = 'grn' AND source_id = ?)
             OR (? IS NOT NULL AND mrn_line_id = ?)
           )
         LIMIT 1
      `, iss.job_id, iss.id, grnId, grn.mrn_line_id, grn.mrn_line_id);
      if (!hasJp) {
        const hasGit = get('SELECT id FROM general_item_txns WHERE source_issue_id = ? LIMIT 1', iss.id);
        if (!hasGit) {
          run(
            `INSERT INTO job_parts (job_id, mrn_line_id, description, qty, unit_price, source_type, source_id)
             VALUES (?, ?, ?, ?, ?, 'issue', ?)`,
            iss.job_id, grn.mrn_line_id || null, iss.description || grn.description || 'Store Issue', iss.qty || 1, price, iss.id
          );
          jobPartsUpdated++;
        }
      }
    }

    // Update job_parts that came from this issue
    const jpRes = run("UPDATE job_parts SET unit_price = ? WHERE source_type = 'issue' AND source_id = ?", price, iss.id);
    jobPartsUpdated += jpRes.changes || 0;

    // Update general_item_txns that came from this issue
    run('UPDATE general_item_txns SET unit_price = ? WHERE source_issue_id = ?', price, iss.id);
  }

  // 2. Update job_parts directly linked to this GRN (source_type = 'grn')
  const grnParts = all(`
    SELECT jp.job_id, jc.asset_id, jc.completed_at, jc.requested_at
      FROM job_parts jp
      LEFT JOIN job_cards jc ON jc.id = jp.job_id
     WHERE jp.source_type = 'grn' AND jp.source_id = ?
  `, grnId);
  for (const gp of grnParts) {
    if (gp.job_id) affectedJobIds.add(gp.job_id);
    trackBucket(gp.asset_id, grn.delivery_date || grn.grn_date || gp.completed_at || gp.requested_at);
  }
  jobPartsUpdated += (run("UPDATE job_parts SET unit_price = ? WHERE source_type = 'grn' AND source_id = ?", price, grnId).changes || 0);

  // 3. Update job_parts linked via mrn_line_id
  if (grn.mrn_line_id) {
    const mlParts = all(`
      SELECT jp.job_id, jc.asset_id, jc.completed_at, jc.requested_at
        FROM job_parts jp
        LEFT JOIN job_cards jc ON jc.id = jp.job_id
       WHERE jp.mrn_line_id = ?
    `, grn.mrn_line_id);
    for (const mlp of mlParts) {
      if (mlp.job_id) affectedJobIds.add(mlp.job_id);
      trackBucket(mlp.asset_id, grn.delivery_date || grn.grn_date || mlp.completed_at || mlp.requested_at);
    }
    jobPartsUpdated += (run('UPDATE job_parts SET unit_price = ? WHERE mrn_line_id = ?', price, grn.mrn_line_id).changes || 0);
  }

  // 4. Update store_items catalog unit_cost if store_item_id or description matches
  let storeItemId = grn.store_item_id;
  if (storeItemId) {
    run('UPDATE store_items SET unit_cost = ? WHERE id = ?', price, storeItemId);
  } else if (grn.description) {
    const si = get('SELECT id FROM store_items WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) LIMIT 1', grn.description);
    if (si) {
      storeItemId = si.id;
      run('UPDATE store_items SET unit_cost = ? WHERE id = ?', price, si.id);
    }
  }

  // 5. Update unpriced general_item_txns and issues/job_parts for this store item
  if (storeItemId) {
    const gitJobs = all('SELECT DISTINCT job_id FROM general_item_txns WHERE store_item_id = ? AND (unit_price IS NULL OR unit_price <= 0) AND job_id IS NOT NULL', storeItemId);
    for (const gj of gitJobs) {
      if (gj.job_id) affectedJobIds.add(gj.job_id);
    }
    run('UPDATE general_item_txns SET unit_price = ? WHERE store_item_id = ? AND (unit_price IS NULL OR unit_price <= 0)', price, storeItemId);

    const unpricedIssues = all('SELECT id, job_id, asset_id, issue_date FROM issues WHERE store_item_id = ? AND (unit_price IS NULL OR unit_price <= 0)', storeItemId);
    for (const ui of unpricedIssues) {
      run('UPDATE issues SET unit_price = ? WHERE id = ?', price, ui.id);
      issuesUpdated++;
      run("UPDATE stock_moves SET unit_price = ? WHERE source_table = 'issues' AND source_id = ?", price, ui.id);
      trackBucket(ui.asset_id, ui.issue_date);
      if (ui.job_id) affectedJobIds.add(ui.job_id);
      jobPartsUpdated += (run("UPDATE job_parts SET unit_price = ? WHERE source_type = 'issue' AND source_id = ? AND (unit_price IS NULL OR unit_price <= 0)", price, ui.id).changes || 0);
    }
  }

  // 6. Check if MRN was raised for a specific job card
  if (grn.mrn_id) {
    const m = get('SELECT job_id FROM mrn WHERE id = ?', grn.mrn_id);
    if (m && m.job_id) affectedJobIds.add(m.job_id);
  }

  // 7. Refresh totals on all affected Job Cards and monthly vehicle rollups
  const costing = require('../lib/costing');
  for (const jid of affectedJobIds) {
    try {
      costing.refreshJobTotals(jid);
    } catch (_) {}
  }
  for (const b of buckets.values()) {
    try {
      costing.recalcVehicleMonth(b.assetId, b.year, b.month);
    } catch (_) {}
  }

  return { issuesUpdated, jobPartsUpdated, jobsRefreshed: affectedJobIds.size };
}
// A receipt voucher is the workshops' whose receipts are on it: yours when any of them is.
const VOUCHER_LINES = 'FROM grn g LEFT JOIN mrn m ON m.id = g.mrn_id WHERE (g.voucher_id = v.id OR g.grn_no = v.grn_no)';
function voucherRefusal(user, idOrNo) {
  if (!scope.enabled() || scope.reach(user) == null) return null;
  const v = get('SELECT id, grn_no FROM grn_vouchers WHERE id = ? OR grn_no = ?', toInt(idOrNo), String(idOrNo));
  if (!v) return null;
  const mine = get(`SELECT 1 x FROM grn g LEFT JOIN mrn m ON m.id = g.mrn_id WHERE (g.voucher_id = ? OR g.grn_no = ?)${ownWs(user, GRN_WS)} LIMIT 1`, v.id, v.grn_no);
  if (mine) return null;
  const first = get(`SELECT ${GRN_WS} AS ws FROM grn g LEFT JOIN mrn m ON m.id = g.mrn_id WHERE g.voucher_id = ? OR g.grn_no = ? ORDER BY g.id LIMIT 1`, v.id, v.grn_no);
  const ws = (first && first.ws) || require('../lib/workshops').defaultId();
  return scope.refusal('receipt voucher', ws);
}
// An issue note is its own workshop's, else its job card's. An old single issue shown as a note
// (GET /min/:id falls back to it) is that issue's.
const MIN_WS = 'COALESCE(n.workshop_id, j.workshop_id)';   // over min_notes n LEFT JOIN job_cards j
function minRefusal(user, idOrNo) {
  if (!scope.enabled()) return null;
  const n = get(`SELECT ${MIN_WS} AS ws FROM min_notes n LEFT JOIN job_cards j ON j.id = n.job_id WHERE n.id = ? OR n.min_no = ?`, toInt(idOrNo), String(idOrNo));
  if (!n) return issueRefusal(user, toInt(idOrNo));
  const ws = n.ws || require('../lib/workshops').defaultId();
  return scope.mayReach(user, ws) ? null : scope.refusal('issue note', ws);
}
const guardMin = (req, res, next) => { const no = minRefusal(req.user, req.params.id); return no ? res.status(403).json(no) : next(); };
// A transfer note is its own workshop's (the one that wrote it: mtn.workshop_id) and each workshop
// at either end, on the note or on any of its items — the place keys of a workshop are 'w:<id>'.
/** Assigned to a store (or working in one): the store context holds them, as in scope.reach. */
function hasStoreContext(user) {
  if (!user) return false;
  if (user.activeStoreId) return true;
  try { return (storeLocations.getUserStoreLocations(user.id) || []).length > 0; } catch (_) { return false; }
}
function mtnOwnCond(user) {
  const r = scope.enabled() ? scope.reach(user) : null;
  let storeIds = null;
  try {
    // Only a real store context holds someone to its transfers, as in scope.reach (contextWorkshop):
    // with no store assigned, storeScopeFor still names a fallback "primary" store, and that is not
    // a reason to hide the other workshops' notes while the workshops are not kept apart.
    const storeScope = require('../lib/context').storeScopeFor(user);
    if (!storeScope.isGlobal && hasStoreContext(user)) {
      storeIds = (storeScope.storeIds || [storeScope.primaryStoreId]).filter(Boolean).map(Number);
    }
  } catch (e) {}

  if (r == null && !storeIds) return null;

  const clauses = [];
  if (r != null) {
    const ids = r.map(Number).filter(Number.isInteger);
    if (ids.length) {
      const places = ids.map((i) => `'w:${i}'`).join(',');
      clauses.push(`(${scope.storeOfRow('t.workshop_id')} IN (${ids.join(',')}) OR t.from_place IN (${places}) OR t.to_place IN (${places})
               OR EXISTS (SELECT 1 FROM mtn_lines mx WHERE mx.mtn_id = t.id AND (mx.from_place IN (${places}) OR mx.to_place IN (${places}))))`);
    }
  }
  if (storeIds && storeIds.length) {
    clauses.push(`(t.from_store_location_id IN (${storeIds.join(',')}) OR t.to_store_location_id IN (${storeIds.join(',')}) OR t.from_store_id IN (${storeIds.join(',')}) OR t.to_store_id IN (${storeIds.join(',')}))`);
  }
  if (!clauses.length) return '0';
  return '(' + clauses.join(' OR ') + ')';
}
function mtnRefusal(user, idOrNo) {
  const cond = mtnOwnCond(user);
  if (!cond) return null;
  const t = get('SELECT id, workshop_id FROM mtn t WHERE t.id = ? OR t.mtn_no = ?', toInt(idOrNo), String(idOrNo));
  if (!t || get(`SELECT 1 x FROM mtn t WHERE t.id = ? AND ${cond}`, t.id)) return null;
  return scope.refusal('transfer note', t.workshop_id || require('../lib/workshops').defaultId());
}
const guardMtn = (req, res, next) => { const no = mtnRefusal(req.user, req.params.id); return no ? res.status(403).json(no) : next(); };
const guardMtnLine = (req, res, next) => {
  const l = get('SELECT mtn_id FROM mtn_lines WHERE id = ?', toInt(req.params.id));
  const no = l && mtnRefusal(req.user, l.mtn_id);
  return no ? res.status(403).json(no) : next();
};
/** Express guard: `check(user, id)` on the route's :id. */
const guardId = (check) => (req, res, next) => { const no = check(req.user, toInt(req.params.id)); return no ? res.status(403).json(no) : next(); };
const guardReceipt = guardId(receiptRefusal);
const guardVoucher = (req, res, next) => { const no = voucherRefusal(req.user, req.params.id); return no ? res.status(403).json(no) : next(); };

// ---- numbering (continues existing sequences) -----------------------------
function nextMrnNo() {
  const r = get(`SELECT MAX(CAST(mrn_no AS INTEGER)) m FROM mrn WHERE mrn_no GLOB '[0-9]*'`);
  return String((r && r.m ? r.m : 167442) + 1);
}
function nextMtnNo() {
  const r = get(`SELECT MAX(CAST(mtn_no AS INTEGER)) m FROM mtn WHERE mtn_no GLOB '[0-9]*'`);
  return String((r && r.m ? r.m : 57814) + 1);
}
function nextMinNo() {
  const r = get(`SELECT MAX(CAST(REPLACE(min_no, 'MIN-', '') AS INTEGER)) m FROM min_notes WHERE min_no GLOB '*[0-9]*'`);
  const r2 = get(`SELECT MAX(CAST(REPLACE(min_no, 'MIN-', '') AS INTEGER)) m FROM issues WHERE min_no GLOB '*[0-9]*'`);
  const maxM = Math.max(r && r.m ? r.m : 0, r2 && r2.m ? r2.m : 0);
  return String(maxM >= 2799 ? maxM + 1 : 2800);
}
function nextGrnVoucherNo() {
  const r = get(`SELECT MAX(CAST(REPLACE(grn_no, 'GRN-', '') AS INTEGER)) m FROM grn_vouchers WHERE grn_no GLOB '*[0-9]*'`);
  const r2 = get(`SELECT MAX(CAST(REPLACE(grn_no, 'GRN-', '') AS INTEGER)) m FROM grn WHERE grn_no GLOB '*[0-9]*'`);
  const maxM = Math.max(r && r.m ? r.m : 0, r2 && r2.m ? r2.m : 0);
  return String(maxM >= 1451 ? maxM + 1 : 1452);
}
function resolveAssetId(body, prefix) {
  const idKey = prefix ? `${prefix}_asset_id` : 'asset_id';
  const textKey = prefix ? `${prefix}_asset` : 'asset';
  if (body[idKey]) return { assetId: toInt(body[idKey]), unresolved: null };
  if (body[textKey]) {
    const r = aliases.resolveAsset(body[textKey], { source: 'stores' });
    return { assetId: r.assetId, unresolved: r.resolved ? null : { aliasId: r.aliasId, raw: body[textKey] } };
  }
  return { assetId: null, unresolved: null };
}

// The shared container job for stores issues that aren't tied to a specific vehicle job
// (general consumables). Same 'general-workshop' card daily-work uses — every issue keeps
// a cost object. Created once, reused thereafter.
// Exempt from "a card needs an approved job request" (routes/jobcards.js): a cost container, not
// a repair — synthesized_no = 1 is what marks it as one.
// Step 2c: the person's own workshop's card — one per workshop (src/lib/workshops.js), as Daily
// Work has. It always took the main workshop's, so with the workshops kept apart a site could not
// issue to it at all (its own card check refused), and before that its issues went to Central.
function generalWorkshopJobId(user) {
  const workshops = require('../lib/workshops');
  return workshops.generalCardId(workshops.homeOf(user), { create: true, description: 'General workshop stores issues (not vehicle-specific)' });
}

router.get('/', asyncHandler(async (req, res) => {
  const repo = await storesRepo.forUser(req.user);
  const items = await repo.all('SELECT * FROM store_items ORDER BY name LIMIT 500');
  res.json({ items, count: items.length });
}));

router.get('/numbers', asyncHandler((_req, res) => res.json({
  next_mrn: nextMrnNo(),
  next_mtn: nextMtnNo(),
  next_min: nextMinNo(),
  next_grn: nextGrnVoucherNo(),
  next_chain: chainPipeline.nextChainNo(),
})));

// ---- store items ----------------------------------------------------------
router.get('/items', asyncHandler(async (req, res) => {
  const clauses = [];
  const params = [];
  if (req.query.q) { clauses.push('(s.name LIKE ? OR s.part_number LIKE ?)'); params.push('%' + req.query.q + '%', '%' + req.query.q + '%'); }
  if (req.query.is_general !== undefined) { clauses.push('s.is_general = ?'); params.push(toInt(req.query.is_general)); }
  if (req.query.category_id) {
    clauses.push('s.category_id IN (SELECT id FROM item_categories WHERE id = ? OR parent_id = ?)');
    params.push(toInt(req.query.category_id), toInt(req.query.category_id));
  }
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  // Step 2c: the balance and level of your own store, when you are kept to it.
  const repo = await storesRepo.forUser(req.user);
  res.json(require('../lib/store_shelf').ownStoreRows(req.user, await repo.all(
    `SELECT s.*, sub.name AS sub_category, p.name AS parent_category
       FROM store_items s
       LEFT JOIN item_categories sub ON sub.id = s.category_id
       LEFT JOIN item_categories p ON p.id = sub.parent_id
       ${where} ORDER BY s.name LIMIT ${toInt(req.query.limit, 500)}`, ...params)));
}));

router.post('/items', requireCap('stores.items.edit'), asyncHandler((req, res) => {
  const b = req.body;
  require_(b, ['name']);
  const cat = categories.resolve(b);
  const info = run(
    `INSERT INTO store_items (name, part_number, category, category_id, unit, rack, min_stock, is_general, balance)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    b.name, b.part_number || null, cat.category, cat.category_id, b.unit || 'nos', b.rack || null,
    toNum(b.min_stock, 0), b.is_general ? 1 : 0, toNum(b.balance, 0)
  );
  audit.record({ userId: req.user.id, entity: 'store_item', entityId: info.lastInsertRowid, action: 'create' });
  res.status(201).json(get('SELECT * FROM store_items WHERE id = ?', info.lastInsertRowid));
}));

router.patch('/items/:id', requireCap('stores.items.edit'), asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const sets = [];
  const params = [];
  for (const c of ['name', 'part_number', 'unit', 'rack', 'min_stock']) {
    if (req.body[c] !== undefined) { sets.push(`${c} = ?`); params.push(req.body[c]); }
  }
  // category / category_id always move together (the label is the parent's name).
  if (req.body.category_id !== undefined || req.body.category !== undefined) {
    const cat = categories.resolve(req.body);
    sets.push('category = ?', 'category_id = ?');
    params.push(cat.category, cat.category_id);
  }
  if (sets.length) run(`UPDATE store_items SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
  res.json(get('SELECT * FROM store_items WHERE id = ?', id));
}));

// Step 2c: an item's movements in your own store.
router.get('/items/:id/ledger', asyncHandler((req, res) => {
  const own = scope.storeFilter(req.user, 'store_id');
  res.json(all(`SELECT * FROM general_item_txns WHERE store_item_id = ?${own.sql ? ' AND ' + own.sql : ''} ORDER BY id DESC`,
    toInt(req.params.id), ...own.params));
}));

router.post('/items/:id/txn', requireCap('stores.items.txn'), asyncHandler((req, res) => {
  const itemId = toInt(req.params.id);
  const item = get('SELECT * FROM store_items WHERE id = ?', itemId);
  if (!item) return res.status(404).json({ error: 'Item not found' });
  const b = req.body;
  require_(b, ['txn_type', 'qty']);
  const qtyMag = Math.abs(toNum(b.qty, 0));
  const prevRow = get('SELECT balance_after FROM general_item_txns WHERE store_item_id = ? ORDER BY id DESC LIMIT 1', itemId);
  const prev = prevRow ? prevRow.balance_after : (item.balance || 0);
  let signedQty;
  let balanceAfter;
  switch (b.txn_type) {
    case 'receipt': signedQty = qtyMag; balanceAfter = prev + qtyMag; break;
    case 'issue': signedQty = -qtyMag; balanceAfter = prev - qtyMag; break;
    case 'opening': balanceAfter = qtyMag; signedQty = qtyMag - prev; break;
    case 'adjustment': balanceAfter = qtyMag; signedQty = qtyMag - prev; break;
    default: return res.status(400).json({ error: 'Invalid txn_type' });
  }
  // Stage 4: an opening or an adjustment sets the whole company's figure — not with several stores.
  if (['opening', 'adjustment'].includes(b.txn_type) && stores.wholeCountRefusal()) {
    return res.status(409).json({ error: stores.wholeCountRefusal() });
  }
  const { assetId } = resolveAssetId(b);
  // Onto a job card: it must exist, and a finished card takes it only after a confirmation.
  if (toInt(b.job_id)) {
    const job = get('SELECT id, job_no, status FROM job_cards WHERE id = ?', toInt(b.job_id));
    if (!job) return res.status(400).json({ error: 'Unknown job card' });
    { const no = scope.jobRefusal(req.user, job.id); if (no) return res.status(403).json(no); }   // Step 2c
    const g = jobstate.checkAdd(job, 'general', { user: req.user, allowClosed: !!b.allow_closed });
    if (!g.ok) return res.status(g.status).json(g.body);
  }
  let txnPrice = b.unit_price === undefined || b.unit_price === '' || b.unit_price === null ? null : toNum(b.unit_price);
  if (txnPrice == null && (b.txn_type === 'issue' || toInt(b.job_id))) {
    const si = get('SELECT unit_cost FROM store_items WHERE id = ?', itemId);
    if (si && si.unit_cost != null && si.unit_cost > 0) txnPrice = si.unit_cost;
  }
  if (b.txn_type === 'issue' && balanceAfter < 0 && !b.allow_negative_override) {
    return res.status(409).json({ error: `Insufficient stock for ${item.name}. Available: ${prev}, requested: ${qtyMag}.` });
  }
  const result = tx(() => {
    const storeId = stores.forEntry(req.user, toInt(b.job_id), b.txn_date);
    const info = run(
      `INSERT INTO general_item_txns (store_item_id, txn_type, qty, balance_after, asset_id, job_id, unit_price, ref, txn_date, store_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      itemId, b.txn_type, signedQty, balanceAfter, assetId || null, toInt(b.job_id),
      txnPrice, b.ref || null,
      b.txn_date || new Date().toISOString().slice(0, 10),
      // Stage 4: the job card's workshop's store, else the store of whoever wrote it down.
      storeId
    );
    run('UPDATE store_items SET balance = ? WHERE id = ?', balanceAfter, itemId);
    const guardOpts = {
      actor: req.user,
      allowNegativeOverride: !!b.allow_negative_override,
      overrideReason: b.override_reason,
    };
    if (b.txn_type === 'issue') {
      stockRule.checkLedgerBalance({
        name: item.name,
        balanceAfter,
        wanted: qtyMag,
        storeLabel: stores.label(storeId),
      }, guardOpts);
    }
    stockRule.check(stock.sync({ general_item_txns: [info.lastInsertRowid] }), guardOpts);      // Part 3
    if (toInt(b.job_id)) {
      try { require('../lib/costing').refreshJobTotals(toInt(b.job_id)); } catch (_) {}
    }
    return get('SELECT * FROM general_item_txns WHERE id = ?', info.lastInsertRowid);
  });
  audit.record({ userId: req.user.id, entity: 'general_item_txn', entityId: result.id, action: 'create' });
  res.status(201).json(result);
}));

// Step 2c: what your own store must reorder, at its own levels.
router.get('/reorder', asyncHandler((req, res) => {
  if (!scope.ownStore(req.user)) {
    return res.json(all('SELECT * FROM store_items WHERE is_general = 1 AND min_stock > 0 AND balance <= min_stock ORDER BY name'));
  }
  const rows = require('../lib/store_shelf').ownStoreRows(req.user, all('SELECT * FROM store_items WHERE is_general = 1 ORDER BY name'));
  res.json(rows.filter((r) => r.min_stock > 0 && r.balance <= r.min_stock));
}));

// ---- item picker + on-the-fly catalogue entries ---------------------------
// One search across the whole catalogue for the "which item?" pickers: item number,
// name, every part number ever seen for it, and the category. Most-requested first,
// so the items the workshop actually asks for surface at the top.
// The category a lubricant line is filed under. Looked up once and remembered — it is the same
// row for every search, and it may not exist on a bare database.
let _lubeCat;
function lubeCategoryId() {
  if (_lubeCat === undefined) {
    const c = get(`SELECT id FROM item_categories WHERE name = 'Lubricants & Fluids' LIMIT 1`);
    _lubeCat = c ? c.id : null;
  }
  return _lubeCat;
}

// ---- Canonical Stock Master, Unique Part Numbers, Bulk Assign, Bin Card & Opening Baseline ----

router.get('/stock-master/prefixes', asyncHandler((_req, res) => {
  const list = partLedger.CATEGORY_PREFIXES.map((p) => ({
    ...p,
    next_preview: partLedger.peekNextPartNumber(p.prefix).part_number,
  }));
  res.json(list);
}));

router.get('/stock-master/next-part-number', asyncHandler((req, res) => {
  const prefix = String(req.query.prefix || 'GEN');
  res.json(partLedger.peekNextPartNumber(prefix));
}));

router.get('/stock-master/check-part-number', asyncHandler((req, res) => {
  res.json(partLedger.checkPartNumberDuplicate(req.query.part_number, req.query.exclude_id));
}));

router.get('/stock-master', asyncHandler((req, res) => {
  const storeParam = req.query.store_id === 'all' ? null : (toInt(req.query.store_id) || listStoreId(req, { physical: true }));
  const result = partLedger.searchStockMaster({
    q: req.query.q || '',
    section: req.query.section || '',
    category_prefix: req.query.category_prefix || '',
    missing_part_no: req.query.missing_part_no === '1' || req.query.missing_part_no === 'true',
    assigned_only: req.query.assigned_only === '1' || req.query.assigned_only === 'true',
    has_stock: req.query.has_stock === '1' || req.query.has_stock === 'true',
    store_id: storeParam,
    limit: toInt(req.query.limit, 150),
    offset: toInt(req.query.offset, 0),
  });
  res.json({
    ...result,
    store_id: storeParam,
    stores: all('SELECT id, code, name, store_type, is_default FROM store_locations WHERE active = 1 ORDER BY is_default DESC, id'),
  });
}));

router.patch('/stock-master/:id/part-number', requireCap('stores.items.edit', 'stores.issue', 'stores.stock_issue'), asyncHandler((req, res) => {
  const updated = partLedger.assignPartNumber(toInt(req.params.id), req.body || {}, req.user);
  emitter.emit('stock_updated', { stock_item_id: updated.id, action: 'assign_part_number' });
  res.json(updated);
}));

router.post('/stock-master/bulk-assign-part-numbers', requireCap('stores.items.edit'), asyncHandler((req, res) => {
  const items = Array.isArray(req.body && req.body.items) ? req.body.items : [];
  const result = partLedger.bulkAssignPartNumbers(items, req.user);
  emitter.emit('stock_updated', { action: 'bulk_assign_part_numbers', count: result.count });
  res.json({ ok: true, ...result });
}));

router.post('/stock-master/quick-create', requireCap('stores.items.edit', 'stores.items.create', 'stores.issue', 'stores.stock_issue'), asyncHandler((req, res) => {
  const created = partLedger.quickCreateStockItem({
    ...(req.body || {}),
    store_id: (req.body && req.body.store_id) || listStoreId(req, { physical: true }),
  }, req.user);
  emitter.emit('stock_updated', { stock_item_id: created.id, action: 'quick_create' });
  res.status(201).json(created);
}));

router.get('/stock-master/:id/bin-card', asyncHandler((req, res) => {
  const storeParam = req.query.store_id === 'all' ? null : (toInt(req.query.store_id) || null);
  const data = partLedger.getBinCard(toInt(req.params.id), {
    store_id: storeParam,
    limit: toInt(req.query.limit, 100),
    offset: toInt(req.query.offset, 0),
  });
  res.json(data);
}));

router.post('/stock-master/opening-baseline', requireCap('stores.items.edit', 'stores.stock.count', 'stores.count.approve'), asyncHandler((req, res) => {
  const b = req.body || {};
  const result = partLedger.postOpeningBaseline({
    items: Array.isArray(b.items) ? b.items : [],
    store_id: toInt(b.store_id) || listStoreId(req, { physical: true }),
    baseline_date: b.baseline_date,
    notes: b.notes,
  }, req.user);
  emitter.emit('stock_updated', { action: 'opening_baseline', store_id: result.store_id, count: result.count });
  res.status(201).json({ ok: true, ...result });
}));

router.get('/items/search', asyncHandler((req, res) => {
  const raw = String(req.query.q || '').trim();
  if (!raw) return res.json([]);
  const lim = Math.min(toInt(req.query.limit, 25), 100);
  const storeParam = toInt(req.query.store_id) || listStoreId(req, { physical: true });

  // Unified search across canonical stock_items (General, Lubricants/Oil, Filters, Tyres, Batteries)
  // ranked by exact Part Number -> prefix Part Number -> OEM/alias -> Name
  const master = partLedger.searchStockMaster({
    q: raw,
    section: req.query.section || '',
    store_id: storeParam,
    limit: lim,
  }).items;

  // Also include lubricant alias hits (e.g., "Kerosine" -> "Karosine Oil") if not already matched
  const seenIds = new Set(master.map((m) => m.stock_item_id));
  const lubeAliasHits = all(
    `SELECT p.id AS product_id, p.stock_item_id, p.code, p.name, p.unit, p.unit_price
       FROM products p
       JOIN lubricant_aliases a ON a.product_id = p.id
      WHERE COALESCE(p.active, 1) = 1 AND a.resolved = 1 AND a.raw_norm LIKE ?
      LIMIT 10`,
    '%' + lubricants.normLube(raw) + '%'
  );
  for (const p of lubeAliasHits) {
    if (!p.stock_item_id || seenIds.has(p.stock_item_id)) continue;
    const sk = partLedger.getStockItemById(p.stock_item_id, storeParam);
    if (sk) {
      seenIds.add(sk.id);
      master.unshift({
        id: sk.id,
        stock_item_id: sk.id,
        store_item_id: null,
        product_id: p.product_id,
        code: sk.code,
        section: 'oil',
        name: sk.name,
        part_number: sk.part_number,
        oem_part_numbers: sk.oem_part_numbers,
        category_prefix: sk.category_prefix || 'LUB',
        category_id: sk.category_id || lubeCategoryId(),
        category_name: 'Lubricants & Fluids',
        sub_category_name: null,
        unit: sk.unit || p.unit || 'L',
        unit_price: sk.unit_price || p.unit_price || 0,
        on_hand_qty: sk.on_hand_qty,
        reserved_qty: sk.reserved_qty,
        available_qty: sk.available_qty,
        baseline_at: sk.baseline_at,
      });
    }
  }

  const out = master.slice(0, lim).map((r) => ({
    id: r.store_item_id || null,
    stock_item_id: r.stock_item_id,
    store_item_id: r.store_item_id || null,
    lubricant_id: r.product_id || null,
    item_no: r.part_number || r.code,
    code: r.code,
    part_number: r.part_number || null,
    oem_part_numbers: r.oem_part_numbers || null,
    part_numbers: r.oem_part_numbers || null,
    category_prefix: r.category_prefix || null,
    section: r.section,
    name: r.name,
    unit: r.unit || (r.section === 'oil' ? 'L' : 'nos'),
    category: r.category_name || r.section,
    parent_category: r.category_name || null,
    sub_category: r.sub_category_name || null,
    category_id: r.category_id || (r.section === 'oil' ? lubeCategoryId() : null),
    is_lubricant: r.section === 'oil' ? 1 : 0,
    is_general: r.section === 'general' ? 1 : 0,
    last_price: r.unit_price || null,
    unit_price: r.unit_price || null,
    on_hand_qty: r.on_hand_qty,
    reserved_qty: r.reserved_qty,
    available_qty: r.available_qty,
    balance: r.on_hand_qty,
    baseline_at: r.baseline_at || null,
  }));

  res.json(out);
}));

// Next catalogue number for a category, e.g. FIL-0037. The 3-letter prefix comes from
// the parent category's `code`, so a new item slots into the existing numbering.
function nextItemNo(categoryId) {
  let code = 'GEN';
  if (categoryId) {
    const row = get(`SELECT COALESCE(p.code, c.code) code FROM item_categories c
                       LEFT JOIN item_categories p ON p.id = c.parent_id WHERE c.id = ?`, categoryId);
    if (row && row.code) code = row.code;
  }
  const last = get(`SELECT item_no FROM store_items WHERE item_no LIKE ? ORDER BY item_no DESC LIMIT 1`, code + '-%');
  const n = last ? (parseInt(String(last.item_no).split('-')[1], 10) || 0) + 1 : 1;
  return `${code}-${String(n).padStart(4, '0')}`;
}

/**
 * Normalise one requested line. Picking a catalogue item snapshots its name, unit and
 * sub-category so descriptions stop drifting; `create_item` adds a brand-new item to
 * the catalogue (numbered in its category) and links the line to it. Free text with
 * neither still works exactly as before.
 */
function itemLine(l, storeId = null) {
  const cat = categories.resolve(l);
  let itemId = toInt(l.store_item_id) || null;
  let stockItemId = toInt(l.stock_item_id) || null;
  let partNumber = null;
  let availableQtyAtRequest = null;
  let mappingStatus = 'PENDING_MAPPING';
  let nonStockReason = clean(l.non_stock_reason) || null;
  let description = String(l.description || '').trim();
  let unit = l.unit || null;

  if (String(l.mapping_status || '').toUpperCase() === 'NON_STOCK') {
    mappingStatus = 'NON_STOCK';
    stockItemId = null;
    partNumber = null;
  } else {
    // Resolve canonical stock_items row either directly via stock_item_id or via store_item_id
    let sk = stockItemId ? get('SELECT * FROM stock_items WHERE id = ?', stockItemId) : null;
    if (!sk && itemId) {
      const si = get('SELECT id, stock_item_id, name, unit, category, category_id FROM store_items WHERE id = ?', itemId);
      if (si) {
        if (!description) description = si.name;
        if (!unit) unit = si.unit;
        if (!cat.category_id && si.category_id) { cat.category_id = si.category_id; cat.category = si.category; }
        if (si.stock_item_id) sk = get('SELECT * FROM stock_items WHERE id = ?', si.stock_item_id);
      } else {
        itemId = null;
      }
    }
    if (!sk && l.create_item && description) {
      const dupe = get('SELECT id, stock_item_id FROM store_items WHERE LOWER(TRIM(name)) = LOWER(?)', description);
      if (dupe) {
        itemId = dupe.id;
        if (dupe.stock_item_id) sk = get('SELECT * FROM stock_items WHERE id = ?', dupe.stock_item_id);
      } else {
        itemId = run(
          `INSERT INTO store_items (name, category, category_id, unit, item_no, catalogue_kind, req_count, is_general, balance)
           VALUES (?, ?, ?, ?, ?, 'part', 0, 0, 0)`,
          description, cat.category, cat.category_id, unit || 'nos', nextItemNo(cat.category_id)
        ).lastInsertRowid;
      }
    }
    if (sk) {
      stockItemId = sk.id;
      if (!itemId && sk.source_table === 'store_items') itemId = sk.source_id;
      if (!description) description = sk.name;
      if (!unit) unit = sk.unit;
      if (!cat.category_id && sk.category_id) {
        const resolvedCat = categories.resolve({ category_id: sk.category_id });
        cat.category_id = resolvedCat.category_id;
        cat.category = resolvedCat.category;
      }
      const bal = partLedger.getBalance(sk.id, storeId);
      availableQtyAtRequest = bal.available_qty;
      if (sk.part_number && sk.part_number_norm) {
        partNumber = sk.part_number;
        mappingStatus = 'MAPPED';
      } else {
        mappingStatus = 'PENDING_MAPPING';
      }
    }
  }

  return {
    store_item_id: itemId,
    stock_item_id: stockItemId,
    part_number: partNumber,
    mapping_status: mappingStatus,
    available_qty_at_request: availableQtyAtRequest,
    non_stock_reason: nonStockReason,
    description,
    unit: unit || 'nos',
    category: cat.category,
    category_id: cat.category_id,
  };
}

// ---- Category tree (Category → Sub-category) ------------------------------
// The tree is the master; the free-text `category` column below it always holds the
// PARENT name (kept in step by lib/categories) so every existing report still groups
// the same way. Literal paths are registered before '/categories/:id'.
const CAT = "COALESCE(NULLIF(TRIM(category),''),'(uncategorised)')";

router.get('/categories/tree', asyncHandler((req, res) =>
  res.json({ tree: categories.tree({ activeOnly: req.query.active === '1' }) })));

// Flat leaf list for the Category → Sub-category pickers.
router.get('/categories/options', asyncHandler((_req, res) => res.json(categories.leaves())));

router.get('/categories/:id/usage', asyncHandler((req, res) => {
  const u = categories.usage(toInt(req.params.id));
  if (!u) return res.status(404).json({ error: 'Category not found' });
  res.json(u);
}));

router.post('/categories', requireCap('stores.categories.edit'), asyncHandler((req, res) => {
  const row = categories.create(req.body);
  audit.record({ userId: req.user.id, entity: 'item_category', entityId: row.id, action: 'create', after: { name: row.name, parent_id: row.parent_id } });
  res.status(201).json(row);
}));

router.patch('/categories/:id', requireCap('stores.categories.edit'), asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const before = get('SELECT * FROM item_categories WHERE id = ?', id);
  const row = categories.update(id, req.body);
  audit.record({ userId: req.user.id, entity: 'item_category', entityId: id, action: 'update', before, after: row });
  res.json(row);
}));

// Move every record (and, for a category, every sub-category) into another, then drop
// the source — how the imported free-text vocabulary gets tidied up.
router.post('/categories/:id/merge', requireCap('stores.categories.edit'), asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const into = toInt(req.body.into_id);
  if (!into) return res.status(400).json({ error: 'into_id is required' });
  const before = get('SELECT * FROM item_categories WHERE id = ?', id);
  const moved = categories.merge(id, into);
  audit.record({ userId: req.user.id, entity: 'item_category', entityId: id, action: 'merge', before, after: { into_id: into, ...moved } });
  res.json({ ok: true, ...moved });
}));

router.delete('/categories/:id', requireCap('stores.categories.edit'), asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const before = get('SELECT * FROM item_categories WHERE id = ?', id);
  const out = categories.remove(id);
  audit.record({ userId: req.user.id, entity: 'item_category', entityId: id, action: 'delete', before });
  res.json(out);
}));

// Breakdown for the Categories tab: the tree with usage counts, plus the flat
// per-label totals the tab has always shown.
router.get('/categories', asyncHandler((_req, res) => {
  res.json({
    tree: categories.tree(),
    lines: all(`SELECT ${CAT} category, COUNT(*) lines, COUNT(DISTINCT description) distinct_items,
                       ROUND(COALESCE(SUM(qty),0),1) qty, ROUND(COALESCE(SUM(qty_received),0),1) received
                  FROM mrn_lines GROUP BY category ORDER BY lines DESC`),
    issues: all(`SELECT ${CAT} category, COUNT(*) issues, ROUND(COALESCE(SUM(qty),0),1) qty
                   FROM issues GROUP BY category ORDER BY issues DESC`),
    // From the items, not the notes: one transfer can carry a filter and a battery, and the
    // header's category is only a summary ('Mixed') when they disagree.
    transfers: all(`SELECT ${CAT} category, COUNT(*) transfers, ROUND(COALESCE(SUM(qty),0),1) qty
                      FROM mtn_lines GROUP BY category ORDER BY transfers DESC`),
    catalogue: all(`SELECT ${CAT} category, COUNT(*) items FROM store_items GROUP BY category ORDER BY items DESC`),
  });
}));

// ---- General item catalogue (deduped MRN items, each with an item number) --
// The consolidated master built from every MRN request description: synonym /
// spelling variants merged, all part numbers unioned, classified and numbered
// (see migrate/14_item_catalogue). These are the rows where item_no IS NOT NULL.
const CAT_KIND = "COALESCE(NULLIF(TRIM(catalogue_kind),''),'part')";

router.get('/catalogue/facets', asyncHandler((_req, res) => {
  res.json({
    total: get('SELECT COUNT(*) c FROM store_items WHERE item_no IS NOT NULL').c,
    by_kind: all(`SELECT ${CAT_KIND} kind, COUNT(*) count FROM store_items WHERE item_no IS NOT NULL GROUP BY kind ORDER BY count DESC`),
    categories: all(`SELECT ${CAT} category, COUNT(*) count FROM store_items WHERE item_no IS NOT NULL GROUP BY category ORDER BY category`),
    // Category → Sub-category counts for the two-level filter.
    by_sub_category: all(
      `SELECT p.id parent_id, p.name parent_name, sub.id id, sub.name name, COUNT(s.id) count
         FROM item_categories sub
         JOIN item_categories p ON p.id = sub.parent_id
         LEFT JOIN store_items s ON s.category_id = sub.id AND s.item_no IS NOT NULL
        WHERE sub.active = 1
        GROUP BY sub.id ORDER BY p.sort_order, p.name, sub.sort_order, sub.name`),
  });
}));

// store_items is aliased `s` because the category joins also carry a `name` column.
router.get('/catalogue', asyncHandler((req, res) => {
  const clauses = ['s.item_no IS NOT NULL'];
  const params = [];
  if (req.query.q && String(req.query.q).trim()) {
    const like = '%' + String(req.query.q).trim() + '%';
    clauses.push('(s.item_no LIKE ? OR s.name LIKE ? OR s.part_numbers LIKE ?)');
    params.push(like, like, like);
  }
  if (req.query.category) { clauses.push(`COALESCE(NULLIF(TRIM(s.category),''),'(uncategorised)') = ?`); params.push(req.query.category); }
  if (req.query.kind) { clauses.push(`COALESCE(NULLIF(TRIM(s.catalogue_kind),''),'part') = ?`); params.push(req.query.kind); }
  // category_id accepts either level: a parent matches every sub-category under it.
  if (req.query.category_id) {
    clauses.push('s.category_id IN (SELECT id FROM item_categories WHERE id = ? OR parent_id = ?)');
    params.push(toInt(req.query.category_id), toInt(req.query.category_id));
  }
  res.json(require('../lib/store_shelf').ownStoreRows(req.user, all(   // Step 2c: your own store's balance
    `SELECT s.id, s.item_no, s.name, s.category, s.category_id, s.catalogue_kind, s.req_count,
            s.part_numbers, s.part_number, s.unit, s.is_general, s.balance,
            sub.name AS sub_category, p.name AS parent_category
       FROM store_items s
       LEFT JOIN item_categories sub ON sub.id = s.category_id
       LEFT JOIN item_categories p ON p.id = sub.parent_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY s.item_no LIMIT ${toInt(req.query.limit, 2000)}`, ...params)));
}));

router.get('/export/catalogue.xlsx', asyncHandler(async (_req, res) => {
  const rows = all(`SELECT item_no, name, category, ${CAT_KIND} kind, req_count AS requests, COALESCE(part_numbers,'') part_numbers
                      FROM store_items WHERE item_no IS NOT NULL ORDER BY item_no`);
  await sendXlsx(res, 'item_catalogue.xlsx', [{
    name: 'Item Catalogue',
    columns: [
      { header: 'Item No', key: 'item_no' }, { header: 'Item Name', key: 'name' },
      { header: 'Category', key: 'category' }, { header: 'Kind', key: 'kind' },
      { header: 'Requests', key: 'requests' }, { header: 'Part Numbers', key: 'part_numbers' },
    ], rows,
  }]);
}));

// ---- MRN ------------------------------------------------------------------
// Two consolidated purchase sources: Head Office (absorbs Direct Purchase) and
// Local Purchase (absorbs Local Store).
const PURCHASE_SOURCES = ['head_office', 'local_purchase'];

// ---- cross-referenced filters ---------------------------------------------
// A filter request names one number; the shop supplies an equivalent. Recording what actually
// arrived is the point, but the equivalence itself is worth keeping: next time the same number
// is requested, the storekeeper should be offered what was accepted for it before.
const { normF } = require('../lib/filter_no');

// A description like "Oil Filter (2766199999)" or "Fuel Filter FC-1503" — pull out the number.
function requestedPartNo(description) {
  const s = String(description || '');
  const bracket = s.match(/\(([^)]*)\)/);
  const cand = bracket ? bracket[1] : s.replace(/^\s*[a-z/\s&-]*filter[a-z\s]*/i, '');
  const norm = normF(cand);
  return /[0-9]/.test(norm) && norm.length >= 3 ? { raw: cand.trim(), norm } : null;
}

/**
 * Remember that `receivedRaw` was supplied against `description`.
 * Only ever ADDS a cross-reference to the catalogue entry the requested number already belongs
 * to — it never creates a catalogue entry, and never rewrites filter_no_norm, which is a stored
 * join key for prices.
 */
function learnCrossRef(description, receivedRaw, userId) {
  const want = requestedPartNo(description);
  const got = normF(receivedRaw);
  if (!want || !got || got === want.norm) return null;      // same part, nothing to learn
  const hit = get(
    `SELECT catalogue_id FROM filter_xrefs WHERE part_number_norm = ? LIMIT 1`, want.norm)
    || get(`SELECT id AS catalogue_id FROM filter_catalogue WHERE oem_pn_norm = ? OR hifi_pn_norm = ? LIMIT 1`, want.norm, want.norm);
  if (!hit) return null;                                    // the requested number is not in the book
  const already = get(
    `SELECT 1 v FROM filter_xrefs WHERE catalogue_id = ? AND part_number_norm = ?`, hit.catalogue_id, got);
  if (already) return null;
  run(`INSERT INTO filter_xrefs (catalogue_id, brand, part_number, part_number_norm, ref_type, source, note)
       VALUES (?, NULL, ?, ?, 'cross', 'received', ?)`,
    hit.catalogue_id, String(receivedRaw).trim(), got, `supplied against ${want.raw} on receipt`);
  audit.record({ userId, entity: 'filter_xref', action: 'learn_from_receipt',
    after: { requested: want.raw, received: String(receivedRaw).trim(), catalogue_id: hit.catalogue_id } });
  return hit.catalogue_id;
}
function purchaseSourceNorm(s) {
  s = String(s == null ? '' : s).trim().toLowerCase();
  if (!s) return null;
  if (s.includes('direct') || s.includes('head office') || s === 'head_office') return 'head_office';
  if (s.includes('local')) return 'local_purchase'; // local purchase OR local store
  return 'head_office'; // combos / anything else roll up to Head Office
}
const MRN_SORTS = {
  date_desc: 'm.req_date DESC, m.id DESC',
  date_asc: 'm.req_date ASC, m.id ASC',
  mrn_desc: 'CAST(m.mrn_no AS INTEGER) DESC, m.id DESC',
  mrn_asc: 'CAST(m.mrn_no AS INTEGER) ASC, m.id ASC',
};

// ---- Item-level search across every stores line ---------------------------
// One row per requested item, with its receipt/price state — the "find anything" view.
// Search hits the MRN number, vehicle (code / registration / E&C), item name, category,
// job number, supplier and invoice number. Every column is sortable.
const LINE_SORTS = {
  date_desc: 'm.req_date DESC, m.id DESC', date_asc: 'm.req_date ASC, m.id ASC',
  mrn_desc: 'CAST(m.mrn_no AS INTEGER) DESC', mrn_asc: 'CAST(m.mrn_no AS INTEGER) ASC',
  vehicle_asc: "COALESCE(a.registration, a.code, '') ASC, m.req_date DESC",
  vehicle_desc: "COALESCE(a.registration, a.code, '') DESC, m.req_date DESC",
  item_asc: 'ml.description ASC', item_desc: 'ml.description DESC',
  qty_desc: 'ml.qty DESC', qty_asc: 'ml.qty ASC',
  pending_desc: 'pending DESC, m.req_date DESC', pending_asc: 'pending ASC, m.req_date DESC',
  value_desc: 'value DESC', value_asc: 'value ASC',
  status_asc: 'status ASC, m.req_date DESC', status_desc: 'status DESC, m.req_date DESC',
  // Nothing-received sorts last either way rather than clumping with the oldest deliveries.
  received_desc: 'last_received IS NULL, last_received DESC, m.req_date DESC',
  received_asc: 'last_received IS NULL, last_received ASC, m.req_date DESC',
};

function lineSearchRows(query, user) {
  const clauses = [];
  const params = [];
  { const own = ownWsCond(user, 'm.workshop_id'); if (own) clauses.push(own); }   // Step 2c
  const q = String(query.q || '').trim();
  if (q) {
    const like = '%' + q + '%';
    clauses.push(`(m.mrn_no LIKE ? OR a.code LIKE ? OR a.registration LIKE ? OR a.ec_code LIKE ?
                   OR ml.description LIKE ? OR ml.category LIKE ? OR j.job_no LIKE ?
                   OR EXISTS (SELECT 1 FROM grn g WHERE g.mrn_line_id = ml.id
                                AND (g.supplier LIKE ? OR g.invoice_no LIKE ? OR g.grn_no LIKE ?)))`);
    for (let i = 0; i < 10; i++) params.push(like);
  }
  if (query.source && PURCHASE_SOURCES.includes(query.source)) {
    clauses.push('COALESCE(ml.purchase_source, m.purchase_source) = ?');
    params.push(query.source);
  }
  if (query.status === 'pending') clauses.push('COALESCE(ml.qty_received,0) < ml.qty');
  else if (query.status === 'received') clauses.push('COALESCE(ml.qty_received,0) >= ml.qty');
  else if (query.status === 'unpriced') clauses.push('EXISTS (SELECT 1 FROM grn g WHERE g.mrn_line_id = ml.id AND g.unit_price IS NULL)');
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  const order = LINE_SORTS[query.sort] || LINE_SORTS.date_desc;

  return all(
    `SELECT ml.id, m.id AS mrn_id, m.mrn_no, m.req_date, ml.description, ml.category,
            ml.qty, COALESCE(ml.qty_received,0) AS qty_received,
            (ml.qty - COALESCE(ml.qty_received,0)) AS pending,
            CASE WHEN COALESCE(ml.qty_received,0) >= ml.qty THEN 'received'
                 WHEN COALESCE(ml.qty_received,0) > 0 THEN 'partial' ELSE 'not received' END AS status,
            COALESCE(ml.purchase_source, m.purchase_source) AS source,
            a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
            j.job_no,
            ${lineReceiptSql('ml.id')},
            (SELECT COUNT(*) FROM grn g WHERE g.mrn_line_id = ml.id) AS receipts,
            (SELECT COUNT(*) FROM grn g WHERE g.mrn_line_id = ml.id AND g.unit_price IS NULL) AS unpriced,
            (SELECT ROUND(COALESCE(SUM(g.qty * COALESCE(g.unit_price,0)),0),2) FROM grn g WHERE g.mrn_line_id = ml.id) AS value,
            (SELECT g.supplier FROM grn g WHERE g.mrn_line_id = ml.id AND g.supplier IS NOT NULL LIMIT 1) AS supplier
       FROM mrn_lines ml
       JOIN mrn m ON m.id = ml.mrn_id
       LEFT JOIN assets a ON a.id = m.asset_id
       LEFT JOIN job_cards j ON j.id = m.job_id
       ${where} ORDER BY ${order} LIMIT ${toInt(query.limit, 500)}`, ...params);
}

router.get('/search', asyncHandler((req, res) => res.json(lineSearchRows(req.query, req.user))));

// ---- Stores plan, Part 1: one list of every requested item, and the Monitor -------------------
// Every line of every request with how far it has come (requested → approved → bought → received →
// priced → issued), filtered by the step it waits at; and the counts of what waits at each step.
// Your own workshops' requests (Stage 3/4). See src/lib/stores_flow.js.
const storesFlow = require('../lib/stores_flow');
router.get('/flow', asyncHandler((req, res) => res.json(storesFlow.lines(req.user, req.query))));
router.get('/flow/monitor', asyncHandler((req, res) => res.json(storesFlow.monitor(req.user))));
router.get('/flow/export.xlsx', asyncHandler(async (req, res) => {
  const rows = storesFlow.lines(req.user, { ...req.query, limit: 5000 });
  const STEP_LABEL = { requested: 'To certify', certified: 'To approve', to_buy: 'To buy', on_order: 'On order',
    unpriced: 'To price', ready: 'Ready to issue', done: 'Done', rejected: 'Rejected', imported: 'Imported history' };
  await sendXlsx(res, 'stores-requests.xlsx', [{
    name: 'Requested items',
    columns: [
      { header: 'MRN No', key: 'mrn_no', width: 12 }, { header: 'Date', key: 'req_date', width: 12 },
      { header: 'Vehicle', key: 'vehicle', width: 16 }, { header: 'Job No', key: 'job_no', width: 16 },
      { header: 'Item', key: 'description', width: 40 }, { header: 'Kind', key: 'kind', width: 10 },
      { header: 'Qty', key: 'qty', width: 8 }, { header: 'Received', key: 'received', width: 10 },
      { header: 'Received Date', key: 'last_received', width: 14 },
      { header: 'Delay / Wait (Days)', key: 'delay_label', width: 18 },
      { header: 'Issued', key: 'issued', width: 9 }, { header: 'Awaiting price', key: 'unpriced', width: 13 },
      { header: 'Value (Rs)', key: 'value', width: 13 }, { header: 'Step', key: 'step_label', width: 16 },
    ],
    rows: rows.map((r) => ({ ...r, vehicle: r.asset_reg || r.asset_code || '', req_date: String(r.req_date || '').slice(0, 10),
      delay_label: r.delay_days != null ? `${r.delay_days}d (Received)` : (r.waiting_days != null ? `Waiting ${r.waiting_days}d` : ''),
      step_label: STEP_LABEL[r.step] || r.step })),
  }]);
}));

router.get('/search/export.xlsx', asyncHandler(async (req, res) => {
  const rows = lineSearchRows({ ...req.query, limit: 10000 }, req.user);
  await sendXlsx(res, 'stores-search.xlsx', [{
    name: 'Stores items',
    columns: [
      { header: 'MRN No', key: 'mrn_no', width: 14 }, { header: 'Req Date', key: 'req_date', width: 12 },
      { header: 'Vehicle', key: 'vehicle', width: 16 }, { header: 'Job No', key: 'job_no', width: 16 },
      { header: 'Item', key: 'description', width: 40 }, { header: 'Category', key: 'category', width: 18 },
      { header: 'Qty', key: 'qty', width: 9 }, { header: 'Received', key: 'qty_received', width: 10 },
      // Wide enough for the longest thing it can say — "2026-08-04 (+1 from 2026-07-27)" —
      // rather than clipping away the very note it exists to carry.
      { header: 'Received date', key: 'received_date', width: 32 },
      { header: 'Pending', key: 'pending', width: 9 }, { header: 'Status', key: 'status', width: 13 },
      { header: 'Source', key: 'source', width: 15 }, { header: 'Supplier', key: 'supplier', width: 20 },
      { header: 'Value (Rs)', key: 'value', width: 13 }, { header: 'Awaiting price', key: 'unpriced', width: 13 },
    ],
    rows: rows.map((r) => ({
      ...r, vehicle: r.asset_reg || r.asset_code || '',
      req_date: String(r.req_date || '').slice(0, 10),
      // Same rule the screen uses, so a sheet and the tab it came from never disagree — the
      // split note included, and "not recorded" rather than a blank that reads as "nothing came".
      received_date: exportReceived(r),
      source: r.source === 'head_office' ? 'Head Office' : (r.source === 'local_purchase' ? 'Local Purchase' : ''),
    })),
  }]);
}));

router.get('/mrn', asyncHandler((req, res) => {
  const clauses = [];
  const params = [];
  if (req.query.asset_id) { clauses.push('m.asset_id = ?'); params.push(toInt(req.query.asset_id)); }
  if (req.query.status) { clauses.push('m.status = ?'); params.push(req.query.status); }
  // Which workshop asked (multi-site Stage 2).
  if (req.query.workshop_id) { clauses.push('m.workshop_id = ?'); params.push(toInt(req.query.workshop_id)); }
  // Active store location scoping (Central Main Stores fresh section vs Workshop Stores vs Site Stores)
  const activeStoreId = listStoreId(req);
  if (activeStoreId) {
    if (activeStoreId === 1) {
      clauses.push('m.target_store_location_id = 1');
    } else if (activeStoreId === 2) {
      clauses.push('(m.target_store_location_id = 2 OR (m.target_store_location_id IS NULL AND (m.workshop_id = 1 OR m.workshop_id IS NULL)))');
    } else {
      clauses.push('(m.target_store_location_id = ? OR (m.target_store_location_id IS NULL AND m.workshop_id = (SELECT workshop_id FROM store_locations WHERE id = ?)))');
      params.push(activeStoreId, activeStoreId);
    }
  }
  // Stage 3: your own workshop's requests only (head office and store staff: all).
  { const own = scope.filter(req.user, 'm.workshop_id'); if (own.sql) { clauses.push(own.sql); params.push(...own.params); } }
  // Approval-workflow tabs. 'pending' = live MRNs awaiting certification (excludes
  // imported history, whose approval_status is 'requested' but has no requester).
  if (req.query.approval) {
    if (req.query.approval === 'pending') clauses.push("m.approval_status = 'requested' AND m.requested_by IS NOT NULL AND TRIM(m.requested_by) <> ''");
    else { clauses.push('m.approval_status = ?'); params.push(req.query.approval); }
  }
  // Free-text search: MRN number, vehicle, purpose, or any item description on the MRN.
  if (req.query.step) {
    const st = req.query.step;
    if (st === 'to_certify') {
      clauses.push("m.approval_status = 'requested' AND m.requested_by IS NOT NULL AND TRIM(m.requested_by) <> ''");
    } else if (st === 'to_approve') {
      clauses.push("m.approval_status = 'certified'");
    } else if (st === 'to_receive') {
      clauses.push("(m.approval_status = 'approved' OR (m.approval_status = 'requested' AND (m.requested_by IS NULL OR TRIM(m.requested_by) = ''))) AND (SELECT COALESCE(SUM(qty_received),0) FROM mrn_lines ml WHERE ml.mrn_id = m.id) = 0");
    } else if (st === 'partial') {
      clauses.push("(m.approval_status = 'approved' OR (m.approval_status = 'requested' AND (m.requested_by IS NULL OR TRIM(m.requested_by) = ''))) AND (SELECT COALESCE(SUM(qty_received),0) FROM mrn_lines ml WHERE ml.mrn_id = m.id) > 0 AND (SELECT COALESCE(SUM(qty_received),0) FROM mrn_lines ml WHERE ml.mrn_id = m.id) < (SELECT COALESCE(SUM(qty),0) FROM mrn_lines ml WHERE ml.mrn_id = m.id)");
    } else if (st === 'done') {
      clauses.push("m.status != 'closed' AND (SELECT COALESCE(SUM(qty_received),0) FROM mrn_lines ml WHERE ml.mrn_id = m.id) >= (SELECT COALESCE(SUM(qty),0) FROM mrn_lines ml WHERE ml.mrn_id = m.id) AND (SELECT COUNT(*) FROM mrn_lines ml WHERE ml.mrn_id = m.id) > 0 AND m.approval_status != 'rejected'");
    } else if (st === 'closed') {
      clauses.push("m.status = 'closed'");
    } else if (st === 'rejected') {
      clauses.push("m.approval_status = 'rejected'");
    } else if (st === 'all_todo' || st === 'open') {
      clauses.push("m.status != 'closed' AND m.approval_status != 'rejected' AND ((SELECT COALESCE(SUM(qty_received),0) FROM mrn_lines ml WHERE ml.mrn_id = m.id) < (SELECT COALESCE(SUM(qty),0) FROM mrn_lines ml WHERE ml.mrn_id = m.id) OR m.approval_status IN ('requested', 'certified'))");
    }
  }
  if (req.query.q && String(req.query.q).trim()) {
    const like = '%' + String(req.query.q).trim() + '%';
    clauses.push(`(m.mrn_no LIKE ? OR a.code LIKE ? OR m.purpose LIKE ?
                   OR EXISTS (SELECT 1 FROM mrn_lines ml WHERE ml.mrn_id = m.id AND ml.description LIKE ?))`);
    params.push(like, like, like, like);
  }
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  const order = MRN_SORTS[req.query.sort] || 'm.id DESC';
  res.json(all(
    `SELECT m.*, a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec, j.job_no,
            (SELECT code FROM workshops w WHERE w.id = m.workshop_id) AS workshop_code,
            (SELECT COUNT(*)            FROM mrn_lines ml WHERE ml.mrn_id = m.id) AS line_count,
            (SELECT COALESCE(SUM(qty),0)          FROM mrn_lines ml WHERE ml.mrn_id = m.id) AS qty_requested,
            (SELECT COALESCE(SUM(qty_received),0) FROM mrn_lines ml WHERE ml.mrn_id = m.id) AS qty_received,
            ${mrnReceiptSql('m.id')}
       FROM mrn m LEFT JOIN assets a ON a.id = m.asset_id LEFT JOIN job_cards j ON j.id = m.job_id
       ${where} ORDER BY ${order} LIMIT ${toInt(req.query.limit, 300)}`,
    ...params
  ));
}));

router.get('/mrn/counts', asyncHandler((req, res) => {
  const own = scope.filter(req.user, 'm.workshop_id');
  const wClause = own.sql ? ` AND ${own.sql}` : '';
  const activeStoreId = listStoreId(req);
  let storeClause = '';
  const storeParams = [];
  if (activeStoreId) {
    if (activeStoreId === 1) {
      storeClause = ' AND m.target_store_location_id = 1';
    } else if (activeStoreId === 2) {
      storeClause = ' AND (m.target_store_location_id = 2 OR (m.target_store_location_id IS NULL AND (m.workshop_id = 1 OR m.workshop_id IS NULL)))';
    } else {
      storeClause = ' AND (m.target_store_location_id = ? OR (m.target_store_location_id IS NULL AND m.workshop_id = (SELECT workshop_id FROM store_locations WHERE id = ?)))';
      storeParams.push(activeStoreId, activeStoreId);
    }
  }
  const fullWhere = `${wClause}${storeClause}`;
  const allParams = [...own.params, ...storeParams];
  const toCertify = get(`SELECT COUNT(*) c FROM mrn m WHERE m.approval_status = 'requested' AND m.requested_by IS NOT NULL AND TRIM(m.requested_by) <> ''${fullWhere}`, ...allParams).c;
  const toApprove = get(`SELECT COUNT(*) c FROM mrn m WHERE m.approval_status = 'certified'${fullWhere}`, ...allParams).c;
  const toReceive = get(`SELECT COUNT(*) c FROM mrn m WHERE m.status != 'closed' AND (m.approval_status = 'approved' OR (m.approval_status = 'requested' AND (m.requested_by IS NULL OR TRIM(m.requested_by) = ''))) AND (SELECT COALESCE(SUM(qty_received),0) FROM mrn_lines ml WHERE ml.mrn_id = m.id) = 0${fullWhere}`, ...allParams).c;
  const partial = get(`SELECT COUNT(*) c FROM mrn m WHERE m.status != 'closed' AND (m.approval_status = 'approved' OR (m.approval_status = 'requested' AND (m.requested_by IS NULL OR TRIM(m.requested_by) = ''))) AND (SELECT COALESCE(SUM(qty_received),0) FROM mrn_lines ml WHERE ml.mrn_id = m.id) > 0 AND (SELECT COALESCE(SUM(qty_received),0) FROM mrn_lines ml WHERE ml.mrn_id = m.id) < (SELECT COALESCE(SUM(qty),0) FROM mrn_lines ml WHERE ml.mrn_id = m.id)${fullWhere}`, ...allParams).c;
  const done = get(`SELECT COUNT(*) c FROM mrn m WHERE m.status != 'closed' AND (SELECT COALESCE(SUM(qty_received),0) FROM mrn_lines ml WHERE ml.mrn_id = m.id) >= (SELECT COALESCE(SUM(qty),0) FROM mrn_lines ml WHERE ml.mrn_id = m.id) AND (SELECT COUNT(*) FROM mrn_lines ml WHERE ml.mrn_id = m.id) > 0 AND m.approval_status != 'rejected'${fullWhere}`, ...allParams).c;
  const closed = get(`SELECT COUNT(*) c FROM mrn m WHERE m.status = 'closed'${fullWhere}`, ...allParams).c;
  const rejected = get(`SELECT COUNT(*) c FROM mrn m WHERE m.approval_status = 'rejected'${fullWhere}`, ...allParams).c;
  const allTodo = toCertify + toApprove + toReceive + partial;
  const total = get(`SELECT COUNT(*) c FROM mrn m WHERE 1=1${fullWhere}`, ...allParams).c;
  res.json({ all_todo: allTodo, to_certify: toCertify, to_approve: toApprove, to_receive: toReceive, partial, done, closed, rejected, all: total });
}));

router.post('/mrn', requireCap('stores.mrn.create'), mrnCreateValidation, atomic('mrn_create', (req, res) => {
  const b = req.body;
  // Request target: 'general' (store stock) or 'vehicle'. The VEHICLE is authoritative —
  // any vehicle can be requested for, whether or not it has a job card open. A job card
  // may be linked as well (it is what makes the request gate that job's closure), and
  // when it is, it must belong to the same vehicle.
  const requestType = b.request_type === 'general' ? 'general' : 'vehicle';
  let assetId = null, unresolved = null, jobId = null, job = null;
  if (requestType === 'vehicle') {
    const r = resolveAssetId(b);
    assetId = r.assetId;
    unresolved = r.unresolved;
    jobId = toInt(b.job_id) || null;
    if (jobId) {
      job = get('SELECT id, job_no, status, asset_id, type, issue_store_location_id FROM job_cards WHERE id = ?', jobId);
      if (!job) return res.status(400).json({ error: 'Unknown job card' });
      { const no = scope.jobRefusal(req.user, jobId); if (no) return res.status(403).json(no); }   // Step 2c
      // A finished card takes no new requests (jobstate.checkAdd).
      { const g = jobstate.checkAdd(job, 'mrn', { user: req.user }); if (!g.ok) return res.status(g.status).json(g.body); }
      if (assetId && job.asset_id && job.asset_id !== assetId) {
        return res.status(409).json({ error: 'That job card belongs to a different vehicle' });
      }
      if (!assetId) assetId = job.asset_id; // job given, vehicle left blank
    }
    if (!assetId && !unresolved) {
      return res.status(400).json({ error: 'Pick the vehicle / machine this request is for' });
    }
  }
  const mrnNo = String(b.mrn_no || '').trim() || nextMrnNo();
  if (get('SELECT id FROM mrn WHERE mrn_no = ?', mrnNo)) {
    return res.status(409).json({ error: `MRN number ${mrnNo} already exists` });
  }
  const source = b.purchase_source || null;
  if (source && !PURCHASE_SOURCES.includes(source)) return res.status(400).json({ error: 'Invalid purchase_source' });
  // Universal Chain Number (CHN-YYYY-XXXXX) stamped on request origin
  const reqDate = b.req_date || new Date().toISOString().slice(0, 10);
  const chainNo = String(b.chain_no || '').trim() || chainPipeline.nextChainNo(reqDate.slice(0, 4));

  // Record the requesting storekeeper (also marks this as a live, in-flow MRN vs imported history).
  const ru = get('SELECT full_name, username FROM users WHERE id = ?', req.user.id);
  const reqBy = String(b.requested_by || '').trim() || (ru ? (ru.full_name || ru.username) : null);
  const targetStoreLocationId = (b.target_store_location_id != null && b.target_store_location_id !== '')
    ? toInt(b.target_store_location_id)
    // No store named: an all-sites user's default context (the Central Main Stores) is not a choice,
    // so the request goes to its workshop's store (trg_mrn_target_store), as for everyone else.
    : (job && job.type === 'fabrication' ? (job.issue_store_location_id || 1) : listStoreId(req));
  const reqWsId = require('../lib/workshops').forRequest(req.user, jobId);
  const targetLoc = targetStoreLocationId ? storeLocations.getStoreLocation(targetStoreLocationId) : null;
  const storeScope = require('../lib/context').storeScopeFor(req.user);
  if (targetStoreLocationId) {
    storeScope.assertAccess(targetStoreLocationId, 'request');
  }
  const isSiteReq = (targetLoc && targetLoc.store_type === 'SITE_STORE') || (reqWsId && reqWsId !== 1);
  const initialSiteAuth = b.site_authority_status || (isSiteReq ? 'pending' : 'approved');

  const result = tx(() => {
    const info = run(
      `INSERT INTO mrn (mrn_no, req_date, asset_id, project_id, job_id, purpose, requested_by, purchase_source, required_date, request_type, workshop_id, raised_by_user, chain_no, target_store_location_id, site_authority_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      mrnNo, reqDate, assetId || null,
      toInt(b.project_id), jobId, b.purpose || null, reqBy, source, b.required_date || null, requestType,
      reqWsId,
      req.user.id,   // Step 3a: who raised it — they do not certify or approve it
      chainNo, targetStoreLocationId, initialSiteAuth
    );
    const mrnId = info.lastInsertRowid;
    const lines = Array.isArray(b.lines) ? b.lines : [];
    const lineSrcs = new Set();
    for (const l of lines) {
      let route = supplyRoutes.validateRoute(l.supply_route) ? l.supply_route : null;
      if (!route) {
        if (l.purchase_source === 'head_office') route = 'head_office';
        else if (l.purchase_source === 'local_purchase') route = 'local_purchase';
        else route = 'main_store';
      }
      const ls = (route === 'head_office' || route === 'local_purchase') ? route : (PURCHASE_SOURCES.includes(l.purchase_source) ? l.purchase_source : (source || null));
      if (ls) lineSrcs.add(ls);
      const line = itemLine(l, targetStoreLocationId);
      const lineTargetLoc = l.target_store_location_id != null && l.target_store_location_id !== ''
        ? toInt(l.target_store_location_id)
        : targetStoreLocationId;
      run(
        `INSERT INTO mrn_lines (
           mrn_id, store_item_id, stock_item_id, part_number, mapping_status,
           available_qty_at_request, non_stock_reason, mapped_by, mapped_at,
           description, qty, unit, category, category_id, purchase_source, supply_route, target_store_location_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        mrnId, line.store_item_id, line.stock_item_id, line.part_number, line.mapping_status,
        line.available_qty_at_request, line.non_stock_reason,
        line.mapping_status === 'MAPPED' ? req.user.id : null,
        line.mapping_status === 'MAPPED' ? new Date().toISOString() : null,
        line.description, toNum(l.qty, 0), line.unit, line.category, line.category_id, ls, route, lineTargetLoc
      );
    }
    // Header source = the single source if every line agrees, else leave the given/default.
    if (lineSrcs.size === 1) run('UPDATE mrn SET purchase_source = ? WHERE id = ?', [...lineSrcs][0], mrnId);
    // Requester's e-signature (the SK who raised it).
    const uSig = get('SELECT signature FROM users WHERE id = ?', req.user.id);
    if (uSig && uSig.signature) run('UPDATE mrn SET requested_sig = ? WHERE id = ?', uSig.signature, mrnId);
    return mrnId;
  });
  audit.record({ userId: req.user.id, entity: 'mrn', entityId: result, action: 'create', after: { mrn_no: mrnNo, chain_no: chainNo } });
  emitter.emit('request_updated', { mrn_id: result, mrn_no: mrnNo, chain_no: chainNo, action: 'create', approval_status: 'requested' });
  res.status(201).json({
    mrn: get('SELECT * FROM mrn WHERE id = ?', result),
    lines: all('SELECT * FROM mrn_lines WHERE mrn_id = ?', result),
    chain_no: chainNo,
    unresolved,
  });
}));

// Pending counts for notification badges. Registered BEFORE '/mrn/:id' so the
// literal path isn't captured by the :id param. 'pending' counts only LIVE MRNs
// awaiting the Workshop Engineer's certification (approval_status 'requested'
// with a real requester — imported history is excluded); 'certified' counts
// those awaiting the Operational Manager's approval.
router.get('/mrn/pending-count', asyncHandler((req, res) => {
  const own = scope.filter(req.user, 'workshop_id');   // Stage 3: your own workshop's requests
  const and = own.sql ? ` AND ${own.sql}` : '';
  const pending = get(`SELECT COUNT(*) c FROM mrn WHERE approval_status = 'requested' AND requested_by IS NOT NULL AND TRIM(requested_by) <> ''${and}`, ...own.params).c;
  const certified = get(`SELECT COUNT(*) c FROM mrn WHERE approval_status = 'certified'${and}`, ...own.params).c;
  res.json({ pending, certified, total_open: pending + certified });
}));

// Unmapped MRN Queue — registered BEFORE '/mrn/:id' so the literal path isn't captured by :id.
router.get('/mrn/unmapped-queue', asyncHandler((req, res) => {
  const includeLegacy = req.query.include_legacy !== '0';
  const result = partLedger.getUnmappedMrnQueue({
    include_legacy_awaiting: includeLegacy,
    limit: toInt(req.query.limit, 250),
  });
  res.json(result);
}));

// 1-Click Map an unmapped MRN line (and linked unissued GRNs) to a stock Part Number or mark NON_STOCK.
router.post('/mrn/line/:id/map-stock', requireCap('stores.items.edit', 'stores.issue', 'stores.stock_issue', 'stores.mrn.edit'), asyncHandler((req, res) => {
  const lineId = toInt(req.params.id);
  const ln = get('SELECT mrn_id FROM mrn_lines WHERE id = ?', lineId);
  if (!ln) return res.status(404).json({ error: 'MRN line not found' });
  { const no = scope.mrnRefusal(req.user, ln.mrn_id); if (no) return res.status(403).json(no); }
  const result = partLedger.mapMrnLineToStock(lineId, req.body || {}, req.user);
  emitter.emit('request_updated', { mrn_id: ln.mrn_id, mrn_line_id: lineId, action: 'map_stock' });
  emitter.emit('stock_updated', { mrn_line_id: lineId, action: 'map_stock' });
  res.json({ ok: true, ...result });
}));

router.get('/mrn/:id', asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  { const no = scope.mrnRefusal(req.user, id); if (no) return res.status(403).json(no); }
  const mrn = get(`SELECT m.*, a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
                          j.job_no, j.status AS job_status, w.name AS workshop_name,
                          sl.name AS target_store_name, sl.code AS target_store_code
                     FROM mrn m LEFT JOIN assets a ON a.id = m.asset_id
                     LEFT JOIN job_cards j ON j.id = m.job_id
                     LEFT JOIN workshops w ON w.id = m.workshop_id
                     LEFT JOIN store_locations sl ON sl.id = m.target_store_location_id
                    WHERE m.id = ?`, id);
  if (!mrn) return res.status(404).json({ error: 'MRN not found' });
  // Its estimated value, and whether the viewer's approval limit covers it — for whoever approves.
  let worth = null;
  if (hasCap(req.user, 'stores.mrn.approve') && ['requested', 'certified'].includes(mrn.approval_status)) {
    const v = approvalLimits.mrnValue(id);
    worth = { value: v.value, unpriced: v.unpriced, limit: approvalLimits.check(req.user, 'mrn_approve', v.value) };
  }
  const lines = all(`
    SELECT ml.*, sl.name AS target_store_name, sl.code AS target_store_code,
           src_loc.name AS source_store_name, src_loc.code AS source_store_code,
           sk.part_number AS live_part_number,
           sk.oem_part_numbers AS stock_oem_part_numbers,
           sk.name AS stock_item_name,
           sk.section AS stock_section,
           ROUND(COALESCE(sk.on_hand_qty, 0), 2) AS stock_on_hand,
           ROUND(COALESCE(sk.reserved_qty, 0), 2) AS stock_reserved,
           ROUND(MAX(0, COALESCE(sk.on_hand_qty, 0) - COALESCE(sk.reserved_qty, 0)), 2) AS stock_available,
           ${lineReceiptSql('ml.id')},
           (SELECT mtn_no FROM mtn WHERE mtn.id = ml.auto_mtn_id) AS auto_mtn_no,
           (SELECT mrn_no FROM mrn WHERE mrn.id = ml.child_mrn_id) AS child_mrn_no,
           (SELECT mrn_no FROM mrn WHERE mrn.id = (SELECT mrn_id FROM mrn_lines WHERE id = ml.parent_mrn_line_id)) AS parent_mrn_no
      FROM mrn_lines ml
      LEFT JOIN stock_items sk ON sk.id = ml.stock_item_id
      LEFT JOIN store_locations sl ON sl.id = ml.target_store_location_id
      LEFT JOIN store_locations src_loc ON src_loc.id = ml.source_store_location_id
     WHERE ml.mrn_id = ?
     ORDER BY ml.id
  `, id);
  const grns = all('SELECT * FROM grn WHERE mrn_id = ? ORDER BY id', id);
  const mtns = all('SELECT id, mtn_no, from_store_location_id, to_store_location_id, from_location, to_location, status, txn_date, chain_no FROM mtn WHERE mrn_id = ? ORDER BY id', id);
  const lineIds = lines.map((l) => l.id);
  const grnIds = grns.map((g) => g.id);
  const linePhotoMap = evidencePhotos.getBatchPhotos('mrn_line', lineIds);
  const grnPhotoMap = evidencePhotos.getBatchPhotos('grn', grnIds);
  for (const l of lines) {
    l.photos = linePhotoMap.get(l.id) || [];
  }
  for (const g of grns) {
    g.photos = grnPhotoMap.get(g.id) || [];
  }

  const parentMrn = mrn.parent_mrn_id ? get('SELECT id, mrn_no, purpose, status, approval_status FROM mrn WHERE id = ?', mrn.parent_mrn_id) : null;
  const childMrns = all('SELECT id, mrn_no, purpose, status, approval_status, replenishment_type FROM mrn WHERE parent_mrn_id = ? ORDER BY id', id);

  res.json({
    mrn,
    worth,
    lines,
    mtns,
    grns,
    parent_mrn: parentMrn,
    child_mrns: childMrns,
    approvals: all('SELECT a.*, u.username FROM mrn_approvals a LEFT JOIN users u ON u.id = a.approver_id WHERE a.mrn_id = ? ORDER BY a.id', id),
  });
}));

// ---- MRN approval flow (e-signatures + logging) ----------------------------
// SK requests (create) → Workshop certifies → Operational Manager approves.
const standIn = require('../lib/stand_in');
const signer = (userId, actingFor = null) => {
  const u = get('SELECT full_name, username, signature FROM users WHERE id = ?', userId);
  return {
    name: standIn.formatSignerName(u, actingFor),
    sig: u ? u.signature : null,
    baseName: u ? (u.full_name || u.username) : 'user',
  };
};

router.post('/mrn/:id/certify', requireCap('stores.mrn.certify'), asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  { const no = scope.mrnRefusal(req.user, id); if (no) return res.status(403).json(no); }
  const mrn = get('SELECT * FROM mrn WHERE id = ?', id);
  if (!mrn) return res.status(404).json({ error: 'MRN not found' });
  if (mrn.approval_status === 'approved') return res.status(409).json({ error: 'Already approved — cannot re-certify' });
  const actingFor = standIn.resolveActingFor(req.user, 'stores.mrn.certify', req.body.stand_in_for);
  { const no = requestRules.selfRefusal(req.user, 'mrn', mrn, 'certify', actingFor); if (no) return res.status(403).json(no); }   // Step 3a & 3b
  const s = signer(req.user.id, actingFor); const sig = req.body.signature || s.sig || null;
  const certRole = actingFor ? 'stand_in' : ((isAdmin(req.user) || req.user.roles.includes('workshop')) ? 'workshop' : 'manager');
  tx(() => {
    // Step 3a: sealed as certified — approval checks nothing has changed since.
    run(`UPDATE mrn SET approval_status = 'certified', certified_by = ?, certified_at = datetime('now'), certified_sig = ?, certified_seal = ? WHERE id = ?`,
      s.name, sig, requestRules.seal('mrn', id), id);
    run(`INSERT INTO mrn_approvals (mrn_id, stage, role, approver_id, signed_name, signature, decision, reason) VALUES (?, 'certify', ?, ?, ?, ?, 'approved', ?)`, id, certRole, req.user.id, s.name, sig, req.body.reason || null);
  });
  audit.record({ userId: req.user.id, entity: 'mrn', entityId: id, action: 'certify', after: { certified_by: s.name, stand_in_for: actingFor ? actingFor.id : null }, reason: req.body.reason });
  emitter.emit('request_updated', { mrn_id: id, action: 'certify', approval_status: 'certified' });
  res.json(get('SELECT * FROM mrn WHERE id = ?', id));
}));

router.post('/mrn/:id/approve', requireCap('stores.mrn.approve'), asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  { const no = scope.mrnRefusal(req.user, id); if (no) return res.status(403).json(no); }
  const mrn = get('SELECT * FROM mrn WHERE id = ?', id);
  if (!mrn) return res.status(404).json({ error: 'MRN not found' });
  if (mrn.approval_status !== 'certified') return res.status(409).json({ error: 'MRN must be certified (Workshop Engineer) before Operational Manager approval' });
  const actingFor = standIn.resolveActingFor(req.user, 'stores.mrn.approve', req.body.stand_in_for);
  { const no = requestRules.selfRefusal(req.user, 'mrn', mrn, 'approve', actingFor); if (no) return res.status(403).json(no); }   // Step 3a & 3b
  const certRow = get(`SELECT approver_id FROM mrn_approvals WHERE mrn_id = ? AND stage = 'certify' AND decision = 'approved' ORDER BY id DESC LIMIT 1`, id);
  if (certRow && (certRow.approver_id === req.user.id || (actingFor && certRow.approver_id === actingFor.id)) && !isAdmin(req.user)) {
    return res.status(403).json({ error: 'Segregation of duties violation: approver cannot be the same person who certified the requisition.' });
  }
  // Approval limit: an MRN worth more than this person may sign off stays certified, for someone
  // with a higher limit. Checked before anything is written.
  const worth = approvalLimits.mrnValue(id);
  const within = approvalLimits.check(req.user, 'mrn_approve', worth.value);
  if (!within.ok) return res.status(403).json({ ...approvalLimits.refusal(within, 'This MRN is worth about'), unpriced: worth.unpriced });
  // Step 3a: what was certified is what gets approved. Changed since, by any route: it goes back.
  if (requestRules.changedSinceCertified('mrn', mrn)) {
    tx(() => resetCertification(mrn, req.user.id, 'the request'));
    audit.record({ userId: req.user.id, entity: 'mrn', entityId: id, action: 'update', reason: 'certification withdrawn — the request changed after signing' });
    return res.status(409).json({ error: requestRules.CHANGED, recertification_required: true });
  }
  const s = signer(req.user.id, actingFor); const sig = req.body.signature || s.sig || null;
  const appRole = actingFor ? 'stand_in' : ((isAdmin(req.user) || req.user.roles.includes('operational_manager')) ? 'operational_manager' : 'manager');
  const lineApprovals = Array.isArray(req.body.lines) ? req.body.lines : null;
  tx(() => {
    run(`UPDATE mrn SET approval_status = 'approved', approved_by = ?, approved_at = datetime('now'), approved_sig = ? WHERE id = ?`, s.name, sig, id);
    run(`INSERT INTO mrn_approvals (mrn_id, stage, role, approver_id, signed_name, signature, decision, reason) VALUES (?, 'approve', ?, ?, ?, ?, 'approved', ?)`, id, appRole, req.user.id, s.name, sig, req.body.reason || null);
    if (lineApprovals) {
      for (const la of lineApprovals) {
        const lid = toInt(la.id || la.line_id);
        if (lid) {
          const qApp = la.qty_approved !== undefined ? Math.max(0, Number(la.qty_approved) || 0) : null;
          if (qApp !== null) {
            const lRow = get('SELECT qty FROM mrn_lines WHERE id = ? AND mrn_id = ?', lid, id);
            const reqQ = lRow ? (Number(lRow.qty) || 0) : qApp;
            const outQ = Math.max(0, reqQ - qApp);
            run('UPDATE mrn_lines SET qty_approved = ?, qty_outstanding = ? WHERE id = ?', qApp, outQ, lid);
          }
        }
      }
    }
    supplyRoutes.onMrnApproved(id, req.user);
    partLedger.syncReservationsForMrn(id);
  });
  audit.record({ userId: req.user.id, entity: 'mrn', entityId: id, action: 'approve', after: { approved_by: s.name, stand_in_for: actingFor ? actingFor.id : null }, reason: req.body.reason });
  emitter.emit('request_updated', { mrn_id: id, action: 'approve', approval_status: 'approved' });
  res.json(get('SELECT * FROM mrn WHERE id = ?', id));
}));

router.get('/mrn/:id/availability', requireAuth, asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  { const no = scope.mrnRefusal(req.user, id); if (no) return res.status(403).json(no); }
  const mrn = get('SELECT * FROM mrn WHERE id = ?', id);
  if (!mrn) return res.status(404).json({ error: 'MRN not found' });
  const avail = supplyRoutes.checkMainWorkshopAvailability(id);
  res.json(avail || { mrn_id: id, overall_status: 'unavailable', lines: [] });
}));

router.post('/mrn/:id/reject', requireCap('stores.mrn.reject'), asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  { const no = scope.mrnRefusal(req.user, id); if (no) return res.status(403).json(no); }
  const mrn = get('SELECT * FROM mrn WHERE id = ?', id);
  if (!mrn) return res.status(404).json({ error: 'MRN not found' });
  if (!String(req.body.reason || '').trim()) return res.status(400).json({ error: 'A reason is required to reject' });
  const actingFor = standIn.resolveActingFor(req.user, 'stores.mrn.reject', req.body.stand_in_for);
  const s = signer(req.user.id, actingFor);
  const asApprover = hasCap(req.user, 'stores.mrn.approve');
  const stage = asApprover ? 'approve' : 'certify';
  tx(() => {
    run(`UPDATE mrn SET approval_status = 'rejected' WHERE id = ?`, id);
    run(`INSERT INTO mrn_approvals (mrn_id, stage, role, approver_id, signed_name, signature, decision, reason) VALUES (?, ?, ?, ?, ?, ?, 'rejected', ?)`,
      id, stage, actingFor ? 'stand_in' : (asApprover ? 'operational_manager' : 'workshop'), req.user.id, s.name, req.body.signature || s.sig || null, req.body.reason);
  });
  audit.record({ userId: req.user.id, entity: 'mrn', entityId: id, action: 'reject', after: { by: s.name, stand_in_for: actingFor ? actingFor.id : null }, reason: req.body.reason });
  emitter.emit('request_updated', { mrn_id: id, action: 'reject', approval_status: 'rejected' });
  res.json(get('SELECT * FROM mrn WHERE id = ?', id));
}));

// ---- Phase A: Site Authority Demand Review Gate ------------------------------
router.post('/mrn/:id/site-authority-review', requireAuth, asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  { const no = scope.mrnRefusal(req.user, id); if (no) return res.status(403).json(no); }
  const mrn = get('SELECT * FROM mrn WHERE id = ?', id);
  if (!mrn) return res.status(404).json({ error: 'MRN not found' });

  // Capability check: User must have stores.mrn.site_authority or be an authorized manager/engineer/admin
  const canActAsSiteAuth = hasCap(req.user, 'stores.mrn.site_authority') ||
    (req.user.roles && req.user.roles.some((r) => ['manager', 'operational_manager', 'workshop', 'engineer', 'transport_manager', 'admin'].includes(r)));
  if (!canActAsSiteAuth) {
    return res.status(403).json({ error: 'Only authorized Site Authority may review this site demand' });
  }

  // Segregation of duties: requester cannot approve their own site request (unless admin)
  if (mrn.raised_by_user && Number(mrn.raised_by_user) === Number(req.user.id) && !isAdmin(req.user)) {
    return res.status(403).json({ error: 'Segregation of duties: requester cannot act as Site Authority on their own demand' });
  }

  const decision = String(req.body.decision || '').toLowerCase().trim();
  const notes = String(req.body.notes || req.body.reason || '').trim();

  if (decision === 'rejected') {
    if (!notes) return res.status(400).json({ error: 'A reason is required to reject site demand' });
    const updated = supplyRoutes.onSiteAuthorityRejected(id, req.user, notes);
    audit.record({ userId: req.user.id, entity: 'mrn', entityId: id, action: 'site_authority_reject', reason: notes });
    emitter.emit('request_updated', { mrn_id: id, action: 'site_authority_reject', site_authority_status: 'rejected' });
    return res.json(updated);
  }

  if (decision === 'approved') {
    const updated = supplyRoutes.onSiteAuthorityApproved(id, req.user, { notes });
    audit.record({ userId: req.user.id, entity: 'mrn', entityId: id, action: 'site_authority_approve', after: { notes } });
    emitter.emit('request_updated', { mrn_id: id, action: 'site_authority_approve', site_authority_status: 'approved' });
    return res.json(updated);
  }

  return res.status(400).json({ error: "decision must be either 'approved' or 'rejected'" });
}));

// ---- MRN Formal Closure & Reopen (Step 4c) ----------------------------------
router.get('/mrn/:id/closure-check', requireAuth, asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  { const no = scope.mrnRefusal(req.user, id); if (no) return res.status(403).json(no); }
  const check = chainPipeline.canCloseMrn(id);
  res.json(check);
}));

router.post('/mrn/:id/close', requireAuth, chainPipeline.idempotencyGuard('mrn_close'), asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  { const no = scope.mrnRefusal(req.user, id); if (no) return res.status(403).json(no); }
  if (!hasCap(req.user, 'stores.mrn.approve') && !isAdmin(req.user)) {
    return res.status(403).json({ error: 'Permission denied: only authorized managers or admins can close a request' });
  }
  try {
    const result = chainPipeline.closeMrn(id, { notes: req.body.notes }, req.user);
    partLedger.syncReservationsForMrn(id);
    res.json(result);
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message, reasons: err.reasons || [] });
  }
}));

router.post('/mrn/:id/reopen', requireAuth, chainPipeline.idempotencyGuard('mrn_reopen'), asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  { const no = scope.mrnRefusal(req.user, id); if (no) return res.status(403).json(no); }
  if (!hasCap(req.user, 'stores.mrn.approve') && !isAdmin(req.user)) {
    return res.status(403).json({ error: 'Permission denied: only authorized managers or admins can reopen a closed request' });
  }
  try {
    const result = chainPipeline.reopenMrn(id, { reason: req.body.reason }, req.user);
    partLedger.syncReservationsForMrn(id);
    res.json(result);
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
}));

// Printable Material Requisition form (matches the paper EC1.ST.FO.01 layout).
router.get('/mrn/:id/print.html', asyncHandler((req, res) => {
  { const no = scope.mrnRefusal(req.user, toInt(req.params.id)); if (no) return res.status(403).json(no); }
  const id = toInt(req.params.id);
  const html = renderMrnDocumentHtml(id, { forPdf: false });
  if (!html) return res.status(404).send('MRN not found');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}));

router.get('/mrn/:id/download.pdf', asyncHandler(async (req, res) => {
  { const no = scope.mrnRefusal(req.user, toInt(req.params.id)); if (no) return res.status(403).json(no); }
  const id = toInt(req.params.id);
  const mrn = get('SELECT id, mrn_no FROM mrn WHERE id = ? OR mrn_no = ?', id, req.params.id);
  if (!mrn) return res.status(404).send('MRN not found');
  const html = renderMrnDocumentHtml(mrn.id, { forPdf: true });
  await sendPdf(res, `MRN-${mrn.mrn_no || mrn.id}.pdf`, html);
}));

// Estimated unit price of a store item, for the local-purchase limit check when the line carries
// no price of its own. store_items has no last_price column (asking for one threw "no such column:
// last_price" and failed the request), so this is worked out the same way the item search does:
// newest priced GRN for the item, then the newest priced GRN whose description is the item name
// (imported GRNs predate the catalogue), then the maintained unit cost.
function estimatedItemPrice(storeItemId) {
  if (!storeItemId) return 0;
  const r = get(
    `SELECT COALESCE(
              (SELECT g.unit_price FROM grn g
                WHERE g.store_item_id = s.id AND g.unit_price IS NOT NULL
                ORDER BY g.id DESC LIMIT 1),
              (SELECT g.unit_price FROM grn g
                WHERE g.unit_price IS NOT NULL AND LOWER(TRIM(g.description)) = LOWER(TRIM(s.name))
                ORDER BY g.id DESC LIMIT 1),
              NULLIF(s.unit_cost, 0)) AS price
       FROM store_items s WHERE s.id = ?`,
    storeItemId
  );
  return (r && r.price) || 0;
}

router.post('/mrn/:id/lines', requireCap('stores.mrn.edit'), asyncHandler((req, res) => {
  { const no = scope.mrnRefusal(req.user, toInt(req.params.id)); if (no) return res.status(403).json(no); }
  const id = toInt(req.params.id);
  require_(req.body, ['description', 'qty']);
  const mrn = get('SELECT * FROM mrn WHERE id = ?', id);
  if (!mrn) return res.status(404).json({ error: 'MRN not found' });
  // Adding an item asks for more material — on a finished card that is refused like a new request.
  if (mrn.job_id) {
    const g = jobstate.checkAdd(get('SELECT id, job_no, status FROM job_cards WHERE id = ?', mrn.job_id), 'mrn', { user: req.user });
    if (!g.ok) return res.status(g.status).json(g.body);
  }

  // A SETTLED request is one nobody is supposed to change any more — either signed off by the
  // Operational Manager, or an imported record that predates the approval workflow and is
  // shown as "approved (imported)". Between them that is almost every request in the book:
  // 25 approved and 1,651 imported, against 32 still moving through the workflow.
  //
  // An admin may still put a forgotten item on one, because raising a second request for a
  // single line helps nobody and these records are live work — 166782 is still part-received
  // with an outstanding line. The approval is NOT disturbed, so receiving carries on; instead
  // the LINE carries the mark, and the approval trail records that the request grew later.
  // A reason is required: an override without one is just a hole.
  const isImported = mrn.approval_status === 'requested' && !String(mrn.requested_by || '').trim();
  const settled = mrn.approval_status === 'approved' || isImported;
  const isAdmin = hasCap(req.user, 'stores.mrn.amend_settled');
  if (settled && !isAdmin) {
    return res.status(409).json({
      error: isImported
        ? 'This request was already filed — only an admin can add an item to it now.'
        : APPROVED_FROZEN });
  }
  const reason = clean(req.body.reason);
  if (settled && !reason) {
    return res.status(400).json({ error: 'Say why this item is being added to a request already filed' });
  }
  if (!settled) {
    const g = guardEditable(id);
    if (g.error) return res.status(g.code).json({ error: g.error });
  }
  const approved = settled;   // the line is marked, and the trail written, the same way for both

  const lineTargetLoc = req.body.target_store_location_id != null && req.body.target_store_location_id !== ''
    ? toInt(req.body.target_store_location_id)
    : (mrn.target_store_location_id || null);
  const line = itemLine(req.body, lineTargetLoc);
  const qty = toNum(req.body.qty, 0);
  let route = supplyRoutes.validateRoute(req.body.supply_route) ? req.body.supply_route : 'main_store';
  if (route === 'local_purchase') {
    const estP = line.unit_price || estimatedItemPrice(line.store_item_id);
    const chk = supplyRoutes.checkLocalPurchaseLimit(id, null, qty * estP);
    if (!chk.ok) return res.status(403).json({ error: chk.error });
  }
  const purchaseSrc = (route === 'head_office' || route === 'local_purchase') ? route : null;
  let recert = false;
  const info = tx(() => {
    const r = run(
      `INSERT INTO mrn_lines (mrn_id, store_item_id, stock_item_id, part_number, mapping_status,
                              available_qty_at_request, non_stock_reason, mapped_by, mapped_at,
                              description, qty, unit, category, category_id,
                              added_after_approval, added_by, added_at, added_reason,
                              supply_route, qty_approved, purchase_source, target_store_location_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, line.store_item_id, line.stock_item_id, line.part_number, line.mapping_status,
      line.available_qty_at_request, line.non_stock_reason,
      line.mapping_status === 'MAPPED' ? req.user.id : null,
      line.mapping_status === 'MAPPED' ? new Date().toISOString() : null,
      line.description, qty, line.unit, line.category, line.category_id,
      approved ? 1 : 0, approved ? (req.user.username || null) : null,
      approved ? new Date().toISOString().slice(0, 16).replace('T', ' ') : null, approved ? reason : null,
      route, approved ? qty : 0, purchaseSrc, lineTargetLoc);
    if (approved) {
      // On the approval record itself, so it is read alongside the signatures rather than
      // only in the audit log.
      run(`INSERT INTO mrn_approvals (mrn_id, stage, role, approver_id, signed_name, decision, reason)
           VALUES (?, 'amend', 'admin', ?, ?, 'approved', ?)`,
      id, req.user.id, req.user.username || null,
      `item added after approval: ${line.description} x${qty} — ${reason}`);
      partLedger.syncReservationForMrnLine(r.lastInsertRowid);
    } else {
      recert = resetCertification(mrn, req.user.id, 'an item');
    }
    return r;
  });
  audit.record({ userId: req.user.id, entity: 'mrn_line', entityId: info.lastInsertRowid, action: 'create',
    after: { mrn_id: id, description: line.description, qty, added_after_approval: approved ? 1 : 0 },
    reason: approved ? `added AFTER approval by admin — ${reason}` : 'added before approval' });
  if (approved) emitter.emit('request_updated', { mrn_id: id, action: 'amend', approval_status: 'approved' });
  res.status(201).json({
    ...get('SELECT * FROM mrn_lines WHERE id = ?', info.lastInsertRowid),
    recertification_required: recert,
    added_after_approval: approved,
  });
}));

// ---- GRN ------------------------------------------------------------------
router.get('/grn', asyncHandler((req, res) => {
  const clauses = [];
  const params = [];
  if (req.query.mrn_id) { clauses.push('g.mrn_id = ?'); params.push(toInt(req.query.mrn_id)); }
  if (req.query.awaiting === '1') clauses.push('g.unit_price IS NULL');
  if (req.query.source && PURCHASE_SOURCES.includes(req.query.source)) {
    clauses.push('COALESCE(g.purchase_source_norm, g.purchase_source) = ?');
    params.push(req.query.source);
  }
  if (req.query.status) {
    clauses.push("COALESCE(g.status, gv.status, 'pending_approval') = ?");
    params.push(req.query.status);
  }
  if (req.query.step) {
    const st = req.query.step;
    if (st === 'open' || st === 'all_todo') {
      clauses.push("(COALESCE(g.status, gv.status, 'pending_approval') = 'pending_approval' OR g.unit_price IS NULL) AND COALESCE(g.status, gv.status, 'pending_approval') != 'rejected'");
    } else if (st === 'to_price' || st === 'unpriced') {
      clauses.push("g.unit_price IS NULL AND COALESCE(g.status, gv.status, 'pending_approval') != 'rejected'");
    } else if (st === 'to_approve') {
      clauses.push("g.unit_price IS NOT NULL AND COALESCE(g.status, gv.status, 'pending_approval') = 'pending_approval'");
    } else if (st === 'approved') {
      clauses.push("COALESCE(g.status, gv.status, 'pending_approval') = 'approved'");
    } else if (st === 'rejected') {
      clauses.push("COALESCE(g.status, gv.status, 'pending_approval') = 'rejected'");
    }
  }
  const activeStoreLocId = grnListStoreId(req);
  if (activeStoreLocId) {
    clauses.push('g.physical_store_id = ?');
    params.push(activeStoreLocId);
  }
  if (req.query.q && String(req.query.q).trim()) {
    const like = '%' + String(req.query.q).trim() + '%';
    clauses.push(`(g.grn_no LIKE ? OR g.description LIKE ? OR g.supplier LIKE ? OR g.invoice_no LIKE ? OR g.po_no LIKE ?
      OR g.delivery_note_no LIKE ? OR g.part_number LIKE ? OR g.received_part_no LIKE ? OR g.chain_no LIKE ?
      OR m.mrn_no LIKE ? OR a.code LIKE ? OR a.registration LIKE ? OR a.ec_code LIKE ? OR j.job_no LIKE ?)`);
    for (let i = 0; i < 14; i++) params.push(like);
  }
  { const own = ownWsCond(req.user, GRN_WS); if (own) clauses.push(own); }   // Step 2c
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  res.json(all(
    `SELECT g.*, m.mrn_no, m.req_date AS mrn_req_date, a.code AS asset_code, a.registration AS asset_reg, j.job_no,
            COALESCE(g.status, gv.status, 'pending_approval') AS grn_status,
            sl.name AS physical_store_name, sl.code AS physical_store_code, sl.store_type AS physical_store_type,
            ((SELECT COUNT(*) FROM line_evidence_photos p WHERE p.entity_type = 'grn' AND p.entity_id = g.id)
             + CASE WHEN g.mrn_line_id IS NOT NULL THEN (SELECT COUNT(*) FROM mrn_line_invoices i WHERE i.mrn_line_id = g.mrn_line_id) ELSE 0 END) AS attachment_count
       FROM grn g
       LEFT JOIN grn_vouchers gv ON gv.id = g.voucher_id
       LEFT JOIN mrn m ON m.id = g.mrn_id
       LEFT JOIN assets a ON a.id = m.asset_id
       LEFT JOIN job_cards j ON j.id = m.job_id
       LEFT JOIN store_locations sl ON sl.id = g.physical_store_id
       ${where} ORDER BY g.id DESC LIMIT ${toInt(req.query.limit, 500)}`, ...params));
}));

router.get('/grn/counts', asyncHandler((req, res) => {
  const activeStoreLocId = grnListStoreId(req);
  const storeClause = activeStoreLocId ? ` AND g.physical_store_id = ${activeStoreLocId}` : '';
  const FROM = `FROM grn g LEFT JOIN grn_vouchers gv ON gv.id = g.voucher_id LEFT JOIN mrn m ON m.id = g.mrn_id`;
  const own = `${ownWs(req.user, GRN_WS)}${storeClause}`;   // Step 2c
  const allTodo = get(`SELECT COUNT(*) c ${FROM}
    WHERE (COALESCE(g.status, gv.status, 'pending_approval') = 'pending_approval' OR g.unit_price IS NULL) AND COALESCE(g.status, gv.status, 'pending_approval') != 'rejected'${own}`).c;
  const toPrice = get(`SELECT COUNT(*) c ${FROM}
    WHERE g.unit_price IS NULL AND COALESCE(g.status, gv.status, 'pending_approval') != 'rejected'${own}`).c;
  const toApprove = get(`SELECT COUNT(*) c ${FROM}
    WHERE g.unit_price IS NOT NULL AND COALESCE(g.status, gv.status, 'pending_approval') = 'pending_approval'${own}`).c;
  const approved = get(`SELECT COUNT(*) c ${FROM}
    WHERE COALESCE(g.status, gv.status, 'pending_approval') = 'approved'${own}`).c;
  const rejected = get(`SELECT COUNT(*) c ${FROM}
    WHERE COALESCE(g.status, gv.status, 'pending_approval') = 'rejected'${own}`).c;
  const total = get(`SELECT COUNT(*) c ${FROM} WHERE 1 = 1${own}`).c;
  res.json({ all_todo: allTodo, to_price: toPrice, to_approve: toApprove, approved, rejected, all: total });
}));

// Count of GRN records still awaiting a price (for the badge / progress), split by source.
router.get('/grn/awaiting-count', asyncHandler((req, res) => {
  const FROM = 'FROM grn g LEFT JOIN mrn m ON m.id = g.mrn_id';
  const own = ownWs(req.user, GRN_WS);   // Step 2c
  res.json({
    awaiting: get(`SELECT COUNT(*) c ${FROM} WHERE g.unit_price IS NULL${own}`).c,
    total: get(`SELECT COUNT(*) c ${FROM} WHERE 1 = 1${own}`).c,
    by_source: all(`SELECT COALESCE(g.purchase_source_norm,'(unset)') source, COUNT(*) awaiting
                      ${FROM} WHERE g.unit_price IS NULL${own} GROUP BY 1 ORDER BY awaiting DESC`),
    awaiting_grn: get(`SELECT COUNT(*) c FROM mrn_lines ml JOIN mrn m ON m.id = ml.mrn_id
                        WHERE COALESCE(ml.qty_received,0) < ml.qty${ownWs(req.user, 'm.workshop_id')}`).c,
  });
}));

// Items requested but not yet received (awaiting a GRN), with the request date.
router.get('/awaiting-grn', asyncHandler((req, res) => {
  const clauses = ['COALESCE(ml.qty_received,0) < ml.qty', "COALESCE(m.approval_status,'') <> 'rejected'"];
  const params = [];
  { const own = ownWsCond(req.user, 'm.workshop_id'); if (own) clauses.push(own); }   // Step 2c
  if (req.query.source && PURCHASE_SOURCES.includes(req.query.source)) { clauses.push('COALESCE(ml.purchase_source, m.purchase_source) = ?'); params.push(req.query.source); }
  if (req.query.q && String(req.query.q).trim()) {
    const like = '%' + String(req.query.q).trim() + '%';
    clauses.push('(m.mrn_no LIKE ? OR ml.description LIKE ? OR a.code LIKE ?)');
    params.push(like, like, like);
  }
  res.json(all(
    `SELECT ml.id, ml.description, ml.qty, ml.qty_received, ml.category,
            m.id AS mrn_id, m.mrn_no, m.req_date, COALESCE(ml.purchase_source, m.purchase_source) AS purchase_source, a.code AS asset_code,
            ${lineReceiptSql('ml.id')}
       FROM mrn_lines ml JOIN mrn m ON m.id = ml.mrn_id LEFT JOIN assets a ON a.id = m.asset_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY m.req_date DESC, m.mrn_no LIMIT ${toInt(req.query.limit, 500)}`, ...params));
}));

// ---- Pending purchases (partial + not received), split by purchase source ----
// Source of a pending line = the source of any GRN it already has (partial receipts),
// else the MRN header's intended purchase_source, else unsourced (chosen on receipt).
function pendingRows(query, user) {
  const outer = [];
  const params = [];
  const src = query.source;
  if (src === 'unsourced') outer.push('source IS NULL');
  else if (src && PURCHASE_SOURCES.includes(src)) { outer.push('source = ?'); params.push(src); }
  if (query.status === 'partial') outer.push("status = 'partial'");
  else if (query.status === 'not_received') outer.push("status = 'not_received'");
  if (query.q && String(query.q).trim()) {
    const like = '%' + String(query.q).trim() + '%';
    outer.push('(mrn_no LIKE ? OR description LIKE ? OR asset_code LIKE ?)');
    params.push(like, like, like);
  }
  const where = outer.length ? 'WHERE ' + outer.join(' AND ') : '';
  return all(
    `SELECT * FROM (
       SELECT ml.id, m.id AS mrn_id, m.mrn_no, m.req_date, a.code AS asset_code, ml.description, ml.category,
              ml.qty AS ordered, COALESCE(ml.qty_received,0) AS received, (ml.qty - COALESCE(ml.qty_received,0)) AS pending,
              ml.supply_route,
              CASE WHEN COALESCE(ml.qty_received,0) > 0 THEN 'partial' ELSE 'not_received' END AS status,
              COALESCE((SELECT g.purchase_source_norm FROM grn g WHERE g.mrn_line_id = ml.id AND g.purchase_source_norm IS NOT NULL LIMIT 1), ml.purchase_source, m.purchase_source) AS source,
              (SELECT g.supplier FROM grn g WHERE g.mrn_line_id = ml.id AND g.supplier IS NOT NULL LIMIT 1) AS supplier,
              ${lineReceiptSql('ml.id')}
         FROM mrn_lines ml JOIN mrn m ON m.id = ml.mrn_id LEFT JOIN assets a ON a.id = m.asset_id
        WHERE COALESCE(ml.qty_received,0) < ml.qty AND COALESCE(m.approval_status,'') <> 'rejected'${ownWs(user, 'm.workshop_id')}
     ) ${where} ORDER BY source, req_date DESC, mrn_no LIMIT ${toInt(query.limit, 2000)}`, ...params);
}

router.get('/pending', asyncHandler((req, res) => {
  const rows = pendingRows(req.query, req.user);
  // For a filter line, hand the grid the numbers already known to be equivalent — the genuine
  // number, the HIFI one, every cross-reference on record, and anything previously accepted
  // against it. The storekeeper picks what is on the box instead of typing it.
  for (const r of rows) {
    const want = requestedPartNo(r.description);
    r.requested_part_no = want ? want.raw : null;
    r.equivalents = [];
    if (!want) continue;
    const hit = get('SELECT catalogue_id FROM filter_xrefs WHERE part_number_norm = ? LIMIT 1', want.norm)
      || get('SELECT id AS catalogue_id FROM filter_catalogue WHERE oem_pn_norm = ? OR hifi_pn_norm = ? LIMIT 1', want.norm, want.norm);
    if (!hit) continue;
    r.equivalents = all(
      `SELECT DISTINCT part_number, brand, ref_type FROM filter_xrefs
        WHERE catalogue_id = ? AND part_number_norm <> ?
          -- "TBD" is a placeholder sitting on a thousand catalogue rows: not a part number,
          -- and offering it would be worse than offering nothing.
          AND part_number_norm <> 'TBD' AND part_number NOT LIKE '%TBD%'
        ORDER BY ref_type, part_number LIMIT 25`,
      hit.catalogue_id, want.norm)
      .map((x) => ({ part_number: x.part_number, brand: x.brand, ref_type: x.ref_type }));
  }
  res.json(rows);
}));

// ---- Items received but still awaiting a price, split by purchase source ----
// A GRN with no unit_price is stock that landed without its cost, so it is missing from every
// job/vehicle total until the invoice price is keyed in.
function awaitingPriceRows(query, user) {
  const clauses = ['(g.unit_price IS NULL OR g.unit_price <= 0)'];
  const params = [];
  { const own = ownWsCond(user, GRN_WS); if (own) clauses.push(own); }   // Step 2c
  const src = query.source;
  if (src === 'unsourced') clauses.push('COALESCE(g.purchase_source_norm, ml.purchase_source, m.purchase_source) IS NULL');
  else if (src && PURCHASE_SOURCES.includes(src)) {
    clauses.push('COALESCE(g.purchase_source_norm, ml.purchase_source, m.purchase_source) = ?');
    params.push(src);
  }
  if (query.q && String(query.q).trim()) {
    const like = '%' + String(query.q).trim() + '%';
    clauses.push('(g.grn_no LIKE ? OR g.description LIKE ? OR g.supplier LIKE ? OR g.invoice_no LIKE ? OR g.part_number LIKE ? OR g.received_part_no LIKE ? OR m.mrn_no LIKE ? OR a.code LIKE ? OR a.registration LIKE ? OR j.job_no LIKE ?)');
    for (let i = 0; i < 10; i++) params.push(like);
  }
  return all(
    `SELECT g.id, g.grn_no, g.grn_date, g.store_item_id, g.description, g.received_part_no, g.qty, g.supplier, g.invoice_no, g.invoice_date, g.delivery_date,
            COALESCE(g.purchase_source_norm, ml.purchase_source, m.purchase_source) AS source,
            COALESCE(ml.category, si.category) AS category,
            m.id AS mrn_id, m.mrn_no, m.req_date, a.code AS asset_code, j.job_no,
            ((SELECT COUNT(*) FROM line_evidence_photos p WHERE p.entity_type = 'grn' AND p.entity_id = g.id)
             + CASE WHEN g.mrn_line_id IS NOT NULL THEN (SELECT COUNT(*) FROM mrn_line_invoices i WHERE i.mrn_line_id = g.mrn_line_id) ELSE 0 END) AS attachment_count
       FROM grn g
       LEFT JOIN mrn m ON m.id = g.mrn_id
       LEFT JOIN mrn_lines ml ON ml.id = g.mrn_line_id
       LEFT JOIN store_items si ON si.id = g.store_item_id
       LEFT JOIN assets a ON a.id = m.asset_id
       LEFT JOIN job_cards j ON j.id = m.job_id
      WHERE ${clauses.join(' AND ')}
      ORDER BY source, COALESCE(g.delivery_date, g.created_at) DESC, g.id DESC
      LIMIT ${toInt(query.limit, 2000)}`, ...params);
}

router.get('/awaiting-price', asyncHandler((req, res) => {
  const rows = awaitingPriceRows(req.query, req.user);
  res.json(pricingQueue.enrichAwaitingPriceRows(rows, {
    hintOnly: req.query.hint === '1',
    year: req.query.year || null,
  }));
}));

router.get('/awaiting-price/summary', asyncHandler((req, res) => {
  res.json(all(
    `SELECT COALESCE(g.purchase_source_norm, ml.purchase_source, m.purchase_source) AS source, COUNT(*) count, ROUND(SUM(g.qty),2) qty
       FROM grn g LEFT JOIN mrn m ON m.id = g.mrn_id LEFT JOIN mrn_lines ml ON ml.id = g.mrn_line_id
      WHERE (g.unit_price IS NULL OR g.unit_price <= 0)${ownWs(req.user, GRN_WS)} GROUP BY source`));
}));

router.get('/pricing-queue/summary', asyncHandler((req, res) => {
  res.json(pricingQueue.pricingQueueSummary(req.user));
}));

router.get('/unpriced-job-parts', asyncHandler((req, res) => {
  res.json(pricingQueue.listUnpricedJobParts(req.query, req.user));
}));

router.post('/job-parts/bulk-price', requireCap('stores.grn.edit'), asyncHandler((req, res) => {
  const rows = Array.isArray(req.body && req.body.rows) ? req.body.rows : [];
  const result = pricingQueue.bulkPriceJobParts(rows, req.user, {
    cascadeGrnPriceFn: cascadeGrnPrice,
  });
  res.json(result);
}));

// ---- shared report plumbing for the two stores lists (pending purchase / awaiting price) ----
const SRC_LABEL = { head_office: 'Head Office', local_purchase: 'Local Purchase' };
const srcTitle = (s) => SRC_LABEL[s] || 'All Sources';

// Split rows into the three source buckets, honouring an explicit ?source= filter.
function bySource(rows, source) {
  const g = { head_office: [], local_purchase: [], unsourced: [] };
  for (const r of rows) (g[r.source] || g.unsourced).push(r);
  if (source && (SRC_LABEL[source] || source === 'unsourced')) {
    return [[source === 'unsourced' ? 'Not Sourced Yet' : SRC_LABEL[source], g[source] || []]];
  }
  return [['Head Office', g.head_office], ['Local Purchase', g.local_purchase], ['Not Sourced Yet', g.unsourced]];
}

function reportHtml(title, subtitle, sections, columns) {
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const body = sections.filter(([, list]) => list.length).map(([name, list]) => `
    <h2>${esc(name)} — ${list.length} item(s)</h2>
    <table><thead><tr>${columns.map((c) => `<th class="${c.num ? 'num' : ''}">${esc(c.header)}</th>`).join('')}</tr></thead>
    <tbody>${list.map((r) => `<tr>${columns.map((c) => `<td class="${c.num ? 'num' : ''}">${esc(c.get(r))}</td>`).join('')}</tr>`).join('')}</tbody></table>`).join('');
  const total = sections.reduce((a, [, l]) => a + l.length, 0);
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>body{font-family:system-ui,Arial,sans-serif;margin:22px;color:#111}h1{font-size:19px;margin:0 0 2px}
h2{font-size:14px;margin:18px 0 6px;border-bottom:2px solid #333;padding-bottom:3px}
.meta{color:#555;font-size:12px;margin-bottom:8px}table{width:100%;border-collapse:collapse;font-size:12px;margin-bottom:8px}
th,td{border:1px solid #bbb;padding:4px 7px;text-align:left}th{background:#eee}td.num,th.num{text-align:right}
button{padding:8px 14px;font-size:14px;cursor:pointer;margin-bottom:10px}@media print{.noprint{display:none}}</style></head>
<body><button class="noprint" data-print>Print / Save PDF</button><script src="/js/dom-actions.js"></script>
<h1>${esc(title)}</h1><div class="meta">Edward &amp; Christie (Pvt) Ltd — Badalgama W/S · ${esc(subtitle)} · ${total} item(s)</div>
${body || '<p>No items.</p>'}</body></html>`;
}

// Column sets shared by the Excel and print builds of each report.
const PENDING_COLS = [
  { header: 'MRN No', key: 'mrn_no', width: 16, get: (r) => r.mrn_no },
  { header: 'Req Date', key: 'req_date', width: 12, get: (r) => String(r.req_date || '').slice(0, 10) },
  { header: 'Vehicle', key: 'asset_code', width: 14, get: (r) => r.asset_code || '' },
  { header: 'Item', key: 'description', width: 42, get: (r) => r.description || '' },
  { header: 'Category', key: 'category', width: 18, get: (r) => r.category || '' },
  { header: 'Ordered', key: 'ordered', width: 10, num: true, get: (r) => r.ordered },
  { header: 'Received', key: 'received', width: 10, num: true, get: (r) => r.received },
  // Every line here is short, so this is the date of the part-delivery already in — not of the lot.
  { header: 'Received date', key: 'last_received', width: 32, get: (r) => exportReceived(r) },
  { header: 'Pending', key: 'pending', width: 10, num: true, get: (r) => r.pending },
  { header: 'Status', key: 'status_label', width: 14, get: (r) => (r.status === 'partial' ? 'Partial' : 'Not received') },
  { header: 'Supplier', key: 'supplier', width: 22, get: (r) => r.supplier || '' },
];
// A price-entry worksheet: what we know on the left, the columns to fill in on the right.
// (For unpriced stock the GRN no / supplier / invoice are exactly what's still missing, so those
// stay deliberately blank — "Ref" is the record id to key the price back against.)
const AWAITING_PRICE_COLS = [
  { header: 'Ref', key: 'ref', width: 9, num: true, get: (r) => r.id },
  { header: 'GRN No', key: 'grn_no', width: 14, get: (r) => r.grn_no || '' },
  { header: 'GRN Date', key: 'grn_date', width: 12, get: (r) => String(r.grn_date || '').slice(0, 10) },
  { header: 'Received', key: 'delivery_date', width: 12, get: (r) => String(r.delivery_date || '').slice(0, 10) },
  { header: 'MRN No', key: 'mrn_no', width: 16, get: (r) => r.mrn_no || '' },
  { header: 'Vehicle', key: 'asset_code', width: 14, get: (r) => r.asset_code || '' },
  { header: 'Item', key: 'description', width: 42, get: (r) => r.description || '' },
  { header: 'Category', key: 'category', width: 18, get: (r) => r.category || '' },
  { header: 'Qty', key: 'qty', width: 8, num: true, get: (r) => r.qty },
  { header: 'Supplier', key: 'supplier', width: 22, get: (r) => r.supplier || '' },
  { header: 'Invoice No', key: 'invoice_no', width: 16, get: (r) => r.invoice_no || '' },
  { header: 'Unit Price (Rs)', key: 'unit_price', width: 15, num: true, get: () => '' },
  { header: 'Value (Rs)', key: 'value', width: 14, num: true, get: () => '' },
];

const xlsxSheets = (sections, cols) => sections.filter(([, l]) => l.length).map(([name, list]) => ({
  name: name.slice(0, 31),
  columns: cols.map((c) => ({ header: c.header, key: c.key, width: c.width })),
  rows: list.map((r) => Object.fromEntries(cols.map((c) => [c.key, c.get(r)]))),
}));

// Pending purchases → Excel (one sheet per purchase source).
router.get('/pending/export.xlsx', asyncHandler(async (req, res) => {
  const rows = pendingRows({ ...req.query, limit: 5000 }, req.user);
  const sections = bySource(rows, req.query.source);
  const sheets = xlsxSheets(sections, PENDING_COLS);
  await sendXlsx(res, `pending-purchases-${req.query.source || 'all'}.xlsx`,
    sheets.length ? sheets : [{ name: 'Pending', columns: PENDING_COLS.map((c) => ({ header: c.header, key: c.key, width: c.width })), rows: [] }]);
}));

// Items awaiting a price → Excel (one sheet per purchase source; blank Unit Price column to fill in).
router.get('/awaiting-price/export.xlsx', asyncHandler(async (req, res) => {
  const rows = awaitingPriceRows({ ...req.query, limit: 5000 }, req.user);
  const sections = bySource(rows, req.query.source);
  const sheets = xlsxSheets(sections, AWAITING_PRICE_COLS);
  await sendXlsx(res, `awaiting-price-${req.query.source || 'all'}.xlsx`,
    sheets.length ? sheets : [{ name: 'Awaiting price', columns: AWAITING_PRICE_COLS.map((c) => ({ header: c.header, key: c.key, width: c.width })), rows: [] }]);
}));

// Items awaiting a price → printable (Save as PDF from the browser).
router.get('/awaiting-price/print.html', asyncHandler((req, res) => {
  const rows = awaitingPriceRows({ ...req.query, limit: 5000 }, req.user);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(reportHtml(
    `Items Awaiting Price — ${srcTitle(req.query.source)}`,
    'received into stores without a unit price — these are missing from job & vehicle costs until priced',
    bySource(rows, req.query.source), AWAITING_PRICE_COLS));
}));

router.get('/pending/summary', asyncHandler((req, res) => {
  res.json(all(
    `SELECT source, status, COUNT(*) count FROM (
       SELECT CASE WHEN COALESCE(ml.qty_received,0) > 0 THEN 'partial' ELSE 'not_received' END AS status,
              COALESCE((SELECT g.purchase_source_norm FROM grn g WHERE g.mrn_line_id = ml.id AND g.purchase_source_norm IS NOT NULL LIMIT 1), ml.purchase_source, m.purchase_source) AS source
         FROM mrn_lines ml JOIN mrn m ON m.id = ml.mrn_id
        WHERE COALESCE(ml.qty_received,0) < ml.qty AND COALESCE(m.approval_status,'') <> 'rejected'${ownWs(req.user, 'm.workshop_id')}
     ) GROUP BY source, status`));
}));

// Set an MRN's intended purchase source (so not-received items can be planned/printed).
// ---- editing a request before it is approved -------------------------------
// A request can be corrected right up until the Operational Manager approves it. Once
// approved it is the authority to spend, so it is frozen — a change then means a new request.
//
// Editing a CERTIFIED request sends it back for certification. The Workshop Engineer signed
// for particular items and quantities; leaving that signature attached to different ones would
// make the record say something nobody agreed to.
const APPROVED_FROZEN = 'This request is approved — it cannot be changed. Raise a new request for anything further.';

function guardEditable(id) {
  const mrn = get('SELECT * FROM mrn WHERE id = ?', id);
  if (!mrn) return { error: 'MRN not found', code: 404 };
  if (mrn.approval_status === 'approved') return { error: APPROVED_FROZEN, code: 409 };
  return { mrn };
}

/** Undo a certification because the request has changed under it. */
function resetCertification(mrn, userId, what) {
  if (mrn.approval_status !== 'certified') return false;
  run(`UPDATE mrn SET approval_status = 'requested', certified_by = NULL, certified_at = NULL, certified_sig = NULL, certified_seal = NULL WHERE id = ?`, mrn.id);
  run(`INSERT INTO mrn_approvals (mrn_id, stage, role, approver_id, signed_name, decision, reason)
       VALUES (?, 'certify', 'workshop', ?, ?, 'rejected', ?)`,
    mrn.id, userId, mrn.certified_by || null, `certification withdrawn — ${what} changed after signing`);
  emitter.emit('request_updated', { mrn_id: mrn.id, action: 'edit', approval_status: 'requested' });
  return true;
}

const MRN_EDITABLE = ['purpose', 'requested_by', 'required_date', 'req_date', 'asset_id', 'project_id', 'job_id'];

router.patch('/mrn/:id', requireCap('stores.mrn.edit'), asyncHandler((req, res) => {
  { const no = scope.mrnRefusal(req.user, toInt(req.params.id)); if (no) return res.status(403).json(no); }
  const id = toInt(req.params.id);
  const g = guardEditable(id);
  if (g.error) return res.status(g.code).json({ error: g.error });
  const mrn = g.mrn;

  const sets = []; const params = []; const before = {}; const after = {};
  if (req.body.purchase_source !== undefined) {
    const s = req.body.purchase_source || null;
    if (s && !PURCHASE_SOURCES.includes(s)) return res.status(400).json({ error: 'Invalid purchase_source' });
    sets.push('purchase_source = ?'); params.push(s);
    before.purchase_source = mrn.purchase_source; after.purchase_source = s;
  }
  for (const c of MRN_EDITABLE) {
    if (req.body[c] === undefined) continue;
    const v = ['asset_id', 'project_id', 'job_id'].includes(c)
      ? (toInt(req.body[c]) || null)
      : clean(req.body[c]);
    sets.push(`${c} = ?`); params.push(v);
    before[c] = mrn[c]; after[c] = v;
  }
  if (!sets.length) return res.json(get('SELECT * FROM mrn WHERE id = ?', id));

  // Changing only the purchase source is a routing detail, not a change to what was asked
  // for — it must not throw away a certification.
  const material = Object.keys(after).some((k) => k !== 'purchase_source');
  let recert = false;
  tx(() => {
    run(`UPDATE mrn SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
    if (material) recert = resetCertification(mrn, req.user.id, 'the request');
  });
  audit.record({ userId: req.user.id, entity: 'mrn', entityId: id, action: 'update', before, after,
    reason: recert ? 'edited before approval — certification withdrawn' : 'edited before approval' });
  res.json({ ...get('SELECT * FROM mrn WHERE id = ?', id), recertification_required: recert });
}));

const LINE_EDITABLE = ['description', 'unit', 'category'];

router.patch('/mrn/line/:id', requireCap('stores.mrn.edit'), asyncHandler((req, res) => {
  { const ln = get('SELECT mrn_id FROM mrn_lines WHERE id = ?', toInt(req.params.id)); const no = ln && scope.mrnRefusal(req.user, ln.mrn_id); if (no) return res.status(403).json(no); }
  const id = toInt(req.params.id);
  const line = get('SELECT * FROM mrn_lines WHERE id = ?', id);
  if (!line) return res.status(404).json({ error: 'MRN line not found' });
  const g = guardEditable(line.mrn_id);
  if (g.error) return res.status(g.code).json({ error: g.error });

  const sets = []; const params = []; const before = {}; const after = {};
  if (req.body.purchase_source !== undefined) {
    const s = req.body.purchase_source || null;
    if (s && !PURCHASE_SOURCES.includes(s)) return res.status(400).json({ error: 'Invalid purchase_source' });
    sets.push('purchase_source = ?'); params.push(s);
    before.purchase_source = line.purchase_source; after.purchase_source = s;
  }
  if (req.body.supply_route !== undefined) {
    const sr = String(req.body.supply_route || '').trim();
    if (!supplyRoutes.validateRoute(sr)) return res.status(400).json({ error: `Invalid supply_route. Choose: ${supplyRoutes.ROUTES.join(', ')}` });
    if (sr === 'local_purchase') {
      const q = req.body.qty !== undefined ? toNum(req.body.qty, 0) : line.qty;
      const estP = estimatedItemPrice(line.store_item_id);
      const chk = supplyRoutes.checkLocalPurchaseLimit(line.mrn_id, id, q * estP);
      if (!chk.ok) return res.status(403).json({ error: chk.error });
    }
    sets.push('supply_route = ?'); params.push(sr);
    before.supply_route = line.supply_route; after.supply_route = sr;
    if (sr === 'head_office' || sr === 'local_purchase') {
      sets.push('purchase_source = ?'); params.push(sr);
      before.purchase_source = line.purchase_source; after.purchase_source = sr;
    }
  }
  if (req.body.qty !== undefined) {
    const q = toNum(req.body.qty, 0);
    if (!(q > 0)) return res.status(400).json({ error: 'Quantity must be more than 0' });
    // Some of it may already be on the shelf; the request cannot claim less than that.
    const rec = Number(line.qty_received) || 0;
    if (q < rec) return res.status(409).json({ error: `${rec} already received — the quantity cannot go below that` });
    sets.push('qty = ?'); params.push(q);
    before.qty = line.qty; after.qty = q;
  }
  for (const c of LINE_EDITABLE) {
    if (req.body[c] === undefined) continue;
    sets.push(`${c} = ?`); params.push(clean(req.body[c]));
    before[c] = line[c]; after[c] = clean(req.body[c]);
  }
  if (req.body.stock_item_id !== undefined || req.body.mapping_status !== undefined) {
    const resolved = itemLine({ ...line, ...req.body }, line.target_store_location_id);
    sets.push('stock_item_id = ?', 'store_item_id = ?', 'part_number = ?', 'mapping_status = ?', 'available_qty_at_request = ?', 'non_stock_reason = ?');
    params.push(resolved.stock_item_id, resolved.store_item_id, resolved.part_number, resolved.mapping_status, resolved.available_qty_at_request, resolved.non_stock_reason);
    before.stock_item_id = line.stock_item_id; after.stock_item_id = resolved.stock_item_id;
    before.part_number = line.part_number; after.part_number = resolved.part_number;
    before.mapping_status = line.mapping_status; after.mapping_status = resolved.mapping_status;
  }
  if (!sets.length) return res.json(get('SELECT * FROM mrn_lines WHERE id = ?', id));

  const material = Object.keys(after).some((k) => k !== 'purchase_source');
  let recert = false;
  tx(() => {
    run(`UPDATE mrn_lines SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
    if (material) recert = resetCertification(g.mrn, req.user.id, 'an item');
    partLedger.syncReservationForMrnLine(id);
  });
  audit.record({ userId: req.user.id, entity: 'mrn_line', entityId: id, action: 'update', before, after,
    reason: recert ? 'edited before approval — certification withdrawn' : 'edited before approval' });
  res.json({ ...get('SELECT * FROM mrn_lines WHERE id = ?', id), recertification_required: recert });
}));

router.patch('/mrn/line/:id/route', requireCap('stores.mrn.edit'), asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const ln = get('SELECT mrn_id FROM mrn_lines WHERE id = ?', id);
  if (!ln) return res.status(404).json({ error: 'MRN line not found' });
  { const no = scope.mrnRefusal(req.user, ln.mrn_id); if (no) return res.status(403).json(no); }
  try {
    const updated = supplyRoutes.setLineRoute(id, req.body.supply_route, req.user, req.body.reason);
    partLedger.syncReservationForMrnLine(id);
    res.json({ ok: true, line: updated });
  } catch (e) {
    res.status(e.statusCode || 400).json({ error: e.message });
  }
}));

// Remove a line from a request that has not been approved. Anything already received stays —
// deleting the line would orphan a receipt that is physically on the shelf.
router.delete('/mrn/line/:id', requireCap('stores.mrn.edit'), asyncHandler((req, res) => {
  { const ln = get('SELECT mrn_id FROM mrn_lines WHERE id = ?', toInt(req.params.id)); const no = ln && scope.mrnRefusal(req.user, ln.mrn_id); if (no) return res.status(403).json(no); }
  const id = toInt(req.params.id);
  const line = get('SELECT * FROM mrn_lines WHERE id = ?', id);
  if (!line) return res.status(404).json({ error: 'MRN line not found' });
  const g = guardEditable(line.mrn_id);
  if (g.error) return res.status(g.code).json({ error: g.error });
  if ((Number(line.qty_received) || 0) > 0) {
    return res.status(409).json({ error: `${line.qty_received} already received against this item — it cannot be removed` });
  }
  if (get('SELECT COUNT(*) c FROM mrn_lines WHERE mrn_id = ?', line.mrn_id).c <= 1) {
    return res.status(409).json({ error: 'A request needs at least one item — reject the request instead of emptying it' });
  }
  let recert = false;
  tx(() => {
    run('DELETE FROM mrn_lines WHERE id = ?', id);
    recert = resetCertification(g.mrn, req.user.id, 'an item');
    if (line.stock_item_id) partLedger.recomputeReservedForStockItem(line.stock_item_id);
  });
  audit.record({ userId: req.user.id, entity: 'mrn_line', entityId: id, action: 'delete',
    before: { description: line.description, qty: line.qty, mrn_id: line.mrn_id },
    reason: 'removed before approval' });
  res.json({ ok: true, recertification_required: recert });
}));

// Formally cancel an unfulfilled line item (Step 4c)
router.post('/mrn-lines/:id/cancel', requireAuth, chainPipeline.idempotencyGuard('mrn_line_cancel'), asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const line = get('SELECT mrn_id FROM mrn_lines WHERE id = ?', id);
  if (!line) return res.status(404).json({ error: 'MRN line not found' });
  { const no = scope.mrnRefusal(req.user, line.mrn_id); if (no) return res.status(403).json(no); }
  if (!hasCap(req.user, 'stores.mrn.edit', 'stores.mrn.approve') && !isAdmin(req.user)) {
    return res.status(403).json({ error: 'Permission denied: only users who can edit or approve MRNs may cancel line items' });
  }
  try {
    const result = chainPipeline.cancelMrnLine(id, { reason: req.body.reason }, req.user);
    partLedger.syncReservationForMrnLine(id);
    res.json(result);
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
}));

router.post('/mrn/line/:id/cancel', requireAuth, chainPipeline.idempotencyGuard('mrn_line_cancel'), asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const line = get('SELECT mrn_id FROM mrn_lines WHERE id = ?', id);
  if (!line) return res.status(404).json({ error: 'MRN line not found' });
  { const no = scope.mrnRefusal(req.user, line.mrn_id); if (no) return res.status(403).json(no); }
  if (!hasCap(req.user, 'stores.mrn.edit', 'stores.mrn.approve') && !isAdmin(req.user)) {
    return res.status(403).json({ error: 'Permission denied: only users who can edit or approve MRNs may cancel line items' });
  }
  try {
    const result = chainPipeline.cancelMrnLine(id, { reason: req.body.reason }, req.user);
    partLedger.syncReservationForMrnLine(id);
    res.json(result);
  } catch (err) {
    res.status(err.status || 400).json({ error: err.message });
  }
}));

// ---- MRN Line Evidence Photos (Step 5) -------------------------------------
router.get(['/mrn-lines/:id/photos', '/mrn/line/:id/photos'], requireAuth, asyncHandler((req, res) => {
  const lineId = toInt(req.params.id);
  const line = get('SELECT id, mrn_id FROM mrn_lines WHERE id = ?', lineId);
  if (!line) return res.status(404).json({ error: 'MRN line not found' });
  const no = lineRefusal(req.user, line.id);
  if (no) return res.status(403).json(no);
  const photos = evidencePhotos.listPhotos('mrn_line', line.id);
  res.json(photos);
}));

router.post(['/mrn-lines/:id/photos', '/mrn/line/:id/photos'], requireAuth, asyncHandler((req, res) => {
  const lineId = toInt(req.params.id);
  const line = get('SELECT id, mrn_id FROM mrn_lines WHERE id = ?', lineId);
  if (!line) return res.status(404).json({ error: 'MRN line not found' });
  const no = lineRefusal(req.user, line.id);
  if (no) return res.status(403).json(no);

  const b = req.body || {};
  const photo = evidencePhotos.savePhoto({
    entityType: 'mrn_line',
    entityId: line.id,
    dataUrl: b.dataUrl || b.photo || b.image,
    filename: b.filename || b.file_name,
    kind: b.kind || 'worn_part',
    caption: b.caption,
    userId: req.user ? req.user.id : null,
  });

  audit.record({
    userId: req.user.id,
    entity: 'mrn_line',
    entityId: line.id,
    action: 'add_evidence_photo',
    after: { photo_id: photo.id, kind: photo.kind, file_name: photo.file_name },
  });

  res.status(201).json(photo);
}));

router.delete(['/mrn-lines/:id/photos/:photoId', '/mrn/line/:id/photos/:photoId'], requireAuth, asyncHandler((req, res) => {
  const lineId = toInt(req.params.id);
  const photoId = toInt(req.params.photoId);
  const line = get('SELECT id, mrn_id FROM mrn_lines WHERE id = ?', lineId);
  if (!line) return res.status(404).json({ error: 'MRN line not found' });
  const no = lineRefusal(req.user, line.id);
  if (no) return res.status(403).json(no);

  const photo = evidencePhotos.getPhoto(photoId);
  if (!photo || photo.entity_type !== 'mrn_line' || photo.entity_id !== lineId) {
    return res.status(404).json({ error: 'Evidence photo not found on this line' });
  }

  const canDelete = req.user.is_admin || photo.uploaded_by === req.user.id || hasCap(req.user, 'stores.mrn.edit', 'stores.mrn.approve');
  if (!canDelete) {
    return res.status(403).json({ error: 'Permission denied: cannot delete another user’s evidence photo' });
  }

  evidencePhotos.deletePhoto(photo.id, req.user.id);
  audit.record({
    userId: req.user.id,
    entity: 'mrn_line',
    entityId: line.id,
    action: 'delete_evidence_photo',
    before: { photo_id: photo.id, file_name: photo.file_name },
  });

  res.json({ ok: true, id: photo.id });
}));

// Printable pending-purchases list, grouped by source.
router.get('/pending/print.html', asyncHandler((req, res) => {
  const rows = pendingRows({ ...req.query, limit: 5000 }, req.user);
  const esc = (v) => String(v == null ? '' : v).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  const d = (v) => (v ? String(v).slice(0, 10) : '');
  const label = { head_office: 'Head Office', local_purchase: 'Local Purchase' };
  const groups = { head_office: [], local_purchase: [], unsourced: [] };
  for (const r of rows) (groups[r.source] || groups.unsourced).push(r);
  const section = (title, list) => !list.length ? '' : `
    <h2>${esc(title)} — ${list.length} item(s)</h2>
    <table><thead><tr><th>MRN</th><th>Req Date</th><th>Vehicle</th><th>Item</th><th class="num">Ordered</th><th class="num">Received</th><th>Received date</th><th class="num">Pending</th><th>Status</th><th>Supplier</th></tr></thead>
    <tbody>${list.map((r) => `<tr><td>${esc(r.mrn_no)}</td><td>${d(r.req_date)}</td><td>${esc(r.asset_code || '')}</td><td>${esc(r.description)}</td><td class="num">${r.ordered}</td><td class="num">${r.received}</td><td>${esc(exportReceived(r))}</td><td class="num"><b>${r.pending}</b></td><td>${r.status === 'partial' ? 'Partial' : 'Not received'}</td><td>${esc(r.supplier || '')}</td></tr>`).join('')}</tbody></table>`;
  const which = req.query.source && label[req.query.source] ? label[req.query.source] : 'All Sources';
  const html = `<!doctype html><html><head><meta charset="utf-8"><title>Pending Purchases — ${esc(which)}</title>
<style>body{font-family:system-ui,Arial,sans-serif;margin:22px;color:#111}h1{font-size:19px;margin:0 0 2px}h2{font-size:14px;margin:18px 0 6px;border-bottom:2px solid #333;padding-bottom:3px}
.meta{color:#555;font-size:12px;margin-bottom:8px}table{width:100%;border-collapse:collapse;font-size:12px;margin-bottom:8px}th,td{border:1px solid #bbb;padding:4px 7px;text-align:left}th{background:#eee}td.num,th.num{text-align:right}
button{padding:8px 14px;font-size:14px;cursor:pointer;margin-bottom:10px}@media print{.noprint{display:none}}</style></head>
<body><button class="noprint" data-print>Print / Save PDF</button><script src="/js/dom-actions.js"></script>
<h1>Pending Purchases — ${esc(which)}</h1>
<div class="meta">Edward &amp; Christie · items requested but not fully received (partial + not received) · ${rows.length} item(s)</div>
${req.query.source ? section(which, groups[req.query.source] || []) : section('Head Office', groups.head_office) + section('Local Purchase', groups.local_purchase) + section('Not Sourced Yet', groups.unsourced)}
</body></html>`;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}));

/**
 * May this user take THIS request line into stores? Only tyre and battery lines are asked about;
 * everything else is governed by `stores` as before, so a tightened tyre cell can never stop a
 * storekeeper receiving an ordinary part. A line that is not a tyre or a battery — or a receipt
 * with no request line behind it at all — is always allowed through here.
 */
function tbGrnAllowed(user, mrnLineId) {
  if (!mrnLineId) return true;
  if (!user || !user.roles) return false;
  if (user.roles.includes('admin')) return true;
  const line = get('SELECT category FROM mrn_lines WHERE id = ?', mrnLineId);
  const cat = String((line && line.category) || '').toLowerCase();
  if (!/tyre|batter/.test(cat)) return true;
  return permissions.meets(permissions.levelFor(user, 'tb_grn'), 'edit');
}

function resolveGrnLink({ mrnLineId, stockItemId, storeItemId }) {
  let skId = toInt(stockItemId) || null;
  let siId = toInt(storeItemId) || null;
  let partNumber = null;
  let mappingStatus = 'PENDING_MAPPING';

  if (mrnLineId) {
    const ml = get('SELECT stock_item_id, store_item_id, part_number, mapping_status FROM mrn_lines WHERE id = ?', mrnLineId);
    if (ml) {
      if (!skId && ml.stock_item_id) skId = ml.stock_item_id;
      if (!siId && ml.store_item_id) siId = ml.store_item_id;
      if (ml.part_number) partNumber = ml.part_number;
      if (ml.mapping_status) mappingStatus = ml.mapping_status;
    }
  }
  if (!skId && siId) {
    const si = get('SELECT stock_item_id FROM store_items WHERE id = ?', siId);
    if (si && si.stock_item_id) skId = si.stock_item_id;
  }
  if (skId && mappingStatus !== 'NON_STOCK') {
    const sk = get('SELECT id, part_number, part_number_norm, source_table, source_id FROM stock_items WHERE id = ?', skId);
    if (sk) {
      if (!siId && sk.source_table === 'store_items') siId = sk.source_id;
      if (sk.part_number && sk.part_number_norm) {
        partNumber = sk.part_number;
        mappingStatus = 'MAPPED';
      }
    }
  }
  return { stock_item_id: skId, store_item_id: siId, part_number: partNumber, mapping_status: mappingStatus };
}

router.post('/grn', requireCap('stores.grn.receive'), grnCreateValidation, atomic('grn_receive', (req, res) => {
  const b = req.body;
  require_(b, ['qty']);
  const source = b.purchase_source;
  if (source && !PURCHASE_SOURCES.includes(source)) {
    return res.status(400).json({ error: 'Invalid purchase_source' });
  }
  // TAKING A TYRE OR A BATTERY IN IS ITS OWN PERMISSION. They are high-value and traceable, and
  // the owner asked for receiving to be grantable apart from the rest of stores — so the line's
  // own category decides which board cell applies. Everything else on a request is unaffected,
  // which is why this is checked HERE rather than by gating the whole route.
  if (!tbGrnAllowed(req.user, toInt(b.mrn_line_id))) {
    return res.status(403).json({
      error: 'Your role may not take tyres or batteries into stores — ask an admin for "T&B · Receive (GRN)"',
    });
  }
  { // Step 2c: goods are received against your own workshops' requests.
    const no = (toInt(b.mrn_line_id) && lineRefusal(req.user, toInt(b.mrn_line_id))) || (toInt(b.mrn_id) && scope.mrnRefusal(req.user, toInt(b.mrn_id)));
    if (no) return res.status(403).json(no);
  }

  let chainNo = b.chain_no ? String(b.chain_no).trim() : null;
  const mrnId = toInt(b.mrn_id);
  const mrnLineId = toInt(b.mrn_line_id);
  if (!chainNo && mrnId) {
    const mrn = get('SELECT chain_no FROM mrn WHERE id = ?', mrnId);
    if (mrn && mrn.chain_no) chainNo = mrn.chain_no;
  }
  if (!chainNo && mrnLineId) {
    const ml = get('SELECT m.chain_no FROM mrn_lines ml JOIN mrn m ON m.id = ml.mrn_id WHERE ml.id = ?', mrnLineId);
    if (ml && ml.chain_no) chainNo = ml.chain_no;
  }

  const physStoreId = resolveGrnPhysicalStoreId({
    physicalStoreId: b.physical_store_id,
    storeLocationId: b.store_location_id,
    mrnId,
    mrnLineId,
    purchaseSource: source,
    directDelivery: b.direct_delivery
  });
  const legStoreId = storeLocations.resolveLegacyStoreId(physStoreId) || 1;
  const grnStoreScope = require('../lib/context').storeScopeFor(req.user);
  if (physStoreId) {
    grnStoreScope.assertAccess(physStoreId, 'receive');
  }

  const grnLink = resolveGrnLink({ mrnLineId, stockItemId: b.stock_item_id, storeItemId: b.store_item_id });

  const result = tx(() => {
    const info = run(
      `INSERT INTO grn (status, grn_no, grn_date, mrn_id, mrn_line_id, store_item_id, stock_item_id, part_number, mapping_status, description, qty, unit_price, supplier, invoice_no, invoice_date, delivery_date, purchase_source, purchase_source_norm, chain_no, store_id, physical_store_id)
       VALUES ('pending_approval', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      b.grn_no || null, b.grn_date || null, mrnId, mrnLineId, grnLink.store_item_id, grnLink.stock_item_id, grnLink.part_number, grnLink.mapping_status, b.description || null,
      toNum(b.qty, 0), b.unit_price === undefined || b.unit_price === '' ? null : toNum(b.unit_price),
      b.supplier || null, b.invoice_no || null, b.invoice_date || null,
      b.delivery_date || new Date().toISOString().slice(0, 10), source || null, purchaseSourceNorm(source),
      chainNo, legStoreId, physStoreId
    );
    if (grnLink.mapping_status === 'MAPPED' && grnLink.stock_item_id && grnLink.part_number && toNum(b.qty, 0) > 0) {
      partLedger.postStockTransaction({
        stockItemId: grnLink.stock_item_id,
        storeId: physStoreId,
        txnType: 'GRN_IN',
        qtyDelta: toNum(b.qty, 0),
        unitCost: b.unit_price === undefined || b.unit_price === '' ? null : toNum(b.unit_price),
        refType: 'grn',
        refId: info.lastInsertRowid,
        refNo: b.grn_no || `GRN-${info.lastInsertRowid}`,
        notes: [b.supplier ? `Supplier: ${b.supplier}` : null, b.invoice_no ? `Inv: ${b.invoice_no}` : null].filter(Boolean).join(' · ') || 'Goods Received (GRN)',
        actor: req.user,
      });
    }
    if (mrnLineId) {
      run('UPDATE mrn_lines SET qty_received = qty_received + ? WHERE id = ?', toNum(b.qty, 0), mrnLineId);
      const line = get('SELECT mrn_id FROM mrn_lines WHERE id = ?', mrnLineId);
      if (line) {
        const mrnCur = get('SELECT status FROM mrn WHERE id = ?', line.mrn_id);
        if (mrnCur && mrnCur.status !== 'closed') {
          const open = get('SELECT COUNT(*) c FROM mrn_lines WHERE mrn_id = ? AND qty_received < qty AND COALESCE(is_cancelled, 0) = 0', line.mrn_id);
          const any = get('SELECT COUNT(*) c FROM mrn_lines WHERE mrn_id = ? AND qty_received > 0', line.mrn_id);
          const status = open.c === 0 ? 'received' : (any.c > 0 ? 'partially_received' : 'open');
          run('UPDATE mrn SET status = ? WHERE id = ?', status, line.mrn_id);
        }
      }

      // Check for short delivery on receipt
      const recQty = toNum(b.qty, 0);
      const expQty = b.qty_expected ? toNum(b.qty_expected, 0) : 0;
      const shortQty = b.qty_short ? toNum(b.qty_short, 0) : (expQty > recQty ? expQty - recQty : 0);
      if (shortQty > 0) {
        chainPipeline.recordDeliveryDiscrepancy({
          chain_no: chainNo,
          mrn_id: mrnId,
          mrn_line_id: mrnLineId,
          grn_id: info.lastInsertRowid,
          item_description: b.description,
          qty_expected: expQty || (recQty + shortQty),
          qty_received: recQty,
          reason: b.discrepancy_reason || b.reason || 'Short delivery on receipt',
        }, req.user);
      }
    }
    // Save any attached invoice / delivery note / supporting documents
    if (Array.isArray(b.attachments) && b.attachments.length) {
      evidencePhotos.saveBatchGrnAttachments({
        grnIds: [info.lastInsertRowid],
        attachments: b.attachments,
        defaultKind: 'invoice',
        userId: req.user ? req.user.id : null
      });
    }
    // Stores plan, Part 3: on the shelf now, not at the next rebuild.
    stock.sync({ grn: [info.lastInsertRowid] });
    if (b.unit_price !== undefined && b.unit_price !== '' && b.unit_price !== null) {
      cascadeGrnPrice(info.lastInsertRowid, b.unit_price);
    }
    return info.lastInsertRowid;
  });
  audit.record({ userId: req.user.id, entity: 'grn', entityId: result, action: 'create', after: { chain_no: chainNo, physical_store_id: physStoreId, store_id: legStoreId, attachments_count: Array.isArray(b.attachments) ? b.attachments.length : 0 } });
  res.status(201).json(get('SELECT * FROM grn WHERE id = ?', result));
}));

// Printable Goods Received Note (Doc. No. EC1.ST.FO.2:5:21.12 layout).
router.get('/grn/:id/print.html', guardReceipt, asyncHandler((req, res) => {
  const html = renderGrnDocumentHtml(req.params.id, { forPdf: false });
  if (!html) return res.status(404).send('GRN not found');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}));

router.get('/grn/:id/download.pdf', guardReceipt, asyncHandler(async (req, res) => {
  const html = renderGrnDocumentHtml(req.params.id, { forPdf: true });
  if (!html) return res.status(404).send('GRN not found');
  await sendPdf(res, `GRN-${req.params.id}.pdf`, html);
}));

router.get('/grn/:id', guardReceipt, asyncHandler((req, res, next) => {
  const id = toInt(req.params.id);
  if (!id) return next();
  const g = get(`SELECT g.*, m.mrn_no, m.req_date AS mrn_req_date, a.code AS asset_code,
                        COALESCE(g.status, gv.status, 'pending_approval') AS grn_status
                 FROM grn g
                 LEFT JOIN grn_vouchers gv ON gv.id = g.voucher_id
                 LEFT JOIN mrn m ON m.id = g.mrn_id
                 LEFT JOIN assets a ON a.id = m.asset_id
                 WHERE g.id = ?`, id);
  if (!g) return res.status(404).json({ error: 'GRN record not found' });
  let voucher = null;
  let lines = [g];
  let approvals = [];
  if (g.voucher_id) {
    voucher = get('SELECT * FROM grn_vouchers WHERE id = ?', g.voucher_id);
    if (voucher) {
      lines = all('SELECT g.*, m.mrn_no FROM grn g LEFT JOIN mrn m ON m.id = g.mrn_id WHERE g.voucher_id = ? OR g.grn_no = ? ORDER BY g.id', voucher.id, voucher.grn_no);
      approvals = all(`SELECT a.*, u.username FROM grn_approvals a LEFT JOIN users u ON u.id = a.approver_id WHERE a.voucher_id = ? ORDER BY a.id`, voucher.id);
    }
  }
  if (!voucher) {
    voucher = {
      id: g.voucher_id || g.id,
      grn_no: g.grn_no,
      received_date: g.delivery_date || g.grn_date,
      supplier: g.supplier,
      invoice_no: g.invoice_no,
      status: g.grn_status || 'pending_approval',
      prepared_by: g.supplier || 'Storekeeper',
      approved_by: g.approved_by,
      approved_sig: g.approved_sig,
      approved_at: g.approved_at,
      rejection_reason: g.rejection_reason
    };
  }
  const grnIds = lines.map((l) => l.id);
  const seenPaths = new Set();
  const allAttachments = [];
  for (const l of lines) {
    const lPhotos = evidencePhotos.listPhotos('grn', l.id);
    l.photos = lPhotos;
    l.attachments = lPhotos;
    for (const p of lPhotos) {
      const key = p.file_path || p.url || String(p.id);
      if (!seenPaths.has(key)) {
        seenPaths.add(key);
        allAttachments.push(p);
      }
    }
  }
  g.photos = allAttachments;
  g.attachments = allAttachments;
  res.json({ grn: g, voucher, lines, approvals, photos: allAttachments, attachments: allAttachments });
}));

// ---- GRN Receipt Evidence Photos (Step 5) ----------------------------------
router.get('/grn/:id/photos', requireAuth, asyncHandler((req, res) => {
  const grnId = toInt(req.params.id);
  const grn = get('SELECT id FROM grn WHERE id = ?', grnId);
  if (!grn) return res.status(404).json({ error: 'GRN record not found' });
  const no = receiptRefusal(req.user, grn.id);
  if (no) return res.status(403).json(no);
  const photos = evidencePhotos.listPhotos('grn', grn.id);
  res.json(photos);
}));

router.post('/grn/:id/photos', requireAuth, asyncHandler((req, res) => {
  const grnId = toInt(req.params.id);
  const grn = get('SELECT id FROM grn WHERE id = ?', grnId);
  if (!grn) return res.status(404).json({ error: 'GRN record not found' });
  const no = receiptRefusal(req.user, grn.id);
  if (no) return res.status(403).json(no);

  const b = req.body || {};
  const photo = evidencePhotos.savePhoto({
    entityType: 'grn',
    entityId: grn.id,
    dataUrl: b.dataUrl || b.photo || b.image || b.file,
    filename: b.filename || b.file_name,
    mimeType: b.mimeType || b.mime_type || '',
    kind: b.kind || 'invoice',
    caption: b.caption || b.note,
    userId: req.user ? req.user.id : null,
  });

  audit.record({
    userId: req.user.id,
    entity: 'grn',
    entityId: grn.id,
    action: 'add_evidence_photo',
    after: { photo_id: photo.id, kind: photo.kind, file_name: photo.file_name },
  });

  res.status(201).json(photo);
}));

router.delete('/grn/:id/photos/:photoId', requireAuth, asyncHandler((req, res) => {
  const grnId = toInt(req.params.id);
  const photoId = toInt(req.params.photoId);
  const grn = get('SELECT id FROM grn WHERE id = ?', grnId);
  if (!grn) return res.status(404).json({ error: 'GRN record not found' });
  const no = receiptRefusal(req.user, grn.id);
  if (no) return res.status(403).json(no);

  const photo = evidencePhotos.getPhoto(photoId);
  if (!photo || photo.entity_type !== 'grn' || photo.entity_id !== grnId) {
    return res.status(404).json({ error: 'Attachment not found on this receipt' });
  }

  const canDelete = req.user.is_admin || photo.uploaded_by === req.user.id || hasCap(req.user, 'stores.grn.receive', 'stores.grn.edit');
  if (!canDelete) {
    return res.status(403).json({ error: 'Permission denied: cannot delete another user’s evidence photo' });
  }

  evidencePhotos.deletePhoto(photo.id, req.user.id);
  audit.record({
    userId: req.user.id,
    entity: 'grn',
    entityId: grn.id,
    action: 'delete_evidence_photo',
    before: { photo_id: photo.id, file_name: photo.file_name },
  });

  res.json({ ok: true, id: photo.id });
}));

// ---- Raw Evidence Photo Binary Stream (Step 5) ------------------------------
router.get('/evidence-photos/:photoId/raw', requireAuth, asyncHandler((req, res) => {
  const photoId = toInt(req.params.photoId);
  const photo = evidencePhotos.getPhoto(photoId);
  if (!photo) return res.status(404).json({ error: 'Evidence photo not found' });

  // Workshop scoping authorization
  if (photo.entity_type === 'mrn_line') {
    const no = lineRefusal(req.user, photo.entity_id);
    if (no) return res.status(403).json(no);
  } else if (photo.entity_type === 'grn') {
    const no = receiptRefusal(req.user, photo.entity_id);
    if (no) return res.status(403).json(no);
  }

  if (!photo.absPath || !fs.existsSync(photo.absPath)) {
    return res.status(404).json({ error: 'Evidence photo file is missing on storage' });
  }

  const stat = fs.statSync(photo.absPath);
  const safeName = String(photo.file_name || 'document').replace(/[^a-zA-Z0-9._-]/g, '_');
  const disp = req.query.download === '1' ? 'attachment' : 'inline';
  res.setHeader('Content-Type', photo.mime_type || 'application/octet-stream');
  res.setHeader('Content-Disposition', `${disp}; filename="${safeName}"`);
  res.setHeader('Content-Length', stat.size);
  res.setHeader('Cache-Control', 'private, max-age=86400');
  const stream = fs.createReadStream(photo.absPath);
  stream.on('error', () => {
    if (!res.headersSent) res.status(404).json({ error: 'Evidence photo could not be read from storage' });
    else res.end();
  });
  stream.pipe(res);
}));

// ---- GRN Vouchers (Grouping Delivery Items) ------------------------------
router.get('/grn-vouchers', asyncHandler((req, res) => {
  const clauses = [];
  const params = [];
  if (req.query.q && String(req.query.q).trim()) {
    const like = '%' + String(req.query.q).trim() + '%';
    clauses.push('(v.grn_no LIKE ? OR v.supplier LIKE ? OR v.po_no LIKE ? OR v.invoice_no LIKE ? OR v.delivery_note_no LIKE ?)');
    params.push(like, like, like, like, like);
  }
  if (req.query.physical_store_id) {
    clauses.push('(v.physical_store_id = ? OR EXISTS (SELECT 1 FROM grn g WHERE (g.voucher_id = v.id OR g.grn_no = v.grn_no) AND g.physical_store_id = ?))');
    params.push(toInt(req.query.physical_store_id), toInt(req.query.physical_store_id));
  }
  // Step 2c: a voucher with at least one of your own workshops' receipts on it.
  { const own = ownWs(req.user, GRN_WS); if (own) clauses.push(`EXISTS (SELECT 1 ${VOUCHER_LINES}${own})`); }
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  res.json(all(
    `SELECT v.*,
            sl.name AS physical_store_name, sl.code AS physical_store_code,
            (SELECT COUNT(*) FROM grn g WHERE g.voucher_id = v.id OR g.grn_no = v.grn_no) AS item_count,
            (SELECT SUM(g.qty * COALESCE(g.unit_price, 0)) FROM grn g WHERE g.voucher_id = v.id OR g.grn_no = v.grn_no) AS total_value,
            (SELECT COUNT(DISTINCT p.file_path) FROM line_evidence_photos p JOIN grn g ON p.entity_type = 'grn' AND p.entity_id = g.id WHERE g.voucher_id = v.id OR g.grn_no = v.grn_no) AS attachment_count
       FROM grn_vouchers v
       LEFT JOIN store_locations sl ON sl.id = v.physical_store_id
       ${where}
      ORDER BY v.id DESC LIMIT ${toInt(req.query.limit, 200)}`, ...params));
}));

router.get('/grn-vouchers/:id', guardVoucher, asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const voucher = get(`
    SELECT v.*, sl.name AS physical_store_name, sl.code AS physical_store_code
      FROM grn_vouchers v
      LEFT JOIN store_locations sl ON sl.id = v.physical_store_id
     WHERE v.id = ? OR v.grn_no = ?
  `, id, req.params.id);
  if (!voucher) return res.status(404).json({ error: 'GRN Voucher not found' });
  const lines = all(`
    SELECT g.*, m.mrn_no, sl.name AS physical_store_name, sl.code AS physical_store_code
      FROM grn g
      LEFT JOIN mrn m ON m.id = g.mrn_id
      LEFT JOIN store_locations sl ON sl.id = g.physical_store_id
     WHERE g.voucher_id = ? OR g.grn_no = ?
     ORDER BY g.id
  `, voucher.id, voucher.grn_no);
  const approvals = all(
    `SELECT a.*, u.username FROM grn_approvals a
     LEFT JOIN users u ON u.id = a.approver_id
     WHERE a.voucher_id = ? ORDER BY a.id`, voucher.id);
  const seenVoucherPaths = new Set();
  const voucherAttachments = [];
  for (const l of lines) {
    const lPhotos = evidencePhotos.listPhotos('grn', l.id);
    l.photos = lPhotos;
    l.attachments = lPhotos;
    for (const p of lPhotos) {
      const key = p.file_path || p.url || String(p.id);
      if (!seenVoucherPaths.has(key)) {
        seenVoucherPaths.add(key);
        voucherAttachments.push(p);
      }
    }
  }
  voucher.attachments = voucherAttachments;
  res.json({ voucher, lines, approvals, attachments: voucherAttachments });
}));

router.post('/grn-vouchers', requireCap('stores.grn.receive'), atomic('grn_voucher_create', (req, res) => {
  const b = req.body || {};
  let grnNo = clean(b.grn_no);
  if (!grnNo) grnNo = 'GRN-' + nextGrnVoucherNo();
  const receivedDate = /^\d{4}-\d{2}-\d{2}$/.test(String(b.received_date || ''))
    ? b.received_date
    : new Date().toISOString().slice(0, 10);

  const supplier = clean(b.supplier);
  const projectSite = clean(b.project_site) || 'Central Workshop — Badalgama';
  const poNo = clean(b.po_no);
  const invoiceNo = clean(b.invoice_no);
  const deliveryNoteNo = clean(b.delivery_note_no);
  const binCardPage = clean(b.bin_card_page);
  const s = signer(req.user.id);
  const preparedBy = clean(b.prepared_by) || s.name;
  const preparedSig = clean(b.prepared_sig) || s.sig || null;
  const preparedDesig = clean(b.prepared_designation) || 'Receiving Storekeeper';

  const grnIds = Array.isArray(b.grn_ids) ? b.grn_ids.map(toInt).filter(Boolean) : [];
  const lines = Array.isArray(b.lines) ? b.lines : [];
  // Step 2c: only your own workshops' request lines and receipts go on your voucher.
  for (const l of lines) {
    const no = (toInt(l && l.mrn_line_id) && lineRefusal(req.user, toInt(l.mrn_line_id))) || (toInt(l && l.mrn_id) && scope.mrnRefusal(req.user, toInt(l.mrn_id)));
    if (no) return res.status(403).json(no);
  }
  for (const gid of grnIds) { const no = receiptRefusal(req.user, gid); if (no) return res.status(403).json(no); }

  // Inherit or resolve chain_no
  let chainNo = clean(b.chain_no);
  if (!chainNo) {
    for (const l of lines) {
      if (l.mrn_id) {
        const m = get('SELECT chain_no FROM mrn WHERE id = ?', toInt(l.mrn_id));
        if (m && m.chain_no) { chainNo = m.chain_no; break; }
      }
      if (l.mrn_line_id) {
        const ml = get('SELECT m.chain_no FROM mrn_lines ml JOIN mrn m ON m.id = ml.mrn_id WHERE ml.id = ?', toInt(l.mrn_line_id));
        if (ml && ml.chain_no) { chainNo = ml.chain_no; break; }
      }
    }
  }

  const voucherPhysStoreId = b.physical_store_id != null && b.physical_store_id !== ''
    ? toInt(b.physical_store_id)
    : (b.store_location_id != null && b.store_location_id !== '' ? toInt(b.store_location_id) : null);

  const { voucherId, createdIds } = tx(() => {
    let determinedVoucherStore = voucherPhysStoreId;
    if (!determinedVoucherStore && lines.length) {
      determinedVoucherStore = resolveGrnPhysicalStoreId({
        physicalStoreId: lines[0].physical_store_id,
        storeLocationId: lines[0].store_location_id,
        mrnId: toInt(lines[0].mrn_id),
        mrnLineId: toInt(lines[0].mrn_line_id),
        purchaseSource: lines[0].purchase_source || b.purchase_source,
        directDelivery: lines[0].direct_delivery || b.direct_delivery
      });
    }
    if (!determinedVoucherStore) {
      determinedVoucherStore = resolveGrnPhysicalStoreId({
        purchaseSource: b.purchase_source,
        directDelivery: b.direct_delivery
      });
    }

    const info = run(
      `INSERT INTO grn_vouchers (grn_no, received_date, supplier, project_site, po_no, invoice_no, delivery_note_no, bin_card_page,
                                 prepared_by, prepared_sig, prepared_at, prepared_designation, status, chain_no, physical_store_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), ?, 'pending_approval', ?, ?)`,
      grnNo, receivedDate, supplier, projectSite, poNo, invoiceNo, deliveryNoteNo, binCardPage,
      preparedBy, preparedSig, preparedDesig, chainNo, determinedVoucherStore
    );
    const vid = info.lastInsertRowid;

    run(
      `INSERT INTO grn_approvals (voucher_id, stage, role, approver_id, signed_name, signature, decision, reason)
       VALUES (?, 'prepare', 'storekeeper', ?, ?, ?, 'approved', ?)`,
      vid, req.user.id, preparedBy, preparedSig, 'Goods received, counted and inspected'
    );

    const newIds = [];
    if (lines.length) {
      for (const line of lines) {
        const desc = clean(line.description);
        const qty = toNum(line.qty, 0);
        if (!desc || qty <= 0) continue;
        const price = line.unit_price === undefined || line.unit_price === '' || line.unit_price === null ? null : toNum(line.unit_price);
        const source = line.purchase_source || b.purchase_source;
        const mrnLineId = toInt(line.mrn_line_id);
        const mrnId = toInt(line.mrn_id);
        const storeItemId = toInt(line.store_item_id);
        const unit = clean(line.unit) || 'nos';

        const linePhysStoreId = resolveGrnPhysicalStoreId({
          physicalStoreId: line.physical_store_id || determinedVoucherStore,
          storeLocationId: line.store_location_id,
          mrnId,
          mrnLineId,
          purchaseSource: source,
          directDelivery: line.direct_delivery || b.direct_delivery
        });
        const lineStoreId = storeLocations.resolveLegacyStoreId(linePhysStoreId) || 1;
        const vLink = resolveGrnLink({ mrnLineId, stockItemId: line.stock_item_id, storeItemId });

        const res = run(
          `INSERT INTO grn (voucher_id, status, grn_no, grn_date, mrn_id, mrn_line_id, store_item_id, stock_item_id, part_number, mapping_status, description,
                            qty, unit, unit_price, supplier, invoice_no, invoice_date, delivery_date,
                            po_no, delivery_note_no, bin_card_page, prepared_by, prepared_sig, prepared_at,
                            purchase_source, purchase_source_norm, project_site, chain_no, store_id, physical_store_id)
           VALUES (?, 'pending_approval', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), ?, ?, ?, ?, ?, ?)`,
          vid, grnNo, receivedDate, mrnId || null, mrnLineId || null, vLink.store_item_id || null, vLink.stock_item_id || null, vLink.part_number || null, vLink.mapping_status, desc,
          qty, unit, price, supplier, invoiceNo, b.invoice_date || null, receivedDate,
          poNo, deliveryNoteNo, binCardPage, preparedBy, preparedSig,
          source || null, purchaseSourceNorm(source), projectSite, chainNo,
          lineStoreId, linePhysStoreId
        );
        newIds.push(res.lastInsertRowid);
        if (vLink.mapping_status === 'MAPPED' && vLink.stock_item_id && vLink.part_number && qty > 0) {
          partLedger.postStockTransaction({
            stockItemId: vLink.stock_item_id,
            storeId: linePhysStoreId,
            txnType: 'GRN_IN',
            qtyDelta: qty,
            unitCost: price,
            refType: 'grn',
            refId: res.lastInsertRowid,
            refNo: grnNo || `GRN-${res.lastInsertRowid}`,
            notes: [supplier ? `Supplier: ${supplier}` : null, invoiceNo ? `Inv: ${invoiceNo}` : null].filter(Boolean).join(' · ') || 'Goods Received Voucher (GRN)',
            actor: req.user,
          });
        }

        if (mrnLineId) {
          run('UPDATE mrn_lines SET qty_received = qty_received + ? WHERE id = ?', qty, mrnLineId);
          const lrec = get('SELECT mrn_id FROM mrn_lines WHERE id = ?', mrnLineId);
          if (lrec) {
            const mrnCur = get('SELECT status FROM mrn WHERE id = ?', lrec.mrn_id);
            if (mrnCur && mrnCur.status !== 'closed') {
              const open = get('SELECT COUNT(*) c FROM mrn_lines WHERE mrn_id = ? AND qty_received < qty AND COALESCE(is_cancelled, 0) = 0', lrec.mrn_id);
              const any = get('SELECT COUNT(*) c FROM mrn_lines WHERE mrn_id = ? AND qty_received > 0', lrec.mrn_id);
              const status = open.c === 0 ? 'received' : (any.c > 0 ? 'partially_received' : 'open');
              run('UPDATE mrn SET status = ? WHERE id = ?', status, lrec.mrn_id);
            }
          }

          // Discrepancy / shortage check
          const expQty = line.qty_expected ? toNum(line.qty_expected, 0) : 0;
          const shortQty = line.qty_short ? toNum(line.qty_short, 0) : (expQty > qty ? expQty - qty : 0);
          if (shortQty > 0) {
            chainPipeline.recordDeliveryDiscrepancy({
              chain_no: chainNo,
              mrn_id: mrnId,
              mrn_line_id: mrnLineId,
              grn_id: res.lastInsertRowid,
              item_description: desc,
              qty_expected: expQty || (qty + shortQty),
              qty_received: qty,
              reason: line.discrepancy_reason || line.reason || 'Short delivery on voucher receipt',
            }, req.user);
          }
        }
      }
    }

    if (grnIds.length) {
      run(
        `UPDATE grn SET voucher_id = ?, grn_no = ?, bin_card_page = COALESCE(?, bin_card_page),
                        supplier = COALESCE(?, supplier), po_no = COALESCE(?, po_no),
                        delivery_note_no = COALESCE(?, delivery_note_no),
                        prepared_by = COALESCE(?, prepared_by), status = 'pending_approval'
         WHERE id IN (${grnIds.map(() => '?').join(',')})`,
        vid, grnNo, binCardPage, supplier, poNo, deliveryNoteNo, preparedBy, ...grnIds
      );
      if (chainNo) {
        run(`UPDATE grn SET chain_no = ? WHERE id IN (${grnIds.map(() => '?').join(',')}) AND (chain_no IS NULL OR chain_no = '')`, chainNo, ...grnIds);
      }
    }

    const allAffected = newIds.concat(grnIds);
    if (allAffected.length && Array.isArray(b.attachments) && b.attachments.length) {
      evidencePhotos.saveBatchGrnAttachments({
        grnIds: allAffected,
        attachments: b.attachments,
        defaultKind: 'invoice',
        userId: req.user ? req.user.id : null
      });
    }
    if (allAffected.length) {
      stock.sync({ grn: allAffected });
      for (const gid of allAffected) {
        const row = get('SELECT unit_price FROM grn WHERE id = ?', gid);
        if (row && row.unit_price != null && row.unit_price > 0) {
          cascadeGrnPrice(gid, row.unit_price);
        }
      }
    }
    return { voucherId: vid, createdIds: newIds };
  });

  audit.record({ userId: req.user.id, entity: 'grn_vouchers', entityId: voucherId, action: 'create', after: { grn_no: grnNo, chain_no: chainNo, grn_ids: grnIds, lines_created: createdIds.length, status: 'pending_approval' } });
  emitter.emit('stock_updated', { grn_no: grnNo, chain_no: chainNo, action: 'create', status: 'pending_approval' });
  res.status(201).json({ id: voucherId, grn_no: grnNo, chain_no: chainNo, linked_items: grnIds.length + createdIds.length, status: 'pending_approval' });
}));

// GRN Approval Endpoint
router.post('/grn-vouchers/:id/approve', requireCap('stores.grn.approve'), guardVoucher, asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const v = get('SELECT * FROM grn_vouchers WHERE id = ? OR grn_no = ?', id, req.params.id);
  if (!v) return res.status(404).json({ error: 'GRN voucher not found' });
  if (v.status === 'approved') return res.status(409).json({ error: 'Already approved' });
  const vLines = all('SELECT id, mrn_line_id FROM grn WHERE voucher_id = ? OR grn_no = ?', v.id, v.grn_no);
  const vGrnIds = vLines.map((l) => l.id);
  if (Array.isArray(req.body.attachments) && req.body.attachments.length && vGrnIds.length) {
    evidencePhotos.saveBatchGrnAttachments({
      grnIds: vGrnIds,
      attachments: req.body.attachments,
      defaultKind: 'invoice',
      userId: req.user ? req.user.id : null
    });
  }
  const hasDoc = vLines.some((l) => evidencePhotos.listPhotos('grn', l.id).length > 0);
  if (!hasDoc) {
    if (!req.body.allow_without_doc) {
      return res.status(400).json({
        error: 'Please attach the Supplier Invoice, Delivery Note, or supporting document (Image/PDF) before approving this GRN.',
        code: 'MISSING_GRN_DOCUMENT'
      });
    }
    if (!hasCap(req.user, 'stores.grn.override_doc') && !isAdmin(req.user)) {
      return res.status(403).json({
        error: 'Your role does not allow approving GRN without invoice or delivery document.',
        code: 'FORBIDDEN_DOC_OVERRIDE'
      });
    }
    const reason = String(req.body.override_reason || req.body.reason || '').trim();
    if (!reason) {
      return res.status(400).json({
        error: 'A reason is required when approving a GRN without supporting invoice/delivery documents.',
        code: 'DOC_OVERRIDE_REASON_REQUIRED'
      });
    }
    audit.record({
      userId: req.user.id,
      entity: 'grn_voucher',
      entityId: v.id,
      action: 'override_missing_doc',
      reason,
      after: { grn_no: v.grn_no, voucher_id: v.id }
    });
  }

  const s = signer(req.user.id);
  const sig = req.body.signature || s.sig || null;
  const now = new Date().toISOString();
  const role = (isAdmin(req.user) || req.user.roles.includes('operational_manager')) ? 'operational_manager' : 'manager';
  const desig = clean(req.body.approved_designation) || 'Store In-Charge';

  tx(() => {
    run(`UPDATE grn_vouchers SET status = 'approved', approved_by = ?, approved_sig = ?, approved_at = ?, approved_designation = ? WHERE id = ?`,
      s.name, sig, now, desig, v.id);
    run(`UPDATE grn SET status = 'approved', approved_by = ?, approved_sig = ?, approved_at = ? WHERE voucher_id = ? OR grn_no = ?`,
      s.name, sig, now, v.id, v.grn_no);
    run(`INSERT INTO grn_approvals (voucher_id, stage, role, approver_id, signed_name, signature, decision, reason)
         VALUES (?, 'approve', ?, ?, ?, ?, 'approved', ?)`,
      v.id, role, req.user.id, s.name, sig, req.body.reason || null);
  });

  audit.record({ userId: req.user.id, entity: 'grn_vouchers', entityId: v.id, action: 'approve', after: { approved_by: s.name, status: 'approved' }, reason: req.body.reason });
  emitter.emit('stock_updated', { grn_no: v.grn_no, action: 'approve' });
  res.json(get('SELECT * FROM grn_vouchers WHERE id = ?', v.id));
}));

// GRN Rejection Endpoint
router.post('/grn-vouchers/:id/reject', requireCap('stores.grn.reject'), guardVoucher, asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const v = get('SELECT * FROM grn_vouchers WHERE id = ? OR grn_no = ?', id, req.params.id);
  if (!v) return res.status(404).json({ error: 'GRN voucher not found' });
  if (!String(req.body.reason || '').trim()) return res.status(400).json({ error: 'A reason is required to reject' });
  const s = signer(req.user.id);
  const role = (isAdmin(req.user) || req.user.roles.includes('operational_manager')) ? 'operational_manager' : 'manager';

  tx(() => {
    run(`UPDATE grn_vouchers SET status = 'rejected', rejection_reason = ? WHERE id = ?`, req.body.reason, v.id);
    run(`UPDATE grn SET status = 'rejected', rejection_reason = ? WHERE voucher_id = ? OR grn_no = ?`, req.body.reason, v.id, v.grn_no);
    run(`INSERT INTO grn_approvals (voucher_id, stage, role, approver_id, signed_name, signature, decision, reason)
         VALUES (?, 'approve', ?, ?, ?, ?, 'rejected', ?)`,
      v.id, role, req.user.id, s.name, req.body.signature || s.sig || null, req.body.reason);
  });

  audit.record({ userId: req.user.id, entity: 'grn_vouchers', entityId: v.id, action: 'reject', after: { status: 'rejected' }, reason: req.body.reason });
  emitter.emit('stock_updated', { grn_no: v.grn_no, action: 'reject' });
  res.json(get('SELECT * FROM grn_vouchers WHERE id = ?', v.id));
}));

router.post('/grn/:id/approve', requireCap('stores.grn.approve'), guardReceipt, asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const g = get('SELECT * FROM grn WHERE id = ?', id);
  if (!g) return res.status(404).json({ error: 'GRN record not found' });
  if (Array.isArray(req.body.attachments) && req.body.attachments.length) {
    evidencePhotos.saveBatchGrnAttachments({
      grnIds: [id],
      attachments: req.body.attachments,
      defaultKind: 'invoice',
      userId: req.user ? req.user.id : null
    });
  }
  const hasDoc = evidencePhotos.listPhotos('grn', id).length > 0;
  if (!hasDoc) {
    if (!req.body.allow_without_doc) {
      return res.status(400).json({
        error: 'Please attach the Supplier Invoice, Delivery Note, or supporting document (Image/PDF) before approving this GRN.',
        code: 'MISSING_GRN_DOCUMENT'
      });
    }
    if (!hasCap(req.user, 'stores.grn.override_doc') && !isAdmin(req.user)) {
      return res.status(403).json({
        error: 'Your role does not allow approving GRN without invoice or delivery document.',
        code: 'FORBIDDEN_DOC_OVERRIDE'
      });
    }
    const reason = String(req.body.override_reason || req.body.reason || '').trim();
    if (!reason) {
      return res.status(400).json({
        error: 'A reason is required when approving a GRN without supporting invoice/delivery documents.',
        code: 'DOC_OVERRIDE_REASON_REQUIRED'
      });
    }
    audit.record({
      userId: req.user.id,
      entity: 'grn',
      entityId: id,
      action: 'override_missing_doc',
      reason,
      after: { grn_no: g.grn_no, id }
    });
  }
  const s = signer(req.user.id);
  const sig = req.body.signature || s.sig || null;
  const now = new Date().toISOString();
  run(`UPDATE grn SET status = 'approved', approved_by = ?, approved_sig = ?, approved_at = ? WHERE id = ?`, s.name, sig, now, id);
  if (g.voucher_id) {
    run(`UPDATE grn_vouchers SET status = 'approved', approved_by = ?, approved_sig = ?, approved_at = ? WHERE id = ?`, s.name, sig, now, g.voucher_id);
    run(`INSERT INTO grn_approvals (voucher_id, stage, role, approver_id, signed_name, signature, decision, reason) VALUES (?, 'approve', 'manager', ?, ?, ?, 'approved', ?)`, g.voucher_id, req.user.id, s.name, sig, req.body.reason || null);
  }
  audit.record({ userId: req.user.id, entity: 'grn', entityId: id, action: 'approve', after: { approved_by: s.name } });
  res.json(get('SELECT * FROM grn WHERE id = ?', id));
}));

router.post('/grn/:id/reject', requireCap('stores.grn.reject'), guardReceipt, asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const g = get('SELECT * FROM grn WHERE id = ?', id);
  if (!g) return res.status(404).json({ error: 'GRN record not found' });
  if (!String(req.body.reason || '').trim()) return res.status(400).json({ error: 'A reason is required to reject' });
  run(`UPDATE grn SET status = 'rejected', rejection_reason = ? WHERE id = ?`, req.body.reason, id);
  if (g.voucher_id) {
    run(`UPDATE grn_vouchers SET status = 'rejected', rejection_reason = ? WHERE id = ?`, req.body.reason, g.voucher_id);
    run(`INSERT INTO grn_approvals (voucher_id, stage, role, approver_id, signed_name, signature, decision, reason) VALUES (?, 'approve', 'manager', ?, ?, ?, 'rejected', ?)`, g.voucher_id, req.user.id, 'User', null, req.body.reason);
  }
  audit.record({ userId: req.user.id, entity: 'grn', entityId: id, action: 'reject', reason: req.body.reason });
  res.json(get('SELECT * FROM grn WHERE id = ?', id));
}));

function validateSigInput(raw) {
  const s = clean(raw);
  if (!s) return { ok: true, value: null };
  if (s.length > 500000) return { ok: false, error: 'Signature payload exceeds size limit' };
  if (/^data:/i.test(s)) {
    if (!/^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=\r\n]+$/i.test(s)) {
      return { ok: false, error: 'Invalid signature image format' };
    }
    return { ok: true, value: s };
  }
  if (/<\s*script|javascript:|on\w+\s*=/i.test(s)) {
    return { ok: false, error: 'Invalid signature characters' };
  }
  return { ok: true, value: s };
}

router.post('/grn-vouchers/:id/sign', requireCap('stores.grn.receive'), guardVoucher, asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const v = get('SELECT * FROM grn_vouchers WHERE id = ?', id);
  if (!v) return res.status(404).json({ error: 'GRN voucher not found' });
  if ((req.body.approved_by !== undefined || req.body.approved_sig !== undefined) && !hasCap(req.user, 'stores.grn.approve') && !isAdmin(req.user)) {
    return res.status(403).json({ error: 'Segregation of duties: GRN approval signature requires stores.grn.approve capability' });
  }
  const sets = [];
  const params = [];
  if (req.body.prepared_by !== undefined) { sets.push('prepared_by = ?'); params.push(clean(req.body.prepared_by)); }
  if (req.body.prepared_sig !== undefined) {
    const chk = validateSigInput(req.body.prepared_sig);
    if (!chk.ok) return res.status(400).json({ error: chk.error });
    sets.push('prepared_sig = ?', "prepared_at = datetime('now')"); params.push(chk.value);
  }
  if (req.body.approved_by !== undefined) { sets.push('approved_by = ?'); params.push(clean(req.body.approved_by)); }
  if (req.body.approved_sig !== undefined) {
    const chk = validateSigInput(req.body.approved_sig);
    if (!chk.ok) return res.status(400).json({ error: chk.error });
    sets.push('approved_sig = ?', "approved_at = datetime('now')"); params.push(chk.value);
  }
  if (sets.length) {
    run(`UPDATE grn_vouchers SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
  }
  res.json(get('SELECT * FROM grn_vouchers WHERE id = ?', id));
}));

router.get('/grn-vouchers/:id/print.html', guardVoucher, asyncHandler((req, res) => {
  const html = renderGrnDocumentHtml(req.params.id, { forPdf: false });
  if (!html) return res.status(404).send('GRN Voucher not found');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}));

router.get('/grn-vouchers/:id/download.pdf', guardVoucher, asyncHandler(async (req, res) => {
  const html = renderGrnDocumentHtml(req.params.id, { forPdf: true });
  if (!html) return res.status(404).send('GRN Voucher not found');
  await sendPdf(res, `GRN-Voucher-${req.params.id}.pdf`, html);
}));

// ---- Unified stock: one position per inventory section ---------------------
// oil | filter | battery | tyre | general — each answers the same four questions
// (on order → received → issued → balance) over the shared movement table.
//
// Stage 4: with more than one store, every figure is one store's — or, for head office, all of
// them together. Someone outside head office, with the workshops kept apart, sees their own store.
function stockStore(req) {
  if (!stores.isMulti()) return { store: null, fixed: false };
  const context = require('../lib/context');
  const asked = String(req.query.store_id || req.query.physical_store_id || '').trim();

  // A store location asked for directly (physical_store_id) is checked against the store scope.
  // store_id is a workshop store - another number space (workshop 1's store is location 2, location
  // 1 the Central Main Stores) - and is settled below: anyone held to a store sees their own,
  // whatever they ask for.
  const askedLoc = String(req.query.physical_store_id || '').trim();
  if (askedLoc && askedLoc !== 'all' && Number(askedLoc)) {
    context.assertStoreAccess(req, Number(askedLoc));
  }

  // Active context: if not in All Sites mode, default to active store
  if (req.user && !req.user.isAllSitesMode && req.user.activeStoreId) {
    const sId = scope.ownStore(req.user) || req.user.activeStoreId;
    return { store: sId, fixed: !context.isMainStoreUser(req.user) };
  }

  if (scope.enabled() && !scope.headOffice(req.user)) return { store: stores.homeStore(req.user), fixed: true };
  if (!asked || asked === 'all') return { store: null, fixed: false };
  const s = stores.byId(toInt(asked));
  if (!s || !s.active) { const e = new Error('No such store'); e.status = 400; throw e; }
  return { store: s.id, fixed: false };
}

// The store a screen is showing, the stores it may switch between, and what this person may do there.
function stockContext(req, where) {
  // One store: nothing to choose, and it is where a quick count goes.
  if (!stores.isMulti()) {
    const main = stores.byId(require('../lib/workshops').defaultId());
    return { multi: false, store: null, stores: [], home: main ? { id: main.id, code: main.code, name: main.name } : null,
      can: { count: !!main && hasCap(req.user, 'stores.stock.count'), levels: false, approve: stockCount.mayApprove(req.user) } };
  }
  const s = where.store ? stores.byId(where.store) : null;
  const may = !where.store || stores.mayManage(req.user, where.store);
  return {
    multi: true,
    store: s ? { id: s.id, code: s.code, name: s.name } : null,
    fixed: where.fixed,
    stores: where.fixed ? [] : stores.list().map((x) => ({ id: x.id, code: x.code, name: x.name })),
    can: {
      count: !!where.store && may && hasCap(req.user, 'stores.stock.count'),
      levels: !!where.store && may && hasCap(req.user, 'stores.stock.levels'),
      approve: stockCount.mayApprove(req.user),
    },
  };
}

router.get('/stock/summary', asyncHandler((req, res) => {
  const where = stockStore(req);
  res.json(stock.SECTIONS.map((s) => ({ ...stock.summary(s, { store: where.store }), ...stock.valueOf(s, where.store) })));
}));

// The Stock view's front page (stores plan, Part 2): every kind of stock in one store — or in all —
// with its value, what is low, and when the store last counted it in full.
router.get('/stock/overview', asyncHandler((req, res) => {
  const where = stockStore(req);
  const ctx = stockContext(req, where);
  const main = where.store || (stores.isMulti() ? null : require('../lib/workshops').defaultId());
  res.json({
    ...ctx,
    kinds: stock.SECTIONS.map((s) => ({
      ...stock.summary(s, { store: where.store }),
      ...stock.valueOf(s, where.store),
      low: where.store ? stock.items(s, null, 100000, { store: where.store, low: true }).length : null,
      full_count: main ? stockCount.fullyCounted(main, s) : null,
    })),
    counts: stockCount.waiting(where.store),
  });
}));

router.get('/stock/:section', asyncHandler((req, res) => {
  const section = String(req.params.section || '').toLowerCase();
  if (!stock.SECTIONS.includes(section)) return res.status(400).json({ error: 'Unknown section' });
  const where = stockStore(req);
  const ctx = stockContext(req, where);
  res.json({
    summary: { ...stock.summary(section, { store: where.store }), ...stock.valueOf(section, where.store) },
    items: stock.items(section, req.query.q, toInt(req.query.limit, 500),
      { store: where.store, low: req.query.low === '1', byStore: ctx.multi && !where.store }),
    ...ctx,
  });
}));

// Every movement — the audit trail. ?item_key= narrows to one item, ?kind=out to issues only.
router.get('/stock/:section/moves', asyncHandler((req, res) => {
  const section = String(req.params.section || '').toLowerCase();
  if (!stock.SECTIONS.includes(section)) return res.status(400).json({ error: 'Unknown section' });
  const where = stockStore(req);
  res.json(stock.moves(section, {
    item_key: req.query.item_key, kind: req.query.kind, q: req.query.q, limit: toInt(req.query.limit, 500), store: where.store,
  }));
}));

// A quick count of one item in one store (stores plan, Part 2, ST-D14): what is on the shelf now.
// The difference goes in as a correction once head office approves it — at once when head office
// counts. Head office counts any store; anyone else, with the workshops kept apart, their own.
router.post('/stock/:section/count', requireCap('stores.stock.count'), asyncHandler((req, res) => {
  const b = req.body || {};
  res.status(201).json(stockCount.quick(req.user, {
    storeId: toInt(b.store_id), section: String(req.params.section || '').toLowerCase(),
    itemKey: b.item_key, counted: b.counted, date: b.count_date, note: b.note,
    containers: b.containers, container_size: b.container_size, loose_qty: b.loose_qty,
  }));
}));

// ---- Stock take: count sessions (stores plan, Part 2). See src/lib/stock_count.js. ----------------
router.get('/counts', asyncHandler((req, res) => res.json(stockCount.list(req.user, req.query))));
router.post('/counts', requireCap('stores.stock.count'), asyncHandler((req, res) => {
  const b = req.body || {};
  const countStoreScope = require('../lib/context').storeScopeFor(req.user);
  // store_id is a workshop store, checked by stockCount.start (mayCount -> stores.mayManage); only a
  // physical_store_id is a store location the store scope can be asked about directly.
  const targetCountStore = toInt(b.physical_store_id);
  if (targetCountStore) {
    countStoreScope.assertAccess(targetCountStore, 'count');
  }
  res.status(201).json(stockCount.start(req.user, { storeId: toInt(b.store_id), kind: b.kind, date: b.count_date, note: b.note }));
}));
router.get('/counts/:id', asyncHandler((req, res) => res.json(stockCount.detail(req.user, toInt(req.params.id)))));
router.put('/counts/:id/lines/:line', requireCap('stores.stock.count'), asyncHandler((req, res) => {
  res.json(stockCount.countLine(req.user, toInt(req.params.id), toInt(req.params.line), req.body || {}));
}));
router.post('/counts/:id/lines', requireCap('stores.stock.count'), asyncHandler((req, res) => {
  const b = req.body || {};
  res.status(201).json(stockCount.addLine(req.user, toInt(req.params.id), { section: b.section, itemKey: b.item_key }));
}));
// Items to add to a count: the catalogue of the kinds it covers, with this store's balance.
router.get('/counts/:id/find', asyncHandler((req, res) => {
  const s = stockCount.detail(req.user, toInt(req.params.id));
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return res.json([]);
  const on = new Set(s.lines.map((l) => l.section + ':' + l.item_key));
  const sections = s.kind === 'all' ? stock.SECTIONS : [s.kind];
  res.json(sections.flatMap((sec) => stock.searchItems(q, sec, 15, s.store_id))
    .map((i) => ({ section: i.section, item_key: i.item_key, code: i.code, name: i.name, unit: i.unit, balance: i.balance,
      on_list: on.has(i.section + ':' + i.item_key) })));
}));
router.post('/counts/:id/submit', requireCap('stores.stock.count'), asyncHandler((req, res) => {
  res.json(stockCount.submit(req.user, toInt(req.params.id)));
}));
router.post('/counts/:id/approve', requireCap('stores.count.approve'), asyncHandler((req, res) => {
  res.json(stockCount.approve(req.user, toInt(req.params.id)));
}));
router.post('/counts/:id/send-back', requireCap('stores.count.approve'), asyncHandler((req, res) => {
  res.json(stockCount.sendBack(req.user, toInt(req.params.id), (req.body || {}).reason));
}));
// Head office cancels from stores=view (src/server.js lets the path through); the store's own staff
// need the stores edit level like any other change.
// Cancelling changes a record: edit (a POST alone asks add).
const headOfficeOrEdit = (req, res, next) => (stockCount.mayApprove(req.user) ? next() : permissions.requireModule('stores', 'edit')(req, res, next));
router.post('/counts/:id/cancel', headOfficeOrEdit, asyncHandler((req, res) => {
  res.json(stockCount.cancel(req.user, toInt(req.params.id), (req.body || {}).reason));
}));
// The difference report: system against physical, item by item, with the value of each difference.
router.get('/counts/:id/export.xlsx', asyncHandler(async (req, res) => {
  const s = stockCount.detail(req.user, toInt(req.params.id));
  const KIND = { general: 'Parts & general', oil: 'Lubricants', filter: 'Filters', tyre: 'Tyres', battery: 'Batteries' };
  const cols = [
    { header: 'Kind', key: 'kind', width: 16 }, { header: 'Item', key: 'item_name', width: 40 }, { header: 'Unit', key: 'unit', width: 7 },
    { header: 'Book at start', key: 'book_start', width: 13 }, { header: 'Moved during count', key: 'moved_during', width: 17 },
    { header: 'Book when counted', key: 'book_at_count', width: 17 }, { header: 'Counted', key: 'counted_qty', width: 10 },
    { header: 'Difference', key: 'diff', width: 11 }, { header: 'Unit price (Rs)', key: 'unit_price', width: 14 },
    { header: 'Difference value (Rs)', key: 'diff_value', width: 19 }, { header: 'Counted on', key: 'counted_on', width: 12 },
    { header: 'Note', key: 'note', width: 30 },
  ];
  const rows = s.lines.map((l) => ({ ...l, kind: KIND[l.section] || l.section }));
  await sendXlsx(res, `stock-take-${s.count_no}.xlsx`, [
    { name: 'Differences', columns: cols, rows: rows.filter((l) => l.diff) },
    { name: 'All items', columns: cols, rows },
  ]);
}));

// ---- Disposal notes (stores plan, Part 4). See src/lib/disposal.js. ---------------------------------
// Scrap tyres and batteries, other scrap parts and waste oil leave on a note a manager approves.
router.get('/disposals', asyncHandler((req, res) => res.json(disposal.list(req.user, req.query))));
router.get('/disposals/scrap', asyncHandler((req, res) => res.json(disposal.scrap(req.user, toInt(req.query.store_id)))));
router.post('/disposals', requireCap('stores.disposal.edit'), asyncHandler((req, res) => {
  res.status(201).json(disposal.create(req.user, req.body || {}));
}));
router.get('/disposals/:id', asyncHandler((req, res) => res.json(disposal.detail(req.user, toInt(req.params.id)))));
router.put('/disposals/:id', requireCap('stores.disposal.edit'), asyncHandler((req, res) => {
  res.json(disposal.update(req.user, toInt(req.params.id), req.body || {}));
}));
// A manager approves from stores=view (src/server.js lets the path through), as a stock take.
router.post('/disposals/:id/approve', requireCap('stores.disposal.approve'), asyncHandler((req, res) => {
  res.json(disposal.approve(req.user, toInt(req.params.id), req.body || {}));
}));
const approverOrEdit = (req, res, next) => (disposal.mayApprove(req.user) ? next() : permissions.requireModule('stores', 'edit')(req, res, next));
router.post('/disposals/:id/cancel', approverOrEdit, asyncHandler((req, res) => {
  res.json(disposal.cancel(req.user, toInt(req.params.id), (req.body || {}).reason));
}));

// The level one store reorders an item at (blank or 0 removes it).
router.put('/stock/:section/level', requireCap('stores.stock.levels'), asyncHandler((req, res) => {
  const b = req.body || {};
  if (!stores.mayManage(req.user, toInt(b.store_id))) {
    return res.status(403).json({ error: `You set levels only for your own store (${stores.label(stores.homeStore(req.user))}).` });
  }
  res.json(stores.setLevel(req.user, {
    storeId: toInt(b.store_id), section: String(req.params.section || '').toLowerCase(), itemKey: b.item_key, level: b.level,
  }));
}));

// Recalculate every movement from the underlying records (idempotent).
router.post('/stock/rebuild', requireCap('stores.stock.rebuild'), asyncHandler((req, res) => {
  const rep = stock.rebuild({ wipe: true });
  audit.record({ userId: req.user.id, entity: 'stock_moves', action: 'rebuild', after: rep });
  res.json(rep);
}));

// Item search for the issue form — code, name or supplier part number, any section.
router.get('/stock-items/search', asyncHandler((req, res) => {
  // Stage 4: the balance on the shelf the issue comes out of — the job card's workshop's store,
  // else the person's own.
  let store = null;
  if (stores.isMulti()) {
    const jobId = toInt(req.query.job_id);
    store = jobId && !scope.jobRefusal(req.user, jobId) ? stores.forEntry(req.user, jobId) : stockStore(req).store || stores.homeStore(req.user);
  }
  res.json(stock.searchItems(req.query.q, String(req.query.section || '').toLowerCase(), toInt(req.query.limit, 25), store));
}));

// What was bought for this vehicle / job / MRN and is still on the shelf. Feeds the panel in
// the issue form: the storekeeper picks from what is physically there instead of hunting the
// catalogue for the right name.
router.get('/received', asyncHandler((req, res) => {
  res.json(stock.receivedLines({
    assetId: toInt(req.query.asset_id) || null,
    jobId: toInt(req.query.job_id) || null,
    mrn: req.query.mrn || null,
    q: req.query.q || null,
    limit: toInt(req.query.limit, 200),
    includeDone: req.query.include_done === '1',
    allowEmpty: req.query.all === '1' || req.query.allow_empty === '1',
    // Stage 4: with the workshops kept apart, only what is on your own store's shelf.
    store: stores.isMulti() && scope.enabled() && !scope.headOffice(req.user) ? stores.homeStore(req.user) : null,
  }));
}));

// Quick stage counts across the material pipeline (ReQuest -> On Order -> Ready in Store -> Issued).
router.get('/pipeline/summary', asyncHandler((req, res) => {
  // Step 2c: your own workshops' requests, receipts and issues.
  const mOwn = ownWs(req.user, 'm.workshop_id');
  const requests_pending = get(`SELECT COUNT(*) c FROM mrn m WHERE m.approval_status IN ('requested', 'certified') AND TRIM(COALESCE(m.requested_by, '')) != ''${mOwn}`).c;
  const awaiting_delivery = get(`
    SELECT COUNT(*) c
      FROM mrn_lines ml
      JOIN mrn m ON m.id = ml.mrn_id
     WHERE (m.approval_status = 'approved' OR (m.approval_status = 'requested' AND TRIM(COALESCE(m.requested_by, '')) = ''))
       AND COALESCE(ml.qty_received, 0) < ml.qty${mOwn}
  `).c;
  const ready_in_store = get(`
    SELECT COUNT(*) c
      FROM grn g LEFT JOIN mrn m ON m.id = g.mrn_id
     WHERE g.qty > 0
       AND (COALESCE(g.qty, 0) - (COALESCE((SELECT SUM(i.qty) FROM issues i WHERE i.grn_id = g.id), 0) - COALESCE((SELECT SUM(r.qty) FROM issue_returns r JOIN issues ir ON ir.id = r.issue_id WHERE ir.grn_id = g.id), 0))) > 0.001${ownWs(req.user, GRN_WS)}
  `).c;
  const issued_today = get(`SELECT COUNT(*) c FROM issues i LEFT JOIN job_cards j ON j.id = i.job_id WHERE date(i.issue_date) = date('now')${ownWs(req.user, ISSUE_WS)}`).c;

  res.json({ requests_pending, awaiting_delivery, ready_in_store, issued_today });
}));

// Step 4a: Available supply routes and business constraints
router.get('/supply-routes', asyncHandler((_req, res) => {
  res.json({
    routes: supplyRoutes.ROUTES,
    labels: supplyRoutes.ROUTE_LABELS,
    badges: supplyRoutes.ROUTE_BADGES,
    ceiling: supplyRoutes.LOCAL_PURCHASE_CEILING,
  });
}));

// Step 4a: Line-by-line pipeline status & quantities for an MRN
router.get('/mrn/:id/pipeline', requireAuth, asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  { const no = scope.mrnRefusal(req.user, id); if (no) return res.status(403).json(no); }
  const mrn = get('SELECT id, mrn_no, approval_status, workshop_id FROM mrn WHERE id = ?', id);
  if (!mrn) return res.status(404).json({ error: 'MRN not found' });
  res.json({ mrn, pipeline: supplyRoutes.getMrnPipeline(id) });
}));

// ---- Delivery Discrepancies & Short Deliveries Endpoints (Step 4b) ---------
router.get('/discrepancies', requireAuth, asyncHandler((req, res) => {
  res.json(chainPipeline.listDiscrepancies(req.query));
}));

router.get('/discrepancies/:id', requireAuth, asyncHandler((req, res) => {
  const d = get(`
    SELECT d.*, m.mrn_no, m.req_date, t.mtn_no
      FROM delivery_discrepancies d
      LEFT JOIN mrn m ON m.id = d.mrn_id
      LEFT JOIN mtn t ON t.id = d.mtn_id
     WHERE d.id = ?
  `, toInt(req.params.id));
  if (!d) return res.status(404).json({ error: 'Delivery discrepancy not found' });
  res.json(d);
}));

router.patch('/discrepancies/:id', requireCap('stores.grn.receive'), asyncHandler((req, res) => {
  const updated = chainPipeline.resolveDiscrepancy(req.params.id, req.body, req.user);
  res.json(updated);
}));

// ---- Universal Trace Omnibox Search (Step 4c) -------------------------------
router.get('/trace/search', requireAuth, asyncHandler((req, res) => {
  const q = req.query.q || '';
  res.json(chainPipeline.universalSearch(q, req.user));
}));

// ---- Material Pipeline Full Lifecycle Traceability -------------------------
// Reconstructs the complete lifecycle across Job Card ➔ MRN ➔ MTN ➔ GRN ➔ Shelf ➔ Issue ➔ Costing.
// Can start from chain_no, job_id, job_no, mrn_id, mrn_no, mtn_id, mtn_no, grn_id, grn_no, or issue_id.
router.get('/pipeline/trace', requireAuth, asyncHandler((req, res) => {
  const p = req.query || {};
  let jobId = toInt(p.job_id) || null;
  let mrnId = toInt(p.mrn_id) || null;
  let mtnId = toInt(p.mtn_id) || null;
  let grnId = toInt(p.grn_id) || null;
  let issueId = toInt(p.issue_id) || null;
  let chainNo = p.chain_no ? String(p.chain_no).trim() : null;

  if (!chainNo && p.q && String(p.q).trim().startsWith('CHN-')) {
    chainNo = String(p.q).trim();
  }

  // Universal omni-search parameter 'q'
  if (!jobId && !mrnId && !mtnId && !grnId && !issueId && !chainNo && p.q) {
    const rawQ = String(p.q).trim();
    if (rawQ.startsWith('CHN-')) {
      chainNo = rawQ;
    } else {
      const m = get('SELECT id FROM mrn WHERE mrn_no = ?', rawQ);
      if (m) mrnId = m.id;
      else {
        const t = get('SELECT id, mrn_id FROM mtn WHERE mtn_no = ?', rawQ);
        if (t) { mtnId = t.id; if (t.mrn_id) mrnId = t.mrn_id; }
        else {
          const g = get('SELECT id, mrn_id FROM grn WHERE grn_no = ?', rawQ);
          if (g) { grnId = g.id; if (g.mrn_id) mrnId = g.mrn_id; }
          else {
            const j = get('SELECT id FROM job_cards WHERE job_no = ?', rawQ);
            if (j) jobId = j.id;
            else {
              const rawNorm = aliases.normalize(rawQ);
              const a = get(
                `SELECT id FROM assets
                  WHERE UPPER(code) = UPPER(?)
                     OR UPPER(COALESCE(registration, '')) = UPPER(?)
                     OR UPPER(COALESCE(ec_code, '')) = UPPER(?)
                     OR (code_norm = ? AND ? <> '')
                     OR (UPPER(REPLACE(REPLACE(COALESCE(registration, ''), '-', ''), ' ', '')) = ? AND ? <> '')
                     OR (UPPER(REPLACE(REPLACE(COALESCE(ec_code, ''), '-', ''), ' ', '')) = ? AND ? <> '')
                  ORDER BY in_register DESC, id ASC
                  LIMIT 1`,
                rawQ, rawQ, rawQ, rawNorm, rawNorm, rawNorm, rawNorm, rawNorm, rawNorm
              );
              if (a) {
                const nearJob = get('SELECT id FROM job_cards WHERE asset_id = ? ORDER BY id DESC LIMIT 1', a.id);
                if (nearJob) jobId = nearJob.id;
                else {
                  const nearMrn = get('SELECT id FROM mrn WHERE asset_id = ? ORDER BY id DESC LIMIT 1', a.id);
                  if (nearMrn) mrnId = nearMrn.id;
                }
              }
            }
          }
        }
      }
    }
  }

  if (chainNo) {
    const m = get('SELECT id FROM mrn WHERE chain_no = ?', chainNo);
    if (m) mrnId = m.id;
    else {
      const t = get('SELECT id, mrn_id FROM mtn WHERE chain_no = ?', chainNo);
      if (t) { mtnId = t.id; if (t.mrn_id) mrnId = t.mrn_id; }
      else {
        const g = get('SELECT id, mrn_id FROM grn WHERE chain_no = ?', chainNo);
        if (g) { grnId = g.id; if (g.mrn_id) mrnId = g.mrn_id; }
        else {
          const i = get('SELECT id, grn_id FROM issues WHERE chain_no = ?', chainNo);
          if (i) { issueId = i.id; if (i.grn_id) grnId = i.grn_id; }
        }
      }
    }
  }

  if (!jobId && p.job_no) {
    const j = get('SELECT id FROM job_cards WHERE job_no = ?', String(p.job_no).trim());
    if (j) jobId = j.id;
  }
  if (!mrnId && p.mrn_no) {
    const m = get('SELECT id FROM mrn WHERE mrn_no = ?', String(p.mrn_no).trim());
    if (m) mrnId = m.id;
  }
  if (!mtnId && p.mtn_no) {
    const t = get('SELECT id, mrn_id FROM mtn WHERE mtn_no = ?', String(p.mtn_no).trim());
    if (t) { mtnId = t.id; if (t.mrn_id) mrnId = t.mrn_id; }
  }
  if (mtnId && !mrnId) {
    const t = get('SELECT mrn_id FROM mtn WHERE id = ?', mtnId);
    if (t && t.mrn_id) mrnId = t.mrn_id;
  }
  if (!grnId && p.grn_no) {
    const g = get('SELECT id FROM grn WHERE grn_no = ?', String(p.grn_no).trim());
    if (g) grnId = g.id;
  }

  if (!jobId && !mrnId && !mtnId && !grnId && !issueId && !chainNo) {
    return res.status(400).json({ error: 'Please specify a chain_no, job_id, mrn_id, mtn_id, grn_id, or issue_id to trace' });
  }
  { // Step 2c: a trace starts from one of your own workshops' records.
    const no = (issueId && issueRefusal(req.user, issueId)) || (grnId && receiptRefusal(req.user, grnId))
      || (mrnId && scope.mrnRefusal(req.user, mrnId)) || (jobId && scope.jobRefusal(req.user, jobId));
    if (no) return res.status(403).json(no);
  }

  let rootType = null;
  let rootId = null;

  if (issueId) {
    rootType = 'issue';
    rootId = issueId;
    const iss = get('SELECT * FROM issues WHERE id = ?', issueId);
    if (!iss) return res.status(404).json({ error: 'Issue record not found' });
    if (iss.job_id) jobId = iss.job_id;
    if (iss.grn_id) grnId = iss.grn_id;
  }

  if (grnId && !rootType) {
    rootType = 'grn';
    rootId = grnId;
  }
  if (grnId) {
    const grn = get('SELECT * FROM grn WHERE id = ?', grnId);
    if (!grn && !rootType) return res.status(404).json({ error: 'GRN record not found' });
    if (grn && grn.mrn_id) mrnId = grn.mrn_id;
  }

  if (mrnId && !rootType) {
    rootType = 'mrn';
    rootId = mrnId;
  }
  if (mrnId && !jobId) {
    const m = get('SELECT job_id, asset_id, req_date FROM mrn WHERE id = ?', mrnId);
    if (!m && !rootType) return res.status(404).json({ error: 'MRN record not found' });
    if (m && m.job_id) {
      jobId = m.job_id;
    } else if (m) {
      const jp = get(`SELECT jp.job_id FROM job_parts jp
        JOIN mrn_lines ml ON ml.id = jp.mrn_line_id
        WHERE ml.mrn_id = ? AND jp.job_id IS NOT NULL LIMIT 1`, mrnId);
      if (jp) jobId = jp.job_id;
      else if (m.asset_id) {
        const nearJob = get(`
          SELECT id FROM job_cards
           WHERE asset_id = ?
             AND date(requested_at, '-7 days') <= date(?)
             AND date(COALESCE(closed_at, completed_at, date('now')), '+7 days') >= date(?)
           ORDER BY id DESC LIMIT 1
        `, m.asset_id, m.req_date, m.req_date);
        if (nearJob) jobId = nearJob.id;
      }
    }
  }

  if (jobId && !rootType) {
    rootType = 'job';
    rootId = jobId;
  }

  // 1. Load Job Card
  let job = null;
  if (jobId) {
    job = get(`
      SELECT j.id, j.job_no, j.status, j.type, j.description, j.requested_at, j.closed_at, j.asset_id,
             a.code AS asset_code, a.registration AS asset_reg,
             ROUND(COALESCE(j.material_cost, 0), 2) AS material_cost,
             ROUND(COALESCE(j.total_cost, 0), 2) AS total_cost
        FROM job_cards j
        LEFT JOIN assets a ON a.id = j.asset_id
       WHERE j.id = ?
    `, jobId);
    if (!job && rootType === 'job') return res.status(404).json({ error: 'Job card not found' });
  }

  // 2. Discover MRNs
  let mrns = [];
  if (jobId) {
    mrns = all(`
      SELECT DISTINCT m.id, m.mrn_no, m.chain_no, m.req_date, m.purpose, m.requested_by, m.certified_by, m.approved_by,
             m.approval_status, m.status, m.purchase_source, m.job_id, m.asset_id,
             m.closed_by, m.closed_at, m.closure_notes
        FROM mrn m
       WHERE m.job_id = ?
          OR EXISTS (
            SELECT 1 FROM mrn_lines ml
            JOIN job_parts jp ON jp.mrn_line_id = ml.id
            WHERE ml.mrn_id = m.id AND jp.job_id = ?
          )
       ORDER BY m.id DESC
    `, jobId, jobId);
  } else if (mrnId) {
    const single = get(`
      SELECT m.id, m.mrn_no, m.chain_no, m.req_date, m.purpose, m.requested_by, m.certified_by, m.approved_by,
             m.approval_status, m.status, m.purchase_source, m.job_id, m.asset_id,
             m.closed_by, m.closed_at, m.closure_notes
        FROM mrn m WHERE m.id = ?
    `, mrnId);
    if (single) mrns = [single];
  }

  const mrnIds = mrns.map((m) => m.id);

  // 3. Discover MRN lines
  let mrnLines = [];
  if (mrnIds.length) {
    mrnLines = all(`
      SELECT ml.id, ml.mrn_id, ml.store_item_id, ml.description, ml.category, ml.unit,
             ml.qty AS qty_requested, ml.qty_received, ml.qty_short, ml.discrepancy_reason, ml.purchase_source,
             ml.is_cancelled, ml.cancellation_reason, ml.cancelled_by, ml.cancelled_at
        FROM mrn_lines ml
       WHERE ml.mrn_id IN (${mrnIds.map(() => '?').join(',')})
       ORDER BY ml.id
    `, ...mrnIds);
  }

  // 4. Discover GRNs
  let grns = [];
  const ph = mrnIds.length ? mrnIds.map(() => '?').join(',') : '0';
  if (mrnIds.length || jobId) {
    grns = all(`
      SELECT g.id, g.grn_no, g.chain_no, g.delivery_date, g.supplier, g.invoice_no, g.mrn_id, g.mrn_line_id,
             g.description, g.qty AS qty_received, g.unit_price,
             ROUND(COALESCE(g.qty * g.unit_price, 0), 2) AS total_cost
        FROM grn g
       WHERE (g.mrn_id IN (${ph}))
          ${jobId ? "OR EXISTS (SELECT 1 FROM job_parts jp WHERE jp.source_type = 'grn' AND jp.source_id = g.id AND jp.job_id = ?)" : ''}
       ORDER BY g.id DESC
    `, ...(mrnIds.length ? mrnIds : []), ...(jobId ? [jobId] : []));
  } else if (grnId) {
    const single = get(`
      SELECT g.id, g.grn_no, g.chain_no, g.delivery_date, g.supplier, g.invoice_no, g.mrn_id, g.mrn_line_id,
             g.description, g.qty AS qty_received, g.unit_price,
             ROUND(COALESCE(g.qty * g.unit_price, 0), 2) AS total_cost
        FROM grn g WHERE g.id = ?
    `, grnId);
    if (single) grns = [single];
  }

  const grnIds = grns.map((g) => g.id);

  // 5. Discover Issues
  let issues = [];
  const grnPh = grnIds.length ? grnIds.map(() => '?').join(',') : '0';
  if (jobId || grnIds.length) {
    issues = all(`
      SELECT i.id, i.chain_no, i.issue_date, i.job_id, i.grn_id, i.store_item_id, i.description,
             i.qty AS qty_issued, i.unit_price,
             ROUND(COALESCE(i.qty * i.unit_price, 0), 2) AS total_cost,
             i.issued_by
        FROM issues i
       WHERE ${jobId ? 'i.job_id = ? OR ' : ''}(i.grn_id IN (${grnPh}))
       ORDER BY i.id DESC
    `, ...(jobId ? [jobId] : []), ...(grnIds.length ? grnIds : []));
  }

  // 6. Discover MTNs & Discrepancies
  let mtns = [];
  if (mrnIds.length) {
    mtns = all(`
      SELECT t.id, t.mtn_no, t.chain_no, t.mrn_id, t.from_location, t.to_location,
             t.status, t.txn_date, t.approved_at, t.received_at, t.accepted_at, t.created_at
        FROM mtn t
       WHERE t.mrn_id IN (${mrnIds.map(() => '?').join(',')})
       ORDER BY t.id DESC
    `, ...mrnIds);
  } else if (mtnId) {
    const single = get(`
      SELECT t.id, t.mtn_no, t.chain_no, t.mrn_id, t.from_location, t.to_location,
             t.status, t.txn_date, t.approved_at, t.received_at, t.accepted_at, t.created_at
        FROM mtn t WHERE t.id = ?
    `, mtnId);
    if (single) mtns = [single];
  } else if (chainNo) {
    mtns = all(`
      SELECT t.id, t.mtn_no, t.chain_no, t.mrn_id, t.from_location, t.to_location,
             t.status, t.txn_date, t.approved_at, t.received_at, t.accepted_at, t.created_at
        FROM mtn t WHERE t.chain_no = ?
       ORDER BY t.id DESC
    `, chainNo);
  }

  let discrepancies = [];
  if (mrnIds.length) {
    discrepancies = all(`
      SELECT d.*
        FROM delivery_discrepancies d
       WHERE d.mrn_id IN (${mrnIds.map(() => '?').join(',')})
       ORDER BY d.id DESC
    `, ...mrnIds);
  } else if (chainNo) {
    discrepancies = all(`
      SELECT d.*
        FROM delivery_discrepancies d
       WHERE d.chain_no = ?
       ORDER BY d.id DESC
    `, chainNo);
  } else if (mtnId) {
    discrepancies = all(`
      SELECT d.*
        FROM delivery_discrepancies d
       WHERE d.mtn_id = ?
       ORDER BY d.id DESC
    `, mtnId);
  }

  // 7. Build Consolidated Lifecycle Items
  const items = [];
  for (const line of mrnLines) {
    const m = mrns.find((x) => x.id === line.mrn_id) || {};
    const lineGrns = grns.filter((g) => g.mrn_line_id === line.id || (g.mrn_id === line.mrn_id && g.description === line.description));
    const lineGrnIds = lineGrns.map((g) => g.id);
    const lineIssues = issues.filter((i) => lineGrnIds.includes(i.grn_id) || (line.store_item_id && i.store_item_id === line.store_item_id));

    const qtyReq = Number(line.qty_requested || 0);
    const qtyRec = lineGrns.reduce((s, g) => s + (Number(g.qty_received) || 0), 0);
    const qtyIss = lineIssues.reduce((s, i) => s + (Number(i.qty_issued) || 0), 0);
    const qtyShort = Number(line.qty_short || 0);
    const qtyShelf = Math.max(0, Math.round((qtyRec - qtyIss) * 100) / 100);

    let stage = 'REQUESTED';
    if (line.is_cancelled) stage = 'CANCELLED';
    else if (qtyShelf > 0) stage = 'READY_ON_SHELF';
    else if (qtyRec > 0 && qtyIss >= qtyRec) stage = 'FULLY_ISSUED';
    else if (qtyRec > 0) stage = 'PARTIALLY_RECEIVED';
    else if (m.approval_status === 'approved') stage = 'AWAITING_DELIVERY';

    items.push({
      mrn_line_id: line.id,
      mrn_id: line.mrn_id,
      mrn_no: m.mrn_no || '—',
      chain_no: m.chain_no || null,
      req_date: m.req_date || null,
      description: line.description,
      category: line.category || 'general',
      unit: line.unit || 'nos',
      purchase_source: line.purchase_source || m.purchase_source || 'Head Office',
      qty_requested: qtyReq,
      qty_received: qtyRec,
      qty_short: qtyShort,
      discrepancy_reason: line.discrepancy_reason || null,
      has_shortage: qtyShort > 0,
      is_cancelled: !!line.is_cancelled,
      cancellation_reason: line.cancellation_reason || null,
      cancelled_by: line.cancelled_by || null,
      cancelled_at: line.cancelled_at || null,
      qty_issued: qtyIss,
      qty_on_shelf: qtyShelf,
      stage,
      grns: lineGrns,
      issues: lineIssues,
    });
  }

  // Standalone GRNs without MRN lines
  const claimedGrnIds = items.flatMap((it) => it.grns.map((g) => g.id));
  const unclaimedGrns = grns.filter((g) => !claimedGrnIds.includes(g.id));
  for (const g of unclaimedGrns) {
    const directIssues = issues.filter((i) => i.grn_id === g.id);
    const qtyRec = Number(g.qty_received || 0);
    const qtyIss = directIssues.reduce((s, i) => s + (Number(i.qty_issued) || 0), 0);
    const qtyShelf = Math.max(0, Math.round((qtyRec - qtyIss) * 100) / 100);
    items.push({
      mrn_line_id: null,
      mrn_id: g.mrn_id || null,
      mrn_no: g.mrn_id ? (mrns.find((m) => m.id === g.mrn_id)?.mrn_no || 'MRN') : 'Direct Receipt',
      chain_no: g.chain_no || null,
      req_date: null,
      description: g.description,
      category: 'General',
      unit: 'nos',
      purchase_source: 'Head Office',
      qty_requested: qtyRec,
      qty_received: qtyRec,
      qty_short: 0,
      discrepancy_reason: null,
      has_shortage: false,
      is_cancelled: false,
      cancellation_reason: null,
      cancelled_by: null,
      cancelled_at: null,
      qty_issued: qtyIss,
      qty_on_shelf: qtyShelf,
      stage: qtyShelf > 0 ? 'READY_ON_SHELF' : 'FULLY_ISSUED',
      grns: [g],
      issues: directIssues,
    });
  }

  // Summary Metrics
  const summary = {
    total_lines: items.length,
    active_lines: items.filter((it) => !it.is_cancelled).length,
    cancelled_lines: items.filter((it) => !!it.is_cancelled).length,
    total_qty_requested: items.reduce((s, it) => s + it.qty_requested, 0),
    total_qty_received: items.reduce((s, it) => s + it.qty_received, 0),
    total_qty_short: items.reduce((s, it) => s + (it.qty_short || 0), 0),
    total_qty_issued: items.reduce((s, it) => s + it.qty_issued, 0),
    total_qty_on_shelf: items.reduce((s, it) => s + it.qty_on_shelf, 0),
    total_received_cost: Math.round(grns.reduce((s, g) => s + (g.total_cost || 0), 0) * 100) / 100,
    total_issued_cost: Math.round(issues.reduce((s, i) => s + (i.total_cost || 0), 0) * 100) / 100,
  };

  const openDiscrepancies = discrepancies.filter((d) => d.status === 'open' || d.status === 'investigating');
  const uncollected = items.filter((it) => it.qty_on_shelf > 0.001);
  const pendingDel = items.filter((it) => !it.is_cancelled && it.qty_received < it.qty_requested && (!it.has_shortage || (it.qty_received + it.qty_short < it.qty_requested)));
  const unpriced = items.filter((it) => it.grns.some((g) => g.unit_price == null) || it.issues.some((i) => i.unit_price == null));

  const closureReasons = [];
  if (openDiscrepancies.length > 0) {
    closureReasons.push(`${openDiscrepancies.length} delivery discrepancy${openDiscrepancies.length === 1 ? '' : 'ies'} open/investigating`);
  }
  if (uncollected.length > 0) {
    closureReasons.push(`${uncollected.length} item(s) remain on store shelf unissued to vehicle`);
  }
  if (pendingDel.length > 0) {
    closureReasons.push(`${pendingDel.length} line(s) have unfulfilled delivery without logged shortage or cancellation`);
  }

  const integrity = {
    is_safe_to_close: closureReasons.length === 0,
    can_close_mrn: closureReasons.length === 0,
    closure_reasons: closureReasons,
    uncollected_shelf_parts_count: uncollected.length,
    pending_delivery_count: pendingDel.length,
    unpriced_count: unpriced.length,
    open_discrepancies_count: openDiscrepancies.length,
  };

  const activeChainNo = chainNo || mrns.find((m) => m.chain_no)?.chain_no || mtns.find((t) => t.chain_no)?.chain_no || grns.find((g) => g.chain_no)?.chain_no || null;

  const allMrnLineIds = items.map((it) => it.mrn_line_id).filter(Boolean);
  const allGrnIds = grns.map((g) => g.id);
  const linePhotoMap = evidencePhotos.getBatchPhotos('mrn_line', allMrnLineIds);
  const grnPhotoMap = evidencePhotos.getBatchPhotos('grn', allGrnIds);

  for (const it of items) {
    it.request_photos = it.mrn_line_id ? (linePhotoMap.get(it.mrn_line_id) || []) : [];
    it.receipt_photos = (it.grns || []).flatMap((g) => grnPhotoMap.get(g.id) || []);
  }

  for (const g of grns) {
    g.photos = grnPhotoMap.get(g.id) || [];
  }

  res.json({
    root: { type: rootType, id: rootId },
    chain_no: activeChainNo,
    job,
    mrns,
    mtns,
    discrepancies,
    items,
    grns,
    issues,
    summary,
    integrity,
  });
}));

// Rebuild the item registry (new codes for anything not yet registered; existing codes kept).
router.post('/stock-items/sync', requireCap('stores.stock.rebuild'), asyncHandler((req, res) => {
  const rep = stock.syncItems();
  audit.record({ userId: req.user.id, entity: 'stock_items', action: 'sync', after: rep });
  res.json(rep);
}));

// Was this receipt bought for this job card — its request names the card, or the card already
// carries the received line? (What a partly closed card may still have handed over to it.)
function receiptIsJobs(grnId, jobId) {
  if (!grnId || !jobId) return false;
  return !!get(
    `SELECT 1 x FROM grn g JOIN mrn_lines ml ON ml.id = g.mrn_line_id JOIN mrn m ON m.id = ml.mrn_id
      WHERE g.id = ? AND (m.job_id = ? OR EXISTS (SELECT 1 FROM job_parts jp WHERE jp.mrn_line_id = ml.id AND jp.job_id = ?))`,
    grnId, jobId, jobId);
}

function checkFabricationOrStoreIssueAccess(user, targetPhysStoreId, jobId) {
  if (Number(targetPhysStoreId) === 1) {
    const context = require('../lib/context');
    const isMainStaff = context.isMainStoreUser(user);
    if (!jobId) {
      if (!isMainStaff) {
        const err = new Error('Issues without a job from Central Main Stores are limited to main-store staff.');
        err.status = 403;
        throw err;
      }
      return;
    }
    const j = get('SELECT id, type, workshop_id, issue_store_location_id FROM job_cards WHERE id = ?', jobId);
    if (!j) return;
    if (j.type === 'fabrication') {
      const isSiteUser = user.workshop_id && user.workshop_id !== 1 && !isMainStaff;
      let hasGrant = false;
      try {
        hasGrant = context.storeScopeFor(user).canAccess(1, 'issue');
      } catch {}
      if (!isMainStaff && !hasGrant) {
        const err = new Error('You do not have permission to issue materials from Central Main Stores.');
        err.status = 403;
        throw err;
      }
      if (isSiteUser && !hasGrant) {
        const err = new Error('Site users cannot issue materials for fabrication job cards from Central Main Stores.');
        err.status = 403;
        throw err;
      }
      return;
    }
    if (!isMainStaff) {
      let hasGrant = false;
      try {
        hasGrant = context.storeScopeFor(user).canAccess(1, 'issue');
      } catch {}
      if (!hasGrant) {
        const err = new Error('Issues from Central Main Stores are limited to main-store staff.');
        err.status = 403;
        throw err;
      }
    }
  }
}

function syncIssueToLedgers(issueId) {
  const iss = get(`
    SELECT i.*, si.is_general, si.balance AS item_balance, si.unit_cost
      FROM issues i
      LEFT JOIN store_items si ON si.id = i.store_item_id
     WHERE i.id = ?
  `, issueId);
  if (!iss || iss.source_table) return;

  const targetStoreId = iss.physical_store_id || iss.store_location_id;
  if (!targetStoreId) return; // Refuse to default physical_store_id to 2 or store_id to 1

  const lubricants = require('../lib/lubricants');
  const aliases = require('../lib/aliases');
  const cat = String(iss.category || '').toLowerCase();
  const desc = String(iss.description || '').trim();
  const d = desc.toUpperCase();

  // Cotton Waste is strictly a workshop consumable (General Items), never an oil/fluid
  const isCotton = d.includes('COTTON');

  let prodId = null;
  if (!isCotton) {
    const match = lubricants.resolveLubricant(desc, { record: false, on: iss.issue_date });
    if (match.resolved && match.productId) {
      prodId = match.productId;
    } else {
      if (d.includes('BREAK OIL') || d.includes('BRAKE OIL')) prodId = (get('SELECT id FROM products WHERE name LIKE \'%Brake Oil%\' LIMIT 1') || {}).id;
      else if (d.includes('RUBBER GREASE')) prodId = (get('SELECT id FROM products WHERE name = \'Rubber Grease\' LIMIT 1') || {}).id;
      else if (d.includes('WD-40') || d.includes('WD 40')) prodId = (get('SELECT id FROM products WHERE name = \'WD-40\' LIMIT 1') || {}).id;
      else if (d.includes('CV GREASE')) prodId = (get('SELECT id FROM products WHERE name = \'CV Grease\' LIMIT 1') || {}).id;
      else if (d.includes('COOLANT')) prodId = (get('SELECT id FROM products WHERE name = \'Coolant\' LIMIT 1') || {}).id;
      else if (d.includes('PETROL ENGINE OIL')) prodId = (get('SELECT id FROM products WHERE name = \'20W-50\' OR category = \'engine_oil\' LIMIT 1') || {}).id;
      else if (d.includes('GREASE') && !d.includes('SEAL') && !d.includes('GUN') && !d.includes('NOZZLE')) prodId = (get('SELECT id FROM products WHERE name = \'Grease\' LIMIT 1') || {}).id;
    }
  }

  if (prodId) {
    // If it is synced to oil stock_ledger, it must NEVER be in general_item_txns
    run('DELETE FROM general_item_txns WHERE source_issue_id = ?', iss.id);

    const already = get('SELECT id FROM stock_ledger WHERE source_issue_id = ?', iss.id);
    if (!already) {
      const prod = get('SELECT unit_price FROM products WHERE id = ?', prodId);
      const price = iss.unit_price != null && iss.unit_price > 0 ? iss.unit_price : (prod?.unit_price || 0);
      const prev = (get('SELECT balance_after FROM stock_ledger WHERE product_id = ? AND physical_store_id = ? ORDER BY txn_date DESC, id DESC LIMIT 1', prodId, targetStoreId) || {}).balance_after || 0;
      const newBal = prev - Math.abs(iss.qty);

      let assetId = iss.asset_id;
      if (!assetId && iss.job_id) {
        const j = get('SELECT asset_id FROM job_cards WHERE id = ?', iss.job_id);
        if (j && j.asset_id) assetId = j.asset_id;
      }
      if (!assetId && iss.purpose) {
        const r = aliases.resolveAsset(iss.purpose, { record: false });
        if (r.resolved && r.assetId) assetId = r.assetId;
      }

      run(`
        INSERT INTO stock_ledger (product_id, kind, qty, balance_after, unit_price, asset_id, project_id, project_id_source, job_id, consumer, mr_no, txn_date, store_id, physical_store_id, source_issue_id)
        VALUES (?, 'issue', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, prodId, -Math.abs(iss.qty), newBal, price, assetId || null, iss.project_id || null, iss.project_id_source || null, iss.job_id || null, iss.purpose || iss.description, iss.min_no || 'Store Issue', iss.issue_date, iss.store_id || null, targetStoreId, iss.id);
      run('UPDATE products SET stock_qty = COALESCE(stock_qty, 0) - ? WHERE id = ?', Math.abs(iss.qty), prodId);
    }
  } else {
    // Check if this issue is an MRN/GRN spare part handover, a filter, a battery/tyre, or already in job_parts
    const isHandover = iss.grn_id != null || iss.mrn_no != null || iss.mrn_line_id != null;
    const isFilter = cat === 'filters' || cat.includes('filter') || desc.toLowerCase().includes('filter');
    const isBatteryOrTyre = cat === 'battery' || cat.includes('tyre');
    const hasJobPart = iss.job_id && !!get(`
      SELECT 1 FROM job_parts
       WHERE job_id = ?
         AND (source_type = 'issue' OR mrn_line_id = ? OR LOWER(TRIM(description)) = LOWER(TRIM(?)))
       LIMIT 1
    `, iss.job_id, iss.id, desc);

    if (isHandover || isFilter || isBatteryOrTyre || hasJobPart) {
      // Must not be in general_item_txns
      run('DELETE FROM general_item_txns WHERE source_issue_id = ?', iss.id);
      return;
    }

    // General Items / Consumables / Hardware / Fasteners / Electrical / Bearings / Belts / Tools / Cotton Waste / etc.
    let storeItemId = iss.store_item_id;
    if (!storeItemId && desc) {
      const existing = get('SELECT id FROM store_items WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) LIMIT 1', desc);
      if (existing) {
        storeItemId = existing.id;
      } else {
        const ins = run(`
          INSERT INTO store_items (name, category, unit, rack, is_general, balance, unit_cost)
          VALUES (?, COALESCE(?, 'General Items'), 'nos', 'General', 1, 0, ?)
        `, desc, iss.category || 'General Items', iss.unit_price || 0);
        storeItemId = ins.lastInsertRowid;
      }
      run('UPDATE issues SET store_item_id = ? WHERE id = ?', storeItemId, iss.id);
    }

    if (storeItemId) {
      run('UPDATE store_items SET is_general = 1 WHERE id = ? AND is_general = 0', storeItemId);
      const already = get('SELECT id FROM general_item_txns WHERE source_issue_id = ?', iss.id);
      if (!already) {
        const prev = (get('SELECT balance_after FROM general_item_txns WHERE store_item_id = ? AND physical_store_id = ? ORDER BY txn_date DESC, id DESC LIMIT 1', storeItemId, targetStoreId) || {}).balance_after || 0;
        const newBal = prev - Math.abs(iss.qty);
        const si = get('SELECT unit_cost FROM store_items WHERE id = ?', storeItemId);
        const price = iss.unit_price != null && iss.unit_price > 0 ? iss.unit_price : (si?.unit_cost || 0);

        let assetId = iss.asset_id;
        if (!assetId && iss.job_id) {
          const j = get('SELECT asset_id FROM job_cards WHERE id = ?', iss.job_id);
          if (j && j.asset_id) assetId = j.asset_id;
        }
        if (!assetId && iss.purpose) {
          const r = aliases.resolveAsset(iss.purpose, { record: false });
          if (r.resolved && r.assetId) assetId = r.assetId;
        }

        run(`
          INSERT INTO general_item_txns (store_item_id, txn_type, qty, balance_after, unit_price, asset_id, project_id, project_id_source, job_id, ref, txn_date, store_id, physical_store_id, source_issue_id)
          VALUES (?, 'issue', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, storeItemId, -Math.abs(iss.qty), newBal, price, assetId || null, iss.project_id || null, iss.project_id_source || null, iss.job_id || null, iss.min_no || iss.purpose || 'Store Issue', iss.issue_date, iss.store_id || null, targetStoreId, iss.id);
        run('UPDATE store_items SET balance = COALESCE(balance, 0) - ? WHERE id = ?', Math.abs(iss.qty), storeItemId);
      }
    }
  }
}

function syncMtnStock(mtnId) {
  let claim;
  try {
    claim = run("UPDATE mtn SET stock_synced_at = datetime('now') WHERE id = ? AND stock_synced_at IS NULL", mtnId);
  } catch (err) {
    if (/no such column: stock_synced_at/i.test(err.message)) {
      run('ALTER TABLE mtn ADD COLUMN stock_synced_at TEXT');
      claim = run("UPDATE mtn SET stock_synced_at = datetime('now') WHERE id = ? AND stock_synced_at IS NULL", mtnId);
    } else {
      throw err;
    }
  }
  if (!claim || claim.changes !== 1) return;

  const m = get('SELECT id, txn_date, mtn_no, from_store_id, to_store_id, from_store_location_id, to_store_location_id FROM mtn WHERE id = ?', mtnId);
  const lines = all('SELECT * FROM mtn_lines WHERE mtn_id = ?', mtnId);
  const lubricants = require('../lib/lubricants');
  for (const l of lines) {
    const fromStoreLocId = l.from_store_location_id || (m && m.from_store_location_id) || 2;
    const fromStoreId = l.from_store_id || (m && m.from_store_id) || 1;

    if (l.store_item_id) {
      const prev = (get('SELECT balance_after FROM general_item_txns WHERE store_item_id = ? AND physical_store_id = ? ORDER BY txn_date DESC, id DESC LIMIT 1', l.store_item_id, fromStoreLocId) || {}).balance_after || 0;
      const newBal = prev - l.qty;
      run(`INSERT INTO general_item_txns (store_item_id, txn_type, qty, balance_after, unit_price, ref, txn_date, store_id, physical_store_id, mtn_id)
           VALUES (?, 'issue', ?, ?, ?, ?, ?, ?, ?, ?)`,
        l.store_item_id, -l.qty, newBal, l.value, 'MTN Transfer', m ? m.txn_date : new Date().toISOString().slice(0, 10), fromStoreId, fromStoreLocId, mtnId);
      const siLink = get('SELECT sk.id, sk.part_number FROM store_items si JOIN stock_items sk ON sk.id = si.stock_item_id WHERE si.id = ?', l.store_item_id);
      if (siLink && siLink.part_number && l.qty > 0) {
        partLedger.postStockTransaction({
          stockItemId: siLink.id, storeId: fromStoreLocId, txnType: 'TRANSFER_OUT', qtyDelta: -Math.abs(Number(l.qty)),
          unitCost: l.value || null, refType: 'mtn', refId: mtnId, refNo: m ? m.mtn_no : `MTN-${mtnId}`,
          notes: `Transfer out to ${l.to_location || 'destination store'}`, allowNegative: true,
        });
      }
    } else {
      const match = lubricants.resolveLubricant(l.description, { record: false });
      if (match.resolved && match.productId) {
        const prev = (get('SELECT balance_after FROM stock_ledger WHERE product_id = ? AND physical_store_id = ? ORDER BY txn_date DESC, id DESC LIMIT 1', match.productId, fromStoreLocId) || {}).balance_after || 0;
        const newBal = prev - l.qty;
        run(`INSERT INTO stock_ledger (product_id, kind, qty, balance_after, unit_price, consumer, mtn_no, txn_date, store_id, physical_store_id, mtn_id)
             VALUES (?, 'issue', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          match.productId, -l.qty, newBal, l.value, l.to_location || 'Site Transfer', m ? m.mtn_no : null, m ? m.txn_date : new Date().toISOString().slice(0, 10), fromStoreId, fromStoreLocId, mtnId);
        const pLink = get('SELECT sk.id, sk.part_number FROM products p JOIN stock_items sk ON sk.id = p.stock_item_id WHERE p.id = ?', match.productId);
        if (pLink && pLink.part_number && l.qty > 0) {
          partLedger.postStockTransaction({
            stockItemId: pLink.id, storeId: fromStoreLocId, txnType: 'TRANSFER_OUT', qtyDelta: -Math.abs(Number(l.qty)),
            unitCost: l.value || null, refType: 'mtn', refId: mtnId, refNo: m ? m.mtn_no : `MTN-${mtnId}`,
            notes: `Lubricant transfer out to ${l.to_location || 'destination store'}`, allowNegative: true,
          });
        }
      }
    }
  }
}

function syncMtnReceiveStock(mtnId) {
  let claim;
  try {
    claim = run("UPDATE mtn SET receive_stock_synced_at = datetime('now') WHERE id = ? AND receive_stock_synced_at IS NULL", mtnId);
  } catch (err) {
    if (/no such column: receive_stock_synced_at/i.test(err.message)) {
      run('ALTER TABLE mtn ADD COLUMN receive_stock_synced_at TEXT');
      claim = run("UPDATE mtn SET receive_stock_synced_at = datetime('now') WHERE id = ? AND receive_stock_synced_at IS NULL", mtnId);
    } else {
      throw err;
    }
  }
  if (!claim || claim.changes !== 1) return;

  const m = get('SELECT id, txn_date, mtn_no, from_store_id, to_store_id, from_store_location_id, to_store_location_id FROM mtn WHERE id = ?', mtnId);
  const lines = all('SELECT * FROM mtn_lines WHERE mtn_id = ?', mtnId);
  const lubricants = require('../lib/lubricants');
  for (const l of lines) {
    const toStoreLocId = l.to_store_location_id || (m && m.to_store_location_id);
    const toStoreId = l.to_store_id || (m && m.to_store_id) || 1;
    const inQty = (l.qty_received != null && Number(l.qty_received) >= 0) ? Number(l.qty_received) : Number(l.qty || 0);
    if (!(inQty > 0)) continue;

    if (l.store_item_id) {
      const prev = (get('SELECT balance_after FROM general_item_txns WHERE store_item_id = ? AND physical_store_id = ? ORDER BY txn_date DESC, id DESC LIMIT 1', l.store_item_id, toStoreLocId) || {}).balance_after || 0;
      const newBal = prev + inQty;
      run(`INSERT INTO general_item_txns (store_item_id, txn_type, qty, balance_after, unit_price, ref, txn_date, store_id, physical_store_id, mtn_id)
           VALUES (?, 'receipt', ?, ?, ?, ?, ?, ?, ?, ?)`,
        l.store_item_id, inQty, newBal, l.value, 'MTN Transfer', m ? m.txn_date : new Date().toISOString().slice(0, 10), toStoreId, toStoreLocId, mtnId);
      const siLink = get('SELECT sk.id, sk.part_number FROM store_items si JOIN stock_items sk ON sk.id = si.stock_item_id WHERE si.id = ?', l.store_item_id);
      if (siLink && siLink.part_number && toStoreLocId) {
        partLedger.postStockTransaction({
          stockItemId: siLink.id, storeId: toStoreLocId, txnType: 'TRANSFER_IN', qtyDelta: Math.abs(inQty),
          unitCost: l.value || null, refType: 'mtn', refId: mtnId, refNo: m ? m.mtn_no : `MTN-${mtnId}`,
          notes: 'Transfer accepted into destination store',
        });
      }
    } else {
      const match = lubricants.resolveLubricant(l.description, { record: false });
      if (match.resolved && match.productId) {
        const prev = (get('SELECT balance_after FROM stock_ledger WHERE product_id = ? AND physical_store_id = ? ORDER BY txn_date DESC, id DESC LIMIT 1', match.productId, toStoreLocId) || {}).balance_after || 0;
        const newBal = prev + inQty;
        run(`INSERT INTO stock_ledger (product_id, kind, qty, balance_after, unit_price, consumer, mtn_no, txn_date, store_id, physical_store_id, mtn_id)
             VALUES (?, 'receipt', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          match.productId, inQty, newBal, l.value, 'Site Transfer', m ? m.mtn_no : null, m ? m.txn_date : new Date().toISOString().slice(0, 10), toStoreId, toStoreLocId, mtnId);
        const pLink = get('SELECT sk.id, sk.part_number FROM products p JOIN stock_items sk ON sk.id = p.stock_item_id WHERE p.id = ?', match.productId);
        if (pLink && pLink.part_number && toStoreLocId) {
          partLedger.postStockTransaction({
            stockItemId: pLink.id, storeId: toStoreLocId, txnType: 'TRANSFER_IN', qtyDelta: Math.abs(inQty),
            unitCost: l.value || null, refType: 'mtn', refId: mtnId, refNo: m ? m.mtn_no : `MTN-${mtnId}`,
            notes: 'Lubricant transfer accepted into destination store',
          });
        }
      }
    }
  }
}

/**
 * Strict Issue Gate (Two-Gate MRN -> Issue workflow):
 * Blocks completing any stock issue unless each line is either:
 *   (a) Linked to a valid stock_items row that has a unique assigned part_number ('MAPPED'), OR
 *   (b) Explicitly flagged as a Direct Purchase / Non-Stock item ('NON_STOCK') with a reason.
 */
function enforceStrictIssueMapping({
  lineIndex = 0,
  grnRec = null,
  stockItemId = null,
  storeItemId = null,
  mappingStatus = null,
  nonStockReason = null,
  description = '',
} = {}) {
  const explicitMode = String(mappingStatus || '').trim().toUpperCase();
  const effectiveMode = explicitMode || (grnRec && grnRec.mapping_status === 'NON_STOCK' ? 'NON_STOCK' : '');

  if (effectiveMode === 'NON_STOCK') {
    const reason = clean(nonStockReason) || (grnRec && clean(grnRec.non_stock_reason)) || null;
    if (!reason) {
      const err = new Error(`Line ${lineIndex + 1} (${description || 'item'}): provide a reason when issuing as Direct / Non-Stock.`);
      err.status = 400;
      err.data = { code: 'NON_STOCK_REASON_REQUIRED', line_index: lineIndex };
      throw err;
    }
    return {
      mode: 'NON_STOCK',
      stock_item_id: null,
      store_item_id: null,
      part_number: null,
      mapping_status: 'NON_STOCK',
      non_stock_reason: reason,
      stock_item: null,
    };
  }

  let resolvedSkId = toInt(stockItemId) || (grnRec && toInt(grnRec.stock_item_id)) || null;
  let resolvedSiId = toInt(storeItemId) || (grnRec && toInt(grnRec.store_item_id)) || null;
  if (!resolvedSkId && resolvedSiId) {
    const si = get('SELECT stock_item_id FROM store_items WHERE id = ?', resolvedSiId);
    if (si && si.stock_item_id) resolvedSkId = si.stock_item_id;
  }

  if (!resolvedSkId) {
    const err = new Error(`Line ${lineIndex + 1} ("${description || 'item'}") is not linked to a Stock Part Number. Map it to a Stock Part Number, Quick-Create a stock item, or flag it as Direct / Non-Stock before issuing.`);
    err.status = 409;
    err.data = {
      code: 'STOCK_MAPPING_REQUIRED',
      line_index: lineIndex,
      grn_id: grnRec ? grnRec.grn_id : null,
      mrn_line_id: grnRec ? grnRec.mrn_line_id : null,
      description: description || (grnRec && grnRec.description) || '',
    };
    throw err;
  }

  const sk = get('SELECT * FROM stock_items WHERE id = ?', resolvedSkId);
  if (!sk) {
    const err = new Error(`Line ${lineIndex + 1}: Stock item #${resolvedSkId} no longer exists.`);
    err.status = 404;
    err.data = { code: 'STOCK_MAPPING_REQUIRED', line_index: lineIndex };
    throw err;
  }

  if (!sk.part_number || !sk.part_number_norm) {
    const err = new Error(`Line ${lineIndex + 1} ("${sk.name}") does not have a unique Part Number assigned yet. Assign a Part Number in Stock Master or map to a numbered SKU first.`);
    err.status = 409;
    err.data = {
      code: 'PART_NUMBER_REQUIRED',
      line_index: lineIndex,
      stock_item_id: sk.id,
      grn_id: grnRec ? grnRec.grn_id : null,
      mrn_line_id: grnRec ? grnRec.mrn_line_id : null,
      description: sk.name,
    };
    throw err;
  }

  if (!resolvedSiId && sk.source_table === 'store_items') resolvedSiId = sk.source_id;
  return {
    mode: 'MAPPED',
    stock_item_id: sk.id,
    store_item_id: resolvedSiId,
    part_number: sk.part_number,
    mapping_status: 'MAPPED',
    non_stock_reason: null,
    stock_item: sk,
  };
}

// ---- Issue stock ------------------------------------------------------------
// Several lines in one go, against a job card OR a vehicle (either is enough).
// Strictly enforces unique Part Number linkage (or explicit NON_STOCK flag), captures recipient
// name (received_by), and commits MIN + issues + immutable stock_transactions atomically.
router.post('/stock-issue', requireCap('stores.stock_issue'), atomic('stock_issue', (req, res) => {
  const b = req.body || {};
  const lines = Array.isArray(b.lines) ? b.lines : [];
  if (!lines.length) return res.status(400).json({ error: 'Add at least one item to issue' });

  let jobId = toInt(b.job_id) || null;
  let assetId = toInt(b.asset_id) || null;
  if (!jobId && !assetId) return res.status(400).json({ error: 'Choose the job card or the vehicle this issue is for' });

  // Every issue must land on a cost object, or its money is invisible to the job-based
  // reports. A job card knows its own vehicle; a bare vehicle is resolved to that
  // vehicle's open card, falling back to the General Workshop container.
  let landedOn = null;
  let jobCardObj = null;
  if (jobId) {
    const j = get('SELECT id, job_no, status, asset_id, partial_closed_at, type, issue_store_location_id FROM job_cards WHERE id = ?', jobId);
    jobCardObj = j;
    if (!j) return res.status(400).json({ error: 'Unknown job card' });
    // A closed card can still take a late issue, but only deliberately (jobstate.checkAdd). A partly
    // closed one takes only what was received against its OWN requests — nothing else off the shelf.
    const ownReceipts = lines.every((ln) => ln.grn_id && receiptIsJobs(toInt(ln.grn_id), jobId));
    { const g = jobstate.checkAdd(j, 'issue', { user: req.user, allowClosed: !!b.allow_closed, ownReceipts }); if (!g.ok) return res.status(g.status).json(g.body); }
    if (!assetId) assetId = j.asset_id;
  } else {
    const open = jobstate.openJobFor(assetId);
    jobId = open ? open.id : generalWorkshopJobId(req.user);
    landedOn = open ? open.job_no : 'General Workshop';
  }
  // Stage 3: someone outside head office and the store issues only to their own workshop's cards.
  { const no = scope.jobRefusal(req.user, jobId); if (no) return res.status(403).json(no); }
  const issueDate = /^\d{4}-\d{2}-\d{2}$/.test(String(b.issue_date || '')) ? b.issue_date : new Date().toISOString().slice(0, 10);
  const issuedBy = clean(b.issued_by) || (req.user ? (req.user.fullName || req.user.username) : null);
  const receivedBy = clean(b.received_by);
  if (!receivedBy) {
    return res.status(400).json({ error: 'Recipient Name (item getting person) is required.' });
  }
  const [yr, mo] = issueDate.split('-').map((n) => parseInt(n, 10)); // rollup period
  const validPeriod = yr >= 1900 && mo >= 1 && mo <= 12;

  let minNo = clean(b.min_no);
  if (!minNo) minNo = 'MIN-' + nextMinNo();
  const purposeText = clean(b.purpose) || landedOn || (jobId ? `Job Card ${jobId}` : 'Store Issue');

  const done = [];
  const warnings = [];
  const skipped = [];
  // Stage 4: the store it all comes out of — the job card's workshop's (a received line: the store
  // that received it, stamped on the issue row itself).
  const isFabricationCard = jobCardObj && jobCardObj.type === 'fabrication';
  const fabStoreId = isFabricationCard ? (jobCardObj.issue_store_location_id || 1) : null;
  const targetPhysStoreId = fabStoreId || (b.physical_store_id ? toInt(b.physical_store_id) : (req.user?.activeStoreId || partLedger.defaultStoreId()));
  const stockIssueScope = require('../lib/context').storeScopeFor(req.user);
  stockIssueScope.assertAccess(targetPhysStoreId, 'issue');
  checkFabricationOrStoreIssueAccess(req.user, targetPhysStoreId, jobId);

  const multiStore = stores.isMulti();
  const issueStore = stores.forEntry(req.user, jobId, issueDate);
  let minId = null;

  // Hand over something that was bought for this vehicle (GRN receipt line).
  const issueReceivedLine = (ln, qty, lineIndex) => {
    const rec = stock.receivedLine(toInt(ln.grn_id));
    if (!rec) { skipped.push(`receipt ${ln.grn_id} no longer exists — nothing issued for it`); return; }
    const mapping = enforceStrictIssueMapping({
      lineIndex,
      grnRec: rec,
      stockItemId: ln.stock_item_id,
      storeItemId: ln.store_item_id,
      mappingStatus: ln.mapping_status,
      nonStockReason: ln.non_stock_reason || ln.note,
      description: rec.description,
    });

    // If the storekeeper passed an updated stock_item_id or NON_STOCK flag inline, persist it onto mrn_line & grn
    if (rec.mrn_line_id && ((ln.stock_item_id && Number(ln.stock_item_id) !== Number(rec.stock_item_id)) || ln.mapping_status === 'NON_STOCK')) {
      partLedger.mapMrnLineToStock(rec.mrn_line_id, {
        stock_item_id: mapping.stock_item_id,
        mapping_status: mapping.mapping_status,
        non_stock_reason: mapping.non_stock_reason,
      }, req.user);
    }

    const onShelf = get("SELECT section, item_key, counts FROM stock_moves WHERE source_table = 'grn' AND source_id = ? AND kind = 'in' LIMIT 1", rec.grn_id);
    if (onShelf) Object.assign(rec, { section: onShelf.section, item_key: onShelf.item_key, counts: onShelf.counts });
    const price = ln.unit_price === '' || ln.unit_price == null ? rec.unit_price : toNum(ln.unit_price);
    const linePrice = price == null ? null : n2price(price);
    const lineTotal = linePrice == null ? null : Math.round(qty * linePrice * 100) / 100;
    if (qty > rec.remaining + 0.001) {
      if (stockRule.since(rec.store_id, rec.section)) {
        const e = new Error(`${rec.description}: only ${rec.remaining} of MRN ${rec.mrn_no} is left to issue.`); e.status = 409; throw e;
      }
      warnings.push(`${rec.description}: issuing ${qty} but only ${rec.remaining} of MRN ${rec.mrn_no} is left`);
    }
    const cat = categories.resolve({ category: rec.category || SECTION_CATEGORY[rec.section] });

    let physStoreId = fabStoreId || rec.physical_store_id || targetPhysStoreId;
    let legStoreId = isFabricationCard ? 1 : (rec.store_id || storeLocations.resolveLegacyStoreId(physStoreId) || 1);
    const issSite = siteAttribution.resolveSiteAtDate(assetId, issueDate, {
      explicitProjectId: toInt(ln.project_id || b.project_id),
      jobCardId: jobId,
      physicalStoreId: physStoreId,
    });
    const info = run(
      `INSERT INTO issues (
         asset_id, project_id, project_id_source, job_id, grn_id, mrn_line_id, mrn_no,
         store_item_id, stock_item_id, part_number, mapping_status, non_stock_reason,
         description, unit, qty, unit_price, line_total, issue_date, issued_by, received_by,
         category, category_id, min_id, min_no, purpose, physical_store_id, store_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      assetId, issSite.project_id, issSite.project_id_source, jobId, rec.grn_id, rec.mrn_line_id || null, rec.mrn_no || null,
      mapping.store_item_id, mapping.stock_item_id, mapping.part_number, mapping.mapping_status, mapping.non_stock_reason,
      rec.description, rec.unit || 'nos', qty, linePrice, lineTotal, issueDate, issuedBy, receivedBy,
      cat.category, cat.category_id, minId, minNo, clean(ln.note) || purposeText, physStoreId, legStoreId);

    const alreadyCosted = get(
      "SELECT 1 v FROM job_parts WHERE mrn_line_id = ? AND source_type = 'grn' LIMIT 1", rec.mrn_line_id);
    if (!alreadyCosted) {
      run(
        `INSERT INTO job_parts (job_id, source_type, source_id, mrn_line_id, description, qty, unit_price, is_external_repair)
         VALUES (?, 'issue', ?, ?, ?, ?, ?, 0)`,
        jobId, info.lastInsertRowid, rec.mrn_line_id, rec.description, qty, linePrice);
    }

    const lineCost = qty * (linePrice || 0);
    const isLubeIssue = String(cat.category || '').toLowerCase().includes('lubric') || String(cat.category || '').toLowerCase().includes('oil');
    if (assetId && validPeriod && lineCost) {
      run(
        `INSERT INTO vehicle_monthly_costs (asset_id, year, month, ${isLubeIssue ? 'oil_cost' : 'parts_cost'}, total_cost)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(asset_id, year, month) DO UPDATE SET
           ${isLubeIssue ? 'oil_cost = oil_cost + excluded.oil_cost' : 'parts_cost = parts_cost + excluded.parts_cost'},
           total_cost = total_cost + excluded.total_cost,
           updated_at = datetime('now')`,
        assetId, yr, mo, lineCost, lineCost);
    }

    let ledBalAfter = Math.round((rec.remaining - qty) * 100) / 100;
    let ledBalBefore = rec.remaining;

    if (mapping.mode === 'MAPPED') {
      const stx = partLedger.postStockTransaction({
        stockItemId: mapping.stock_item_id,
        storeId: physStoreId,
        txnType: 'ISSUE_OUT',
        qtyDelta: -qty,
        unitCost: linePrice,
        refType: 'issue',
        refId: info.lastInsertRowid,
        refNo: minNo,
        jobId,
        assetId,
        recipientName: receivedBy,
        notes: [rec.mrn_no ? `MRN ${rec.mrn_no}` : null, clean(ln.note)].filter(Boolean).join(' · ') || purposeText,
        actor: req.user,
        allowNegative: !!b.allow_negative_override,
      });
      ledBalBefore = stx.transaction.balance_before;
      ledBalAfter = stx.transaction.balance_after;

      run(
        `INSERT INTO stock_moves (section, kind, item_key, item_name, qty, unit_price, txn_date,
                                  asset_id, job_id, mrn_line_id, grn_id, store_item_id, ref, note, source_table, source_id, counts, store_id, physical_store_id)
         VALUES (?, 'out', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'issues', ?, ?, ?, ?)`,
        rec.section, rec.item_key, rec.description, qty, linePrice, issueDate,
        assetId, jobId, rec.mrn_line_id, rec.grn_id, mapping.store_item_id,
        rec.mrn_no ? 'MRN ' + rec.mrn_no : mapping.part_number, clean(ln.note) || null, info.lastInsertRowid, rec.counts,
        legStoreId, physStoreId);
      syncIssueToLedgers(info.lastInsertRowid);
    }

    if (rec.mrn_line_id) {
      supplyRoutes.onIssueCreated(rec.mrn_line_id, qty);
      partLedger.syncReservationForMrnLine(rec.mrn_line_id, physStoreId);
    }

    done.push({
      issue_id: info.lastInsertRowid,
      part_number: mapping.part_number,
      mapping_status: mapping.mapping_status,
      code: mapping.part_number || ('MRN ' + rec.mrn_no),
      name: rec.description,
      section: rec.section,
      qty,
      unit_price: linePrice,
      line_total: lineTotal,
      received_by: receivedBy,
      from_receipt: true,
      costed_now: !alreadyCosted,
      balance_before: ledBalBefore,
      balance_after: ledBalAfter,
    });
  };

  tx(() => {
    const minInfo = run(
      `INSERT INTO min_notes (min_no, issue_date, asset_id, job_id, purpose, requested_by, approved_by, received_by, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      minNo, issueDate, assetId, jobId, purposeText,
      issuedBy || req.user.fullName || req.user.username, 'Store Supervisor', receivedBy, 'issued'
    );
    minId = minInfo.lastInsertRowid;

    for (let idx = 0; idx < lines.length; idx++) {
      const ln = lines[idx];
      const qty = toNum(ln.qty, 0);
      if (!(qty > 0)) continue;

      if (ln.grn_id) { issueReceivedLine(ln, qty, idx); continue; }

      const mapping = enforceStrictIssueMapping({
        lineIndex: idx,
        stockItemId: ln.stock_item_id,
        storeItemId: ln.store_item_id,
        mappingStatus: ln.mapping_status,
        nonStockReason: ln.non_stock_reason || ln.note,
        description: clean(ln.description) || clean(ln.name) || '',
      });

      const item = mapping.stock_item;
      const itemName = item ? item.name : (clean(ln.description) || clean(ln.name) || 'Direct Purchase Item');
      const itemUnit = item ? (item.unit || 'nos') : (clean(ln.unit) || 'nos');
      const itemSection = item ? item.section : 'general';
      const price = ln.unit_price === '' || ln.unit_price == null ? (item ? item.unit_price : null) : toNum(ln.unit_price);
      const linePrice = price == null ? null : n2price(price);
      const lineTotal = linePrice == null ? null : Math.round(qty * linePrice * 100) / 100;
      const cat = categories.resolve({ category_id: ln.category_id || (item && item.category_id), category: ln.category || SECTION_CATEGORY[itemSection] });

      let physStoreId = fabStoreId || targetPhysStoreId;
      let legStoreId = isFabricationCard ? 1 : (storeLocations.resolveLegacyStoreId(physStoreId) || issueStore || 1);
      const catIssSite = siteAttribution.resolveSiteAtDate(assetId, issueDate, {
        explicitProjectId: toInt(ln.project_id || b.project_id),
        jobCardId: jobId,
        physicalStoreId: physStoreId,
      });
      const mrnLineId = toInt(ln.mrn_line_id) || null;
      const info = run(
        `INSERT INTO issues (
           asset_id, project_id, project_id_source, job_id, mrn_line_id,
           store_item_id, stock_item_id, part_number, mapping_status, non_stock_reason,
           description, unit, qty, unit_price, line_total, issue_date, issued_by, received_by,
           category, category_id, min_id, min_no, purpose, physical_store_id, store_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        assetId, catIssSite.project_id, catIssSite.project_id_source, jobId, mrnLineId,
        mapping.store_item_id, mapping.stock_item_id, mapping.part_number, mapping.mapping_status, mapping.non_stock_reason,
        itemName, itemUnit, qty, linePrice, lineTotal, issueDate, issuedBy, receivedBy,
        cat.category, cat.category_id, minId, minNo, clean(ln.note) || purposeText, physStoreId, legStoreId);

      run(
        `INSERT INTO job_parts (job_id, source_type, source_id, mrn_line_id, description, qty, unit_price, is_external_repair)
         VALUES (?, 'issue', ?, ?, ?, ?, ?, 0)`,
        jobId, info.lastInsertRowid, mrnLineId, itemName, qty, linePrice);
      const lineCost = qty * (linePrice || 0);
      const isLubeIssue = String(cat.category || '').toLowerCase().includes('lubric') || String(cat.category || '').toLowerCase().includes('oil');
      if (assetId && validPeriod) {
        run(
        `INSERT INTO vehicle_monthly_costs (asset_id, year, month, ${isLubeIssue ? 'oil_cost' : 'parts_cost'}, total_cost)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(asset_id, year, month) DO UPDATE SET
           ${isLubeIssue ? 'oil_cost = oil_cost + excluded.oil_cost' : 'parts_cost = parts_cost + excluded.parts_cost'},
           total_cost = total_cost + excluded.total_cost,
           updated_at = datetime('now')`,
        assetId, yr, mo, lineCost, lineCost);
      }

      let before = 0;
      let after = 0;
      if (mapping.mode === 'MAPPED' && item) {
        const stx = partLedger.postStockTransaction({
          stockItemId: item.id,
          storeId: physStoreId,
          txnType: 'ISSUE_OUT',
          qtyDelta: -qty,
          unitCost: linePrice,
          refType: 'issue',
          refId: info.lastInsertRowid,
          refNo: minNo,
          jobId,
          assetId,
          recipientName: receivedBy,
          notes: clean(ln.note) || purposeText,
          actor: req.user,
          allowNegative: !!b.allow_negative_override,
        });
        before = stx.transaction.balance_before;
        after = stx.transaction.balance_after;

        run(
          `INSERT INTO stock_moves (section, kind, item_key, item_name, qty, unit_price, txn_date,
                                    asset_id, job_id, mrn_line_id, store_item_id, ref, note, source_table, source_id, counts, store_id, physical_store_id)
           VALUES (?, 'out', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'issues', ?, 1, ?, ?)`,
          item.section, item.item_key, item.name, qty, linePrice, issueDate,
          assetId, jobId, mrnLineId, mapping.store_item_id,
          item.part_number || item.code, clean(ln.note) || null, info.lastInsertRowid, legStoreId, physStoreId);
        syncIssueToLedgers(info.lastInsertRowid);
        if (after < 0) warnings.push(`${item.part_number} ${item.name}: stock is now ${after}`);
      }

      if (mrnLineId) {
        supplyRoutes.onIssueCreated(mrnLineId, qty);
        partLedger.syncReservationForMrnLine(mrnLineId, physStoreId);
      }

      done.push({
        issue_id: info.lastInsertRowid,
        part_number: mapping.part_number,
        mapping_status: mapping.mapping_status,
        code: mapping.part_number || 'NON-STOCK',
        name: itemName,
        section: itemSection,
        qty,
        unit_price: linePrice,
        line_total: lineTotal,
        received_by: receivedBy,
        balance_before: before,
        balance_after: after,
        store: multiStore ? stores.label(issueStore) : undefined,
      });
    }
    if (!done.length) {
      const err = new Error(skipped.length ? skipped.join('; ') : 'Nothing to issue — pick an item and a quantity');
      err.status = 400;
      throw err;
    }
  });
  for (const s of skipped) warnings.push(s);

  try { costing.refreshJobTotals(jobId); } catch (e) { /* non-fatal */ }
  audit.record({ userId: req.user.id, entity: 'issues', action: 'issue', after: { job_id: jobId, asset_id: assetId, lines: done.length, min_no: minNo, received_by: receivedBy } });
  emitter.emit('dashboard_refresh', { reason: 'stock_issue' });
  emitter.emit('stock_updated', { min_id: minId, min_no: minNo, action: 'issue' });
  res.status(201).json({ ok: true, min_id: minId, min_no: minNo, received_by: receivedBy, issued: done, warnings, landed_on: landedOn });
}));

// ---- Bulk save for the Receiving & Prices workspace ------------------------
// One request for a screenful of edits, instead of a popup per row. Both are transactional:
// either the whole batch lands or nothing does.

// Price (and invoice details) for many existing receipts at once.
// Body: { rows: [{ id, unit_price, supplier?, invoice_no?, invoice_date?, purchase_source? }] }
router.post('/grn/bulk-price', requireCap('stores.grn.edit'), atomic('grn_bulk_price', (req, res) => {
  const rows = Array.isArray(req.body && req.body.rows) ? req.body.rows : [];
  if (!rows.length) return res.status(400).json({ error: 'Nothing to save' });
  for (const r of rows) {
    if (r && r.unit_price !== undefined && r.unit_price !== '' && r.unit_price !== null) {
      const p = Number(r.unit_price);
      if (!Number.isFinite(p) || p < 0) {
        return res.status(400).json({ error: `Invalid unit_price for GRN #${r.id || '?'}: must be a non-negative number` });
      }
    }
  }
  let saved = 0;
  let jobsRefreshed = 0;
  let jobPartsUpdated = 0;
  const touched = [];
  tx(() => {
    for (const r of rows) {
      const id = toInt(r.id);
      if (!id) continue;
      const before = get('SELECT id, unit_price, priced_at FROM grn WHERE id = ?', id);
      if (!before) continue;
      if (receiptRefusal(req.user, id)) continue;   // Step 2c: another workshop's receipt is left alone
      const sets = [], params = [];
      if (r.unit_price !== undefined) {
        sets.push('unit_price = ?');
        params.push(r.unit_price === '' || r.unit_price === null ? null : toNum(r.unit_price));
      }
      for (const c of ['supplier', 'invoice_no', 'invoice_date', 'grn_no', 'grn_date', 'delivery_date']) {
        if (r[c] !== undefined) { sets.push(c + ' = ?'); params.push(r[c] === '' ? null : String(r[c])); }
      }
      if (r.purchase_source !== undefined) {
        const s = r.purchase_source || null;
        if (s && !PURCHASE_SOURCES.includes(s)) continue;
        sets.push('purchase_source = ?'); params.push(s);
        sets.push('purchase_source_norm = ?'); params.push(purchaseSourceNorm(s));
      }
      // Stamp the moment a price first lands, so "awaiting price" ages honestly.
      if (r.unit_price !== undefined && r.unit_price !== '' && r.unit_price !== null
          && before.unit_price == null && before.priced_at == null) sets.push("priced_at = datetime('now')");
      if (!sets.length) continue;
      run(`UPDATE grn SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
      if (Array.isArray(r.attachments) && r.attachments.length) {
        evidencePhotos.saveBatchGrnAttachments({
          grnIds: [id],
          attachments: r.attachments,
          defaultKind: 'invoice',
          userId: req.user ? req.user.id : null
        });
      }
      if (r.unit_price !== undefined && r.unit_price !== '' && r.unit_price !== null) {
        const casc = cascadeGrnPrice(id, r.unit_price);
        if (casc) {
          jobsRefreshed += casc.jobsRefreshed || 0;
          jobPartsUpdated += casc.jobPartsUpdated || 0;
        }
      }
      touched.push(id); saved++;
    }
    if (touched.length) stock.sync({ grn: touched });      // the price and date the shelf carries
  });
  if (saved) audit.record({ userId: req.user.id, entity: 'grn', action: 'bulk_price', after: { count: saved, jobs_refreshed: jobsRefreshed, job_parts_updated: jobPartsUpdated, ids: touched.slice(0, 50) } });
  res.json({ ok: true, saved, jobs_refreshed: jobsRefreshed, job_parts_updated: jobPartsUpdated });
}));

// Receive many MRN lines at once (one row per line the storekeeper filled in).
// Body: { rows: [{ mrn_line_id, qty, unit_price?, supplier?, invoice_no?, invoice_date?,
//                  delivery_date?, grn_no?, purchase_source? }] }
router.post('/grn/bulk-receive', requireCap('stores.grn.receive'), atomic('grn_bulk_receive', (req, res) => {
  const rows = Array.isArray(req.body && req.body.rows) ? req.body.rows : [];
  if (!rows.length) return res.status(400).json({ error: 'Nothing to receive' });
  const bulkPhysStoreId = req.body.physical_store_id != null && req.body.physical_store_id !== ''
    ? toInt(req.body.physical_store_id)
    : (req.body.store_location_id != null && req.body.store_location_id !== '' ? toInt(req.body.store_location_id) : null);
  const created = [];
  const mrnIds = new Set();
  const skipped = [];
  tx(() => {
    for (const r of rows) {
      const lineId = toInt(r.mrn_line_id);
      const qty = toNum(r.qty, 0);
      if (!lineId || !(qty > 0)) continue;
      const line = get('SELECT id, mrn_id, description, qty, COALESCE(qty_received,0) qty_received FROM mrn_lines WHERE id = ?', lineId);
      if (!line) continue;
      // Step 2c: goods are received against your own workshops' requests.
      { const no = lineRefusal(req.user, lineId); if (no) { skipped.push({ mrn_line_id: lineId, reason: no.error }); continue; } }
      // Tyres and batteries are taken in under their own permission, here as on a single receipt.
      if (!tbGrnAllowed(req.user, lineId)) {
        skipped.push({ mrn_line_id: lineId, reason: 'your role may not take tyres or batteries into stores' });
        continue;
      }
      // Never let a receipt take a line past what was asked for — flag it instead.
      if (line.qty_received + qty > line.qty + 0.0001) {
        skipped.push({ mrn_line_id: lineId, reason: `would exceed the requested ${line.qty} (already ${line.qty_received})` });
        continue;
      }
      const src = r.purchase_source && PURCHASE_SOURCES.includes(r.purchase_source) ? r.purchase_source : null;
      // A filter often arrives as an equivalent of the number requested. Record the number on
      // the box; the requested text stays in `description` so the two can always be compared.
      const receivedPart = clean(r.received_part_no);
      if (receivedPart) learnCrossRef(line.description, receivedPart, req.user && req.user.id);

      const rowPhysStoreId = resolveGrnPhysicalStoreId({
        physicalStoreId: r.physical_store_id || bulkPhysStoreId,
        storeLocationId: r.store_location_id,
        mrnId: line.mrn_id,
        mrnLineId: lineId,
        purchaseSource: src,
        directDelivery: r.direct_delivery || req.body.direct_delivery
      });
      const rowStoreId = storeLocations.resolveLegacyStoreId(rowPhysStoreId) || 1;
      const bLink = resolveGrnLink({ mrnLineId: lineId, stockItemId: r.stock_item_id, storeItemId: r.store_item_id });
      const bPrice = r.unit_price === undefined || r.unit_price === '' || r.unit_price === null ? null : toNum(r.unit_price);

      const info = run(
        `INSERT INTO grn (grn_no, grn_date, mrn_id, mrn_line_id, store_item_id, stock_item_id, part_number, mapping_status, description, received_part_no, qty, unit_price, supplier,
                          invoice_no, invoice_date, delivery_date, purchase_source, purchase_source_norm, store_id, physical_store_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        r.grn_no || null, r.grn_date || null, line.mrn_id, lineId, bLink.store_item_id, bLink.stock_item_id, bLink.part_number, bLink.mapping_status, line.description || null, receivedPart, qty,
        bPrice,
        // The grid pre-fills the received date with today and only sends a field the user
        // actually changed, so an untouched date must not land as NULL — that is the date the
        // whole receiving history is read by.
        r.supplier || null, r.invoice_no || null, r.invoice_date || null,
        r.delivery_date || new Date().toISOString().slice(0, 10), src, purchaseSourceNorm(src),
        rowStoreId, rowPhysStoreId);
      if (bLink.mapping_status === 'MAPPED' && bLink.stock_item_id && bLink.part_number && qty > 0) {
        partLedger.postStockTransaction({
          stockItemId: bLink.stock_item_id,
          storeId: rowPhysStoreId,
          txnType: 'GRN_IN',
          qtyDelta: qty,
          unitCost: bPrice,
          refType: 'grn',
          refId: info.lastInsertRowid,
          refNo: r.grn_no || `GRN-${info.lastInsertRowid}`,
          notes: [r.supplier ? `Supplier: ${r.supplier}` : null, r.invoice_no ? `Inv: ${r.invoice_no}` : null].filter(Boolean).join(' · ') || 'Bulk Goods Received (GRN)',
          actor: req.user,
        });
      }
      run('UPDATE mrn_lines SET qty_received = COALESCE(qty_received,0) + ? WHERE id = ?', qty, lineId);
      if (Array.isArray(r.attachments) && r.attachments.length) {
        evidencePhotos.saveBatchGrnAttachments({
          grnIds: [info.lastInsertRowid],
          attachments: r.attachments,
          defaultKind: 'invoice',
          userId: req.user ? req.user.id : null
        });
      }
      created.push(info.lastInsertRowid);
      mrnIds.add(line.mrn_id);
    }
    // Re-derive each affected MRN's header status from its lines.
    for (const mid of mrnIds) {
      const mrnCur = get('SELECT status FROM mrn WHERE id = ?', mid);
      if (mrnCur && mrnCur.status !== 'closed') {
        const open = get('SELECT COUNT(*) c FROM mrn_lines WHERE mrn_id = ? AND COALESCE(qty_received,0) < qty AND COALESCE(is_cancelled, 0) = 0', mid).c;
        const any = get('SELECT COUNT(*) c FROM mrn_lines WHERE mrn_id = ? AND COALESCE(qty_received,0) > 0', mid).c;
        run('UPDATE mrn SET status = ? WHERE id = ?', open === 0 ? 'received' : (any > 0 ? 'partially_received' : 'open'), mid);
      }
    }
    if (created.length) {
      stock.sync({ grn: created });      // Part 3: on the shelf now
      for (const cid of created) {
        const gRow = get('SELECT unit_price FROM grn WHERE id = ?', cid);
        if (gRow && Number(gRow.unit_price) > 0) cascadeGrnPrice(cid, gRow.unit_price);
      }
    }
  });
  if (created.length) audit.record({ userId: req.user.id, entity: 'grn', action: 'bulk_receive', after: { count: created.length, mrns: [...mrnIds] } });
  res.json({ ok: true, received: created.length, mrns: mrnIds.size, skipped });
}));

router.patch('/grn/:id', requireCap('stores.grn.edit'), guardReceipt, atomic('grn_edit', (req, res) => {
  const id = toInt(req.params.id);
  const before = get('SELECT * FROM grn WHERE id = ?', id);
  if (!before) return res.status(404).json({ error: 'GRN not found' });
  if (req.body.purchase_source !== undefined && req.body.purchase_source && !PURCHASE_SOURCES.includes(req.body.purchase_source)) {
    return res.status(400).json({ error: 'Invalid purchase_source' });
  }
  const sets = [];
  const params = [];
  for (const c of ['unit_price', 'supplier', 'invoice_no', 'invoice_date', 'delivery_date', 'purchase_source']) {
    if (req.body[c] !== undefined) {
      sets.push(`${c} = ?`);
      params.push(c === 'unit_price' ? (req.body[c] === '' || req.body[c] === null ? null : toNum(req.body[c])) : req.body[c]);
    }
  }
  if (req.body.physical_store_id !== undefined) {
    const pId = req.body.physical_store_id ? toInt(req.body.physical_store_id) : null;
    sets.push('physical_store_id = ?');
    params.push(pId);
    if (pId) {
      sets.push('store_id = ?');
      params.push(storeLocations.resolveLegacyStoreId(pId) || 1);
    }
  }
  // Keep the normalised bucket in step when the source changes.
  if (req.body.purchase_source !== undefined) {
    sets.push('purchase_source_norm = ?');
    params.push(purchaseSourceNorm(req.body.purchase_source));
  }
  // Stamp when a price is first entered (procurement tracking).
  if (req.body.unit_price !== undefined && before.unit_price == null && req.body.unit_price !== '' && req.body.unit_price !== null && before.priced_at == null) {
    sets.push("priced_at = datetime('now')");
  }
  if (Array.isArray(req.body.attachments) && req.body.attachments.length) {
    evidencePhotos.saveBatchGrnAttachments({
      grnIds: [id],
      attachments: req.body.attachments,
      defaultKind: 'invoice',
      userId: req.user ? req.user.id : null
    });
  }
  const hasPriceNow = req.body.unit_price !== undefined && req.body.unit_price !== '' && req.body.unit_price !== null;
  if (hasPriceNow) {
    const existingDocs = evidencePhotos.listPhotos('grn', id);
    if (!existingDocs.length) {
      if (!req.body.allow_without_doc) {
        return res.status(400).json({
          error: 'Please attach the Supplier Invoice or supporting document (Image/PDF) when pricing this GRN, or tick "Invoice document not physically available yet".',
          code: 'MISSING_GRN_DOCUMENT'
        });
      }
      if (!hasCap(req.user, 'stores.grn.override_doc') && !isAdmin(req.user)) {
        return res.status(403).json({
          error: 'Your role does not allow pricing GRN without invoice or delivery document.',
          code: 'FORBIDDEN_DOC_OVERRIDE'
        });
      }
      const reason = String(req.body.override_reason || req.body.reason || '').trim();
      if (!reason) {
        return res.status(400).json({
          error: 'A reason is required when pricing a GRN without supporting invoice/delivery documents.',
          code: 'DOC_OVERRIDE_REASON_REQUIRED'
        });
      }
      audit.record({
        userId: req.user.id,
        entity: 'grn',
        entityId: id,
        action: 'override_missing_doc_pricing',
        reason,
        after: { grn_no: before.grn_no, unit_price: req.body.unit_price }
      });
    }
  }
  if (sets.length) tx(() => {
    run(`UPDATE grn SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
    stock.sync({ grn: [id] });
    if (req.body.unit_price !== undefined && req.body.unit_price !== '' && req.body.unit_price !== null) {
      cascadeGrnPrice(id, req.body.unit_price);
    }
  });
  const after = get('SELECT * FROM grn WHERE id = ?', id);
  after.attachments = evidencePhotos.listPhotos('grn', id);
  audit.record({ userId: req.user.id, entity: 'grn', entityId: id, action: 'update', before, after, reason: 'late pricing' });
  res.json(after);
}));

// ---- Issues ---------------------------------------------------------------
// KPI headline numbers for the Stock Issues page. Cost is qty × unit_price summed
// (computed inline so it works whether or not the generated total_cost column exists).
router.get('/issues/kpis', asyncHandler((req, res) => {
  const today = new Date().toISOString().slice(0, 10);
  const ym = today.slice(0, 7); // 'YYYY-MM'
  const FROM = 'FROM issues i LEFT JOIN job_cards j ON j.id = i.job_id';
  const own = ownWs(req.user, ISSUE_WS);   // Step 2c
  const d = get(`SELECT COUNT(*) c, COALESCE(SUM(i.qty * COALESCE(i.unit_price, 0)), 0) cost ${FROM} WHERE i.issue_date = ?${own}`, today);
  const m = get(`SELECT COUNT(*) c, COALESCE(SUM(i.qty * COALESCE(i.unit_price, 0)), 0) cost ${FROM} WHERE substr(i.issue_date, 1, 7) = ?${own}`, ym);
  res.json({ issues_today: d.c, cost_today: d.cost, issues_month: m.c, cost_month: m.cost });
}));

// Per-vehicle cost history for the charts: monthly totals from the rollup table
// (oldest→newest) plus a live category breakdown from the issues themselves (the
// rollup keeps no per-category split).
router.get('/vehicle-costs', asyncHandler((req, res) => {
  const assetId = toInt(req.query.asset_id);
  if (!assetId) return res.status(400).json({ error: 'asset_id is required' });
  const months = Math.min(Math.max(toInt(req.query.months, 6) || 6, 1), 24);
  // Step 2c: the monthly rollup keeps no workshop, so it is head office's once the workshops are
  // kept apart; the categories are worked out from your own workshops' issues.
  const own = ownWs(req.user, ISSUE_WS);
  const monthly = own ? [] : all(
    `SELECT year, month, parts_cost, fuel_cost, oil_cost, filter_cost, battery_cost, labour_cost, total_cost
       FROM vehicle_monthly_costs WHERE asset_id = ?
       ORDER BY year DESC, month DESC LIMIT ?`, assetId, months).reverse();
  const categories = all(
    `SELECT COALESCE(NULLIF(TRIM(i.category), ''), 'Uncategorised') AS category,
            ROUND(SUM(i.qty * COALESCE(i.unit_price, 0)), 2) AS total, COUNT(*) AS n
       FROM issues i LEFT JOIN job_cards j ON j.id = i.job_id WHERE i.asset_id = ?${own}
       GROUP BY 1 HAVING total > 0 ORDER BY total DESC`, assetId);
  const asset = get(`SELECT id, code, registration, ec_code FROM assets WHERE id = ?`, assetId);
  res.json({ asset, monthly, categories });
}));

// The General Workshop job card — where stores consumption that isn't tied to one
// vehicle lands. Created on first use, then reused; the issue picker offers it as a
// one-click choice so "no vehicle" still means "a real cost object".
router.get('/general-job', asyncHandler((req, res) => {
  const id = generalWorkshopJobId(req.user);
  res.json(get('SELECT id, job_no, status, description FROM job_cards WHERE id = ?', id));
}));

router.get('/issues', asyncHandler((req, res) => {
  const clauses = [];
  const params = [];
  const activeStoreId = listStoreId(req, { physical: true });
  if (activeStoreId) {
    clauses.push('i.physical_store_id = ?');
    params.push(activeStoreId);
  }
  if (req.query.id) { clauses.push('i.id = ?'); params.push(toInt(req.query.id)); }
  if (req.query.asset_id) { clauses.push('i.asset_id = ?'); params.push(toInt(req.query.asset_id)); }
  if (req.query.job_id) { clauses.push('i.job_id = ?'); params.push(toInt(req.query.job_id)); }
  if (req.query.category) { clauses.push('i.category = ?'); params.push(req.query.category); }
  if (req.query.date_from) { clauses.push('i.issue_date >= ?'); params.push(req.query.date_from); }
  if (req.query.date_to) { clauses.push('i.issue_date <= ?'); params.push(req.query.date_to); }
  if (req.query.status) {
    clauses.push("COALESCE(n.status, 'issued') = ?");
    params.push(req.query.status);
  }
  if (req.query.step) {
    const st = req.query.step;
    if (st === 'to_approve') {
      clauses.push("COALESCE(n.status, 'issued') IN ('pending_approval', 'requested')");
    } else if (st === 'to_issue') {
      clauses.push("COALESCE(n.status, 'issued') = 'approved'");
    } else if (st === 'issued') {
      clauses.push("COALESCE(n.status, 'issued') = 'issued'");
    } else if (st === 'rejected') {
      clauses.push("COALESCE(n.status, 'issued') = 'rejected'");
    } else if (st === 'all_todo' || st === 'open') {
      clauses.push("COALESCE(n.status, 'issued') IN ('pending_approval', 'requested', 'approved')");
    }
  }
  if (req.query.q && String(req.query.q).trim()) {
    const like = '%' + String(req.query.q).trim() + '%';
    clauses.push('(a.code LIKE ? OR a.registration LIKE ? OR a.ec_code LIKE ? OR i.description LIKE ? OR i.part_number LIKE ? OR i.issued_by LIKE ? OR i.received_by LIKE ? OR n.received_by LIKE ? OR i.category LIKE ? OR n.min_no LIKE ?)');
    params.push(like, like, like, like, like, like, like, like, like, like);
  }
  { const own = ownWsCond(req.user, ISSUE_WS); if (own) clauses.push(own); }   // Step 2c
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  res.json(all(
    `SELECT i.*, a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec, j.job_no,
            sub.name AS sub_category,
            COALESCE(n.status, 'issued') AS min_status,
            n.id AS min_note_id,
            COALESCE(NULLIF(TRIM(i.received_by),''), NULLIF(TRIM(n.received_by),'')) AS recipient_name,
            COALESCE(i.line_total, CASE WHEN i.unit_price IS NOT NULL THEN ROUND(i.qty * i.unit_price, 2) ELSE NULL END) AS computed_total,
            -- Stage 6: how much of it came back unused (return notes).
            ROUND(COALESCE((SELECT SUM(r.qty) FROM issue_returns r WHERE r.issue_id = i.id), 0), 2) AS returned
       FROM issues i
       LEFT JOIN min_notes n ON n.id = i.min_id
       LEFT JOIN assets a ON a.id = i.asset_id
       LEFT JOIN job_cards j ON j.id = i.job_id
       LEFT JOIN item_categories sub ON sub.id = i.category_id
       ${where} ORDER BY i.issue_date DESC, i.id DESC LIMIT ${toInt(req.query.limit, 500)}`, ...params));
}));

router.get('/issues/counts', asyncHandler((req, res) => {
  const activeStoreId = listStoreId(req, { physical: true });
  const storeClause = activeStoreId ? ` AND i.physical_store_id = ${activeStoreId}` : '';
  const FROM = 'FROM issues i LEFT JOIN min_notes n ON n.id = i.min_id LEFT JOIN job_cards j ON j.id = i.job_id';
  const own = `${ownWs(req.user, ISSUE_WS)}${storeClause}`;   // Step 2c
  const toApprove = get(`SELECT COUNT(*) c ${FROM} WHERE COALESCE(n.status, 'issued') IN ('pending_approval', 'requested')${own}`).c;
  const toIssue = get(`SELECT COUNT(*) c ${FROM} WHERE COALESCE(n.status, 'issued') = 'approved'${own}`).c;
  const issued = get(`SELECT COUNT(*) c ${FROM} WHERE COALESCE(n.status, 'issued') = 'issued'${own}`).c;
  const rejected = get(`SELECT COUNT(*) c ${FROM} WHERE COALESCE(n.status, 'issued') = 'rejected'${own}`).c;
  const allTodo = toApprove + toIssue;
  const total = get(`SELECT COUNT(*) c ${FROM} WHERE 1 = 1${own}`).c;
  res.json({ all_todo: allTodo, to_approve: toApprove, to_issue: toIssue, issued, rejected, all: total });
}));

// ---- Return unused parts (Stage 6) -----------------------------------------
// A part handed over to a job and brought back unused — typically from a field job: back into the
// store it left, and off the cost of the job that carried it. The issue stays exactly as written;
// the return note sits beside it, so both the handover and the return can be read back.
router.post('/issues/:id/return', requireCap('stores.issue_return'), atomic('issue_return', (req, res) => {
  const b = req.body || {};
  const issueId = toInt(req.params.id);
  const i = get('SELECT * FROM issues WHERE id = ?', issueId);
  if (!i) return res.status(404).json({ error: 'Issue not found' });
  if (i.voided) return res.status(409).json({ error: 'This issue was cancelled — there is nothing to return.' });
  { const no = issueRefusal(req.user, issueId); if (no) return res.status(403).json(no); }   // Step 2c: its card's, else its store's
  const qty = toNum(b.qty, 0);
  if (!(qty > 0)) return res.status(400).json({ error: 'How many came back?' });
  const back = get('SELECT COALESCE(SUM(qty),0) v FROM issue_returns WHERE issue_id = ?', issueId).v;
  const left = Math.round((Number(i.qty) - back) * 100) / 100;
  if (qty > left + 0.001) return res.status(400).json({ error: `Only ${left} of this issue can come back.` });
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(b.return_date || '')) ? b.return_date : new Date().toISOString().slice(0, 10);
  if (date < String(i.issue_date).slice(0, 10)) return res.status(400).json({ error: 'A return cannot be dated before the issue.' });

  const out = tx(() => {
    const om = get("SELECT * FROM stock_moves WHERE source_table = 'issues' AND source_id = ? AND kind = 'out' LIMIT 1", i.id);
    const returnPhysStoreId = i.physical_store_id || (om && om.physical_store_id) || null;
    const rid = run(`INSERT INTO issue_returns (issue_id, qty, return_date, note, store_id, physical_store_id, returned_by) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      i.id, qty, date, clean(b.note) || null, i.store_id || null, returnPhysStoreId, req.user.id).lastInsertRowid;
    // The cost comes off the job that carries it: the issue's own line, or — for a received line
    // costed at receipt — the job the request was for.
    const own = get("SELECT job_id, unit_price FROM job_parts WHERE source_type = 'issue' AND source_id = ?", i.id);
    const atReceipt = !own && i.grn_id ? get(
      `SELECT jp.job_id, jp.unit_price FROM job_parts jp JOIN grn g ON g.mrn_line_id = jp.mrn_line_id
        WHERE g.id = ? AND jp.source_type = 'grn' LIMIT 1`, i.grn_id) : null;
    const carrier = own || atReceipt;
    if (carrier) {
      const jp = run(`INSERT INTO job_parts (job_id, source_type, source_id, description, qty, unit_price, is_external_repair)
                      VALUES (?, 'return', ?, ?, ?, ?, 0)`,
      carrier.job_id, rid, 'Returned to store: ' + (i.description || ''), -qty, carrier.unit_price).lastInsertRowid;
      run('UPDATE issue_returns SET job_part_id = ? WHERE id = ?', jp, rid);
    }
    // Back on the shelf it left: the mirror of the issue's own movement (same item, store and count).
    if (om) {
      run(`INSERT OR IGNORE INTO stock_moves (section, kind, item_key, item_name, qty, unit_price, txn_date, asset_id, job_id,
                                              mrn_line_id, grn_id, store_item_id, ref, note, source_table, source_id, counts, store_id, physical_store_id)
           VALUES (?, 'in', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Return', ?, 'issue_returns', ?, ?, ?, ?)`,
      om.section, om.item_key, om.item_name, qty, om.unit_price, date, om.asset_id, om.job_id,
      om.mrn_line_id, om.grn_id, om.store_item_id, clean(b.note) || null, rid, om.counts, om.store_id, om.physical_store_id || returnPhysStoreId);
    }
    if (returnPhysStoreId) {
      const origSl = get('SELECT * FROM stock_ledger WHERE source_issue_id = ? LIMIT 1', i.id);
      if (origSl) {
        const prevBal = (get('SELECT balance_after FROM stock_ledger WHERE product_id = ? AND physical_store_id = ? ORDER BY txn_date DESC, id DESC LIMIT 1', origSl.product_id, returnPhysStoreId) || {}).balance_after || 0;
        const newBal = prevBal + Math.abs(qty);
        run(`
          INSERT INTO stock_ledger (product_id, kind, qty, balance_after, unit_price, asset_id, job_id, consumer, mr_no, txn_date, store_id, physical_store_id)
          VALUES (?, 'receive', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, origSl.product_id, Math.abs(qty), newBal, origSl.unit_price, i.asset_id || null, i.job_id || null, 'Return from ' + (i.job_id ? `Job ${i.job_id}` : 'issue'), 'Return ' + rid, date, i.store_id || null, returnPhysStoreId);
        run('UPDATE products SET stock_qty = COALESCE(stock_qty, 0) + ? WHERE id = ?', Math.abs(qty), origSl.product_id);
      }
      const origGit = get('SELECT * FROM general_item_txns WHERE source_issue_id = ? LIMIT 1', i.id);
      if (origGit) {
        const prevBal = (get('SELECT balance_after FROM general_item_txns WHERE store_item_id = ? AND physical_store_id = ? ORDER BY txn_date DESC, id DESC LIMIT 1', origGit.store_item_id, returnPhysStoreId) || {}).balance_after || 0;
        const newBal = prevBal + Math.abs(qty);
        run(`
          INSERT INTO general_item_txns (store_item_id, txn_type, qty, balance_after, unit_price, asset_id, job_id, ref, txn_date, store_id, physical_store_id)
          VALUES (?, 'return', ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, origGit.store_item_id, Math.abs(qty), newBal, origGit.unit_price, i.asset_id || null, i.job_id || null, 'Return ' + rid, date, i.store_id || null, returnPhysStoreId);
      }
    }
    if (i.stock_item_id && i.part_number && i.mapping_status !== 'NON_STOCK') {
      partLedger.postStockTransaction({
        stockItemId: i.stock_item_id,
        storeId: returnPhysStoreId || partLedger.resolveStoreId(null, req.user),
        txnType: 'RETURN_IN',
        qtyDelta: Math.abs(qty),
        unitCost: i.unit_price,
        refType: 'issue_return',
        refId: rid,
        refNo: i.min_no ? `RET/${i.min_no}` : `RET-${rid}`,
        jobId: i.job_id || null,
        assetId: i.asset_id || null,
        recipientName: i.received_by || null,
        notes: clean(b.note) || `Returned from issue #${i.id}`,
        actor: req.user,
      });
    }
    const rLineId = i.mrn_line_id || (i.grn_id ? get('SELECT mrn_line_id FROM grn WHERE id = ?', i.grn_id)?.mrn_line_id : null);
    if (rLineId) {
      supplyRoutes.onIssueReturned(rLineId, qty);
      partLedger.syncReservationForMrnLine(rLineId, returnPhysStoreId);
    }
    // The vehicle's month carried the issue's value; take the returned part off it.
    const value = qty * (Number(i.unit_price) || 0);
    const [yr, mo] = String(i.issue_date).slice(0, 7).split('-').map(Number);
    if (i.asset_id && value && yr && mo) {
      run(`UPDATE vehicle_monthly_costs SET parts_cost = parts_cost - ?, total_cost = total_cost - ?, updated_at = datetime('now')
            WHERE asset_id = ? AND year = ? AND month = ?`, value, value, i.asset_id, yr, mo);
    }
    return { id: rid, carrier_job: carrier ? carrier.job_id : null };
  });
  if (out.carrier_job) { try { costing.refreshJobTotals(out.carrier_job); } catch (e) { /* non-fatal */ } }
  audit.record({ userId: req.user.id, entity: 'issue_returns', entityId: out.id, action: 'create',
    after: { issue_id: i.id, description: i.description, qty, date, job_id: out.carrier_job } });
  emitter.emit('dashboard_refresh', { reason: 'stock_return' });
  res.status(201).json({ ok: true, id: out.id, qty, left: Math.round((left - qty) * 100) / 100 });
}));

// Distinct issue categories (for the filter dropdown).
router.get('/issue-categories', asyncHandler((_req, res) =>
  res.json(all(`SELECT DISTINCT category FROM issues WHERE category IS NOT NULL AND TRIM(category) <> '' ORDER BY category`).map((r) => r.category))));

router.post('/issues', requireCap('stores.issue'), issueCreateValidation, atomic('issue_create', (req, res) => {
  const b = req.body;
  require_(b, ['description']);
  // Cost object: every issue lands on a JOB CARD — no exceptions — and the vehicle is
  // derived from it, so the two can never disagree. Stores consumption that isn't
  // vehicle-specific goes to the General Workshop card, which is a real job card the
  // picker offers (see GET /general-job), not a silent fallback.
  const jobId = toInt(b.job_id) || null;
  if (!jobId) return res.status(400).json({ error: 'Select the job card this issue belongs to' });
  const job = get('SELECT id, job_no, status, asset_id, type, issue_store_location_id FROM job_cards WHERE id = ?', jobId);
  if (!job) return res.status(400).json({ error: 'Unknown job card' });
  { const no = scope.jobRefusal(req.user, jobId); if (no) return res.status(403).json(no); }   // Step 2c

  let physStoreId = b.physical_store_id != null && b.physical_store_id !== '' ? toInt(b.physical_store_id) : null;
  let legStoreId = b.store_id != null && b.store_id !== '' ? toInt(b.store_id) : null;
  if (job && job.type === 'fabrication') {
    physStoreId = job.issue_store_location_id || 1;
    legStoreId = 1;
  }
  const issueStoreScope = require('../lib/context').storeScopeFor(req.user);
  if (physStoreId) {
    issueStoreScope.assertAccess(physStoreId, 'issue');
  } else if (legStoreId) {
    const resolved = storeLocations.resolvePhysicalStore(legStoreId);
    if (resolved) issueStoreScope.assertAccess(resolved.id, 'issue');
  } else if (!issueStoreScope.isGlobal) {
    physStoreId = issueStoreScope.primaryStoreId;
    if (physStoreId) issueStoreScope.assertAccess(physStoreId, 'issue');
  }
  checkFabricationOrStoreIssueAccess(req.user, physStoreId || 2, jobId);
  // A closed / rejected card can still take a late issue, but only deliberately: the
  // client has to come back with allow_closed so a mis-picked card can't slip through.
  const isClosed = jobstate.isFinal(job.status);   // also marks the audit entry as a late issue
  { const g = jobstate.checkAdd(job, 'issue', { user: req.user, allowClosed: !!b.allow_closed }); if (!g.ok) return res.status(g.status).json(g.body); }
  const serviceId = toInt(b.service_id) || null;
  const assetId = job.asset_id;
  const qty = toNum(b.qty, 1);
  let unitPrice = b.unit_price === undefined || b.unit_price === '' || b.unit_price === null ? null : toNum(b.unit_price);
  if (unitPrice == null && toInt(b.store_item_id)) {
    const si = get('SELECT unit_cost FROM store_items WHERE id = ?', toInt(b.store_item_id));
    if (si && si.unit_cost != null && si.unit_cost > 0) unitPrice = si.unit_cost;
  }
  if (unitPrice == null && b.grn_id) {
    const g = get('SELECT unit_price FROM grn WHERE id = ?', toInt(b.grn_id));
    if (g && g.unit_price != null && g.unit_price > 0) unitPrice = g.unit_price;
  }
  const issueDate = b.issue_date || new Date().toISOString().slice(0, 10);
  // Require a canonical date so the monthly rollup can't be mis-bucketed (e.g. a
  // DD-MM-YYYY value would land in a garbage year). The UI always sends YYYY-MM-DD.
  if (!/^\d{4}-\d{2}-\d{2}/.test(issueDate)) return res.status(400).json({ error: 'issue_date must be YYYY-MM-DD' });
  const cat = categories.resolve(b);
  const lineCost = qty * (unitPrice || 0);
  const [yr, mo] = issueDate.split('-').map((n) => parseInt(n, 10)); // rollup period
  const validPeriod = yr >= 1900 && mo >= 1 && mo <= 12;

  if (job && job.type === 'fabrication') {
    const sec = cat.category === 'filters' ? 'filter' : (String(cat.category || '').toLowerCase().includes('oil') ? 'oil' : 'general');
    const key = stock.itemKey(sec, b.description);
    const bal = stock.balanceOf(sec, key, { physical_store_id: physStoreId });
    if (bal < qty - 0.001) {
      return res.status(409).json({ error: `not enough stock in Central Main Stores for ${b.description} (available: ${bal}, requested: ${qty}).` });
    }
  }

  const grnId = toInt(b.grn_id) || null;
  const grnRec = grnId ? stock.receivedLine(grnId) : null;
  const mrnLineId = toInt(b.mrn_line_id) || (grnRec ? grnRec.mrn_line_id : null);
  const directMapping = enforceStrictIssueMapping({
    lineIndex: 0,
    grnRec,
    stockItemId: b.stock_item_id,
    storeItemId: b.store_item_id,
    mappingStatus: b.mapping_status,
    nonStockReason: b.non_stock_reason || b.note,
    description: b.description,
  });
  const directReceivedBy = clean(b.received_by) || clean(b.issued_by) || (req.user ? (req.user.fullName || req.user.username) : null);
  const directLineTotal = unitPrice == null ? null : Math.round(qty * unitPrice * 100) / 100;

  // Inherit or resolve chain_no
  let chainNo = b.chain_no ? String(b.chain_no).trim() : null;
  if (!chainNo && mrnLineId) {
    const ml = get('SELECT m.chain_no FROM mrn_lines ml JOIN mrn m ON m.id = ml.mrn_id WHERE ml.id = ?', mrnLineId);
    if (ml && ml.chain_no) chainNo = ml.chain_no;
  }
  if (!chainNo && grnId) {
    const g = get('SELECT chain_no FROM grn WHERE id = ?', grnId);
    if (g && g.chain_no) chainNo = g.chain_no;
  }
  if (!chainNo && b.min_id) {
    const mn = get('SELECT chain_no FROM min_notes WHERE id = ?', toInt(b.min_id));
    if (mn && mn.chain_no) chainNo = mn.chain_no;
  }

  const directIssSite = siteAttribution.resolveSiteAtDate(assetId, issueDate, {
    explicitProjectId: toInt(b.project_id),
    jobCardId: jobId,
    physicalStoreId: physStoreId,
  });

  const issueId = tx(() => {
    const effPhysStoreId = physStoreId || partLedger.resolveStoreId(null, req.user);
    const info = run(
      `INSERT INTO issues (
         asset_id, project_id, project_id_source, job_id, service_id,
         store_item_id, stock_item_id, part_number, mapping_status, non_stock_reason,
         description, qty, unit_price, line_total, issue_date, issued_by, received_by,
         category, category_id, grn_id, mrn_line_id, chain_no, physical_store_id, store_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      assetId || null, directIssSite.project_id, directIssSite.project_id_source, jobId, serviceId,
      directMapping.store_item_id, directMapping.stock_item_id, directMapping.part_number, directMapping.mapping_status, directMapping.non_stock_reason,
      b.description, qty, unitPrice, directLineTotal, issueDate, b.issued_by || null, directReceivedBy,
      cat.category, cat.category_id, grnId, mrnLineId, chainNo, effPhysStoreId, legStoreId
    );
    if (directMapping.mode === 'MAPPED') {
      partLedger.postStockTransaction({
        stockItemId: directMapping.stock_item_id,
        storeId: effPhysStoreId,
        txnType: 'ISSUE_OUT',
        qtyDelta: -qty,
        unitCost: unitPrice,
        refType: 'issue',
        refId: info.lastInsertRowid,
        refNo: b.min_no || `ISS-${info.lastInsertRowid}`,
        jobId,
        assetId: assetId || null,
        recipientName: directReceivedBy,
        notes: clean(b.purpose) || clean(b.note) || null,
        actor: req.user,
        allowNegative: !!b.allow_negative_override,
      });
    }
    if (mrnLineId) {
      supplyRoutes.onIssueCreated(mrnLineId, qty);
      partLedger.syncReservationForMrnLine(mrnLineId, effPhysStoreId);
    }
    // Materialise the issue as a source_type='issue' job_part (mirrors migrate/09) so it
    // counts EXACTLY ONCE in the job's cost via computeJobCost's existing parts sum.
    if (jobId) run(
      `INSERT INTO job_parts (job_id, source_type, source_id, mrn_line_id, description, qty, unit_price, is_external_repair)
       VALUES (?, 'issue', ?, ?, ?, ?, ?, 0)`,
      jobId, info.lastInsertRowid, mrnLineId, b.description, qty, unitPrice);
    // Roll the line cost into the vehicle's month bucket (parts component). Only for
    // asset-linked issues; general (assetless) issues are counted in KPIs but have no
    // vehicle to attribute to. Incremental upsert keeps total = Σ components, matching
    // the invariant the 015 backfill establishes.
    const isLubeIssue = String(cat.category || '').toLowerCase().includes('lubric') || String(cat.category || '').toLowerCase().includes('oil');
    if (assetId && validPeriod) {
      run(
        `INSERT INTO vehicle_monthly_costs (asset_id, year, month, ${isLubeIssue ? 'oil_cost' : 'parts_cost'}, total_cost)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(asset_id, year, month) DO UPDATE SET
           ${isLubeIssue ? 'oil_cost = oil_cost + excluded.oil_cost' : 'parts_cost = parts_cost + excluded.parts_cost'},
           total_cost = total_cost + excluded.total_cost,
           updated_at = datetime('now')`,
        assetId, yr, mo, lineCost, lineCost);
    }
    if (directMapping.mode === 'MAPPED') {
      stockRule.check(stock.sync({ issues: [info.lastInsertRowid] }), {
        actor: req.user,
        allowNegativeOverride: !!b.allow_negative_override,
        overrideReason: b.override_reason,
      });
      syncIssueToLedgers(info.lastInsertRowid);
    }
    return info.lastInsertRowid;
  });
  // Refresh the job's stored totals so job-based cost reports reflect the new issue
  // (computeJobCost is live, but reports read the stored job_cards/job_costs columns).
  if (jobId) { try { costing.refreshJobTotals(jobId); } catch (e) { /* non-fatal */ } }
  audit.record({ userId: req.user.id, entity: 'issue', entityId: issueId, action: 'create',
    after: { asset_id: assetId || null, job_id: jobId, service_id: serviceId, total_cost: lineCost },
    reason: isClosed ? `late issue against ${job.status} job ${job.job_no}` : undefined });
  // KPIs count every issue, so refresh regardless of asset; the vehicle rollup only
  // moved for asset-linked ones.
  emitter.emit('stock_updated', { issue_id: issueId, asset_id: assetId || null, action: 'issue', cost: lineCost });
  emitter.emit('dashboard_refresh', { reason: 'issue', asset_id: assetId || null, year: yr, month: mo });
  res.status(201).json({ issue: get('SELECT * FROM issues WHERE id = ?', issueId) });
}));

// ---- Material Issue Notes (MIN) — Doc. No. EC1.ST.FO.04 ---------------------
router.get('/min', asyncHandler((req, res) => {
  const clauses = [];
  const params = [];
  if (req.query.q && String(req.query.q).trim()) {
    const like = '%' + String(req.query.q).trim() + '%';
    clauses.push('(n.min_no LIKE ? OR n.purpose LIKE ? OR a.code LIKE ? OR a.registration LIKE ? OR j.job_no LIKE ? OR p.name LIKE ?)');
    params.push(like, like, like, like, like, like);
  }
  if (req.query.date_from) { clauses.push('n.issue_date >= ?'); params.push(req.query.date_from); }
  if (req.query.date_to) { clauses.push('n.issue_date <= ?'); params.push(req.query.date_to); }
  { const own = ownWsCond(req.user, MIN_WS); if (own) clauses.push(own); }   // Step 2c
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  res.json(all(
    `SELECT n.*, a.code AS asset_code, a.registration AS asset_reg, j.job_no, p.name AS project_name,
            (SELECT COUNT(*) FROM issues i WHERE i.min_id = n.id OR i.min_no = n.min_no) AS item_count,
            (SELECT SUM(i.qty * COALESCE(i.unit_price, 0)) FROM issues i WHERE i.min_id = n.id OR i.min_no = n.min_no) AS total_value
       FROM min_notes n
       LEFT JOIN assets a ON a.id = n.asset_id
       LEFT JOIN job_cards j ON j.id = n.job_id
       LEFT JOIN projects p ON p.id = n.project_id
       ${where}
      ORDER BY n.id DESC LIMIT ${toInt(req.query.limit, 200)}`, ...params));
}));

router.get('/min/:id', guardMin, asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  let note = get(
    `SELECT n.*, a.code AS asset_code, a.registration AS asset_reg, j.job_no, p.name AS project_name
       FROM min_notes n
       LEFT JOIN assets a ON a.id = n.asset_id
       LEFT JOIN job_cards j ON j.id = n.job_id
       LEFT JOIN projects p ON p.id = n.project_id
      WHERE n.id = ? OR n.min_no = ?`, id, req.params.id);
  let lines = [];
  let approvals = [];
  if (note) {
    lines = all("SELECT i.*, COALESCE(i.unit, 'nos') AS unit_label FROM issues i WHERE i.min_id = ? OR i.min_no = ? ORDER BY i.id", note.id, note.min_no);
    approvals = all(
      `SELECT a.*, u.username FROM min_approvals a
       LEFT JOIN users u ON u.id = a.approver_id
       WHERE a.min_id = ? ORDER BY a.id`, note.id);
  } else {
    const issue = get(
      `SELECT i.*, a.code AS asset_code, a.registration AS asset_reg, j.job_no
         FROM issues i
         LEFT JOIN assets a ON a.id = i.asset_id
         LEFT JOIN job_cards j ON j.id = i.job_id
        WHERE i.id = ? OR i.min_no = ?`, id, req.params.id);
    if (!issue) return res.status(404).json({ error: 'Material Issue Note not found' });
    note = {
      id: issue.id,
      min_no: issue.min_no || ('MIN-' + String(issue.id).padStart(4, '0')),
      issue_date: issue.issue_date,
      asset_id: issue.asset_id,
      job_id: issue.job_id,
      asset_code: issue.asset_code,
      asset_reg: issue.asset_reg,
      job_no: issue.job_no,
      purpose: issue.purpose,
      requested_by: issue.issued_by || 'Store Clerk',
      approved_by: 'Workshop Engineer',
      received_by: 'Mechanic',
      status: 'issued'
    };
    lines = [{ ...issue, unit_label: issue.unit || 'nos' }];
  }
  res.json({ note, lines, approvals });
}));

router.post('/min', requireCap('stores.issue'), atomic('min_create', (req, res) => {
  const b = req.body || {};
  const items = Array.isArray(b.items) ? b.items : [];
  if (!items.length) return res.status(400).json({ error: 'A Material Issue Note requires at least one item' });

  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx];
    if (!(Number(it.qty) > 0)) return res.status(400).json({ error: `Item ${idx + 1}: quantity must be greater than 0` });
    if (!it.description && !it.store_item_id) return res.status(400).json({ error: `Item ${idx + 1}: description required` });
  }

  let jobId = toInt(b.job_id) || null;
  let job = null;
  let assetId = toInt(b.asset_id) || null;
  if (jobId) {
    job = get('SELECT id, job_no, status, asset_id, workshop_id, type, issue_store_location_id FROM job_cards WHERE id = ?', jobId);
    if (!job) return res.status(400).json({ error: 'Unknown job card' });
    { const no = scope.jobRefusal(req.user, jobId); if (no) return res.status(403).json(no); }   // Step 2c
    if (!assetId && job.asset_id) assetId = job.asset_id;
  }
  const isFabrication = job && job.type === 'fabrication';
  const targetPhysStoreId = isFabrication ? (job.issue_store_location_id || 1) : (b.physical_store_id ? toInt(b.physical_store_id) : null);
  checkFabricationOrStoreIssueAccess(req.user, targetPhysStoreId || 2, jobId);
  // Step 2c: the note is its card's workshop's, else the workshop of whoever writes it.
  const noteWs = (job && job.workshop_id) || require('../lib/workshops').homeOf(req.user);
  const projectId = toInt(b.project_id) || null;
  const issueDate = /^\d{4}-\d{2}-\d{2}$/.test(String(b.issue_date || '')) ? b.issue_date : new Date().toISOString().slice(0, 10);
  let minNo = clean(b.min_no);
  if (!minNo) minNo = 'MIN-' + nextMinNo();

  const purpose = clean(b.purpose) || (job ? `Job Card ${job.job_no}` : 'General Issue');
  const s = signer(req.user.id);
  const reqBy = clean(b.requested_by) || s.name;
  const reqSig = clean(b.requested_sig) || s.sig || null;
  const reqDesig = clean(b.requested_designation) || 'Store Clerk / Requester';
  const initialStatus = clean(b.status) || 'requested';

  const [yr, mo] = issueDate.split('-').map((n) => parseInt(n, 10));
  const validPeriod = yr >= 1900 && mo >= 1 && mo <= 12;

  if (isFabrication) {
    for (let idx = 0; idx < items.length; idx++) {
      const it = items[idx];
      const q = toNum(it.qty, 1);
      const sId = toInt(it.store_item_id) || null;
      let desc = clean(it.description);
      if (sId && !desc) {
        const si = get('SELECT name FROM store_items WHERE id = ?', sId);
        if (si) desc = si.name;
      }
      const cat = categories.resolve(it);
      const sec = cat.category === 'filters' ? 'filter' : (String(cat.category || '').toLowerCase().includes('oil') ? 'oil' : 'general');
      const key = stock.itemKey(sec, desc);
      const bal = stock.balanceOf(sec, key, { physical_store_id: targetPhysStoreId });
      if (bal < q - 0.001) {
        return res.status(409).json({ error: `not enough stock in Central Main Stores for ${desc} (available: ${bal}, requested: ${q}).` });
      }
    }
  }

  // Inherit or resolve chain_no
  let chainNo = clean(b.chain_no);
  if (!chainNo) {
    for (const it of items) {
      if (it.mrn_line_id) {
        const ml = get('SELECT m.chain_no FROM mrn_lines ml JOIN mrn m ON m.id = ml.mrn_id WHERE ml.id = ?', toInt(it.mrn_line_id));
        if (ml && ml.chain_no) { chainNo = ml.chain_no; break; }
      }
      if (it.grn_id) {
        const g = get('SELECT chain_no FROM grn WHERE id = ?', toInt(it.grn_id));
        if (g && g.chain_no) { chainNo = g.chain_no; break; }
      }
    }
  }

  const result = tx(() => {
    const info = run(
      `INSERT INTO min_notes (min_no, issue_date, project_id, asset_id, job_id, workshop_id, purpose,
                              requested_by, requested_sig, requested_at, requested_designation, status, chain_no)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), ?, ?, ?)`,
      minNo, issueDate, projectId, assetId, jobId, noteWs, purpose,
      reqBy, reqSig, reqDesig, initialStatus, chainNo
    );
    const minId = info.lastInsertRowid;

    run(
      `INSERT INTO min_approvals (min_id, stage, role, approver_id, signed_name, signature, decision, reason)
       VALUES (?, 'request', 'storekeeper', ?, ?, ?, 'approved', ?)`,
      minId, req.user.id, reqBy, reqSig, 'Material Issue requested for vehicle / job'
    );

    const createdIds = [];
    let sumCost = 0;

    for (const it of items) {
      const sId = toInt(it.store_item_id) || null;
      let desc = clean(it.description);
      let unit = clean(it.unit) || 'nos';
      let unitPrice = it.unit_price != null && it.unit_price !== '' ? toNum(it.unit_price) : null;
      let catId = toInt(it.category_id) || null;
      let catName = clean(it.category) || null;

      if (sId) {
        const si = get('SELECT id, name, unit, unit_cost AS unit_price, category_id FROM store_items WHERE id = ?', sId);
        if (si) {
          if (!desc) desc = si.name;
          if (!unit && si.unit) unit = si.unit;
          if (unitPrice == null && si.unit_price != null) unitPrice = si.unit_price;
          if (!catId && si.category_id) catId = si.category_id;
        }
      }

      const q = toNum(it.qty, 1);
      const cost = q * (unitPrice || 0);
      sumCost += cost;

      let linePhysStoreId = isFabrication ? targetPhysStoreId : (it.physical_store_id != null && it.physical_store_id !== '' ? toInt(it.physical_store_id) : targetPhysStoreId);
      let lineLegStoreId = isFabrication ? 1 : (it.store_id != null && it.store_id !== '' ? toInt(it.store_id) : null);
      const minIssSite = siteAttribution.resolveSiteAtDate(assetId, issueDate, {
        explicitProjectId: toInt(it.project_id || b.project_id),
        jobCardId: jobId,
        physicalStoreId: linePhysStoreId,
      });
      const ins = run(
        `INSERT INTO issues (asset_id, project_id, project_id_source, job_id, store_item_id, description, qty, unit, unit_price,
                             issue_date, issued_by, category, category_id, min_id, min_no, purpose, chain_no, physical_store_id, store_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        assetId, minIssSite.project_id, minIssSite.project_id_source, jobId, sId, desc, q, unit, unitPrice,
        issueDate, reqBy, catName, catId, minId, minNo, clean(it.purpose) || purpose, chainNo,
        linePhysStoreId, lineLegStoreId
      );
      const isId = ins.lastInsertRowid;
      createdIds.push(isId);

      if (jobId) {
        run(`INSERT INTO job_parts (job_id, source_type, source_id, description, qty, unit_price, is_external_repair)
             VALUES (?, 'issue', ?, ?, ?, ?, 0)`,
          jobId, isId, desc, q, unitPrice);
      }

      if (assetId && validPeriod && cost > 0) {
        run(`INSERT INTO vehicle_monthly_costs (asset_id, year, month, parts_cost, total_cost)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT(asset_id, year, month) DO UPDATE SET
               parts_cost = parts_cost + excluded.parts_cost,
               total_cost = total_cost + excluded.parts_cost,
               updated_at = datetime('now')`,
          assetId, yr, mo, cost, cost);
      }
    }

    if (createdIds.length) {
      stockRule.check(stock.sync({ issues: createdIds }), {
        actor: req.user,
        allowNegativeOverride: !!b.allow_negative_override,
        overrideReason: b.override_reason,
      });
      for (const cid of createdIds) syncIssueToLedgers(cid);
    }

    if (jobId) { try { costing.refreshJobTotals(jobId); } catch (e) { /* non-fatal */ } }

    return { minId, minNo, createdIds, sumCost, chainNo };
  });

  audit.record({ userId: req.user.id, entity: 'min_notes', entityId: result.minId, action: 'create',
    after: { min_no: result.minNo, chain_no: result.chainNo, items: items.length, total: result.sumCost, status: initialStatus } });

  res.status(201).json({ ok: true, id: result.minId, min_no: result.minNo, chain_no: result.chainNo, items_count: items.length, total_cost: result.sumCost, status: initialStatus });
}));

// MIN Approval Endpoint
router.post('/min/:id/approve', requireCap('stores.min.approve'), guardMin, asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const n = get('SELECT * FROM min_notes WHERE id = ? OR min_no = ?', id, req.params.id);
  if (!n) return res.status(404).json({ error: 'Material Issue Note not found' });
  const s = signer(req.user.id);
  const sig = req.body.signature || s.sig || null;
  const now = new Date().toISOString();
  const role = (isAdmin(req.user) || req.user.roles.includes('workshop')) ? 'workshop' : 'manager';
  const desig = clean(req.body.approved_designation) || 'Workshop Foreman';

  tx(() => {
    run(`UPDATE min_notes SET status = 'approved', approved_by = ?, approved_sig = ?, approved_at = ?, approved_designation = ? WHERE id = ?`,
      s.name, sig, now, desig, n.id);
    run(`INSERT INTO min_approvals (min_id, stage, role, approver_id, signed_name, signature, decision, reason)
         VALUES (?, 'approve', ?, ?, ?, ?, 'approved', ?)`,
      n.id, role, req.user.id, s.name, sig, req.body.reason || null);
  });

  audit.record({ userId: req.user.id, entity: 'min_notes', entityId: n.id, action: 'approve', after: { approved_by: s.name, status: 'approved' }, reason: req.body.reason });
  emitter.emit('stock_updated', { min_id: n.id, action: 'approve' });
  res.json(get('SELECT * FROM min_notes WHERE id = ?', n.id));
}));

// MIN Handover / Receive Endpoint (Recipient Mechanic signs)
router.post('/min/:id/receive', guardMin, asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const n = get('SELECT * FROM min_notes WHERE id = ? OR min_no = ?', id, req.params.id);
  if (!n) return res.status(404).json({ error: 'Material Issue Note not found' });
  const recName = clean(req.body.received_by) || (req.user ? (req.user.fullName || req.user.username) : 'Recipient Mechanic');
  const sig = req.body.signature || (req.user ? signer(req.user.id).sig : null);
  const now = new Date().toISOString();
  const desig = clean(req.body.received_designation) || 'Mechanic / Fitter';

  tx(() => {
    run(`UPDATE min_notes SET status = 'issued', received_by = ?, received_sig = ?, received_at = ?, received_designation = ? WHERE id = ?`,
      recName, sig, now, desig, n.id);
    run('UPDATE issues SET received_by = ? WHERE min_id = ? OR min_no = ?', recName, n.id, n.min_no);
    run(`INSERT INTO min_approvals (min_id, stage, role, approver_id, signed_name, signature, decision, reason)
         VALUES (?, 'receive', 'mechanic', ?, ?, ?, 'approved', ?)`,
      n.id, req.user ? req.user.id : null, recName, sig, req.body.reason || null);
  });

  audit.record({ userId: req.user ? req.user.id : null, entity: 'min_notes', entityId: n.id, action: 'receive', after: { received_by: recName, status: 'issued' } });
  emitter.emit('stock_updated', { min_id: n.id, action: 'receive' });
  res.json(get('SELECT * FROM min_notes WHERE id = ?', n.id));
}));

// MIN Rejection Endpoint
router.post('/min/:id/reject', requireCap('stores.min.reject'), guardMin, asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const n = get('SELECT * FROM min_notes WHERE id = ? OR min_no = ?', id, req.params.id);
  if (!n) return res.status(404).json({ error: 'Material Issue Note not found' });
  if (!String(req.body.reason || '').trim()) return res.status(400).json({ error: 'A reason is required to reject' });
  const s = signer(req.user.id);
  const role = (isAdmin(req.user) || req.user.roles.includes('workshop')) ? 'workshop' : 'manager';

  tx(() => {
    run(`UPDATE min_notes SET status = 'rejected', rejection_reason = ? WHERE id = ?`, req.body.reason, n.id);
    run(`INSERT INTO min_approvals (min_id, stage, role, approver_id, signed_name, signature, decision, reason)
         VALUES (?, 'approve', ?, ?, ?, ?, 'rejected', ?)`,
      n.id, role, req.user.id, s.name, req.body.signature || s.sig || null, req.body.reason);
  });

  audit.record({ userId: req.user.id, entity: 'min_notes', entityId: n.id, action: 'reject', after: { status: 'rejected' }, reason: req.body.reason });
  emitter.emit('stock_updated', { min_id: n.id, action: 'reject' });
  res.json(get('SELECT * FROM min_notes WHERE id = ?', n.id));
}));

router.post('/min/:id/sign', requireCap('stores.issue'), guardMin, asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const note = get('SELECT * FROM min_notes WHERE id = ?', id);
  if (!note) return res.status(404).json({ error: 'MIN note not found' });
  if ((req.body.approved_by !== undefined || req.body.approved_sig !== undefined) && !hasCap(req.user, 'stores.min.approve') && !isAdmin(req.user)) {
    return res.status(403).json({ error: 'Segregation of duties: MIN approval signature requires stores.min.approve capability' });
  }
  const sets = [];
  const params = [];
  if (req.body.requested_by !== undefined) { sets.push('requested_by = ?'); params.push(clean(req.body.requested_by)); }
  if (req.body.requested_sig !== undefined) {
    const chk = validateSigInput(req.body.requested_sig);
    if (!chk.ok) return res.status(400).json({ error: chk.error });
    sets.push('requested_sig = ?', "requested_at = datetime('now')"); params.push(chk.value);
  }
  if (req.body.approved_by !== undefined) { sets.push('approved_by = ?'); params.push(clean(req.body.approved_by)); }
  if (req.body.approved_sig !== undefined) {
    const chk = validateSigInput(req.body.approved_sig);
    if (!chk.ok) return res.status(400).json({ error: chk.error });
    sets.push('approved_sig = ?', "approved_at = datetime('now')"); params.push(chk.value);
  }
  if (req.body.received_by !== undefined) { sets.push('received_by = ?'); params.push(clean(req.body.received_by)); }
  if (req.body.received_sig !== undefined) {
    const chk = validateSigInput(req.body.received_sig);
    if (!chk.ok) return res.status(400).json({ error: chk.error });
    sets.push('received_sig = ?', "received_at = datetime('now')"); params.push(chk.value);
  }
  if (sets.length) {
    run(`UPDATE min_notes SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
  }
  res.json(get('SELECT * FROM min_notes WHERE id = ?', id));
}));

router.get('/min/:id/print.html', guardMin, asyncHandler((req, res) => {
  const html = renderMinDocumentHtml(req.params.id, { forPdf: false });
  if (!html) return res.status(404).send('Material Issue Note not found');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}));

router.get('/min/:id/download.pdf', guardMin, asyncHandler(async (req, res) => {
  const html = renderMinDocumentHtml(req.params.id, { forPdf: true });
  if (!html) return res.status(404).send('Material Issue Note not found');
  await sendPdf(res, `MIN-${req.params.id}.pdf`, html);
}));

router.get('/issues/:id/print.html', guardMin, asyncHandler((req, res) => {
  const html = renderMinDocumentHtml(req.params.id, { forPdf: false });
  if (!html) return res.status(404).send('Material Issue Note not found');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}));

router.get('/issues/:id/download.pdf', guardMin, asyncHandler(async (req, res) => {
  const html = renderMinDocumentHtml(req.params.id, { forPdf: true });
  if (!html) return res.status(404).send('Material Issue Note not found');
  await sendPdf(res, `MIN-${req.params.id}.pdf`, html);
}));

// ---- MTN ------------------------------------------------------------------
// The places a transfer can go to or come from (Stage 2): workshops, projects, sites.
router.get('/places', asyncHandler((_req, res) => res.json(places.list())));

router.get('/mtn', asyncHandler((req, res) => {
  const clauses = [];
  const params = [];
  // One box over everything the storekeeper might remember about a transfer — its number,
  // what moved, where it came from or went to, and who handed it over or took it.
  if (req.query.q && String(req.query.q).trim()) {
    const raw = String(req.query.q).trim();
    // % and _ are LIKE's own wildcards; typed literally they must match themselves.
    const like = '%' + raw.replace(/[\\%_]/g, (ch) => '\\' + ch) + '%';
    const L = (c) => `${c} LIKE ? ESCAPE '\\'`;
    const ors = [L('t.mtn_no'), L('t.description'), L('t.from_location'), L('t.to_location'),
      L('t.transferred_by'), L('t.received_by'), L('t.reason'), L('t.category'),
      L('af.code'), L('af.registration'), L('at2.code'), L('at2.registration'),
      // The header only summarises a multi-item note ("Fly Wheel + 4 more"), so searching for
      // the fifth item has to reach the items themselves.
      `EXISTS (SELECT 1 FROM mtn_lines ml LEFT JOIN assets mla ON mla.id = ml.from_asset_id
                                          LEFT JOIN assets mlb ON mlb.id = ml.to_asset_id
                WHERE ml.mtn_id = t.id AND (${['ml.description', 'ml.from_location', 'ml.to_location',
    'ml.reason', 'ml.category', 'mla.code', 'mla.registration', 'mlb.code', 'mlb.registration'].map(L).join(' OR ')}))`];
    params.push(...Array(12).fill(like), ...Array(9).fill(like));
    clauses.push('(' + ors.join(' OR ') + ')');
  }
  // Everything that went to or came from one place, on the note or on any of its items (Stage 2).
  if (req.query.place && places.byKey(req.query.place)) {
    const k = String(req.query.place);
    clauses.push(`(t.from_place = ? OR t.to_place = ?
                   OR EXISTS (SELECT 1 FROM mtn_lines ml WHERE ml.mtn_id = t.id AND (ml.from_place = ? OR ml.to_place = ?)))`);
    params.push(k, k, k, k);
  }
  if (req.query.from && String(req.query.from).trim()) { clauses.push('date(t.txn_date) >= date(?)'); params.push(String(req.query.from).trim()); }
  if (req.query.to && String(req.query.to).trim()) { clauses.push('date(t.txn_date) <= date(?)'); params.push(String(req.query.to).trim()); }
  if (req.query.status) {
    if (req.query.status === 'pending_approval') {
      clauses.push("(t.status = 'draft' OR t.status = 'pending_approval')");
    } else {
      clauses.push('t.status = ?');
      params.push(req.query.status);
    }
  }
  if (req.query.step) {
    const st = req.query.step;
    if (st === 'to_approve') {
      clauses.push("t.status IN ('draft', 'pending_approval')");
    } else if (st === 'to_dispatch') {
      clauses.push("t.status = 'approved'");
    } else if (st === 'in_transit') {
      clauses.push("t.status = 'dispatched'");
    } else if (st === 'to_accept') {
      clauses.push("t.status = 'received'");
    } else if (st === 'accepted') {
      clauses.push("t.status = 'accepted'");
    } else if (st === 'rejected') {
      clauses.push("t.status = 'rejected'");
    } else if (st === 'all_flight' || st === 'open') {
      clauses.push("t.status NOT IN ('accepted', 'rejected')");
    }
  }
  if (req.query.physical_store_id || req.query.location_id) {
    const locId = toInt(req.query.physical_store_id || req.query.location_id);
    clauses.push(`(t.from_store_location_id = ? OR t.to_store_location_id = ?
                   OR EXISTS (SELECT 1 FROM mtn_lines ml WHERE ml.mtn_id = t.id AND (ml.from_store_location_id = ? OR ml.to_store_location_id = ?)))`);
    params.push(locId, locId, locId, locId);
  }
  { const own = mtnOwnCond(req.user); if (own) clauses.push(own); }   // Step 2c
  const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
  res.json(all(
    `SELECT t.*, af.code AS from_asset_code, at2.code AS to_asset_code,
            fl.code AS from_store_location_code, fl.name AS from_store_location_name,
            tl.code AS to_store_location_code, tl.name AS to_store_location_name,
            (SELECT COUNT(*) FROM mtn_lines ml WHERE ml.mtn_id = t.id) AS item_count,
            -- Stage 4: items that move stock from one store to another (the rest are paper only).
            (SELECT COUNT(*) FROM mtn_lines ml WHERE ml.mtn_id = t.id AND (ml.from_store_id IS NOT NULL OR (ml.from_store_location_id IS NOT NULL AND ml.to_store_location_id IS NOT NULL AND ml.from_store_location_id <> ml.to_store_location_id))) AS moves_stock
       FROM mtn t
       LEFT JOIN assets af ON af.id = t.from_asset_id LEFT JOIN assets at2 ON at2.id = t.to_asset_id
       LEFT JOIN store_locations fl ON fl.id = t.from_store_location_id
       LEFT JOIN store_locations tl ON tl.id = t.to_store_location_id
       ${where}
      ORDER BY t.id DESC LIMIT ${toInt(req.query.limit, 300)}`, ...params));
}));

router.get('/mtn/counts', asyncHandler((req, res) => {
  const cond = mtnOwnCond(req.user);   // Step 2c
  const own = cond ? ` AND ${cond}` : '';
  const n = (where) => get(`SELECT COUNT(*) c FROM mtn t WHERE ${where}${own}`).c;
  const toApprove = n("t.status IN ('draft', 'pending_approval')");
  const toDispatch = n("t.status = 'approved'");
  const inTransit = n("t.status = 'dispatched'");
  const toAccept = n("t.status = 'received'");
  const accepted = n("t.status = 'accepted'");
  const rejected = n("t.status = 'rejected'");
  const allFlight = toApprove + toDispatch + inTransit + toAccept;
  const total = n('1 = 1');
  res.json({ all_flight: allFlight, to_approve: toApprove, to_dispatch: toDispatch, in_transit: inTransit, to_accept: toAccept, accepted, rejected, all: total });
}));

router.get('/mtn/:id', guardMtn, asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const mtn = get(`SELECT m.*, fa.code AS from_asset_code, fa.registration AS from_asset_reg,
                          ta.code AS to_asset_code, ta.registration AS to_asset_reg,
                          fl.code AS from_store_location_code, fl.name AS from_store_location_name,
                          tl.code AS to_store_location_code, tl.name AS to_store_location_name
                     FROM mtn m
                     LEFT JOIN assets fa ON fa.id = m.from_asset_id
                     LEFT JOIN assets ta ON ta.id = m.to_asset_id
                     LEFT JOIN store_locations fl ON fl.id = m.from_store_location_id
                     LEFT JOIN store_locations tl ON tl.id = m.to_store_location_id
                    WHERE m.id = ? OR m.mtn_no = ?`, id, req.params.id);
  if (!mtn) return res.status(404).json({ error: 'MTN not found' });
  // mtnLines() rather than a second copy of the same joins: it is what POST /mtn and
  // PATCH /mtn/:id already answer with, and it names the per-line asset from_asset_code /
  // to_asset_code. The copy that stood here called them line_from_asset / line_to_asset, so this
  // one endpoint answered in different words from the other two, and the transfer screens in
  // public/app.js -- which read l.from_asset_code -- showed a blank where the source machine
  // should be. Nothing reads the line_* spelling.
  const lines = mtnLines(mtn.id);
  const approvals = all(
    `SELECT a.*, u.username FROM mtn_approvals a
     LEFT JOIN users u ON u.id = a.approver_id
     WHERE a.mtn_id = ? ORDER BY a.id`, mtn.id);
  res.json({ mtn, lines, approvals });
}));

// The transfer note number. It continues a paper sequence, so the storekeeper has to be able
// to type the one written on the book in front of them — the suggestion is only a default.
// UNIQUE on the column, so a clash has to come back as a readable message rather than a 500.
function mtnNoOrFail(given, exceptId) {
  const no = String(given == null ? '' : given).trim();
  if (!no) return { no: nextMtnNo() };
  const clash = exceptId
    ? get('SELECT id FROM mtn WHERE mtn_no = ? AND id <> ?', no, exceptId)
    : get('SELECT id FROM mtn WHERE mtn_no = ?', no);
  if (clash) return { error: `MTN ${no} already exists — pick another number` };
  return { no };
}

// ---- the items on a transfer ----------------------------------------------
// A note carries as many items as the paper does. The header keeps `description` and `qty` as
// a SUMMARY of the lines, rebuilt on every write, so the list, the search, the asset timeline
// and the exports — all of which read a transfer as one row — keep working unchanged.
function syncMtnHeader(mtnId) {
  const lines = all('SELECT * FROM mtn_lines WHERE mtn_id = ? ORDER BY line_no, id', mtnId);
  if (!lines.length) return;
  const cats = [...new Set(lines.map((l) => l.category).filter(Boolean))];
  run(`UPDATE mtn SET description = ?, qty = ?, store_item_id = ?, category = ?, category_id = ? WHERE id = ?`,
    lines.length === 1
      ? lines[0].description
      // Enough to recognise the note in a list; the items themselves are one click away.
      : `${lines[0].description || 'Item'} + ${lines.length - 1} more`,
    Math.round(lines.reduce((s, l) => s + (Number(l.qty) || 0), 0) * 1000) / 1000,
    lines.length === 1 ? lines[0].store_item_id : null,
    cats.length === 1 ? cats[0] : (cats.length ? 'Mixed' : null),
    lines.length === 1 ? lines[0].category_id : null,
    mtnId);
}

// A line's from/to is usually a place ("Head Office") but is just as often a machine the part
// was pulled off. When the text IS a machine on the books, link it as well as keeping the text,
// so the transfer reaches that machine's history. A pure lookup — an unrecognised place stays
// plain text and never invents an asset or an alias for it.
function assetByCode(text) {
  const t = clean(text);
  if (!t) return null;
  const hit = get('SELECT id FROM assets WHERE code_norm = ?', aliases.normalize(t));
  return hit ? hit.id : null;
}

/** One item as it arrives from the client, resolved against the catalogue and the asset book. */
function mtnLineValues(raw, headerFromLoc = null, headerToLoc = null) {
  const cat = categories.resolve(raw);
  return {
    store_item_id: toInt(raw.store_item_id),
    description: clean(raw.description),
    qty: toNum(raw.qty, 0),
    unit: clean(raw.unit),
    category: cat.category,
    category_id: cat.category_id,
    // Blank means "same as the note" — only a line that genuinely differs carries its own.
    from_location: clean(raw.from_location),
    to_location: clean(raw.to_location),
    from_asset_id: resolveAssetId(raw, 'from').assetId || assetByCode(raw.from_location),
    to_asset_id: resolveAssetId(raw, 'to').assetId || assetByCode(raw.to_location),
    // The place each end names, from the list (Stage 2) — picked, or read from the text.
    from_place: places.forEnd(raw.from_place, raw.from_location),
    to_place: places.forEnd(raw.to_place, raw.to_location),
    from_store_location_id: toInt(raw.from_store_location_id) || toInt(headerFromLoc) || null,
    to_store_location_id: toInt(raw.to_store_location_id) || toInt(headerToLoc) || null,
    reason: clean(raw.reason),
  };
}

function insertMtnLine(mtnId, raw, lineNo, headerFromLoc = null, headerToLoc = null) {
  const v = mtnLineValues(raw, headerFromLoc, headerToLoc);
  return run(
    `INSERT INTO mtn_lines (mtn_id, line_no, store_item_id, description, qty, unit, category, category_id,
                            from_location, to_location, from_asset_id, to_asset_id, reason, from_place, to_place,
                            from_store_location_id, to_store_location_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    mtnId, lineNo, v.store_item_id, v.description, v.qty, v.unit, v.category, v.category_id,
    v.from_location, v.to_location, v.from_asset_id, v.to_asset_id, v.reason, v.from_place, v.to_place,
    v.from_store_location_id, v.to_store_location_id
  ).lastInsertRowid;
}

/** The items as the client sent them, whether as `lines[]` or as the old one-item shape. */
function incomingMtnLines(b) {
  if (Array.isArray(b.lines) && b.lines.length) {
    return b.lines.filter((l) => l && (clean(l.description) || Number(l.qty) > 0));
  }
  // A transfer raised the way it always was: description + qty on the note itself.
  return b.description !== undefined || b.qty !== undefined
    ? [{ description: b.description, qty: b.qty, unit: b.unit, store_item_id: b.store_item_id,
      category: b.category, category_id: b.category_id,
      from_store_location_id: b.from_store_location_id, to_store_location_id: b.to_store_location_id }]
    : [];
}

// A note's two ends: the place picked from the list, or the one its text names (Stage 2). A place
// picked with no text writes the place's name as the text, so every screen and printout that
// reads the text still shows where the goods went.
/** The store location a picked place names: loc:<id>, or w:<workshop> when that workshop has one. */
function locationAtPlace(key) {
  const s = String(key || '').trim();
  const mLoc = /^(?:loc|sl):(\d+)$/i.exec(s);
  if (mLoc) return Number(mLoc[1]);
  const mWs = /^w:(\d+)$/i.exec(s);
  if (!mWs) return null;
  const ws = Number(mWs[1]);
  const p = storeLocations.resolvePhysicalStore(ws);
  return p && Number(storeLocations.resolveLegacyStoreId(p.id)) === ws ? Number(p.id) : null;
}

function resolveStoreLocationFromText(str) {
  const raw = clean(str);
  if (!raw) return null;
  const upperRaw = raw.toUpperCase().trim();
  const norm = upperRaw.replace(/[^A-Z0-9/ -]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!norm) return null;
  const locs = all('SELECT id, code, name FROM store_locations WHERE COALESCE(active, 1) = 1');
  for (const l of locs) {
    const code = String(l.code || '').toUpperCase().trim();
    const name = String(l.name || '').toUpperCase().trim();
    const bracketed = `[${code}] ${name}`;
    if (upperRaw === bracketed || norm === code || norm === name || norm === `${code} ${name}`) {
      return Number(l.id);
    }
  }
  return null;
}

function endsOf(b) {
  const out = {};
  for (const side of ['from', 'to']) {
    const key = places.forEnd(b[`${side}_place`], b[`${side}_location`]);
    const text = clean(b[`${side}_location`]) || (b[`${side}_place`] && key ? places.byKey(key).label : '');
    out[`${side}_place`] = key;
    out[`${side}_location`] = text || null;
  }
  return out;
}

router.post('/mtn', requireCap('stores.mtn.edit'), mtnCreateValidation, atomic('mtn_create', (req, res) => {
  const b = req.body;
  const items = incomingMtnLines(b);
  if (!items.length) return res.status(400).json({ error: 'A transfer needs at least one item' });
  const bad = items.findIndex((l) => !(Number(l.qty) > 0));
  if (bad >= 0) return res.status(400).json({ error: `Item ${bad + 1}: quantity must be more than 0` });

  const from = resolveAssetId(b, 'from');
  const to = resolveAssetId(b, 'to');
  const n = mtnNoOrFail(b.mtn_no);
  if (n.error) return res.status(409).json({ error: n.error });
  const mtnNo = n.no;
  const ends = endsOf(b);
  const fromLocId = toInt(b.from_store_location_id) || null;
  const toLocId = toInt(b.to_store_location_id) || null;

  if (fromLocId && toLocId && fromLocId === toLocId) {
    return res.status(400).json({ error: 'Origin and destination store locations cannot be the same' });
  }
  if (fromLocId) {
    const fl = get('SELECT id, COALESCE(active, 1) AS is_active FROM store_locations WHERE id = ?', fromLocId);
    if (!fl) return res.status(400).json({ error: 'Origin store location not found' });
    if (!fl.is_active) return res.status(400).json({ error: 'Origin store location is inactive' });
  }
  if (toLocId) {
    const tl = get('SELECT id, COALESCE(active, 1) AS is_active FROM store_locations WHERE id = ?', toLocId);
    if (!tl) return res.status(400).json({ error: 'Destination store location not found' });
    if (!tl.is_active) return res.status(400).json({ error: 'Destination store location is inactive' });
  }

  const mtnScope = require('../lib/context').storeScopeFor(req.user);
  // Someone assigned to a store, or naming store locations, must be at one end of what they write.
  // Someone with no store at all (scope.reach's rule: no store context) writes notes as before -
  // between two outside places too - and the workshop rules decide what they then see.
  if (!mtnScope.isGlobal && (hasStoreContext(req.user) || fromLocId || toLocId)) {
    // An end picked from the places list (Stage 2: w:<workshop>, loc:<id>) or matching a physical
    // store name/code names its store location just as well as from_store_location_id does.
    // Pure non-store / paper transfers (neither end resolves to a physical store) do not cross a
    // store tenancy boundary; when either end is a physical store, the user must be authorized to
    // dispatch from the origin store or receive at the destination store.
    const fromCheck = fromLocId || locationAtPlace(ends.from_place) || resolveStoreLocationFromText(ends.from_location);
    const toCheck = toLocId || locationAtPlace(ends.to_place) || resolveStoreLocationFromText(ends.to_location);
    if (fromCheck || toCheck) {
      const canFrom = fromCheck && mtnScope.canAccess(fromCheck, 'dispatch');
      const canTo = toCheck && mtnScope.canAccess(toCheck, 'receive');
      if (!canFrom && !canTo) {
        return res.status(403).json({
          error: 'Tenancy boundary violation: You must be assigned to either the origin or destination store location to transfer items.'
        });
      }
    }
  }

  let chainNo = clean(b.chain_no);
  const mrnId = toInt(b.mrn_id) || null;
  if (!chainNo && mrnId) {
    const mrn = get('SELECT chain_no FROM mrn WHERE id = ?', mrnId);
    if (mrn && mrn.chain_no) chainNo = mrn.chain_no;
  }

  const id = tx(() => {
    const info = run(
      `INSERT INTO mtn (mtn_no, txn_date, from_location, to_location, from_asset_id, to_asset_id, transferred_by, received_by, reason,
                        from_place, to_place, workshop_id, mrn_id, chain_no, from_store_location_id, to_store_location_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      mtnNo, b.txn_date || new Date().toISOString().slice(0, 10),
      ends.from_location, ends.to_location, from.assetId || null, to.assetId || null,
      b.transferred_by || null, b.received_by || null, b.reason || null, ends.from_place, ends.to_place,
      require('../lib/workshops').homeOf(req.user),   // Step 2c: the workshop that writes it
      mrnId, chainNo, fromLocId, toLocId
    );
    items.forEach((l, i) => insertMtnLine(info.lastInsertRowid, l, i + 1, fromLocId, toLocId));
    syncMtnHeader(info.lastInsertRowid);
    stores.stampTransfer(info.lastInsertRowid);
    stores.checkTransfer(req.user, info.lastInsertRowid);
    stock.rebuild({ transfersOf: info.lastInsertRowid });
    return info.lastInsertRowid;
  });
  audit.record({ userId: req.user.id, entity: 'mtn', entityId: id, action: 'create',
    after: { mtn_no: mtnNo, chain_no: chainNo, items: items.length } });
  res.status(201).json({ ...get('SELECT * FROM mtn WHERE id = ?', id), lines: mtnLines(id), chain_no: chainNo });
}));

const mtnLines = (mtnId) => all(
  `SELECT l.*, af.code AS from_asset_code, at2.code AS to_asset_code, fs.name AS from_store, ts.name AS to_store,
          fl.code AS from_store_location_code, fl.name AS from_store_location_name,
          tl.code AS to_store_location_code, tl.name AS to_store_location_name
     FROM mtn_lines l
     LEFT JOIN assets af  ON af.id  = l.from_asset_id
     LEFT JOIN assets at2 ON at2.id = l.to_asset_id
     LEFT JOIN workshops fs ON fs.id = l.from_store_id
     LEFT JOIN workshops ts ON ts.id = l.to_store_id
     LEFT JOIN store_locations fl ON fl.id = l.from_store_location_id
     LEFT JOIN store_locations tl ON tl.id = l.to_store_location_id
    WHERE l.mtn_id = ? ORDER BY l.line_no, l.id`, mtnId);

// Add an item to an existing note.
router.post('/mtn/:id/lines', requireCap('stores.mtn.edit'), guardMtn, asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  if (!get('SELECT id FROM mtn WHERE id = ?', id)) return res.status(404).json({ error: 'MTN not found' });
  if (!(toNum(req.body.qty, 0) > 0)) return res.status(400).json({ error: 'Quantity must be more than 0' });
  if (!clean(req.body.description)) return res.status(400).json({ error: 'Describe the item' });
  const lineId = tx(() => {
    stores.checkTransfer(req.user, id);
    const mtn = get('SELECT from_store_location_id, to_store_location_id FROM mtn WHERE id = ?', id);
    const next = (get('SELECT MAX(line_no) m FROM mtn_lines WHERE mtn_id = ?', id).m || 0) + 1;
    const newId = insertMtnLine(id, req.body, next, mtn ? mtn.from_store_location_id : null, mtn ? mtn.to_store_location_id : null);
    syncMtnHeader(id);
    stores.stampTransfer(id);
    stores.checkTransfer(req.user, id);
    stock.rebuild({ transfersOf: id });
    return newId;
  });
  audit.record({ userId: req.user.id, entity: 'mtn', entityId: id, action: 'update',
    after: { added_item: clean(req.body.description) } });
  res.status(201).json(get('SELECT * FROM mtn_lines WHERE id = ?', lineId));
}));

const MTN_LINE_EDITABLE = ['description', 'unit', 'from_location', 'to_location', 'reason', 'from_store_location_id', 'to_store_location_id'];

router.patch('/mtn/line/:id', requireCap('stores.mtn.edit'), guardMtnLine, asyncHandler((req, res) => {
  const lineId = toInt(req.params.id);
  const before = get('SELECT * FROM mtn_lines WHERE id = ?', lineId);
  if (!before) return res.status(404).json({ error: 'Item not found' });
  const sets = []; const params = []; const after = {};
  if (req.body.qty !== undefined) {
    const q = toNum(req.body.qty, 0);
    if (!(q > 0)) return res.status(400).json({ error: 'Quantity must be more than 0' });
    sets.push('qty = ?'); params.push(q); after.qty = q;
    // A line received in full was received at its quantity: correcting the quantity corrects what
    // came in with it, or the destination shelf keeps the old figure (stock.rebuild reads
    // qty_received). A short receipt was counted at the door and stays as counted.
    if (before.qty_received != null && Number(before.qty_received) === Number(before.qty)) {
      sets.push('qty_received = ?'); params.push(q);
    }
  }
  for (const c of MTN_LINE_EDITABLE) {
    if (req.body[c] === undefined) continue;
    const val = (c === 'from_store_location_id' || c === 'to_store_location_id') ? (toInt(req.body[c]) || null) : clean(req.body[c]);
    sets.push(`${c} = ?`); params.push(val); after[c] = val;
  }
  if (req.body.category_id !== undefined || req.body.category !== undefined) {
    const cat = categories.resolve(req.body);
    sets.push('category = ?', 'category_id = ?'); params.push(cat.category, cat.category_id);
    after.category = cat.category;
  }
  // Re-derive the machine link whenever either the link OR the text it came from is edited,
  // so correcting "LO-4925" to "Head Office" does not leave the old machine attached.
  for (const side of ['from', 'to']) {
    const given = req.body[`${side}_asset_id`] !== undefined || req.body[`${side}_asset`] !== undefined;
    if (!given && req.body[`${side}_location`] === undefined) continue;
    sets.push(`${side}_asset_id = ?`);
    params.push(given ? (resolveAssetId(req.body, side).assetId || null) : assetByCode(req.body[`${side}_location`]));
  }
  // The same for the place (Stage 2): a new text or a picked place re-derives it.
  for (const side of ['from', 'to']) {
    if (req.body[`${side}_place`] === undefined && req.body[`${side}_location`] === undefined) continue;
    const text = req.body[`${side}_location`] !== undefined ? req.body[`${side}_location`] : before[`${side}_location`];
    const key = places.forEnd(req.body[`${side}_place`], text);
    sets.push(`${side}_place = ?`); params.push(key); after[`${side}_place`] = key;
  }
  if (!sets.length) return res.json(before);
  tx(() => {
    stores.checkTransfer(req.user, before.mtn_id);
    run(`UPDATE mtn_lines SET ${sets.join(', ')} WHERE id = ?`, ...params, lineId);
    syncMtnHeader(before.mtn_id);
    // Stage 4: a new end may start (or stop) moving stock between two stores.
    if (after.from_place !== undefined || after.to_place !== undefined || after.from_store_location_id !== undefined || after.to_store_location_id !== undefined) stores.stampTransfer(before.mtn_id);
    stores.checkTransfer(req.user, before.mtn_id);
    stock.rebuild({ transfersOf: before.mtn_id });
  });
  audit.record({ userId: req.user.id, entity: 'mtn', entityId: before.mtn_id, action: 'update',
    before: Object.fromEntries(Object.keys(after).map((k) => [k, before[k]])), after });
  res.json(get('SELECT * FROM mtn_lines WHERE id = ?', lineId));
}));

router.delete('/mtn/line/:id', requireCap('stores.mtn.edit'), guardMtnLine, asyncHandler((req, res) => {
  const lineId = toInt(req.params.id);
  const line = get('SELECT * FROM mtn_lines WHERE id = ?', lineId);
  if (!line) return res.status(404).json({ error: 'Item not found' });
  // A note is a record of goods that moved; emptying it would leave a number standing for
  // nothing. Delete the transfer itself instead.
  if (get('SELECT COUNT(*) c FROM mtn_lines WHERE mtn_id = ?', line.mtn_id).c <= 1) {
    return res.status(409).json({ error: 'A transfer keeps at least one item — delete the transfer instead' });
  }
  tx(() => {
    stores.checkTransfer(req.user, line.mtn_id);
    run('DELETE FROM mtn_lines WHERE id = ?', lineId);
    syncMtnHeader(line.mtn_id);
    stock.rebuild({ transfersOf: line.mtn_id });
  });
  audit.record({ userId: req.user.id, entity: 'mtn', entityId: line.mtn_id, action: 'update',
    before: { removed_item: line.description, qty: line.qty }, after: {} });
  res.json({ ok: true });
}));

// Correct a transfer note — the number included. A transfer is a movement between stores,
// not an authority to spend, so there is no approval to invalidate; it is simply corrected
// and audited.
const MTN_EDITABLE = ['txn_date', 'description', 'from_location', 'to_location',
  'transferred_by', 'received_by', 'reason', 'from_store_location_id', 'to_store_location_id'];

router.patch('/mtn/:id', requireCap('stores.mtn.edit'), guardMtn, asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const before = get('SELECT * FROM mtn WHERE id = ?', id);
  if (!before) return res.status(404).json({ error: 'MTN not found' });

  const sets = []; const params = []; const after = {};
  if (req.body.mtn_no !== undefined) {
    const n = mtnNoOrFail(req.body.mtn_no, id);
    if (n.error) return res.status(409).json({ error: n.error });
    sets.push('mtn_no = ?'); params.push(n.no); after.mtn_no = n.no;
  }
  // qty / description / category describe an ITEM, and on a one-item note editing them here is
  // how the storekeeper has always corrected it — so they are passed through to that item.
  // On a note carrying several, there is no one item they could mean.
  const itemFields = ['qty', 'description', 'unit', 'category', 'category_id']
    .filter((k) => req.body[k] !== undefined);
  const lines = all('SELECT * FROM mtn_lines WHERE mtn_id = ? ORDER BY line_no, id', id);
  if (itemFields.length && lines.length > 1) {
    return res.status(409).json({
      error: `This transfer carries ${lines.length} items — edit the item itself, not the note`,
    });
  }
  if (req.body.qty !== undefined && !(toNum(req.body.qty, 0) > 0)) {
    return res.status(400).json({ error: 'Quantity must be more than 0' });
  }
  for (const c of MTN_EDITABLE) {
    if (req.body[c] === undefined) continue;
    sets.push(`${c} = ?`); params.push(clean(req.body[c])); after[c] = clean(req.body[c]);
  }
  // The place each end names (Stage 2): a new text or a picked place re-derives it.
  for (const side of ['from', 'to']) {
    if (req.body[`${side}_place`] === undefined && req.body[`${side}_location`] === undefined) continue;
    const text = req.body[`${side}_location`] !== undefined ? req.body[`${side}_location`] : before[`${side}_location`];
    const key = places.forEnd(req.body[`${side}_place`], text);
    sets.push(`${side}_place = ?`); params.push(key); after[`${side}_place`] = key;
  }
  if (!sets.length && !itemFields.length) return res.json(before);

  tx(() => {
    stores.checkTransfer(req.user, id);
    if (sets.length) run(`UPDATE mtn SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
    // Stage 4: new ends, or a new date, decide again which stores (if any) it moves stock between.
    if (after.from_place !== undefined || after.to_place !== undefined || after.txn_date !== undefined || after.from_store_location_id !== undefined || after.to_store_location_id !== undefined) stores.stampTransfer(id);
    stores.checkTransfer(req.user, id);
    if (itemFields.length && lines.length === 1) {
      const v = mtnLineValues({ ...lines[0], ...req.body });
      run(`UPDATE mtn_lines SET description = ?, qty = ?, unit = ?, category = ?, category_id = ? WHERE id = ?`,
        v.description, v.qty, v.unit, v.category, v.category_id, lines[0].id);
      Object.assign(after, { qty: v.qty, description: v.description });
      syncMtnHeader(id);
    }
    stock.rebuild({ transfersOf: id });
  });
  audit.record({ userId: req.user.id, entity: 'mtn', entityId: id, action: 'update',
    before: Object.fromEntries(Object.keys(after).map((k) => [k, before[k]])), after });
  res.json({ ...get('SELECT * FROM mtn WHERE id = ?', id), lines: mtnLines(id) });
}));

// ---- MTN Document & 4-Stage Lifecycle Endpoints -----------------------------
router.get('/mtn/:id/print.html', guardMtn, asyncHandler((req, res) => {
  const html = renderMtnDocumentHtml(req.params.id, { forPdf: false });
  if (!html) return res.status(404).send('Materials Transfer Note not found');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.send(html);
}));

router.get('/mtn/:id/download.pdf', guardMtn, asyncHandler(async (req, res) => {
  const html = renderMtnDocumentHtml(req.params.id, { forPdf: true });
  if (!html) return res.status(404).send('Materials Transfer Note not found');
  await sendPdf(res, `MTN-${req.params.id}.pdf`, html);
}));

// Stage 1: Approve Transfer Out (Store In-Charge / Workshop Engineer)
// THE SHELF FOLLOWS THE STAGE. A transfer leaves the sending store when it is dispatched and
// lands in the receiving store when it is accepted; a draft, one waiting for approval, an
// approved note not yet on the lorry and a rejected one move nothing (src/lib/stock.js
// transfers). So every stage below writes the note's movements again. Without that the stock
// stays as whatever the previous stage left behind — which is how a rejected transfer used to
// keep the goods off the shelf for good.
router.post('/mtn/:id/approve', requireCap('stores.mtn.approve'), guardMtn, asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const m = get('SELECT * FROM mtn WHERE id = ? OR mtn_no = ?', id, req.params.id);
  if (!m) return res.status(404).json({ error: 'MTN not found' });
  const s = signer(req.user.id);
  const sig = req.body.signature || s.sig || null;
  const now = new Date().toISOString();
  const role = (isAdmin(req.user) || req.user.roles.includes('workshop')) ? 'workshop' : 'manager';
  const desig = clean(req.body.approved_designation) || 'Store In-Charge';

  tx(() => {
    run(`UPDATE mtn SET status = 'approved', approved_by = ?, approved_sig = ?, approved_at = ?, approved_designation = ? WHERE id = ?`,
      s.name, sig, now, desig, m.id);
    run(`INSERT INTO mtn_approvals (mtn_id, stage, role, approver_id, signed_name, signature, decision, reason)
         VALUES (?, 'approve', ?, ?, ?, ?, 'approved', ?)`,
      m.id, role, req.user.id, s.name, sig, req.body.reason || null);
    stock.rebuild({ transfersOf: m.id });
  });

  audit.record({ userId: req.user.id, entity: 'mtn', entityId: m.id, action: 'approve', after: { approved_by: s.name, status: 'approved' }, reason: req.body.reason });
  emitter.emit('stock_updated', { mtn_id: m.id, action: 'approve' });
  res.json(get('SELECT * FROM mtn WHERE id = ?', m.id));
}));

// MTN Rejection Endpoint
router.post('/mtn/:id/reject', requireCap('stores.mtn.reject'), guardMtn, asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const m = get('SELECT * FROM mtn WHERE id = ? OR mtn_no = ?', id, req.params.id);
  if (!m) return res.status(404).json({ error: 'MTN not found' });
  if (!String(req.body.reason || '').trim()) return res.status(400).json({ error: 'A reason is required to reject' });
  const s = signer(req.user.id);
  const role = (isAdmin(req.user) || req.user.roles.includes('workshop')) ? 'workshop' : 'manager';

  tx(() => {
    run(`UPDATE mtn SET status = 'rejected', rejection_reason = ? WHERE id = ?`, req.body.reason, m.id);
    run(`INSERT INTO mtn_approvals (mtn_id, stage, role, approver_id, signed_name, signature, decision, reason)
         VALUES (?, 'approve', ?, ?, ?, ?, 'rejected', ?)`,
      m.id, role, req.user.id, s.name, req.body.signature || s.sig || null, req.body.reason);
    stock.rebuild({ transfersOf: m.id });   // rejected: the goods go back on the shelf
  });

  audit.record({ userId: req.user.id, entity: 'mtn', entityId: m.id, action: 'reject', after: { status: 'rejected' }, reason: req.body.reason });
  emitter.emit('stock_updated', { mtn_id: m.id, action: 'reject' });
  res.json(get('SELECT * FROM mtn WHERE id = ?', m.id));
}));

// Stage 2: Dispatch / In Transit (Driver or Dispatching Clerk signs)
router.post('/mtn/:id/dispatch', requireCap('stores.mtn.edit'), guardMtn, atomic('mtn_dispatch', (req, res) => {
  const id = toInt(req.params.id);
  const m = get('SELECT * FROM mtn WHERE id = ?', id);
  if (!m) return res.status(404).json({ error: 'MTN not found' });

  const issueStoreScope = require('../lib/context').storeScopeFor(req.user);
  let fromStoreId = m.from_store_location_id || null;
  if (!fromStoreId && (m.from_store_id || m.workshop_id)) {
    const resolved = storeLocations.resolvePhysicalStore(m.from_store_id || m.workshop_id);
    fromStoreId = resolved ? Number(resolved.id) : (m.from_store_id || m.workshop_id);
  }
  const activeStoreId = (req.activeContext && req.activeContext.activeStoreId) || req.user.activeStoreId || (req.user.storeLocations && req.user.storeLocations[0] && req.user.storeLocations[0].id) || req.user.store_location_id;

  if (!issueStoreScope.isGlobal && fromStoreId) {
    const assignedOrigin = Array.isArray(issueStoreScope.storeIds) && issueStoreScope.storeIds.includes(Number(fromStoreId));
    if (!assignedOrigin) {
      return res.status(403).json({ error: 'Only the origin store may dispatch this transfer.' });
    }
    if (!issueStoreScope.canAccess(fromStoreId, 'dispatch')) {
      return res.status(403).json({ error: 'You do not have authorization to dispatch MTNs from this store location.' });
    }
  }
  if (m.stock_synced_at) {
    return res.json({ ok: true, status: m.status, received_by: m.received_by, received_at: m.received_at });
  }
  const s = signer(req.user.id);
  const appBy = clean(req.body.approved_by) || s.name;
  const appSig = clean(req.body.approved_sig) || s.sig || null;
  const desig = clean(req.body.approved_designation) || 'Store In-Charge';
  const recBy = clean(req.body.received_by) || clean(req.body.driver_name) || s.name;
  const recSig = clean(req.body.received_sig) || null;
  const recDesig = clean(req.body.received_designation) || 'Transport Driver';
  const now = new Date().toISOString();

  tx(() => {
    run(`UPDATE mtn SET status = 'dispatched',
                        approved_by = COALESCE(?, approved_by), approved_sig = COALESCE(?, approved_sig), approved_at = COALESCE(?, approved_at), approved_designation = COALESCE(?, approved_designation),
                        received_by = ?, received_sig = ?, received_at = ?, received_designation = ? WHERE id = ?`,
      appBy, appSig, now, desig, recBy, recSig, now, recDesig, id);
    run(`INSERT INTO mtn_approvals (mtn_id, stage, role, approver_id, signed_name, signature, decision, reason)
         VALUES (?, 'dispatch', 'driver', ?, ?, ?, 'approved', ?)`,
      id, req.user.id, recBy, recSig, req.body.reason || 'Handed over for transit');
    stock.rebuild({ transfersOf: id });     // out of the sending store: it is on the lorry
    const outgoing = all(`SELECT sm.section, sm.item_key, COALESCE(sm.physical_store_id, sm.store_id) AS store_id,
                                  -SUM(sm.qty) AS delta
      FROM stock_moves sm JOIN mtn_lines l ON l.id = sm.source_id
      WHERE sm.source_table = 'mtn_lines' AND sm.kind = 'out' AND sm.counts = 1 AND l.mtn_id = ?
      GROUP BY sm.section, sm.item_key, COALESCE(sm.physical_store_id, sm.store_id)`, id);
    stockRule.check(outgoing, { actor: req.user });
    syncMtnStock(id);
    supplyRoutes.onMtnDispatched(id);
  });

  const linesCount = (get('SELECT COUNT(*) c FROM mtn_lines WHERE mtn_id = ?', id) || {}).c || 0;
  audit.record({
    userId: req.user.id,
    entity: 'mtn',
    entityId: id,
    action: 'dispatch',
    ip: req.ip || req.connection?.remoteAddress,
    from_store_location_id: m.from_store_location_id,
    to_store_location_id: m.to_store_location_id,
    lines_count: linesCount,
    override: issueStoreScope.isGlobal && fromStoreId && activeStoreId && Number(fromStoreId) !== Number(activeStoreId),
    after: { status: 'dispatched', received_by: recBy }
  });
  emitter.emit('stock_updated', { mtn_id: id, action: 'dispatch' });
  res.json({ ok: true, status: 'dispatched', received_by: recBy, received_at: now });
}));

// Stage 3: In Transit / Received By (Driver or Receiving Store Clerk)
router.post('/mtn/:id/receive', requireCap('stores.mtn.edit'), guardMtn, atomic('mtn_receive', (req, res) => {
  const id = toInt(req.params.id);
  const m = get('SELECT * FROM mtn WHERE id = ?', id);
  if (!m) return res.status(404).json({ error: 'MTN not found' });

  const receiveStoreScope = require('../lib/context').storeScopeFor(req.user);
  let toStoreId = m.to_store_location_id || null;
  if (!toStoreId && m.to_store_id) {
    const resolved = storeLocations.resolvePhysicalStore(m.to_store_id);
    toStoreId = resolved ? Number(resolved.id) : m.to_store_id;
  }
  const activeStoreId = (req.activeContext && req.activeContext.activeStoreId) || req.user.activeStoreId || (req.user.storeLocations && req.user.storeLocations[0] && req.user.storeLocations[0].id) || req.user.store_location_id;

  if (!receiveStoreScope.isGlobal && toStoreId) {
    const assignedDest = Array.isArray(receiveStoreScope.storeIds) && receiveStoreScope.storeIds.includes(Number(toStoreId));
    if (!assignedDest) {
      return res.status(403).json({ error: 'Only the destination store may receive or accept this transfer.' });
    }
    if (!receiveStoreScope.canAccess(toStoreId, 'receive')) {
      return res.status(403).json({ error: 'You do not have authorization to receive MTNs addressed to this destination store.' });
    }
  }

  const recBy = clean(req.body.received_by) || req.user.fullName || req.user.username;
  const recSig = clean(req.body.received_sig) || null;
  const desig = clean(req.body.received_designation) || 'Transport Driver';
  const now = new Date().toISOString();

  tx(() => {
    run(`UPDATE mtn SET status = 'received', received_by = ?, received_sig = ?, received_at = ?, received_designation = ? WHERE id = ?`,
      recBy, recSig, now, desig, id);
    run(`INSERT INTO mtn_approvals (mtn_id, stage, role, approver_id, signed_name, signature, decision, reason)
         VALUES (?, 'receive', 'driver', ?, ?, ?, 'approved', ?)`,
      id, req.user.id, recBy, recSig, req.body.reason || 'Transit confirmed');
    stock.rebuild({ transfersOf: id });     // received at destination
    syncMtnReceiveStock(id);
  });

  const linesCount = (get('SELECT COUNT(*) c FROM mtn_lines WHERE mtn_id = ?', id) || {}).c || 0;
  audit.record({
    userId: req.user.id,
    entity: 'mtn',
    entityId: id,
    action: 'receive',
    ip: req.ip || req.connection?.remoteAddress,
    from_store_location_id: m.from_store_location_id,
    to_store_location_id: m.to_store_location_id,
    lines_count: linesCount,
    override: receiveStoreScope.isGlobal && toStoreId && activeStoreId && Number(toStoreId) !== Number(activeStoreId),
    after: { status: 'received', received_by: recBy }
  });
  emitter.emit('stock_updated', { mtn_id: id, action: 'receive' });
  res.json({ ok: true, status: 'received', received_by: recBy, received_at: now });
}));

// Stage 4: Destination Accepted By (Destination Store Manager / In-Charge)
router.post('/mtn/:id/accept', requireCap('stores.mtn.edit'), guardMtn, atomic('mtn_accept', (req, res) => {
  const id = toInt(req.params.id);
  const m = get('SELECT * FROM mtn WHERE id = ?', id);
  if (!m) return res.status(404).json({ error: 'MTN not found' });

  const receiveStoreScope = require('../lib/context').storeScopeFor(req.user);
  let toStoreId = m.to_store_location_id || null;
  if (!toStoreId && m.to_store_id) {
    const resolved = storeLocations.resolvePhysicalStore(m.to_store_id);
    toStoreId = resolved ? Number(resolved.id) : m.to_store_id;
  }
  const activeStoreId = (req.activeContext && req.activeContext.activeStoreId) || req.user.activeStoreId || (req.user.storeLocations && req.user.storeLocations[0] && req.user.storeLocations[0].id) || req.user.store_location_id;

  if (!receiveStoreScope.isGlobal && toStoreId) {
    const assignedDest = Array.isArray(receiveStoreScope.storeIds) && receiveStoreScope.storeIds.includes(Number(toStoreId));
    if (!assignedDest) {
      return res.status(403).json({ error: 'Only the destination store may receive or accept this transfer.' });
    }
    if (!receiveStoreScope.canAccess(toStoreId, 'receive')) {
      return res.status(403).json({ error: 'You do not have authorization to accept MTNs addressed to this destination store.' });
    }
  }
  const s = signer(req.user.id);
  const accBy = clean(req.body.accepted_by) || s.name;
  const accSig = clean(req.body.accepted_sig) || s.sig || null;
  const desig = clean(req.body.accepted_designation) || 'Receiving Storekeeper';
  const now = new Date().toISOString();

  tx(() => {
    run(`UPDATE mtn SET status = 'accepted', accepted_by = ?, accepted_sig = ?, accepted_at = ?, accepted_designation = ? WHERE id = ?`,
      accBy, accSig, now, desig, id);
    run(`INSERT INTO mtn_approvals (mtn_id, stage, role, approver_id, signed_name, signature, decision, reason)
         VALUES (?, 'accept', 'storekeeper', ?, ?, ?, 'approved', ?)`,
      id, req.user.id, accBy, accSig, req.body.reason || 'Goods received, inspected and accepted into destination stock');
    supplyRoutes.onMtnAccepted(id, req.body.receipts || req.body.items, req.user);
    stock.rebuild({ transfersOf: id });     // into the receiving store
    syncMtnReceiveStock(id);
  });

  const discrepancies = all('SELECT * FROM delivery_discrepancies WHERE mtn_id = ? ORDER BY id DESC', id);
  const linesCount = (get('SELECT COUNT(*) c FROM mtn_lines WHERE mtn_id = ?', id) || {}).c || 0;
  audit.record({
    userId: req.user.id,
    entity: 'mtn',
    entityId: id,
    action: 'accept',
    ip: req.ip || req.connection?.remoteAddress,
    from_store_location_id: m.from_store_location_id,
    to_store_location_id: m.to_store_location_id,
    lines_count: linesCount,
    override: receiveStoreScope.isGlobal && toStoreId && activeStoreId && Number(toStoreId) !== Number(activeStoreId),
    after: { status: 'accepted', accepted_by: accBy, discrepancies_count: discrepancies.length }
  });
  emitter.emit('stock_updated', { mtn_id: id, action: 'accept' });
  res.json({ ok: true, status: 'accepted', accepted_by: accBy, accepted_at: now, discrepancies });
}));

// MTN Multi-Party Signatures Update
router.post('/mtn/:id/sign', requireCap('stores.mtn.edit'), guardMtn, asyncHandler((req, res) => {
  const id = toInt(req.params.id);
  const m = get('SELECT * FROM mtn WHERE id = ?', id);
  if (!m) return res.status(404).json({ error: 'MTN not found' });
  if ((req.body.approved_by !== undefined || req.body.approved_sig !== undefined) && !hasCap(req.user, 'stores.mtn.approve') && !isAdmin(req.user)) {
    return res.status(403).json({ error: 'Segregation of duties: MTN approval signature requires stores.mtn.approve capability' });
  }
  const sets = [];
  const params = [];
  if (req.body.prepared_by !== undefined) { sets.push('prepared_by = ?'); params.push(clean(req.body.prepared_by)); }
  if (req.body.prepared_sig !== undefined) {
    const chk = validateSigInput(req.body.prepared_sig);
    if (!chk.ok) return res.status(400).json({ error: chk.error });
    sets.push('prepared_sig = ?', "prepared_at = datetime('now')"); params.push(chk.value);
  }
  if (req.body.approved_by !== undefined) { sets.push('approved_by = ?'); params.push(clean(req.body.approved_by)); }
  if (req.body.approved_sig !== undefined) {
    const chk = validateSigInput(req.body.approved_sig);
    if (!chk.ok) return res.status(400).json({ error: chk.error });
    sets.push('approved_sig = ?', "approved_at = datetime('now')"); params.push(chk.value);
  }
  if (req.body.received_by !== undefined) { sets.push('received_by = ?'); params.push(clean(req.body.received_by)); }
  if (req.body.received_sig !== undefined) {
    const chk = validateSigInput(req.body.received_sig);
    if (!chk.ok) return res.status(400).json({ error: chk.error });
    sets.push('received_sig = ?', "received_at = datetime('now')"); params.push(chk.value);
  }
  if (req.body.accepted_by !== undefined) { sets.push('accepted_by = ?'); params.push(clean(req.body.accepted_by)); }
  if (req.body.accepted_sig !== undefined) {
    const chk = validateSigInput(req.body.accepted_sig);
    if (!chk.ok) return res.status(400).json({ error: chk.error });
    sets.push('accepted_sig = ?', "accepted_at = datetime('now')"); params.push(chk.value);
  }
  if (sets.length) {
    run(`UPDATE mtn SET ${sets.join(', ')} WHERE id = ?`, ...params, id);
  }
  res.json(get('SELECT * FROM mtn WHERE id = ?', id));
}));

// ---- exports --------------------------------------------------------------
router.get('/export/mrn.xlsx', asyncHandler(async (req, res) => {
  const rows = all(`SELECT m.mrn_no, m.req_date, a.code AS asset_code, m.purpose, m.status,
                           ${mrnReceiptSql('m.id')}
                      FROM mrn m LEFT JOIN assets a ON a.id = m.asset_id
                     WHERE 1 = 1${ownWs(req.user, 'm.workshop_id')} ORDER BY m.id DESC`);   // Step 2c
  await sendXlsx(res, 'mrn.xlsx', [{
    name: 'MRN',
    columns: [
      { header: 'MRN No', key: 'mrn_no' }, { header: 'Date', key: 'req_date' },
      { header: 'Asset', key: 'asset_code' }, { header: 'Purpose', key: 'purpose' }, { header: 'Status', key: 'status' },
      // 'Status' says received; this says when the last goods against the request came in.
      { header: 'Received date', key: 'received_date', width: 32 },
    ],
    // A request has no single qty_received, so judge it by whether anything is dated against it.
    rows: rows.map((r) => ({ ...r, received_date: exportReceived({ ...r, qty_received: r.last_received ? 1 : 0 }) })),
  }]);
}));

// ===========================================================================
// Step 7: Automated Reorder Point (ROP) & Inter-Workshop Stock Rebalancing
// ===========================================================================

// Comprehensive store reorder analysis, stock health, and inter-workshop opportunities
router.get('/rebalance/analysis', permissions.requireModule('stores', 'view'), asyncHandler((req, res) => {
  const context = require('../lib/context');
  const explicitPhys = req.query.physical_store_id ? toInt(req.query.physical_store_id) : null;
  const explicitStore = req.query.store_id ? toInt(req.query.store_id) : null;
  const physicalStoreId = explicitPhys || (!explicitStore ? (req.user.activeStoreId || null) : null);
  if (physicalStoreId) {
    context.assertStoreAccess(req, physicalStoreId);
  } else if (explicitStore) {
    const resolvedCtx = reorderRebalance.resolveStoreContext(explicitStore);
    if (resolvedCtx && resolvedCtx.physical_store_id) {
      context.assertStoreAccess(req, resolvedCtx.physical_store_id);
    }
  }
  const userStore = stores.homeStore(req.user) || 1;
  const storeId = explicitStore || (!physicalStoreId ? userStore : null);
  const targetStore = physicalStoreId ? { physical_store_id: physicalStoreId } : storeId;
  const section = req.query.section ? String(req.query.section).toLowerCase() : null;
  const days = req.query.days ? toInt(req.query.days) : 90;

  const storeData = reorderRebalance.calculateStoreRop(targetStore, { demandDays: days, isPhysicalStore: Boolean(physicalStoreId) });
  const opportunities = reorderRebalance.findRebalanceOpportunities({ storeId, physicalStoreId, section });

  // Also find all surplus items in THIS store that can be donated to other stores
  const mySurplus = storeData.items.filter((it) => it.available_surplus > 0);

  res.json({
    ok: true,
    store_id: storeData.store_id,
    physical_store_id: storeData.physical_store_id,
    store_name: storeData.store_name,
    store_code: storeData.store_code,
    store_type: storeData.store_type,
    kpis: storeData.kpis,
    items: section ? storeData.items.filter((it) => it.section === section) : storeData.items,
    opportunities,
    surplus_available: mySurplus
  });
}));

// Apply computed ROP, Safety Stock, and ROQ levels
router.post('/rebalance/apply-rop', permissions.requireModule('stores', 'edit'), asyncHandler((req, res) => {
  const b = req.body || {};
  const physicalStoreId = toInt(b.physical_store_id);
  const storeId = toInt(b.store_id) || stores.homeStore(req.user) || 1;
  const targetStore = physicalStoreId ? { physical_store_id: physicalStoreId, store_id: storeId } : storeId;

  if (!stores.mayManage(req.user, storeId)) {
    return res.status(403).json({ error: `You set levels only for your own store (${stores.label(stores.homeStore(req.user))}).` });
  }
  const items = Array.isArray(b.items) ? b.items : [];
  if (items.length === 0) {
    return res.status(400).json({ error: 'No items provided for ROP application.' });
  }

  const result = reorderRebalance.applyRopLevels(targetStore, items, req.user);
  res.json(result);
}));

// 1-Click Inter-Store Material Transfer Note (MTN) Creation
router.post('/rebalance/create-mtn', permissions.requireModule('stores', 'edit'), asyncHandler((req, res) => {
  const b = req.body || {};
  const fromStoreId = toInt(b.from_store_id);
  const toStoreId = toInt(b.to_store_id);
  const fromStoreLocationId = toInt(b.from_store_location_id);
  const toStoreLocationId = toInt(b.to_store_location_id);
  const items = Array.isArray(b.items) ? b.items : [];

  if ((!fromStoreId && !fromStoreLocationId) || (!toStoreId && !toStoreLocationId)) {
    return res.status(400).json({ error: 'Source and destination store IDs are required.' });
  }
  if (items.length === 0) {
    return res.status(400).json({ error: 'At least one item must be provided for transfer.' });
  }

  const result = reorderRebalance.createRebalanceMtn({
    fromStoreId,
    toStoreId,
    fromStoreLocationId,
    toStoreLocationId,
    items,
    reason: b.reason,
    user: req.user
  });
  res.json(result);
}));

// Item-level consumption history and demand curve
router.get('/rebalance/item-history', permissions.requireModule('stores', 'view'), asyncHandler((req, res) => {
  const section = String(req.query.section || 'general').toLowerCase();
  const itemKey = String(req.query.item_key || '').trim();
  if (!itemKey) return res.status(400).json({ error: 'item_key is required.' });

  const physicalStoreId = req.query.physical_store_id ? toInt(req.query.physical_store_id) : null;
  const storeId = req.query.store_id ? toInt(req.query.store_id) : null;
  const targetStore = physicalStoreId ? { physical_store_id: physicalStoreId } : (storeId || stores.homeStore(req.user) || 1);
  const days = req.query.days ? toInt(req.query.days) : 90;

  const history = reorderRebalance.getItemDemandHistory(section, itemKey, targetStore, { days, isPhysicalStore: Boolean(physicalStoreId) });
  const rop = reorderRebalance.calculateItemRop(section, itemKey, targetStore, { demandDays: days, isPhysicalStore: Boolean(physicalStoreId) });

  res.json({
    ok: true,
    history,
    rop
  });
}));

// Storekeeper Workspace & Physical Store Cockpit
router.get('/cockpit', permissions.requireModule('stores', 'view'), asyncHandler((req, res) => {
  const context = require('../lib/context');
  const explicitPhys = req.query.physical_store_id ? toInt(req.query.physical_store_id) : null;
  const explicitStore = req.query.store_id ? toInt(req.query.store_id) : null;
  const physicalStoreId = explicitPhys || (!explicitStore ? (req.user.activeStoreId || null) : null);
  if (physicalStoreId) {
    context.assertStoreAccess(req, physicalStoreId);
  } else if (explicitStore) {
    const resolvedCtx = reorderRebalance.resolveStoreContext(explicitStore);
    if (resolvedCtx && resolvedCtx.physical_store_id) {
      context.assertStoreAccess(req, resolvedCtx.physical_store_id);
    }
  }
  const userStore = stores.homeStore(req.user) || 1;
  const storeId = explicitStore || (!physicalStoreId ? userStore : null);
  const targetStore = physicalStoreId ? { physical_store_id: physicalStoreId } : storeId;
  const days = req.query.days ? toInt(req.query.days) : 90;

  // 1. Resolve Store Context
  const ctx = reorderRebalance.resolveStoreContext(targetStore);
  const physId = ctx.physical_store_id;
  const sId = ctx.store_id;

  // 2. ROP & Deficit Analysis
  const storeData = reorderRebalance.calculateStoreRop(targetStore, { demandDays: days, isPhysicalStore: Boolean(physId) });
  const opportunities = reorderRebalance.findRebalanceOpportunities({ storeId: sId, physicalStoreId: physId });

  // 3. Inbound Transfers (MTNs arriving at this store: in-transit or received)
  let inWhere = '';
  const inParams = [];
  if (physId) {
    inWhere = `(m.to_store_location_id = ?
                OR EXISTS (SELECT 1 FROM mtn_lines ml WHERE ml.mtn_id = m.id AND ml.to_store_location_id = ?)
                OR (m.to_store_location_id IS NULL AND EXISTS (SELECT 1 FROM mtn_lines ml WHERE ml.mtn_id = m.id AND ml.to_store_id = ?)))`;
    inParams.push(physId, physId, sId);
  } else {
    inWhere = 'EXISTS (SELECT 1 FROM mtn_lines ml WHERE ml.mtn_id = m.id AND ml.to_store_id = ?)';
    inParams.push(sId);
  }
  const inboundTransfers = all(`
    SELECT m.id, m.mtn_no, m.chain_no, m.txn_date, m.status, m.from_location, m.to_location,
           m.from_store_location_id, m.to_store_location_id,
           fsl.code AS from_store_location_code, tsl.code AS to_store_location_code,
           (SELECT COUNT(*) FROM mtn_lines ml WHERE ml.mtn_id = m.id) AS item_count,
           (SELECT ROUND(COALESCE(SUM(qty), 0), 2) FROM mtn_lines ml WHERE ml.mtn_id = m.id) AS total_qty,
           (SELECT ml.description FROM mtn_lines ml WHERE ml.mtn_id = m.id LIMIT 1) AS sample_item
      FROM mtn m
      LEFT JOIN store_locations fsl ON fsl.id = m.from_store_location_id
      LEFT JOIN store_locations tsl ON tsl.id = m.to_store_location_id
     WHERE (${inWhere})
       AND m.status IN ('approved', 'dispatched', 'received')
     ORDER BY m.id DESC LIMIT 30
  `, ...inParams);

  // 4. Outbound Transfers (MTNs shipping out from this store: to approve or to dispatch)
  let outWhere = '';
  const outParams = [];
  if (physId) {
    outWhere = `(m.from_store_location_id = ?
                 OR EXISTS (SELECT 1 FROM mtn_lines ml WHERE ml.mtn_id = m.id AND ml.from_store_location_id = ?)
                 OR (m.from_store_location_id IS NULL AND EXISTS (SELECT 1 FROM mtn_lines ml WHERE ml.mtn_id = m.id AND ml.from_store_id = ?)))`;
    outParams.push(physId, physId, sId);
  } else {
    outWhere = 'EXISTS (SELECT 1 FROM mtn_lines ml WHERE ml.mtn_id = m.id AND ml.from_store_id = ?)';
    outParams.push(sId);
  }
  const outboundTransfers = all(`
    SELECT m.id, m.mtn_no, m.chain_no, m.txn_date, m.status, m.from_location, m.to_location,
           m.from_store_location_id, m.to_store_location_id,
           fsl.code AS from_store_location_code, tsl.code AS to_store_location_code,
           (SELECT COUNT(*) FROM mtn_lines ml WHERE ml.mtn_id = m.id) AS item_count,
           (SELECT ROUND(COALESCE(SUM(qty), 0), 2) FROM mtn_lines ml WHERE ml.mtn_id = m.id) AS total_qty,
           (SELECT ml.description FROM mtn_lines ml WHERE ml.mtn_id = m.id LIMIT 1) AS sample_item
      FROM mtn m
      LEFT JOIN store_locations fsl ON fsl.id = m.from_store_location_id
      LEFT JOIN store_locations tsl ON tsl.id = m.to_store_location_id
     WHERE (${outWhere})
       AND m.status IN ('draft', 'approved')
     ORDER BY m.id DESC LIMIT 30
  `, ...outParams);

  // 5. Open Requisitions (MRNs targeting this workshop/site store)
  const openMrns = all(`
    SELECT m.id, m.mrn_no, m.chain_no, m.req_date, m.status, m.site_authority_status,
           m.purpose, a.code AS asset_code,
           (SELECT COUNT(*) FROM mrn_lines ml WHERE ml.mrn_id = m.id) AS item_count,
           (SELECT COUNT(*) FROM mrn_lines ml WHERE ml.mrn_id = m.id AND ml.qty_received < ml.qty) AS pending_lines
      FROM mrn m
      LEFT JOIN assets a ON a.id = m.asset_id
     WHERE m.workshop_id = ?
       AND m.status NOT IN ('received', 'rejected', 'closed')
     ORDER BY m.id DESC LIMIT 20
  `, sId);

  // 6. Surplus available to donate
  const mySurplus = storeData.items.filter((it) => it.available_surplus > 0);

  // 7. Deficits needing action
  const urgentDeficits = storeData.items.filter((it) => it.shortfall > 0);

  res.json({
    ok: true,
    store: {
      physical_store_id: physId,
      store_id: sId,
      name: ctx.name,
      code: ctx.code,
      store_type: ctx.store_type
    },
    kpis: {
      ...storeData.kpis,
      inbound_pending: inboundTransfers.length,
      outbound_pending: outboundTransfers.length,
      open_mrns: openMrns.length,
      surplus_items_count: mySurplus.length
    },
    inbound_transfers: inboundTransfers,
    outbound_transfers: outboundTransfers,
    open_mrns: openMrns,
    rebalance_opportunities: opportunities,
    urgent_deficits: urgentDeficits,
    surplus_available: mySurplus
  });
}));

router.syncIssueToLedgers = syncIssueToLedgers;
return router;
}
