'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const hydPg = require('../src/db/repos/hydraulicExtraPostgres');

test('normalizeLabourBillStatus maps legacy aliases and enforces PG check constraint statuses', () => {
  assert.equal(hydPg.normalizeLabourBillStatus('GENERATED'), 'GENERATED');
  assert.equal(hydPg.normalizeLabourBillStatus('PENDING'), 'GENERATED');
  assert.equal(hydPg.normalizeLabourBillStatus('REJECTED'), 'RETURNED');
  assert.equal(hydPg.normalizeLabourBillStatus('PAID'), 'CLOSED');
  assert.equal(hydPg.normalizeLabourBillStatus('CERTIFIED'), 'CERTIFIED');
  assert.equal(hydPg.normalizeLabourBillStatus('OM_APPROVED'), 'OM_APPROVED');
  assert.equal(hydPg.normalizeLabourBillStatus('HO_APPROVED'), 'HO_APPROVED');
  assert.throws(() => hydPg.normalizeLabourBillStatus('BOGUS_STATUS'), /Invalid labour bill status/);
});

test('nextLabourBillNoFromExisting increments monthly suffix rather than global row count', () => {
  const dt = new Date('2026-12-21T10:00:00Z');
  assert.equal(
    hydPg.nextLabourBillNoFromExisting(['LB/2026/10/001', 'LB/2026/12/001', 'LB/2026/12/002'], dt),
    'LB/2026/12/003'
  );
  assert.equal(
    hydPg.nextLabourBillNoFromExisting(['LB/2026/11/005'], dt),
    'LB/2026/12/001'
  );
});

test('computeLabourBillContentHash and computeApprovalRecordHash produce 64-char SHA-256 hex', () => {
  const items = [
    { InvoiceID: 12, InvoiceNo: 'HY-012', Crimping: 500, Welding: 0, Lathe: 0, Technical: 1000, LineTotal: 1500 },
  ];
  const contentHash = hydPg.computeLabourBillContentHash(items, { totalAmount: 1500, jobCount: 1 });
  assert.match(contentHash, /^[0-9a-f]{64}$/);
  const recHash = hydPg.computeApprovalRecordHash(
    '0'.repeat(64), 1, 'SYSTEM', 'GENERATE', 'admin', 'system', 'NONE', 'GENERATED', '2026-12-21T10:00:00Z', contentHash, 'test'
  );
  assert.match(recHash, /^[0-9a-f]{64}$/);
});

test('PG Labour Bills SQL uses BillItemID (never ItemID) and valid statuses only', () => {
  const repoSrc = fs.readFileSync(require.resolve('../src/db/repos/hydraulicExtraPostgres'), 'utf8');
  const routeSrc = fs.readFileSync(require.resolve('../src/hydraulic/routes/labourBills'), 'utf8');
  assert.doesNotMatch(repoSrc, /\bItemID\b/);
  assert.doesNotMatch(repoSrc, /VALUES\s*\(\?,\s*'PENDING'/);
  assert.doesNotMatch(routeSrc, /nextStatus:\s*'REJECTED'/);
  assert.doesNotMatch(routeSrc, /nextStatus:\s*'PAID'/);
  assert.doesNotMatch(routeSrc, /PDF export is not available in PostgreSQL mode/);
});

test('buildLabourBillsSummaryHtml renders PG-shaped bills, totals, Items drilldown, and Cumulative Profit Summary', () => {
  const { buildLabourBillsSummaryHtml } = require('../src/hydraulic/services/labourBillPdf');
  const bills = [
    {
      BillID: 1, BillNo: 'LB/2026/12/001', Status: 'CERTIFIED', PeriodFrom: '2026-12-01', PeriodTo: '2026-12-10',
      JobCount: 2, TotalAmount: 15000, CrimpingTotal: 10000, WeldingTotal: 3000, LatheTotal: 2000, TechTotal: 0,
      OurCost: 50000, OutsideTotal: 90000, SourcingProfit: 40000, GrossMarginPct: 44.4,
      Items: [
        { InvoiceNo: 'HY-001', InvoiceDate: '2026-12-02', Customer: 'Site A', HoseSize: '1/2"', Crimping: 10000, Welding: 3000, Lathe: 2000, LineTotal: 15000, OurCost: 50000, OutsideTotal: 90000, SourcingProfit: 40000, IsInternal: true, IsWarranty: false },
      ],
    },
  ];
  const summaryTotals = {
    billCount: 1, totalJobs: 2, analyzedJobs: 2, totalLabour: 15000,
    crimpingTotal: 10000, weldingLatheTotal: 5000, ourCost: 50000, outsideTotal: 90000, totalProfit: 40000, marginPct: 44.4,
  };
  const cumulativeSummary = {
    totalInvoicesIssued: 120, finalizedJobs: 110, cancelledInvoices: 5, revisedInvoices: 5,
    inLabourBillsCount: 80, priorPaidCount: 20, unbilledFinalizedCount: 10,
    firstInvoiceDate: '2026-01-05', lastInvoiceDate: '2026-12-21', firstInvoiceNo: 'HY-0001', lastInvoiceNo: 'HY-0120',
    ourCost: 1200000, materialCost: 900000, sundry: 100000, outsideTotal: 2100000,
    sourcingProfit: 900000, sourcingMarginPct: 42.9, totalLabourCharges: 200000,
  };
  const html = buildLabourBillsSummaryHtml(bills, summaryTotals, { includeJobs: true, cumulativeSummary });
  assert.match(html, /LB\/2026\/12\/001/);
  assert.match(html, /2 Jobs/);
  assert.match(html, /40,000\.00/);
  assert.match(html, /HY-001/);
  assert.match(html, /2,100,000\.00/);
});
