'use strict';

const { handlers } = require('./fluidsRepo');
const { asyncHandler } = require('../../lib/http');
const { hasCap } = require('../../lib/auth');
const permissions = require('../../lib/permissions');
const capabilities = require('../../lib/capabilities');
const operations = require('../../lib/fuel/async_operations');

const route = handlers('fuel', (repo) => {
  const fuelScope = operations.scopeOperations(repo);
  const prices = operations.priceOperations(repo);
  const fuelStock = operations.stockOperations(repo, prices);
  const v2Engine = operations.vehicleOperations(repo);
  const tankTransfers = operations.transferOperations(repo, fuelScope, fuelStock, v2Engine);
  const fuelIssue = { ...prices, ...require('../../lib/fuel/async_issue').issueOperations(repo, fuelStock, v2Engine, prices) };
  Object.assign(v2Engine, require('../../lib/fuel/async_corrections').correctionOperations(repo, fuelIssue, fuelStock));
  Object.assign(v2Engine, require('../../lib/fuel/async_analytics').analyticsOperations(repo, fuelScope, tankTransfers, v2Engine));
  const transportRequests = require('../../lib/fuel/async_transport').transportOperations(repo, fuelScope, v2Engine);
  const ceypetcoSync = require('../../lib/fuel/async_ceypetco').ceypetcoOperations(repo);
  return { ...repo, fuelScope, fuelStock, tankTransfers, fuelIssue, v2Engine, transportRequests, ceypetcoSync };
});

async function sectionLevel(repo, user, section) {
  if (repo.client === 'sqlite') return require('../../lib/fuel/scope').effectiveFuelSectionLevel(user, section);
  const levels = user.permissions || {};
  if (permissions.isAccessExpired(user) || section === 'fuel') return levels[section] || 'none';
  const override = await repo.get('SELECT level FROM user_permissions WHERE user_id = ? AND section = ?', user.id, section);
  if (override) return override.level;
  if (!section.startsWith('fuel_')) return levels[section] || 'none';
  const parent = await repo.get("SELECT level FROM user_permissions WHERE user_id = ? AND section = 'fuel'", user.id);
  if (parent?.level === 'none') return 'none';
  const roles = user.roles || [];
  const rows = roles.length ? await repo.all(`SELECT level FROM role_permissions WHERE module = ? AND role IN (${roles.map(() => '?').join(',')})`, section, ...roles) : [];
  return rows.length ? levels[section] || 'none' : levels.fuel || 'none';
}

function requireFuelAccess({ sections = 'fuel', level = null, caps = [] } = {}) {
  const secList = Array.isArray(sections) ? sections : [sections];
  const capList = Array.isArray(caps) ? caps : [caps];
  return asyncHandler(async (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Authentication required' });
    if (req.user.roles?.includes('admin')) return next();
    const need = level || permissions.needFor(req.method);
    const repo = await route.forUser(req.user);
    const levels = await Promise.all(secList.map((section) => sectionLevel(repo, req.user, section)));
    if (!levels.some((value) => permissions.meets(value, need))) {
      return res.status(403).json({ error: `Your account does not have ${need} access to ${secList.join(' / ')}`, needSection: secList, needLevel: need });
    }
    if (capList.length && !hasCap(req.user, ...capList)) {
      const labels = capList.map((cap) => capabilities.get(cap).label);
      return res.status(403).json({ error: `Your role does not allow this: ${labels.join(' / ')}`, need: capList });
    }
    return next();
  });
}

module.exports = { ...route, requireFuelAccess };
