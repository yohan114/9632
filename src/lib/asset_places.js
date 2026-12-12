'use strict';

const { randomUUID } = require('node:crypto');
const { coreDb } = require('../db/runtime');
const { readOne, readAll } = require('../db/repos/assetsRepo');
const { hasCap } = require('./auth');

const keyOf = (projectId, siteId) => (siteId ? `s:${siteId}` : projectId ? `p:${projectId}` : null);
const today = () => {
  const d = new Date();
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
};

async function forAsset(asset, db = coreDb()) {
  const projects = db.table('projects');
  const sites = db.table('sites');
  const users = db.table('users');
  const moves = await readAll(db, `SELECT m.*, COALESCE(u.full_name, u.username) AS actor
    FROM ${db.table('asset_moves')} m LEFT JOIN ${users} u ON u.id = m.moved_by
    WHERE m.asset_id = ? ORDER BY m.move_date DESC, m.id DESC`, [asset.id]);
  const labels = new Map();
  function label(projectId, siteId) {
    const key = keyOf(projectId, siteId);
    if (!key) return 'No site set';
    if (!labels.has(key)) {
      const query = siteId ? `SELECT s.name, p.name AS project FROM ${sites} s LEFT JOIN ${projects} p ON p.id = s.project_id WHERE s.id = ?`
        : `SELECT name FROM ${projects} WHERE id = ?`;
      labels.set(key, readOne(db, query, [siteId || projectId]).then((row) =>
        !row ? 'No site set' : row.project ? `${row.name} (${row.project})` : row.name));
    }
    return labels.get(key);
  }
  return {
    place: { key: keyOf(asset.current_project_id, asset.current_site_id), label: await label(asset.current_project_id, asset.current_site_id) },
    moves: await Promise.all(moves.map(async (m) => ({
      id: m.id, move_date: m.move_date, note: m.note, created_at: m.created_at,
      from: await label(m.from_project_id, m.from_site_id), to: await label(m.to_project_id, m.to_site_id),
      from_key: keyOf(m.from_project_id, m.from_site_id), to_key: keyOf(m.to_project_id, m.to_site_id),
      moved_by: m.actor || null,
    }))),
  };
}

async function recordEdit(tx, actor, before, after) {
  const from = before.current_project_id || null;
  const to = after.current_project_id || null;
  if (Number(from) === Number(to)) return after;
  const core = coreDb();
  const assets = core.table('assets');
  const moves = core.table('asset_moves');
  let site = after.current_site_id || null;
  if (site) {
    const row = await readOne(tx, `SELECT project_id FROM ${core.table('sites')} WHERE id = ?`, [site]);
    if (!row || row.project_id !== to) {
      await tx.run(`UPDATE ${assets} SET current_site_id = NULL WHERE id = ?`, [after.id]);
      site = null;
    }
  }
  const last = await readOne(tx, `SELECT move_date FROM ${moves} WHERE asset_id = ? ORDER BY move_date DESC, id DESC LIMIT 1`, [after.id]);
  const now = today();
  const date = last?.move_date > now ? last.move_date : now;
  const note = 'Changed on the machine page';
  await tx.run(`INSERT INTO ${moves} (asset_id, move_date, from_project_id, from_site_id, to_project_id, to_site_id, note, moved_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [after.id, date, from, before.current_site_id || null, to, site, note, actor.id]);
  try {
    await syncAssignment(tx, core, after, to, date, note, actor.id);
  } catch (err) {
    // Legacy SQLite allowed asset moves against incomplete fleet billing schemas.
    if (tx.client !== 'sqlite') throw err;
  }
  return { ...after, current_site_id: site };
}

async function syncAssignment(tx, core, asset, projectId, date, note, actorId) {
  if (tx.client === 'sqlite' && !await tx.get("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'fleet_asset_assignments'")) return;
  const table = core.table('fleet_asset_assignments');
  const previousDay = new Date(Date.parse(`${date}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  const start = tx.client === 'postgres' ? 'start_date' : 'substr(start_date, 1, 10)';
  const end = tx.client === 'postgres' ? 'CAST(? AS DATE)' : '?';
  await tx.run(`UPDATE ${table} SET end_date = CASE WHEN ${start} <= ${end} THEN ${end} ELSE ${start} END,
    updated_at = ${tx.now()} WHERE asset_id = ? AND end_date IS NULL`, [previousDay, previousDay, asset.id]);
  if (!projectId) return;
  const project = await tx.get(`SELECT code FROM ${core.table('projects')} WHERE id = ?`, [projectId]);
  await tx.run(`INSERT INTO ${table} (id, asset_id, asset_code, project_id, project_code, start_date, billing_type, origin, note, created_by)
    VALUES (?, ?, ?, ?, ?, ?, 'WET', 'MOVE_SYNC', ?, ?)`, [`assign-mv-${randomUUID()}`, asset.id,
    asset.ec_code || asset.code || `AST-${asset.id}`, projectId, project?.code || null, date, note, actorId]);
}

async function scopeFor(user, db = coreDb()) {
  if (db.client === 'sqlite') {
    const scope = require('./scope');
    return {
      mayReach: (id) => scope.mayReach(user, id),
      mayReadJob: (id) => scope.mayRead(user, id, 'job'),
      isReadOnly: (id) => scope.isReadOnly(user, id),
    };
  }
  const flag = await db.get(`SELECT value FROM ${db.table('settings')} WHERE key = 'workshops_separate'`);
  const active = await readAll(db, `SELECT id, is_default, own_store, uses_store, store_opened FROM ${db.table('workshops')} WHERE active = TRUE ORDER BY id`);
  const enabled = flag?.value === '1' && active.length > 1;
  const headOffice = user?.roles?.includes('admin') || hasCap(user, 'workshops.all');
  const contextWorkshop = !user?.isAllSitesMode && user?.activeStoreId && user?.activeWorkshopId;
  let reachable = contextWorkshop ? [contextWorkshop] : null;
  if (!reachable && enabled && !headOffice) {
    const fallback = active.find((w) => w.is_default)?.id || active[0]?.id;
    const home = (!user?.isAllSitesMode && user?.activeWorkshopId) || active.find((w) => w.id === user?.workshop_id)?.id || fallback;
    if (hasCap(user, 'stores.grn.receive', 'stores.issue')) {
      const day = today();
      const storeOf = (w) => w?.own_store && (!w.store_opened || w.store_opened <= day) ? w.id : w?.uses_store || fallback;
      const store = storeOf(active.find((w) => w.id === home));
      const served = active.filter((w) => storeOf(w) === store).map((w) => w.id);
      if (served.length !== active.length) reachable = [home, ...served];
    } else {
      reachable = [home];
    }
  }
  const mayReach = (id) => !reachable || reachable.includes(id);
  return {
    mayReach,
    mayReadJob: (id) => mayReach(id) || hasCap(user, 'jobs.view_other_workshops'),
    isReadOnly: (id) => enabled && !headOffice && !mayReach(id),
  };
}

module.exports = { forAsset, recordEdit, scopeFor };
