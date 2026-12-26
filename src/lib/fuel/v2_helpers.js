'use strict';

/**
 * Pure fuel-domain helpers (code normalization, meter type inference, consumption band math,
 * and collision-safe document number generation). Zero database dependencies.
 */

const crypto = require('node:crypto');

async function generateUniqueDocNo(existsFn, {
  prefix,
  year = new Date().getFullYear(),
  digits = 6,
  maxAttempts = 25,
  randomInt = crypto.randomInt,
} = {}) {
  const safePrefix = String(prefix || 'DOC').trim().toUpperCase();
  const safeYear = String(year).slice(0, 4);
  const safeDigits = Math.max(4, Math.min(9, Number(digits) || 6));
  const min = 10 ** (safeDigits - 1);
  const max = 10 ** safeDigits;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const num = randomInt(min, max);
    const candidate = `${safePrefix}-${safeYear}-${num}`;
    if (!(await existsFn(candidate))) return candidate;
  }

  // Fallback with 8 hex chars (4B space) if all numeric retries somehow collided
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const suffix = crypto.randomBytes(4).toString('hex').toUpperCase();
    const candidate = `${safePrefix}-${safeYear}-${suffix}`;
    if (!(await existsFn(candidate))) return candidate;
  }

  throw new Error(`Unable to allocate unique ${safePrefix} document number after retries`);
}

function squashCode(s) {
  return String(s || '').trim().toUpperCase().replace(/[-\s/().]/g, '');
}

function inferMeterType(asset, rateCard) {
  if (rateCard && rateCard.fuel_cons_basis === 'km') return 'KM';
  if (rateCard && rateCard.fuel_cons_basis === 'hr') return 'HOURS';
  if (rateCard && rateCard.rate_basis === 'KM') return 'KM';
  const cat = String((asset && (asset.category || asset.type || asset.category_name)) || '').toUpperCase();
  const code = String((asset && (asset.code || asset.ec_code)) || '').toUpperCase();
  if (/EXCAVATOR|LOADER|BACKHOE|GRADER|ROLLER|CRANE|FORKLIFT|GENERATOR|MIXER|BOWSER|BOOM|PUMP\s*TRUCK|TRACTOR/.test(cat)) {
    return 'HOURS';
  }
  if (
    /DUMP|TIPPER|DOUBLE\s*CAB|SINGLE\s*CAB|CREW\s*CAB|PICKUP|LORRY\s*TRAILER|TRAILER|VAN|PRIME\s*MOVER|\bBED\b|BICYCLE|BIKE|BOLERO/.test(cat) ||
    /^(DT|DC|SC|HCC|BD|MB|VN|LT|TR|PM)-/.test(code)
  ) {
    return 'KM';
  }
  return 'HOURS';
}

function toDisplayRate(storageRate, basis) {
  if (storageRate == null || !Number.isFinite(storageRate) || storageRate <= 0) return null;
  return basis === 'km' ? 1 / storageRate : storageRate;
}

function fromDisplayRate(displayRate, basis) {
  const n = Number(displayRate);
  if (!Number.isFinite(n) || n <= 0) return null;
  return basis === 'km' ? 1 / n : n;
}

function classifyConsumption(actualStorageRate, econ, typ, heavy) {
  if (typ == null && heavy == null && econ == null) return 'NO_BAND';
  if (actualStorageRate == null || actualStorageRate <= 0) return 'NO_METER';
  if (heavy != null && actualStorageRate > heavy) return 'OVER';
  if (typ != null && actualStorageRate > typ) return 'HEAVY';
  if (econ != null && actualStorageRate < econ) return 'BELOW_ECON';
  return 'NORMAL';
}

module.exports = {
  squashCode,
  inferMeterType,
  toDisplayRate,
  fromDisplayRate,
  classifyConsumption,
  classifyBand: classifyConsumption,
  generateUniqueDocNo,
};
