'use strict';

// ===========================================================================
// Multi-site Workshop & Fabrication Scoping (PostgreSQL 16+ async + pure SQL builders).
// ===========================================================================

const workshops = require('./workshops');

const FLAG = 'workshops_separate';

const isAdmin = (user) => !!(user && (user.roles || []).includes('admin'));
const headOffice = (user) => isAdmin(user) || require('./auth').hasCap(user, 'workshops.all');
const storeStaff = (user) => require('./auth').hasCap(user, 'stores.grn.receive', 'stores.issue');
const contextWorkshop = (user) => (user && !user.isAllSitesMode && user.activeStoreId && user.activeWorkshopId) ? user.activeWorkshopId : null;

function fabricationFilter(user, alias = 'j') {
  if (!user) return alias ? ` AND (${alias}.type <> 'fabrication' OR ${alias}.type IS NULL)` : " AND (type <> 'fabrication' OR type IS NULL)";
  if (isAdmin(user) || require('./auth').hasCap(user, 'fabrication.view')) {
    return '';
  }
  const prefix = alias ? `${alias}.` : '';
  return ` AND (${prefix}type <> 'fabrication' OR ${prefix}type IS NULL)`;
}

function fabricationClause(user, alias = 'j') {
  if (!user) return alias ? `(${alias}.type <> 'fabrication' OR ${alias}.type IS NULL)` : "(type <> 'fabrication' OR type IS NULL)";
  if (isAdmin(user) || require('./auth').hasCap(user, 'fabrication.view')) {
    return null;
  }
  const prefix = alias ? `${alias}.` : '';
  return `(${prefix}type <> 'fabrication' OR ${prefix}type IS NULL)`;
}

const storeOfRow = (column) => `COALESCE(${column}, (SELECT id FROM core.workshops WHERE is_default = TRUE ORDER BY id LIMIT 1))`;

function wsSql(column, ws) {
  if (ws == null) return '';
  const ids = [].concat(ws).map(Number).filter(Number.isInteger);
  if (!ids.length) return ' AND FALSE';
  return ` AND ${storeOfRow(column)} ${ids.length === 1 ? `= ${ids[0]}` : `IN (${ids.join(',')})`}`;
}

async function switchedOnAsync() {
  const { coreDb } = require('../db/runtime');
  try {
    const r = await coreDb().get('SELECT value FROM core.settings WHERE key = ?', [FLAG]);
    return !!(r && r.value === '1');
  } catch {
    return false;
  }
}

async function enabledAsync() {
  return (await switchedOnAsync()) && (await workshops.isMultiAsync());
}

async function seesAllAsync(user) {
  return !(await enabledAsync()) || headOffice(user);
}

async function reachAsync(user, { store = true } = {}) {
  if (contextWorkshop(user)) return [Number(contextWorkshop(user))];
  if (await seesAllAsync(user)) return null;
  const home = await workshops.homeOfAsync(user);
  if (store && storeStaff(user) && home != null) {
    const active = await workshops.listActiveAsync();
    if (active.length <= 1) return null;
  }
  return home != null ? [home] : null;
}

async function filterAsync(user, column, opts) {
  const r = await reachAsync(user, opts);
  if (r == null) return { sql: '', params: [] };
  return r.length === 1
    ? { sql: `${column} = ?`, params: r }
    : { sql: `${column} IN (${r.map(() => '?').join(',')})`, params: r };
}

async function reportWorkshopAsync(user, asked) {
  if (!(await workshops.isMultiAsync())) return { ws: null, fixed: false, choices: null };
  if (contextWorkshop(user)) {
    const w = Number(contextWorkshop(user));
    return { ws: w, fixed: true, choices: [w] };
  }
  const a = Number(asked) || null;
  const r = await reachAsync(user);
  if (r == null) return { ws: a && (await workshops.byIdAsync(a)) ? a : null, fixed: false, choices: null };
  return { ws: a && r.includes(a) ? a : await workshops.homeOfAsync(user), fixed: r.length === 1, choices: r };
}

async function reportWsAsync(user, asked) {
  return (await reportWorkshopAsync(user, asked)).ws;
}

async function ownStoreAsync(user) {
  const { coreDb } = require('../db/runtime');
  if (user && !user.isAllSitesMode && user.activeStoreId) {
    try {
      const sl = await coreDb().get('SELECT workshop_id FROM core.store_locations WHERE id = ?', [Number(user.activeStoreId)]);
      if (sl && sl.workshop_id) return Number(sl.workshop_id);
    } catch (_) {}
    return null;
  }
  if (!(await enabledAsync()) || headOffice(user)) return null;
  try {
    const uStores = await coreDb().all(
      `SELECT sla.store_location_id, sl.store_type, sl.workshop_id
         FROM core.store_location_access sla
         JOIN core.store_locations sl ON sl.id = sla.store_location_id
        WHERE sla.user_id = ? AND sl.active = TRUE`,
      [user.id]
    );
    if (uStores && uStores.length > 0) {
      const siteStore = uStores.find((s) => s.store_type === 'SITE_STORE') || uStores[0];
      if (siteStore && siteStore.workshop_id) return Number(siteStore.workshop_id);
    }
  } catch (_) {}
  return workshops.homeOfAsync(user);
}

async function storeFilterAsync(user, column) {
  const s = await ownStoreAsync(user);
  if (s == null) return { sql: '', params: [] };
  return { sql: `${storeOfRow(column)} = ?`, params: [s] };
}

async function mayReachAsync(user, workshopId, opts) {
  const r = await reachAsync(user, opts);
  return r == null || r.includes(Number(workshopId));
}

async function mayReadAsync(user, workshopId, kind) {
  if (await mayReachAsync(user, workshopId)) return true;
  if ((kind === 'job' || kind === 'service') && require('./auth').hasCap(user, 'jobs.view_other_workshops')) {
    return true;
  }
  return false;
}

async function refusalAsync(what, workshopId) {
  const w = workshopId ? await workshops.byIdAsync(Number(workshopId)) : null;
  const name = w ? w.name : 'another workshop';
  return { error: `This ${what} belongs to ${name}.`, other_workshop: w ? { id: Number(w.id), name: w.name } : null };
}

async function mrnRefusalAsync(user, mrnId) {
  if (!user || !mrnId) return null;
  const { coreDb, workshopDb } = require('../db/runtime');
  const ws = await workshopDb(user);
  const m = await ws.get(`SELECT target_store_location_id, workshop_id FROM ${ws.schema}.mrn WHERE id = ?`, [Number(mrnId)]);
  if (!m) return null;

  const isGlobal = headOffice(user) || Boolean(user.isAllSitesMode);
  if (!isGlobal && m.target_store_location_id) {
    const targetStoreId = Number(m.target_store_location_id);
    const activeStoreId = user.activeStoreId ? Number(user.activeStoreId) : null;
    const isOwnWorkshop = user.workshop_id && m.workshop_id && Number(user.workshop_id) === Number(m.workshop_id);
    if (activeStoreId && activeStoreId !== targetStoreId && !isOwnWorkshop) {
      const accessRow = await coreDb().get(
        'SELECT can_view FROM core.store_location_access WHERE user_id = ? AND store_location_id = ? LIMIT 1',
        [Number(user.id), targetStoreId]
      ).catch(() => null);
      if (!accessRow || !accessRow.can_view) {
        return { error: `Tenancy boundary violation: MRN #${mrnId} belongs to a different store location.`, status: 403 };
      }
    }
  }

  if (!(await enabledAsync())) return null;
  if (m.workshop_id == null || await mayReachAsync(user, m.workshop_id)) return null;
  return { ...(await refusalAsync('request', m.workshop_id)), status: 403 };
}

async function jobRefusalAsync(user, jobId) {
  if (!user || !jobId) return null;
  const { workshopDb } = require('../db/runtime');
  const ws = await workshopDb(user);
  const j = await ws.get(`SELECT workshop_id, type FROM ${ws.schema}.job_cards WHERE id = ?`, [Number(jobId)]);
  if (!j) return null;
  if (j.type === 'fabrication') {
    if (!isAdmin(user) && !require('./auth').hasCap(user, 'fabrication.view', 'fabrication.issue_target')) {
      return { error: 'Job not found', status: 404 };
    }
  }
  if (!(await enabledAsync())) return null;
  if (j.workshop_id == null || await mayReachAsync(user, j.workshop_id)) return null;
  return { ...(await refusalAsync('job card', j.workshop_id)), status: 403 };
}

module.exports = {
  FLAG,
  headOffice,
  storeStaff,
  contextWorkshop,
  storeOfRow,
  wsSql,
  fabricationFilter,
  fabricationClause,
  switchedOnAsync,
  enabledAsync,
  seesAllAsync,
  reachAsync,
  filterAsync,
  mayReachAsync,
  mayReadAsync,
  reportWorkshopAsync,
  reportWsAsync,
  ownStoreAsync,
  storeFilterAsync,
  refusalAsync,
  mrnRefusalAsync,
  jobRefusalAsync,
};
