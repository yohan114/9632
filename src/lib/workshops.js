'use strict';

// ===========================================================================
// Workshops (PostgreSQL 16+ async helpers & pure SQL builders).
// ===========================================================================

const GENERAL_REF = 'general-workshop';
const isGeneralCard = (job) => !!job && (job.legacy_ref === GENERAL_REF || String(job.legacy_ref || '').startsWith(`${GENERAL_REF}:`));

function mechanicWorkshopSql(mechAlias, dateExpr = 'CURRENT_DATE') {
  return `COALESCE(
    (SELECT mw.workshop_id FROM mechanic_workshops mw WHERE mw.mechanic_id = ${mechAlias}.id AND mw.from_date <= ${dateExpr}
      ORDER BY mw.from_date DESC, mw.id DESC LIMIT 1),
    (SELECT mw.workshop_id FROM mechanic_workshops mw WHERE mw.mechanic_id = ${mechAlias}.id ORDER BY mw.from_date, mw.id LIMIT 1),
    (SELECT id FROM core.workshops WHERE is_default = TRUE ORDER BY id LIMIT 1))`;
}

async function defaultIdAsync() {
  const { coreDb } = require('../db/runtime');
  const w = await coreDb().get('SELECT id FROM core.workshops WHERE is_default = TRUE ORDER BY id LIMIT 1');
  return w ? Number(w.id) : null;
}

async function byIdAsync(id) {
  const { coreDb } = require('../db/runtime');
  const w = await coreDb().get('SELECT * FROM core.workshops WHERE id = ?', [Number(id)]);
  return w || null;
}

async function activeCountAsync() {
  const { coreDb } = require('../db/runtime');
  const r = await coreDb().get('SELECT COUNT(*) AS n FROM core.workshops WHERE active = TRUE');
  return r ? Number(r.n) : 0;
}

async function isMultiAsync() {
  return (await activeCountAsync()) > 1;
}

async function listActiveAsync() {
  const { coreDb } = require('../db/runtime');
  return (await coreDb().all('SELECT * FROM core.workshops WHERE active = TRUE ORDER BY is_default DESC, name')) || [];
}

async function homeOfAsync(user) {
  if (!user) return defaultIdAsync();
  if (!user.isAllSitesMode && user.activeWorkshopId) return Number(user.activeWorkshopId);
  const { coreDb } = require('../db/runtime');
  const u = await coreDb().get('SELECT workshop_id FROM core.users WHERE id = ?', [user.id]);
  const w = u && u.workshop_id ? await byIdAsync(u.workshop_id) : null;
  return w && w.active ? Number(w.id) : defaultIdAsync();
}

module.exports = {
  GENERAL_REF,
  isGeneralCard,
  mechanicWorkshopSql,
  defaultIdAsync,
  byIdAsync,
  activeCountAsync,
  isMultiAsync,
  listActiveAsync,
  homeOfAsync,
};
