'use strict';

const { createAdapter, clientName } = require('./adapter');

let coreSqlite;
let coreSqlitePath;

// The split SQLite app stores identities and access rules in core.db. Keep an independent
// adapter connection so async transactions cannot absorb work from a legacy sync caller.
function coreDb() {
  if (clientName === 'sqlite') {
    const split = require('./multidb');
    if (split.isMultiDb()) {
      const file = split.getCoreDbPath();
      if (file !== coreSqlitePath) {
        if (coreSqlite) throw new Error('Close the runtime database before switching SQLite databases');
        coreSqlite = createAdapter(file);
        coreSqlitePath = file;
      }
      return coreSqlite.withSchema('core');
    }
  }
  return runtimeDb().withSchema('core');
}

let adapter;
const workshopSqlite = new Map();

async function workshopDb(user) {
  if (clientName === 'postgres') {
    const id = user?.activeWorkshopId || user?.workshop_id;
    if (!id) return runtimeDb().withSchema('cw');
    const row = await coreDb().get('SELECT code FROM core.workshops WHERE id = ?', [id]);
    const schema = row?.code.toLowerCase();
    if (schema !== 'cw' && schema !== 'mtr') {
      throw Object.assign(new Error('Workshop database is not available'), { status: 403 });
    }
    return runtimeDb().withSchema(schema);
  }
  const split = require('./multidb');
  if (!split.isMultiDb()) return runtimeDb().withSchema('core');
  const file = split.activeDb().name;
  const core = split.getCoreDbPath();
  if (file === core) return coreDb();
  const key = JSON.stringify([file, core]);
  if (!workshopSqlite.has(key)) workshopSqlite.set(key, createAdapter(file, core));
  return workshopSqlite.get(key).withSchema('cw');
}

function runtimeDb() {
  if (!adapter) adapter = createAdapter();
  return adapter;
}

async function closeRuntimeDb() {
  const current = [adapter, coreSqlite, ...workshopSqlite.values()].filter(Boolean);
  workshopSqlite.clear();
  adapter = undefined;
  coreSqlite = undefined;
  coreSqlitePath = undefined;
  await Promise.all(current.map((connection) => connection.close()));
}

module.exports = { runtimeDb, coreDb, workshopDb, closeRuntimeDb };
