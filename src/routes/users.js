'use strict';

const express = require('express');
const repo = require('../db/repos/authRepo');
const { coreDb } = repo;
const { requireAuth, requireCap, hashPassword } = require('../lib/auth');
const { asyncHandler, require_, toInt } = require('../lib/http');
const emitter = require('../lib/emitter');
const passwordPolicy = require('../lib/password_policy');
const permissions = require('../lib/permissions');
const capabilities = require('../lib/capabilities');
const sod = require('../lib/sod');

const isAdmin = (user) => Boolean(user?.roles?.includes('admin'));
const fail = (status, message) => { const e = new Error(message); e.status = status; throw e; };

async function hydratedActor(actor) {
  if (!actor || isAdmin(actor) || (Array.isArray(actor.caps) && actor.permissions)) return actor;
  const resolved = await repo.getUserAccess(actor, { includeContext: false });
  return {
    ...actor,
    caps: Array.isArray(actor.caps) ? actor.caps : resolved.caps,
    permissions: actor.permissions || resolved.permissions,
  };
}
const flag = (value) => Boolean(value);
const asNumber = (value) => value == null ? value : Number(value);
const storeFlags = ['can_view', 'can_receive', 'can_issue', 'can_dispatch', 'can_count', 'can_request'];
const storeOrder = `CASE sl.store_type
  WHEN 'MAIN_STORE' THEN 1
  WHEN 'MAIN_WORKSHOP_STORE' THEN 2
  WHEN 'SITE_STORE' THEN 3
  WHEN 'SITE_WORKSHOP_STORE' THEN 4
  ELSE 5 END, sl.name ASC`;

function normalizeUser(user) {
  for (const key of ['id', 'active', 'workshop_id', 'project_id', 'approval_limit', 'mfa_enabled']) {
    if (Object.hasOwn(user, key)) user[key] = asNumber(user[key]);
  }
  if (Object.hasOwn(user, 'hide_stock')) user.hide_stock = Boolean(Number(user.hide_stock));
  return user;
}

function notifySessionsEnded(userId, count) {
  if (count) emitter.emit('sessions_changed', { userId });
}

async function userStoreLocations(db, userId) {
  const rows = await db.all(`SELECT sla.*, sl.name AS store_name, sl.code AS store_code, sl.store_type,
    sl.workshop_id, sl.project_id, sl.active AS store_active
    FROM core.store_location_access sla JOIN core.store_locations sl ON sl.id = sla.store_location_id
    WHERE sla.user_id = ? ORDER BY ${storeOrder}`, [userId]);
  for (const row of rows) {
    for (const key of ['id', 'user_id', 'store_location_id', 'workshop_id', 'project_id', 'store_active', ...storeFlags]) {
      row[key] = asNumber(row[key]);
    }
  }
  return rows;
}

async function attachStoreLocations(db, user) {
  try {
    user.store_locations = await userStoreLocations(db, user.id);
  } catch (_) {
    user.store_locations = [];
  }
}

async function setStoreAccess(db, userId, storeId, perms, actor, { skipAudit = false } = {}) {
  if (!await db.get('SELECT id FROM core.store_locations WHERE id = ?', [storeId])) {
    fail(400, `Store location ID ${storeId} not found.`);
  }
  const values = storeFlags.map((key) => flag(key === 'can_view' && perms[key] === undefined ? true : perms[key]));
  await db.run(`INSERT INTO core.store_location_access (user_id, store_location_id, ${storeFlags.join(', ')})
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, store_location_id) DO UPDATE SET ${storeFlags.map((key) => `${key} = excluded.${key}`).join(', ')}`,
  [userId, storeId, ...values]);
  if (!skipAudit) await auditStoreAccess(actor, userId, storeId, 'grant_access', { perms });
}

async function revokeStoreAccess(db, userId, storeId, actor) {
  await db.run('DELETE FROM core.store_location_access WHERE user_id = ? AND store_location_id = ?', [userId, storeId]);
  await auditStoreAccess(actor, userId, storeId, 'revoke_access');
}

async function auditStoreAccess(actor, userId, storeLocationId, action, details = {}) {
  try {
    await repo.auditAsync({ userId: actor.id, entity: 'store_location_access', entityId: storeLocationId,
      action, after: { userId, storeLocationId, ...details } });
  } catch (_) { /* Store access auditing was best-effort. */ }
}

// A password an admin types is a TEMPORARY one: the admin knows it, and so may whoever it was
// passed to on paper or over the phone. So it must still meet the rules (it is live until first
// use), and the account must replace it at first sign-in.
function checkAdminPassword(pw, username) {
  const why = passwordPolicy.problem(pw, { username });
  if (why) { const e = new Error(why); e.status = 400; throw e; }
}

const router = express.Router();

async function userWithRoles(db, id) {
  const u = await db.get(`SELECT id, username, full_name, active, created_at, workshop_id, store_location_id,
    access_until, approval_limit, project_id, bulk_tank_id, COALESCE(hide_stock, 0) AS hide_stock, fuel_role
    FROM core.users WHERE id = ?`, [id]);
  if (!u) return null;
  normalizeUser(u);
  if (Object.hasOwn(u, 'store_location_id')) u.store_location_id = asNumber(u.store_location_id);
  u.roles = await repo.rolesForUser(id);
  Object.assign(u, await repo.getUserAccess(u));
  await attachStoreLocations(db, u);
  return u;
}

// The roles being handed out must exist and be in use.
async function checkedRoleNames(db, roleNames) {
  if (roleNames == null) return [];
  if (!Array.isArray(roleNames)) fail(400, 'roles must be a list');
  const names = [...new Set(roleNames.map(String))];
  for (const name of names) {
    const role = await db.get('SELECT active FROM core.roles WHERE name = ?', [name]);
    if (!role) fail(400, `No role "${name}"`);
    if (role.active != null && !Number(role.active)) fail(400, `The role "${name}" is retired`);
  }
  return names;
}

async function setRoles(db, userId, roleNames) {
  await db.run('DELETE FROM core.user_roles WHERE user_id = ?', [userId]);
  for (const name of roleNames) {
    await db.run(`INSERT INTO core.user_roles (user_id, role_id)
      SELECT ?, id FROM core.roles WHERE name = ? ON CONFLICT (user_id, role_id) DO NOTHING`, [userId, name]);
  }
}

async function assignedRoles(db, userId) {
  const rows = await db.all(`SELECT r.name FROM core.user_roles ur JOIN core.roles r ON r.id = ur.role_id
    WHERE ur.user_id = ?`, [userId]);
  return rows.map(({ name }) => name);
}

async function roleCaps(db, roles) {
  if (!roles.length) return [];
  const rows = await db.all(`SELECT DISTINCT capability FROM core.role_capabilities
    WHERE granted = TRUE AND role IN (${roles.map(() => '?').join(', ')})`, roles);
  return rows.map(({ capability }) => capability).filter(capabilities.isCapability);
}

async function assertCanAssignRoles(db, rawActor, roleNames) {
  const actor = await hydratedActor(rawActor);
  if (isAdmin(actor)) return;
  if (roleNames.includes('admin')) fail(403, 'Only an admin can give the admin role.');
  const mine = new Set(actor.caps || []);
  for (const role of roleNames) {
    const missing = (await roleCaps(db, [role])).filter((cap) => !mine.has(cap));
    if (missing.length) {
      fail(403, `You cannot give the role "${role}": it has permissions you do not hold (${missing.length}).`);
    }
    const levels = await db.all('SELECT module, level FROM core.role_permissions WHERE role = ?', [role]);
    for (const { module, level } of levels) {
      if (permissions.MODULE_KEYS.includes(module) && permissions.rank(level) > permissions.rank(actor.permissions?.[module])) {
        fail(403, `You cannot give the role "${role}": it has more ${module} clearance than you (${level}).`);
      }
    }
  }
}

// Include retired role memberships here, as the synchronous account guard does. In particular,
// an inactive admin account is still off limits to a non-admin performing a password reset.
async function assertCanManageUser(db, rawActor, id, roles) {
  const actor = await hydratedActor(rawActor);
  if (isAdmin(actor)) return;
  const targetRoles = roles || await assignedRoles(db, id);
  if (targetRoles.includes('admin')) fail(403, 'Only an admin can change an admin account.');
  try {
    await assertCanAssignRoles(db, actor, targetRoles);
    const target = await db.get('SELECT access_until FROM core.users WHERE id = ?', [id]);
    const { caps } = await repo.getUserAccess({ id, roles: targetRoles, access_until: target?.access_until, skipDelegations: true });
    const mine = new Set(actor.caps);
    if (caps.some((cap) => !mine.has(cap))) fail(403, 'Target holds capabilities outside your own');
  } catch (_) {
    fail(403, 'You can only change accounts whose access is within your own. Ask an admin.');
  }
}

async function assertKeepsAnAdmin(db, userId) {
  // Serialize checks that can remove an active admin.
  await db.get("SELECT id FROM core.roles WHERE name = 'admin' FOR UPDATE");
  const admins = await db.all(`SELECT u.id FROM core.users u
    JOIN core.user_roles ur ON ur.user_id = u.id JOIN core.roles r ON r.id = ur.role_id
    WHERE r.name = 'admin' AND u.active = TRUE`);
  if (admins.length === 1 && Number(admins[0].id) === userId) {
    fail(409, 'This is the only active admin. Make another account an admin first — otherwise nobody could manage the system without logging in to the server.');
  }
}

async function activeWorkshop(db, id) {
  const workshopId = Number(id);
  if (!Number.isSafeInteger(workshopId)) fail(400, 'No such workshop');
  const workshop = await db.get('SELECT id, name, active FROM core.workshops WHERE id = ?', [workshopId]);
  if (!workshop) fail(400, 'No such workshop');
  if (!workshop.active) fail(400, `${workshop.name} is retired`);
  return Number(workshop.id);
}

async function userOverrides(db, userId, sections, caps, updatedBy = null) {
  const given = (value) => value != null && value !== '';
  for (const [section, level] of Object.entries(sections)) {
    if (!given(level)) continue;
    if (!permissions.MODULE_KEYS.includes(section)) fail(400, `Unknown section ${section}`);
    await db.run(`INSERT INTO core.user_permissions (user_id, section, level, updated_by) VALUES (?, ?, ?, ?)
      ON CONFLICT (user_id, section) DO UPDATE SET level = excluded.level, updated_by = excluded.updated_by, updated_at = ${db.now()}`,
    [userId, section, level, updatedBy]);
  }
  for (const [capability, granted] of Object.entries(caps)) {
    if (!given(granted)) continue;
    if (!capabilities.isCapability(capability)) fail(400, `Unknown permission: ${capability}`);
    await db.run(`INSERT INTO core.user_capabilities (user_id, capability, granted, updated_by) VALUES (?, ?, ?, ?)
      ON CONFLICT (user_id, capability) DO UPDATE SET granted = excluded.granted, updated_by = excluded.updated_by, updated_at = ${db.now()}`,
    [userId, capability, flag(granted), updatedBy]);
  }
}

// Any signed-in user can read the role list (to populate pickers). Retired roles are not offered.
router.get('/roles', requireAuth, asyncHandler(async (_req, res) => {
  const rows = await coreDb().all('SELECT id, name, label, description FROM core.roles WHERE COALESCE(active, TRUE) = TRUE ORDER BY id');
  res.json(rows.map((row) => ({ ...row, id: Number(row.id) })));
}));

router.get('/', requireCap('users.manage'), asyncHandler(async (_req, res) => {
  const db = coreDb();
  const [users, roleRows, storeRows] = await Promise.all([
    db.all(`SELECT id, username, full_name, active, created_at, mfa_enabled, workshop_id,
      access_until, project_id, bulk_tank_id, COALESCE(hide_stock, 0) AS hide_stock, fuel_role
      FROM core.users ORDER BY username`),
    db.all(`SELECT ur.user_id, r.name FROM core.user_roles ur
      JOIN core.roles r ON r.id = ur.role_id
      WHERE COALESCE(r.active, TRUE) = TRUE ORDER BY r.id`),
    db.all(`SELECT sla.*, sl.name AS store_name, sl.code AS store_code, sl.store_type,
      sl.workshop_id, sl.project_id, sl.active AS store_active
      FROM core.store_location_access sla JOIN core.store_locations sl ON sl.id = sla.store_location_id
      ORDER BY ${storeOrder}`).catch(() => []),
  ]);
  const rolesByUser = new Map();
  for (const r of roleRows) {
    const uid = Number(r.user_id);
    if (!rolesByUser.has(uid)) rolesByUser.set(uid, []);
    rolesByUser.get(uid).push(r.name);
  }
  const storesByUser = new Map();
  for (const row of storeRows) {
    for (const key of ['id', 'user_id', 'store_location_id', 'workshop_id', 'project_id', 'store_active', ...storeFlags]) {
      row[key] = asNumber(row[key]);
    }
    const uid = Number(row.user_id);
    if (!storesByUser.has(uid)) storesByUser.set(uid, []);
    storesByUser.get(uid).push(row);
  }
  for (const u of users) {
    normalizeUser(u);
    u.roles = rolesByUser.get(u.id) || [];
    u.store_locations = storesByUser.get(u.id) || [];
  }
  res.json(users);
}));

router.post('/', requireCap('users.manage'), asyncHandler(async (req, res) => {
  const db = coreDb();
  const b = req.body;
  require_(b, ['username', 'password']);
  if (await db.get('SELECT id FROM core.users WHERE username = ?', [b.username])) return res.status(409).json({ error: 'Username exists' });
  checkAdminPassword(b.password, b.username);
  const actor = await hydratedActor(req.user);
  const roles = await checkedRoleNames(db, b.roles);
  await assertCanAssignRoles(db, actor, roles);

  const sectionUpdates = b.sections || b.permissions || {};
  const rawCapUpdates = b.capabilities || b.caps || {};
  const capUpdates = {};
  for (const [k, v] of Object.entries(rawCapUpdates)) {
    if (v === null || v === undefined || v === '') continue;
    if (v === false || v === 0 || v === '0' || v === 'false') capUpdates[k] = false;
    else capUpdates[k] = true;
  }

  // Check section clearance limits (grant only what caller holds)
  for (const [sectionKey, lvl] of Object.entries(sectionUpdates)) {
    if (lvl !== null && lvl !== undefined && lvl !== '') {
      if (!permissions.MODULE_KEYS.includes(sectionKey)) return res.status(400).json({ error: `Unknown section ${sectionKey}` });
      if (!permissions.LEVELS.includes(lvl)) return res.status(400).json({ error: `Invalid level ${lvl}` });
      const mine = actor.permissions?.[sectionKey] || 'none';
      if (!isAdmin(actor) && permissions.rank(lvl) > permissions.rank(mine)) {
        fail(403, `You can only set ${sectionKey} as high as your own clearance (${mine}).`);
      }
    }
  }

  for (const key of Object.keys(capUpdates)) {
    if (!capabilities.isCapability(key)) return res.status(400).json({ error: `Unknown permission: ${key}` });
  }

  // Apply the same truthiness as the override write, clearance checks, and SoD checks.
  if (!isAdmin(actor)) {
    const mine = new Set(actor.caps || []);
    const missing = Object.entries(capUpdates).filter(([key, value]) => value && !mine.has(key)).map(([key]) => key);
    if (missing.length) {
      fail(403, `You can only give permissions you hold yourself. Not yours: ${missing.map((key) => capabilities.get(key)?.label || key).join('; ')}`);
    }
  }

  // Segregation of Duties (SoD) validation (unless creating an admin account)
  if (!roles.includes('admin')) {
    const prospectiveCaps = new Set(await roleCaps(db, roles));
    for (const [k, v] of Object.entries(capUpdates)) {
      if (v) prospectiveCaps.add(k);
      else if (v === false) prospectiveCaps.delete(k);
    }
    const sodResult = sod.assertNoSodConflicts(Array.from(prospectiveCaps), b.override_reason || b.reason);
    if (sodResult && sodResult.allowedWithException) {
      await repo.auditAsync({
        userId: req.user.id,
        entity: 'sod_governance_exception',
        action: 'user_create_exception_approved',
        after: { username: b.username, conflicts: sodResult.conflicts, reason: sodResult.reason }
      });
    }
  }

  // Validate access_until if provided
  let accessUntil = null;
  if (b.access_until) {
    const d = new Date(b.access_until);
    if (isNaN(d.getTime())) return res.status(400).json({ error: 'Invalid access_until date' });
    accessUntil = d.toISOString();
  }

  // Validate optional approval_limit
  let approvalLimit = null;
  if (b.approval_limit !== undefined && b.approval_limit !== null && String(b.approval_limit).trim() !== '') {
    const parsedLimit = Number(b.approval_limit);
    if (!Number.isFinite(parsedLimit) || parsedLimit < 0) {
      return res.status(400).json({ error: 'approval_limit must be a non-negative number' });
    }
    approvalLimit = Math.round(parsedLimit * 100) / 100;
  }

  // Auto-resolve workshop_id: from chosen store if linked, or fallback to default (1: Central Workshop)
  const defWs = await db.get('SELECT id FROM core.workshops WHERE id = 1 OR is_default = TRUE ORDER BY (id = 1) DESC, id LIMIT 1');
  let workshopId = defWs ? Number(defWs.id) : null;
  const storeId = toInt(b.store_location_id || b.store_id);
  if (storeId) {
    const sRow = await db.get('SELECT id, workshop_id FROM core.store_locations WHERE id = ?', [storeId]);
    if (!sRow) return res.status(400).json({ error: `Store location ID ${storeId} not found.` });
    if (sRow.workshop_id) workshopId = Number(sRow.workshop_id);
  } else if (b.workshop_id) {
    workshopId = String(b.workshop_id).trim() ? await activeWorkshop(db, b.workshop_id)
      : asNumber(defWs?.id ?? null);
  }

  const projectId = b.project_id === '' || b.project_id === null || b.project_id === undefined ? null : toInt(b.project_id);
  const bulkTankId = b.bulk_tank_id === '' || b.bulk_tank_id === null || b.bulk_tank_id === undefined ? null : String(b.bulk_tank_id).trim();
  const hideStock = b.hide_stock ? 1 : 0;
  const fuelRole = b.fuel_role === '' || b.fuel_role === null || b.fuel_role === undefined ? null : String(b.fuel_role).trim();

  let storePerms = null;
  if (storeId) {
    const defaultCanDispatch = roles.some((r) => ['storekeeper', 'main_storekeeper', 'site_storekeeper'].includes(r));
    const p = b.store_permissions || {};
    storePerms = {
      can_view: p.can_view != null ? (p.can_view ? 1 : 0) : 1,
      can_receive: p.can_receive != null ? (p.can_receive ? 1 : 0) : 1,
      can_issue: p.can_issue != null ? (p.can_issue ? 1 : 0) : 1,
      can_dispatch: p.can_dispatch != null ? (p.can_dispatch ? 1 : 0) : (defaultCanDispatch ? 1 : 0),
      can_count: p.can_count != null ? (p.can_count ? 1 : 0) : 1,
      can_request: p.can_request != null ? (p.can_request ? 1 : 0) : 1
    };
  }

  const passwordHash = hashPassword(b.password);
  const id = await db.withTransaction(async (tx) => {
    const result = await tx.run(`INSERT INTO core.users
      (username, password_hash, full_name, active, must_change_password, workshop_id, store_location_id,
       access_until, approval_limit, project_id, bulk_tank_id, hide_stock, fuel_role)
      VALUES (?, ?, ?, TRUE, 1, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (username) DO NOTHING`,
    [b.username, passwordHash, b.full_name || null, workshopId, storeId || null,
      accessUntil, approvalLimit, projectId, bulkTankId, hideStock, fuelRole], { returning: 'id' });
    if (!result.changes) fail(409, 'Username exists');
    const userId = Number(result.lastInsertRowid);
    await setRoles(tx, userId, roles);
    await userOverrides(tx, userId, sectionUpdates, capUpdates, req.user.id);
    if (workshopId) {
      await tx.run(
        `INSERT INTO core.user_workshops (user_id, workshop_id, is_primary)
         VALUES (?, ?, TRUE)
         ON CONFLICT (user_id, workshop_id) DO UPDATE SET is_primary = TRUE`,
        [userId, workshopId]
      );
    }
    if (storeId && storePerms) {
      await setStoreAccess(tx, userId, storeId, storePerms, req.user, { skipAudit: true });
    }
    return userId;
  });

  if (storeId && storePerms) {
    await auditStoreAccess(req.user, id, storeId, 'grant_access', { perms: storePerms });
  }

  await repo.auditAsync({
    userId: req.user.id,
    entity: 'user',
    entityId: id,
    action: 'create',
    after: {
      username: b.username,
      roles,
      workshop_id: workshopId,
      store_location_id: storeId,
      access_until: accessUntil,
      approval_limit: approvalLimit,
      sections: sectionUpdates,
      capabilities: capUpdates,
      reason: b.override_reason || b.reason || null
    }
  });

  res.status(201).json(await userWithRoles(db, id));
}));

router.patch('/:id', requireCap('users.manage'), asyncHandler(async (req, res) => {
  const db = coreDb();
  const id = toInt(req.params.id);
  const before = await db.get('SELECT id, username, full_name, active, workshop_id FROM core.users WHERE id = ?', [id]);
  if (!before) return res.status(404).json({ error: 'User not found' });
  normalizeUser(before);
  const b = req.body;
  await assertCanManageUser(db, req.user, id);
  const deactivating = b.active !== undefined && !b.active;
  const sets = [];
  const params = [];
  const self = id === Number(req.user.id);
  if (b.full_name !== undefined) { sets.push('full_name = ?'); params.push(b.full_name); }
  if (b.active !== undefined) { sets.push('active = ?'); params.push(flag(b.active)); }
  if (b.workshop_id !== undefined) { sets.push('workshop_id = ?'); params.push(await activeWorkshop(db, b.workshop_id)); }
  if (b.access_until !== undefined) {
    sets.push('access_until = ?');
    params.push(b.access_until ? new Date(b.access_until).toISOString() : null);
  }
  if (b.project_id !== undefined) {
    sets.push('project_id = ?');
    params.push(b.project_id === '' || b.project_id === null ? null : toInt(b.project_id));
  }
  if (b.bulk_tank_id !== undefined) {
    sets.push('bulk_tank_id = ?');
    params.push(b.bulk_tank_id === '' || b.bulk_tank_id === null ? null : String(b.bulk_tank_id).trim());
  }
  if (b.hide_stock !== undefined) {
    sets.push('hide_stock = ?');
    params.push(b.hide_stock ? 1 : 0);
  }
  if (b.fuel_role !== undefined) {
    sets.push('fuel_role = ?');
    params.push(b.fuel_role === '' || b.fuel_role === null ? null : String(b.fuel_role).trim());
  }
  if (b.password) {
    checkAdminPassword(b.password, before.username);
    sets.push('password_hash = ?'); params.push(hashPassword(b.password));
    // A reset by an admin is a temporary password, exactly like a new account. An admin setting
    // their OWN password here is just a password change, and is not sent round the forced loop.
    if (!self) sets.push('must_change_password = 1');
  }
  const ended = await db.withTransaction(async (tx) => {
    if (deactivating) await assertKeepsAnAdmin(tx, id);
    if (sets.length) await tx.run(`UPDATE core.users SET ${sets.join(', ')} WHERE id = ?`, [...params, id]);
    // Revoke sessions in the same transaction as the password or account change.
    return b.password || deactivating ? repo.revokeSessions(id, self ? req.user.token : null, tx) : 0;
  });
  notifySessionsEnded(id, ended);
  const after = await userWithRoles(db, id);
  await repo.auditAsync({ userId: req.user.id, entity: 'user', entityId: id, action: 'update', before,
    after: { ...after, password_reset: !!b.password, sessions_ended: ended } });
  res.json(after);
}));

router.post('/:id/roles', requireCap('users.manage'), asyncHandler(async (req, res) => {
  const db = coreDb();
  const id = toInt(req.params.id);
  if (!await db.get('SELECT id FROM core.users WHERE id = ?', [id])) return res.status(404).json({ error: 'User not found' });
  require_(req.body, ['roles']);
  const roles = await checkedRoleNames(db, req.body.roles);
  const current = await assignedRoles(db, id);
  await assertCanManageUser(db, req.user, id, current);
  // Both existing and newly assigned roles must be within the actor's reach.
  await assertCanAssignRoles(db, req.user, roles.filter((role) => !current.includes(role)));
  await db.withTransaction(async (tx) => {
    if (!roles.includes('admin')) await assertKeepsAnAdmin(tx, id);
    if (Number(req.user.id) === id) fail(403, 'You cannot modify your own access permissions.');
    await setRoles(tx, id, roles);
  });
  await repo.auditAsync({ userId: req.user.id, entity: 'user', entityId: id, action: 'set_roles', before: { roles: current }, after: { roles } });
  res.json(await userWithRoles(db, id));
}));

// Someone lost or replaced their phone: take their two-factor sign-in off so they can enrol again.
// Signs them out everywhere. If their role requires it, they are asked to set it up at next sign-in.
router.post('/:id/mfa-reset', requireCap('users.manage'), asyncHandler(async (req, res) => {
  const db = coreDb();
  const id = toInt(req.params.id);
  const u = await db.get('SELECT id, mfa_enabled FROM core.users WHERE id = ?', [id]);
  if (!u) return res.status(404).json({ error: 'User not found' });
  await assertCanManageUser(db, req.user, id);
  await repo.clearMfa(id);
  const ended = await repo.revokeSessions(id, id === Number(req.user.id) ? req.user.token : null);
  notifySessionsEnded(id, ended);
  await repo.auditAsync({ userId: req.user.id, entity: 'user', entityId: id, action: 'mfa_reset',
    before: { mfa_enabled: Boolean(Number(u.mfa_enabled)) }, after: { mfa_enabled: false, sessions_ended: ended } });
  res.json(await userWithRoles(db, id));
}));

// A person's signed-in sessions, and signing them out everywhere (a lost phone, a shared PC, someone
// leaving). The same "within your reach" rule as every other change to an account.
router.get('/:id/sessions', requireCap('users.manage'), asyncHandler(async (req, res) => {
  const db = coreDb();
  const id = toInt(req.params.id);
  if (!await db.get('SELECT id FROM core.users WHERE id = ?', [id])) return res.status(404).json({ error: 'User not found' });
  await assertCanManageUser(db, req.user, id);
  const sessions = await repo.listSessions(id, req.user.token);
  res.json({ sessions: sessions.map((session) => ({ ...session, id: Number(session.id) })) });
}));

router.post('/:id/sessions/revoke', requireCap('users.manage'), asyncHandler(async (req, res) => {
  const db = coreDb();
  const id = toInt(req.params.id);
  if (!await db.get('SELECT id FROM core.users WHERE id = ?', [id])) return res.status(404).json({ error: 'User not found' });
  await assertCanManageUser(db, req.user, id);
  const ended = await repo.revokeSessions(id, id === Number(req.user.id) ? req.user.token : null);
  notifySessionsEnded(id, ended);
  await repo.auditAsync({ userId: req.user.id, entity: 'user', entityId: id, action: 'sessions_revoked', after: { ended } });
  res.json({ ok: true, ended });
}));

// List physical store locations with access flags for a user
router.get('/:id/stores', requireCap('users.manage'), asyncHandler(async (req, res) => {
  const db = coreDb();
  const id = toInt(req.params.id);
  const u = await db.get('SELECT username, full_name FROM core.users WHERE id = ?', [id]);
  if (!u) return res.status(404).json({ error: 'User not found' });
  await assertCanManageUser(db, req.user, id);

  const allStores = await db.all(`SELECT sl.id, sl.code, sl.name, sl.store_type, sl.workshop_id
    FROM core.store_locations sl
    LEFT JOIN core.store_location_mappings m ON m.store_location_id = sl.id
    WHERE sl.active = TRUE ORDER BY ${storeOrder}`);
  const userAccess = await userStoreLocations(db, id);
  const accessMap = new Map(userAccess.map((a) => [Number(a.store_location_id), a]));

  const result = allStores.map((s) => {
    const a = accessMap.get(Number(s.id));
    return {
      store_id: Number(s.id),
      store_code: s.code,
      store_name: s.name,
      store_type: s.store_type,
      workshop_id: asNumber(s.workshop_id),
      has_access: !!a,
      can_view: a ? a.can_view : 0,
      can_receive: a ? a.can_receive : 0,
      can_issue: a ? a.can_issue : 0,
      can_dispatch: a ? a.can_dispatch : 0,
      can_count: a ? a.can_count : 0,
      can_request: a ? a.can_request : 0
    };
  });
  res.json({ user_id: id, username: u.username, full_name: u.full_name, stores: result });
}));

// Set or update store location access for a user
router.post('/:id/stores', requireCap('users.manage'), asyncHandler(async (req, res) => {
  const db = coreDb();
  const id = toInt(req.params.id);
  if (!await db.get('SELECT id FROM core.users WHERE id = ?', [id])) return res.status(404).json({ error: 'User not found' });
  await assertCanManageUser(db, req.user, id);

  const b = req.body;
  if (Array.isArray(b.stores)) {
    for (const item of b.stores) {
      const sId = toInt(item.store_id || item.store_location_id);
      if (!sId) continue;
      if (item.has_access || item.can_view || item.can_receive || item.can_issue) {
        await setStoreAccess(db, id, sId, {
          can_view: 1,
          can_receive: item.can_receive ? 1 : 0,
          can_issue: item.can_issue ? 1 : 0,
          can_dispatch: item.can_dispatch ? 1 : 0,
          can_count: item.can_count ? 1 : 0,
          can_request: item.can_request ? 1 : 0
        }, req.user);
      } else {
        await revokeStoreAccess(db, id, sId, req.user);
      }
    }
  } else {
    const sId = toInt(b.store_id || b.store_location_id);
    if (!sId) return res.status(400).json({ error: 'store_location_id is required' });
    await setStoreAccess(db, id, sId, b, req.user);
  }
  res.json(await userWithRoles(db, id));
}));

// Revoke a store location from a user
router.delete('/:id/stores/:storeId', requireCap('users.manage'), asyncHandler(async (req, res) => {
  const db = coreDb();
  const id = toInt(req.params.id);
  const storeId = toInt(req.params.storeId);
  await assertCanManageUser(db, req.user, id);
  await revokeStoreAccess(db, id, storeId, req.user);
  res.json({ ok: true, revoked_store_id: storeId });
}));

module.exports = router;
