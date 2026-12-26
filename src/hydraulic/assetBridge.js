'use strict';

/**
 * In-Process Hydraulic <-> WorkshopOne Integration Bridge (PostgreSQL 16+).
 *
 * Provides cross-schema queries between `hydraulic.*`, `core.*`, and workshop
 * schemas inside the unified :1949 Node process:
 *   1. Canonical Machine <-> WorkshopOne Asset matching (strips M- prefix,
 *      checks code_norm, registration, ec_code, asset_aliases; never creates
 *      bogus fleet vehicles for shop/standby hoses).
 *   2. Bidirectional WorkshopOne Job Card <-> Hydraulic Bench Job & Invoice links.
 *   3. Finance Double-Count Reconciliation Queue (INCLUDE_OUR_COST / INCLUDE_BILLED
 *      / EXCLUDE_DUPLICATE / SHOP_OVERHEAD).
 *   4. Ctrl+K cross-system global search & W1 mechanic -> Hydraulic worker sync.
 */

const express = require('express');
const hConn = require('./db');
const { hasCap } = require('../lib/auth');
const audit = require('../lib/audit');
const emitter = require('../lib/emitter');
const jobstate = require('../lib/jobstate');

const SHOP_OVERHEAD_RE = /standby|grease|lathshop|press\s*mach|tractor\s*hose|service\s*truck|service\s*bay\s*grease/i;

function normCode(s) {
  return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

async function ensureHydraulicMachineForAssetPg(w1AssetId, actor = 'system') {
  const aid = Number(w1AssetId);
  if (!Number.isFinite(aid) || aid <= 0) {
    const e = new Error('Valid w1AssetId is required');
    e.httpStatus = 400;
    throw e;
  }
  const { coreDb } = require('../db/runtime');
  const asset = await coreDb().get(
    'SELECT id, code, registration, ec_code, brand, type FROM core.assets WHERE id = ?',
    [aid]
  );
  if (!asset) {
    const e = new Error('WorkshopOne asset not found');
    e.httpStatus = 404;
    throw e;
  }

  const existingRows = await hConn.query(
    'SELECT * FROM Machines WHERE W1AssetID = ? ORDER BY MachineID ASC LIMIT 1',
    [aid]
  );
  if (existingRows.length > 0) {
    return { machine: existingRows[0], created: false, asset };
  }

  const mCode = `M-${asset.code}`;
  const byNameRows = await hConn.query(
    'SELECT * FROM Machines WHERE UPPER(Code) = UPPER(?) OR UPPER(Name) = UPPER(?) LIMIT 1',
    [mCode, asset.code]
  );
  if (byNameRows.length > 0) {
    const byName = byNameRows[0];
    await hConn.execute(
      `UPDATE Machines
          SET W1AssetID = ?, LinkStatus = 'auto', LinkedAt = TO_CHAR(NOW(), 'YYYY-MM-DD HH24:MI:SS'), LinkedBy = ?, UpdatedAt = NOW()
        WHERE MachineID = ?`,
      [aid, actor, byName.MachineID]
    );
    const updatedRows = await hConn.query('SELECT * FROM Machines WHERE MachineID = ?', [byName.MachineID]);
    return { machine: updatedRows[0] || byName, created: false, asset };
  }

  const custRows = await hConn.query(
    "SELECT CustomerID FROM Customers WHERE Kind = 'internal' ORDER BY CustomerID ASC LIMIT 1"
  );
  let internalCustId;
  if (custRows.length > 0) {
    internalCustId = Number(custRows[0].CustomerID);
  } else {
    const custRes = await hConn.execute(
      `INSERT INTO Customers (Name, Kind, Active, CreatedAt, UpdatedAt)
       VALUES ('Internal / Own Fleet', 'internal', TRUE, NOW(), NOW())`
    );
    internalCustId = Number(custRes.lastInsertRowid);
  }

  const info = await hConn.execute(
    `INSERT INTO Machines (Code, Name, Kind, CustomerID, Active, W1AssetID, LinkStatus, LinkedAt, LinkedBy, CreatedAt, UpdatedAt)
     VALUES (?, ?, 'internal', ?, TRUE, ?, 'auto', TO_CHAR(NOW(), 'YYYY-MM-DD HH24:MI:SS'), ?, NOW(), NOW())`,
    [mCode, asset.code, internalCustId, aid, actor]
  );
  const createdRows = await hConn.query('SELECT * FROM Machines WHERE MachineID = ?', [Number(info.lastInsertRowid)]);
  return { machine: createdRows[0], created: true, asset };
}

async function searchHydraulicGlobalPg(query, limit = 8) {
  const q = String(query || '').trim();
  if (q.length < 2) return [];
  const lim = Math.max(1, Math.min(20, Number(limit) || 8));
  const like = `%${q}%`;
  const results = [];

  try {
    const invs = await hConn.query(
      `SELECT InvoiceID, InvoiceNo, BilledToName, GrandTotal, Status, IsInternal, SUBSTR(CAST(InvoiceDate AS TEXT), 1, 10) AS InvoiceDate
         FROM Invoices
        WHERE InvoiceNo ILIKE ? OR BilledToName ILIKE ?
        ORDER BY InvoiceID DESC
        LIMIT ?`,
      [like, like, lim]
    );
    for (const i of invs) {
      results.push({
        kind: 'hydraulic_invoice',
        title: `${i.InvoiceNo} — ${i.BilledToName || 'Customer'}`,
        subtitle: `${Number(i.IsInternal) ? 'Internal Fleet' : 'External'} · ${i.Status} · Rs. ${Number(i.GrandTotal || 0).toLocaleString('en-US', { minimumFractionDigits: 2 })} (${i.InvoiceDate || ''})`,
        hash: '#/hydraulic-invoices',
        badge: 'Hydraulic Bill',
      });
    }
  } catch (_) {}

  try {
    const items = await hConn.query(
      `SELECT InventoryID, UniqueID, ProductName, SpecificationCode, Qty, Unit
         FROM Inventory
        WHERE UniqueID ILIKE ? OR ProductName ILIKE ? OR SpecificationCode ILIKE ?
        ORDER BY ProductName ASC
        LIMIT ?`,
      [like, like, like, Math.min(5, lim)]
    );
    for (const s of items) {
      results.push({
        kind: 'hydraulic_stock',
        title: `${s.ProductName}${s.SpecificationCode ? ' (' + s.SpecificationCode + ')' : ''}`,
        subtitle: `SKU ${s.UniqueID || s.InventoryID} · On hand: ${Number(s.Qty || 0)} ${s.Unit || ''}`,
        hash: '#/hydraulic-inventory',
        badge: 'Hydraulic Stock',
      });
    }
  } catch (_) {}

  try {
    const custs = await hConn.query(
      `SELECT CustomerID, Name, Kind
         FROM Customers
        WHERE Name ILIKE ?
        ORDER BY Name ASC
        LIMIT ?`,
      [like, Math.min(4, lim)]
    );
    for (const c of custs) {
      results.push({
        kind: 'hydraulic_customer',
        title: c.Name,
        subtitle: `Hydraulic ${c.Kind === 'internal' ? 'Internal Fleet' : 'Commercial Customer'}`,
        hash: '#/hydraulic-invoices',
        badge: 'Hydraulic Client',
      });
    }
  } catch (_) {}

  return results.slice(0, lim);
}

async function autoSyncMachineLinksPg({ dryRun = false, actor = 'system-auto' } = {}) {
  const { coreDb } = require('../db/runtime');
  const cdb = coreDb();
  const assets = await cdb.all('SELECT id, code, code_norm, registration, ec_code, brand, type, status FROM core.assets');
  const byId = new Map();
  const byNorm = new Map();
  for (const a of assets) {
    byId.set(Number(a.id), a);
    for (const raw of [a.code_norm, normCode(a.code), normCode(a.registration), normCode(a.ec_code)]) {
      if (raw && !byNorm.has(raw)) byNorm.set(raw, a);
    }
  }
  const byAlias = new Map();
  try {
    const aliases = await cdb.all('SELECT raw_norm, asset_id FROM core.asset_aliases WHERE asset_id IS NOT NULL');
    for (const al of aliases) {
      const aid = Number(al.asset_id);
      if (al.raw_norm && byId.has(aid) && !byAlias.has(al.raw_norm)) {
        byAlias.set(al.raw_norm, byId.get(aid));
      }
    }
  } catch (_) {}

  const machines = await hConn.query(`
    SELECT m.MachineID, m.Code, m.Name, m.Kind, m.W1AssetID, m.LinkStatus, c.Kind AS CustomerKind
      FROM Machines m
      LEFT JOIN Customers c ON c.CustomerID = m.CustomerID
  `);
  const stats = { total: machines.length, autoMatched: 0, shopOverhead: 0, preserved: 0, unmatched: 0 };

  const apply = async (tx) => {
    for (const m of machines) {
      if (m.LinkStatus === 'manual' || (m.W1AssetID && m.LinkStatus === 'auto')) {
        stats.preserved++;
        continue;
      }
      if (m.CustomerKind === 'external') {
        if (!dryRun && m.LinkStatus !== 'external') {
          await tx.execute(
            `UPDATE Machines SET W1AssetID = NULL, LinkStatus = 'external', LinkedAt = TO_CHAR(NOW(), 'YYYY-MM-DD HH24:MI:SS'), LinkedBy = ?, UpdatedAt = NOW() WHERE MachineID = ?`,
            [actor, m.MachineID]
          );
        }
        stats.preserved++;
        continue;
      }
      const candidates = [m.Name, m.Code, String(m.Code || '').replace(/^M-/i, '')];
      let hit = null;
      for (const c of candidates) {
        const k = normCode(c);
        if (!k) continue;
        hit = byNorm.get(k) || byAlias.get(k) || null;
        if (hit) break;
      }
      if (hit) {
        stats.autoMatched++;
        if (!dryRun) {
          await tx.execute(
            `UPDATE Machines SET W1AssetID = ?, LinkStatus = 'auto', LinkedAt = TO_CHAR(NOW(), 'YYYY-MM-DD HH24:MI:SS'), LinkedBy = ?, UpdatedAt = NOW() WHERE MachineID = ?`,
            [Number(hit.id), actor, m.MachineID]
          );
        }
      } else if (SHOP_OVERHEAD_RE.test(`${m.Name || ''} ${m.Code || ''}`)) {
        stats.shopOverhead++;
        if (!dryRun) {
          await tx.execute(
            `UPDATE Machines SET W1AssetID = NULL, LinkStatus = 'shop_overhead', LinkedAt = TO_CHAR(NOW(), 'YYYY-MM-DD HH24:MI:SS'), LinkedBy = ?, UpdatedAt = NOW() WHERE MachineID = ?`,
            [actor, m.MachineID]
          );
        }
      } else {
        stats.unmatched++;
      }
    }
  };
  if (dryRun) {
    await apply(hConn);
  } else {
    await hConn.withTransaction(apply);
  }
  return stats;
}

async function getMachineLinksReportPg() {
  const { coreDb } = require('../db/runtime');
  const [machines, assets] = await Promise.all([
    hConn.query(`
      SELECT m.MachineID, m.Code, m.Name, m.Kind, m.Active,
             m.W1AssetID, m.LinkStatus, m.LinkedAt, m.LinkedBy,
             c.Name AS CustomerName, c.Kind AS CustomerKind,
             (SELECT COUNT(*) FROM Invoices i WHERE i.MachineID = m.MachineID AND UPPER(i.Status) = 'FINALIZED') AS FinalizedInvoices,
             (SELECT ROUND(COALESCE(SUM(i.GrandTotal), 0), 2) FROM Invoices i WHERE i.MachineID = m.MachineID AND UPPER(i.Status) = 'FINALIZED') AS FinalizedTotal
        FROM Machines m
        LEFT JOIN Customers c ON c.CustomerID = m.CustomerID
       ORDER BY m.MachineID ASC
    `),
    coreDb().all('SELECT id, code, registration, ec_code, brand, type, status FROM core.assets'),
  ]);
  const byId = new Map(assets.map((a) => [Number(a.id), a]));
  const items = machines.map((r) => {
    const asset = r.W1AssetID ? byId.get(Number(r.W1AssetID)) : null;
    return {
      ...r,
      w1Asset: asset
        ? { id: asset.id, code: asset.code, registration: asset.registration, ec_code: asset.ec_code, type: asset.type, brand: asset.brand }
        : null,
    };
  });
  const summary = {
    total: items.length,
    linked: items.filter((x) => Boolean(x.W1AssetID)).length,
    shop_overhead: items.filter((x) => x.LinkStatus === 'shop_overhead').length,
    external: items.filter((x) => x.LinkStatus === 'external').length,
    unmatched: items.filter((x) => !x.W1AssetID && x.LinkStatus !== 'shop_overhead' && x.LinkStatus !== 'external').length,
  };
  return { summary, machines: items, total: items.length, linked: summary.linked, unlinked: summary.unmatched, items };
}

async function syncWorkersFromW1MechanicsPg({ actor = 'system', user = null } = {}) {
  const { workshopDb } = require('../db/runtime');
  const wdb = await workshopDb(user);
  const w1Mechanics = await wdb.all(`
    SELECT id, name, status
      FROM ${wdb.schema}.mechanics
     WHERE COALESCE(active, TRUE) = TRUE
       AND TRIM(COALESCE(name, '')) != ''
     ORDER BY name ASC
  `);
  const existing = await hConn.query('SELECT WorkerID, Name FROM Workers');
  const seen = new Set(existing.map((w) => String(w.Name || '').trim().toLowerCase()));
  let addedCount = 0;
  const addedNames = [];

  await hConn.withTransaction(async (tx) => {
    for (const m of w1Mechanics) {
      const cleanName = String(m.name || '').trim();
      const key = cleanName.toLowerCase();
      if (!cleanName || seen.has(key)) continue;
      await tx.execute(
        `INSERT INTO Workers (Name, Role, Active, CreatedAt) VALUES (?, 'Workshop Mechanic', TRUE, NOW())`,
        [cleanName]
      );
      seen.add(key);
      addedCount++;
      addedNames.push(cleanName);
    }
  });

  const workers = await hConn.query('SELECT * FROM Workers WHERE COALESCE(Active, TRUE) = TRUE ORDER BY Name ASC');
  if (addedCount > 0) {
    try {
      audit.log({
        username: actor,
        action: 'hydraulic.workers.sync_from_w1',
        entity: 'hydraulic_workers',
        details: { addedCount, addedNames: addedNames.slice(0, 20) },
      });
    } catch (_) {}
  }
  return {
    ok: true,
    addedCount,
    existingCount: existing.length,
    totalW1Mechanics: w1Mechanics.length,
    workers,
  };
}

// ---- Express Router mounted inside /api/hydraulic ---------------------------
const router = express.Router();

router.get('/api/w1-assets/search', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const limit = Math.max(1, Math.min(200, parseInt(req.query.limit, 10) || 40));
    const { coreDb } = require('../db/runtime');
    const db = coreDb();
    if (!q) {
      const rows = await db.all(
        `SELECT id, code, registration, ec_code, brand, type, status, NULL AS matched_alias
           FROM core.assets ORDER BY in_register DESC, code ASC LIMIT ?`,
        [limit]
      );
      return res.json(rows);
    }
    const like = `%${q}%`;
    const qNorm = normCode(q);
    const normLike = qNorm ? `%${qNorm}%` : null;
    const aliasClause = normLike
      ? '(al.raw_text ILIKE ? OR al.raw_norm ILIKE ?)'
      : 'al.raw_text ILIKE ?';
    const aliasParams = normLike ? [like, normLike] : [like];

    const whereParts = [
      'a.code ILIKE ?',
      'a.registration ILIKE ?',
      'a.ec_code ILIKE ?',
      'a.brand ILIKE ?',
      'a.type ILIKE ?',
    ];
    const whereParams = [like, like, like, like, like];
    if (normLike) {
      whereParts.push(
        'a.code_norm ILIKE ?',
        "UPPER(REPLACE(REPLACE(COALESCE(a.registration, ''), '-', ''), ' ', '')) ILIKE ?",
        "UPPER(REPLACE(REPLACE(COALESCE(a.ec_code, ''), '-', ''), ' ', '')) ILIKE ?"
      );
      whereParams.push(normLike, normLike, normLike);
    }
    whereParts.push(`EXISTS (SELECT 1 FROM core.asset_aliases al WHERE al.asset_id = a.id AND ${aliasClause})`);
    whereParams.push(...aliasParams);

    const rows = await db.all(
      `SELECT a.id, a.code, a.registration, a.ec_code, a.brand, a.type, a.status,
              (SELECT al.raw_text
                 FROM core.asset_aliases al
                WHERE al.asset_id = a.id AND ${aliasClause}
                ORDER BY al.resolved DESC, al.hit_count DESC, al.id ASC
                LIMIT 1) AS matched_alias
         FROM core.assets a
        WHERE ${whereParts.join(' OR ')}
        ORDER BY a.in_register DESC, a.code ASC LIMIT ?`,
      [...aliasParams, ...whereParams, limit]
    );
    return res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/api/w1-jobcards/search', async (req, res) => {
  try {
    const { workshopDb } = require('../db/runtime');
    const db = await workshopDb(req.user);
    const s = db.schema;
    const limit = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 30));
    let assetId = parseInt(req.query.assetId, 10) || null;
    if (!assetId && req.query.machineId) {
      const mRows = await hConn.query('SELECT W1AssetID FROM Machines WHERE MachineID = ?', [Number(req.query.machineId)]);
      if (mRows[0] && mRows[0].W1AssetID) assetId = Number(mRows[0].W1AssetID);
    }
    if (!assetId && req.query.machineName) {
      const nm = String(req.query.machineName).trim();
      const mRows = await hConn.query(
        'SELECT W1AssetID FROM Machines WHERE UPPER(Name) = UPPER(?) OR UPPER(Code) = UPPER(?) LIMIT 1',
        [nm, nm]
      );
      if (mRows[0] && mRows[0].W1AssetID) assetId = Number(mRows[0].W1AssetID);
    }
    const openOnly = req.query.openOnly === '1' || req.query.openOnly === 'true';
    const q = String(req.query.q || '').trim();
    const clauses = [];
    const params = [];
    if (assetId) { clauses.push('j.asset_id = ?'); params.push(assetId); }
    if (openOnly) { clauses.push(jobstate.openSql('j')); }
    if (q) {
      const like = `%${q}%`;
      clauses.push('(j.job_no ILIKE ? OR j.description ILIKE ? OR a.code ILIKE ? OR a.registration ILIKE ?)');
      params.push(like, like, like, like);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = await db.all(
      `SELECT j.id, j.job_no, j.type, j.status, j.description, j.asset_id, j.requested_at, j.completed_at,
              a.code AS asset_code, a.registration AS asset_registration, a.registration AS asset_reg, a.type AS asset_type,
              COALESCE(j.total_cost, 0) AS total_cost
         FROM ${s}.job_cards j
         LEFT JOIN core.assets a ON a.id = j.asset_id
         ${where}
        ORDER BY CASE WHEN ${jobstate.openSql('j')} THEN 0 ELSE 1 END ASC, j.id DESC LIMIT ?`,
      [...params, limit]
    );
    return res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/machines/ensure-for-w1-asset', async (req, res) => {
  try {
    const w1AssetId = req.body && req.body.w1AssetId;
    const actor = (req.user && (req.user.username || req.user.sub)) || 'system';
    const out = await ensureHydraulicMachineForAssetPg(w1AssetId, actor);
    res.json({ ok: true, ...out });
  } catch (err) {
    res.status(err.httpStatus || 500).json({ error: err.message });
  }
});

router.post('/api/invoices/:id/link-w1-job', async (req, res) => {
  try {
    const invId = Number(req.params.id);
    if (!Number.isFinite(invId) || invId <= 0) return res.status(400).json({ error: 'Valid invoice ID required' });
    const rawJobId = req.body ? req.body.w1JobCardId : null;
    const actor = (req.user && (req.user.username || req.user.sub)) || 'system';
    const w1UserId = (req.w1User && req.w1User.id) || null;

    const invRows = await hConn.query('SELECT InvoiceID, InvoiceNo, MachineID FROM Invoices WHERE InvoiceID = ?', [invId]);
    const inv = invRows[0];
    if (!inv) return res.status(404).json({ error: 'Hydraulic invoice not found' });

    if (rawJobId === null || rawJobId === '' || rawJobId === undefined) {
      await hConn.execute('UPDATE Invoices SET W1JobCardID = NULL WHERE InvoiceID = ?', [invId]);
      emitter.emit('job_updated', { source: 'hydraulic', invoiceId: invId });
      return res.json({ ok: true, invoiceId: invId, w1JobCardId: null });
    }

    const jobId = Number(rawJobId);
    const { workshopDb } = require('../db/runtime');
    const wdb = await workshopDb(req.user);
    const w1Job = await wdb.get(`SELECT id, job_no, asset_id, status FROM ${wdb.schema}.job_cards WHERE id = ?`, [jobId]);
    if (!w1Job) return res.status(404).json({ error: 'WorkshopOne job card not found' });

    await hConn.execute('UPDATE Invoices SET W1JobCardID = ? WHERE InvoiceID = ?', [w1Job.id, invId]);
    try {
      audit.log({
        user_id: w1UserId,
        username: actor,
        action: 'hydraulic.invoice.link_w1_job',
        entity: 'hydraulic_invoice',
        entity_id: invId,
        details: { invoiceNo: inv.InvoiceNo, w1JobCardId: w1Job.id, w1JobNo: w1Job.job_no },
      });
    } catch (_) {}

    emitter.emit('job_updated', { id: w1Job.id, source: 'hydraulic', invoiceId: invId });
    return res.json({ ok: true, invoiceId: invId, w1JobCardId: w1Job.id, w1JobNo: w1Job.job_no });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/jobs/:id/link-w1-job', async (req, res) => {
  try {
    const hydJobId = Number(req.params.id);
    if (!Number.isFinite(hydJobId) || hydJobId <= 0) return res.status(400).json({ error: 'Valid hydraulic job ID required' });
    const rawJobId = req.body ? req.body.w1JobCardId : null;

    const hJobRows = await hConn.query('SELECT JobID, JobNo, InvoiceID FROM JobCards WHERE JobID = ?', [hydJobId]);
    const hJob = hJobRows[0];
    if (!hJob) return res.status(404).json({ error: 'Hydraulic job card not found' });

    if (rawJobId === null || rawJobId === '' || rawJobId === undefined) {
      await hConn.execute('UPDATE JobCards SET W1JobCardID = NULL WHERE JobID = ?', [hydJobId]);
      return res.json({ ok: true, jobId: hydJobId, w1JobCardId: null });
    }

    const jobId = Number(rawJobId);
    const { workshopDb } = require('../db/runtime');
    const wdb = await workshopDb(req.user);
    const w1Job = await wdb.get(`SELECT id, job_no FROM ${wdb.schema}.job_cards WHERE id = ?`, [jobId]);
    if (!w1Job) return res.status(404).json({ error: 'WorkshopOne job card not found' });

    await hConn.execute('UPDATE JobCards SET W1JobCardID = ? WHERE JobID = ?', [w1Job.id, hydJobId]);
    if (hJob.InvoiceID) {
      await hConn.execute('UPDATE Invoices SET W1JobCardID = ? WHERE InvoiceID = ?', [w1Job.id, hJob.InvoiceID]);
    }
    emitter.emit('job_updated', { id: w1Job.id, source: 'hydraulic', hydJobId });
    return res.json({ ok: true, jobId: hydJobId, w1JobCardId: w1Job.id, w1JobNo: w1Job.job_no });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/api/reconciliation/w1-vehicle-costs', async (req, res) => {
  try {
    const month = req.query.month ? String(req.query.month).trim() : null;
    const status = req.query.status ? String(req.query.status).trim().toUpperCase() : null;
    const { coreDb } = require('../db/runtime');
    const [invRows, assets] = await Promise.all([
      hConn.query(`
        SELECT i.InvoiceID, i.InvoiceNo, i.InvoiceDate, i.GrandTotal, i.SubTotal,
               i.W1CostStatus, i.W1CostBasisAmount, i.W1CostReviewNote, i.W1CostReviewedBy, i.W1CostReviewedAt,
               i.W1JobCardID, i.W1ProjectID,
               m.MachineID, m.Code AS MachineCode, m.Name AS MachineName, m.W1AssetID,
               COALESCE((SELECT SUM(COALESCE(it.UnitCostAtBilling, 0) * COALESCE(it.Qty, 1)) FROM InvoiceItems it WHERE it.InvoiceID = i.InvoiceID), 0) AS OurCostTotal
          FROM Invoices i
          LEFT JOIN Machines m ON m.MachineID = i.MachineID
         WHERE COALESCE(i.IsInternal, 0) = 1
           AND COALESCE(i.Status, '') = 'Finalized'
           ${month && /^\d{4}-\d{2}$/.test(month) ? 'AND SUBSTR(i.InvoiceDate, 1, 7) = ?' : ''}
         ORDER BY i.InvoiceDate DESC, i.InvoiceID DESC
      `, month && /^\d{4}-\d{2}$/.test(month) ? [month] : []),
      coreDb().all('SELECT id, code, registration, ec_code FROM core.assets'),
    ]);
    const assetMap = new Map(assets.map((a) => [Number(a.id), a]));
    const allItems = invRows.map((r) => {
      const st = String(r.W1CostStatus || 'PENDING_REVIEW').toUpperCase();
      const billed = Math.round((Number(r.GrandTotal || 0)) * 100) / 100;
      const ourCost = Math.round((Number(r.OurCostTotal || 0)) * 100) / 100;
      const basis = r.W1CostBasisAmount != null ? Number(r.W1CostBasisAmount) : (st === 'INCLUDE_OUR_COST' ? ourCost : billed);
      const asset = r.W1AssetID ? assetMap.get(Number(r.W1AssetID)) : null;
      return {
        invoice_id: Number(r.InvoiceID),
        invoice_no: r.InvoiceNo,
        invoice_date: r.InvoiceDate,
        machine_id: r.MachineID ? Number(r.MachineID) : null,
        machine_code: r.MachineCode || '',
        machine_name: r.MachineName || '',
        asset_id: r.W1AssetID ? Number(r.W1AssetID) : null,
        asset_code: asset ? (asset.code || asset.registration || '') : (r.MachineCode || ''),
        asset_reg: asset ? (asset.registration || '') : '',
        billed_total: billed,
        our_cost_total: ourCost,
        cost_basis: Math.round(basis * 100) / 100,
        w1_cost_status: st,
        review_note: r.W1CostReviewNote || '',
        reviewed_by: r.W1CostReviewedBy || null,
        reviewed_at: r.W1CostReviewedAt || null,
        potential_overlaps: [],
        has_overlap: false,
      };
    });
    const summary = {
      total: allItems.length,
      pendingReview: allItems.filter((x) => !['INCLUDE_OUR_COST', 'INCLUDE_BILLED', 'EXCLUDE_DUPLICATE', 'SHOP_OVERHEAD'].includes(x.w1_cost_status)).length,
      cleanPendingCount: allItems.filter((x) => !['INCLUDE_OUR_COST', 'INCLUDE_BILLED', 'EXCLUDE_DUPLICATE', 'SHOP_OVERHEAD'].includes(x.w1_cost_status) && !x.has_overlap).length,
      overlapPendingCount: 0,
      includedCount: allItems.filter((x) => ['INCLUDE_OUR_COST', 'INCLUDE_BILLED'].includes(x.w1_cost_status)).length,
      excludedCount: allItems.filter((x) => x.w1_cost_status === 'EXCLUDE_DUPLICATE').length,
      shopOverheadCount: allItems.filter((x) => x.w1_cost_status === 'SHOP_OVERHEAD').length,
      totalBilled: Math.round(allItems.reduce((s, x) => s + x.billed_total, 0) * 100) / 100,
      totalOurCost: Math.round(allItems.reduce((s, x) => s + x.our_cost_total, 0) * 100) / 100,
    };
    const items = allItems.filter((x) => {
      if (!status || status === 'ALL') return true;
      if (status === 'INCLUDED') return ['INCLUDE_OUR_COST', 'INCLUDE_BILLED'].includes(x.w1_cost_status);
      if (status === 'PENDING_REVIEW') return !['INCLUDE_OUR_COST', 'INCLUDE_BILLED', 'EXCLUDE_DUPLICATE', 'SHOP_OVERHEAD'].includes(x.w1_cost_status);
      if (status === 'OVERLAPS') return x.has_overlap;
      return x.w1_cost_status === status;
    });
    return res.json({ summary, items });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/reconciliation/w1-vehicle-costs/bulk-approve-clean', async (req, res) => {
  try {
    const w1User = req.w1User || req.user;
    const canManage = (w1User && Array.isArray(w1User.roles) && w1User.roles.includes('admin'))
      || hasCap(w1User, 'costing.manage')
      || hasCap(w1User, 'hydraulic.report.reconcile');
    if (!canManage) {
      return res.status(403).json({ error: 'Requires costing.manage or hydraulic.report.reconcile capability.' });
    }
    const body = req.body || {};
    const actor = (req.user && (req.user.username || req.user.sub)) || 'system';
    const basis = body.basis === 'INCLUDE_BILLED' ? 'INCLUDE_BILLED' : 'INCLUDE_OUR_COST';
    const nowIso = new Date().toISOString();
    const rows = await hConn.query(`
      SELECT i.InvoiceID, i.GrandTotal,
             COALESCE((SELECT SUM(COALESCE(it.UnitCostAtBilling, 0) * COALESCE(it.Qty, 1)) FROM InvoiceItems it WHERE it.InvoiceID = i.InvoiceID), 0) AS OurCost
        FROM Invoices i
       WHERE COALESCE(i.IsInternal, 0) = 1 AND COALESCE(i.Status, '') = 'Finalized'
         AND COALESCE(UPPER(i.W1CostStatus), 'PENDING_REVIEW') NOT IN ('INCLUDE_OUR_COST', 'INCLUDE_BILLED', 'EXCLUDE_DUPLICATE', 'SHOP_OVERHEAD')
         ${body.month && /^\d{4}-\d{2}$/.test(String(body.month)) ? 'AND SUBSTR(i.InvoiceDate, 1, 7) = ?' : ''}
    `, body.month && /^\d{4}-\d{2}$/.test(String(body.month)) ? [String(body.month)] : []);
    let approved = 0;
    for (const r of rows) {
      const amt = basis === 'INCLUDE_OUR_COST' ? Number(r.OurCost || r.GrandTotal || 0) : Number(r.GrandTotal || 0);
      await hConn.execute(
        'UPDATE Invoices SET W1CostStatus = ?, W1CostBasisAmount = ?, W1CostReviewedBy = ?, W1CostReviewedAt = ? WHERE InvoiceID = ?',
        [basis, Math.round(amt * 100) / 100, actor, nowIso, r.InvoiceID]
      );
      approved++;
    }
    return res.json({ ok: true, approved, basis });
  } catch (err) {
    res.status(err.httpStatus || 500).json({ error: err.message });
  }
});

router.post('/api/reconciliation/w1-vehicle-costs/:invoiceId', async (req, res) => {
  try {
    const w1User = req.w1User || req.user;
    const canManage = (w1User && Array.isArray(w1User.roles) && w1User.roles.includes('admin'))
      || hasCap(w1User, 'costing.manage')
      || hasCap(w1User, 'hydraulic.report.reconcile');
    if (!canManage) {
      return res.status(403).json({ error: 'Requires costing.manage or hydraulic.report.reconcile capability.' });
    }
    const body = req.body || {};
    const actor = (req.user && (req.user.username || req.user.sub)) || 'system';
    const invId = Number(req.params.invoiceId);
    const st = String(body.status || 'PENDING_REVIEW').toUpperCase();
    const inv = (await hConn.query(`
      SELECT i.InvoiceID, i.GrandTotal,
             COALESCE((SELECT SUM(COALESCE(it.UnitCostAtBilling, 0) * COALESCE(it.Qty, 1)) FROM InvoiceItems it WHERE it.InvoiceID = i.InvoiceID), 0) AS OurCost
        FROM Invoices i WHERE i.InvoiceID = ?
    `, [invId]))[0];
    if (!inv) return res.status(404).json({ error: 'Invoice not found' });
    const basisAmt = st === 'INCLUDE_OUR_COST' ? Number(inv.OurCost || inv.GrandTotal || 0) : (st === 'INCLUDE_BILLED' ? Number(inv.GrandTotal || 0) : 0);
    await hConn.execute(
      'UPDATE Invoices SET W1CostStatus = ?, W1CostBasisAmount = ?, W1CostReviewNote = ?, W1CostReviewedBy = ?, W1CostReviewedAt = ? WHERE InvoiceID = ?',
      [st, Math.round(basisAmt * 100) / 100, body.note || '', actor, new Date().toISOString(), invId]
    );
    return res.json({ ok: true, invoice_id: invId, w1_cost_status: st, cost_basis: Math.round(basisAmt * 100) / 100 });
  } catch (err) {
    res.status(err.httpStatus || 500).json({ error: err.message });
  }
});

router.get('/api/search', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const limit = parseInt(req.query.limit, 10) || 8;
    return res.json({ results: await searchHydraulicGlobalPg(q, limit) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/api/machines/w1-links', async (_req, res) => {
  try {
    const { coreDb } = require('../db/runtime');
    const machines = await hConn.query('SELECT * FROM Machines ORDER BY MachineID DESC');
    const assets = await coreDb().all('SELECT id, code, registration, ec_code, brand, type, status FROM core.assets');
    const byId = new Map(assets.map((a) => [Number(a.id), a]));
    const items = machines.map((m) => ({
      ...m,
      w1Asset: m.W1AssetID ? (byId.get(Number(m.W1AssetID)) || null) : null,
    }));
    return res.json({
      total: items.length,
      linked: items.filter((m) => m.w1Asset).length,
      unlinked: items.filter((m) => !m.w1Asset).length,
      items,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/machines/sync-w1-links', async (req, res) => {
  try {
    const actor = (req.user && (req.user.username || req.user.sub)) || 'admin';
    const stats = await autoSyncMachineLinksPg({ actor });
    const report = await getMachineLinksReportPg();
    return res.json({ ok: true, stats, report });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/machines/:id/link-w1-asset', async (req, res) => {
  try {
    const machineId = Number(req.params.id);
    if (!Number.isFinite(machineId) || machineId <= 0) {
      return res.status(400).json({ error: 'Valid machine ID is required' });
    }
    const { w1AssetId, linkStatus } = req.body || {};
    const actor = (req.user && (req.user.username || req.user.sub)) || 'admin';

    const mRows = await hConn.query('SELECT MachineID, Code, Name FROM Machines WHERE MachineID = ?', [machineId]);
    if (!mRows[0]) return res.status(404).json({ error: 'Machine not found' });

    if (linkStatus === 'shop_overhead' || linkStatus === 'unmatched' || linkStatus === 'external') {
      await hConn.execute(
        `UPDATE Machines
            SET W1AssetID = NULL, LinkStatus = ?, LinkedAt = TO_CHAR(NOW(), 'YYYY-MM-DD HH24:MI:SS'), LinkedBy = ?, UpdatedAt = NOW()
          WHERE MachineID = ?`,
        [linkStatus, actor, machineId]
      );
      if (linkStatus === 'shop_overhead') {
        await hConn.execute(
          `UPDATE Invoices SET W1CostStatus = 'SHOP_OVERHEAD'
            WHERE MachineID = ? AND COALESCE(W1CostStatus, 'PENDING_REVIEW') = 'PENDING_REVIEW'`,
          [machineId]
        );
      }
      return res.json({ ok: true, machineId, w1AssetId: null, linkStatus });
    }

    const targetId = Number(w1AssetId);
    if (!Number.isFinite(targetId) || targetId <= 0) {
      return res.status(400).json({ error: 'Provide a valid w1AssetId or linkStatus (shop_overhead/unmatched)' });
    }
    const { coreDb } = require('../db/runtime');
    const asset = await coreDb().get('SELECT id, code, registration FROM core.assets WHERE id = ?', [targetId]);
    if (!asset) return res.status(404).json({ error: 'WorkshopOne asset not found' });

    await hConn.execute(
      `UPDATE Machines
          SET W1AssetID = ?, LinkStatus = 'manual', LinkedAt = TO_CHAR(NOW(), 'YYYY-MM-DD HH24:MI:SS'), LinkedBy = ?, UpdatedAt = NOW()
        WHERE MachineID = ?`,
      [asset.id, actor, machineId]
    );
    await hConn.execute(
      `UPDATE Invoices SET W1CostStatus = 'PENDING_REVIEW'
        WHERE MachineID = ? AND W1CostStatus = 'SHOP_OVERHEAD'`,
      [machineId]
    );
    return res.json({ ok: true, machineId, w1AssetId: asset.id, linkStatus: 'manual', asset });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/api/w1-mechanics', async (req, res) => {
  try {
    const { workshopDb } = require('../db/runtime');
    const db = await workshopDb(req.user);
    const rows = await db.all(`
      SELECT id, name, status, active
        FROM ${db.schema}.mechanics
       WHERE COALESCE(active, TRUE) = TRUE
       ORDER BY name ASC
    `);
    return res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/api/workers/sync-from-w1', async (req, res) => {
  try {
    const actor = (req.user && (req.user.username || req.user.sub)) || 'system';
    return res.json(await syncWorkersFromW1MechanicsPg({ actor, user: req.user }));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = {
  router,
  autoSyncMachineLinksPg,
  ensureHydraulicMachineForAssetPg,
  syncWorkersFromW1MechanicsPg,
  getMachineLinksReportPg,
  searchHydraulicGlobalPg,
};
