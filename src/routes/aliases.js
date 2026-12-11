'use strict';

const express = require('express');
const { coreDb, runtimeDb, workshopDb } = require('../db/runtime');
const { clientName } = require('../db/adapter');
const { requireCap } = require('../middleware/asyncAuth');
const { asyncHandler, require_, toInt } = require('../lib/http');
const { auditAsync } = require('../db/repos/authRepo');
const repo = require('../db/repos/assetsRepo');
const aliases = require('../lib/aliases');

const router = express.Router();
const aliasLinkGuard = require('../lib/chain_pipeline').idempotencyGuard('asset_alias_link', {
  adapterFactory: () => clientName === 'postgres' ? runtimeDb() : coreDb(),
});

function bigrams(str) {
  const s = String(str || '');
  if (s.length < 2) return [];
  const out = [];
  for (let i = 0; i < s.length - 1; i++) out.push(s.slice(i, i + 2));
  return out;
}

function diceSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const bgA = bigrams(a);
  const bgB = bigrams(b);
  if (!bgA.length || !bgB.length) return 0;
  const counts = new Map();
  for (const g of bgA) counts.set(g, (counts.get(g) || 0) + 1);
  let overlap = 0;
  for (const g of bgB) {
    const c = counts.get(g) || 0;
    if (c > 0) {
      overlap++;
      counts.set(g, c - 1);
    }
  }
  return (2 * overlap) / (bgA.length + bgB.length);
}

function digitsSuffix(str) {
  const m = String(str || '').match(/(\d{4,})$/);
  return m ? m[1] : '';
}

function scoreAliasCandidate(rawNorm, extractedNorm, rawDigits, asset) {
  const keys = [
    aliases.normalize(asset.code_norm || asset.code),
    aliases.normalize(asset.registration),
    aliases.normalize(asset.ec_code),
  ].filter(Boolean);
  if (!keys.length) return null;

  let bestScore = 0;
  let bestReason = '';

  for (const k of keys) {
    if (k === rawNorm || (extractedNorm && k === extractedNorm)) {
      return { score: 98, reason: 'exact_norm_or_token' };
    }
    const assetDigits = digitsSuffix(k);
    if (rawDigits && assetDigits && rawDigits === assetDigits) {
      if (85 > bestScore) { bestScore = 85; bestReason = 'numeric_suffix_match'; }
    }
    if (k.length >= 4 && rawNorm.length >= 4 && (rawNorm.includes(k) || k.includes(rawNorm))) {
      if (75 > bestScore) { bestScore = 75; bestReason = 'substring_match'; }
    }
    const sim = Math.round(diceSimilarity(rawNorm, k) * 70);
    if (sim > bestScore) { bestScore = sim; bestReason = 'fuzzy_similarity'; }
    if (extractedNorm && extractedNorm.length >= 4) {
      const simEx = Math.round(diceSimilarity(extractedNorm, k) * 70);
      if (simEx > bestScore) { bestScore = simEx; bestReason = 'extracted_fuzzy_similarity'; }
    }
  }

  return bestScore > 0 ? { score: bestScore, reason: bestReason } : null;
}

router.get('/', requireCap('aliases.view'), asyncHandler(async (req, res) => {
  res.json(await repo.queryAliasQueue({
    resolved: req.query.resolved,
    source: req.query.section || req.query.source,
    q: req.query.q,
    limit: toInt(req.query.limit, 500),
  }));
}));

const pendingSql = 'SELECT * FROM core.asset_aliases WHERE resolved = 0 ORDER BY hit_count DESC, updated_at DESC';
router.get('/pending', requireCap('aliases.view'), asyncHandler(async (_req, res) => {
  res.json(await repo.readAll(coreDb(), pendingSql));
}));

router.get('/suggestions', requireCap('aliases.view'), asyncHandler(async (req, res) => {
  const limit = Math.min(Math.max(toInt(req.query.limit, 100), 1), 300);
  const minScore = Math.min(Math.max(toInt(req.query.min_score, 50), 1), 100);
  const db = coreDb();
  const pending = await repo.readAll(db, `${pendingSql} LIMIT ?`, [limit]);
  const assets = await repo.readAll(db,
    `SELECT id, code, code_norm, registration, ec_code, brand, type, status
       FROM core.assets
      ORDER BY (UPPER(COALESCE(status, 'ACTIVE')) = 'ACTIVE') DESC, id ASC`
  );

  const items = pending.map((al) => {
    const rawNorm = aliases.normalize(al.raw_norm || al.raw_text);
    const extracted = aliases.extractCode(al.raw_text);
    const extractedNorm = extracted ? aliases.normalize(extracted) : '';
    const rawDigits = digitsSuffix(rawNorm);

    const candidates = [];
    for (const asset of assets) {
      const scored = scoreAliasCandidate(rawNorm, extractedNorm, rawDigits, asset);
      if (scored && scored.score >= minScore) {
        candidates.push({
          asset_id: asset.id,
          code: asset.code,
          registration: asset.registration,
          ec_code: asset.ec_code,
          type: asset.type,
          score: scored.score,
          reason: scored.reason,
        });
      }
    }
    candidates.sort((a, b) => b.score - a.score || a.asset_id - b.asset_id);
    return {
      alias_id: al.id,
      raw_text: al.raw_text,
      raw_norm: al.raw_norm,
      hit_count: al.hit_count,
      source: al.source,
      suggestions: candidates.slice(0, 3),
    };
  });

  res.json({ count: items.length, items });
}));

router.get('/sections-audit', requireCap('aliases.view'), asyncHandler(async (req, res) => {
  res.json(await repo.getMissingAllocations(req.user, await workshopDb(req.user)));
}));

router.post('/resolve', requireCap('aliases.vehicle.resolve', 'aliases.mechanic.resolve'), asyncHandler(async (req, res) => {
  require_(req.body, ['text']);
  const db = coreDb();
  const r = await repo.resolveAsset(req.body.text, { source: 'preview' }, db);
  const asset = r.assetId ? await repo.readOne(db, 'SELECT * FROM core.assets WHERE id = ?', [r.assetId]) : null;
  res.json({ ...r, asset });
}));

router.post('/bulk-link', requireCap('aliases.vehicle.resolve'), asyncHandler(async (req, res) => {
  const links = Array.isArray(req.body && req.body.links) ? req.body.links : null;
  if (!links || !links.length) {
    return res.status(400).json({ error: 'links must be a non-empty array of { alias_id, asset_id }' });
  }
  if (links.length > 200) {
    return res.status(400).json({ error: 'Cannot bulk-link more than 200 aliases per request' });
  }

  const linked = [];
  const skipped = [];

  const ws = await workshopDb(req.user);
  await ws.withTransaction(async (db) => {
    for (const entry of links) {
      const aliasId = toInt(entry && (entry.alias_id !== undefined ? entry.alias_id : entry.id));
      const assetId = toInt(entry && entry.asset_id);
      if (!aliasId || !assetId) {
        skipped.push({ alias_id: aliasId || null, asset_id: assetId || null, reason: 'missing_alias_or_asset_id' });
        continue;
      }
      const before = await repo.readOne(db, 'SELECT * FROM core.asset_aliases WHERE id = ?', [aliasId]);
      if (!before) {
        skipped.push({ alias_id: aliasId, asset_id: assetId, reason: 'alias_not_found' });
        continue;
      }
      const asset = await repo.readOne(db, 'SELECT id, code FROM core.assets WHERE id = ?', [assetId]);
      if (!asset) {
        skipped.push({ alias_id: aliasId, asset_id: assetId, reason: 'asset_not_found' });
        continue;
      }
      const after = await repo.linkAlias(aliasId, asset.id, db, ws);
      await auditAsync({
        userId: req.user.id,
        entity: 'asset_alias',
        entityId: aliasId,
        action: 'bulk_link',
        before,
        after,
      }, db);
      linked.push(after);
    }
  });

  res.json({
    ok: true,
    linked_count: linked.length,
    skipped_count: skipped.length,
    linked,
    skipped,
  });
}));

router.post('/:id/link', requireCap('aliases.vehicle.resolve'), aliasLinkGuard, asyncHandler(async (req, res) => {
  require_(req.body, ['asset_id']);
  const id = toInt(req.params.id);
  const ws = await workshopDb(req.user);
  const result = await ws.withTransaction(async (db) => {
    const before = await repo.readOne(db, 'SELECT * FROM core.asset_aliases WHERE id = ?', [id]);
    if (!before) return { status: 404, body: { error: 'Alias not found' } };
    const asset = await repo.readOne(db, 'SELECT id FROM core.assets WHERE id = ?', [toInt(req.body.asset_id)]);
    if (!asset) return { status: 400, body: { error: 'Target asset does not exist' } };
    const after = await repo.linkAlias(id, asset.id, db, ws);
    await auditAsync({ userId: req.user.id, entity: 'asset_alias', entityId: id, action: 'link', before, after }, db);
    return { status: 200, body: after };
  });
  res.status(result.status).json(result.body);
}));

for (const [path, key, table, entity, label] of [
  ['job', 'job_id', 'job_cards', 'job_card', 'Job card'],
  ['service', 'service_id', 'service_jobs', 'service_job', 'Service job'],
  ['issue', 'issue_id', 'issues', 'issue', 'Issue record'],
  ['mrn', 'mrn_id', 'mrn', 'mrn', 'MRN'],
  ['job-request', 'job_request_id', 'job_requests', 'job_request', 'Job request'],
]) {
  router.post(`/allocate-${path}`, requireCap('aliases.allocate', 'aliases.vehicle.resolve'), asyncHandler(async (req, res) => {
    require_(req.body, [key, 'asset_id']);
    const id = toInt(req.body[key]);
    const assetId = toInt(req.body.asset_id);
    const ws = await workshopDb(req.user);
    await ws.withTransaction(async (db) => {
      const row = await repo.readOne(db, `SELECT * FROM ${db.table(table)} WHERE id = ?`, [id]);
      if (!row) throw Object.assign(new Error(`${label} not found`), { status: 404 });
      const asset = await repo.readOne(db, 'SELECT id FROM core.assets WHERE id = ?', [assetId]);
      if (!asset) throw Object.assign(new Error('Asset not found'), { status: 404 });
      const stamp = path === 'job' ? `, updated_at = ${db.now()}` : '';
      await db.run(`UPDATE ${db.table(table)} SET asset_id = ?${stamp} WHERE id = ?`, [assetId, id]);
      if (path === 'job') {
        for (const related of ['issues', 'stock_moves']) {
          await db.run(`UPDATE ${db.table(related)} SET asset_id = ? WHERE job_id = ? AND asset_id IS NULL`, [assetId, id]);
        }
      } else if (path === 'issue') {
        await db.run(`UPDATE ${db.table('stock_moves')} SET asset_id = ? WHERE source_table = 'issues' AND source_id = ?`, [assetId, id]);
      } else if (path === 'job-request' && row.job_id) {
        await db.run(`UPDATE ${db.table('job_cards')} SET asset_id = ? WHERE id = ? AND asset_id IS NULL`, [assetId, row.job_id]);
      }
      await auditAsync({ userId: req.user.id, entity, entityId: id, action: 'allocate_vehicle',
        before: { asset_id: row.asset_id }, after: { asset_id: assetId } }, db);
    });
    res.json({ ok: true, [key]: id, asset_id: assetId });
  }));
}

router.delete('/:id', requireCap('aliases.ignore', 'aliases.vehicle.resolve'), asyncHandler(async (req, res) => {
  const id = toInt(req.params.id);
  const db = coreDb();
  await db.run('DELETE FROM core.asset_aliases WHERE id = ?', [id]);
  await auditAsync({ userId: req.user.id, entity: 'asset_alias', entityId: id, action: 'delete' }, db);
  res.json({ ok: true });
}));

module.exports = router;
