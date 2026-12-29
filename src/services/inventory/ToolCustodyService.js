'use strict';

/**
 * Canonical Tool Custody & Stocked-Tool Scrap Service (PostgreSQL 16+ — Phase 2C).
 *
 * Guarantees:
 *  - `SELECT ... FOR UPDATE` on `workshop_tools`, `tool_issue_logs`, and `tool_scrap_requests`
 *    inside `ws.withTransaction()` eliminates concurrent double-issue, double-return, and
 *    duplicate scrap-approval races.
 *  - Transaction-scoped advisory locks serialize `TIL-YYYY-XXXX` and `TSR-YYYY-XXXX` sequence
 *    generation under parallel load.
 *  - Non-stocked custody loans (`in_store -> issued -> returned`) stay clean custody logs and
 *    do NOT fabricate consumption rows in `core.stock_transactions`.
 *  - Explicitly stocked tools (`registerStockedTool` or tools linked via `legacy_tool_id` /
 *    `source_table IN ('workshop_tools', '${s}.workshop_tools')`) post canonical `OPENING_BALANCE`
 *    on registration and `DISPOSAL_OUT` via `StockLedgerService.postMovement()` upon permanent
 *    scrap approval (`decision === 'approved'`).
 *  - Preserves Phase 0A `noSelf()` SoD and unit-mock compatibility.
 */

const authRepo = require('../../db/repos/authRepo');
const { isAdmin } = require('../../lib/access_rules');
const { require_, toInt } = require('../../lib/http');
const ItemMasterService = require('./ItemMasterService');
const StockLedgerService = require('./StockLedgerService');
const OilService = require('./OilService');

const clean = (v, max = 255) => (v == null ? '' : String(v).trim().slice(0, max));

function fail(status, message, extra = null) {
  const err = new Error(message);
  err.status = status;
  if (extra != null) Object.assign(err, extra);
  return err;
}

/**
 * Optional canonical registration hook when a newly created workshop tool is explicitly stocked.
 */
async function registerStockedTool(ws, toolRow, body = {}, user = null) {
  if (!ws || ws.client !== 'postgres' || !toolRow || !toolRow.id) return null;
  const trackInStock = Boolean(body.track_in_stock || body.stock_item_id || body.opening_stock);
  if (!trackInStock) return null;

  const s = ws.schema;
  const tid = Number(toolRow.id);
  const unitCost = Math.max(0, Number(body.purchase_cost ?? body.replacement_cost ?? toolRow.purchase_cost ?? 0) || 0);
  const openingQty = body.opening_stock != null && Number(body.opening_stock) > 0 ? Number(body.opening_stock) : 1;

  return ws.withTransaction(async (tx) => {
    const coreTx = tx.withSchema('core');
    let stockItem = null;
    if (body.stock_item_id) {
      stockItem = await ItemMasterService.getById(coreTx, Number(body.stock_item_id));
    }
    if (!stockItem) {
      const payload = {
        name: clean(toolRow.name, 200) || `Tool #${tid}`,
        item_type: 'tool',
        part_number: clean(toolRow.tool_code, 80) || null,
        unit: 'nos',
        default_wac_unit_cost: unitCost,
        source_table: s === 'cw' ? 'workshop_tools' : `${s}.workshop_tools`,
        source_id: tid,
      };
      try {
        stockItem = await ItemMasterService.createItem(coreTx, payload, user);
      } catch (err) {
        if (err && err.status === 409 && payload.part_number) {
          stockItem = await ItemMasterService.createItem(coreTx, { ...payload, part_number: null }, user);
        } else {
          throw err;
        }
      }
    }
    await ItemMasterService.addAlias(coreTx, stockItem.id, {
      aliasType: 'legacy_tool_id',
      aliasValue: String(tid),
      sourceTable: s === 'cw' ? 'workshop_tools' : `${s}.workshop_tools`,
      sourceId: tid,
    }, user).catch(() => {});

    const storeLocationId = await OilService.resolveStoreLocationId(coreTx, {
      explicitStoreId: toInt(body.physical_store_id || body.store_location_id),
      legacyStoreId: toolRow.store_id || toolRow.workshop_id || (user && (user.activeWorkshopId || user.workshop_id)),
      schema: s,
    });
    if (storeLocationId && openingQty > 0) {
      await StockLedgerService.postMovement(coreTx, {
        storeLocationId,
        stockItemId: stockItem.id,
        txnType: 'OPENING_BALANCE',
        qtyDelta: openingQty,
        unitCost,
        refType: 'tool_register',
        refId: tid,
        refNo: toolRow.tool_code || `TL-${tid}`,
        sourceTable: `${s}.workshop_tools`,
        sourceId: tid,
        notes: `Stocked tool registered: ${toolRow.name}`,
        idempotencyKey: `tool_open:${s}:${tid}`,
        actor: user,
      });
    }
    return stockItem;
  });
}

/**
 * Concurrency-safe tool checkout (`POST /api/tools/logs/issue`).
 */
async function issueTool(ws, req, body = {}) {
  const b = body || {};
  require_(b, ['tool_id', 'issued_to_name']);
  const s = ws.schema;
  const toolId = toInt(b.tool_id);
  const now = new Date();
  const issueDate = clean(b.issue_date, 10) || now.toISOString().slice(0, 10);
  const issueTime = clean(b.issue_time, 8) || now.toTimeString().slice(0, 5);
  const jobId = toInt(b.job_id);
  const lockClause = ws.client === 'postgres' ? ' FOR UPDATE' : '';

  const out = await ws.withTransaction(async (txDb) => {
    const q = typeof txDb.get === 'function' ? txDb : ws;

    // Lock the tool row FIRST so concurrent checkouts for the same tool serialize strictly
    const tool = await q.get(`SELECT * FROM ${s}.workshop_tools WHERE id = ?${lockClause}`, [toolId]);
    if (!tool) throw fail(404, 'Tool not found');
    if (!tool.active || tool.status === 'scrapped') {
      throw fail(409, 'Cannot issue a scrapped or inactive tool');
    }

    const activeIssue = await q.get(
      `SELECT id, issued_to_name FROM ${s}.tool_issue_logs WHERE tool_id = ? AND return_date IS NULL LIMIT 1`,
      [toolId]
    );
    if (activeIssue) {
      throw fail(409, `Tool ${tool.tool_code} is already checked out to ${activeIssue.issued_to_name}`);
    }

    // Serialize sequence allocation across concurrent checkouts on different tools
    if (ws.client === 'postgres' && typeof txDb.query === 'function') {
      await txDb.query('SELECT pg_advisory_xact_lock(hashtext(?))', [`${s}:tool_issue_logs_seq`]);
    }
    const year = now.getFullYear();
    const last = await q.get(
      `SELECT log_no FROM ${s}.tool_issue_logs WHERE log_no LIKE ? ORDER BY id DESC LIMIT 1`,
      [`TIL-${year}-%`]
    );
    let seq = 1;
    if (last && last.log_no) {
      const n = parseInt(String(last.log_no).split('-').pop(), 10);
      if (!isNaN(n)) seq = n + 1;
    }
    const logNo = `TIL-${year}-${String(seq).padStart(4, '0')}`;

    let jobNo = null;
    if (jobId) {
      const j = await q.get(`SELECT job_no FROM ${s}.job_cards WHERE id = ?`, [jobId]);
      if (j) jobNo = j.job_no;
    }

    const ins = await txDb.run(
      `INSERT INTO ${s}.tool_issue_logs (
         log_no, tool_id, mechanic_id, issued_to_name, job_id, job_no,
         issue_date, issue_time, condition_out, issued_by, issued_by_name,
         purpose, expected_return_date, status
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'issued')`,
      [
        logNo, toolId, toInt(b.mechanic_id) || null, clean(b.issued_to_name, 100),
        jobId || null, jobNo, issueDate, issueTime, clean(b.condition_out, 20) || 'good',
        req.user.id, req.user.username, clean(b.purpose, 255) || null, clean(b.expected_return_date, 10) || null,
      ],
      { returning: 'id' }
    );
    const logId = Number(ins.lastInsertRowid);
    await txDb.run(`UPDATE ${s}.workshop_tools SET status = 'issued', updated_at = CURRENT_TIMESTAMP WHERE id = ?`, [toolId]);
    const row = await q.get(`SELECT * FROM ${s}.tool_issue_logs WHERE id = ?`, [logId]);
    return { row, logId, logNo, toolCode: tool.tool_code };
  });

  await authRepo.auditAsync({
    userId: req.user.id,
    entity: 'tool_issue_logs',
    entityId: out.logId,
    action: 'issue',
    after: { logNo: out.logNo, toolCode: out.toolCode, issuedTo: b.issued_to_name },
  }).catch(() => {});

  return out.row;
}

/**
 * Concurrency-safe tool return (`POST /api/tools/logs/:id/return`).
 */
async function returnTool(ws, req, logId, body = {}) {
  const id = toInt(logId);
  const s = ws.schema;
  const b = body || {};
  const conditionIn = clean(b.condition_in || b.condition, 20) || 'good';
  const returnNotes = clean(b.return_notes || b.notes, 255) || null;
  const now = new Date();
  const returnDate = clean(b.return_date, 10) || now.toISOString().slice(0, 10);
  const returnTime = clean(b.return_time, 8) || now.toTimeString().slice(0, 5);
  const isDamaged = conditionIn === 'damaged' || conditionIn === 'broken';
  const logStatus = isDamaged ? 'damaged_on_return' : 'returned';
  const lockClause = ws.client === 'postgres' ? ' FOR UPDATE' : '';

  const row = await ws.withTransaction(async (txDb) => {
    const q = typeof txDb.get === 'function' ? txDb : ws;
    const log = await q.get(`SELECT * FROM ${s}.tool_issue_logs WHERE id = ?${lockClause}`, [id]);
    if (!log) throw fail(404, 'Issue log entry not found');
    if (log.return_date) throw fail(409, 'This tool has already been recorded as returned');

    await txDb.run(
      `UPDATE ${s}.tool_issue_logs
          SET return_date = ?, return_time = ?, condition_in = ?,
              received_by = ?, received_by_name = ?, return_notes = ?, status = ?
        WHERE id = ?`,
      [returnDate, returnTime, conditionIn, req.user.id, req.user.username, returnNotes, logStatus, id]
    );
    const tool = await q.get(`SELECT * FROM ${s}.workshop_tools WHERE id = ?${lockClause}`, [log.tool_id]);
    if (tool) {
      const nextStatus = isDamaged ? 'damaged' : (tool.type === 'mechanic' ? 'in_use' : 'in_store');
      await txDb.run(
        `UPDATE ${s}.workshop_tools SET status = ?, condition = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [nextStatus, conditionIn, tool.id]
      );
    }
    return q.get(`SELECT * FROM ${s}.tool_issue_logs WHERE id = ?`, [id]);
  });

  await authRepo.auditAsync({
    userId: req.user.id,
    entity: 'tool_issue_logs',
    entityId: id,
    action: 'return',
    after: { conditionIn, isDamaged },
  }).catch(() => {});

  return row;
}

/**
 * Concurrency-safe tool damage / scrap report (`POST /api/tools/scrap-requests`).
 */
async function createScrapRequest(ws, req, body = {}) {
  const b = body || {};
  require_(b, ['tool_id', 'damage_reason']);
  const s = ws.schema;
  const toolId = toInt(b.tool_id);
  const damageDate = clean(b.damage_date, 10) || new Date().toISOString().slice(0, 10);
  const damageReason = clean(b.damage_reason, 255);
  const incidentDesc = clean(b.incident_description, 500) || null;
  const replacementReq = b.replacement_requested ? 1 : 0;
  const lockClause = ws.client === 'postgres' ? ' FOR UPDATE' : '';

  const out = await ws.withTransaction(async (txDb) => {
    const q = typeof txDb.get === 'function' ? txDb : ws;
    const tool = await q.get(`SELECT * FROM ${s}.workshop_tools WHERE id = ?${lockClause}`, [toolId]);
    if (!tool) throw fail(404, 'Tool not found');
    if (tool.status === 'scrapped' || !tool.active) {
      throw fail(409, 'Tool is already scrapped or inactive');
    }
    const pending = await q.get(
      `SELECT id, request_no FROM ${s}.tool_scrap_requests WHERE tool_id = ? AND status = 'pending_approval' LIMIT 1`,
      [toolId]
    );
    if (pending) {
      throw fail(409, `Tool ${tool.tool_code} already has pending scrap request ${pending.request_no}`);
    }

    if (ws.client === 'postgres' && typeof txDb.query === 'function') {
      await txDb.query('SELECT pg_advisory_xact_lock(hashtext(?))', [`${s}:tool_scrap_requests_seq`]);
    }
    const year = new Date().getFullYear();
    const last = await q.get(
      `SELECT request_no FROM ${s}.tool_scrap_requests WHERE request_no LIKE ? ORDER BY id DESC LIMIT 1`,
      [`TSR-${year}-%`]
    );
    let seq = 1;
    if (last && last.request_no) {
      const n = parseInt(String(last.request_no).split('-').pop(), 10);
      if (!isNaN(n)) seq = n + 1;
    }
    const requestNo = `TSR-${year}-${String(seq).padStart(4, '0')}`;

    const ins = await txDb.run(
      `INSERT INTO ${s}.tool_scrap_requests (
         request_no, tool_id, tool_code, tool_name, type, mechanic_id, mechanic_name,
         damage_date, damage_reason, incident_description,
         reported_by, reported_by_name, status, replacement_requested
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending_approval', ?)`,
      [
        requestNo, toolId, tool.tool_code, tool.name, tool.type || 'common',
        tool.mechanic_id || null, tool.mechanic_name || null,
        damageDate, damageReason, incidentDesc,
        req.user.id, req.user.username, replacementReq,
      ],
      { returning: 'id' }
    );
    const srId = Number(ins.lastInsertRowid);
    await txDb.run(
      `UPDATE ${s}.workshop_tools SET status = 'pending_scrap', condition = 'damaged', updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      [toolId]
    );
    const row = await q.get(`SELECT * FROM ${s}.tool_scrap_requests WHERE id = ?`, [srId]);
    return { row, srId, requestNo, toolCode: tool.tool_code };
  });

  await authRepo.auditAsync({
    userId: req.user.id,
    entity: 'tool_scrap_requests',
    entityId: out.srId,
    action: 'report_damage',
    after: { requestNo: out.requestNo, toolCode: out.toolCode, damageReason },
  }).catch(() => {});

  return out.row;
}

/**
 * Resolve any canonical `core.stock_items` row linked to a workshop tool (`item_type = 'tool'`).
 */
async function findStockedToolItem(coreTx, schema, toolId) {
  const tid = Number(toolId);
  if (!coreTx || !tid) return null;
  const bySource = await coreTx.get(
    `SELECT id FROM core.stock_items
      WHERE item_type = 'tool'
        AND source_table IN ('workshop_tools', ?)
        AND source_id = ?
        AND active IS TRUE
      LIMIT 1`,
    [`${schema}.workshop_tools`, tid]
  );
  if (bySource) return ItemMasterService.getById(coreTx, Number(bySource.id));

  const byAlias = await ItemMasterService.resolveItem(coreTx, { toolId: tid });
  if (byAlias && byAlias.item && byAlias.item.item_type === 'tool') return byAlias.item;
  return null;
}

/**
 * Concurrency-safe scrap approval (`POST /api/tools/scrap-requests/:id/approve`).
 * Locks `tool_scrap_requests FOR UPDATE`, enforces Phase 0A SoD, rejects concurrent duplicate
 * transitions (`409`), and posts canonical `DISPOSAL_OUT` for stocked tools.
 */
async function approveScrapRequest(ws, req, srId, body = {}) {
  const id = toInt(srId);
  const s = ws.schema;
  const b = body || {};
  const decision = clean(b.decision) === 'send_for_repair' ? 'send_for_repair' : 'approved';
  const remarks = clean(b.remarks, 255) || (decision === 'send_for_repair' ? 'Assigned for workshop repair' : 'Approved for scrap disposal');
  const scrapBin = clean(b.scrap_bin_ref, 80) || 'Workshop Metal Scrap Bin';
  const signature = clean(b.signature, 50000) || null;
  const engineerName = req.user.fullName || req.user.full_name || req.user.username;
  const userRoles = req.user.roles || [];
  let roleTitle = 'Mechanical Engineer';
  if (userRoles.includes('assistant_engineer')) roleTitle = 'Assistant Engineer';
  else if (userRoles.includes('engineer')) roleTitle = 'Mechanical Engineer';
  else if (userRoles.includes('operational_manager')) roleTitle = 'Operational Manager';
  else if (userRoles.includes('manager')) roleTitle = 'Workshop Manager';
  else if (userRoles.includes('admin')) roleTitle = 'Chief Engineer / Administrator';
  const nowIso = new Date().toISOString();
  const todayStr = nowIso.slice(0, 10);
  const standInId = toInt(b.stand_in_for);
  const lockClause = ws.client === 'postgres' ? ' FOR UPDATE' : '';

  const out = await ws.withTransaction(async (txDb) => {
    const q = typeof txDb.get === 'function' ? txDb : ws;
    const sr = await q.get(`SELECT * FROM ${s}.tool_scrap_requests WHERE id = ?${lockClause}`, [id]);
    if (!sr) throw fail(404, 'Scrap request not found');
    if (sr.status !== 'pending_approval') {
      throw fail(409, `This scrap request has already been processed (${sr.status})`);
    }
    if (!isAdmin(req.user) && sr.reported_by != null && [Number(req.user.id), standInId].filter(Boolean).includes(Number(sr.reported_by))) {
      throw fail(403, 'Segregation of duties: someone other than the person who reported the damaged tool must approve the scrap request.', {
        own_request: true,
      });
    }

    const tool = ws.client === 'postgres'
      ? await q.get(`SELECT * FROM ${s}.workshop_tools WHERE id = ? FOR UPDATE`, [sr.tool_id])
      : null;

    let disposalTxnId = null;
    if (decision === 'send_for_repair') {
      await txDb.run(
        `UPDATE ${s}.tool_scrap_requests
            SET status = 'under_repair', engineer_id = ?, engineer_name = ?, engineer_role = ?,
                engineer_decision = 'send_for_repair', engineer_remarks = ?, engineer_signature = ?, decided_at = ?
          WHERE id = ?`,
        [req.user.id, engineerName, roleTitle, remarks, signature, nowIso, id]
      );
      await txDb.run(
        `UPDATE ${s}.workshop_tools
            SET status = 'damaged', condition = 'damaged',
                notes = COALESCE(notes || ' · ', '') || 'Sent for repair via ' || ? || ' on ' || ?
          WHERE id = ?`,
        [sr.request_no, todayStr, sr.tool_id]
      );
    } else {
      await txDb.run(
        `UPDATE ${s}.tool_scrap_requests
            SET status = 'approved', engineer_id = ?, engineer_name = ?, engineer_role = ?,
                engineer_decision = 'approved', engineer_remarks = ?, engineer_signature = ?,
                decided_at = ?, scrap_date = ?, scrap_bin_ref = ?
          WHERE id = ?`,
        [req.user.id, engineerName, roleTitle, remarks, signature, nowIso, todayStr, scrapBin, id]
      );
      await txDb.run(
        `UPDATE ${s}.workshop_tools
            SET status = 'scrapped', condition = 'scrapped', active = FALSE,
                notes = COALESCE(notes || ' · ', '') || 'Scrapped via ' || ? || ' on ' || ?
          WHERE id = ?`,
        [sr.request_no, todayStr, sr.tool_id]
      );

      // Post canonical DISPOSAL_OUT only if this tool is tracked in canonical `core.stock_items` with positive stock
      if (ws.client === 'postgres' && typeof txDb.withSchema === 'function') {
        const coreTx = txDb.withSchema('core');
        const stockItem = await findStockedToolItem(coreTx, s, sr.tool_id);
        if (stockItem) {
          const storeLocationId = await OilService.resolveStoreLocationId(coreTx, {
            explicitStoreId: toInt(b.physical_store_id || b.store_location_id),
            legacyStoreId: (tool && (tool.store_id || tool.workshop_id)) || (req.user && (req.user.activeWorkshopId || req.user.workshop_id)),
            schema: s,
          });
          if (storeLocationId) {
            const bal = await coreTx.get(
              `SELECT on_hand_qty::double precision AS on_hand_qty FROM core.stock_item_balances WHERE store_id = ? AND stock_item_id = ?`,
              [storeLocationId, stockItem.id]
            );
            if (bal && Number(bal.on_hand_qty || 0) >= 1) {
              const posted = await StockLedgerService.postMovement(coreTx, {
                storeLocationId,
                stockItemId: stockItem.id,
                txnType: 'DISPOSAL_OUT',
                qtyDelta: -1,
                refType: 'tool_scrap',
                refId: id,
                refNo: sr.request_no,
                sourceTable: `${s}.tool_scrap_requests`,
                sourceId: id,
                notes: `Tool scrapped via ${sr.request_no}: ${remarks}`,
                idempotencyKey: `tool_scrap:${s}:${id}`,
                actor: req.user,
              });
              disposalTxnId = posted && posted.transaction ? posted.transaction.id : null;
            }
          }
        }
      }
    }

    const row = await q.get(`SELECT * FROM ${s}.tool_scrap_requests WHERE id = ?`, [id]);
    return { row, requestNo: sr.request_no, disposalTxnId };
  });

  await authRepo.auditAsync({
    userId: req.user.id,
    entity: 'tool_scrap_requests',
    entityId: id,
    action: 'approve_scrap',
    after: { requestNo: out.requestNo, roleTitle, remarks, disposal_txn_id: out.disposalTxnId },
  }).catch(() => {});

  return out.disposalTxnId ? { ...out.row, disposal_txn_id: out.disposalTxnId } : out.row;
}

/**
 * Concurrency-safe scrap rejection (`POST /api/tools/scrap-requests/:id/reject`).
 */
async function rejectScrapRequest(ws, req, srId, body = {}) {
  const id = toInt(srId);
  const s = ws.schema;
  const b = body || {};
  const decision = b.decision === 'repair' ? 'repair' : 'rejected';
  const remarks = clean(b.remarks || b.note, 255) || (decision === 'repair' ? 'Returned for workshop local repair' : 'Scrap request rejected by engineer');
  const userRoles = req.user.roles || [];
  const roleTitle = userRoles.includes('assistant_engineer') ? 'Assistant Engineer' : 'Mechanical Engineer';
  const nowIso = new Date().toISOString();
  const lockClause = ws.client === 'postgres' ? ' FOR UPDATE' : '';

  const row = await ws.withTransaction(async (txDb) => {
    const q = typeof txDb.get === 'function' ? txDb : ws;
    const sr = await q.get(`SELECT * FROM ${s}.tool_scrap_requests WHERE id = ?${lockClause}`, [id]);
    if (!sr) throw fail(404, 'Scrap request not found');
    if (sr.status !== 'pending_approval') {
      throw fail(409, `This scrap request has already been processed (${sr.status})`);
    }
    if (ws.client === 'postgres') {
      await q.get(`SELECT id FROM ${s}.workshop_tools WHERE id = ? FOR UPDATE`, [sr.tool_id]);
    }
    await txDb.run(
      `UPDATE ${s}.tool_scrap_requests
          SET status = ?, engineer_id = ?, engineer_name = ?, engineer_role = ?,
              engineer_decision = ?, engineer_remarks = ?, decided_at = ?
        WHERE id = ?`,
      [decision === 'repair' ? 'under_repair' : 'rejected', req.user.id, req.user.username, roleTitle, decision, remarks, nowIso, id]
    );
    const nextStatus = decision === 'repair' ? 'under_repair' : (sr.type === 'mechanic' ? 'in_use' : 'in_store');
    const nextCondition = decision === 'repair' ? 'damaged' : 'fair';
    await txDb.run(`UPDATE ${s}.workshop_tools SET status = ?, condition = ? WHERE id = ?`, [nextStatus, nextCondition, sr.tool_id]);
    return q.get(`SELECT * FROM ${s}.tool_scrap_requests WHERE id = ?`, [id]);
  });

  await authRepo.auditAsync({
    userId: req.user.id,
    entity: 'tool_scrap_requests',
    entityId: id,
    action: 'reject_scrap',
    after: { decision, remarks },
  }).catch(() => {});

  return row;
}

module.exports = {
  registerStockedTool,
  issueTool,
  returnTool,
  createScrapRequest,
  approveScrapRequest,
  rejectScrapRequest,
};
