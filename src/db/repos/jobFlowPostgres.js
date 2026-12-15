'use strict';

const { coreDb, workshopDb } = require('../runtime');
const scope = require('../../lib/scope');
const flow = require('../../lib/jobs_flow');

const { rethrowIfPgSqlError } = require('./pgErrorGuard');

const num = (v) => (v == null ? 0 : Number(v) || 0);

async function safeGet(db, sql, params = [], fallback = null) {
  try { return (await db.get(sql, params)) || fallback; } catch (err) { rethrowIfPgSqlError(err); return fallback; }
}
async function safeAll(db, sql, params = []) {
  try { return (await db.all(sql, params)) || []; } catch (err) { rethrowIfPgSqlError(err); return []; }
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
    conds.push("(LOWER(COALESCE(r.approval_status,'')) IN ('requested','pending','submitted','certified','open') OR (LOWER(COALESCE(r.approval_status,'')) = 'approved' AND r.job_id IS NULL))");
  } else if (step === 'to_certify') {
    conds.push("LOWER(COALESCE(r.approval_status,'')) IN ('requested','pending','submitted')");
  } else if (step === 'to_approve') {
    conds.push("LOWER(COALESCE(r.approval_status,'')) = 'certified'");
  } else if (step === 'to_open') {
    conds.push("LOWER(COALESCE(r.approval_status,'')) = 'approved' AND r.job_id IS NULL");
  } else if (step === 'approved') {
    conds.push("LOWER(COALESCE(r.approval_status,'')) = 'approved' AND r.job_id IS NOT NULL");
  } else if (step === 'rejected') {
    conds.push("LOWER(COALESCE(r.approval_status,'')) = 'rejected'");
  }
  const q = String(query.q || '').trim();
  if (q) {
    const like = `%${q.toLowerCase()}%`;
    conds.push('(LOWER(COALESCE(r.jr_no,\'\')) LIKE ? OR LOWER(COALESCE(r.description,\'\')) LIKE ? OR LOWER(COALESCE(a.code,\'\')) LIKE ? OR LOWER(COALESCE(a.registration,\'\')) LIKE ? OR LOWER(COALESCE(jc.job_no,\'\')) LIKE ?)');
    params.push(like, like, like, like, like);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  const rows = await safeAll(ws, `
    SELECT r.id, r.jr_no AS no, COALESCE(CAST(r.req_date AS TEXT), CAST(r.created_at AS TEXT)) AS date,
           r.type, r.description, r.requested_by, r.approval_status, r.workshop_id, r.asset_id, r.job_id,
           a.code AS asset_code, a.registration AS asset_reg,
           jc.job_no
      FROM ${s}.job_requests r
      LEFT JOIN core.assets a ON a.id = r.asset_id
      LEFT JOIN ${s}.job_cards jc ON jc.id = r.job_id
      ${where}
     ORDER BY r.id DESC
     LIMIT ?
  `, [...params, limit]);

  const { isAdmin } = require('../../lib/access_rules');
  const { hasCap } = require('../../lib/auth');
  const adm = isAdmin(user);
  const canCert = adm || hasCap(user, 'jobrequests.certify');
  const canApp = adm || hasCap(user, 'jobrequests.approve');
  const canOpen = adm || hasCap(user, 'jobs.create');
  const canSvc = adm || hasCap(user, 'services.edit');
  return rows.map((r) => {
    const st = String(r.approval_status || 'requested').toLowerCase();
    const rowStep = st === 'certified' ? 'to_approve'
      : st === 'approved' ? (r.job_id ? 'approved' : 'to_open')
      : st === 'rejected' ? 'rejected'
      : 'to_certify';
    const isSvc = String(r.type || '').toLowerCase() === 'service';
    const road = [
      { label: 'Requested', state: 'done' },
      { label: 'Certified', state: rowStep === 'to_certify' ? 'now' : (rowStep === 'rejected' ? 'bad' : 'done') },
      { label: 'Approved', state: rowStep === 'to_approve' ? 'now' : (['to_open', 'approved'].includes(rowStep) ? 'done' : 'todo') },
      { label: isSvc ? 'Service' : 'Job card', state: rowStep === 'to_open' ? 'now' : (rowStep === 'approved' ? 'done' : 'todo') },
    ];
    return {
      kind: 'jr',
      id: num(r.id),
      no: r.no || `JR-${r.id}`,
      link: `#/jobrequests/${num(r.id)}`,
      date: r.date ? String(r.date).slice(0, 10) : null,
      type: r.type || 'repair',
      description: r.description || '',
      requested_by: r.requested_by || '',
      status: st,
      approval_status: st,
      step: rowStep,
      waiting_for: rowStep === 'to_approve' ? 'Operational Manager to approve'
        : rowStep === 'to_open' ? 'Workshop to open the job card'
        : rowStep === 'approved' ? 'Approved — card opened'
        : rowStep === 'rejected' ? 'Rejected'
        : 'Transport Manager to certify',
      since: r.date ? String(r.date).slice(0, 10) : null,
      days: 0,
      asset_id: r.asset_id ? num(r.asset_id) : null,
      asset_code: r.asset_code || null,
      asset_reg: r.asset_reg || null,
      job_id: r.job_id ? num(r.job_id) : null,
      job_no: r.job_no || null,
      workshop_id: r.workshop_id ? num(r.workshop_id) : null,
      road,
      can: {
        certify: canCert && rowStep === 'to_certify',
        approve: canApp && rowStep === 'to_approve',
        transport: false,
        operations: false,
        reopen: false,
        reject: (canCert && rowStep === 'to_certify') || (canApp && rowStep === 'to_approve'),
        review: false,
        open_card: canOpen && rowStep === 'to_open' && !isSvc,
        create_service: canSvc && rowStep === 'to_open' && isSvc,
      },
    };
  });
}

async function counts(user) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const own = await scope.filterAsync(user, 'r.workshop_id');
  const where = own.sql ? `WHERE ${own.sql}` : '';
  const rows = await safeAll(ws, `
    SELECT LOWER(COALESCE(r.approval_status,'')) AS st,
           SUM(CASE WHEN r.job_id IS NULL THEN 1 ELSE 0 END)::int AS no_job,
           COUNT(*)::int AS n
      FROM ${s}.job_requests r
      ${where}
     GROUP BY LOWER(COALESCE(r.approval_status,''))
  `, own.params);
  const bySt = Object.fromEntries(rows.map((r) => [r.st, { n: num(r.n), no_job: num(r.no_job) }]));
  const to_certify = (bySt.requested?.n || 0) + (bySt.pending?.n || 0) + (bySt.submitted?.n || 0);
  const to_approve = bySt.certified?.n || 0;
  const to_open = bySt.approved?.no_job || 0;
  const n = Object.fromEntries(flow.STEPS.map((st) => [st, 0]));
  n.to_certify = to_certify;
  n.to_approve = to_approve;
  n.to_open = to_open;
  n.approved = Math.max(0, (bySt.approved?.n || 0) - to_open);
  n.rejected = bySt.rejected?.n || 0;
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
    SELECT j.id, j.job_no, j.type, j.status, j.description, j.requested_at AS open_date, j.requested_at, j.workshop_id,
           j.asset_id, a.code AS asset_code, a.registration AS asset_reg, a.brand, a.model_no AS model,
           w.name AS workshop_name
      FROM ${s}.job_cards j
      LEFT JOIN core.assets a ON a.id = j.asset_id
      LEFT JOIN core.workshops w ON w.id = j.workshop_id
     WHERE ${conds.join(' AND ')}
     ORDER BY j.id DESC
     LIMIT 300
  `, params);

  const { isAdmin } = require('../../lib/access_rules');
  const { hasCap } = require('../../lib/auth');
  const canReason = isAdmin(user) || hasCap(user, 'jobs.edit', 'dailywork.edit');
  const nowMs = Date.now();
  const mapped = rows.map((r) => {
    const openMs = r.requested_at ? Date.parse(String(r.requested_at)) : NaN;
    const daysOpen = Number.isFinite(openMs) ? Math.max(0, Math.floor((nowMs - openMs) / 86400000)) : 0;
    return {
      ...r,
      id: num(r.id),
      link: `#/jobs/${num(r.id)}`,
      asset_id: r.asset_id ? num(r.asset_id) : null,
      workshop_id: r.workshop_id ? num(r.workshop_id) : null,
      state: 'today',
      idle: 0,
      idle_days: 0,
      days_open: daysOpen,
      hours: 0,
      last_worked: null,
      last_mechanics: '',
      today_mechanics: '',
      parts: { waiting: 0, lines: [] },
      reason: null,
      hold_reason: null,
      needs_reason: false,
      can: { reason: canReason },
    };
  });
  return {
    rows: mapped,
    counts: {
      all: mapped.length,
      not_started: 0,
      today: mapped.length,
      idle: 0,
      amber: 0,
      red: 0,
      parts: 0,
      no_reason: 0,
      field: 0,
    },
    reasons: flow.REASONS,
  };
}

async function finishing(user, query = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const own = await scope.filterAsync(user, 'j.workshop_id');
  const conds = ["(LOWER(COALESCE(j.status,'')) IN ('work_done','work_complete','ready_to_close','completed') OR j.partial_closed_at IS NOT NULL)", "LOWER(COALESCE(j.status,'')) NOT IN ('closed','cancelled')"];
  const params = [];
  if (own.sql) { conds.push(own.sql); params.push(...own.params); }
  const fab = scope.fabricationClause(user, 'j');
  if (fab) conds.push(fab);
  const rows = await safeAll(ws, `
    SELECT j.id, j.job_no, j.type, j.status, j.description, j.requested_at AS open_date, j.requested_at, j.partial_closed_at,
           j.labour_cost, j.material_cost, j.oil_cost, j.general_cost, j.external_cost, j.other_cost, j.total_cost,
           j.workshop_id, j.asset_id,
           a.code AS asset_code, a.registration AS asset_reg
      FROM ${s}.job_cards j
      LEFT JOIN core.assets a ON a.id = j.asset_id
     WHERE ${conds.join(' AND ')}
     ORDER BY j.id DESC
     LIMIT 300
  `, params);

  const { isAdmin } = require('../../lib/access_rules');
  const { hasCap } = require('../../lib/auth');
  const canClose = isAdmin(user) || hasCap(user, 'jobs.close', 'jobs.edit');
  const mapped = rows.map((r) => {
    const labour = num(r.labour_cost);
    const parts = num(r.material_cost);
    const outside = num(r.external_cost);
    const oil = num(r.oil_cost);
    const general = num(r.general_cost);
    const other = num(r.other_cost);
    const total = num(r.total_cost) || Math.round((labour + parts + outside + oil + general + other) * 100) / 100;
    return {
      ...r,
      id: num(r.id),
      link: `#/jobs/${num(r.id)}`,
      total_cost: total,
      since: r.partial_closed_at ? String(r.partial_closed_at).slice(0, 10) : (r.requested_at ? String(r.requested_at).slice(0, 10) : null),
      days: 0,
      missing: { groups: [], count: 0 },
      cost: { labour, parts, outside, oil, general, other, total },
      can: { close: canClose },
      over_limit: null,
      ready: true,
    };
  });
  const partly_closed = mapped.filter((r) => r.partial_closed_at).length;
  const work_done = mapped.length - partly_closed;
  return {
    rows: mapped,
    counts: { all: mapped.length, work_done, partly_closed, ready: mapped.length },
  };
}

async function ready(user, query = {}) {
  const fin = await finishing(user, query);
  const totalCost = Math.round(fin.rows.reduce((s, r) => s + num(r.cost && r.cost.total), 0) * 100) / 100;
  return { rows: fin.rows, total: totalCost, count: fin.rows.length };
}

async function blockers(user) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const [openRow, jrRow] = await Promise.all([
    safeGet(ws, `SELECT COUNT(*)::int AS n FROM ${s}.job_cards WHERE status NOT IN ('CLOSED','REJECTED','CANCELLED')`, [], { n: 0 }),
    safeGet(ws, `SELECT COUNT(*)::int AS n FROM ${s}.job_requests WHERE LOWER(COALESCE(approval_status,'')) IN ('requested','pending','submitted','certified')`, [], { n: 0 }),
  ]);
  const totalOpen = num(openRow.n);
  return {
    rows: [],
    total_open: totalOpen,
    total_blocked: 0,
    total_ready: 0,
    pending_job_requests: num(jrRow.n),
    by_status: {},
    counts: {
      all: 0,
      awaiting_signoff: 0,
      missing_labour_rate: 0,
      missing_part_price: 0,
      no_daily_work: 0,
      pending_grn: 0,
      ready_to_close: 0,
      unissued_shelf: 0,
    },
    summary: { total: 0, waiting_parts: 0, waiting_approval: 0, on_hold: 0 },
  };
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
