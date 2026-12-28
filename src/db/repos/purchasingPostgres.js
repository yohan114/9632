'use strict';

const { coreDb, workshopDb } = require('../runtime');
const scope = require('../../lib/scope');
const flow = require('../../lib/purchasing_flow');

const { rethrowIfPgSqlError } = require('./pgErrorGuard');

const num = (v) => (v == null ? 0 : Number(v) || 0);

async function safeGet(db, sql, params = [], fallback = null) {
  try { return (await db.get(sql, params)) || fallback; } catch (err) { rethrowIfPgSqlError(err); return fallback; }
}
async function safeAll(db, sql, params = []) {
  try { return (await db.all(sql, params)) || []; } catch (err) { rethrowIfPgSqlError(err); return []; }
}

const AT_BUYING_STAGE = `(m.approval_status = 'approved' OR m.purchase_requested_at IS NOT NULL)`;
const NOT_FULLY_RECEIVED = `COALESCE(l.qty_received, 0) < l.qty`;

async function monitor(user) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const mine = flow.channelsFor(user);
  const own = await scope.filterAsync(user, 'm.workshop_id');
  const wScope = own.sql ? ` AND ${own.sql}` : '';

  const rows = await safeAll(ws, `
    SELECT l.purchase_source, l.purchased_at, l.buying_priority, l.purchase_amount,
           COALESCE(l.qty_received, 0) AS qty_received, l.qty
      FROM ${s}.mrn_lines l
      JOIN ${s}.mrn m ON m.id = l.mrn_id
     WHERE ${AT_BUYING_STAGE} AND COALESCE(l.is_cancelled, FALSE) IS NOT TRUE ${wScope}
  `, own.params);

  let unassigned = 0, to_buy_ho = 0, to_buy_local = 0, ordered = 0, bought_total = 0, received_full = 0;
  let p1_critical = 0, p2_urgent = 0, p3_routine = 0, p4_low = 0, unpriced = 0;

  for (const r of rows) {
    const fullyRec = num(r.qty_received) >= num(r.qty) && num(r.qty) > 0;
    if (fullyRec) { received_full++; continue; }
    if (r.purchased_at) {
      bought_total++;
      if (r.purchase_amount == null || num(r.purchase_amount) <= 0) unpriced++;
      continue;
    }
    if (!r.purchase_source) unassigned++;
    else if (r.purchase_source === 'head_office') to_buy_ho++;
    else if (r.purchase_source === 'local_purchase' || r.purchase_source === 'local') to_buy_local++;

    const p = String(r.buying_priority || '').trim().toUpperCase();
    if (p === 'P1_CRITICAL' || p === 'P1' || p === 'CRITICAL') p1_critical++;
    else if (p === 'P2_URGENT' || p === 'P2' || p === 'URGENT') p2_urgent++;
    else if (p === 'P4_LOW' || p === 'P4' || p === 'LOW') p4_low++;
    else p3_routine++;
  }

  return {
    pipeline: {
      unassigned,
      to_buy_ho,
      to_buy_local,
      to_buy_total: to_buy_ho + to_buy_local,
      ordered,
      bought_total,
      received_full,
    },
    urgency: {
      p1_critical,
      p2_urgent,
      p3_routine,
      p4_low,
      urgent_total: p1_critical + p2_urgent,
    },
    watch: {
      unpriced,
      overdue: 0,
      unassigned,
    },
    channels: mine,
    sees_both: flow.seesBoth(user),
  };
}

async function lines(user, query = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const mine = flow.channelsFor(user);
  const tab = ['to_buy', 'urgent', 'unassigned', 'ordered', 'bought', 'all'].includes(query.tab) ? query.tab : 'to_buy';
  const own = await scope.filterAsync(user, 'm.workshop_id');
  const conds = [AT_BUYING_STAGE, 'COALESCE(l.is_cancelled, FALSE) IS NOT TRUE'];
  const params = [];
  if (own.sql) { conds.push(own.sql); params.push(...own.params); }

  if (tab === 'to_buy') {
    conds.push(NOT_FULLY_RECEIVED, 'l.purchased_at IS NULL');
  } else if (tab === 'urgent') {
    conds.push(NOT_FULLY_RECEIVED, 'l.purchased_at IS NULL', "UPPER(COALESCE(l.buying_priority,'')) IN ('P1_CRITICAL','P2_URGENT','P1','P2','CRITICAL','URGENT')");
  } else if (tab === 'unassigned') {
    conds.push(NOT_FULLY_RECEIVED, 'l.purchased_at IS NULL', "(l.purchase_source IS NULL OR l.purchase_source = '')");
  } else if (tab === 'bought') {
    conds.push(NOT_FULLY_RECEIVED, 'l.purchased_at IS NOT NULL');
  }

  const q = String(query.q || '').trim();
  if (q) {
    const like = `%${q.toLowerCase()}%`;
    conds.push("(LOWER(COALESCE(l.description,'')) LIKE ? OR LOWER(COALESCE(m.mrn_no,'')) LIKE ? OR LOWER(COALESCE(a.code,'')) LIKE ?)");
    params.push(like, like, like);
  }

  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 200, 1), 2000);
  const rows = await safeAll(ws, `
    SELECT l.id, l.mrn_id, l.description, l.qty, l.unit, l.qty_received, l.category,
           l.purchase_source, l.purchased_at, l.purchased_by, l.supplier, l.invoice_no,
           l.invoice_date, l.purchase_amount, l.buying_priority, l.priority_note,
           l.target_store_location_id,
           m.mrn_no, m.req_date, m.required_date, m.requested_by, m.purpose, m.approval_status,
           m.purchase_requested_at, m.job_id, m.workshop_id,
           tsl.code AS target_store_code, tsl.name AS target_store_name, tsl.store_type AS target_store_type,
           a.code AS asset_code, a.registration AS asset_reg
      FROM ${s}.mrn_lines l
      JOIN ${s}.mrn m ON m.id = l.mrn_id
      LEFT JOIN core.store_locations tsl ON tsl.id = COALESCE(l.target_store_location_id, m.target_store_location_id)
      LEFT JOIN core.assets a ON a.id = m.asset_id
     WHERE ${conds.join(' AND ')}
     ORDER BY l.id DESC
     LIMIT ?
  `, [...params, limit]);

  return {
    rows: rows.map((r) => ({ ...r, id: num(r.id), mrn_id: num(r.mrn_id), qty: num(r.qty), qty_received: num(r.qty_received) })),
    channels: mine,
    tab,
    sees_both: flow.seesBoth(user),
    seen_at: null,
  };
}

async function getLine(user, id) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const row = await safeGet(ws, `
    SELECT l.*, m.mrn_no, m.req_date, m.required_date, m.requested_by, m.purpose, m.workshop_id,
           a.code AS asset_code, a.registration AS asset_reg
      FROM ${s}.mrn_lines l
      JOIN ${s}.mrn m ON m.id = l.mrn_id
      LEFT JOIN core.assets a ON a.id = m.asset_id
     WHERE l.id = ?
  `, [Number(id) || 0]);
  return row || null;
}

async function priorityHistory(user, id) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  return safeAll(ws, `SELECT * FROM ${s}.mrn_line_priority_history WHERE mrn_line_id = ? ORDER BY id DESC`, [Number(id) || 0]);
}

async function markSeen(user) {
  await coreDb().run(
    `INSERT INTO core.user_seen_marks (user_id, "key", seen_at)
     VALUES (?, 'purchasing', CURRENT_TIMESTAMP::text)
     ON CONFLICT (user_id, "key") DO UPDATE SET seen_at = CURRENT_TIMESTAMP::text`,
    [user.id]
  );
  return { ok: true };
}

async function setLineSource(user, id, body = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const raw = String(body.purchase_source || body.source || '').trim().toLowerCase();
  const normalized = raw === 'local' ? 'local_purchase' : (raw || null);
  await ws.run(
    `UPDATE ${s}.mrn_lines SET purchase_source = ?, source_changed_at = CURRENT_TIMESTAMP, source_changed_by = ?, source_changed_reason = ? WHERE id = ?`,
    [normalized, user.fullName || user.username, body.reason || null, Number(id)]
  );
  return { ok: true, id: Number(id), purchase_source: normalized };
}

const PRIORITY_ALIASES = {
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
};

async function setLinePriority(user, id, body = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const raw = String(body.buying_priority || body.priority || 'P3_ROUTINE').trim().toUpperCase();
  const priority = PRIORITY_ALIASES[raw] || (flow.PRIORITIES.includes(raw) ? raw : 'P3_ROUTINE');
  await ws.run(
    `UPDATE ${s}.mrn_lines SET buying_priority = ?, priority_note = ?, priority_updated_at = CURRENT_TIMESTAMP, priority_updated_by = ? WHERE id = ?`,
    [priority, body.note || null, user.fullName || user.username, Number(id)]
  );
  return { ok: true, buying_priority: priority };
}

async function setLineDeliveryLocation(user, id, body = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  await ws.run(
    `UPDATE ${s}.mrn_lines SET target_store_location_id = ? WHERE id = ?`,
    [body.target_store_location_id ? Number(body.target_store_location_id) : null, Number(id)]
  );
  return { ok: true, id: Number(id) };
}

async function markLinePurchased(user, id, body = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  await ws.run(
    `UPDATE ${s}.mrn_lines
        SET purchased_at = CURRENT_TIMESTAMP, purchased_by = ?, supplier = ?, invoice_no = ?, invoice_date = ?, purchase_amount = ?
      WHERE id = ?`,
    [user.fullName || user.username, body.supplier || null, body.invoice_no || null, body.invoice_date || null, body.purchase_amount != null ? num(body.purchase_amount) : null, Number(id)]
  );
  return { ok: true, id: Number(id) };
}

async function clearLinePurchase(user, id) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const lineId = Number(id) || 0;
  const line = await ws.get(`SELECT id, qty_received FROM ${s}.mrn_lines WHERE id = ?`, [lineId]);
  if (!line) throw Object.assign(new Error('MRN line not found'), { status: 404 });
  if (num(line.qty_received) > 0) {
    throw Object.assign(
      new Error(`Cannot clear purchase details: ${num(line.qty_received)} unit(s) have already been received against this MRN line.`),
      { status: 409 }
    );
  }
  const activeGrn = await ws.get(
    `SELECT id FROM ${s}.grn WHERE mrn_line_id = ? AND COALESCE(status, 'pending_approval') <> 'rejected' LIMIT 1`,
    [lineId]
  );
  if (activeGrn) {
    throw Object.assign(
      new Error('Cannot clear purchase details while an active GRN exists for this MRN line.'),
      { status: 409 }
    );
  }
  await ws.run(
    `UPDATE ${s}.mrn_lines SET purchased_at = NULL, purchased_by = NULL, supplier = NULL, invoice_no = NULL, invoice_date = NULL, purchase_amount = NULL WHERE id = ?`,
    [lineId]
  );
  return { ok: true, message: 'Purchase cleared' };
}

module.exports = {
  monitor, lines, getLine, priorityHistory, markSeen,
  setLineSource, setLinePriority, setLineDeliveryLocation, markLinePurchased, clearLinePurchase,
};
