'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  isGalagedaraProtected,
  computeBreakdownDaysInMonth,
} = require('../src/db/repos/smartBillRebuilderPostgres');

test('isGalagedaraProtected locks Galagedara project IDs (12, 38) and names, while allowing non-Galagedara sites', () => {
  assert.equal(isGalagedaraProtected(12, 'Galagedara Site'), true);
  assert.equal(isGalagedaraProtected(38, 'CEP-03 F (Galagedara)'), true);
  assert.equal(isGalagedaraProtected(999, 'CEP-03 F (Galagedara)'), true);
  assert.equal(isGalagedaraProtected(null, 'CEP-03 2F Site'), true);
  assert.equal(isGalagedaraProtected(1, 'Badalgama Plant'), false);
  assert.equal(isGalagedaraProtected(43, 'EP I-Road Lot-04'), false);
  assert.equal(isGalagedaraProtected(null, 'CEP-03 Wadakada'), false);
});

test('computeBreakdownDaysInMonth clips job card intervals accurately to month boundaries', () => {
  const jobs = [
    { start_date: '2026-06-28', end_date: '2026-07-05' },
    { start_date: '2026-07-20', end_date: '2026-07-22' },
  ];
  // July has 5 days (Jul 1..5) + 3 days (Jul 20..22) = 8 days
  assert.equal(computeBreakdownDaysInMonth(jobs, 2026, 7), 8);
  // June has 3 days (Jun 28..30)
  assert.equal(computeBreakdownDaysInMonth(jobs, 2026, 6), 3);
});
