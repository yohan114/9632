'use strict';

/**
 * Canonical Workshop Return Service (PostgreSQL 16+ — Phase 2B).
 *
 * Single authoritative write path for `POST /api/stores/issues/:id/return`:
 *  - Acquires `SELECT ... FOR UPDATE` on the parent `issues` row so concurrent
 *    double-return requests serialize cleanly and reject any excess quantity (`400`).
 *  - Posts canonical `RETURN_IN` via `StockLedgerService.postMovement()` at the
 *    original issue unit cost (or original `ISSUE_OUT` transaction cost).
 *  - Inserts negative `job_parts` (`source_type = 'return'`, `qty = -qty`),
 *    decrements `mrn_lines.qty_issued`, mirrors legacy `stock_moves`
 *    (`source_table = 'issue_returns'`), and refreshes job & vehicle monthly costs.
 */

const { formatDateOnly } = require('../../db/adapter');
const sa = () => require('../../lib/storesAsync');
const { fail, clean, day, idOf, identity } = require('../../lib/storesAsync');
const StockLedgerService = require('./StockLedgerService');
const GrnService = require('./GrnService');

const isPgRepo = (repo) => Boolean(repo && repo.client === 'postgres' && typeof repo.coreDb === 'function');
const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

function positiveQty(value) {
  const qty = Number(value);
  if (!Number.isFinite(qty) || qty <= 0 || qty < 0.000001) fail(400, 'Quantity must be more than zero');
  return qty;
}

async function returnIssue(repo, req, access, issueIdRaw, deps = {}) {
  const { itemById, move, refreshCosts } = sa();
  const { storeFor, askedStore } = deps;
  const issueId = idOf(issueIdRaw);
  const lockSql = isPgRepo(repo) ? ' FOR UPDATE' : '';

  const issue = await repo.get(`SELECT * FROM issues WHERE id = ?${lockSql}`, issueId);
  if (!issue) fail(404, 'Issue not found');
  if (issue.voided) fail(409, 'This issue was cancelled — there is nothing to return.');

  const qty = positiveQty(req.body?.qty);
  const retRow = await repo.get('SELECT COALESCE(SUM(qty), 0)::double precision AS v FROM issue_returns WHERE issue_id = ?', issueId);
  const back = Number(retRow?.v || 0);
  const left = r2(Number(issue.qty) - back);
  if (qty > left + 0.001) fail(400, `Only ${left} of this issue can come back.`);

  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.return_date || '')) ? req.body.return_date : day();
  const issueDateStr = formatDateOnly(issue.issue_date) || '';
  if (issueDateStr && date < issueDateStr) fail(400, 'A return cannot be dated before the issue.');

  const loc = await storeFor(repo, req, access, issue.physical_store_id || (askedStore ? askedStore(req) : null), 'receive');
  const note = clean(req.body?.note);

  const rid = await repo.insert(
    `INSERT INTO issue_returns (issue_id, qty, return_date, note, store_id, physical_store_id, returned_by)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    issue.id, qty, date, note, issue.store_id || null, loc.id, req.user.id
  );

  const ownPart = await repo.get("SELECT job_id, unit_price FROM job_parts WHERE source_type = 'issue' AND source_id = ? LIMIT 1", issue.id);
  if (ownPart) {
    const jpId = await repo.insert(
      `INSERT INTO job_parts (job_id, source_type, source_id, description, qty, unit_price, is_external_repair)
       VALUES (?, 'return', ?, ?, ?, ?, FALSE)`,
      ownPart.job_id, rid, 'Returned to store: ' + (issue.description || ''), -qty, ownPart.unit_price
    );
    await repo.run('UPDATE issue_returns SET job_part_id = ? WHERE id = ?', jpId, rid);
  }

  const item = await itemById(repo, issue.store_item_id);
  const shelf = identity(item, issue.description, issue.category);
  const isNonStock = String(issue.mapping_status || '').toUpperCase() === 'NON_STOCK';

  // Canonical StockLedgerService RETURN_IN at original issue cost (PG only)
  if (isPgRepo(repo) && !isNonStock) {
    const core = repo.coreDb();
    const isCwSchema = !repo.schema || String(repo.schema).toLowerCase() === 'cw';
    const issSrcTable = isCwSchema ? 'issues' : `${repo.schema}.issues`;
    const origIssTxn = await core.get(
      `SELECT stock_item_id, unit_cost::double precision AS unit_cost
         FROM core.stock_transactions
        WHERE idempotency_key = ?
           OR (source_table = ? AND source_id = ? AND txn_type = 'ISSUE_OUT')
        ORDER BY id ASC LIMIT 1`,
      [`issue:${repo.schema}:${issue.id}`, issSrcTable, Number(issue.id)]
    );

    let stockItemId = idOf(origIssTxn?.stock_item_id) || idOf(issue.stock_item_id) || idOf(item?.stock_item_id);
    if (!stockItemId) {
      const resolved = await GrnService.resolveOrProvisionStockItem(repo, req, {
        stockItemId: issue.stock_item_id,
        storeItem: item,
        description: issue.description,
        partNumber: issue.part_number || item?.part_number,
        category: issue.category,
        unit: issue.unit || item?.unit || 'nos',
        unitPrice: issue.unit_price != null ? Number(issue.unit_price) : null,
        mappingStatus: issue.mapping_status,
      });
      if (resolved) stockItemId = Number(resolved.id);
    }

    if (stockItemId) {
      const returnUnitCost = issue.unit_price != null && Number(issue.unit_price) > 0
        ? Number(issue.unit_price)
        : (origIssTxn && Number(origIssTxn.unit_cost) > 0
          ? Number(origIssTxn.unit_cost)
          : (ownPart && ownPart.unit_price != null ? Number(ownPart.unit_price) : 0));

      await StockLedgerService.postMovement(core, {
        storeLocationId: Number(loc.id),
        stockItemId,
        txnType: 'RETURN_IN',
        qtyDelta: qty,
        unitCost: returnUnitCost,
        workshopId: issue.store_id || loc.workshop_id || null,
        refType: 'issue_return',
        refId: rid,
        refNo: issue.min_no || `RET-${rid}`,
        sourceTable: isCwSchema ? 'issue_returns' : `${repo.schema}.issue_returns`,
        sourceId: rid,
        jobId: ownPart?.job_id || issue.job_id || null,
        assetId: issue.asset_id || null,
        notes: note || `Returned from issue #${issue.id}`,
        idempotencyKey: `issue_return:${repo.schema}:${rid}`,
        actor: req.user,
      });
    }
  }

  // Legacy shadow mirror in stock_moves
  await move(repo, shelf, loc, {
    kind: 'in', qty, price: issue.unit_price, date, source: 'issue_returns', id: rid,
    ref: 'Return', asset: issue.asset_id, job: issue.job_id, line: issue.mrn_line_id, grn: issue.grn_id,
  });

  if (issue.mrn_line_id) {
    await repo.run('UPDATE mrn_lines SET qty_issued = GREATEST(0, COALESCE(qty_issued, 0) - ?) WHERE id = ?', qty, issue.mrn_line_id);
  }
  if (ownPart?.job_id || issue.asset_id) await refreshCosts(repo, ownPart?.job_id ? [ownPart.job_id] : [], [issue]);
  await repo.audit(req.user, 'issue_returns', rid, 'create', { issue_id: issue.id, qty, date });

  return { ok: true, id: rid, qty, left: r2(left - qty), issue_id: issue.id };
}

module.exports = {
  returnIssue,
};
