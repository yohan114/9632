'use strict';

const crypto = require('node:crypto');
const { coreDb } = require('../runtime');
const config = require('../../config');
const emitter = require('../../lib/emitter');
const capabilities = require('../../lib/capabilities');
const permissions = require('../../lib/permissions');
const totp = require('../../lib/totp');
const box = require('../../lib/secretbox');

const CHALLENGE_ATTEMPTS = 5;
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const marks = (values) => values.map(() => '?').join(', ');
const toDbTime = (ms = Date.now()) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };

// Keep the JSON types and UTC timestamp format used by the SQLite API.
function normalizeRow(row) {
  if (!row) return row;
  return Object.fromEntries(Object.entries(row).map(([key, value]) => {
    if (value instanceof Date) return [key, toDbTime(value.getTime())];
    if (typeof value === 'boolean') return [key, Number(value)];
    if (typeof value === 'string' && /^(id|.*_id|approval_limit|mfa_enabled|mfa_verified|mfa_last_step|must_change_password|require_mfa|hide_stock|attempts|max_amount)$/.test(key) && key !== 'bulk_tank_id') {
      return [key, Number(value)];
    }
    return [key, value];
  }));
}

async function createUser({ username, password, fullName = null, roles = [], workshopId = null, mustChangePassword = false }) {
  const { hashPassword } = require('../../lib/auth');
  const db = coreDb();
  const id = await db.withTransaction(async (tx) => {
    const result = await tx.run(`INSERT INTO core.users (username, password_hash, full_name, active, must_change_password, workshop_id)
      VALUES (?, ?, ?, TRUE, ?, ?)`, [username, hashPassword(password), fullName, Number(Boolean(mustChangePassword)), workshopId], { returning: 'id' });
    const userId = Number(result.lastInsertRowid);
    for (const name of roles) {
      await tx.run(`INSERT INTO core.user_roles (user_id, role_id)
        SELECT ?, id FROM core.roles WHERE name = ? ON CONFLICT (user_id, role_id) DO NOTHING`, [userId, name]);
    }
    return userId;
  });
  const created = await userById(id, db);
  return { ...created, roles: await rolesForUser(id) };
}

async function userByUsername(username) {
  return normalizeRow(await coreDb().get('SELECT * FROM core.users WHERE username = ? AND active = TRUE', [username]));
}
async function userById(id, db = coreDb()) {
  return normalizeRow(await db.get('SELECT * FROM core.users WHERE id = ?', [id]));
}
async function rolesForUser(id, db = coreDb()) {
  return (await db.all(`SELECT r.name FROM core.roles r JOIN core.user_roles ur ON ur.role_id = r.id
    WHERE ur.user_id = ? AND COALESCE(r.active, TRUE) ORDER BY r.id`, [id])).map((row) => row.name);
}

const DELEGATABLE = () => require('../../lib/stand_in').DELEGATABLE_CAPS;
async function grantsFor(user, db) {
  const roles = user.roles || [];
  const today = toDbTime().slice(0, 10);
  const [roleCaps, roleLevels, overrides, levels, granters] = await Promise.all([
    roles.length
      ? db.all(`SELECT DISTINCT capability FROM core.role_capabilities WHERE granted = TRUE AND role IN (${marks(roles)})`, roles)
      : Promise.resolve([]),
    roles.length
      ? db.all(`SELECT module, level FROM core.role_permissions WHERE role IN (${marks(roles)})`, roles)
      : Promise.resolve([]),
    user.id
      ? db.all('SELECT capability, granted FROM core.user_capabilities WHERE user_id = ?', [user.id])
      : Promise.resolve([]),
    user.id
      ? db.all('SELECT section, level FROM core.user_permissions WHERE user_id = ?', [user.id])
      : Promise.resolve([]),
    (!permissions.isAccessExpired(user) && user.id && !user.skipDelegations)
      ? db.all(`SELECT DISTINCT u.id, u.access_until FROM core.stand_in_delegations d
          JOIN core.users u ON u.id = d.granter_id AND u.active = TRUE
          WHERE d.stand_in_id = ? AND d.active = TRUE AND d.revoked_at IS NULL AND d.start_date <= ? AND d.end_date >= ?`, [user.id, today, today])
        .catch((err) => {
          if (/no such table|does not exist/i.test(String(err && err.message))) return [];
          throw err;
        })
      : Promise.resolve([]),
  ]);
  const base = Object.fromEntries(permissions.MODULE_KEYS.map((module) => [module, 'none']));
  for (const { module, level } of roleLevels) {
    if (permissions.rank(level) > permissions.rank(base[module])) base[module] = level;
  }
  const expired = permissions.isAccessExpired(user);
  if (expired && !overrides.some((row) => row.granted) && !levels.some((row) => permissions.rank(row.level) > permissions.rank(base[row.section]))) {
    return { caps: [], permissions: Object.fromEntries(permissions.MODULE_KEYS.map((module) => [module, 'none'])) };
  }
  const caps = new Set(roleCaps.map((row) => row.capability).filter(capabilities.isCapability));
  for (const { capability, granted } of overrides) {
    if (!capabilities.isCapability(capability)) continue;
    if (!granted) caps.delete(capability);
    else if (!expired) caps.add(capability);
  }
  const personal = new Set();
  for (const { section, level } of levels) {
    if (section in base && permissions.LEVELS.includes(level) && (!expired || permissions.rank(level) < permissions.rank(base[section]))) {
      base[section] = level;
      personal.add(section);
    }
  }
  if (!expired && granters.length) {
    const granterGrants = await Promise.all(granters.map(async (granter) =>
      getUserAccess({ ...granter, roles: await rolesForUser(granter.id, db), skipDelegations: true }, { includeContext: false, db })
    ));
    for (const grants of granterGrants) {
      for (const cap of grants.caps) {
        if (!DELEGATABLE().has(cap)) continue;
        caps.add(cap);
        const def = capabilities.get(cap);
        for (const key of [def.section, def.module, def.needs]) {
          if (key in base && !personal.has(key) && permissions.rank(base[key]) < permissions.rank('add')) base[key] = 'add';
        }
      }
    }
  }
  return { caps: [...caps].sort(), permissions: base };
}

async function requiredByRoles(roles) {
  if (!roles.length) return false;
  return Boolean(await coreDb().get(`SELECT 1 FROM core.roles WHERE require_mfa = 1 AND COALESCE(active, TRUE)
    AND name IN (${marks(roles)}) LIMIT 1`, roles));
}
async function listUserStores(user, db = coreDb()) {
  if (!user || !user.id) return [];
  const rows = await db.all(`
    SELECT a.store_location_id, a.can_view, a.can_request, a.can_issue, a.can_receive, a.can_dispatch, a.can_count,
           l.name AS store_name, l.code AS store_code, l.store_type, l.workshop_id, l.project_id,
           l.is_default, l.active AS store_active
      FROM core.store_location_access a
      JOIN core.store_locations l ON l.id = a.store_location_id
     WHERE a.user_id = ?
     ORDER BY l.id
  `, [user.id]).catch((err) => {
    if (/no such table|does not exist/i.test(String(err && err.message))) return [];
    throw err;
  });

  const normalized = rows.map((r) => {
    const n = normalizeRow(r);
    return {
      ...n,
      store_location_id: Number(n.store_location_id),
      workshop_id: n.workshop_id != null ? Number(n.workshop_id) : null,
      project_id: n.project_id != null ? Number(n.project_id) : null,
      is_default: Number(Boolean(n.is_default)),
      store_active: Number(n.store_active == null ? 1 : Boolean(n.store_active)),
      can_view: Number(Boolean(n.can_view)),
      can_request: Number(Boolean(n.can_request)),
      can_issue: Number(Boolean(n.can_issue)),
      can_receive: Number(Boolean(n.can_receive)),
      can_dispatch: Number(Boolean(n.can_dispatch)),
      can_count: Number(Boolean(n.can_count)),
    };
  });

  const explicitIds = new Set(normalized.map((s) => s.store_location_id));
  const activeStores = normalized.filter((s) => s.store_active === 1 && s.can_view === 1);

  // Co-located Central Workshop stores (1 = MAIN-STORES, 2 = MAIN-WORKSHOP):
  // Central users assigned to either central store (and not locked to a remote site store)
  // can access both co-located central stores, without overriding any explicit row or leaking
  // across SITE_WORKSHOP_STORE / SITE_STORE boundaries.
  const CENTRAL_TYPES = new Set(['MAIN_STORE', 'MAIN_WORKSHOP_STORE']);
  const hasCentral = activeStores.some((s) => (s.store_location_id === 1 || s.store_location_id === 2) && CENTRAL_TYPES.has(String(s.store_type || '').toUpperCase()));
  const hasSiteOnly = activeStores.some((s) => !CENTRAL_TYPES.has(String(s.store_type || '').toUpperCase()) || s.store_location_id > 2);
  if (hasCentral && !hasSiteOnly) {
    const missingCentral = [1, 2].filter((sid) => !explicitIds.has(sid));
    if (missingCentral.length) {
      const extras = await db.all(
        `SELECT id AS store_location_id, name AS store_name, code AS store_code, store_type,
                workshop_id, project_id, is_default, active AS store_active
           FROM core.store_locations
          WHERE id IN (${marks(missingCentral)})
            AND active = TRUE
            AND UPPER(COALESCE(store_type, '')) IN ('MAIN_STORE', 'MAIN_WORKSHOP_STORE')`,
        missingCentral
      ).catch(() => []);
      for (const extra of extras) {
        const n = normalizeRow(extra);
        activeStores.push({
          ...n,
          store_location_id: Number(n.store_location_id),
          workshop_id: n.workshop_id != null ? Number(n.workshop_id) : null,
          project_id: n.project_id != null ? Number(n.project_id) : null,
          is_default: Number(Boolean(n.is_default)),
          store_active: 1,
          can_view: 1,
          can_request: 1,
          can_issue: 1,
          can_receive: 1,
          can_dispatch: 1,
          can_count: 1,
        });
      }
    }
  }

  // Fallback when the user has zero explicit rows in store_location_access:
  // use explicit users.store_location_id or the workshop's primary store.
  if (!normalized.length && !activeStores.length) {
    let fallback = null;
    if (user.store_location_id) {
      fallback = await db.get(
        `SELECT id AS store_location_id, name AS store_name, code AS store_code, store_type,
                workshop_id, project_id, is_default, active AS store_active
           FROM core.store_locations WHERE id = ? AND active = TRUE`,
        [Number(user.store_location_id)]
      ).catch(() => null);
    }
    if (!fallback && user.workshop_id) {
      fallback = await db.get(
        `SELECT l.id AS store_location_id, l.name AS store_name, l.code AS store_code, l.store_type,
                l.workshop_id, l.project_id, l.is_default, l.active AS store_active
           FROM core.store_location_mappings m
           JOIN core.store_locations l ON l.id = m.store_location_id
          WHERE m.legacy_store_id = ? AND l.active = TRUE
          ORDER BY m.is_primary DESC, m.id LIMIT 1`,
        [Number(user.workshop_id)]
      ).catch(() => null) || await db.get(
        `SELECT id AS store_location_id, name AS store_name, code AS store_code, store_type,
                workshop_id, project_id, is_default, active AS store_active
           FROM core.store_locations WHERE workshop_id = ? AND active = TRUE
          ORDER BY is_default DESC, id LIMIT 1`,
        [Number(user.workshop_id)]
      ).catch(() => null);
    }
    if (fallback) {
      const n = normalizeRow(fallback);
      activeStores.push({
        ...n,
        store_location_id: Number(n.store_location_id),
        workshop_id: n.workshop_id != null ? Number(n.workshop_id) : null,
        project_id: n.project_id != null ? Number(n.project_id) : null,
        is_default: Number(Boolean(n.is_default)),
        store_active: 1,
        can_view: 1,
        can_request: 1,
        can_issue: 1,
        can_receive: 1,
        can_dispatch: 1,
        can_count: 1,
      });
    }
  }

  const roles = Array.isArray(user.roles) ? user.roles : [];
  const isMainKeeper = roles.includes('main_storekeeper');
  const preferredId = user.store_location_id ? Number(user.store_location_id) : null;
  const userWsId = user.workshop_id ? Number(user.workshop_id) : null;

  const rank = (s) => {
    if (preferredId && s.store_location_id === preferredId) return 0;
    if (isMainKeeper && s.store_type === 'MAIN_STORE') return 1;
    if (!isMainKeeper && userWsId && s.workshop_id === userWsId) return s.is_default ? 1 : 2;
    if (!isMainKeeper && s.store_type === 'SITE_STORE') return 3;
    if (s.is_default) return 4;
    if (s.store_type === 'MAIN_WORKSHOP_STORE') return 5;
    if (s.store_type === 'MAIN_STORE') return 6;
    return 7;
  };
  activeStores.sort((a, b) => rank(a) - rank(b) || a.store_location_id - b.store_location_id);
  return activeStores;
}

async function getUserAccess(user, { includeContext = true, db = coreDb() } = {}) {
  const roles = user.roles || [];
  const accessPromise = roles.includes('admin')
    ? Promise.resolve({
      caps: capabilities.CAP_KEYS.slice(),
      permissions: Object.fromEntries(permissions.MODULE_KEYS.map((module) => [module, 'full'])),
    })
    : grantsFor(user, db);
  if (!includeContext) return accessPromise;
  const [access, rows, mfaReq, storeLocations] = await Promise.all([
    accessPromise,
    db.all(`SELECT w.id FROM core.user_workshops uw JOIN core.workshops w ON w.id = uw.workshop_id
      WHERE uw.user_id = ? AND w.active = TRUE`, [user.id]).catch((err) => {
      if (/no such table|does not exist/i.test(String(err && err.message))) return [];
      throw err;
    }),
    !user.mfa_enabled ? requiredByRoles(roles) : Promise.resolve(false),
    listUserStores({ ...user, roles }, db),
  ]);
  const home = !rows.length && user.workshop_id
    ? await db.get('SELECT id FROM core.workshops WHERE id = ?', [user.workshop_id]).catch(() => null)
    : null;
  const primaryStoreId = storeLocations.length
    ? storeLocations[0].store_location_id
    : (user.store_location_id ? Number(user.store_location_id) : null);
  return {
    ...access,
    workshop_ids: rows.length ? rows.map(({ id }) => Number(id)) : home ? [Number(home.id)] : [],
    storeLocations,
    primaryStoreId,
    mfaSetupRequired: !user.mfa_enabled && Boolean(mfaReq),
  };
}

const time = (db, column) => db.client === 'postgres'
  ? `(CASE WHEN CAST(${column} AS TEXT) ~ '(Z|[+-][0-9]{2}(:?[0-9]{2})?)$' THEN CAST(${column} AS TIMESTAMPTZ) ELSE CAST(${column} AS TIMESTAMP) AT TIME ZONE 'UTC' END)`
  : `julianday(${column})`;
const currentTime = (db) => db.client === 'postgres' ? 'CURRENT_TIMESTAMP' : "julianday('now')";
async function createSession(userId, req, { mfaVerified = false } = {}) {
  const token = crypto.randomBytes(32).toString('hex');
  const expires = new Date(Date.now() + config.sessionTtlHours * 3600000).toISOString();
  await coreDb().run(`INSERT INTO core.sessions (user_id, token, expires_at, ip, user_agent, mfa_verified, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`, [userId, token, expires, req?.ip || req?.headers?.['x-forwarded-for'] || null,
    req?.headers?.['user-agent'] || null, Number(mfaVerified), toDbTime()]);
  return { token, expires };
}
async function sessionByToken(token) {
  const db = coreDb();
  const storeCol = db.client === 'postgres' ? ', u.store_location_id' : '';
  const row = normalizeRow(await db.get(`
    SELECT s.*, u.username, u.full_name, u.active, u.must_change_password, u.mfa_enabled,
           u.access_until, u.approval_limit, u.workshop_id, u.project_id, u.bulk_tank_id,
           u.hide_stock, u.fuel_role${storeCol}
      FROM core.sessions s
      JOIN core.users u ON u.id = s.user_id
     WHERE s.token = ? AND ${time(db, 's.expires_at')} > ${currentTime(db)}
  `, [token]));
  return row || null;
}
async function sessionById(id, userId) {
  return normalizeRow(await coreDb().get('SELECT id, token, ip, user_agent FROM core.sessions WHERE id = ? AND user_id = ?', [id, userId]));
}
async function touchSession(id, at) {
  return coreDb().run('UPDATE core.sessions SET last_seen_at = ? WHERE id = ? AND (last_seen_at IS NULL OR last_seen_at < ?)', [at, id, at]);
}
async function revokeSession(id) { return coreDb().run('DELETE FROM core.sessions WHERE id = ?', [id]); }
async function destroySession(token) {
  if (token) await coreDb().run('DELETE FROM core.sessions WHERE token = ?', [token]);
}
async function revokeSessions(userId, exceptToken = null, db = coreDb()) {
  const result = exceptToken
    ? await db.run('DELETE FROM core.sessions WHERE user_id = ? AND token <> ?', [userId, exceptToken])
    : await db.run('DELETE FROM core.sessions WHERE user_id = ?', [userId]);
  return result.changes;
}
async function listSessions(userId, token) {
  const db = coreDb();
  const { describeAgent } = require('../../lib/auth');
  const rows = await db.all(`SELECT id, token, created_at, last_seen_at, expires_at, ip, user_agent, mfa_verified FROM core.sessions
    WHERE user_id = ? AND ${time(db, 'expires_at')} > ${currentTime(db)}
    ORDER BY COALESCE(${time(db, 'last_seen_at')}, ${time(db, 'created_at')}) DESC, id DESC`, [userId]);
  return rows.map(normalizeRow).map((row) => ({ id: row.id, device: describeAgent(row.user_agent), ip: row.ip,
    signed_in_at: row.created_at, last_active_at: row.last_seen_at || row.created_at, expires_at: row.expires_at,
    second_factor: Boolean(row.mfa_verified), current: Boolean(token) && row.token === token }));
}

async function auditAsync({ userId = null, entity, entityId = null, action, before = null, after = null, reason = null, notify = true }, db = coreDb()) {
  const result = await db.run(`INSERT INTO core.audit_log (user_id, entity, entity_id, action, before_json, after_json, reason)
    VALUES (?, ?, ?, ?, ?, ?, ?)`, [userId, entity, entityId, action, before == null ? null : JSON.stringify(before),
    after == null ? null : JSON.stringify(after), reason], { returning: 'id' });
  if (notify) {
    try { emitter.notify(entity, action, { id: entityId, reason: reason || null, actor_id: userId || null,
      asset_id: after && after.asset_id, job_id: after && after.job_id }); } catch { /* advisory */ }
  }
  return Number(result.lastInsertRowid);
}

const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
async function recoveryCodesLeft(userId, db = coreDb()) {
  const row = await db.get('SELECT COUNT(*) AS n FROM core.mfa_recovery_codes WHERE user_id = ? AND used_at IS NULL', [userId]);
  return Number(row.n);
}
async function mfaStatus(userId, roles) {
  const enabled = Boolean((await userById(userId))?.mfa_enabled);
  const required = await requiredByRoles(roles);
  return { enabled, required, setupRequired: required && !enabled, recoveryCodesLeft: enabled ? await recoveryCodesLeft(userId) : 0 };
}
async function beginMfaSetup(userId, username) {
  const secret = totp.newSecret();
  const result = await coreDb().run('UPDATE core.users SET mfa_pending_secret = ? WHERE id = ? AND mfa_enabled = 0', [box.seal(secret), userId]);
  if (!result.changes) fail(409, 'Two-factor sign-in is already on. Turn it off first to set up a new phone.');
  return { secret, grouped: totp.grouped(secret), uri: totp.otpauthUri(secret, username) };
}
async function replaceRecoveryCodes(userId, tx) {
  const recovery = [];
  await tx.run('DELETE FROM core.mfa_recovery_codes WHERE user_id = ?', [userId]);
  for (let i = 0; i < 10; i++) {
    let raw = '';
    for (let j = 0; j < 10; j++) raw += RECOVERY_ALPHABET[crypto.randomInt(RECOVERY_ALPHABET.length)];
    recovery.push(`${raw.slice(0, 5)}-${raw.slice(5)}`);
    await tx.run('INSERT INTO core.mfa_recovery_codes (user_id, code_hash) VALUES (?, ?)', [userId, hash(raw)]);
  }
  return recovery;
}
const newRecoveryCodes = (id) => coreDb().withTransaction((tx) => replaceRecoveryCodes(id, tx));
async function enrollMfa(userId, code, token) {
  return coreDb().withTransaction(async (tx) => {
    const lock = tx.client === 'postgres' ? ' FOR UPDATE' : '';
    const user = normalizeRow(await tx.get(`SELECT mfa_enabled, mfa_pending_secret FROM core.users WHERE id = ?${lock}`, [userId]));
    if (!user) fail(404, 'User not found');
    if (user.mfa_enabled) fail(409, 'Two-factor sign-in is already on.');
    const secret = box.open(user.mfa_pending_secret);
    if (!secret) fail(400, 'Start the setup again — no setup is in progress.');
    const step = totp.verify(secret, code);
    if (step == null) fail(400, "That code does not match. Check the phone's clock is set automatically, and type the code shown now.");
    await tx.run(`UPDATE core.users SET mfa_enabled = 1, mfa_secret = ?, mfa_pending_secret = NULL, mfa_last_step = ?,
      mfa_enabled_at = ? WHERE id = ?`, [box.seal(secret), step, toDbTime(), userId]);
    const recoveryCodes = await replaceRecoveryCodes(userId, tx);
    if (token) await tx.run('UPDATE core.sessions SET mfa_verified = 1 WHERE token = ? AND user_id = ?', [token, userId]);
    return { recoveryCodes, otherSessionsEnded: await revokeSessions(userId, token, tx) };
  });
}
async function checkMfa(userId, code, { allowRecovery = true } = {}) {
  return coreDb().withTransaction(async (tx) => {
    const user = normalizeRow(await tx.get('SELECT mfa_enabled, mfa_secret, mfa_last_step FROM core.users WHERE id = ?', [userId]));
    if (!user?.mfa_enabled) return { ok: false };
    const input = String(code || '').trim();
    if (/^\d{6}$/.test(input.replace(/\s/g, ''))) {
      const secret = box.open(user.mfa_secret);
      if (!secret) return { ok: false, unreadable: true };
      const step = totp.verify(secret, input, { lastStep: user.mfa_last_step });
      if (step == null) return { ok: false };
      const result = await tx.run(`UPDATE core.users SET mfa_last_step = ? WHERE id = ? AND mfa_enabled = 1 AND mfa_secret = ?
        AND (mfa_last_step IS NULL OR mfa_last_step < ?)`, [step, userId, user.mfa_secret, step]);
      return result.changes ? { ok: true, method: 'totp' } : { ok: false };
    }
    const normalized = input.toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!allowRecovery || normalized.length !== 10) return { ok: false };
    const used = await tx.run(`UPDATE core.mfa_recovery_codes SET used_at = ? WHERE user_id = ? AND code_hash = ?
      AND used_at IS NULL`, [toDbTime(), userId, hash(normalized)]);
    return used.changes ? { ok: true, method: 'recovery', left: await recoveryCodesLeft(userId, tx) } : { ok: false };
  });
}
async function clearMfa(userId, db = coreDb()) {
  return db.withTransaction(async (tx) => {
    await tx.run(`UPDATE core.users SET mfa_enabled = 0, mfa_secret = NULL, mfa_pending_secret = NULL,
      mfa_last_step = NULL, mfa_enabled_at = NULL WHERE id = ?`, [userId]);
    await tx.run('DELETE FROM core.mfa_recovery_codes WHERE user_id = ?', [userId]);
  });
}
async function createChallenge(userId, ip) {
  const db = coreDb();
  const token = crypto.randomBytes(32).toString('hex');
  await db.run(`DELETE FROM core.auth_challenges WHERE ${time(db, 'expires_at')} <= ${currentTime(db)}`);
  await db.run('INSERT INTO core.auth_challenges (token, user_id, ip, expires_at) VALUES (?, ?, ?, ?)',
    [token, userId, ip || null, toDbTime(Date.now() + 5 * 60000)]);
  return token;
}
async function getChallenge(token) {
  const db = coreDb();
  return normalizeRow(await db.get(`SELECT * FROM core.auth_challenges WHERE token = ?
    AND ${time(db, 'expires_at')} > ${currentTime(db)} AND attempts < ?`, [token, CHALLENGE_ATTEMPTS]));
}
async function failChallenge(token) { await coreDb().run('UPDATE core.auth_challenges SET attempts = attempts + 1 WHERE token = ?', [token]); }
async function consumeChallenge(token) {
  const db = coreDb();
  return (await db.run(`DELETE FROM core.auth_challenges WHERE token = ? AND attempts < ?
    AND ${time(db, 'expires_at')} > ${currentTime(db)}`, [token, CHALLENGE_ATTEMPTS])).changes;
}

module.exports = { coreDb, normalizeRow, toDbTime, createUser, userByUsername, userById, rolesForUser, listUserStores, getUserAccess, auditAsync,
  createSession, sessionByToken, sessionById, touchSession, revokeSession, destroySession, revokeSessions, listSessions,
  beginMfaSetup, enrollMfa, checkMfa, clearMfa, requiredByRoles, mfaStatus, newRecoveryCodes,
  createChallenge, getChallenge, failChallenge, consumeChallenge, CHALLENGE_ATTEMPTS };
