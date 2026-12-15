'use strict';

/**
 * Unified WorkshopOne -> Hydraulic Auth & RBAC Bridge.
 *
 * Replaces Hydraulic's standalone JWT/password login when running inside the
 * unified WorkshopOne :1949 server. Every request is already authenticated by
 * WorkshopOne's `wo_session_1949` cookie, MFA, and idle timeout; this bridge:
 *
 *   1. Translates WorkshopOne `req.user` + effective capabilities into the
 *      actor shape Hydraulic's routes, services, audit logs, and labour-bill
 *      SoD checks expect (`sub`, `username`, `fullName`, `role`, `_w1Bridged`).
 *   2. Exposes `/api/auth/status`, `/api/auth/sessions`, `/api/auth/logout`,
 *      and a read-only `/api/users` roster synced from WorkshopOne Access Control.
 */

const express = require('express');
const { hasCap, listSessions, destroySession, revokeSessions, COOKIE } = require('../lib/auth');
const permissions = require('../lib/permissions');
const { asyncHandler } = require('../lib/http');
const authRepo = require('../db/repos/authRepo');
const hydraulicRepo = require('../db/repos/hydraulicRepo');
const emitter = require('../lib/emitter');
const { PERM_TO_W1_CAP } = require('./lib/endpointAuthorization');

/**
 * Derive a display/legacy Hydraulic role label from a WorkshopOne user's roles
 * and capabilities (used by UI badges and labour-bill approval stage metadata;
 * actual API enforcement is always capability-based via authorizeEndpoint).
 */
function deriveHydraulicRole(w1User) {
  if (!w1User) return 'viewer';
  const roles = Array.isArray(w1User.roles) ? w1User.roles : [];
  if (roles.includes('admin')) return 'admin';
  // Prioritize operational_manager ahead of generic manager so dual-role ops
  // accounts (`operational_manager,manager`) map cleanly to OM workflow controls.
  if (roles.includes('operational_manager')) return 'operations_manager';
  if (roles.includes('hydraulic_ho_accounts')) return 'ho_accounts';
  if (roles.includes('hydraulic_ws_accounts')) return 'workshop_accounts';
  if (roles.includes('hydraulic_cashier')) return 'cashier';
  if (roles.includes('hydraulic_executive')) return 'dgm';
  if (roles.includes('workshop')) return 'workshop_supervisor';
  if (roles.includes('manager')) return 'manager';
  if (roles.includes('accountant')) return 'ho_accounts';
  if (hasCap(w1User, 'hydraulic.invoice.finalize')) return 'cashier';
  if (hasCap(w1User, 'hydraulic.labourbill.approve_om')) return 'operations_manager';
  if (hasCap(w1User, 'hydraulic.labourbill.approve_ho')) return 'ho_accounts';
  if (hasCap(w1User, 'hydraulic.labourbill.pay')) return 'workshop_accounts';
  if (hasCap(w1User, 'hydraulic.labourbill.certify')) return 'workshop_supervisor';
  return 'viewer';
}

function effectiveHydraulicPermissions(w1User) {
  if (!w1User) return [];
  const out = [];
  for (const [hydPerm, w1Cap] of Object.entries(PERM_TO_W1_CAP)) {
    if (hasCap(w1User, w1Cap)) out.push(hydPerm);
  }
  return out;
}

function attachBridgedUser(req, _res, next) {
  const w1User = req.user;
  if (!w1User) return next();
  const role = deriveHydraulicRole(w1User);
  req.w1User = w1User;
  req.user = {
    ...w1User,
    sub: w1User.username,
    username: w1User.username,
    fullName: w1User.fullName || w1User.username,
    role,
    // Keep Hydraulic numeric UserID null so WorkshopOne user IDs never collide
    // with archived Hydraulic Users/UserScopes integer PKs.
    userId: null,
    w1UserId: w1User.id,
    _w1Bridged: true,
    _w1Authorized: false,
    _w1HasCap: (cap) => hasCap(w1User, cap),
  };
  next();
}

const bridgeAuthRouter = express.Router();

bridgeAuthRouter.get('/api/auth/status', (req, res) => {
  const w1User = req.w1User || req.user;
  if (!w1User) {
    return res.json({
      authEnabled: true,
      authenticated: false,
      hasHydraulicAccess: false,
      embeddedInWorkshopOne: true,
      username: null,
      fullName: null,
      role: null,
      permissions: [],
    });
  }
  const hasAccess = Boolean(
    (w1User.roles && w1User.roles.includes('admin')) ||
    permissions.reaches(w1User, 'hydraulic') ||
    hasCap(w1User, 'hydraulic.view')
  );
  const role = deriveHydraulicRole(w1User);
  const perms = hasAccess ? effectiveHydraulicPermissions(w1User) : [];
  res.json({
    authEnabled: true,
    authenticated: true,
    hasHydraulicAccess: hasAccess,
    embeddedInWorkshopOne: true,
    username: w1User.username,
    fullName: w1User.fullName || w1User.username,
    role,
    roles: w1User.roles || [],
    permissions: perms,
    canManageUsers: hasCap(w1User, 'users.manage') || hasCap(w1User, 'access.manage'),
    usingDefaultPassword: false,
  });
});

bridgeAuthRouter.get('/api/auth/sessions', asyncHandler(async (req, res) => {
  const w1User = req.w1User;
  if (!w1User || !w1User.id) return res.json([]);
  const token = req.cookies && req.cookies[COOKIE];
  const rows = hydraulicRepo.isPg()
    ? await authRepo.listSessions(w1User.id, token)
    : listSessions(w1User.id, token);
  res.json(rows.map((s) => ({
    sessionId: String(s.id),
    ipAddress: s.ip || 'Unknown',
    userAgent: s.device || 'Browser',
    createdAt: s.signed_in_at,
    lastSeenAt: s.last_active_at,
    isCurrent: !!s.current,
  })));
}));

bridgeAuthRouter.post('/api/auth/sessions/revoke-others', asyncHandler(async (req, res) => {
  const w1User = req.w1User;
  if (!w1User || !w1User.id) return res.status(401).json({ error: 'Unauthorized' });
  const token = req.cookies && req.cookies[COOKIE];
  const count = hydraulicRepo.isPg()
    ? await authRepo.revokeSessions(w1User.id, { exceptToken: token })
    : revokeSessions(w1User.id, { exceptToken: token });
  res.json({ success: true, revokedCount: count });
}));

bridgeAuthRouter.post('/api/auth/sessions/:sessionId/revoke', asyncHandler(async (req, res) => {
  const w1User = req.w1User;
  if (!w1User || !w1User.id) return res.status(401).json({ error: 'Unauthorized' });
  const sid = parseInt(req.params.sessionId, 10);
  if (!Number.isFinite(sid) || sid <= 0) return res.status(400).json({ error: 'Invalid session ID' });
  let changes = 0;
  if (hydraulicRepo.isPg()) {
    const info = await require('../db/runtime').coreDb().run('DELETE FROM core.sessions WHERE id = ? AND user_id = ?', [sid, w1User.id]);
    changes = info.changes || 0;
  } else {
    changes = require('../db').run('DELETE FROM sessions WHERE id = ? AND user_id = ?', sid, w1User.id).changes;
  }
  if (changes) emitter.emit('sessions_changed', { userId: w1User.id });
  res.json({ success: true, revoked: changes > 0 });
}));

bridgeAuthRouter.post('/api/auth/logout', asyncHandler(async (req, res) => {
  const token = req.cookies && req.cookies[COOKIE];
  if (token) {
    if (hydraulicRepo.isPg()) await authRepo.destroySession(token);
    else destroySession(token);
  }
  res.clearCookie(COOKIE);
  res.json({ success: true, message: 'Signed out of WorkshopOne' });
}));

// Unified Users view: read-only roster of WorkshopOne staff with Hydraulic access.
// Account creation, password resets, and role assignments live strictly in WorkshopOne Access Control.
bridgeAuthRouter.get('/api/users', asyncHandler(async (req, res) => {
  const rows = await hydraulicRepo.listCoreUsersWithRoles();
  const isPg = hydraulicRepo.isPg();
  const mapped = (await Promise.all(rows.map(async (u) => {
    const roles = u.role_names ? String(u.role_names).split(',').filter(Boolean) : [];
    const synthUser = { id: u.id, username: u.username, roles };
    if (isPg) {
      const access = await authRepo.getUserAccess(synthUser, { includeContext: false });
      synthUser.caps = access.caps;
      synthUser.permissions = access.permissions;
    }
    const hydRole = deriveHydraulicRole(synthUser);
    const hasAccess = roles.includes('admin') || permissions.reaches(synthUser, 'hydraulic') || hasCap(synthUser, 'hydraulic.view');
    return {
      UserID: u.id,
      Username: u.username,
      FullName: u.full_name || u.username,
      Role: hydRole,
      WorkshopOneRoles: roles,
      HasHydraulicAccess: hasAccess,
      IsActive: u.active === 1 || u.active === true,
      AuthVersion: 1,
      CreatedAt: u.created_at,
      ManagedBy: 'WorkshopOne Access Control',
    };
  }))).filter((u) => u.HasHydraulicAccess);
  res.json(mapped);
}));

bridgeAuthRouter.all('/api/users*', (_req, res) => {
  res.status(403).json({
    error: 'Staff accounts and roles are managed centrally in WorkshopOne Access Control (#/access).',
    code: 'MANAGED_BY_WORKSHOPONE_ACCESS_CONTROL',
    redirectHash: '#/access',
  });
});

module.exports = {
  attachBridgedUser,
  bridgeAuthRouter,
  deriveHydraulicRole,
  effectiveHydraulicPermissions,
};
