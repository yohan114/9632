'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

test('PostgreSQL 16 Oil and Fuel integration', { skip: !process.env.DATABASE_URL }, async (t) => {
  const express = require('express');
  const { runtimeDb, closeRuntimeDb } = require('../src/db/runtime');
  const { migratePostgres } = require('../src/db/postgres_migrate');
  const { errorHandler } = require('../src/lib/http');
  const db = runtimeDb();
  const marker = randomUUID();
  let server;
  t.after(async () => {
    try { if (server) await new Promise((resolve) => server.close(resolve)); }
    finally { await closeRuntimeDb(); }
  });
  assert.match((await db.get('SHOW server_version')).server_version, /^16\./);
  await migratePostgres(db);
  const insert = async (sql, ...args) => Number((await db.run(sql, args, { returning: 'id' })).lastInsertRowid);
  const adminId = await insert('INSERT INTO core.users (username, password_hash) VALUES (?, ?)', marker, 'not a login credential');
  const sites = {};
  for (const name of ['cw', 'mtr']) {
    const existing = await db.get('SELECT id FROM core.workshops WHERE UPPER(code) = ?', [name.toUpperCase()]);
    sites[name] = existing ? Number(existing.id) : await insert('INSERT INTO core.workshops (code, name) VALUES (?, ?)', name.toUpperCase(), name);
  }
  const app = express();
  app.use(express.json(), (req, _res, next) => {
    req.user = { id: adminId, roles: ['admin'], workshop_id: sites[req.headers['x-test-workshop']] };
    next();
  });
  app.use('/oil', require('../src/routes/oil'));
  app.use('/fuel/tanks', require('../src/routes/fuel_tanks'));
  app.use('/fuel', require('../src/routes/fuel'));
  app.use(errorHandler);
  await new Promise((resolve, reject) => { server = app.listen(0, '127.0.0.1', resolve).once('error', reject); });

  const productId = await insert('INSERT INTO core.products (code, name, unit) VALUES (?, ?, ?)', marker, 'PG Lubricant', 'L');
  const today = new Date().toISOString().slice(0, 10);
  for (const [site, opening] of [['cw', 90], ['mtr', 180]]) await t.test(`${site} oil receipts, fuel transfers and vehicle meter`, async () => {
    async function request(path, status, body, key) {
      const headers = { 'x-test-workshop': site };
      if (key) headers['idempotency-key'] = key;
      let fetchBody;
      if (body !== undefined) {
        if (typeof body === 'function') {
          fetchBody = body();
        } else {
          headers['content-type'] = 'application/json';
          fetchBody = JSON.stringify(body);
        }
      }
      const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
        method: body === undefined ? 'GET' : 'POST', headers, body: fetchBody,
      });
      const payload = await response.json();
      assert.equal(response.status, status, `${path}: ${JSON.stringify(payload)}`);
      return { payload, replayed: response.headers.get('Idempotent-Replayed') === 'true' };
    }
    async function replay(path, status, body) {
      const key = randomUUID();
      const results = await Promise.all([request(path, status, body, key), request(path, status, body, key)]);
      assert.deepEqual(results.map((r) => r.replayed).sort(), [false, true]);
      assert.deepEqual(results[0].payload, results[1].payload);
      return results[0].payload;
    }

    const receipt = await replay('/oil/ledger', 201, { product_id: productId, kind: 'receipt', qty: opening });
    assert.equal(receipt.ledger.balance_after, opening);
    assert.equal(Number((await db.get(`SELECT COUNT(*) AS n FROM ${site}.stock_ledger WHERE product_id = ?`, [productId])).n), 1);
    await db.run(`INSERT INTO ${site}.stock_ledger (product_id, kind, qty, balance_after, txn_date) VALUES (?, 'issue', -30, ?, ?)`,
      [productId, opening - 30, today]);
    const stock = (await request('/oil/balances', 200)).payload.find((p) => p.product_id === productId);
    assert.equal(stock.balance, opening - 30);
    const forecast = (await request('/oil/forecast', 200)).payload;
    assert.equal(forecast.window_days, 90);
    const product = forecast.products.find((p) => p.product_id === productId);
    assert.deepEqual([product.balance, product.consumption_window, product.days_of_cover], [opening - 30, 30, (opening - 30) * 3]);

    const source = `${marker}-${site}-src`;
    const dest = `${marker}-${site}-dst`;
    await request('/fuel/tanks', 201, { id: source, code: source, name: 'Source', currentLitres: 500 });
    await request('/fuel/tanks', 201, { id: dest, code: dest, name: 'Destination', currentLitres: 50 });
    const buildTransferForm = () => {
      const fd = new FormData();
      fd.append('sourceTankId', source);
      fd.append('destTankId', dest);
      fd.append('litres', '100');
      fd.append('requireApproval', 'true');
      fd.append('requestedDate', today);
      fd.append('mrnNo', `MRN-${site.toUpperCase()}-100`);
      fd.append('requestDoc', new Blob(['%PDF-1.4\n%test\n'], { type: 'application/pdf' }), 'mrn.pdf');
      return fd;
    };
    const transfer = await replay('/fuel/tank-transfers', 201, buildTransferForm);
    assert.equal(transfer.requested_at.slice(0, 10), today);
    assert.equal(transfer.status, 'PENDING');
    const url = `/fuel/tank-transfers/${transfer.id}`;
    assert.equal((await replay(`${url}/review`, 200, { action: 'approve' })).status, 'APPROVED');
    assert.equal((await replay(`${url}/dispatch`, 200, { dispatchedLitres: 100 })).status, 'IN_TRANSIT');
    assert.equal((await replay(`${url}/receive`, 200, { receivedLitres: 95 })).status, 'RECEIVED');
    assert.equal((await request(`/fuel/tanks/${dest}`, 200)).payload.tank.current_litres, 145);
    await request('/fuel/tank-transfers/bootstrap', 200);
    const dip = await replay(`/fuel/tanks/${dest}/dip`, 200, { dipLitres: 145 });
    assert.equal((await replay(`/fuel/tanks/dips/${dip.id}/reconcile`, 200, { note: 'Verified' })).dip.reconciled, 1);
    await request('/fuel/prices', 200, { fuelType: 'AUTO_DIESEL', pricePerLitreCents: 39000, effectiveDate: today });
    assert.equal((await request('/fuel/prices/lookup', 200)).payload.pricePerLitreCents, 39000);
    await request('/fuel/prices', 200);

    const assetCode = `${marker}-${site}`;
    const assetId = await insert('INSERT INTO core.assets (code, code_norm) VALUES (?, ?)', assetCode, assetCode.toUpperCase().replaceAll('-', ''));
    const fuelRequest = await replay('/fuel/requests', 201, { assetCode, requestedLitres: 20, sourceMode: 'TANK', targetTankId: dest,
      meterReading: 250, requestDate: today });
    const requestId = fuelRequest.id;
    if (fuelRequest.status === 'PENDING') await request(`/fuel/requests/${requestId}/review`, 200, { action: 'approve' });
    const issue = await replay('/fuel/issues', 201, { fuelRequestId: requestId, assetCode, litres: 20, meterReading: 250, meterType: 'KM' });
    assert.equal(issue.meter_reading, 250);
    assert.equal((await request(`/fuel/tanks/${dest}`, 200)).payload.tank.current_litres, 125);
    assert.equal(Number((await db.get('SELECT running_km FROM core.assets WHERE id = ?', [assetId])).running_km), 250);
    assert.equal(Number((await db.get('SELECT COUNT(*) AS n FROM core.fuel_issues WHERE asset_id = ?', [assetId])).n), 1);
    assert.equal(Number((await db.get('SELECT COUNT(*) AS n FROM core.meter_readings WHERE asset_id = ?', [assetId])).n), 1);
    const correction = await replay('/fuel/corrections', 201, { fuelIssueId: issue.id, correctionType: 'EDIT', newMeter: 225,
      reason: 'Rechecked the meter' });
    if (correction.status === 'PENDING') await replay(`/fuel/corrections/${correction.id}/review`, 200, { action: 'approve' });
    assert.equal(Number((await db.get('SELECT running_km FROM core.assets WHERE id = ?', [assetId])).running_km), 225);
    await request('/fuel/alerts', 200);
  });
});
