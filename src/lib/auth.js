'use strict';
// @ts-check

/** @typedef {import('../../shared/types/auth').AuthUser} AuthUser */

const bcrypt = require('bcryptjs');
const config = require('../config');

const COOKIE = config.sessionCookieName || 'wo_session';

function hashPassword(pw) {
  return bcrypt.hashSync(String(pw), 10);
}

function verifyPassword(pw, hash) {
  try {
    return bcrypt.compareSync(String(pw), hash);
  } catch {
    return false;
  }
}

function describeAgent(ua) {
  const s = String(ua || '');
  if (!s) return 'Unknown device';
  const browser = /Edg\//.test(s) ? 'Edge' : /OPR\//.test(s) ? 'Opera' : /; wv\)/.test(s) ? 'Android app'
    : /Chrome\//.test(s) ? 'Chrome' : /Firefox\//.test(s) ? 'Firefox' : /Safari\//.test(s) ? 'Safari' : /^node|curl|undici/i.test(s) ? 'Script' : 'Browser';
  const os = /Windows NT/.test(s) ? 'Windows' : /Android/.test(s) ? 'Android' : /iPhone|iPad/.test(s) ? 'iPhone / iPad'
    : /Mac OS X/.test(s) ? 'Mac' : /Linux/.test(s) ? 'Linux' : '';
  return os ? `${browser} on ${os}` : browser;
}

function enforcePasswordChange(req, res, next) {
  if (!req.user || !req.user.mustChangePassword) return next();
  if (req.method === 'GET') return next();
  const allowed = ['/api/auth/change-password', '/api/auth/logout'];
  if (allowed.includes(req.path)) return next();
  return res.status(428).json({ error: 'Password change required before continuing', mustChangePassword: true });
}

const MFA_SETUP_ALLOWED = new Set([
  '/api/auth/me', '/api/auth/logout', '/api/auth/change-password',
  '/api/auth/mfa', '/api/auth/mfa/setup', '/api/auth/mfa/enable', '/api/health',
]);

function enforceMfaSetup(req, res, next) {
  if (!req.user || !req.user.mfaSetupRequired) return next();
  if (!req.path.startsWith('/api/') && !req.path.startsWith('/uploads')) return next();
  if (MFA_SETUP_ALLOWED.has(req.path)) return next();
  return res.status(428).json({ error: 'Your role requires two-factor sign-in. Set it up to continue.', mfaSetupRequired: true });
}

/** @param {import('express').Request & {user?: AuthUser}} req @param {import('express').Response} res @param {import('express').NextFunction} next */
function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Authentication required' });
  next();
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    const held = new Set(req.user.roles);
    if (held.has('admin') || roles.some((r) => held.has(r))) return next();
    return res.status(403).json({ error: 'Insufficient role', need: roles });
  };
}

function hasRole(user, ...roles) {
  if (!user) return false;
  const held = new Set(user.roles);
  return held.has('admin') || roles.some((r) => held.has(r));
}

function capsOf(user) {
  if (!user) return [];
  if (Array.isArray(user.caps)) return user.caps;
  if (Array.isArray(user.roles) && user.roles.includes('admin')) {
    return require('./capabilities').CAP_KEYS.slice();
  }
  return [];
}

function hasCap(user, ...caps) {
  if (!user) return false;
  const held = capsOf(user);
  return caps.some((c) => held.includes(c));
}

function requireCap(...caps) {
  const lib = require('./capabilities');
  const unknown = caps.filter((c) => !lib.isCapability(c));
  if (unknown.length) throw new Error(`requireCap: unknown capability ${unknown.join(', ')}`);
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    if (hasCap(req.user, ...caps)) return next();
    const labels = caps.map((c) => lib.get(c).label);
    return res.status(403).json({ error: `Your role does not allow this: ${labels.join(' / ')}`, need: caps });
  };
}

function requireWorkshopMatch(getWorkshopIdFn) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    if (req.user.roles && req.user.roles.includes('admin')) return next();
    if (req.user.caps && req.user.caps.includes('workshops.all')) return next();
    const wsId = typeof getWorkshopIdFn === 'function' ? getWorkshopIdFn(req) : (req.body && req.body[getWorkshopIdFn]) || (req.params && req.params[getWorkshopIdFn]);
    if (!wsId) return next();
    const allowed = req.user.workshop_ids || [];
    if (!allowed.includes(Number(wsId))) {
      return res.status(403).json({ error: 'Tenancy access denied: you are not assigned to this workshop location.' });
    }
    next();
  };
}

module.exports = {
  COOKIE,
  hashPassword,
  verifyPassword,
  describeAgent,
  authenticateAsync: (...args) => require('../middleware/asyncAuth').authenticate(...args),
  enforcePasswordChange,
  enforceMfaSetup,
  requireAuth,
  requireRole,
  hasRole,
  requireCap,
  hasCap,
  capsOf,
  requireWorkshopMatch,
};
