'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');

function loadAssetBridgeInPgMode({ coreDbImpl, workshopDbImpl, hConnImpl }) {
  const path = require('node:path');
  const root = path.resolve(__dirname, '../..');
  const assetBridgePath = require.resolve(path.join(root, 'src/hydraulic/assetBridge.js'));
  const hDbPath = require.resolve(path.join(root, 'src/hydraulic/db.js'));
  const w1DbPath = require.resolve(path.join(root, 'src/db/index.js'));
  const adapterPath = require.resolve(path.join(root, 'src/db/adapter.js'));
  const runtimePath = require.resolve(path.join(root, 'src/db/runtime.js'));

  const saved = new Map();
  for (const p of [assetBridgePath, hDbPath, w1DbPath, adapterPath, runtimePath]) {
    saved.set(p, require.cache[p]);
    delete require.cache[p];
  }

  // Stub legacy sync w1Db to throw the exact PostgreSQL-mode error if touched
  const syncTrap = (fn) => () => {
    throw new Error(`Legacy synchronous db.${fn}() is unavailable in PostgreSQL mode; use an async repo under src/db/repos/.`);
  };
  require.cache[w1DbPath] = {
    id: w1DbPath,
    filename: w1DbPath,
    loaded: true,
    exports: { get: syncTrap('get'), all: syncTrap('all'), run: syncTrap('run') },
  };
  require.cache[adapterPath] = {
    id: adapterPath,
    filename: adapterPath,
    loaded: true,
    exports: { clientName: 'postgres' },
  };
  require.cache[runtimePath] = {
    id: runtimePath,
    filename: runtimePath,
    loaded: true,
    exports: {
      coreDb: () => coreDbImpl,
      workshopDb: async () => workshopDbImpl,
    },
  };
  require.cache[hDbPath] = {
    id: hDbPath,
    filename: hDbPath,
    loaded: true,
    exports: hConnImpl,
  };

  const bridge = require(assetBridgePath);
  const restore = () => {
    for (const [p, entry] of saved.entries()) {
      if (entry) require.cache[p] = entry;
      else delete require.cache[p];
    }
  };
  return { bridge, restore };
}

function requestJson(server, method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path: urlPath,
        method,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }
          : {},
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => { data += chunk; });
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, body: JSON.parse(data) });
          } catch (e) {
            resolve({ status: res.statusCode, body: data });
          }
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('POST /api/machines/ensure-for-w1-asset works in PostgreSQL mode without touching legacy w1Db', async (t) => {
  const machines = [];
  const customers = [{ CustomerID: 1, Name: 'Internal / Own Fleet', Kind: 'internal' }];
  const executedSql = [];

  const hConnImpl = {
    client: 'postgres',
    _db: null,
    async query(sql, params = []) {
      if (/FROM Machines WHERE W1AssetID = \?/i.test(sql)) {
        return machines.filter((m) => m.W1AssetID === params[0]);
      }
      if (/FROM Machines WHERE UPPER\(Code\)/i.test(sql)) {
        return machines.filter(
          (m) => m.Code.toUpperCase() === String(params[0]).toUpperCase() || m.Name.toUpperCase() === String(params[1]).toUpperCase()
        );
      }
      if (/FROM Machines WHERE MachineID = \?/i.test(sql)) {
        return machines.filter((m) => m.MachineID === params[0]);
      }
      if (/FROM Customers WHERE Kind = 'internal'/i.test(sql)) {
        return customers;
      }
      return [];
    },
    async execute(sql, params = []) {
      executedSql.push({ sql, params });
      if (/INSERT INTO Machines/i.test(sql)) {
        assert.match(sql, /\bTRUE\b/, 'Active column must use boolean TRUE in PostgreSQL');
        const row = {
          MachineID: machines.length + 101,
          Code: params[0],
          Name: params[1],
          Kind: 'internal',
          CustomerID: params[2],
          Active: true,
          W1AssetID: params[3],
          LinkStatus: 'auto',
          LinkedBy: params[4],
        };
        machines.push(row);
        return { changes: 1, lastInsertRowid: row.MachineID };
      }
      return { changes: 1, lastInsertRowid: null };
    },
  };

  const coreDbImpl = {
    async get(sql, params = []) {
      if (/FROM core\.assets WHERE id = \?/i.test(sql) && params[0] === 42) {
        return { id: 42, code: 'LB-02', registration: 'LB-02', ec_code: 'EC-02', brand: 'CAT', type: 'Loader' };
      }
      return undefined;
    },
    async all() { return []; },
  };

  const { bridge, restore } = loadAssetBridgeInPgMode({
    coreDbImpl,
    workshopDbImpl: { schema: 'cw', get: async () => null, all: async () => [] },
    hConnImpl,
  });
  t.after(restore);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { username: 'tester' }; next(); });
  app.use(bridge.router);

  const server = await new Promise((res) => {
    const s = app.listen(0, '127.0.0.1', () => res(s));
  });
  t.after(() => server.close());

  // 1. First pick creates the machine
  const r1 = await requestJson(server, 'POST', '/api/machines/ensure-for-w1-asset', { w1AssetId: 42 });
  assert.equal(r1.status, 200);
  assert.equal(r1.body.ok, true);
  assert.equal(r1.body.created, true);
  assert.equal(r1.body.machine.Name, 'LB-02');
  assert.equal(r1.body.machine.W1AssetID, 42);

  // 2. Second pick reuses existing machine
  const r2 = await requestJson(server, 'POST', '/api/machines/ensure-for-w1-asset', { w1AssetId: 42 });
  assert.equal(r2.status, 200);
  assert.equal(r2.body.created, false);
  assert.equal(r2.body.machine.MachineID, r1.body.machine.MachineID);

  // 3. Missing asset returns 404 (not 500)
  const r3 = await requestJson(server, 'POST', '/api/machines/ensure-for-w1-asset', { w1AssetId: 9999 });
  assert.equal(r3.status, 404);
  assert.match(r3.body.error, /not found/i);
});

test('GET /api/w1-assets/search and /api/w1-jobcards/search support aliases, machineName, openOnly, and description in PG mode', async (t) => {
  const seenAssetQueries = [];
  const seenJobQueries = [];

  const coreDbImpl = {
    async get() { return undefined; },
    async all(sql, params = []) {
      seenAssetQueries.push({ sql, params });
      return [{ id: 42, code: 'LB-02', registration: 'LB-02', matched_alias: 'LB 02' }];
    },
  };

  const workshopDbImpl = {
    schema: 'cw',
    async get() { return null; },
    async all(sql, params = []) {
      seenJobQueries.push({ sql, params });
      return [{ id: 7, job_no: 'JC-007', status: 'IN_PROGRESS', description: 'Hydraulic boom hose burst', asset_code: 'LB-02' }];
    },
  };

  const hConnImpl = {
    client: 'postgres',
    _db: null,
    async query(sql, params = []) {
      if (/SELECT W1AssetID FROM Machines WHERE UPPER\(Name\)/i.test(sql) && params[0] === 'LB-02') {
        return [{ W1AssetID: 42 }];
      }
      return [];
    },
    async execute() { return { changes: 1, lastInsertRowid: null }; },
  };

  const { bridge, restore } = loadAssetBridgeInPgMode({ coreDbImpl, workshopDbImpl, hConnImpl });
  t.after(restore);

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.user = { username: 'tester' }; next(); });
  app.use(bridge.router);

  const server = await new Promise((res) => {
    const s = app.listen(0, '127.0.0.1', () => res(s));
  });
  t.after(() => server.close());

  const assetRes = await requestJson(server, 'GET', '/api/w1-assets/search?q=lb02&limit=15');
  assert.equal(assetRes.status, 200);
  assert.equal(assetRes.body.length, 1);
  assert.match(seenAssetQueries[0].sql, /core\.asset_aliases/i);
  assert.match(seenAssetQueries[0].sql, /code_norm ILIKE/i);

  const jobRes = await requestJson(server, 'GET', '/api/w1-jobcards/search?machineName=LB-02&openOnly=1&limit=30');
  assert.equal(jobRes.status, 200);
  assert.equal(jobRes.body[0].description, 'Hydraulic boom hose burst');
  assert.match(seenJobQueries[0].sql, /j\.description/i);
  assert.match(seenJobQueries[0].sql, /j\.asset_id = \?/i);
  assert.equal(seenJobQueries[0].params[0], 42);
});
