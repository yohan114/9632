'use strict';

const aliases = require('./aliases');

function canon(text) {
  return String(text || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '');
}

function tableColumns(coreDb, tableName) {
  try {
    return coreDb.prepare(`PRAGMA table_info(${tableName})`).all().map((r) => r.name);
  } catch {
    return [];
  }
}

function followMergedTarget(coreDb, assetRow, visited = new Set()) {
  if (!assetRow || visited.has(assetRow.id)) return { asset: assetRow, redirectedFrom: null };
  const status = String(assetRow.status || '').toLowerCase();
  const typeOrNote = String(assetRow.type || '');
  const m = typeOrNote.match(/MERGED\s+into\s+([A-Z0-9-]+)/i);
  if (m && (status === 'decommissioned' || status === 'scrapped' || /MERGED\s+into\b/i.test(typeOrNote))) {
    visited.add(assetRow.id);
    const targetNorm = canon(m[1]);
    const target = coreDb
      .prepare(`
        SELECT * FROM assets
        WHERE (code_norm = ? OR UPPER(REPLACE(REPLACE(code, '-', ''), ' ', '')) = ?)
          AND LOWER(COALESCE(status, 'active')) != 'decommissioned'
          AND id != ?
        ORDER BY id LIMIT 1
      `)
      .get(targetNorm, targetNorm, assetRow.id);
    if (target) {
      const deeper = followMergedTarget(coreDb, target, visited);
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

function queueUnresolvedAlias(coreDb, rawLabel) {
  if (!coreDb || !rawLabel) return;
  const cols = new Set(tableColumns(coreDb, 'asset_aliases'));
  if (cols.size === 0) return;

  const norm = aliases.normalize ? aliases.normalize(rawLabel) : canon(rawLabel);
  if (cols.has('raw_text') && cols.has('raw_norm') && cols.has('resolved')) {
    const exists = coreDb.prepare('SELECT id FROM asset_aliases WHERE raw_norm = ? LIMIT 1').get(norm);
    if (!exists) {
      if (cols.has('source')) {
        coreDb
          .prepare("INSERT INTO asset_aliases (raw_text, raw_norm, asset_id, resolved, source, created_at) VALUES (?, ?, NULL, 0, 'running_charts', datetime('now'))")
          .run(rawLabel, norm);
      } else {
        coreDb
          .prepare("INSERT INTO asset_aliases (raw_text, raw_norm, asset_id, resolved, created_at) VALUES (?, ?, NULL, 0, datetime('now'))")
          .run(rawLabel, norm);
      }
    }
    return;
  }
  if (cols.has('raw_text') && cols.has('alias_norm') && cols.has('resolved')) {
    const exists = coreDb.prepare('SELECT id FROM asset_aliases WHERE alias_norm = ? LIMIT 1').get(norm);
    if (!exists) {
      coreDb
        .prepare("INSERT INTO asset_aliases (raw_text, alias_norm, asset_id, resolved, created_at) VALUES (?, ?, NULL, 0, datetime('now'))")
        .run(rawLabel, norm);
    }
    return;
  }
  if (cols.has('alias') && cols.has('norm')) {
    const exists = coreDb.prepare('SELECT id FROM asset_aliases WHERE norm = ? LIMIT 1').get(norm);
    if (!exists) {
      if (cols.has('source')) {
        coreDb
          .prepare('INSERT OR IGNORE INTO asset_aliases (alias, norm, asset_id, source) VALUES (?, ?, NULL, ?)')
          .run(rawLabel, norm, 'running_charts');
      } else {
        coreDb
          .prepare('INSERT OR IGNORE INTO asset_aliases (alias, norm, asset_id) VALUES (?, ?, NULL)')
          .run(rawLabel, norm);
      }
    }
  }
}

function recordMergedAliasIfMissing(coreDb, rawLabel, targetAssetId) {
  if (!coreDb || !rawLabel || !targetAssetId) return;
  const cols = new Set(tableColumns(coreDb, 'asset_aliases'));
  const norm = aliases.normalize ? aliases.normalize(rawLabel) : canon(rawLabel);

  if (cols.has('raw_text') && cols.has('raw_norm') && cols.has('resolved')) {
    const exists = coreDb.prepare('SELECT id FROM asset_aliases WHERE raw_norm = ? LIMIT 1').get(norm);
    if (!exists) {
      if (cols.has('source')) {
        coreDb
          .prepare("INSERT INTO asset_aliases (raw_text, raw_norm, asset_id, resolved, source, created_at) VALUES (?, ?, ?, 1, 'running_charts_merge_redirect', datetime('now'))")
          .run(rawLabel, norm, targetAssetId);
      } else {
        coreDb
          .prepare("INSERT INTO asset_aliases (raw_text, raw_norm, asset_id, resolved, created_at) VALUES (?, ?, ?, 1, datetime('now'))")
          .run(rawLabel, norm, targetAssetId);
      }
    }
    return;
  }
  if (cols.has('raw_text') && cols.has('alias_norm') && cols.has('resolved')) {
    const exists = coreDb.prepare('SELECT id FROM asset_aliases WHERE alias_norm = ? LIMIT 1').get(norm);
    if (!exists) {
      coreDb
        .prepare("INSERT INTO asset_aliases (raw_text, alias_norm, asset_id, resolved, created_at) VALUES (?, ?, ?, 1, datetime('now'))")
        .run(rawLabel, norm, targetAssetId);
    }
    return;
  }
  if (cols.has('alias') && cols.has('norm')) {
    const exists = coreDb.prepare('SELECT id FROM asset_aliases WHERE norm = ? LIMIT 1').get(norm);
    if (!exists) {
      if (cols.has('source')) {
        coreDb
          .prepare('INSERT OR IGNORE INTO asset_aliases (alias, norm, asset_id, source) VALUES (?, ?, ?, ?)')
          .run(rawLabel, norm, targetAssetId, 'running_charts_merge_redirect');
      } else {
        coreDb
          .prepare('INSERT OR IGNORE INTO asset_aliases (alias, norm, asset_id) VALUES (?, ?, ?)')
          .run(rawLabel, norm, targetAssetId);
      }
    }
  }
}

function findAssetAliasMatch(coreDb, norm, cKey) {
  const cols = new Set(tableColumns(coreDb, 'asset_aliases'));
  if (cols.size === 0) return null;
  if (cols.has('raw_norm')) {
    return coreDb
      .prepare(`
        SELECT a.* FROM asset_aliases al
        JOIN assets a ON a.id = al.asset_id
        WHERE al.asset_id IS NOT NULL AND (al.raw_norm = ? OR al.raw_norm = ?)
        LIMIT 1
      `)
      .get(norm, cKey);
  }
  if (cols.has('alias_norm')) {
    return coreDb
      .prepare(`
        SELECT a.* FROM asset_aliases al
        JOIN assets a ON a.id = al.asset_id
        WHERE al.asset_id IS NOT NULL AND (al.alias_norm = ? OR al.alias_norm = ?)
        LIMIT 1
      `)
      .get(norm, cKey);
  }
  if (cols.has('norm')) {
    return coreDb
      .prepare(`
        SELECT a.* FROM asset_aliases al
        JOIN assets a ON a.id = al.asset_id
        WHERE al.asset_id IS NOT NULL AND (al.norm = ? OR al.norm = ?)
        LIMIT 1
      `)
      .get(norm, cKey);
  }
  return null;
}

/**
 * Resolve a raw Running Chart vehicle/machine identifier against assets and asset_aliases.
 * Follows "MERGED into <CODE>" decommissioned records (such as ZB-4606 -> LB-25) explicitly and
 * only queues unresolved strings when opts.queueAliases === true (commit phase).
 */
function resolveRunningChartLabel(coreDb, rawLabel, opts = {}) {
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

  const findActiveOrAny = (sql, params) => {
    const rows = coreDb.prepare(sql).all(...params);
    if (!rows.length) return null;
    const active = rows.find((r) => String(r.status || 'active').toLowerCase() !== 'decommissioned');
    return active || rows[0];
  };

  let matched = findActiveOrAny(
    `SELECT * FROM assets WHERE code_norm = ? OR UPPER(REPLACE(REPLACE(code, '-', ''), ' ', '')) = ?`,
    [norm, cKey]
  );
  let matchKind = matched ? 'code' : null;

  if (!matched) {
    matched = findActiveOrAny(
      `SELECT * FROM assets
       WHERE UPPER(REPLACE(REPLACE(COALESCE(registration,''), '-', ''), ' ', '')) = ?
          OR UPPER(REPLACE(REPLACE(COALESCE(ec_code,''), '-', ''), ' ', '')) = ?`,
      [cKey, cKey]
    );
    if (matched) matchKind = 'registration_or_ec';
  }

  if (!matched && extracted && extracted !== cKey) {
    matched = findActiveOrAny(
      `SELECT * FROM assets
       WHERE code_norm = ?
          OR UPPER(REPLACE(REPLACE(code, '-', ''), ' ', '')) = ?
          OR UPPER(REPLACE(REPLACE(COALESCE(registration,''), '-', ''), ' ', '')) = ?`,
      [extracted, extracted, extracted]
    );
    if (matched) matchKind = 'extracted_code';
  }

  if (!matched) {
    matched = findAssetAliasMatch(coreDb, norm, cKey);
    if (matched) matchKind = 'alias';
  }

  if (matched) {
    const redirected = followMergedTarget(coreDb, matched);
    const finalAsset = redirected.asset;
    if (redirected.redirectedFrom && opts.queueAliases) {
      recordMergedAliasIfMissing(coreDb, label, finalAsset.id);
    }
    return {
      resolved: true,
      raw_label: label,
      asset_id: finalAsset.id,
      asset_code: finalAsset.code,
      asset_name: [finalAsset.brand, finalAsset.model_no].filter(Boolean).join(' ') || null,
      asset_type: finalAsset.type || null,
      registration: finalAsset.registration || null,
      ec_code: finalAsset.ec_code || null,
      current_project_id: finalAsset.current_project_id || null,
      match_kind: redirected.redirectedFrom ? 'merged_redirect' : matchKind,
      redirected_from: redirected.redirectedFrom,
    };
  }

  if (opts.queueAliases) {
    queueUnresolvedAlias(coreDb, label);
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
  resolveRunningChartLabel,
};
