'use strict';

// ===========================================================================
// Job Card lifecycle state machine & async PostgreSQL 16+ guards.
// ===========================================================================

const { formatDateOnly } = require('../db/adapter');

const STATES = [
  'REQUESTED',
  'APPROVED_TRANSPORT',
  'APPROVED_OPERATIONS',
  'IN_WORKSHOP',
  'IN_PROGRESS',
  'WORK_COMPLETE',
  'PARTIALLY_CLOSED',
  'CLOSED',
  'REJECTED',
];

const FINAL_STATUSES = ['CLOSED', 'REJECTED'];
const NOT_OPEN_STATUSES = ['PARTIALLY_CLOSED', 'CLOSED', 'REJECTED'];
const PARTIAL = 'PARTIALLY_CLOSED';
const REOPENABLE = ['CLOSED', PARTIAL];
const quoted = (list) => list.map((st) => `'${st}'`).join(', ');
const col = (alias) => (alias ? `${alias}.status` : 'status');
const openSql = (alias) => `${col(alias)} NOT IN (${quoted(NOT_OPEN_STATUSES)})`;
const notFinalSql = (alias) => `${col(alias)} NOT IN (${quoted(FINAL_STATUSES)})`;
const isOpen = (status) => !NOT_OPEN_STATUSES.includes(status);
const REPORT_CLOSED = [PARTIAL, 'CLOSED'];
const reportClosedSql = (alias) => `${col(alias)} IN (${quoted(REPORT_CLOSED)})`;
const reportPendingSql = (alias) => `${col(alias)} NOT IN (${quoted(REPORT_CLOSED)})`;
const isFinal = (status) => FINAL_STATUSES.includes(status);
const OPEN_STATUSES = STATES.filter(isOpen);
const OPEN_SQL = openSql();

const TRANSITIONS = {
  APPROVED_TRANSPORT: { from: ['REQUESTED'], cap: 'jobs.approve_transport', action: 'transport_approve' },
  APPROVED_OPERATIONS: { from: ['APPROVED_TRANSPORT'], cap: 'jobs.approve_operations', action: 'ops_approve' },
  IN_WORKSHOP: { from: ['APPROVED_OPERATIONS'], cap: 'jobs.assign_workshop', action: 'assign' },
  IN_PROGRESS: {
    from: ['IN_WORKSHOP', 'WORK_COMPLETE', 'CLOSED', PARTIAL],
    cap: 'jobs.start',
    action: 'start_or_reopen',
  },
  WORK_COMPLETE: { from: ['IN_PROGRESS'], cap: 'jobs.complete', action: 'mark_complete' },
  PARTIALLY_CLOSED: { from: ['IN_PROGRESS', 'WORK_COMPLETE'], cap: 'jobs.partial_close', action: 'partial_close', ownRoute: true },
  CLOSED: { from: ['WORK_COMPLETE', PARTIAL], cap: 'jobs.close', action: 'close', gated: true },
  REJECTED: { from: ['REQUESTED', 'APPROVED_TRANSPORT'], cap: 'jobs.reject', action: 'reject' },
  REQUESTED: { from: ['APPROVED_TRANSPORT', 'REJECTED'], cap: 'jobs.return', action: 'return' },
};

function isValidState(s) {
  return STATES.includes(s);
}

function nextStates(current) {
  return Object.keys(TRANSITIONS).filter((to) => TRANSITIONS[to].from.includes(current));
}

const REOPEN_CAP = 'jobs.reopen';

function capsFor(who) {
  const lib = require('./capabilities');
  if (Array.isArray(who)) return lib.capsForRoles(who);
  if (who && Array.isArray(who.caps)) return who.caps;
  return lib.capsForRoles((who && who.roles) || []);
}

const isReopen = (current, target) => target === 'IN_PROGRESS' && REOPENABLE.includes(current);

function checkTransition(current, target, who = []) {
  const def = TRANSITIONS[target];
  if (!def) return { ok: false, error: `Unknown target state ${target}` };
  if (!def.from.includes(current)) {
    return { ok: false, error: `Cannot move ${current} -> ${target}` };
  }
  const held = capsFor(who);
  const label = (cap) => require('./capabilities').get(cap).label;
  if (isReopen(current, target)) {
    if (held.includes(REOPEN_CAP)) return { ok: true, def };
    return { ok: false, error: `Reopening a closed job needs the permission "${label(REOPEN_CAP)}"` };
  }
  if (!held.includes(def.cap)) {
    return { ok: false, error: `Needs the permission "${label(def.cap)}"` };
  }
  return { ok: true, def };
}

function workshopIn(column, workshopId) {
  if (workshopId == null) return { sql: '', params: [] };
  const ids = [].concat(workshopId);
  return { sql: `AND ${column} IN (${ids.map(() => '?').join(',')})`, params: ids };
}

const ADD_RULES = {
  mrn: 'refuse',
  tb_request: 'refuse',
  daily_work: 'edit_closed',
  part: 'edit_closed',
  price: 'edit_closed',
  attach: 'edit_closed',
  edit: 'edit_closed',
  issue: 'confirm',
  general: 'confirm',
};

const PARTIAL_RULES = {
  mrn: 'refuse',
  tb_request: 'refuse',
  daily_work: 'until_date',
  part: 'refuse',
  price: 'allow',
  attach: 'refuse',
  edit: 'refuse',
  issue: 'own_receipts',
  general: 'allow',
};

const partialDay = (job) => {
  const value = job && job.partial_closed_at;
  return value ? formatDateOnly(value) : null;
};

function partialRefusal(job, rule, given, day, next) {
  const error = rule === 'until_date' && given.length && day
    ? `Job ${job.job_no} was partly closed on ${day}. Work after that date goes on the vehicle's new job${next ? ` (${next.job_no})` : ''}.`
    : 'This job is partly closed. You can price items, receive what was already requested and add general items. '
      + `To add anything else, request a reopen${next ? ` — or use the vehicle's new job ${next.job_no}` : ''}.`;
  return {
    ok: false,
    status: 409,
    body: {
      error,
      job_no: job.job_no,
      job_status: job.status,
      partly_closed: true,
      successor: next ? { id: next.id, job_no: next.job_no } : null,
    },
  };
}

function checkAdd(job, kind, { user = null, allowClosed = false, dates = [], ownReceipts = false, successor = null } = {}) {
  const rule = ADD_RULES[kind];
  if (!rule) throw new Error(`jobstate.checkAdd: unknown kind "${kind}"`);
  if (!job) return { ok: false, status: 404, body: { error: 'Job not found' } };
  if (job.status === PARTIAL) {
    const pRule = PARTIAL_RULES[kind];
    if (pRule === 'allow' || (pRule === 'own_receipts' && ownReceipts)) return { ok: true };
    const day = partialDay(job);
    const given = (dates || []).filter(Boolean).map((d) => String(d).slice(0, 10));
    if (pRule === 'until_date' && given.length && day && given.every((d) => d <= day)) return { ok: true };
    return partialRefusal(job, pRule, given, day, successor);
  }
  if (!isFinal(job.status)) return { ok: true };
  if (rule === 'refuse') {
    return {
      ok: false,
      status: 409,
      body: {
        error: `Job ${job.job_no} is ${job.status}. Reopen it to ask for more items, or raise the request on the vehicle's open job card.`,
        job_no: job.job_no,
        job_status: job.status,
      },
    };
  }
  if (rule === 'edit_closed') {
    if (job.status !== 'CLOSED') return { ok: true };
    if (capsFor(user).includes('jobs.edit_closed')) return { ok: true };
    return { ok: false, status: 423, body: { error: 'Job is closed (locked)' } };
  }
  if (allowClosed) return { ok: true };
  return {
    ok: false,
    status: 409,
    body: {
      error: `Job ${job.job_no} is ${job.status} — confirm to record a late issue against it`,
      job_no: job.job_no,
      job_status: job.status,
      needs_confirm: true,
    },
  };
}

const PARTIAL_FLAG = 'jobs_partial_close_enabled';

function canReopen(who = []) {
  return capsFor(who).includes(REOPEN_CAP);
}

async function openJobForAsync(repo, assetId, opts = {}) {
  if (!assetId) return null;
  const exclude = opts.excludeJobId ? ' AND j.id <> ?' : '';
  return repo.get(
    `SELECT j.id, j.job_no, j.status, j.type, j.description, j.requested_at, j.workshop_id,
            w.name AS workshop_name
       FROM job_cards j LEFT JOIN workshops w ON w.id = j.workshop_id
      WHERE j.asset_id = ? AND ${openSql('j')}${exclude} ORDER BY j.id LIMIT 1`,
    assetId, ...(exclude ? [opts.excludeJobId] : [])
  );
}

async function checkOneOpenJobAsync(repo, assetId, opts = {}) {
  const blocking = await openJobForAsync(repo, assetId, opts);
  if (!blocking) return { ok: true };
  const multiple = blocking.workshop_name && Number((await repo.get('SELECT COUNT(*) n FROM workshops WHERE active = TRUE')).n) > 1;
  const where = multiple ? `, at ${blocking.workshop_name}` : '';
  return {
    ok: false,
    blocking,
    error: `This vehicle already has an open job card (${blocking.job_no} · ${blocking.status}${where}). Close it before opening another.`,
  };
}

async function duplicateOpenJobsAsync(repo, { workshopId = null } = {}) {
  const inWs = workshopIn('j.workshop_id', workshopId);
  const age = "CAST(TRUNC(DATE_PART('epoch', NOW() - j.requested_at) / 86400) AS INTEGER)";
  const rows = await repo.all(
    `SELECT j.asset_id, a.code AS asset_code, a.registration AS asset_reg, a.ec_code AS asset_ec,
            COUNT(*) AS open_count
       FROM job_cards j JOIN assets a ON a.id = j.asset_id
      WHERE j.asset_id IS NOT NULL AND ${openSql('j')}
      GROUP BY j.asset_id, a.code, a.registration, a.ec_code HAVING COUNT(*) > 1
      ORDER BY open_count DESC, a.code`
  );
  if (!rows.length) return [];
  const assetIds = rows.map((r) => Number(r.asset_id));
  const marks = assetIds.map(() => '?').join(',');
  const allJobs = await repo.all(
    `SELECT j.id, j.asset_id, j.job_no, j.status, j.type, j.description, j.requested_at,
            j.total_cost, ${age} AS age_days
       FROM job_cards j WHERE j.asset_id IN (${marks}) AND ${openSql('j')} ${inWs.sql}
      ORDER BY j.requested_at, j.id`,
    ...assetIds, ...inWs.params
  );
  const byAsset = new Map();
  for (const j of allJobs) {
    const aid = Number(j.asset_id);
    if (!byAsset.has(aid)) byAsset.set(aid, []);
    byAsset.get(aid).push(j);
  }
  for (const r of rows) {
    r.open_count = Number(r.open_count);
    r.jobs = byAsset.get(Number(r.asset_id)) || [];
  }
  return workshopId != null ? rows.filter((r) => r.jobs.length) : rows;
}

async function capsForAsync(repo, who) {
  if (who && Array.isArray(who.caps)) return who.caps;
  const roles = Array.isArray(who) ? who : (who && who.roles) || [];
  const capabilities = require('./capabilities');
  if (roles.includes('admin')) return capabilities.CAP_KEYS.slice();
  if (!roles.length) return [];
  const marks = roles.map(() => '?').join(',');
  const rows = await repo.all(`SELECT DISTINCT capability FROM role_capabilities WHERE granted = TRUE AND role IN (${marks})`, ...roles);
  return rows.map((r) => r.capability).filter(capabilities.isCapability).sort();
}

async function checkAddAsync(repo, job, kind, opts = {}) {
  if (!ADD_RULES[kind] || !job) return checkAdd(job, kind, opts);
  if (job.status !== PARTIAL) {
    if (job.status === 'CLOSED' && ADD_RULES[kind] === 'edit_closed') {
      return checkAdd(job, kind, { ...opts, user: { caps: await capsForAsync(repo, opts.user) } });
    }
    return checkAdd(job, kind, opts);
  }
  if (job.partial_closed_at === undefined || job.asset_id === undefined) {
    job = await repo.get('SELECT id, job_no, status, asset_id, partial_closed_at FROM job_cards WHERE id = ?', job.id) || job;
  }
  const rule = PARTIAL_RULES[kind];
  if (rule === 'allow' || (rule === 'own_receipts' && opts.ownReceipts)) return { ok: true };
  const day = partialDay(job);
  const given = (opts.dates || []).filter(Boolean).map((d) => String(d).slice(0, 10));
  if (rule === 'until_date' && given.length && day && given.every((d) => d <= day)) return { ok: true };
  const next = await repo.get(`SELECT id, job_no, status FROM job_cards WHERE continues_job_id = ? AND ${OPEN_SQL} ORDER BY id DESC LIMIT 1`, job.id)
    || await openJobForAsync(repo, job.asset_id, { excludeJobId: job.id });
  return partialRefusal(job, rule, given, day, next);
}

async function partialCloseEnabledAsync(repo) {
  const r = await repo.get('SELECT value FROM settings WHERE key = ?', PARTIAL_FLAG);
  return !!r && r.value === '1';
}

module.exports = {
  workshopIn,
  openJobForAsync,
  checkOneOpenJobAsync,
  duplicateOpenJobsAsync,
  checkAddAsync,
  partialCloseEnabledAsync,
  capsForAsync,
  STATES,
  TRANSITIONS,
  OPEN_STATUSES,
  OPEN_SQL,
  REOPEN_CAP,
  PARTIAL,
  REOPENABLE,
  FINAL_STATUSES,
  openSql,
  notFinalSql,
  isOpen,
  isFinal,
  isReopen,
  ADD_RULES,
  PARTIAL_RULES,
  checkAdd,
  partialDay,
  PARTIAL_FLAG,
  reportClosedSql,
  reportPendingSql,
  isValidState,
  nextStates,
  checkTransition,
  canReopen,
};
