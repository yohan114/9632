'use strict';

const { coreDb, workshopDb } = require('../runtime');
const scope = require('../../lib/scope');
const flow = require('../../lib/jobs_flow');
const review = require('../../lib/job_review');
const jobstate = require('../../lib/jobstate');
const { isAdmin } = require('../../lib/access_rules');
const { hasCap } = require('../../lib/auth');

const { rethrowIfPgSqlError } = require('./pgErrorGuard');

const num = (v) => (v == null ? 0 : Number(v) || 0);
const today = () => {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
};
const day10 = (v) => {
  if (!v) return null;
  if (v instanceof Date) {
    return new Date(v.getTime() - v.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  }
  const str = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(str)) return str.slice(0, 10);
  const parsed = Date.parse(str);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString().slice(0, 10) : null;
};
const daysSince = (d, now = today()) => {
  const d10 = day10(d);
  if (!d10) return null;
  return Math.max(0, Math.round((Date.parse(now) - Date.parse(d10)) / 86400000));
};
const vehicle = (r) => ({
  asset_id: r.asset_id ? num(r.asset_id) : null,
  asset_code: r.asset_code || null,
  asset_reg: r.asset_reg || null,
  asset_ec: r.asset_ec || null,
});

const FULFILLED_JR_SQL = "((LOWER(COALESCE(r.type, '')) = 'service' AND r.service_id IS NOT NULL) OR (LOWER(COALESCE(r.type, '')) <> 'service' AND r.job_id IS NOT NULL))";
const WAITING = {
  to_certify: 'Transport Manager to certify',
  to_approve: 'Operational Manager to approve',
  to_open: 'Workshop to open the job card',
  transport: 'Transport approval',
  operations: 'Operations approval',
  reopen: 'A manager to decide the reopen',
  stuck: 'Review: raised long ago, nothing done',
  approved: 'Approved — card opened',
  rejected: 'Rejected',
};

async function safeGet(db, sql, params = [], fallback = null) {
  try { return (await db.get(sql, params)) || fallback; } catch (err) { rethrowIfPgSqlError(err); return fallback; }
}
async function safeAll(db, sql, params = []) {
  try { return (await db.all(sql, params)) || []; } catch (err) { rethrowIfPgSqlError(err); return []; }
}

function shapeRequestPg(user, r, now) {
  const type = String(r.type || 'repair').toLowerCase();
  const isService = type === 'service';
  const st = String(r.approval_status || 'requested').toLowerCase();
  const fulfilled = isService ? !!r.service_id : !!r.job_id;
  const step = st === 'approved'
    ? (fulfilled ? 'approved' : 'to_open')
    : (st === 'certified' ? 'to_approve' : (st === 'rejected' ? 'rejected' : 'to_certify'));
  const since = step === 'to_approve'
    ? (r.certified_at || r.req_date)
    : ((step === 'approved' || step === 'to_open')
      ? (r.approved_at || r.req_date)
      : (step === 'rejected' ? (r.rejected_at || r.req_date) : r.req_date));
  const adm = isAdmin(user);
  const mine = !adm && r.certifier_id != null && Number(r.certifier_id) === Number(user && user.id);
  const raised = !adm && r.requested_by_user != null && Number(r.requested_by_user) === Number(user && user.id);
  const isOpenDecision = step === 'to_certify' || step === 'to_approve';
  const waiting = isOpenDecision || step === 'to_open';
  const waitingFor = (step === 'to_open' && isService)
    ? 'Service team to create service record'
    : (WAITING[step] || 'Waiting');
  return {
    kind: 'jr',
    id: num(r.id),
    no: r.no || `JR-${r.id}`,
    link: `#/jobrequests/${num(r.id)}`,
    date: day10(r.req_date || r.created_at),
    type: r.type || 'repair',
    severity: r.severity || null,
    priority: r.priority || 'normal',
    description: r.description || '',
    requested_by: r.requested_by || '',
    status: st,
    approval_status: st,
    step,
    waiting_for: waitingFor,
    since: day10(since),
    days: waiting ? daysSince(since, now) : null,
    ...vehicle(r),
    job_id: r.job_id ? num(r.job_id) : null,
    job_no: r.job_no || null,
    service_id: r.service_id ? num(r.service_id) : null,
    service_job_no: r.service_job_no || null,
    service_type: r.service_type || null,
    meter_reading: r.meter_reading || null,
    reject_reason: r.reject_reason || null,
    fabrication_kind: r.fabrication_kind || null,
    issue_store_location_id: r.issue_store_location_id ? num(r.issue_store_location_id) : null,
    workshop_id: r.workshop_id ? num(r.workshop_id) : null,
    workshop_code: r.workshop_code || null,
    note: (step === 'to_certify' || step === 'to_approve') && raised
      ? 'You raised it — someone else certifies and approves.'
      : (step === 'to_approve' && mine ? 'You certified it — another manager approves.' : null),
    road: flow.roadOf(
      step === 'approved' ? (isService ? 'CLOSED' : r.job_status) : null,
      { rejected: step === 'rejected', approved: step === 'to_open' }
    ),
    can: {
      certify: step === 'to_certify' && hasCap(user, 'jobrequests.certify') && !raised,
      approve: step === 'to_approve' && hasCap(user, 'jobrequests.approve') && !mine && !raised,
      reject: isOpenDecision && hasCap(user, 'jobrequests.reject'),
      open_card: step === 'to_open' && !isService && (
        type === 'fabrication' ? hasCap(user, 'fabrication.open_card') : hasCap(user, 'jobs.create')
      ),
      create_service: step === 'to_open' && isService && (
        hasCap(user, 'services.create') || hasCap(user, 'filters.edit') || hasCap(user, 'jobs.create')
      ),
    },
  };
}

function shapeCardPg(user, r, now) {
  let step;
  if (r.status === 'REQUESTED') step = review.isStuck(r, now) ? 'stuck' : 'transport';
  else if (r.status === 'APPROVED_TRANSPORT') step = 'operations';
  else step = 'rejected';
  const since = step === 'operations'
    ? r.approved_transport_at
    : (step === 'rejected' ? (r.rejected_at || r.updated_at) : r.requested_at);
  const mine = !isAdmin(user) && r.transport_by != null && Number(r.transport_by) === Number(user && user.id);
  const isOpenDecision = step === 'transport' || step === 'operations';
  return {
    kind: 'card',
    id: num(r.id),
    no: r.no,
    date: day10(r.requested_at),
    type: r.type || 'repair',
    severity: r.severity || null,
    priority: null,
    description: r.description || '',
    requested_by: r.requested_by || '',
    workshop_id: r.workshop_id ? num(r.workshop_id) : null,
    workshop_code: r.workshop_code || null,
    ...vehicle(r),
    step,
    waiting_for: WAITING[step] || 'Waiting',
    since: day10(since),
    days: step === 'rejected' ? null : daysSince(since, now),
    imported: !!r.is_historical,
    job_id: num(r.id),
    job_no: r.no,
    reject_reason: r.reject_reason || null,
    note: step === 'operations' && mine ? 'You gave the transport approval — another manager approves.' : null,
    road: flow.roadOf(r.status),
    link: `#/jobs/${num(r.id)}`,
    can: {
      transport: step === 'transport' && !!jobstate.checkTransition(r.status, 'APPROVED_TRANSPORT', user).ok,
      operations: step === 'operations' && !!jobstate.checkTransition(r.status, 'APPROVED_OPERATIONS', user).ok && !mine,
      reject: isOpenDecision && !!jobstate.checkTransition(r.status, 'REJECTED', user).ok,
      review: step === 'stuck' && hasCap(user, 'jobs.triage'),
    },
  };
}

function shapeReopenPg(user, r, now) {
  const mine = !isAdmin(user) && r.requester_id != null && Number(r.requester_id) === Number(user && user.id);
  return {
    kind: 'reopen',
    id: num(r.id),
    no: r.no,
    date: day10(r.requested_at),
    type: r.type || 'repair',
    severity: r.severity || null,
    priority: null,
    description: r.description || '',
    requested_by: r.requested_by || '',
    workshop_id: r.workshop_id ? num(r.workshop_id) : null,
    workshop_code: r.workshop_code || null,
    ...vehicle(r),
    step: 'reopen',
    waiting_for: WAITING.reopen,
    since: day10(r.requested_at),
    days: daysSince(r.requested_at, now),
    job_id: num(r.job_id),
    job_no: r.no,
    reason: r.reason || null,
    note: mine ? 'You asked for it — another manager decides.' : null,
    road: flow.roadOf(r.job_status),
    link: `#/jobs/${num(r.job_id)}`,
    can: { reopen: hasCap(user, 'jobs.reopen') && !mine },
  };
}

async function fetchJrRowsPg(ws, s, user, statuses, f = {}) {
  if (!statuses.length) return [];
  const conds = [`LOWER(COALESCE(r.approval_status,'')) IN (${statuses.map(() => '?').join(',')})`];
  const params = statuses.map((st) => String(st).toLowerCase());
  const fab = scope.fabricationClause(user, 'r');
  if (fab) conds.push(fab);
  const own = await scope.filterAsync(user, 'r.workshop_id', { store: false });
  if (own.sql) { conds.push(own.sql); params.push(...own.params); }
  if (f.workshop_id) { conds.push('r.workshop_id = ?'); params.push(f.workshop_id); }
  if (f.type) { conds.push("LOWER(COALESCE(r.type,'')) = ?"); params.push(f.type); }
  if (f.q) {
    const like = `%${f.q}%`;
    conds.push('(COALESCE(r.jr_no,\'\') ILIKE ? OR COALESCE(r.description,\'\') ILIKE ? OR COALESCE(r.requested_by,\'\') ILIKE ? OR COALESCE(a.code,\'\') ILIKE ? OR COALESCE(a.registration,\'\') ILIKE ? OR COALESCE(a.ec_code,\'\') ILIKE ? OR COALESCE(jc.job_no,\'\') ILIKE ? OR COALESCE(sj.job_no,\'\') ILIKE ?)');
    for (let i = 0; i < 8; i++) params.push(like);
  }
  return safeAll(ws, `
    SELECT r.id, r.jr_no AS no, CAST(r.req_date AS TEXT) AS req_date, CAST(r.created_at AS TEXT) AS created_at,
           r.type, r.severity, r.priority, r.description, r.requested_by, r.approval_status,
           r.certified_at, CAST(r.approved_at AS TEXT) AS approved_at,
           r.workshop_id, r.asset_id, r.requested_by_user, r.job_id,
           r.fabrication_kind, r.issue_store_location_id, r.service_id, r.service_type, r.meter_reading,
           jc.job_no, jc.status AS job_status,
           sj.job_no AS service_job_no,
           a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
           w.code AS workshop_code,
           (SELECT x.approver_id FROM ${s}.job_request_approvals x
             WHERE x.job_request_id = r.id AND x.stage = 'certify' AND x.decision = 'approved'
             ORDER BY x.id DESC LIMIT 1) AS certifier_id,
           (SELECT x.reason FROM ${s}.job_request_approvals x
             WHERE x.job_request_id = r.id AND x.decision = 'rejected'
             ORDER BY x.id DESC LIMIT 1) AS reject_reason,
           (SELECT CAST(x.created_at AS TEXT) FROM ${s}.job_request_approvals x
             WHERE x.job_request_id = r.id AND x.decision = 'rejected'
             ORDER BY x.id DESC LIMIT 1) AS rejected_at
      FROM ${s}.job_requests r
      LEFT JOIN core.assets a ON a.id = r.asset_id
      LEFT JOIN ${s}.job_cards jc ON jc.id = r.job_id
      LEFT JOIN ${s}.service_jobs sj ON sj.id = r.service_id
      LEFT JOIN core.workshops w ON w.id = r.workshop_id
     WHERE ${conds.join(' AND ')}
     ORDER BY r.id DESC
  `, params);
}

async function fetchCardRowsPg(ws, s, user, statuses, f = {}) {
  if (!statuses.length) return [];
  const conds = [`j.status IN (${statuses.map(() => '?').join(',')})`, `NOT ${review.CONTAINER_SQL}`];
  const params = [...statuses];
  const fab = scope.fabricationClause(user, 'j');
  if (fab) conds.push(fab);
  const own = await scope.filterAsync(user, 'j.workshop_id');
  if (own.sql) { conds.push(own.sql); params.push(...own.params); }
  if (f.workshop_id) { conds.push('j.workshop_id = ?'); params.push(f.workshop_id); }
  if (f.type) { conds.push("LOWER(COALESCE(j.type,'')) = ?"); params.push(f.type); }
  if (f.q) {
    const like = `%${f.q}%`;
    conds.push('(COALESCE(j.job_no,\'\') ILIKE ? OR COALESCE(j.description,\'\') ILIKE ? OR COALESCE(j.requested_by,\'\') ILIKE ? OR COALESCE(a.code,\'\') ILIKE ? OR COALESCE(a.registration,\'\') ILIKE ? OR COALESCE(a.ec_code,\'\') ILIKE ?)');
    for (let i = 0; i < 6; i++) params.push(like);
  }
  return safeAll(ws, `
    SELECT j.id, j.job_no AS no, CAST(j.requested_at AS TEXT) AS requested_at,
           j.type, j.severity, j.description, j.requested_by, j.status,
           j.approved_transport_at, CAST(j.updated_at AS TEXT) AS updated_at,
           j.workshop_id, j.asset_id, j.is_historical,
           a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
           w.code AS workshop_code,
           COALESCE(j.total_cost, 0) AS total_cost,
           (SELECT x.approver_id FROM ${s}.job_approvals x
             WHERE x.job_id = j.id AND x.role = 'transport_manager' AND x.decision = 'approved'
             ORDER BY x.id DESC LIMIT 1) AS transport_by,
           (SELECT x.reason FROM ${s}.job_approvals x
             WHERE x.job_id = j.id AND x.decision = 'rejected'
             ORDER BY x.id DESC LIMIT 1) AS reject_reason,
           (SELECT CAST(x.created_at AS TEXT) FROM ${s}.job_approvals x
             WHERE x.job_id = j.id AND x.decision = 'rejected'
             ORDER BY x.id DESC LIMIT 1) AS rejected_at,
           (SELECT COUNT(*)::int FROM ${s}.job_daily_work dw WHERE dw.job_id = j.id) AS daily_work,
           (SELECT COUNT(*)::int FROM ${s}.job_parts jp WHERE jp.job_id = j.id) AS parts,
           (SELECT COUNT(*)::int FROM ${s}.mrn m2 WHERE m2.job_id = j.id) AS mrns,
           (SELECT COUNT(*)::int FROM ${s}.issues i2 WHERE i2.job_id = j.id) AS issues,
           (SELECT COUNT(*)::int FROM ${s}.stock_ledger l2 WHERE l2.job_id = j.id) AS oil,
           (SELECT COUNT(*)::int FROM ${s}.general_item_txns g2 WHERE g2.job_id = j.id) AS general,
           (SELECT MAX(substr(CAST(dw.work_date AS TEXT), 1, 10)) FROM ${s}.job_daily_work dw WHERE dw.job_id = j.id) AS last_dw,
           (SELECT MAX(substr(CAST(m2.req_date AS TEXT), 1, 10)) FROM ${s}.mrn m2 WHERE m2.job_id = j.id) AS last_mrn,
           (SELECT MAX(substr(CAST(i2.issue_date AS TEXT), 1, 10)) FROM ${s}.issues i2 WHERE i2.job_id = j.id) AS last_issue,
           (SELECT MAX(substr(CAST(l2.txn_date AS TEXT), 1, 10)) FROM ${s}.stock_ledger l2 WHERE l2.job_id = j.id) AS last_oil,
           (SELECT MAX(substr(CAST(g2.txn_date AS TEXT), 1, 10)) FROM ${s}.general_item_txns g2 WHERE g2.job_id = j.id) AS last_general
      FROM ${s}.job_cards j
      LEFT JOIN core.assets a ON a.id = j.asset_id
      LEFT JOIN core.workshops w ON w.id = j.workshop_id
     WHERE ${conds.join(' AND ')}
     ORDER BY j.id DESC
  `, params);
}

async function fetchReopenRowsPg(ws, s, user, f = {}) {
  const conds = ["r.status = 'pending'"];
  const params = [];
  const fab = scope.fabricationClause(user, 'j');
  if (fab) conds.push(fab);
  const own = await scope.filterAsync(user, 'j.workshop_id');
  if (own.sql) { conds.push(own.sql); params.push(...own.params); }
  if (f.workshop_id) { conds.push('j.workshop_id = ?'); params.push(f.workshop_id); }
  if (f.type) { conds.push("LOWER(COALESCE(j.type,'')) = ?"); params.push(f.type); }
  if (f.q) {
    const like = `%${f.q}%`;
    conds.push('(COALESCE(j.job_no,\'\') ILIKE ? OR COALESCE(j.description,\'\') ILIKE ? OR COALESCE(r.reason,\'\') ILIKE ? OR COALESCE(a.code,\'\') ILIKE ? OR COALESCE(a.registration,\'\') ILIKE ? OR COALESCE(a.ec_code,\'\') ILIKE ?)');
    for (let i = 0; i < 6; i++) params.push(like);
  }
  return safeAll(ws, `
    SELECT r.id, r.reason, CAST(r.requested_at AS TEXT) AS requested_at, r.requested_by AS requester_id,
           COALESCE(u.full_name, u.username) AS requested_by,
           j.id AS job_id, j.job_no AS no, j.type, j.severity, j.description, j.status AS job_status,
           j.workshop_id, j.asset_id,
           a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
           w.code AS workshop_code
      FROM ${s}.job_reopen_requests r
      JOIN ${s}.job_cards j ON j.id = r.job_id
      LEFT JOIN core.users u ON u.id = r.requested_by
      LEFT JOIN core.assets a ON a.id = j.asset_id
      LEFT JOIN core.workshops w ON w.id = j.workshop_id
     WHERE ${conds.join(' AND ')}
     ORDER BY r.id DESC
  `, params);
}

async function rowsForPg(user, steps, f = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const now = today();
  const want = (st) => steps.includes(st);
  const out = [];

  const seesJobRequests = flow.sees(user, 'jobrequests');
  const canOpenFromRequest = ['jobs.create', 'fabrication.open_card', 'services.create', 'filters.edit']
    .some((c) => hasCap(user, c));
  if (seesJobRequests || (want('to_open') && canOpenFromRequest)) {
    const stepMap = seesJobRequests
      ? [
          [['requested', 'pending', 'submitted'], ['to_certify']],
          [['certified'], ['to_approve']],
          [['approved'], ['to_open', 'approved']],
          [['rejected'], ['rejected']],
        ]
      : [[['approved'], ['to_open']]];
    const dbStatuses = [];
    for (const [sts, targets] of stepMap) {
      if (targets.some(want)) dbStatuses.push(...sts);
    }
    if (dbStatuses.length) {
      const jrRows = await fetchJrRowsPg(ws, s, user, dbStatuses, f);
      for (const r of jrRows) {
        const shaped = shapeRequestPg(user, r, now);
        if (want(shaped.step) && (seesJobRequests || (shaped.step === 'to_open' && (shaped.can.open_card || shaped.can.create_service)))) {
          out.push(shaped);
        }
      }
    }
  }

  if (flow.sees(user, 'jobs')) {
    const cardStatuses = [];
    if (want('transport') || want('stuck')) cardStatuses.push('REQUESTED');
    if (want('operations')) cardStatuses.push('APPROVED_TRANSPORT');
    if (want('rejected')) cardStatuses.push('REJECTED');
    const [cards, reopens] = await Promise.all([
      cardStatuses.length ? fetchCardRowsPg(ws, s, user, cardStatuses, f) : Promise.resolve([]),
      want('reopen') ? fetchReopenRowsPg(ws, s, user, f) : Promise.resolve([]),
    ]);
    for (const r of cards) {
      const shaped = shapeCardPg(user, r, now);
      if (want(shaped.step) && (!shaped.imported || shaped.step === 'stuck')) {
        out.push(shaped);
      }
    }
    for (const r of reopens) {
      out.push(shapeReopenPg(user, r, now));
    }
  }
  return out;
}

async function requests(user, query = {}) {
  const step = flow.STEPS.includes(query.step) ? query.step : 'open';
  const f = {
    q: String(query.q || '').trim() || null,
    type: ['repair', 'service', 'fabrication'].includes(query.type) ? query.type : null,
    workshop_id: query.workshop_id && Number(query.workshop_id) > 0 ? Number(query.workshop_id) : null,
  };
  const rows = await rowsForPg(user, step === 'open' ? flow.OPEN_STEPS : [step], f);
  const done = step === 'approved' || step === 'rejected';
  rows.sort((a, b) => (
    done
      ? String(b.since || '').localeCompare(String(a.since || ''))
      : String(a.since || '').localeCompare(String(b.since || ''))
  ) || (String(a.no || '') > String(b.no || '') ? 1 : -1));
  const limit = Math.min(Math.max(parseInt(query.limit, 10) || 300, 1), 5000);
  return rows.slice(0, limit);
}

async function counts(user) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const n = Object.fromEntries(flow.STEPS.map((st) => [st, 0]));
  const todoRows = await rowsForPg(user, flow.OPEN_STEPS.concat(['stuck']));
  for (const r of todoRows) n[r.step]++;
  n.open = flow.OPEN_STEPS.reduce((t, st) => t + n[st], 0);

  if (flow.sees(user, 'jobrequests')) {
    const own = await scope.filterAsync(user, 'r.workshop_id', { store: false });
    const fab = scope.fabricationClause(user, 'r');
    const extraConds = [];
    if (own.sql) extraConds.push(own.sql);
    if (fab) extraConds.push(fab);
    const tail = extraConds.length ? ' AND ' + extraConds.join(' AND ') : '';
    const [appRow, rejRow] = await Promise.all([
      safeGet(ws, `SELECT COUNT(*)::int AS c FROM ${s}.job_requests r WHERE LOWER(COALESCE(r.approval_status,'')) = 'approved' AND ${FULFILLED_JR_SQL}${tail}`, own.params, { c: 0 }),
      safeGet(ws, `SELECT COUNT(*)::int AS c FROM ${s}.job_requests r WHERE LOWER(COALESCE(r.approval_status,'')) = 'rejected'${tail}`, own.params, { c: 0 }),
    ]);
    n.approved += num(appRow.c);
    n.rejected += num(rejRow.c);
  }
  if (flow.sees(user, 'jobs')) {
    const own = await scope.filterAsync(user, 'j.workshop_id');
    const fab = scope.fabricationClause(user, 'j');
    const extraConds = [];
    if (own.sql) extraConds.push(own.sql);
    if (fab) extraConds.push(fab);
    const tail = extraConds.length ? ' AND ' + extraConds.join(' AND ') : '';
    const rejCard = await safeGet(
      ws,
      `SELECT COUNT(*)::int AS c FROM ${s}.job_cards j
        WHERE j.status = 'REJECTED' AND COALESCE(j.is_historical, false) = false AND NOT ${review.CONTAINER_SQL}${tail}`,
      own.params,
      { c: 0 }
    );
    n.rejected += num(rejCard.c);
  }
  return n;
}

async function ongoing(user, query = {}) {
  const ws = await workshopDb(user);
  const s = ws.schema;
  const own = await scope.filterAsync(user, 'j.workshop_id');
  const conds = [
    "UPPER(COALESCE(j.status,'')) IN ('APPROVED_OPERATIONS','IN_WORKSHOP','IN_PROGRESS')",
    'COALESCE(j.is_historical, false) = false',
    `NOT ${review.CONTAINER_SQL}`,
  ];
  const params = [];
  if (own.sql) { conds.push(own.sql); params.push(...own.params); }
  const fab = scope.fabricationClause(user, 'j');
  if (fab) conds.push(fab);
  if (['repair', 'service', 'fabrication'].includes(query.type)) {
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
    SELECT j.id, j.job_no, j.type, j.status, j.description, CAST(j.requested_at AS TEXT) AS open_date, CAST(j.requested_at AS TEXT) AS requested_at, j.workshop_id,
           j.asset_id, a.code AS asset_code, a.registration AS asset_reg, a.brand, a.model_no AS model,
           w.name AS workshop_name, w.code AS workshop_code
      FROM ${s}.job_cards j
      LEFT JOIN core.assets a ON a.id = j.asset_id
      LEFT JOIN core.workshops w ON w.id = j.workshop_id
     WHERE ${conds.join(' AND ')}
     ORDER BY j.id DESC
     LIMIT 300
  `, params);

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
  const conds = [
    "(LOWER(COALESCE(j.status,'')) IN ('work_done','work_complete','ready_to_close','completed') OR j.partial_closed_at IS NOT NULL)",
    "LOWER(COALESCE(j.status,'')) NOT IN ('closed','cancelled')",
    'COALESCE(j.is_historical, false) = false',
    `NOT ${review.CONTAINER_SQL}`,
  ];
  const params = [];
  if (own.sql) { conds.push(own.sql); params.push(...own.params); }
  const fab = scope.fabricationClause(user, 'j');
  if (fab) conds.push(fab);
  const rows = await safeAll(ws, `
    SELECT j.id, j.job_no, j.type, j.status, j.description, CAST(j.requested_at AS TEXT) AS open_date, CAST(j.requested_at AS TEXT) AS requested_at, CAST(j.partial_closed_at AS TEXT) AS partial_closed_at,
           j.labour_cost, j.material_cost, j.oil_cost, j.general_cost, j.external_cost, j.other_cost, j.total_cost,
           j.workshop_id, j.asset_id,
           a.code AS asset_code, a.registration AS asset_reg
      FROM ${s}.job_cards j
      LEFT JOIN core.assets a ON a.id = j.asset_id
     WHERE ${conds.join(' AND ')}
     ORDER BY j.id DESC
     LIMIT 300
  `, params);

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
  const ws = await workshopDb(user);
  const s = ws.schema;
  const [og, fin, twoOpenRow] = await Promise.all([
    ongoing(user, {}),
    finishing(user, {}),
    safeGet(ws, `
      SELECT COUNT(*)::int AS c FROM (
        SELECT asset_id FROM ${s}.job_cards
         WHERE asset_id IS NOT NULL AND ${jobstate.openSql()}
         GROUP BY asset_id HAVING COUNT(*) > 1
      ) t
    `, [], { c: 0 }),
  ]);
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
    two_open: num(twoOpenRow.c),
  };
  return out;
}

module.exports = { monitor, requests, counts, ongoing, finishing, ready, blockers, setReason };
