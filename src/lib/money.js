'use strict';

// Monetary values crossing the database/API boundary remain decimal LKR for
// compatibility. Calculations are performed in integer cents with HALF_UP.
function toCents(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const scaled = Math.abs(n) * 100;
  return Math.sign(n) * Math.floor(scaled + Number.EPSILON * Math.max(1, scaled) + 0.5);
}

function fromCents(cents) {
  return (Number.isSafeInteger(Number(cents)) ? Number(cents) : 0) / 100;
}

function multiply(quantity, unitAmount) {
  const q = Number(quantity);
  if (!Number.isFinite(q)) return 0;
  // Decimal rupee rates are converted to cents before extension; fractional
  // quantities are rounded once at the monetary line boundary.
  return fromCents(Math.sign(q) * Math.floor(Math.abs(q * toCents(unitAmount)) + 0.500000001));
}

function add(...amounts) {
  return fromCents(amounts.reduce((sum, amount) => sum + toCents(amount), 0));
}

function percent(amount, rate) {
  const cents = toCents(amount);
  const pct = Number(rate);
  if (!Number.isFinite(pct)) return 0;
  return fromCents(Math.sign(cents * pct) * Math.floor(Math.abs(cents * pct) / 100 + 0.500000001));
}

function applyFraction(cents, rate) {
  const n = Number(rate);
  if (!Number.isFinite(n)) return 0;
  return Math.sign(Number(cents) * n) * Math.floor(Math.abs(Number(cents) * n) + 0.500000001);
}

function round(amount) { return fromCents(toCents(amount)); }

module.exports = { toCents, fromCents, multiply, add, percent, applyFraction, round };
