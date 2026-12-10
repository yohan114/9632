'use strict';

const { createAdapter } = require('./adapter');

let adapter;

function runtimeDb() {
  if (!adapter) adapter = createAdapter();
  return adapter;
}

async function closeRuntimeDb() {
  if (!adapter) return;
  const current = adapter;
  adapter = undefined;
  await current.close();
}

module.exports = { runtimeDb, closeRuntimeDb };
