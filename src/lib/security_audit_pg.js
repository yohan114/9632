'use strict';

/**
 * PostgreSQL Security & Release Hardening Service (Stage D — PG Parity)
 *
 * Powers the Security & Hardening cockpit (#/access?tab=security) on PostgreSQL:
 *  - Real security posture & MFA rollout audit across core.roles, core.users,
 *    core.user_roles, core.sessions, and core.audit_log
 *  - Transactional privileged-role MFA enforcement with self-lockout confirmation guard
 *  - Transactional bulk deactivation with self-protection, hierarchy, last-admin guard,
 *    and active session revocation
 *  - Honest PostgreSQL backup status & pg_dump/pg_restore snapshot verification
 *    (never fakes verified:true when no verified PostgreSQL backup exists)
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const config = require('../config');
const { coreDb } = require('../db/runtime');
const access = require('./access_async');
const backupStatus = require('./backup_status');

const PRIVILEGED_ROLES = ['admin', 'manager', 'operational_manager', 'accountant'];
const DEFAULT_SEED_USERNAMES = [
  'store', 'transport', 'ops', 'mech', 'viewer', 'asst',
  'wstore', 'mstore', 'workshop', 'fuel', 'accounts', 'test',
];
const PG_DUMP_EXTS = ['.dump', '.backup', '.pgdump', '.sql', '.sql.gz'];
const DEFAULT_VERIFY_MAX_AGE_HOURS = 8 * 24; // 192h (8 days) — aligned with weekly workshopone-verify.timer (+24h grace)

function resolveVerifyMaxAgeHours(opts = {}) {
  const candidate = opts.verifyMaxAgeHours !== undefined
    ? Number(opts.verifyMaxAgeHours)
    : (process.env.BACKUP_VERIFY_MAX_AGE_HOURS !== undefined && String(process.env.BACKUP_VERIFY_MAX_AGE_HOURS).trim() !== ''
      ? Number(process.env.BACKUP_VERIFY_MAX_AGE_HOURS)
      : Number(config.backupVerifyMaxAgeHours || DEFAULT_VERIFY_MAX_AGE_HOURS));
  return Number.isFinite(candidate) && candidate > 0 ? candidate : DEFAULT_VERIFY_MAX_AGE_HOURS;
}

function fail(status, msg, extra = null) {
  const err = new Error(msg);
  err.status = status;
  if (extra) err.extra = extra;
  return err;
}

const toBool = (v) => v === true || Number(v) === 1;
const asTime = (v) => (v instanceof Date ? v.toISOString() : v || null);
const todayISO = () => new Date().toISOString().slice(0, 10);

function execFileAsync(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: 120000, maxBuffer: 16 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout, stderr });
    });
  });
}

function listPgBackupFiles(dir = config.backupDir) {
  if (!dir || !fs.existsSync(dir)) return { files: [], totalMB: 0 };
  const files = [];
  let totalBytes = 0;
  for (const name of fs.readdirSync(dir)) {
    const lower = name.toLowerCase();
    if (!PG_DUMP_EXTS.some((ext) => lower.endsWith(ext))) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (!st.isFile() || st.size <= 0) continue;
      totalBytes += st.size;
      files.push({ name, full, size: st.size, mtimeMs: st.mtimeMs, mtime: st.mtime.toISOString() });
    } catch (_) {}
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return { files, totalMB: Math.round((totalBytes / (1024 * 1024)) * 100) / 100 };
}

function buildPgBackupSummary(backupDir = config.backupDir, opts = {}) {
  const bSum = backupStatus.summary(backupDir) || {};
  const list = listPgBackupFiles(backupDir);
  const newest = list.files[0] || null;
  const lastVerify = bSum.last_verify || null;
  const nowMs = Number.isFinite(opts.nowMs) ? Number(opts.nowMs) : Date.now();
  const verifyMaxAgeHours = resolveVerifyMaxAgeHours(opts);
  const verifyMaxAgeMs = verifyMaxAgeHours * 60 * 60 * 1000;
  const verifyAgeMs = lastVerify && lastVerify.at ? (nowMs - Date.parse(lastVerify.at)) : null;
  const verifiedRecently = Boolean(
    lastVerify && lastVerify.ok &&
    Number.isFinite(verifyAgeMs) && verifyAgeMs >= 0 && verifyAgeMs <= verifyMaxAgeMs
  );
  const snapshotFresh = Boolean(
    newest && (nowMs - newest.mtimeMs) < Math.max(24 * 60 * 60 * 1000, (config.backupIntervalMinutes || 60) * 60 * 1000 * 3)
  );
  const ok = Boolean(newest && verifiedRecently && snapshotFresh);

  return {
    ...bSum,
    client: 'postgres',
    backup_dir: backupDir,
    interval_minutes: config.backupIntervalMinutes || 0,
    retention: config.backupRetention || 10,
    snapshot_count: list.files.length,
    newest_snapshot: newest ? newest.name : null,
    newest_snapshot_at: newest ? newest.mtime : null,
    total_mb: list.totalMB,
    snapshot_stale: !snapshotFresh,
    verify_max_age_hours: verifyMaxAgeHours,
    verify_age_hours: Number.isFinite(verifyAgeMs) ? Math.round((verifyAgeMs / 3600000) * 10) / 10 : null,
    verify_overdue: !verifiedRecently,
    ok,
  };
}

function buildSecurityChecks({ summary, backupInfo }) {
  const checks = [];
  checks.push({
    id: 'privileged_mfa',
    label: 'Privileged roles require 2FA',
    ok: summary.privileged_roles_total > 0 && summary.privileged_roles_enforced === summary.privileged_roles_total,
    detail: `${summary.privileged_roles_enforced}/${summary.privileged_roles_total} privileged roles enforce 2FA (${summary.privileged_mfa_enrolled}/${summary.privileged_active_users} enrolled)`,
  });
  checks.push({
    id: 'default_seed_accounts',
    label: 'No active default seed accounts',
    ok: summary.default_seed_active_count === 0,
    detail: summary.default_seed_active_count === 0 ? 'Clean' : `${summary.default_seed_active_count} active default seed account(s) found`,
  });
  checks.push({
    id: 'dormant_accounts',
    label: 'Dormant accounts reviewed',
    ok: summary.dormant_accounts_count === 0,
    detail: `${summary.dormant_accounts_count} active account(s) with zero sessions and zero audit activity`,
  });
  checks.push({
    id: 'expired_access',
    label: 'No active accounts past access_until expiry',
    ok: summary.expired_access_count === 0,
    detail: `${summary.expired_access_count} expired active account(s)`,
  });
  checks.push({
    id: 'pg_backup_verified',
    label: 'PostgreSQL backup snapshot verified',
    ok: Boolean(backupInfo.ok),
    detail: backupInfo.ok
      ? `Verified snapshot: ${backupInfo.newest_snapshot}`
      : (backupInfo.snapshot_count === 0
        ? 'No PostgreSQL dump snapshots found in backup directory'
        : 'Latest PostgreSQL snapshot is stale or unverified'),
  });
  return checks;
}

async function getSecurityPosturePg(actor = null, db = coreDb(), { backupDir = config.backupDir } = {}) {
  const today = todayISO();

  const [rawRoles, rawUsers, userRoleRows, sessRows, auditRows] = await Promise.all([
    db.all('SELECT id, name, label, description, is_system, active, COALESCE(require_mfa, 0) AS require_mfa FROM core.roles ORDER BY active DESC, id'),
    db.all('SELECT id, username, full_name, active, COALESCE(must_change_password, 0) AS must_change_password, COALESCE(mfa_enabled, 0) AS mfa_enabled, mfa_enabled_at, access_until, created_at FROM core.users ORDER BY active DESC, LOWER(username)'),
    db.all('SELECT ur.user_id, r.name AS role_name, r.label AS role_label, r.active AS role_active, COALESCE(r.require_mfa, 0) AS require_mfa FROM core.user_roles ur JOIN core.roles r ON r.id = ur.role_id ORDER BY r.id'),
    db.all(`
      SELECT user_id, COUNT(*)::int AS cnt, MAX(COALESCE(CAST(last_seen_at AS TEXT), CAST(created_at AS TEXT))) AS last_seen
        FROM core.sessions
       WHERE (CASE WHEN CAST(expires_at AS TEXT) ~ '(Z|[+-][0-9]{2}(:?[0-9]{2})?)$'
                   THEN CAST(expires_at AS TIMESTAMPTZ)
                   ELSE CAST(expires_at AS TIMESTAMP) AT TIME ZONE 'UTC' END) > CURRENT_TIMESTAMP
       GROUP BY user_id
    `).catch(() => []),
    db.all(`
      SELECT user_id, COUNT(*)::int AS cnt, MAX(CAST(created_at AS TEXT)) AS last_at
        FROM core.audit_log
       WHERE user_id IS NOT NULL
       GROUP BY user_id
    `).catch(() => []),
  ]);

  const rolesByUser = new Map();
  for (const row of userRoleRows) {
    const uid = Number(row.user_id);
    if (!rolesByUser.has(uid)) rolesByUser.set(uid, []);
    rolesByUser.get(uid).push(row);
  }
  const sessMap = new Map(sessRows.map((s) => [Number(s.user_id), { count: Number(s.cnt || 0), lastSeen: s.last_seen || null }]));
  const auditMap = new Map(auditRows.map((a) => [Number(a.user_id), { count: Number(a.cnt || 0), lastAt: a.last_at || null }]));

  const seedSet = new Set(DEFAULT_SEED_USERNAMES);
  const privSet = new Set(PRIVILEGED_ROLES);
  const roleStats = new Map();
  for (const r of rawRoles) roleStats.set(r.name, { active_holders: 0, mfa_enrolled_holders: 0 });

  const users = rawUsers.map((u) => {
    const uid = Number(u.id);
    const rRows = rolesByUser.get(uid) || [];
    const roleNames = rRows.map((r) => r.role_name);
    const active = toBool(u.active);
    const mfaEnabled = Number(u.mfa_enabled) > 0;
    const isPrivileged = roleNames.some((n) => privSet.has(n));
    const mfaRequiredByRole = rRows.some((r) => toBool(r.role_active) && Number(r.require_mfa) > 0);
    const mustChangePassword = Number(u.must_change_password) > 0;
    const isDefaultSeed = seedSet.has(String(u.username || '').toLowerCase());
    const sess = sessMap.get(uid) || { count: 0, lastSeen: null };
    const aud = auditMap.get(uid) || { count: 0, lastAt: null };
    const isDormant = active && aud.count === 0 && sess.count === 0;
    const isExpiredAccess = Boolean(u.access_until && String(u.access_until).slice(0, 10) < today);
    const lastActivityAt = sess.lastSeen && aud.lastAt
      ? (sess.lastSeen > aud.lastAt ? sess.lastSeen : aud.lastAt)
      : (sess.lastSeen || aud.lastAt || null);

    if (active) {
      for (const rn of roleNames) {
        const st = roleStats.get(rn);
        if (st) {
          st.active_holders += 1;
          if (mfaEnabled) st.mfa_enrolled_holders += 1;
        }
      }
    }

    const canManage = Boolean(actor && Number(actor.id) !== uid && (access.isAdmin(actor) || !roleNames.includes('admin')));

    return {
      id: uid,
      username: u.username,
      full_name: u.full_name || '',
      active,
      roles: roleNames,
      role_labels: rRows.map((r) => r.role_label || r.role_name),
      is_privileged: isPrivileged,
      mfa_enabled: mfaEnabled,
      mfa_enabled_at: asTime(u.mfa_enabled_at),
      mfa_required_by_role: mfaRequiredByRole,
      must_change_password: mustChangePassword,
      is_default_seed: isDefaultSeed,
      is_dormant: isDormant,
      access_until: u.access_until || null,
      is_expired_access: isExpiredAccess,
      active_sessions: sess.count,
      audit_count: aud.count,
      last_activity_at: lastActivityAt,
      created_at: asTime(u.created_at),
      can_deactivate: active && canManage && !roleNames.includes('admin'),
    };
  });

  const roles = rawRoles.map((r) => {
    const st = roleStats.get(r.name) || { active_holders: 0, mfa_enrolled_holders: 0 };
    return {
      id: Number(r.id),
      name: r.name,
      label: r.label || r.name,
      description: r.description || '',
      is_system: toBool(r.is_system),
      active: toBool(r.active),
      is_privileged: privSet.has(r.name),
      require_mfa: Number(r.require_mfa) > 0,
      active_holders: st.active_holders,
      mfa_enrolled_holders: st.mfa_enrolled_holders,
    };
  });

  const activeUsers = users.filter((u) => u.active);
  const privActiveUsers = activeUsers.filter((u) => u.is_privileged);
  const privRolesPresent = roles.filter((r) => r.active && r.is_privileged);
  const activeAdmins = activeUsers.filter((u) => u.roles.includes('admin')).length;
  const actorRow = actor && actor.id ? users.find((u) => u.id === Number(actor.id)) : null;

  const summary = {
    total_users: users.length,
    active_users: activeUsers.length,
    inactive_users: users.length - activeUsers.length,
    active_admins: activeAdmins,
    mfa_enrolled_users: activeUsers.filter((u) => u.mfa_enabled).length,
    mfa_enrolled_pct: activeUsers.length
      ? Math.round((activeUsers.filter((u) => u.mfa_enabled).length / activeUsers.length) * 100)
      : 0,
    privileged_active_users: privActiveUsers.length,
    privileged_mfa_enrolled: privActiveUsers.filter((u) => u.mfa_enabled).length,
    privileged_roles_enforced: privRolesPresent.filter((r) => r.require_mfa).length,
    privileged_roles_total: privRolesPresent.length,
    must_change_password_count: activeUsers.filter((u) => u.must_change_password).length,
    dormant_accounts_count: activeUsers.filter((u) => u.is_dormant).length,
    default_seed_active_count: activeUsers.filter((u) => u.is_default_seed).length,
    expired_access_count: activeUsers.filter((u) => u.is_expired_access).length,
    active_sessions_total: activeUsers.reduce((sum, u) => sum + u.active_sessions, 0),
    actor_mfa_enabled: Boolean(actorRow && actorRow.mfa_enabled),
  };

  const backupInfo = buildPgBackupSummary(backupDir);
  const checks = buildSecurityChecks({ summary, backupInfo });

  return {
    generated_at: new Date().toISOString(),
    privileged_roles: PRIVILEGED_ROLES,
    summary,
    roles,
    users,
    backup: { ...backupInfo, has_users: users.length > 0 },
    runtime: {
      node_version: process.version,
      node_env: process.env.NODE_ENV || 'production',
      host: config.host,
      port: config.port,
      db_file: 'postgresql',
      multidb: false,
    },
    checks,
  };
}

async function setRolesMfaPolicyPg(actor, roleNames, requireMfa, { confirmSelfUnenrolled = false } = {}, db = coreDb()) {
  if (!Array.isArray(roleNames) || roleNames.length === 0) {
    throw fail(400, 'Select at least one role to update two-factor policy.');
  }
  const uniqueRoles = [...new Set(roleNames.map((r) => String(r || '').trim()).filter(Boolean))];
  if (!uniqueRoles.length) throw fail(400, 'Select at least one valid role.');

  const on = Boolean(requireMfa);
  if (!on && !access.isAdmin(actor)) {
    throw fail(403, 'Only an admin may disable two-factor sign-in on a role.');
  }
  if (uniqueRoles.includes('admin') && !access.isAdmin(actor)) {
    throw fail(403, 'Only an admin may change two-factor policy on the admin role.');
  }

  const existing = [];
  for (const name of uniqueRoles) {
    const row = await db.get('SELECT id, name, label, COALESCE(require_mfa, 0) AS require_mfa FROM core.roles WHERE name = ?', [name]);
    if (!row) throw fail(404, `Role "${name}" not found.`);
    existing.push(row);
  }

  if (on && actor && actor.id) {
    const actorRoles = new Set(Array.isArray(actor.roles) ? actor.roles : []);
    if (!actorRoles.size) {
      const rRows = await db.all(
        'SELECT r.name FROM core.user_roles ur JOIN core.roles r ON r.id = ur.role_id WHERE ur.user_id = ?',
        [Number(actor.id)]
      );
      for (const rr of rRows) actorRoles.add(rr.name);
    }
    const affectedSelfRoles = uniqueRoles.filter((rn) => actorRoles.has(rn));
    const selfRow = await db.get('SELECT COALESCE(mfa_enabled, 0) AS mfa_enabled FROM core.users WHERE id = ?', [Number(actor.id)]);
    const selfMfaOn = Boolean(selfRow && Number(selfRow.mfa_enabled) > 0);
    if (affectedSelfRoles.length > 0 && !selfMfaOn && !confirmSelfUnenrolled) {
      throw fail(
        409,
        `Your own account holds ${affectedSelfRoles.join(', ')} and does not have 2FA enrolled yet. Confirm to enforce 2FA now (you will be prompted to scan your authenticator app on next sign-in).`,
        {
          requires_self_mfa_confirm: true,
          affected_self_roles: affectedSelfRoles,
        }
      );
    }
  }

  const before = existing.map((r) => ({ name: r.name, require_mfa: Number(r.require_mfa) > 0 }));
  const targetVal = on ? 1 : 0;

  await db.withTransaction(async (tx) => {
    for (const r of existing) {
      await tx.run('UPDATE core.roles SET require_mfa = ? WHERE id = ?', [targetVal, r.id]);
    }
    await access.recordAudit({
      userId: actor && actor.id ? actor.id : null,
      entity: 'security_mfa_policy',
      action: on ? 'enforce' : 'relax',
      before,
      after: existing.map((r) => ({ name: r.name, label: r.label || r.name, require_mfa: on })),
    }, tx);
  });

  const updated = existing.map((r) => ({ name: r.name, label: r.label || r.name, require_mfa: on }));
  return {
    ok: true,
    require_mfa: on,
    updated,
    posture: await getSecurityPosturePg(actor, db),
  };
}

async function bulkDeactivateUsersPg(actor, userIds, reason, db = coreDb()) {
  if (!Array.isArray(userIds) || userIds.length === 0) {
    throw fail(400, 'Select at least one user account to deactivate.');
  }
  const cleanReason = String(reason || '').trim();
  if (cleanReason.length < 3) {
    throw fail(400, 'Provide a short audit reason (at least 3 characters).');
  }
  const uniqueIds = [...new Set(userIds.map((v) => Number(v)).filter((n) => Number.isInteger(n) && n > 0))];
  if (!uniqueIds.length) throw fail(400, 'No valid user IDs supplied.');

  const deactivated = [];
  const skipped = [];

  await db.withTransaction(async (tx) => {
    const actorIsAdmin = access.isAdmin(actor);

    for (const uid of uniqueIds) {
      const target = await tx.get('SELECT id, username, full_name, active FROM core.users WHERE id = ?', [uid]);
      if (!target) throw fail(404, `User #${uid} not found.`);
      if (!toBool(target.active)) {
        skipped.push({ id: Number(target.id), username: target.username, reason: 'already_inactive' });
        continue;
      }

      if (actor && Number(actor.id) === uid) {
        throw fail(403, 'You cannot deactivate your own account.');
      }

      const targetRoleRows = await tx.all(
        'SELECT r.name FROM core.user_roles ur JOIN core.roles r ON r.id = ur.role_id WHERE ur.user_id = ?',
        [uid]
      );
      const targetRoles = targetRoleRows.map((r) => r.name);
      const targetIsAdmin = targetRoles.includes('admin');

      if (targetIsAdmin && !actorIsAdmin) {
        throw fail(403, 'Only an admin may deactivate an admin account.');
      }

      if (targetIsAdmin) {
        const remainingAdmins = await tx.get(
          `SELECT COUNT(DISTINCT u.id)::int AS c
             FROM core.users u
             JOIN core.user_roles ur ON ur.user_id = u.id
             JOIN core.roles r ON r.id = ur.role_id
            WHERE u.active = TRUE AND r.name = 'admin' AND u.id != ?`,
          [uid]
        );
        if (!remainingAdmins || Number(remainingAdmins.c) < 1) {
          throw fail(400, 'At least one active admin account must remain.');
        }
      }

      await tx.run('UPDATE core.users SET active = FALSE WHERE id = ?', [uid]);
      const rev = await tx.run('DELETE FROM core.sessions WHERE user_id = ?', [uid]);

      deactivated.push({
        id: Number(target.id),
        username: target.username,
        full_name: target.full_name || '',
        sessions_revoked: Number(rev?.changes || 0),
      });

      await access.recordAudit({
        userId: actor && actor.id ? actor.id : null,
        entity: 'user',
        entityId: Number(target.id),
        action: 'deactivate_security_audit',
        before: { username: target.username, active: true },
        after: { username: target.username, active: false },
        reason: cleanReason,
      }, tx);
    }
  });

  return {
    ok: true,
    deactivated,
    skipped,
    posture: await getSecurityPosturePg(actor, db),
  };
}

/**
 * Real PostgreSQL backup snapshot & integrity verification:
 *  - Attempts a live pg_dump custom-format snapshot + pg_restore --list TOC verification
 *    when pg_dump/pg_restore are installed on the host.
 *  - Otherwise verifies the newest existing PostgreSQL backup file in config.backupDir
 *    (validating PGDMP header / non-empty SQL structure).
 *  - Never fakes verified:true if no snapshot exists or verification fails (throws 503).
 */
async function runVerifiedPgBackup(actor = null, db = coreDb(), { backupDir = config.backupDir, databaseUrl = config.databaseUrl, execFileFn = execFileAsync } = {}) {
  const countsRow = await db.get(`
    SELECT (SELECT COUNT(*)::int FROM core.users) AS users_count,
           (SELECT COUNT(*)::int FROM information_schema.tables
             WHERE table_schema IN ('core', 'cw', 'mtr', 'hydraulic', 'public')
               AND table_type = 'BASE TABLE') AS tables_count
  `);
  const usersCount = Number(countsRow?.users_count || 0);
  const tablesCount = Number(countsRow?.tables_count || 0);

  let snapshotPath = null;
  let method = null;
  let dumpError = null;

  if (databaseUrl && backupDir) {
    try {
      fs.mkdirSync(backupDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const outPath = path.join(backupDir, `workshopone-pg-${stamp}.dump`);
      await execFileFn('pg_dump', ['--format=custom', '--no-owner', '--no-privileges', `--file=${outPath}`, databaseUrl]);
      const { stdout: toc } = await execFileFn('pg_restore', ['--list', outPath]);
      if (!toc || !/TABLE DATA|SCHEMA/i.test(toc)) {
        throw fail(500, 'pg_restore --list returned an empty or invalid table of contents');
      }
      snapshotPath = outPath;
      method = 'pg_dump_custom_verified';
      const st = fs.statSync(outPath);
      backupStatus.write('snapshot', { ok: true, snapshot: path.basename(outPath), bytes: st.size, client: 'postgres' }, backupDir);
    } catch (err) {
      dumpError = err;
    }
  }

  if (!snapshotPath) {
    const existing = listPgBackupFiles(backupDir).files[0];
    if (!existing) {
      const reason = dumpError && dumpError.code === 'ENOENT'
        ? 'pg_dump is not installed on this host and no PostgreSQL dump snapshot exists in the backup directory.'
        : `PostgreSQL backup verification failed: ${(dumpError && dumpError.message) || 'no snapshot found'}`;
      throw fail(503, reason);
    }
    const fd = fs.openSync(existing.full, 'r');
    const head = Buffer.alloc(64);
    try { fs.readSync(fd, head, 0, 64, 0); } finally { fs.closeSync(fd); }
    const isPgCustom = head.subarray(0, 5).toString('ascii') === 'PGDMP';
    const isGzip = head[0] === 0x1f && head[1] === 0x8b;
    const isSqlText = /PostgreSQL|CREATE |SET |BEGIN|--/i.test(head.toString('utf8'));
    if (!isPgCustom && !isGzip && !isSqlText) {
      throw fail(500, `Snapshot ${existing.name} does not have a valid PostgreSQL dump header.`);
    }
    if (isPgCustom) {
      try {
        const { stdout: toc } = await execFileFn('pg_restore', ['--list', existing.full]);
        if (!toc || !/TABLE|SCHEMA/i.test(toc)) throw new Error('Empty pg_restore TOC');
        method = 'existing_pg_dump_toc_verified';
      } catch (err) {
        if (err && err.code !== 'ENOENT') throw fail(500, `pg_restore verification failed for ${existing.name}: ${err.message}`);
        method = 'existing_pg_dump_header_verified';
      }
    } else {
      method = isGzip ? 'existing_gzip_dump_header_verified' : 'existing_sql_dump_header_verified';
    }
    snapshotPath = existing.full;
  }

  const stat = fs.statSync(snapshotPath);
  const verdict = {
    ok: true,
    client: 'postgres',
    method,
    snapshot: path.basename(snapshotPath),
    tables: tablesCount,
    users: usersCount,
    bytes: stat.size,
    integrity: 'ok',
    verified_at: new Date().toISOString(),
  };
  backupStatus.write('verify', verdict, backupDir);
  await access.recordAudit({
    userId: actor && actor.id ? actor.id : null,
    entity: 'system_backup',
    action: 'verified_snapshot',
    after: verdict,
  }, db).catch(() => {});

  return {
    ok: true,
    mode: 'postgres',
    verified: true,
    snapshot: verdict.snapshot,
    verify: verdict,
    backup: buildPgBackupSummary(backupDir),
  };
}

function prunePgBackups(backupDir = config.backupDir, keep = 10) {
  const safeKeep = Math.max(3, Number(keep) || 10);
  const { files } = listPgBackupFiles(backupDir);
  const toRemove = files.slice(safeKeep);
  const removedFiles = [];
  for (const f of toRemove) {
    try {
      fs.unlinkSync(f.full);
      removedFiles.push(f.name);
    } catch (_) {}
  }
  return {
    mode: 'postgres',
    keep: safeKeep,
    total_before: files.length,
    kept: Math.min(files.length, safeKeep),
    removed: removedFiles.length,
    removed_files: removedFiles,
    total_after: files.length - removedFiles.length,
  };
}

module.exports = {
  PRIVILEGED_ROLES,
  DEFAULT_SEED_USERNAMES,
  DEFAULT_VERIFY_MAX_AGE_HOURS,
  resolveVerifyMaxAgeHours,
  getSecurityPosturePg,
  setRolesMfaPolicyPg,
  bulkDeactivateUsersPg,
  runVerifiedPgBackup,
  buildPgBackupSummary,
  listPgBackupFiles,
  prunePgBackups,
};
