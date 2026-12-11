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

function runtimeDb() {
  if (!adapter) adapter = createAdapter();
  return adapter;
}

async function closeRuntimeDb() {
  const current = [adapter, coreSqlite].filter(Boolean);
  adapter = undefined;
  coreSqlite = undefined;
  coreSqlitePath = undefined;
  await Promise.all(current.map((connection) => connection.close()));
}

module.exports = { runtimeDb, coreDb, closeRuntimeDb };
