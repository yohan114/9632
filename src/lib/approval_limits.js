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

async function userExplicitLimitAsync(repo, userId, kind, fallbackLimit = undefined) {
  if (userId) {
    try {
      const catRows = await repo.all(
        `SELECT category, single_limit FROM core.user_approval_limits
          WHERE user_id = ? AND category IN (?, 'all')`,
        userId, kind
      );
      if (catRows && catRows.length) {
        const exact = catRows.find((r) => String(r.category) === kind) || catRows[0];
        if (exact && exact.single_limit != null && Number.isFinite(Number(exact.single_limit))) {
          return { found: true, limit: round2(exact.single_limit) };
        }
      }
    } catch (err) {
      if (repo.client === 'postgres' || !/no such table|does not exist/i.test(String(err?.message))) throw err;
    }
    try {
      const uRow = await repo.get('SELECT approval_limit FROM core.users WHERE id = ?', userId);
      if (uRow && uRow.approval_limit != null && Number.isFinite(Number(uRow.approval_limit))) {
        return { found: true, limit: round2(uRow.approval_limit) };
      }
    } catch (err) {
      if (repo.client === 'postgres' || !/no such column|does not exist/i.test(String(err?.message))) throw err;
    }
  }
  if (fallbackLimit != null && fallbackLimit !== '' && Number.isFinite(Number(fallbackLimit))) {
    return { found: true, limit: round2(fallbackLimit) };
  }
  return { found: false, limit: null };
}

function higherAuthority(current, candidate) {
  if (current === undefined) return candidate;
  if (current === null || candidate === null) return null;
  return Math.max(Number(current), Number(candidate));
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

  let effectiveLimit = undefined;

  // 1. User's own explicit per-user override (core.user_approval_limits > core.users.approval_limit)
  const ownOverride = await userExplicitLimitAsync(repo, user?.id, kind, user?.approval_limit);
  if (ownOverride.found) {
    effectiveLimit = higherAuthority(effectiveLimit, ownOverride.limit);
  } else if (roles.length) {
    // 2. User's own qualifying role limits
    const applicable = await repo.all(
      `SELECT DISTINCT ro.name, al.max_amount ${qualifyingRoles}
        AND ro.name IN (${roles.map(() => '?').join(',')})`,
      kind, ...caps, ...roles
    );
    if (applicable.length) {
      const roleLimit = applicable.some((r) => r.name === 'admin' || r.max_amount == null)
        ? null
        : Math.max(...applicable.map((r) => Number(r.max_amount)));
      effectiveLimit = higherAuthority(effectiveLimit, roleLimit);
    }
  }

  // 3. Active stand-in delegations (honoring each granter's explicit user limit or role limit)
  if (user?.id && !user.skipDelegations) {
    const day = new Date().toISOString().slice(0, 10);
    const granters = await repo.all(
      `SELECT DISTINCT gu.id, gu.approval_limit
         FROM core.stand_in_delegations d
         JOIN core.users gu ON gu.id = d.granter_id AND gu.active = TRUE
         JOIN core.users su ON su.id = d.stand_in_id AND su.active = TRUE
        WHERE d.stand_in_id = ? AND d.active = TRUE
          AND d.revoked_at IS NULL AND d.start_date <= ? AND d.end_date >= ?`,
      user.id, day, day
    ).catch((err) => {
      if (repo.client === 'postgres' || !/no such column|no such table/i.test(String(err?.message))) throw err;
      return repo.all(
        `SELECT DISTINCT gu.id
           FROM core.stand_in_delegations d
           JOIN core.users gu ON gu.id = d.granter_id AND gu.active = TRUE
           JOIN core.users su ON su.id = d.stand_in_id AND su.active = TRUE
          WHERE d.stand_in_id = ? AND d.active = TRUE
            AND d.revoked_at IS NULL AND d.start_date <= ? AND d.end_date >= ?`,
        user.id, day, day
      );
    });
    for (const granter of granters) {
      const gRolesRows = await repo.all(
        `SELECT DISTINCT ro.name, al.max_amount ${qualifyingRoles}
           AND EXISTS (SELECT 1 FROM core.user_roles ur WHERE ur.user_id = ? AND ur.role_id = ro.id)`,
        kind, ...caps, granter.id
      );
      let granterHasPersonalCap = false;
      if (!gRolesRows.length) {
        try {
          const uc = await repo.get(
            `SELECT 1 AS ok FROM core.user_capabilities
              WHERE user_id = ? AND granted = TRUE AND capability IN (${capSlots}) LIMIT 1`,
            granter.id, ...caps
          );
          granterHasPersonalCap = Boolean(uc);
        } catch (err) {
          if (repo.client === 'postgres' || !/no such table/i.test(String(err?.message))) throw err;
        }
      }
      if (!gRolesRows.length && !granterHasPersonalCap) continue;
      const gOverride = await userExplicitLimitAsync(repo, granter.id, kind, granter.approval_limit);
      if (gOverride.found) {
        effectiveLimit = higherAuthority(effectiveLimit, gOverride.limit);
      } else if (gRolesRows.length) {
        const gRoleLimit = gRolesRows.some((r) => r.name === 'admin' || r.max_amount == null)
          ? null
          : Math.max(...gRolesRows.map((r) => Number(r.max_amount)));
        effectiveLimit = higherAuthority(effectiveLimit, gRoleLimit);
      } else {
        // Granter holds only a personal capability override without an explicit limit -> fail closed at 0
        effectiveLimit = higherAuthority(effectiveLimit, 0);
      }
    }
  }

  // Close the personal-capability unlimited bypass:
  // If a non-admin user has neither an explicit user limit nor a qualifying role limit, fail closed at 0.
  const limit = effectiveLimit === undefined ? 0 : effectiveLimit;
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
