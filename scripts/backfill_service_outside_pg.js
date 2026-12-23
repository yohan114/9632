#!/usr/bin/env node
'use strict';

/**
 * Backfill missing service_jobs.outside_estimate values in PostgreSQL (cw schema by default).
 *
 * Strategy (matches GET /api/filters/outside-suggestions):
 *   - Only targets active (non-VOIDED) rows where COALESCE(outside_estimate, 0) <= 0
 *     within the requested date range (--from / --to, default 2026-01-01 .. 2026-12-31).
 *   - Tier 1 (SAME_VEHICLE): Most recent non-voided outside_estimate > 0 for the same asset_id
 *     (preferring full-service rates >= 2500 for full services).
 *   - Tier 2 (ASSET_TYPE): Median outside_estimate across populated full-service records
 *     sharing the same normalized core.assets.type.
 *   - Minor/filter-only services (no oils logged or service_type mentions filter only / top up / grease / wash)
 *     are flagged and skipped by default unless --include-minor is explicitly passed.
 *   - Never overwrites any existing outside_estimate > 0.
 *
 * Usage:
 *   node scripts/backfill_service_outside_pg.js --dry-run --from 2026-01-01 --to 2026-12-31
 *   node scripts/backfill_service_outside_pg.js --apply   --from 2026-01-01 --to 2026-12-31
 */

const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

function loadEnvFile(envPath) {
  const out = {};
  if (!fs.existsSync(envPath)) return out;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return out;
}

function parseArgs(argv) {
  const opts = {
    apply: false,
    schema: 'cw',
    from: '2026-01-01',
    to: '2026-12-31',
    includeMinor: false,
    outCsv: '',
    databaseUrl: process.env.DATABASE_URL || '',
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') opts.apply = true;
    else if (a === '--dry-run') opts.apply = false;
    else if (a === '--include-minor') opts.includeMinor = true;
    else if (a === '--schema' && argv[i + 1]) opts.schema = argv[++i];
    else if (a === '--from' && argv[i + 1]) opts.from = argv[++i];
    else if (a === '--to' && argv[i + 1]) opts.to = argv[++i];
    else if (a === '--out-csv' && argv[i + 1]) opts.outCsv = argv[++i];
    else if (a === '--database-url' && argv[i + 1]) opts.databaseUrl = argv[++i];
  }
  if (!/^[a-z_][a-z0-9_]*$/.test(opts.schema)) {
    throw new Error(`Invalid schema name: ${opts.schema}`);
  }
  return opts;
}

const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
const normType = (t) => String(t || '').trim().toUpperCase().replace(/\s+/g, ' ');

function medianOf(arr) {
  const nums = arr.map(Number).filter((x) => Number.isFinite(x) && x > 0).sort((a, b) => a - b);
  if (!nums.length) return 0;
  const mid = Math.floor(nums.length / 2);
  return r2(nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2);
}

function computeSuggestions(histRows, targetRows, { includeMinor = false } = {}) {
  const byAssetAll = new Map();
  const byAssetFull = new Map();
  const byTypeVals = new Map();

  for (const h of histRows) {
    const val = r2(h.outside_estimate);
    if (val <= 0) continue;
    if (h.asset_id) {
      const aid = Number(h.asset_id);
      if (!byAssetAll.has(aid)) byAssetAll.set(aid, { val, date: h.service_date, count: 0 });
      byAssetAll.get(aid).count++;
      if (val >= 2500) {
        if (!byAssetFull.has(aid)) byAssetFull.set(aid, { val, date: h.service_date, count: 0 });
        byAssetFull.get(aid).count++;
      }
    }
    const nt = normType(h.asset_type);
    if (nt && val >= 2500) {
      if (!byTypeVals.has(nt)) byTypeVals.set(nt, []);
      byTypeVals.get(nt).push(val);
    }
  }

  const byTypeMedian = new Map();
  for (const [nt, vals] of byTypeVals.entries()) {
    byTypeMedian.set(nt, { val: medianOf(vals), count: vals.length });
  }

  const proposals = [];
  const skipped = [];

  for (const r of targetRows) {
    if (r2(r.outside_estimate) > 0) continue; // Guard: never overwrite existing non-zero value
    const oilsCost = r2(r.oils_cost);
    const oilCount = Number(r.oil_count || 0);
    const isMinor = (oilsCost <= 0 && oilCount === 0) ||
      /filter\s*only|top\s*up|grease|wash/i.test(String(r.service_type || ''));

    const aid = Number(r.asset_id || 0);
    const nt = normType(r.asset_type);
    const assetHit = (!isMinor && byAssetFull.get(aid)) || byAssetAll.get(aid);
    const typeHit = nt ? byTypeMedian.get(nt) : null;

    let suggested = null;
    let source = 'NONE';
    let refDate = null;
    let sampleCount = 0;

    if (assetHit && assetHit.val > 0) {
      suggested = assetHit.val;
      source = 'SAME_VEHICLE';
      refDate = assetHit.date || null;
      sampleCount = assetHit.count;
    } else if (typeHit && typeHit.val > 0) {
      suggested = typeHit.val;
      source = 'ASSET_TYPE';
      sampleCount = typeHit.count;
    }

    const item = {
      id: Number(r.id),
      service_date: String(r.service_date || '').slice(0, 10),
      vehicle: r.asset_reg || r.asset_code || r.vehicle_label || '',
      asset_type: r.asset_type || '',
      service_type: r.service_type || '',
      labour_charge: r2(r.labour_charge),
      oils_cost: oilsCost,
      is_minor: isMinor,
      suggested_outside: suggested,
      source,
      reference_date: refDate,
      sample_count: sampleCount,
    };

    if (!suggested || suggested <= 0) {
      skipped.push({ ...item, reason: 'NO_MATCHING_RATE' });
    } else if (isMinor && !includeMinor) {
      skipped.push({ ...item, reason: 'MINOR_SERVICE_REVIEW' });
    } else {
      proposals.push(item);
    }
  }

  return { proposals, skipped };
}

function csvEsc(v) {
  const s = String(v == null ? '' : v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.databaseUrl) {
    const env = loadEnvFile(path.join(process.cwd(), '.env'));
    opts.databaseUrl = env.DATABASE_URL || '';
  }
  if (!opts.databaseUrl) {
    throw new Error('DATABASE_URL is required (pass via env, .env, or --database-url)');
  }

  const pool = new Pool({ connectionString: opts.databaseUrl });
  const sch = opts.schema;

  try {
    const histRes = await pool.query(`
      SELECT s.id, s.asset_id, CAST(s.service_date AS TEXT) AS service_date,
             s.outside_estimate::double precision AS outside_estimate,
             a.type AS asset_type
        FROM "${sch}".service_jobs s
        LEFT JOIN core.assets a ON a.id = s.asset_id
       WHERE COALESCE(s.outside_estimate, 0) > 0
         AND COALESCE(s.status, 'ACTIVE') <> 'VOIDED'
       ORDER BY s.service_date DESC, s.id DESC
    `);

    const targetRes = await pool.query(`
      SELECT s.id, s.asset_id, s.vehicle_label, CAST(s.service_date AS TEXT) AS service_date,
             s.service_type, s.labour_charge::double precision AS labour_charge,
             s.outside_estimate::double precision AS outside_estimate,
             a.code AS asset_code, a.registration AS asset_reg, a.type AS asset_type,
             (SELECT COUNT(*)::int FROM "${sch}".service_oils o WHERE o.service_id = s.id) AS oil_count,
             COALESCE((SELECT SUM(COALESCE(o.price, 0)) FROM "${sch}".service_oils o WHERE o.service_id = s.id), 0)::double precision AS oils_cost
        FROM "${sch}".service_jobs s
        LEFT JOIN core.assets a ON a.id = s.asset_id
       WHERE COALESCE(s.outside_estimate, 0) <= 0
         AND COALESCE(s.status, 'ACTIVE') <> 'VOIDED'
         AND LEFT(CAST(s.service_date AS TEXT), 10) >= $1
         AND LEFT(CAST(s.service_date AS TEXT), 10) <= $2
       ORDER BY s.service_date ASC, s.id ASC
    `, [opts.from, opts.to]);

    const { proposals, skipped } = computeSuggestions(histRes.rows, targetRes.rows, {
      includeMinor: opts.includeMinor,
    });

    const byMonth = new Map();
    let totalAdd = 0;
    let sameVeh = 0;
    let assetType = 0;
    for (const p of proposals) {
      const ym = p.service_date.slice(0, 7);
      if (!byMonth.has(ym)) byMonth.set(ym, { count: 0, sum: 0 });
      byMonth.get(ym).count++;
      byMonth.get(ym).sum = r2(byMonth.get(ym).sum + p.suggested_outside);
      totalAdd = r2(totalAdd + p.suggested_outside);
      if (p.source === 'SAME_VEHICLE') sameVeh++;
      else if (p.source === 'ASSET_TYPE') assetType++;
    }

    console.log(JSON.stringify({
      mode: opts.apply ? 'APPLY' : 'DRY_RUN',
      schema: sch,
      range: `${opts.from}..${opts.to}`,
      include_minor: opts.includeMinor,
      historical_samples: histRes.rows.length,
      missing_in_range: targetRes.rows.length,
      proposed_updates: proposals.length,
      proposed_same_vehicle: sameVeh,
      proposed_asset_type: assetType,
      proposed_total_rs: totalAdd,
      skipped_total: skipped.length,
      skipped_minor: skipped.filter((x) => x.reason === 'MINOR_SERVICE_REVIEW').length,
      skipped_no_rate: skipped.filter((x) => x.reason === 'NO_MATCHING_RATE').length,
      by_month: Object.fromEntries([...byMonth.entries()].sort()),
    }, null, 2));

    if (opts.outCsv) {
      const hdr = ['status', 'id', 'service_date', 'vehicle', 'asset_type', 'service_type', 'labour_charge', 'oils_cost', 'is_minor', 'source', 'suggested_outside', 'reference_date', 'reason'];
      const lines = [hdr.join(',')];
      for (const p of proposals) {
        lines.push(['PROPOSED', p.id, p.service_date, p.vehicle, p.asset_type, p.service_type, p.labour_charge, p.oils_cost, p.is_minor, p.source, p.suggested_outside, p.reference_date || '', ''].map(csvEsc).join(','));
      }
      for (const s of skipped) {
        lines.push(['SKIPPED', s.id, s.service_date, s.vehicle, s.asset_type, s.service_type, s.labour_charge, s.oils_cost, s.is_minor, s.source, s.suggested_outside || '', s.reference_date || '', s.reason].map(csvEsc).join(','));
      }
      fs.writeFileSync(opts.outCsv, lines.join('\n') + '\n', 'utf8');
      console.log(`Preview CSV written to ${opts.outCsv}`);
    }

    if (opts.apply && proposals.length > 0) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        let updated = 0;
        for (const p of proposals) {
          const res = await client.query(
            `UPDATE "${sch}".service_jobs
                SET outside_estimate = $1,
                    updated_at = CURRENT_TIMESTAMP
              WHERE id = $2
                AND COALESCE(outside_estimate, 0) <= 0
                AND COALESCE(status, 'ACTIVE') <> 'VOIDED'`,
            [p.suggested_outside, p.id]
          );
          updated += res.rowCount || 0;
        }
        await client.query('COMMIT');
        console.log(`APPLIED: Updated ${updated} row(s) in "${sch}".service_jobs.`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { computeSuggestions, medianOf, normType };
