'use strict';

/**
 * ===========================================================================
 * Active Store & Site Location Context Engine (PostgreSQL 16+)
 *
 * Hydrates req.activeContext / req.user.active* from the authenticated PostgreSQL
 * session user (populated by src/middleware/asyncAuth.js) plus request headers/query.
 * ===========================================================================
 */

function isMainStoreUser(user) {
  if (!user || user.active === 0 || user.active === false) return false;

  const roles = user.roles || [];
  const caps = user.caps || user.capabilities || [];

  if (roles.includes('admin') || caps.includes('workshops.all') || caps.includes('stores.all')) {
    return true;
  }

  try {
    const auth = require('./auth');
    if (auth.hasCap(user, 'workshops.all') || auth.hasCap(user, 'stores.all')) {
      return true;
    }
  } catch (_) {}

  if (roles.includes('main_storekeeper')) {
    const userStores = Array.isArray(user.storeLocations) ? user.storeLocations : [];
    const hasActiveMainStore = userStores.some(
      (s) => s.store_type === 'MAIN_STORE' && Boolean(s.can_view) && s.store_active !== 0 && s.store_active !== false
    );
    if (hasActiveMainStore) return true;
  }

  return false;
}

function allowedWorkshopIds(user, userStores = []) {
  const ids = new Set();
  if (user && Array.isArray(user.workshop_ids)) {
    for (const id of user.workshop_ids) {
      const n = Number(id);
      if (Number.isInteger(n) && n > 0) ids.add(n);
    }
  }
  if (user && user.workshop_id != null) {
    const n = Number(user.workshop_id);
    if (Number.isInteger(n) && n > 0) ids.add(n);
  }
  for (const s of Array.isArray(userStores) ? userStores : []) {
    if (Boolean(s.can_view) && s.store_active !== 0 && s.store_active !== false && s.workshop_id != null) {
      const n = Number(s.workshop_id);
      if (Number.isInteger(n) && n > 0) ids.add(n);
    }
  }
  return ids;
}

function activeContextMiddleware(req, res, next) {
  if (req.user) {
    const userStores = Array.isArray(req.user.storeLocations) ? req.user.storeLocations : [];
    const hasMainStoreGrant = (req.user.roles || []).includes('main_storekeeper')
      && userStores.some((s) => s.store_type === 'MAIN_STORE' && Boolean(s.can_view) && s.store_active !== 0 && s.store_active !== false);
    const isMainStore = isMainStoreUser(req.user) || hasMainStoreGrant;
    const rawWsHeader = req.headers && req.headers['x-workshop-id'];
    const rawWsQuery = req.query && req.query.workshop_id;
    const rawWs = (rawWsHeader !== undefined && String(rawWsHeader).trim() !== '') ? rawWsHeader : rawWsQuery;
    const rawWsTrimmed = rawWs !== undefined && rawWs !== null ? String(rawWs).trim() : '';
    const parsedWs = rawWsTrimmed && /^\d+$/.test(rawWsTrimmed) ? Number(rawWsTrimmed) : null;
    const requestedWorkshopId = (parsedWs && Number.isInteger(parsedWs) && parsedWs > 0) ? parsedWs : null;

    if (requestedWorkshopId) {
      const caps = req.user.caps || req.user.capabilities || [];
      let hasAllWorkshops = isMainStore || (req.user.roles || []).includes('admin') || caps.includes('workshops.all');
      if (!hasAllWorkshops) {
        try {
          const auth = require('./auth');
          if (auth.hasCap(req.user, 'workshops.all')) hasAllWorkshops = true;
        } catch (_) {}
      }
      if (!hasAllWorkshops && !allowedWorkshopIds(req.user, userStores).has(requestedWorkshopId)) {
        return res.status(403).json({
          error: 'Forbidden: you do not have access to the requested workshop.',
          code: 'FORBIDDEN_WORKSHOP_SCOPE',
        });
      }
    }

    const rawStore = req.headers && (req.headers['x-store-location-id'] || (req.query && req.query.store_location_id));
    const requestedStoreId = (rawStore && Number(rawStore)) ? Number(rawStore) : null;
    const canUseRequested = requestedStoreId && (
      isMainStore || userStores.some((s) => Number(s.store_location_id) === requestedStoreId && Boolean(s.can_view))
    );
    const activeStoreExplicit = Boolean(canUseRequested);
    const primaryStoreId = req.user.primaryStoreId
      || (userStores[0] ? Number(userStores[0].store_location_id) : null)
      || (req.user.store_location_id ? Number(req.user.store_location_id) : null);
    const activeStoreId = canUseRequested ? requestedStoreId : (primaryStoreId || (isMainStore ? 1 : null));
    const matchedStore = activeStoreId
      ? (userStores.find((s) => Number(s.store_location_id) === Number(activeStoreId)) || null)
      : null;
    const activeWorkshopId = requestedWorkshopId
      ? requestedWorkshopId
      : (matchedStore?.workshop_id || req.user.workshop_id || null);
    const isAllSitesMode = isMainStore && (!activeStoreExplicit || activeStoreId === 1);
    const ctx = {
      isMainStoreUser: isMainStore,
      isAllSitesMode,
      activeStoreId,
      activeStoreExplicit,
      activeStoreCode: matchedStore ? matchedStore.store_code : null,
      activeStoreName: matchedStore ? matchedStore.store_name : null,
      activeStoreType: matchedStore ? matchedStore.store_type : (isMainStore ? 'MAIN_STORE' : 'SITE_STORE'),
      activeWorkshopId,
      activeProjectId: req.user.project_id != null ? req.user.project_id : (matchedStore?.project_id || null),
      storeLocation: matchedStore,
    };
    req.activeContext = ctx;
    req.user.activeContext = ctx;
    req.user.activeStoreId = ctx.activeStoreId;
    req.user.activeWorkshopId = ctx.activeWorkshopId;
    req.user.activeProjectId = ctx.activeProjectId;
    req.user.isAllSitesMode = ctx.isAllSitesMode;
  }
  next();
}

module.exports = {
  isMainStoreUser,
  allowedWorkshopIds,
  activeContextMiddleware,
};
