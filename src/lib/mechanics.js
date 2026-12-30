'use strict';

// ===========================================================================
// Mechanic-name normalization, crew splitting, and async PostgreSQL 16+ resolution.
// ===========================================================================

function normalizeMechanic(name) {
  if (name == null) return '';
  return String(name).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function splitMechanics(raw) {
  if (raw == null) return [];
  const out = [];
  let cur = '';
  let depth = 0;
  const s = String(raw);
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '(' || ch === '[') depth++;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);

    if (!depth) {
      if (ch === ',' || ch === '&' || ch === '+') { out.push(cur); cur = ''; continue; }
      if ((ch === 'a' || ch === 'A') && /^\s?and\s/i.test(s.slice(i - 1, i + 4)) && /\s$/.test(cur)) {
        out.push(cur); cur = ''; i += 2; continue;
      }
    }
    cur += ch;
  }
  out.push(cur);
  return out.map((x) => x.trim()).filter(Boolean);
}

async function resolveMechanicNameAsync(repo, raw) {
  const norm = normalizeMechanic(raw);
  if (!norm) return raw;
  const m = await repo.get('SELECT name FROM mechanics WHERE name_norm = ?', norm);
  if (m) return m.name;
  const a = await repo.get(
    `SELECT m.name FROM mechanic_aliases ma LEFT JOIN mechanics m ON m.id = ma.mechanic_id
      WHERE ma.raw_norm = ? AND ma.resolved = 1 AND ma.mechanic_id IS NOT NULL`,
    norm
  );
  return a ? a.name : raw;
}

async function resolveMechanicAsync(repo, raw, { source = null } = {}) {
  const norm = normalizeMechanic(raw);
  if (!norm) return { name: raw, resolved: false };
  const canonical = await repo.get('SELECT id, name FROM mechanics WHERE name_norm = ?', norm);
  const existing = canonical || await repo.get(
    `SELECT m.id, m.name FROM mechanic_aliases ma
       JOIN mechanics m ON m.id = ma.mechanic_id
      WHERE ma.raw_norm = ? AND ma.resolved = 1`,
    norm
  );
  await repo.run(
    `INSERT INTO mechanic_aliases (raw_text, raw_norm, mechanic_id, resolved, hit_count, source)
     VALUES (?, ?, ?, ?, 1, ?)
     ON CONFLICT (raw_norm) DO UPDATE SET
       hit_count = mechanic_aliases.hit_count + 1,
       mechanic_id = COALESCE(excluded.mechanic_id, mechanic_aliases.mechanic_id),
       resolved = CASE WHEN excluded.resolved = 1 THEN 1 ELSE mechanic_aliases.resolved END,
       updated_at = ${repo.now()}`,
    raw, norm, existing?.id ?? null, existing ? 1 : 0, source
  );
  return { name: existing?.name || raw, resolved: !!existing };
}

async function syncJobLabourForMonthAsync(repo, ym) {
  if (!ym || !/^\d{4}-\d{2}$/.test(ym)) return;
  if (repo && repo.client === 'postgres' && repo.rawDb && typeof repo.schema === 'string') {
    const CanonicalCostingService = require('../services/costing/CanonicalCostingService');
    return CanonicalCostingService.syncMonthLabour(repo.rawDb, repo.schema, ym, {
      inExistingTx: !repo.rawDb.pool,
    });
  }
  await repo.run('DELETE FROM job_labour WHERE substr(CAST(work_date AS TEXT), 1, 7) = ?', ym);
  const dwRows = await repo.all(
    `SELECT w.id, w.job_id, w.work_date, w.mechanic, w.hours, w.is_external
       FROM job_daily_work w
      WHERE substr(CAST(w.work_date AS TEXT), 1, 7) = ?
        AND COALESCE(w.is_external, FALSE) = FALSE`,
    ym
  );

  for (const w of dwRows) {
    const hrs = Number(w.hours) || 0;
    if (!hrs) continue;
    const names = splitMechanics(w.mechanic);
    if (!names.length) continue;

    for (const rawName of names) {
      const canonical = await resolveMechanicNameAsync(repo, rawName);
      const r = await repo.get(
        `SELECT rate FROM labour_rates WHERE mechanic = ? AND effective_from <= ?
          ORDER BY effective_from DESC, id DESC LIMIT 1`,
        canonical, w.work_date
      );
      const rate = r ? Number(r.rate) : 250;
      const amt = hrs * rate;

      await repo.run(
        `INSERT INTO job_labour (job_id, work_date, mechanic, hours, rate, amount)
         VALUES (?, ?, ?, ?, ?, ?)`,
        w.job_id, w.work_date, canonical, hrs, rate, amt
      );
    }
  }
}

module.exports = {
  normalizeMechanic,
  splitMechanics,
  resolveMechanicAsync,
  resolveMechanicNameAsync,
  syncJobLabourForMonthAsync,
};
