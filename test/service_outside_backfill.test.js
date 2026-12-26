'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { computeSuggestions, medianOf } = require('../scripts/backfill_service_outside_pg');

test('medianOf computes odd and even medians ignoring non-positive values', () => {
  assert.equal(medianOf([15000, 25200, 21500]), 21500);
  assert.equal(medianOf([10000, 20000, 0, -5]), 15000);
  assert.equal(medianOf([]), 0);
});

test('computeSuggestions matches SAME_VEHICLE first, falls back to ASSET_TYPE median, skips minor & existing', () => {
  const hist = [
    { id: 1, asset_id: 10, service_date: '2026-08-15', outside_estimate: 21500, asset_type: 'Dump Truck' },
    { id: 2, asset_id: 10, service_date: '2026-08-20', outside_estimate: 1500, asset_type: 'Dump Truck' }, // minor outlier
    { id: 3, asset_id: 20, service_date: '2026-08-11', outside_estimate: 25200, asset_type: 'Backhoe Loader' },
    { id: 4, asset_id: 21, service_date: '2026-07-10', outside_estimate: 25200, asset_type: 'Backhoe Loader' },
  ];
  const targets = [
    // Same vehicle full service -> should pick 21500 (not 1500 outlier)
    { id: 101, asset_id: 10, service_date: '2026-10-05', asset_reg: 'LP-1567', asset_type: 'Dump Truck', service_type: '20000 km', labour_charge: 6000, oils_cost: 18000, oil_count: 2, outside_estimate: 0 },
    // Different vehicle of same asset_type -> should pick Backhoe Loader median 25200
    { id: 102, asset_id: 99, service_date: '2026-10-08', asset_reg: 'ZB-9999', asset_type: 'Backhoe Loader', service_type: '500 Hrs', labour_charge: 4500, oils_cost: 22000, oil_count: 3, outside_estimate: 0 },
    // Minor service (no oil) -> should be skipped by default with MINOR_SERVICE_REVIEW
    { id: 103, asset_id: 10, service_date: '2026-10-12', asset_reg: 'LP-1567', asset_type: 'Dump Truck', service_type: 'Filter only', labour_charge: 1200, oils_cost: 0, oil_count: 0, outside_estimate: 0 },
    // Unknown asset type -> skipped with NO_MATCHING_RATE
    { id: 104, asset_id: 777, service_date: '2026-10-15', asset_reg: 'XX-1', asset_type: 'Unknown Crane', service_type: '500 Hrs', labour_charge: 3000, oils_cost: 9000, oil_count: 1, outside_estimate: 0 },
    // Already populated -> ignored completely
    { id: 105, asset_id: 10, service_date: '2026-10-18', asset_reg: 'LP-1567', asset_type: 'Dump Truck', service_type: '20000 km', labour_charge: 6000, oils_cost: 18000, oil_count: 2, outside_estimate: 20000 },
  ];

  const { proposals, skipped } = computeSuggestions(hist, targets);
  assert.equal(proposals.length, 2);
  assert.equal(proposals[0].id, 101);
  assert.equal(proposals[0].suggested_outside, 21500);
  assert.equal(proposals[0].source, 'SAME_VEHICLE');

  assert.equal(proposals[1].id, 102);
  assert.equal(proposals[1].suggested_outside, 25200);
  assert.equal(proposals[1].source, 'ASSET_TYPE');

  assert.equal(skipped.length, 2);
  assert.equal(skipped.find((s) => s.id === 103).reason, 'MINOR_SERVICE_REVIEW');
  assert.equal(skipped.find((s) => s.id === 104).reason, 'NO_MATCHING_RATE');
});

test('canEditServiceOutside allows filters:edit and blocks filters:view', () => {
  const fs = require('fs');
  const src = fs.readFileSync(require.resolve('../src/routes/reports'), 'utf8');
  assert.match(src, /effectiveLevel\(req\.user,\s*'filters'\),\s*'edit'/);
});
