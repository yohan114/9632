'use strict';

const AUTH_ENABLED = process.env.BILLING_AUTH !== 'off';

const ROLES = [
  'admin', 'manager', 'cashier', 'viewer',
  'workshop_supervisor', 'operations_manager', 'ho_accounts',
  'dgm', 'chairman', 'workshop_accounts',
];

function normaliseRole(r) {
  return ROLES.includes(r) ? r : 'viewer';
}

function roleOf(req) {
  if (!AUTH_ENABLED) return 'admin';
  return normaliseRole(req.user && req.user.role);
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (req.user && req.user._w1Bridged && req.user._w1Authorized) return next();
    if (roles.includes(roleOf(req))) return next();
    return res.status(403).json({ error: 'You do not have permission for this action.', code: 'FORBIDDEN' });
  };
}

function viewerReadOnlyGuard(req, res, next) {
  if (!AUTH_ENABLED) return next();
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
  if (req.path.startsWith('/api/auth/')) return next();
  const currentRole = roleOf(req);
  if (currentRole === 'viewer' || currentRole === 'dgm' || currentRole === 'chairman') {
    return res.status(403).json({ error: 'Read-only access: mutating operations are prohibited for this role.', code: 'FORBIDDEN' });
  }
  next();
}

module.exports = { ROLES, normaliseRole, roleOf, requireRole, viewerReadOnlyGuard };
