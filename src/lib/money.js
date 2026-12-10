'use strict';
// @ts-check

/** @typedef {import('../../shared/types/models').MoneyValue} MoneyValue */

/** @param {unknown} value @returns {number} */
function toCents(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  const scaled = Math.abs(n) * 100;
  return Math.sign(n) * Math.floor(scaled + Number.EPSILON * Math.max(1, scaled) + 0.5);
}

/** @param {unknown} cents @returns {number} */
function fromCents(cents) {
  return (Number.isSafeInteger(Number(cents)) ? Number(cents) : 0) / 100;
}

/** @param {unknown} quantity @param {unknown} unitAmount @returns {number} */
function multiply(quantity, unitAmount) {
  const q = Number(quantity);
  if (!Number.isFinite(q)) return 0;
  return fromCents(Math.sign(q) * Math.floor(Math.abs(q * toCents(unitAmount)) + 0.500000001));
}

/** @param {...unknown} amounts @returns {number} */
function add(...amounts) {
  return fromCents(amounts.reduce((sum, amount) => /** @type {number} */ (sum) + toCents(amount), 0));
}

/** @param {unknown} amount @param {unknown} rate @returns {number} */
function percent(amount, rate) {
  const cents = toCents(amount);
  const pct = Number(rate);
  if (!Number.isFinite(pct)) return 0;
  return fromCents(Math.sign(cents * pct) * Math.floor(Math.abs(cents * pct) / 100 + 0.500000001));
}

/** @param {unknown} cents @param {unknown} rate @returns {number} */
function applyFraction(cents, rate) {
  const n = Number(rate);
  if (!Number.isFinite(n)) return 0;
  return Math.sign(Number(cents) * n) * Math.floor(Math.abs(Number(cents) * n) + 0.500000001);
}

/** @param {unknown} amount @returns {number} */
function round(amount) { return fromCents(toCents(amount)); }

module.exports = { toCents, fromCents, multiply, add, percent, applyFraction, round };
