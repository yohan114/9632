'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  fuelDerivedUnits,
  computeFuelSanityAudit,
  resolveFuelNorm,
  resolveHireRate,
  resolveAllHireRates,
  resolveUnitBasis,
  isConfirmedBillStatus,
} = require('../src/db/repos/singleVehicleAnnualReportPostgres');

test('fuelDerivedUnits computes plausible HRS and KM bands accurately', () => {
  const hrNorm = resolveFuelNorm({ fuel_cons_econ: 4.3, fuel_cons_typ: 6.0, fuel_cons_heavy: 8.1, fuel_cons_basis: 'hr' }, null, 'HRS');
  const hrs = fuelDerivedUnits(450, hrNorm, 'HRS');
  assert.equal(hrs.typ, 75);
  assert.equal(hrs.min, 55.6);
  assert.equal(hrs.max, 104.7);

  const kmNorm = resolveFuelNorm({ fuel_cons_econ: 4.0, fuel_cons_typ: 3.0, fuel_cons_heavy: 2.0, fuel_cons_basis: 'km' }, null, 'KM');
  const kms = fuelDerivedUnits(500, kmNorm, 'KM');
  assert.equal(kms.typ, 1500);
  assert.equal(kms.min, 1000);
  assert.equal(kms.max, 2000);
});

test('computeFuelSanityAudit flags MINIMUM_BILLING_INFLATION & LOW_FUEL_HIGH_REVENUE on MG-13 scenario', () => {
  const norm = resolveFuelNorm({ fuel_cons_econ: 8.6, fuel_cons_typ: 11.5, fuel_cons_heavy: 14.0, fuel_cons_basis: 'hr' }, null, 'HRS');
  const fUnits = fuelDerivedUnits(230, norm, 'HRS');
  const audit = computeFuelSanityAudit({
    fuelLitres: 230,
    fuelCost: 82000,
    billedRevenue: 2316000,
    earnedRevenue: 103000,
    standbyTopup: 2213000,
    billableUnits: 240,
    fuelMaxUnits: fUnits.max,
    unfuelledBilledMonths: 0,
    norm,
    unitBasis: 'HRS',
  });
  assert.equal(audit.status, 'MINIMUM_BILLING_INFLATION');
  assert.equal(audit.validated, false);
  assert.ok(audit.flags.some((f) => f.code === 'MINIMUM_BILLING_INFLATION'));
  assert.ok(audit.flags.some((f) => f.code === 'LOW_FUEL_HIGH_REVENUE'));
  assert.equal(audit.revenue_gap_lkr, 2213000);
});

test('computeFuelSanityAudit marks normal well-utilized asset as FUEL_VALIDATED', () => {
  const norm = resolveFuelNorm({ fuel_cons_econ: 4.3, fuel_cons_typ: 6.0, fuel_cons_heavy: 8.1, fuel_cons_basis: 'hr' }, null, 'HRS');
  const fUnits = fuelDerivedUnits(6000, norm, 'HRS'); // typ 1000 hrs, max 1395 hrs
  const audit = computeFuelSanityAudit({
    fuelLitres: 6000,
    fuelCost: 2100000,
    billedRevenue: 3000000,
    earnedRevenue: 2800000,
    standbyTopup: 200000,
    billableUnits: 1070,
    fuelMaxUnits: fUnits.max,
    unfuelledBilledMonths: 0,
    norm,
    unitBasis: 'HRS',
  });
  assert.equal(audit.status, 'FUEL_VALIDATED');
  assert.equal(audit.validated, true);
});

test('resolveUnitBasis and resolveHireRate pick correct unit and rate from fleet_rental_rates', () => {
  const row = { fuel_cons_basis: 'hr', rate_basis: 'HOURLY', default_basis: 'WET', hr_wet_cents: 515000, hr_dry_cents: 380000 };
  assert.equal(resolveUnitBasis(row, {}, null), 'HRS');
  const rate = resolveHireRate(row, 'HRS', 0);
  assert.equal(rate.unit_rate, 5150);
  assert.equal(rate.basis, 'WET');

  const tiers = resolveAllHireRates({ hr_dry_cents: 435000, hr_wet_cents: 515000, hr_fw_cents: 965000 }, 'HRS');
  assert.deepEqual(tiers, { dry: 4350, wet: 5150, fully_wet: 9650 });
  assert.equal(resolveHireRate({ hr_dry_cents: 435000, hr_wet_cents: 515000, hr_fw_cents: 965000 }, 'HRS', 0, 'DRY').unit_rate, 4350);
  assert.equal(resolveHireRate({ hr_dry_cents: 435000, hr_wet_cents: 515000, hr_fw_cents: 965000 }, 'HRS', 0, 'FULLY_WET').unit_rate, 9650);

  assert.equal(isConfirmedBillStatus('FINAL'), true);
  assert.equal(isConfirmedBillStatus('ISSUED'), true);
  assert.equal(isConfirmedBillStatus('DRAFT'), false);
  assert.equal(isConfirmedBillStatus('VOID'), false);
});
