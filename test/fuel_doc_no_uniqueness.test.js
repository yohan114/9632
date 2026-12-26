'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { generateUniqueDocNo } = require('../src/lib/fuel/v2_helpers');

test('generateUniqueDocNo retries collisions until an unused document number is found', async () => {
  const existing = new Set(['FR-2026-100001', 'FR-2026-100002', 'FR-2026-100003']);
  const draws = [100001, 100002, 100003, 100004];
  let idx = 0;

  const docNo = await generateUniqueDocNo(
    async (candidate) => existing.has(candidate),
    {
      prefix: 'FR',
      year: '2026',
      digits: 6,
      randomInt: () => draws[idx++],
    },
  );

  assert.equal(docNo, 'FR-2026-100004');
  assert.equal(idx, 4);
});

test('generateUniqueDocNo falls back to hex suffix when numeric attempts are exhausted', async () => {
  const docNo = await generateUniqueDocNo(
    async (candidate) => /^FR-2026-\d{6}$/.test(candidate),
    {
      prefix: 'fr',
      year: 2026,
      digits: 6,
      maxAttempts: 3,
      randomInt: () => 555555,
    },
  );

  assert.match(docNo, /^FR-2026-[0-9A-F]{8}$/);
});

test('generateUniqueDocNo generates expected format for FR, FI, and FTR prefixes', async () => {
  for (const prefix of ['FR', 'FI', 'FTR']) {
    const docNo = await generateUniqueDocNo(async () => false, { prefix, year: '2026', digits: 6 });
    assert.match(docNo, new RegExp(`^${prefix}-2026-\\d{6}$`));
  }
});
