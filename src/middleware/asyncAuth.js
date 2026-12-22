'use strict';

const repo = require('../db/repos/authRepo');
const config = require('../config');
const {
  COOKIE,
  requireAuth,
  requireCap,
  hasCap,
  requireRole,
  hasRole,
  enforcePasswordChange,
  enforceMfaSetup,
  requireWorkshopMatch,
} = require('../lib/auth');
const { asyncHandler } = require('../lib/http');
const emitter = require('../lib/emitter');

async function liveSessionAsync(token) {
  if (!token) return { sess: null };
  const session = await repo.sessionByToken(token);
  if (!session || !session.active || (session.mfa_enabled && !session.mfa_verified)) {
    return { sess: null };
  }
  const seen = session.last_seen_at;
  const lastSeen = seen ? Date.parse(seen.includes('T') ? seen : `${seen.replace(' ', 'T')}Z`) : NaN;
  if (config.sessionIdleMinutes > 0 && Date.now() - lastSeen > config.sessionIdleMinutes * 60000) {
    const deleted = await repo.revokeSession(session.id);
    if (deleted.changes) {
      await repo.auditAsync({
        userId: session.user_id,
        entity: 'session',
        action: 'session_idle_expired',
        after: { idle_minutes: config.sessionIdleMinutes },
        notify: false,
      });
      emitter.emit('sessions_changed', { userId: session.user_id });
    }
    return { sess: null };
  }
  return { sess: session, lastSeen };
}

const authenticate = asyncHandler(async (req, res, next) => {
  req.user = null;
  const token = req.cookies?.[COOKIE];
  if (!token) return next();
  const { sess: session, lastSeen } = await liveSessionAsync(token);
  const endSession = () => {
    res.set('X-WO-Session', 'ended');
    res.clearCookie(COOKIE);
    return next();
  };
  if (!session) return endSession();
  const idle = parseInt(req.headers['x-wo-idle-ms'], 10);
  const activeAt = Date.now() - (idle > 0 ? Math.min(idle, 7 * 86400000) : 0);
  if (!Number.isFinite(lastSeen) || activeAt - lastSeen >= 60000) await repo.touchSession(session.id, repo.toDbTime(activeAt));

  const user = {
    id: session.user_id, username: session.username, fullName: session.full_name,
    roles: await repo.rolesForUser(session.user_id), access_until: session.access_until || null,
    approval_limit: session.approval_limit ?? null, workshop_id: session.workshop_id || null,
    store_location_id: session.store_location_id ?? null,
    project_id: session.project_id ?? null, bulk_tank_id: session.bulk_tank_id ?? null,
    hide_stock: Boolean(session.hide_stock), fuel_role: session.fuel_role || null,
  };
  const access = await repo.getUserAccess({ ...user, mfa_enabled: session.mfa_enabled });
  req.user = { ...user, ...access, levels: access.permissions, mustChangePassword: Boolean(session.must_change_password),
    mfaEnabled: Boolean(session.mfa_enabled), sessionId: session.id, token };
  return next();
});

module.exports = {
  authenticate,
  liveSessionAsync,
  requireAuth,
  requireCap,
  hasCap,
  requireRole,
  hasRole,
  enforcePasswordChange,
  enforceMfaSetup,
  requireWorkshopMatch,
  asyncHandler,
};
