'use strict';

// PostgreSQL 16+ async asset resolver for Running Chart imports.
const aliases = require('./aliases');

function canon(text) {
  return String(text || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '');
}

async function followMergedTargetAsync(db, assetRow, visited = new Set()) {
  if (!assetRow || visited.has(assetRow.id)) return { asset: assetRow, redirectedFrom: null };
  const status = String(assetRow.status || '').toLowerCase();
  const typeOrNote = String(assetRow.type || '');
  const m = typeOrNote.match(/MERGED\s+into\s+([A-Z0-9-]+)/i);
  if (m && (status === 'decommissioned' || status === 'scrapped' || /MERGED\s+into\b/i.test(typeOrNote))) {
    visited.add(assetRow.id);
    const targetNorm = canon(m[1]);
    const target = await db.get(
      `SELECT * FROM core.assets
        WHERE (code_norm = ? OR UPPER(REPLACE(REPLACE(code, '-', ''), ' ', '')) = ?)
          AND LOWER(COALESCE(status, 'active')) != 'decommissioned'
          AND id != ?
        ORDER BY id LIMIT 1`,
      [targetNorm, targetNorm, assetRow.id]
    );
    if (target) {
      const deeper = await followMergedTargetAsync(db, target, visited);
      return {
        asset: deeper.asset,
        redirectedFrom: {
          id: assetRow.id,
          code: assetRow.code,
          reason: typeOrNote,
        },
      };
    }
  }
  return { asset: assetRow, redirectedFrom: null };
}

async function queueUnresolvedAliasAsync(db, rawLabel) {
  if (!db || !rawLabel) return;
  const norm = aliases.normalize ? aliases.normalize(rawLabel) : canon(rawLabel);
  if (!norm) return;
  const exists = await db.get('SELECT id FROM core.asset_aliases WHERE raw_norm = ? LIMIT 1', [norm]);
  if (!exists) {
    await db.run(
      `INSERT INTO core.asset_aliases (raw_text, raw_norm, asset_id, resolved, source, created_at, updated_at)
       VALUES (?, ?, NULL, 0, 'running_charts', NOW(), NOW())
       ON CONFLICT (raw_norm) DO NOTHING`,
      [rawLabel, norm]
    );
  }
}

async function recordMergedAliasIfMissingAsync(db, rawLabel, targetAssetId) {
  if (!db || !rawLabel || !targetAssetId) return;
  const norm = aliases.normalize ? aliases.normalize(rawLabel) : canon(rawLabel);
  if (!norm) return;
  const exists = await db.get('SELECT id FROM core.asset_aliases WHERE raw_norm = ? LIMIT 1', [norm]);
  if (!exists) {
    await db.run(
      `INSERT INTO core.asset_aliases (raw_text, raw_norm, asset_id, resolved, source, created_at, updated_at)
       VALUES (?, ?, ?, 1, 'running_charts_merge_redirect', NOW(), NOW())
       ON CONFLICT (raw_norm) DO NOTHING`,
      [rawLabel, norm, Number(targetAssetId)]
    );
  }
}

async function findAssetAliasMatchAsync(db, norm, cKey) {
  return db.get(
    `SELECT a.* FROM core.asset_aliases al
       JOIN core.assets a ON a.id = al.asset_id
      WHERE al.asset_id IS NOT NULL AND (al.raw_norm = ? OR al.raw_norm = ?)
      LIMIT 1`,
    [norm, cKey]
  );
}

/**
 * Resolve a raw Running Chart vehicle/machine identifier against core.assets and core.asset_aliases.
 */
async function resolveRunningChartLabelAsync(db, rawLabel, opts = {}) {
  const label = String(rawLabel || '').trim();
  if (!label) {
    return { resolved: false, raw_label: rawLabel, asset_id: null, match_kind: 'empty' };
  }
  if (/^A\d{2}$/i.test(label) && !opts.allowTemplateLookup) {
    return { resolved: false, raw_label: label, asset_id: null, match_kind: 'template_placeholder', skipped_template: true };
  }

  const norm = aliases.normalize ? aliases.normalize(label) : canon(label);
  const cKey = canon(label);
  const extracted = aliases.extractCode ? canon(aliases.extractCode(label)) : cKey;

  const findActiveOrAny = async (sql, params) => {
    const rows = (await db.all(sql, params)) || [];
    if (!rows.length) return null;
    const active = rows.find((r) => String(r.status || 'active').toLowerCase() !== 'decommissioned');
    return active || rows[0];
  };

  let matched = await findActiveOrAny(
    `SELECT * FROM core.assets WHERE code_norm = ? OR UPPER(REPLACE(REPLACE(code, '-', ''), ' ', '')) = ?`,
    [norm, cKey]
  );
  let matchKind = matched ? 'code' : null;

  if (!matched) {
    matched = await findActiveOrAny(
      `SELECT * FROM core.assets
        WHERE UPPER(REPLACE(REPLACE(COALESCE(registration,''), '-', ''), ' ', '')) = ?
           OR UPPER(REPLACE(REPLACE(COALESCE(ec_code,''), '-', ''), ' ', '')) = ?`,
      [cKey, cKey]
    );
    if (matched) matchKind = 'registration_or_ec';
  }

  if (!matched && extracted && extracted !== cKey) {
    matched = await findActiveOrAny(
      `SELECT * FROM core.assets
        WHERE code_norm = ?
           OR UPPER(REPLACE(REPLACE(code, '-', ''), ' ', '')) = ?
           OR UPPER(REPLACE(REPLACE(COALESCE(registration,''), '-', ''), ' ', '')) = ?`,
      [extracted, extracted, extracted]
    );
    if (matched) matchKind = 'extracted_code';
  }

  if (!matched) {
    matched = await findAssetAliasMatchAsync(db, norm, cKey);
    if (matched) matchKind = 'alias';
  }

  if (matched) {
    const redirected = await followMergedTargetAsync(db, matched);
    const finalAsset = redirected.asset;
    if (redirected.redirectedFrom && opts.queueAliases) {
      await recordMergedAliasIfMissingAsync(db, label, finalAsset.id);
    }
    return {
      resolved: true,
      raw_label: label,
      asset_id: Number(finalAsset.id),
      asset_code: finalAsset.code,
      asset_name: [finalAsset.brand, finalAsset.model_no].filter(Boolean).join(' ') || null,
      asset_type: finalAsset.type || null,
      registration: finalAsset.registration || null,
      ec_code: finalAsset.ec_code || null,
      current_project_id: finalAsset.current_project_id ? Number(finalAsset.current_project_id) : null,
      match_kind: redirected.redirectedFrom ? 'merged_redirect' : matchKind,
      redirected_from: redirected.redirectedFrom,
    };
  }

  if (opts.queueAliases) {
    await queueUnresolvedAliasAsync(db, label);
  }

  return {
    resolved: false,
    raw_label: label,
    asset_id: null,
    match_kind: 'unresolved',
  };
}

module.exports = {
  canon,
  resolveRunningChartLabelAsync,
};
