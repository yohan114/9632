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

function activeContextMiddleware(req, res, next) {
  if (req.user) {
    const userStores = Array.isArray(req.user.storeLocations) ? req.user.storeLocations : [];
    const hasMainStoreGrant = (req.user.roles || []).includes('main_storekeeper')
      && userStores.some((s) => s.store_type === 'MAIN_STORE' && Boolean(s.can_view) && s.store_active !== 0 && s.store_active !== false);
    const isMainStore = isMainStoreUser(req.user) || hasMainStoreGrant;
    const rawWs = req.headers && (req.headers['x-workshop-id'] || (req.query && req.query.workshop_id));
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
    const activeWorkshopId = (rawWs && Number(rawWs))
      ? Number(rawWs)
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
  activeContextMiddleware,
};
