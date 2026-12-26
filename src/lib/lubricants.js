'use strict';

// Pure lubricant normalization & async PostgreSQL alias lookup.

function normLube(name) {
  return String(name == null ? '' : name)
    .toUpperCase()
    .replace(/\(\s*TO\b[^)]*\)/g, ' ')
    .replace(/[^A-Z0-9]/g, '');
}

const displayName = (name) => String(name == null ? '' : name)
  .replace(/\(\s*[Tt][Oo]\b[^)]*\)/g, ' ')
  .replace(/\s{2,}/g, ' ')
  .trim();

async function isLubricantAsync(repo, text, on) {
  const norm = normLube(text);
  if (!norm || norm.includes('COTTON')) return false;
  const day = on ? String(on).slice(0, 10) : null;
  const latest = 'SELECT resolved, product_id FROM lubricant_aliases WHERE raw_norm = ?';
  const order = ' ORDER BY effective_from DESC LIMIT 1';
  const hit = await repo.get(latest + (day ? ' AND effective_from <= ?' : '') + order, norm, ...(day ? [day] : []));
  if (hit) return !!(hit.resolved && hit.product_id);
  const fallbacks = [
    norm.includes('BREAKOIL') && norm.replace('BREAKOIL', 'BRAKEOIL'),
    norm.includes('COOLANT') && 'COOLANT',
    norm.includes('RUBBERGREASE') && 'RUBBERGREASE',
    (norm.includes('WD40') || norm.includes('WD040')) && 'WD40',
    norm.includes('CVGREASE') && 'CVGREASE',
    norm.includes('PETROLENGINEOIL') && 'PETROLENGINEOIL',
  ];
  for (const fallback of fallbacks) {
    if (!fallback) continue;
    const row = await repo.get(latest + order, fallback);
    if (row) return !!(row.resolved && row.product_id);
  }
  return false;
}

module.exports = {
  normLube,
  displayName,
  isLubricantAsync,
};
