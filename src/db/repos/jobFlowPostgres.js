'use strict';

const { coreDb, workshopDb } = require('../runtime');
const scope = require('../../lib/scope');
const flow = require('../../lib/jobs_flow');

const num = (v) => (v == null ? 0 : Number(v) || 0);

async function safeGet(db, sql, params = [], fallback = null) {
  try { return (await db.get(sql, params)) || fallback; } catch { return fallback; }
}
async function safeAll(db, sql, params = []) {
  try { return (await db.all(sql, params)) || []; } catch { return []; }
}

async function requests(user, query = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const own = await scope.filterAsync(user, 'r.workshop_id');
  const step = String(query.step || 'open');
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 200, 1), 5000);
  const conds = [];
  const params = [];
  if (own.sql) { conds.push(own.sql); params.push(...own.params); }
  const fab = scope.fabricationClause(user, 'r');
  if (fab) conds.push(fab);
  if (step === 'open') {
    conds.push("LOWER(COALESCE(r.status,'')) IN ('pending','submitted','certified','approved','open')");
  } else if (step === 'to_certify') {
    conds.push("LOWER(COALESCE(r.status,'')) IN ('pending','submitted')");
  } else if (step === 'to_approve') {
    conds.push("LOWER(COALESCE(r.status,'')) = 'certified'");
  } else if (step === 'to_open') {
    conds.push("LOWER(COALESCE(r.status,'')) = 'approved'");
  }
  const q = String(query.q || '').trim();
  if (q) {
    const like = `%${q.toLowerCase()}%`;
    conds.push('(LOWER(COALESCE(r.request_no,\'\')) LIKE ? OR LOWER(COALESCE(r.description,\'\')) LIKE ? OR LOWER(COALESCE(a.code,\'\')) LIKE ? OR LOWER(COALESCE(a.registration,\'\')) LIKE ?)');
    params.push(like, like, like, like);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const rows = await safeAll(ws, `
    SELECT r.id, r.request_no AS no, r.created_at AS date, r.type, r.description,
           r.requested_by, r.status, r.workshop_id, r.asset_id, r.job_card_id,
           a.code AS asset_code, a.registration AS asset_reg,
           jc.job_no
      FROM ${s}.job_requests r
      LEFT JOIN core.assets a ON a.id = r.asset_id
      LEFT JOIN ${s}.job_cards jc ON jc.id = r.job_card_id
      ${where}
     ORDER BY r.id DESC
     LIMIT ?
  `, [...params, limit]);

  return rows.map((r) => ({
    kind: 'jr',
    id: num(r.id),
    no: r.no || `JR-${r.id}`,
    date: r.date ? String(r.date).slice(0, 10) : null,
    type: r.type || 'repair',
    description: r.description || '',
    requested_by: r.requested_by || '',
    status: r.status || 'pending',
    step: r.status === 'certified' ? 'to_approve' : r.status === 'approved' ? 'to_open' : 'to_certify',
    waiting_for: r.status === 'certified' ? 'Approval' : r.status === 'approved' ? 'Open Job Card' : 'Certification',
    since: r.date ? String(r.date).slice(0, 10) : null,
    days: 0,
    asset_id: r.asset_id ? num(r.asset_id) : null,
    asset_code: r.asset_code || null,
    asset_reg: r.asset_reg || null,
    job_no: r.job_no || null,
    workshop_id: r.workshop_id ? num(r.workshop_id) : null,
  }));
}

async function counts(user) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const own = await scope.filterAsync(user, 'r.workshop_id');
  const where = own.sql ? `WHERE ${own.sql}` : '';
  const rows = await safeAll(ws, `SELECT LOWER(COALESCE(r.status,'')) AS st, COUNT(*)::int AS n FROM ${s}.job_requests r ${where} GROUP BY LOWER(COALESCE(r.status,''))`, own.params);
  const bySt = Object.fromEntries(rows.map((r) => [r.st, num(r.n)]));
  const to_certify = (bySt.pending || 0) + (bySt.submitted || 0);
  const to_approve = bySt.certified || 0;
  const to_open = bySt.approved || 0;
  const n = Object.fromEntries(flow.STEPS.map((st) => [st, 0]));
  n.to_certify = to_certify;
  n.to_approve = to_approve;
  n.to_open = to_open;
  n.open = to_certify + to_approve + to_open;
  return n;
}

async function ongoing(user, query = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const own = await scope.filterAsync(user, 'j.workshop_id');
  const conds = ["LOWER(COALESCE(j.status,'')) NOT IN ('closed','cancelled','completed')", 'j.partial_closed_at IS NULL'];
  const params = [];
  if (own.sql) { conds.push(own.sql); params.push(...own.params); }
  const fab = scope.fabricationClause(user, 'j');
  if (fab) conds.push(fab);
  if (['repair', 'service'].includes(query.type)) {
    conds.push('LOWER(COALESCE(j.type,\'\')) = ?');
    params.push(query.type);
  }
  const q = String(query.q || '').trim();
  if (q) {
    const like = `%${q.toLowerCase()}%`;
    conds.push('(LOWER(COALESCE(j.job_no,\'\')) LIKE ? OR LOWER(COALESCE(j.description,\'\')) LIKE ? OR LOWER(COALESCE(a.code,\'\')) LIKE ? OR LOWER(COALESCE(a.registration,\'\')) LIKE ?)');
    params.push(like, like, like, like);
  }
  const rows = await safeAll(ws, `
    SELECT j.id, j.job_no, j.type, j.status, j.description, j.open_date, j.workshop_id,
           j.asset_id, a.code AS asset_code, a.registration AS asset_reg, a.brand, a.model,
           w.name AS workshop_name
      FROM ${s}.job_cards j
      LEFT JOIN core.assets a ON a.id = j.asset_id
      LEFT JOIN core.workshops w ON w.id = j.workshop_id
     WHERE ${conds.join(' AND ')}
     ORDER BY j.id DESC
     LIMIT 300
  `, params);

  const mapped = rows.map((r) => ({
    ...r,
    id: num(r.id),
    asset_id: r.asset_id ? num(r.asset_id) : null,
    workshop_id: r.workshop_id ? num(r.workshop_id) : null,
    state: 'today',
    idle_days: 0,
    hold_reason: null,
  }));
  return {
    rows: mapped,
    counts: {
      all: mapped.length,
      not_started: 0,
      today: mapped.length,
      amber: 0,
      red: 0,
      parts: 0,
      no_reason: 0,
    },
    reasons: flow.REASONS,
  };
}

async function finishing(user, query = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const own = await scope.filterAsync(user, 'j.workshop_id');
  const conds = ["(LOWER(COALESCE(j.status,'')) IN ('work_done','ready_to_close','completed') OR j.partial_closed_at IS NOT NULL)", "LOWER(COALESCE(j.status,'')) NOT IN ('closed','cancelled')"];
  const params = [];
  if (own.sql) { conds.push(own.sql); params.push(...own.params); }
  const fab = scope.fabricationClause(user, 'j');
  if (fab) conds.push(fab);
  const rows = await safeAll(ws, `
    SELECT j.id, j.job_no, j.type, j.status, j.description, j.open_date, j.partial_closed_at,
           j.total_cost, j.workshop_id, j.asset_id,
           a.code AS asset_code, a.registration AS asset_reg
      FROM ${s}.job_cards j
      LEFT JOIN core.assets a ON a.id = j.asset_id
     WHERE ${conds.join(' AND ')}
     ORDER BY j.id DESC
     LIMIT 300
  `, params);

  const mapped = rows.map((r) => ({
    ...r,
    id: num(r.id),
    total_cost: num(r.total_cost),
    missing: [],
    ready: true,
  }));
  const partly_closed = mapped.filter((r) => r.partial_closed_at).length;
  const work_done = mapped.length - partly_closed;
  return {
    rows: mapped,
    counts: { all: mapped.length, work_done, partly_closed, ready: mapped.length },
  };
}

async function ready(user, query = {}) {
  const fin = await finishing(user, query);
  return { rows: fin.rows, count: fin.rows.length };
}

async function blockers(user) {
  return { rows: [], summary: { total: 0, waiting_parts: 0, waiting_approval: 0, on_hold: 0 } };
}

async function setReason(user, jobId, body = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const reason = String(body.reason || 'other').trim().slice(0, 100);
  const note = body.note ? String(body.note).trim().slice(0, 500) : null;
  await ws.run(
    `INSERT INTO ${s}.job_hold_reasons (job_id, reason, note, set_by, set_at)
     VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)`,
    [Number(jobId), reason, note, user ? user.id : null]
  );
  return { job_id: Number(jobId), reason, note, ok: true };
}

async function monitor(user) {
  const seesJobs = flow.sees(user, 'jobs');
  const n = await counts(user);
  const r = await scope.reachAsync(user);
  let scopeLabel = null;
  if (r && r.length === 1) {
    const w = await safeGet(coreDb(), 'SELECT name FROM core.workshops WHERE id = ?', [r[0]]);
    scopeLabel = { id: r[0], label: w ? w.name : null };
  }
  const out = {
    sees: { jobs: seesJobs, jobrequests: flow.sees(user, 'jobrequests') },
    requests: {
      to_certify: n.to_certify,
      to_approve: n.to_approve,
      to_open: n.to_open,
      transport: n.transport,
      operations: n.operations,
      reopen: n.reopen,
      open: n.open,
    },
    scope: scopeLabel,
    workshop: null,
    finishing: null,
    watch: null,
  };
  if (!seesJobs) return out;
  const [og, fin] = await Promise.all([ongoing(user, {}), finishing(user, {})]);
  out.workshop = {
    all: og.counts.all,
    not_started: og.counts.not_started,
    worked_today: og.counts.today,
    idle_1_2: og.counts.amber,
    idle_3: og.counts.red,
    waiting_parts: og.counts.parts,
    no_reason: og.counts.no_reason,
    idle_mechanics: 0,
  };
  out.finishing = {
    work_done: fin.counts.work_done,
    partly_closed: fin.counts.partly_closed,
    ready: fin.counts.ready,
  };
  out.watch = {
    breakdowns_down: null,
    reopen: n.reopen,
    stuck: n.stuck,
    two_open: 0,
  };
  return out;
}

module.exports = { monitor, requests, counts, ongoing, finishing, ready, blockers, setReason };
