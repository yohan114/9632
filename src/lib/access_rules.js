'use strict';

// ===========================================================================
// Pure access-control guard helpers (PostgreSQL 16+).
// Database-backed access rules live in src/lib/access_async.js.
// ===========================================================================

const capabilities = require('./capabilities');
const permissions = require('./permissions');

const isAdmin = (user) => !!(user && Array.isArray(user.roles) && user.roles.includes('admin'));
const fail = (status, msg) => { const e = new Error(msg); e.status = status; throw e; };

function assertNotSelf(actor, targetUserId) {
  if (actor && actor.id && targetUserId && Number(actor.id) === Number(targetUserId)) {
    fail(403, 'You cannot modify your own access permissions.');
  }
}

function assertCanGrantCaps(actor, caps) {
  if (isAdmin(actor)) return;
  const mine = new Set(Array.isArray(actor?.caps) ? actor.caps : []);
  const missing = caps.filter((c) => !mine.has(c));
  if (missing.length) {
    fail(403, `You can only give permissions you hold yourself. Not yours: ${missing.map((c) => (capabilities.get(c) || { label: c }).label).join('; ')}`);
  }
}

function assertCanSetLevel(actor, moduleKey, level) {
  if (isAdmin(actor)) return;
  const mine = permissions.levelFor(actor, moduleKey);
  if (permissions.rank(level) > permissions.rank(mine)) {
    fail(403, `You can only set ${moduleKey} as high as your own clearance (${mine}).`);
  }
}

const assertNotOwn = assertNotSelf;

module.exports = {
  isAdmin,
  assertCanGrantCaps,
  assertCanSetLevel,
  assertNotSelf,
  assertNotOwn,
};
