'use strict';

// ===========================================================================
// Approval limits (PostgreSQL 16+) — max monetary authority per role & kind.
// ===========================================================================

const KINDS = {
  mrn_approve: {
    label: 'Approve an MRN',
    measure: 'Estimated value: quantity × last price paid',
    caps: ['stores.mrn.approve'],
  },
  job_close: {
    label: 'Close a job card fully',
    measure: 'Total cost of the job',
    caps: ['jobs.close', 'jobs.close_on_date', 'jobs.triage'],
  },
};
const KIND_KEYS = Object.keys(KINDS);

const fail = (status, msg) => { const e = new Error(msg); e.status = status; throw e; };
const kindDef = (kind) => KINDS[kind] || fail(400, `Unknown approval kind: ${kind}`);
const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const rs = (n) => 'Rs ' + Math.round(Number(n) || 0).toLocaleString('en-US');
const isAdminRoles = (roles) => (roles || []).includes('admin');

function refusalText(result, what) {
  const verb = result.kind === 'job_close' ? 'close it' : 'approve it';
  return `${what} ${rs(result.value)}. Your limit is ${rs(result.limit)}. `
    + `Someone with a higher limit must ${verb}: ${result.who_can.join(', ')}.`;
}

function refusal(result, what) {
  return {
    error: refusalText(result, what),
    over_limit: true,
    kind: result.kind,
    value: result.value,
    limit: result.limit,
    who_can: result.who_can,
  };
}

async function checkAsync(repo, user, kind, value) {
  const { caps } = kindDef(kind);
  const capSlots = caps.map(() => '?').join(',');
  const qualifyingRoles = `FROM core.roles ro JOIN core.role_capabilities rc ON rc.role = ro.name
    LEFT JOIN core.approval_limits al ON al.role = ro.name AND al.kind = ?
    WHERE COALESCE(ro.active, TRUE) = TRUE AND rc.granted = TRUE
      AND rc.capability IN (${capSlots})`;
  const v = round2(value);
  const roles = user?.roles || [];
  if (isAdminRoles(roles)) return { ok: true, kind, value: v, limit: null, who_can: [] };
  const applicable = roles.length
    ? await repo.all(`SELECT DISTINCT ro.name, al.max_amount ${qualifyingRoles}
        AND ro.name IN (${roles.map(() => '?').join(',')})`, kind, ...caps, ...roles)
    : [];
  if (user?.id && !user.skipDelegations) {
    const day = new Date().toISOString().slice(0, 10);
    const delegated = await repo.all(`SELECT DISTINCT ro.name, al.max_amount ${qualifyingRoles}
      AND EXISTS (SELECT 1 FROM core.stand_in_delegations d
        JOIN core.users gu ON gu.id = d.granter_id AND gu.active = TRUE
        JOIN core.users su ON su.id = d.stand_in_id AND su.active = TRUE
        JOIN core.user_roles ur ON ur.user_id = gu.id
        WHERE ur.role_id = ro.id AND d.stand_in_id = ? AND d.active = TRUE
        AND d.revoked_at IS NULL AND d.start_date <= ? AND d.end_date >= ?)`, kind, ...caps, user.id, day, day);
    applicable.push(...delegated);
  }
  const limit = !applicable.length || applicable.some((r) => r.name === 'admin' || r.max_amount == null)
    ? null
    : Math.max(...applicable.map((r) => r.max_amount));
  const ok = limit == null || v <= limit + 0.005;
  const approvers = ok
    ? []
    : await repo.all(`SELECT DISTINCT ro.name, COALESCE(NULLIF(ro.label, ''), ro.name) AS label ${qualifyingRoles}
        AND ro.name <> 'admin' AND (al.max_amount IS NULL OR al.max_amount + 0.005 >= ?)
        AND EXISTS (SELECT 1 FROM core.user_roles ur JOIN core.users u ON u.id = ur.user_id AND u.active = TRUE
          WHERE ur.role_id = ro.id) ORDER BY label`, kind, ...caps, v);
  return { ok, kind, value: v, limit, who_can: ok ? [] : approvers.map((r) => r.label).concat('Admin') };
}

async function jobValueAsync(repo, jobId) {
  return (await require('./costing').reconciledCostAsync(repo, jobId)).total_cost;
}

module.exports = {
  KINDS,
  KIND_KEYS,
  checkAsync,
  jobValueAsync,
  refusal,
  refusalText,
  rs,
};
