'use strict';

/**
 * Integration tests for Hydraulic Labour Bills Workflow:
 *   - Bill-by-bill Total Profit & Total Jobs enrichment on GET /api/hydraulic/labour-bills
 *   - Consolidated Bill-by-Bill Executive Summary Printed PDF / HTML (/summary/html & /summary/pdf)
 *   - Filtering (?status=, ?ids=, ?order=asc|desc, ?includeJobs=1)
 *   - Enhanced individual bill print HTML (/api/hydraulic/labour-bills/:id/html)
 *   - RBAC / Default-Deny Authorization enforcement
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-hyd-lb-sum-'));
const srcHydDb = path.join(__dirname, '..', 'data', 'hydraulic.db');
const srcHydKey = path.join(__dirname, '..', 'data', 'hydraulic_labour_bill.key');
const tmpHydDb = path.join(tmpDir, 'hydraulic.db');
const tmpHydKey = path.join(tmpDir, 'hydraulic_labour_bill.key');

fs.copyFileSync(srcHydDb, tmpHydDb);
if (fs.existsSync(srcHydKey)) fs.copyFileSync(srcHydKey, tmpHydKey);

process.env.NODE_ENV = 'test';
process.env.MULTIDB = '0';
process.env.DB_PATH = path.join(tmpDir, 'wo.db');
process.env.HYDRAULIC_ENABLED = '1';
process.env.HYDRAULIC_DB = tmpHydDb;
process.env.HYDRAULIC_LABOUR_BILL_KEY_PATH = tmpHydKey;
process.env.BACKUP_DIR = path.join(tmpDir, 'backups');
process.env.UPLOAD_DIR = path.join(tmpDir, 'uploads');
process.env.CEYPETCO_SYNC_ENABLED = '0';

const w1Db = require('../src/db');
const auth = require('../src/lib/auth');

w1Db.migrate();
for (const [name, label] of [
  ['admin', 'Administrator'],
  ['viewer', 'Viewer'],
]) {
  w1Db.run('INSERT OR IGNORE INTO roles (name, label) VALUES (?, ?)', name, label);
}

const app = require('../src/server');
const hydraulic = require('../src/hydraulic');

let server;
let baseUrl;

function createUser(username, password, roleNames) {
  const hash = auth.hashPassword(password);
  const info = w1Db.run(
    'INSERT INTO users (username, full_name, password_hash, active, must_change_password) VALUES (?, ?, ?, 1, 0)',
    username, username, hash
  );
  const uid = Number(info.lastInsertRowid);
  for (const rName of roleNames) {
    const role = w1Db.get('SELECT id FROM roles WHERE name = ?', rName);
    w1Db.run('INSERT OR IGNORE INTO user_roles (user_id, role_id) VALUES (?, ?)', uid, role.id);
  }
  return uid;
}

async function login(username, password) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password }),
  });
  const cookie = (res.headers.get('set-cookie') || '').split(';')[0];
  return { status: res.status, cookie };
}

test('Hydraulic Labour Bills: Bill-by-Bill Total Profit, Total Jobs & Summary PDF', async (t) => {
  await hydraulic.init({ startSchedulers: false, backup: false, log: () => {} });

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      baseUrl = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });

  t.after(async () => {
    if (server) await new Promise((r) => server.close(r));
    try { hydraulic.shutdown(); } catch {}
    try { w1Db.rawDb.close(); } catch {}
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  });

  createUser('lb_admin', 'StrongAdminPass123!', ['admin']);
  const noHydUid = createUser('lb_nohyd', 'NoHydPass123!', ['viewer']);
  // Explicitly revoke hydraulic section access for lb_nohyd
  w1Db.run("INSERT OR REPLACE INTO user_permissions (user_id, section, level) VALUES (?, 'hydraulic', 'none')", noHydUid);

  const admin = await login('lb_admin', 'StrongAdminPass123!');
  const noHyd = await login('lb_nohyd', 'NoHydPass123!');
  assert.strictEqual(admin.status, 200);
  assert.strictEqual(noHyd.status, 200);

  let billsList;

  await t.test('1. GET /api/hydraulic/labour-bills returns per-bill SourcingProfit, JobCount & summaryTotals', async () => {
    const res = await fetch(`${baseUrl}/api/hydraulic/labour-bills`, {
      headers: { Cookie: admin.cookie },
    });
    assert.strictEqual(res.status, 200);
    const data = await res.json();
    assert.ok(Array.isArray(data.bills) && data.bills.length >= 6, 'Should include all 6 synced labour bills');
    assert.ok(data.summaryTotals, 'Should include consolidated summaryTotals');

    billsList = data.bills;
    const sumJobs = data.bills.reduce((s, b) => s + Number(b.JobCount || 0), 0);
    const sumProfit = Math.round(data.bills.reduce((s, b) => s + Number(b.SourcingProfit || 0), 0) * 100) / 100;
    const sumLabour = Math.round(data.bills.reduce((s, b) => s + Number(b.TotalAmount || 0), 0) * 100) / 100;

    assert.strictEqual(data.summaryTotals.billCount, data.bills.length);
    assert.strictEqual(data.summaryTotals.totalJobs, sumJobs);
    assert.strictEqual(data.summaryTotals.totalLabour, sumLabour);
    assert.strictEqual(data.summaryTotals.totalProfit, sumProfit);
    assert.ok(data.summaryTotals.totalJobs >= 44, 'Expected at least 44 jobs across the 6 bills');
    assert.ok(data.summaryTotals.totalProfit > 200000, 'Expected consolidated sourcing profit > Rs. 200,000');

    // Every individual bill has positive sourcing profit & valid margin
    const decBill = data.bills.find((b) => b.BillNo === 'LB/2026/12/001');
    assert.ok(decBill, 'LB/2026/12/001 must exist');
    assert.strictEqual(decBill.JobCount, 7);
    assert.strictEqual(decBill.SourcingProfit, 28399.15);
    assert.strictEqual(decBill.GrossMarginPct, 44.4);
  });

  await t.test('2. GET /api/hydraulic/labour-bills/summary/html renders bill-by-bill Total Profit & Total Jobs', async () => {
    const res = await fetch(`${baseUrl}/api/hydraulic/labour-bills/summary/html`, {
      headers: { Cookie: admin.cookie },
    });
    assert.strictEqual(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/html/i);
    const html = await res.text();

    assert.match(html, /Bill-by-Bill Total Profit &amp; Total Jobs Executive Summary/i);
    assert.match(html, /LB\/2026\/12\/001/);
    assert.match(html, /LB\/2026\/10\/001/);
    assert.match(html, /GRAND TOTAL \(6 BILLS\)/);
    assert.match(html, /44 Jobs/);
    assert.match(html, /268,621\.94/);
    assert.match(html, /52\.5%/);
    // Cumulative Day-1 All-Jobs reconciliation row in Summary HTML
    assert.match(html, /75 Finalized Jobs/);
    assert.match(html, /82 Total Invoices Issued/);
    assert.match(html, /439,630\.66/);
    // Compact mode (includeJobs not set) must NOT include Section 2 job appendix
    assert.ok(!html.includes('2. PER-BILL ITEMIZED JOBS'), 'Compact summary should omit per-bill job appendix by default');
  });

  await t.test('3. Summary HTML supports ?ids=, ?status=, ?order=asc, and ?includeJobs=1', async () => {
    const twoIds = billsList.slice(0, 2).map((b) => b.BillID);
    const res = await fetch(
      `${baseUrl}/api/hydraulic/labour-bills/summary/html?ids=${twoIds.join(',')}&order=asc&includeJobs=1&label=Selected%202%20Bills`,
      { headers: { Cookie: admin.cookie } }
    );
    assert.strictEqual(res.status, 200);
    const html = await res.text();
    assert.match(html, /Selected 2 Bills/);
    assert.match(html, /GRAND TOTAL \(2 BILLS\)/);
    assert.match(html, /2\. PER-BILL ITEMIZED JOBS/);
    assert.match(html, /SUBTOTAL — LB\/2026\/12\/001/);

    // Chronological order: LB/2026/11/001 appears before LB/2026/12/001
    const idx11 = html.indexOf('LB/2026/11/001');
    const idx12 = html.indexOf('LB/2026/12/001');
    assert.ok(idx11 > 0 && idx12 > 0 && idx11 < idx12, 'order=asc must place older bill first');

    // Status filter
    const genRes = await fetch(`${baseUrl}/api/hydraulic/labour-bills/summary/html?status=GENERATED`, {
      headers: { Cookie: admin.cookie },
    });
    assert.strictEqual(genRes.status, 200);
    const genHtml = await genRes.text();
    assert.match(genHtml, /GRAND TOTAL \(2 BILLS\)/);
    assert.match(genHtml, /11 Jobs/);
  });

  await t.test('4. Summary PDF endpoint serves PDF buffer or print-ready HTML fallback cleanly', async () => {
    const res = await fetch(`${baseUrl}/api/hydraulic/labour-bills/summary/pdf`, {
      headers: { Cookie: admin.cookie, Accept: 'text/html,application/pdf' },
    });
    assert.strictEqual(res.status, 200);
    const ct = res.headers.get('content-type') || '';
    assert.ok(/application\/pdf|text\/html/i.test(ct), `Unexpected content-type: ${ct}`);
  });

  await t.test('5. Single-bill printed HTML prominently shows current-bill & Day-1 cumulative Gross Profit and Total Jobs', async () => {
    const decBill = billsList.find((b) => b.BillNo === 'LB/2026/12/001');
    const res = await fetch(`${baseUrl}/api/hydraulic/labour-bills/${decBill.BillID}/html`, {
      headers: { Cookie: admin.cookie },
    });
    assert.strictEqual(res.status, 200);
    const html = await res.text();
    // Current bill metrics
    assert.match(html, /This Bill Jobs/);
    assert.match(html, /7 Jobs/);
    assert.match(html, /This Bill Gross Profit/);
    assert.match(html, /28,399\.15/);
    assert.match(html, /BILL TOTAL \(7 JOBS\)/);
    assert.match(html, /TOTAL \(7 JOBS\)/);
    // Day-1-to-Bill cumulative metrics (82 invoices issued / 75 finalized jobs / Rs. 439,630.66)
    assert.match(html, /Cumulative Workshop Performance — Day 1 to Bill Date/);
    assert.match(html, /75 Finalized Jobs/);
    assert.match(html, /82 Total Invoices Issued/);
    assert.match(html, /439,630\.66/);
    assert.match(html, /51\.4%/);
    assert.match(html, /400,390\.58/);
    assert.match(html, /CUMULATIVE TO DATE \(75 FINALIZED JOBS · 82 INVOICES ISSUED/);

    // Respects ?cumulative=false opt-out
    const noCumRes = await fetch(`${baseUrl}/api/hydraulic/labour-bills/${decBill.BillID}/html?cumulative=false`, {
      headers: { Cookie: admin.cookie },
    });
    assert.strictEqual(noCumRes.status, 200);
    const noCumHtml = await noCumRes.text();
    assert.ok(!noCumHtml.includes('Cumulative Workshop Performance'), 'cumulative=false must omit cumulative band');
    assert.ok(!noCumHtml.includes('CUMULATIVE TO DATE (75 FINALIZED JOBS'), 'cumulative=false must omit cumulative footer row');
  });

  await t.test('6. GET /api/hydraulic/labour-bills/:id returns accurate cumulativeSummary for latest & historical bills', async () => {
    const decBill = billsList.find((b) => b.BillNo === 'LB/2026/12/001');
    const decRes = await fetch(`${baseUrl}/api/hydraulic/labour-bills/${decBill.BillID}`, {
      headers: { Cookie: admin.cookie },
    });
    assert.strictEqual(decRes.status, 200);
    const decData = await decRes.json();
    assert.ok(decData.cumulativeSummary, 'cumulativeSummary must be present');
    assert.strictEqual(decData.cumulativeSummary.totalInvoicesIssued, 82);
    assert.strictEqual(decData.cumulativeSummary.finalizedJobs, 75);
    assert.strictEqual(decData.cumulativeSummary.cancelledInvoices, 6);
    assert.strictEqual(decData.cumulativeSummary.revisedInvoices, 1);
    assert.strictEqual(decData.cumulativeSummary.inLabourBillsCount, 44);
    assert.strictEqual(decData.cumulativeSummary.priorPaidCount, 30);
    assert.strictEqual(decData.cumulativeSummary.unbilledFinalizedCount, 1);
    assert.strictEqual(decData.cumulativeSummary.ourCost, 415930.07);
    assert.strictEqual(decData.cumulativeSummary.outsideTotal, 855560.73);
    assert.strictEqual(decData.cumulativeSummary.sourcingProfit, 439630.66);
    assert.strictEqual(decData.cumulativeSummary.sourcingMarginPct, 51.4);
    assert.strictEqual(decData.cumulativeSummary.billedGrossProfit, 400390.58);

    // Historical bill LB/2026/10/001 (PeriodTo 2026-09-28): 53 issued / 46 finalized
    const oct1Bill = billsList.find((b) => b.BillNo === 'LB/2026/10/001');
    const oct1Res = await fetch(`${baseUrl}/api/hydraulic/labour-bills/${oct1Bill.BillID}`, {
      headers: { Cookie: admin.cookie },
    });
    assert.strictEqual(oct1Res.status, 200);
    const oct1Data = await oct1Res.json();
    assert.strictEqual(oct1Data.cumulativeSummary.totalInvoicesIssued, 53);
    assert.strictEqual(oct1Data.cumulativeSummary.finalizedJobs, 46);
    assert.strictEqual(oct1Data.cumulativeSummary.sourcingProfit, 236823.8);
  });

  await t.test('7. RBAC: unauthenticated gets 401; user without Hydraulic access gets 403', async () => {
    const unauth = await fetch(`${baseUrl}/api/hydraulic/labour-bills/summary/html`);
    assert.strictEqual(unauth.status, 401);

    const forbidHtml = await fetch(`${baseUrl}/api/hydraulic/labour-bills/summary/html`, {
      headers: { Cookie: noHyd.cookie },
    });
    assert.strictEqual(forbidHtml.status, 403);

    const forbidPdf = await fetch(`${baseUrl}/api/hydraulic/labour-bills/summary/pdf`, {
      headers: { Cookie: noHyd.cookie, Accept: 'text/html' },
    });
    assert.strictEqual(forbidPdf.status, 403);
  });
});
