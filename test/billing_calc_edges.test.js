'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const calc = require('../src/lib/billing/calc');
const money = require('../src/lib/money');

test('billing rounds half-cent rental and tax amounts to the next cent', () => {
  const result = calc.computeTotals({
    actualUnits: 1,
    minimumUnits: 0,
    rateCents: 0.5,
    rateBasis: 'd',
    billingMode: 'flat',
    ssclRate: 0.5,
    vatRate: 0.5,
  });

  assert.equal(result.rentalAmountCents, 1);
  assert.equal(result.subtotalCents, 1);
  assert.equal(result.ssclCents, 1);
  assert.equal(result.vatCents, 1);
  assert.equal(result.grandTotalCents, 3);
});

test('shared money helpers avoid binary addition drift and round split quantities per line', () => {
  assert.equal(money.add(0.1, 0.2), 0.3);
  assert.equal(money.multiply(0.5, 0.1), 0.05);
  assert.equal(money.add(money.multiply(0.5, 0.1), money.multiply(0.5, 0.1)), 0.1);
});

test('breakdown deductions clamp to rental and never make subtotal negative', () => {
  const result = calc.computeTotals({
    actualUnits: 4,
    minimumUnits: 0,
    rateCents: 100,
    billingMode: 'flat',
    breakdownDeductCents: 9999,
    fuelCostCents: 25,
    rateBasis: 'w',
  });

  assert.equal(result.rentalAmountCents, 400);
  assert.equal(result.breakdownDeductCents, 400);
  assert.equal(result.netRentalAmountCents, 0);
  assert.equal(result.subtotalCents, 25);
});

test('LKR conversion rounds decimal fractions to integer cents', () => {
  assert.equal(calc.lkrToCents(12.345), 1235);
  assert.equal(calc.lkrToCents(-1.005), -101);
  assert.equal(calc.centsToLkr(1235), 12.35);
});
